import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';

interface MonnifyConfig {
  baseUrl: string;
  apiKey: string;
  secretKey: string;
  contractCode: string;
  webhookSecret: string;
}

interface ReservedAccountInput {
  accountReference: string;
  accountName: string;
  customerName: string;
  customerEmail: string;
  bvn?: string | null;
  nin?: string | null;
}

export interface CreatedBankAccount {
  accountNumber: string;
  bankName: string;
  accountName: string;
  providerReference: string | null;
}

/** One Monnify transaction, from a status query or a reserved account list. */
export interface MonnifyTransactionRecord {
  transactionReference: string | null;
  paymentReference: string | null;
  paymentStatus: string;
  /** Amount received, in naira. */
  amountPaid: number;
  totalPayable: number;
  paymentMethod: string | null;
  paidOn: string | null;
  currency: string;
  accountReference: string | null;
  accountNumber: string | null;
  paymentSourceInformation: Array<Record<string, unknown>>;
  raw: Record<string, unknown>;
}

interface VasResponse {
  requestSuccessful?: boolean;
  responseMessage?: string;
  responseCode?: string;
  responseBody?: {
    bvnInformationMatch?: boolean;
    ninInformationMatch?: boolean;
    firstName?: string;
    lastName?: string;
  };
}

@Injectable()
export class MonnifyClient {
  private readonly logger = new Logger(MonnifyClient.name);
  private token: { value: string; expiresAt: number } | null = null;

  constructor(private readonly configService: ConfigService) {}

  private get config(): MonnifyConfig {
    const funding = this.configService.get<{ monnify: MonnifyConfig }>('funding');
    return funding!.monnify;
  }

  isConfigured(): boolean {
    const c = this.config;
    return !!(c.apiKey && c.secretKey && c.contractCode);
  }

  /** Login with the API key and secret key. Token lasts about 30 minutes. */
  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 30_000) {
      return this.token.value;
    }
    const c = this.config;
    let res: Response;
    try {
      res = await fetch(`${c.baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${c.apiKey}:${c.secretKey}`).toString('base64')}`,
          'Content-Type': 'application/json',
        },
      });
    } catch (error) {
      this.logger.error('Monnify login network error', error as Error);
      throw new ServiceUnavailableException('Monnify is unreachable. Try again shortly.');
    }
    const json = (await res.json().catch(() => null)) as
      | {
          requestSuccessful?: boolean;
          responseMessage?: string;
          responseBody?: { accessToken?: string; expiresIn?: number };
        }
      | null;
    const token = json?.responseBody?.accessToken;
    if (!res.ok || !json?.requestSuccessful || !token) {
      this.logger.error(`Monnify login failed: ${json?.responseMessage ?? res.status}`);
      throw new ServiceUnavailableException('Could not reach Monnify. Try again shortly.');
    }
    const ttl = Number(json.responseBody?.expiresIn ?? 1800);
    this.token = { value: token, expiresAt: Date.now() + ttl * 1000 };
    return token;
  }

  /** Create a reserved (static) virtual account for bank transfers. */
  async createReservedAccount(input: ReservedAccountInput): Promise<CreatedBankAccount[]> {
    const c = this.config;
    const token = await this.accessToken();
    const body: Record<string, unknown> = {
      accountReference: input.accountReference,
      accountName: input.accountName,
      currencyCode: 'NGN',
      contractCode: c.contractCode,
      customerEmail: input.customerEmail,
      customerName: input.customerName,
      getAllAvailableBanks: true,
    };
    if (input.bvn) body.bvn = input.bvn;
    if (input.nin) body.nin = input.nin;

    let res: Response;
    try {
      res = await fetch(`${c.baseUrl}/api/v2/bank-transfer/reserved-accounts`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    } catch (error) {
      this.logger.error('Monnify reserved account network error', error as Error);
      throw new ServiceUnavailableException('Monnify is unreachable. Try again shortly.');
    }

    const json = (await res.json().catch(() => null)) as
      | {
          requestSuccessful?: boolean;
          responseMessage?: string;
          responseCode?: string;
          responseBody?: {
            accountReference?: string;
            reservationReference?: string;
            accounts?: Array<{
              accountNumber?: string;
              bankName?: string;
              accountName?: string;
            }>;
          };
        }
      | null;
    const accounts = json?.responseBody?.accounts ?? [];
    if (!res.ok || !json?.requestSuccessful || accounts.length === 0 || !accounts[0]?.accountNumber) {
      const message = json?.responseMessage ?? '';
      this.logger.error(
        `Monnify reserved account failed: ${message || res.status}`,
      );
      if (json?.responseCode === 'R42' || /cannot reserve more than 1 account/i.test(message)) {
        throw new ServiceUnavailableException(
          'A reserved account already exists for this email on Monnify. Contact support to retrieve or reset it.',
        );
      }
      throw new ServiceUnavailableException(
        'Could not create your bank transfer account. Check your BVN or NIN and try again.',
      );
    }
    const reservationReference =
      json.responseBody?.reservationReference ??
      json.responseBody?.accountReference ??
      null;
    return accounts
      .filter((a) => a?.accountNumber)
      .map((a) => ({
        accountNumber: a.accountNumber as string,
        bankName: a.bankName || 'Monnify partner bank',
        accountName: a.accountName || input.accountName,
        providerReference: reservationReference,
      }));
  }

  /**
   * Initialize a one-time payment for bank transfer. Returns the Monnify
   * transaction reference that the dynamic account call needs.
   */
  async initBankTransferTransaction(input: {
    amountNaira: number;
    customerName: string;
    customerEmail: string;
    paymentReference: string;
    paymentDescription: string;
    redirectUrl: string;
  }): Promise<{ transactionReference: string; paymentReference: string }> {
    const c = this.config;
    const token = await this.accessToken();
    let res: Response;
    try {
      res = await fetch(`${c.baseUrl}/api/v1/merchant/transactions/init-transaction`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          amount: input.amountNaira,
          customerName: input.customerName,
          customerEmail: input.customerEmail,
          paymentReference: input.paymentReference,
          paymentDescription: input.paymentDescription,
          currencyCode: 'NGN',
          contractCode: c.contractCode,
          redirectUrl: input.redirectUrl,
          paymentMethods: ['ACCOUNT_TRANSFER'],
        }),
      });
    } catch (error) {
      this.logger.error('Monnify init transaction network error', error as Error);
      throw new ServiceUnavailableException('Monnify is unreachable. Try again shortly.');
    }
    const json = (await res.json().catch(() => null)) as
      | {
          requestSuccessful?: boolean;
          responseMessage?: string;
          responseBody?: { transactionReference?: string; paymentReference?: string };
        }
      | null;
    const transactionReference = json?.responseBody?.transactionReference;
    if (!res.ok || !json?.requestSuccessful || !transactionReference) {
      this.logger.error(
        `Monnify init transaction failed: ${json?.responseMessage ?? res.status}`,
      );
      throw new ServiceUnavailableException(
        'Could not start the bank transfer. Try again shortly.',
      );
    }
    return {
      transactionReference,
      paymentReference: json.responseBody?.paymentReference ?? input.paymentReference,
    };
  }

  /**
   * Create a one-time dynamic account number for an initialized transaction.
   * No BVN or NIN is needed. The account is valid for about 40 minutes.
   */
  async createDynamicAccount(input: {
    transactionReference: string;
    bankCode?: string;
  }): Promise<{
    accountNumber: string;
    accountName: string;
    bankName: string;
    bankCode: string | null;
    ussdPayment: string | null;
    expiresOn: string | null;
    accountDurationSeconds: number | null;
    transactionReference: string;
  }> {
    const c = this.config;
    const token = await this.accessToken();
    const body: Record<string, unknown> = {
      transactionReference: input.transactionReference,
    };
    if (input.bankCode) body.bankCode = input.bankCode;
    let res: Response;
    try {
      res = await fetch(`${c.baseUrl}/api/v1/merchant/bank-transfer/init-payment`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    } catch (error) {
      this.logger.error('Monnify dynamic account network error', error as Error);
      throw new ServiceUnavailableException('Monnify is unreachable. Try again shortly.');
    }
    const json = (await res.json().catch(() => null)) as
      | {
          requestSuccessful?: boolean;
          responseMessage?: string;
          responseBody?: {
            accountNumber?: string;
            accountName?: string;
            bankName?: string;
            bankCode?: string;
            ussdPayment?: string;
            expiresOn?: string;
            accountDurationSeconds?: number;
            transactionReference?: string;
          };
        }
      | null;
    const bodyRes = json?.responseBody;
    if (!res.ok || !json?.requestSuccessful || !bodyRes?.accountNumber) {
      this.logger.error(
        `Monnify dynamic account failed: ${json?.responseMessage ?? res.status}`,
      );
      throw new ServiceUnavailableException(
        'Could not generate a temporary account number. Try again shortly.',
      );
    }
    return {
      accountNumber: bodyRes.accountNumber,
      accountName: bodyRes.accountName || 'SaurinkuData',
      bankName: bodyRes.bankName || 'Monnify partner bank',
      bankCode: bodyRes.bankCode ?? null,
      ussdPayment: bodyRes.ussdPayment ?? null,
      expiresOn: bodyRes.expiresOn ?? null,
      accountDurationSeconds: Number.isFinite(Number(bodyRes.accountDurationSeconds))
        ? Number(bodyRes.accountDurationSeconds)
        : null,
      transactionReference: bodyRes.transactionReference ?? input.transactionReference,
    };
  }

  /** Verification APIs need only the API key and secret key (no contract code). */
  isVerificationConfigured(): boolean {
    const c = this.config;
    return !!(c.apiKey && c.secretKey);
  }

  private async vasPost(
    path: string,
    body: Record<string, unknown>,
  ): Promise<{ status: number; json: VasResponse | null }> {
    const c = this.config;
    const token = await this.accessToken();
    let res: Response;
    try {
      res = await fetch(`${c.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    } catch (error) {
      this.logger.error('Monnify verification network error', error as Error);
      throw new ServiceUnavailableException('Identity check is unreachable. Try again shortly.');
    }
    const json = (await res.json().catch(() => null)) as VasResponse | null;
    if (res.status >= 500) {
      this.logger.error(`Monnify verification failed with status ${res.status}`);
      throw new ServiceUnavailableException('Identity check is unavailable. Try again shortly.');
    }
    return { status: res.status, json };
  }

  /**
   * BVN Information Verification (live mode only, ₦10 per successful check).
   * Monnify compares the name, date of birth and mobile number with its record.
   */
  async verifyBvn(input: {
    bvn: string;
    name: string;
    dateOfBirth: string;
    mobileNo: string;
  }): Promise<{ matched: boolean; message?: string }> {
    const { json } = await this.vasPost('/api/v1/vas/bvn-details-match', {
      bvn: input.bvn,
      name: input.name,
      dateOfBirth: input.dateOfBirth,
      mobileNo: input.mobileNo,
    });
    const matched =
      !!json?.requestSuccessful && json.responseBody?.bvnInformationMatch === true;
    return {
      matched,
      message: matched ? undefined : json?.responseMessage || 'BVN check failed',
    };
  }

  /**
   * NIN Verification (live mode only, ₦60 per successful check). Returns the
   * names on the NIN record so the caller can compare them with the account.
   */
  async verifyNin(nin: string): Promise<{
    matched: boolean;
    firstName: string | null;
    lastName: string | null;
    message?: string;
  }> {
    let { status, json } = await this.vasPost('/api/v1/vas/nin-verification', { nin });
    if (status === 404) {
      // Older Monnify docs list this path as nin-details.
      ({ json } = await this.vasPost('/api/v1/vas/nin-details', { nin }));
    }
    const body = json?.responseBody;
    const firstName = body?.firstName ?? null;
    const lastName = body?.lastName ?? null;
    const matched =
      !!json?.requestSuccessful &&
      body?.ninInformationMatch !== false &&
      (body?.ninInformationMatch === true || !!(firstName || lastName));
    return {
      matched,
      firstName,
      lastName,
      message: matched ? undefined : json?.responseMessage || 'NIN check failed',
    };
  }

  private normalizeTransaction(raw: Record<string, unknown>): MonnifyTransactionRecord {
    const product = (raw['product'] ?? {}) as Record<string, unknown>;
    const destination = (raw['destinationAccountInformation'] ?? {}) as Record<string, unknown>;
    const sources = Array.isArray(raw['paymentSourceInformation'])
      ? (raw['paymentSourceInformation'] as Array<Record<string, unknown>>)
      : [];
    const str = (value: unknown): string | null =>
      value === null || value === undefined || value === '' ? null : String(value);
    return {
      transactionReference: str(raw['transactionReference']),
      paymentReference: str(raw['paymentReference']),
      paymentStatus: String(raw['paymentStatus'] ?? '').toUpperCase(),
      amountPaid: Number(raw['amountPaid'] ?? raw['payableAmount'] ?? raw['amount'] ?? 0) || 0,
      totalPayable: Number(raw['totalPayable'] ?? raw['payableAmount'] ?? raw['amount'] ?? 0) || 0,
      paymentMethod: str(raw['paymentMethod']),
      paidOn: str(raw['paidOn'] ?? raw['completedOn']),
      currency: String(raw['currencyCode'] ?? raw['currency'] ?? 'NGN'),
      accountReference: str(raw['accountReference']) ?? str(product['reference']),
      accountNumber: str(raw['accountNumber']) ?? str(destination['accountNumber']),
      paymentSourceInformation: sources,
      raw,
    };
  }

  /**
   * Ask Monnify for the real status of one transaction. Returns null when
   * Monnify has no record of the reference (it may have expired unused).
   */
  async getTransactionStatus(transactionReference: string): Promise<MonnifyTransactionRecord | null> {
    const c = this.config;
    const token = await this.accessToken();
    let res: Response;
    try {
      res = await fetch(
        `${c.baseUrl}/api/v2/transactions/${encodeURIComponent(transactionReference)}`,
        {
          headers: { Authorization: `Bearer ${token}` },
        },
      );
    } catch (error) {
      this.logger.error('Monnify transaction status network error', error as Error);
      throw new ServiceUnavailableException('Monnify is unreachable. Try again shortly.');
    }
    if (res.status === 404) return null;
    const json = (await res.json().catch(() => null)) as
      | {
          requestSuccessful?: boolean;
          responseMessage?: string;
          responseBody?: Record<string, unknown>;
        }
      | null;
    if (!res.ok || !json?.requestSuccessful || !json.responseBody) {
      this.logger.error(
        `Monnify transaction status failed: ${json?.responseMessage ?? res.status}`,
      );
      if (res.status >= 500) {
        throw new ServiceUnavailableException('Monnify is unreachable. Try again shortly.');
      }
      return null;
    }
    return this.normalizeTransaction(json.responseBody);
  }

  /**
   * List money received on a static reserved account (newest first). Used to
   * find transfers whose webhook never arrived.
   */
  async getReservedAccountTransactions(
    accountReference: string,
    size = 50,
  ): Promise<MonnifyTransactionRecord[]> {
    const c = this.config;
    const token = await this.accessToken();
    const params = new URLSearchParams({
      accountReference,
      page: '0',
      size: String(size),
    });
    let res: Response;
    try {
      res = await fetch(
        `${c.baseUrl}/api/v1/bank-transfer/reserved-accounts/transactions?${params.toString()}`,
        {
          headers: { Authorization: `Bearer ${token}` },
        },
      );
    } catch (error) {
      this.logger.error('Monnify reserved account transactions network error', error as Error);
      throw new ServiceUnavailableException('Monnify is unreachable. Try again shortly.');
    }
    if (res.status === 404) return [];
    const json = (await res.json().catch(() => null)) as
      | {
          requestSuccessful?: boolean;
          responseMessage?: string;
          responseBody?: { content?: unknown };
        }
      | null;
    if (!res.ok || !json?.requestSuccessful) {
      this.logger.error(
        `Monnify reserved account transactions failed: ${json?.responseMessage ?? res.status}`,
      );
      throw new ServiceUnavailableException('Could not read Monnify transactions. Try again shortly.');
    }
    const content = json.responseBody?.content;
    if (!Array.isArray(content)) return [];
    return content
      .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
      .map((item) => this.normalizeTransaction(item));
  }

  /** HMAC-SHA512 of the raw request body with the secret key (monnify-signature). */
  verifyWebhookSignature(rawBody: Buffer, signature: string | undefined): boolean {
    const secret = this.config.webhookSecret;
    if (!secret || !signature) return false;
    const expected = createHmac('sha512', secret).update(rawBody).digest('hex');
    const a = Buffer.from(signature, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  }
}
