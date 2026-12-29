import {
  Injectable,
  Logger,
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { generatePaymentReference } from '@vtu/utils';
import { PaymentStatus, LedgerEntryType, WalletStatus, NotificationEvent } from '@vtu/types';

import { Payment } from '../entities/payment.entity';
import { VirtualAccount } from '../entities/virtual-account.entity';
import { Wallet } from '../../wallets/entities/wallet.entity';
import { WalletsService } from '../../wallets/services/wallets.service';
import { NotificationsService } from '../../notifications/services/notifications.service';
import { UsersService } from '../../users/services/users.service';
import { MonnifyClient, type MonnifyTransactionRecord } from '../providers/monnify.client';
import {
  IdentityVerificationService,
  IdentityCheckStatus,
} from './identity-verification.service';
import { WebhookEvent } from '../../webhooks/entities/webhook-event.entity';
import { AdminAlertsService } from '../../notifications/services/admin-alerts.service';
import {
  SettingsService,
  type FundingMethodsSettings,
  type WalletFundingFeeSettings,
} from '../../settings/services/settings.service';
import {
  KycTier,
  MAX_WALLET_FUNDING_KOBO,
  MIN_WALLET_FUNDING_KOBO,
  effectiveWalletTier,
  formatNaira,
  getTierLimit,
  isStaffRole,
  isVerifiedIdentity,
  missingKycForTier,
} from '../../common/compliance/cbn-wallet-limits';

const WEBHOOK_EVENT_TYPE = 'charge.success';
/** Fallback lifetime of a one-time Monnify dynamic account when no expiry is stored. */
const DYNAMIC_ACCOUNT_DEFAULT_TTL_MS = 45 * 60 * 1000;
/** Extra time after expiry before a pending dynamic payment is marked abandoned. */
const DYNAMIC_ACCOUNT_GRACE_MS = 10 * 60 * 1000;
/** How long the automatic Monnify requery job keeps checking a pending payment. */
const MONNIFY_REQUERY_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Wait a short time before the first requery so the webhook can arrive first. */
const MONNIFY_REQUERY_MIN_AGE_MS = 2 * 60 * 1000;
/** Maximum automatic checks per payment (about 2 hours at a 5 minute sweep). */
const MONNIFY_REQUERY_MAX_ATTEMPTS = 24;
const MONNIFY_REQUERY_BATCH_SIZE = 50;
const MONNIFY_PAID_STATUSES = ['PAID', 'SUCCESSFUL', 'SUCCESS'];
const MONNIFY_FAILED_STATUSES = ['FAILED', 'EXPIRED', 'CANCELLED', 'REVERSED', 'ABANDONED'];

export type FundingProviderName = 'monnify' | 'paystack' | 'simulated' | 'none';

interface FundingConfig {
  provider: FundingProviderName;
  simulation: boolean;
  environment: string;
  kycRequired: boolean;
  paystackSecretKey: string;
  monnify: {
    baseUrl: string;
    apiKey: string;
    secretKey: string;
    contractCode: string;
    webhookSecret: string;
  };
}

export interface InitResult {
  reference: string;
  amount: number;
  /** Fee taken from amount (kobo). */
  feeKobo: number;
  /** Amount that will be added to the wallet (kobo). */
  creditedAmount: number;
  status: PaymentStatus;
  paymentUrl: string | null;
  simulated: boolean;
}

export type EffectiveFundingMethods = FundingMethodsSettings;

export interface DynamicAccountResult {
  reference: string;
  amount: number;
  feeKobo: number;
  creditedAmount: number;
  accountNumber: string;
  accountName: string;
  bankName: string;
  bankCode: string | null;
  ussdPayment: string | null;
  expiresOn: string | null;
  expiresInSeconds: number | null;
  transactionReference: string;
}

export type FundingRequeryStatus =
  | 'credited'
  | 'already-completed'
  | 'still-pending'
  | 'failed'
  | 'no-transaction'
  | 'not-monnify';

export interface FundingRequeryResult {
  status: FundingRequeryStatus;
  reference: string;
  providerStatus: string | null;
  amountPaidKobo?: number;
  message: string;
  at: string;
}

export interface PendingFundingRequerySummary {
  checked: number;
  credited: number;
  stillPending: number;
  failed: number;
  errors: number;
}

export interface FundingUserRequerySummary {
  accountsChecked: number;
  transactionsSeen: number;
  credited: number;
  alreadyCredited: number;
  pendingChecked: number;
  stillPending: number;
  held: number;
  errors: string[];
}

export interface FundingPaymentRow {
  id: string;
  userId: string;
  customerName: string | null;
  customerEmail: string | null;
  customerPhone: string | null;
  reference: string;
  amount: number;
  status: PaymentStatus;
  gatewayReference: string | null;
  dynamic: boolean;
  createdAt: Date;
  verifiedAt: Date | null;
  lastRequeryAt: string | null;
  lastRequeryStatus: string | null;
  requeryAttempts: number;
}

export interface FundingAccountView {
  provider: FundingProviderName;
  simulated: boolean;
  bankTransfer: boolean;
  methods: EffectiveFundingMethods;
  account: {
    accountNumber: string;
    bankName: string;
    accountName: string;
    reference: string;
    provider: string;
    createdAt: Date;
  } | null;
  accounts: Array<{
    accountNumber: string;
    bankName: string;
    accountName: string;
    reference: string;
    provider: string;
    createdAt: Date;
  }>;
  kyc: {
    tier: KycTier;
    identityVerified: boolean;
    required: boolean;
    missing: string[];
  };
  limits: {
    maxBalanceKobo: number | null;
    dailyOutflowKobo: number;
    identityRequirement: string;
  };
  identityCheck: IdentityCheckStatus;
  instructions: string[];
  fee: {
    enabled: boolean;
    amountKobo: number;
  };
  feeNote: string;
}

@Injectable()
export class FundingService {
  private readonly logger = new Logger(FundingService.name);

  constructor(
    @InjectRepository(Payment)
    private readonly paymentRepo: Repository<Payment>,
    @InjectRepository(VirtualAccount)
    private readonly virtualAccountRepo: Repository<VirtualAccount>,
    @InjectRepository(WebhookEvent)
    private readonly webhookRepo: Repository<WebhookEvent>,
    private readonly walletsService: WalletsService,
    private readonly notificationsService: NotificationsService,
    private readonly configService: ConfigService,
    private readonly usersService: UsersService,
    private readonly monnifyClient: MonnifyClient,
    private readonly identityVerificationService: IdentityVerificationService,
    private readonly settingsService: SettingsService,
    private readonly adminAlerts: AdminAlertsService,
    private readonly dataSource: DataSource,
  ) {}

  private async getFundingFee(): Promise<WalletFundingFeeSettings> {
    return this.settingsService.getWalletFundingFee();
  }

  /** Which funding methods are both configured and turned on in admin. */
  private async getEffectiveMethods(): Promise<EffectiveFundingMethods> {
    const stored = await this.settingsService.getFundingMethods();
    return {
      bankTransfer: this.isBankTransferProvider && stored.bankTransfer,
      dynamicAccount:
        this.provider === 'monnify' &&
        this.monnifyClient.isConfigured() &&
        stored.dynamicAccount,
      coupon: stored.coupon,
      online: this.provider === 'paystack' && stored.online,
    };
  }

  private feeForAmount(amountKobo: number, fee: WalletFundingFeeSettings): number {
    if (!fee.enabled || fee.amountKobo <= 0) return 0;
    return Math.min(Math.max(0, Math.round(amountKobo)), Math.round(fee.amountKobo));
  }

  private feeNoteFor(fee: WalletFundingFeeSettings): string {
    if (fee.enabled && fee.amountKobo > 0) {
      return `A platform fee of ${formatNaira(fee.amountKobo)} is deducted from each wallet funding. Your bank may charge its usual transfer fee. Wallet balances do not earn interest.`;
    }
    return 'No platform fee is added to wallet funding. Your bank may charge its usual transfer fee. Wallet balances do not earn interest.';
  }

  private get fundingConfig(): FundingConfig {
    return this.configService.get<FundingConfig>('funding')!;
  }

  get provider(): FundingProviderName {
    return this.fundingConfig.provider;
  }

  get isSimulated(): boolean {
    return this.provider === 'simulated';
  }

  private get isBankTransferProvider(): boolean {
    return this.provider === 'monnify';
  }

  /**
   * What the customer needs to fund their wallet. For Monnify this
   * also creates the static bank transfer account (NUBAN) once KYC is ready.
   */
  async getFundingAccount(userId: string): Promise<FundingAccountView> {
    const user = await this.usersService.findByIdWithKycOrFail(userId);
    const required = this.fundingConfig.kycRequired || this.isBankTransferProvider;
    const staff = isStaffRole(user.role);

    const methods = await this.getEffectiveMethods();
    let accounts: VirtualAccount[] = [];
    if (methods.bankTransfer) {
      accounts = await this.virtualAccountRepo.find({
        where: { userId, provider: this.provider, status: 'ACTIVE' },
      });
    }
    const tier = effectiveWalletTier(user);
    const limit = getTierLimit(tier);
    const hasIdentity = isVerifiedIdentity(user);
    const missing = staff ? [] : missingKycForTier(tier, hasIdentity);
    const kyc: FundingAccountView['kyc'] = {
      tier,
      identityVerified: hasIdentity,
      required,
      missing,
    };

    const fee = await this.getFundingFee();
    if (accounts.length > 0) {
      return this.buildAccountView(accounts, kyc, fee, methods);
    }

    const instructions = this.isBankTransferProvider
      ? ['Add your identity details to create your bank transfer account.']
      : this.isSimulated
        ? ['Development mode is on. Use the button below to simulate a payment.']
        : this.provider === 'none'
          ? ['Use a coupon code to fund your wallet.']
          : ['Use the button below to pay with card, transfer or USSD.'];

    return {
      provider: this.provider,
      simulated: this.isSimulated,
      bankTransfer: methods.bankTransfer,
      methods,
      account: null,
      accounts: [],
      kyc,
      limits: {
        maxBalanceKobo: limit.maxBalanceKobo,
        dailyOutflowKobo: limit.dailyOutflowKobo,
        identityRequirement: limit.identityRequirement,
      },
      identityCheck: this.identityVerificationService.status(),
      instructions,
      fee: { enabled: fee.enabled, amountKobo: fee.amountKobo },
      feeNote: this.feeNoteFor(fee),
    };
  }

  private buildAccountView(
    accounts: VirtualAccount[],
    kyc: FundingAccountView['kyc'],
    fee: WalletFundingFeeSettings,
    methods: EffectiveFundingMethods,
  ): FundingAccountView {
    const limit = getTierLimit(kyc.tier);
    const list = accounts.map((account) => ({
      accountNumber: account.accountNumber,
      bankName: account.bankName,
      accountName: account.accountName,
      reference: account.accountReference,
      provider: account.provider,
      createdAt: account.createdAt,
    }));
    return {
      provider: this.provider,
      simulated: false,
      bankTransfer: true,
      methods,
      account: list[0] ?? null,
      accounts: list,
      kyc,
      limits: {
        maxBalanceKobo: limit.maxBalanceKobo,
        dailyOutflowKobo: limit.dailyOutflowKobo,
        identityRequirement: limit.identityRequirement,
      },
      identityCheck: this.identityVerificationService.status(),
      instructions: [
        'Transfer money from your bank app to this account number.',
        `The account name must show ${accounts[0]?.accountName ?? ''}.`,
        'Your wallet is credited automatically when the transfer arrives.',
      ],
      fee: { enabled: fee.enabled, amountKobo: fee.amountKobo },
      feeNote: this.feeNoteFor(fee),
    };
  }

  /**
   * KYC via reserved account: the customer gives one identity number (BVN or
   * NIN) plus date of birth. We open the reserved account with Monnify
   * using that number. A successful account is proof of identity, so the user
   * is marked verified. The number itself is not stored on our platform.
   */
  async createKycAccount(
    userId: string,
    input: {
      identityType: 'bvn' | 'nin';
      identityNumber: string;
      dateOfBirth?: string | null;
      fullName?: string | null;
    },
  ): Promise<FundingAccountView> {
    if (!this.isBankTransferProvider) {
      throw new BadRequestException(
        'KYC by reserved account is only available for bank transfer funding.',
      );
    }
    const methods = await this.getEffectiveMethods();
    if (!methods.bankTransfer) {
      throw new BadRequestException('Automated bank transfer is turned off.');
    }
    const user = await this.usersService.findByIdWithKycOrFail(userId);
    const wallet = await this.walletsService.findByUserIdOrFail(userId);
    const staff = isStaffRole(user.role);

          let accounts = await this.virtualAccountRepo.find({
        where: { userId: user.id, provider: this.provider, status: 'ACTIVE' },
      });
      let createdNew = false;
    if (accounts.length === 0) {
      const fullName = (input.fullName?.trim() || `${user.firstName} ${user.lastName}`.trim());
      const accountReference = `SRK-${randomUUID().replace(/-/g, '').slice(0, 20).toUpperCase()}`;
      let created: Array<{
        accountNumber: string;
        bankName: string;
        accountName: string;
        providerReference: string | null;
      }>;
      if (!this.monnifyClient.isConfigured()) {
        throw new ServiceUnavailableException('Monnify is not configured');
      }
      created = await this.monnifyClient.createReservedAccount({
        accountReference,
        accountName: fullName,
        customerName: fullName,
        customerEmail: user.email,
        bvn: input.identityType === 'bvn' ? input.identityNumber : null,
        nin: input.identityType === 'nin' ? input.identityNumber : null,
      });

      const entities = created.map((c) =>
        this.virtualAccountRepo.create({
          userId: user.id,
          walletId: wallet.id,
          provider: this.provider,
          accountNumber: c.accountNumber,
          bankName: c.bankName,
          accountName: c.accountName,
          accountReference,
          providerReference: c.providerReference,
          status: 'ACTIVE',
          metadata: { provider: this.provider },
        }),
      );
      try {
        accounts = await this.virtualAccountRepo.save(entities);
        createdNew = true;
      } catch (error) {
        if (isUniqueViolation(error)) {
          const existing = await this.virtualAccountRepo.find({
            where: { userId: user.id, provider: this.provider, status: 'ACTIVE' },
          });
          if (existing.length > 0) accounts = existing;
          else throw error;
        } else {
          throw error;
        }
      }
    }

    // Only a fresh provider account proves the identity; an existing account
    // means the user was already checked when it was opened.
    if (!staff && createdNew) {
      await this.usersService.markIdentityVerifiedFlag(userId);
    }
    const freshUser = await this.usersService.findByIdWithKycOrFail(userId);
    const tier = effectiveWalletTier(freshUser);
    const kyc: FundingAccountView['kyc'] = {
      tier,
      identityVerified: isVerifiedIdentity(freshUser),
      required: this.fundingConfig.kycRequired || this.isBankTransferProvider,
      missing: [],
    };
    if (accounts.length > 0) {
      return this.buildAccountView(accounts, kyc, await this.getFundingFee(), methods);
    }
    // Fallback (should not happen).
    return this.getFundingAccount(userId);
  }

  /** Create a pending Payment and return the hosted-checkout URL (or simulated flow). */
  async initialize(userId: string, amountKobo: number): Promise<InitResult> {
    if (this.provider === 'none') {
      throw new BadRequestException('Use a coupon code to fund your wallet.');
    }
    if (this.isBankTransferProvider) {
      throw new BadRequestException(
        'Transfer money to your dedicated bank account to fund your wallet.',
      );
    }
    const methods = await this.getEffectiveMethods();
    if (!methods.online) {
      throw new BadRequestException('Online card payment is turned off. Choose another funding method.');
    }
    if (amountKobo < MIN_WALLET_FUNDING_KOBO) {
      throw new BadRequestException(
        `The minimum wallet funding amount is ${formatNaira(MIN_WALLET_FUNDING_KOBO)}.`,
      );
    }
    if (amountKobo > MAX_WALLET_FUNDING_KOBO) {
      throw new BadRequestException(
        `The maximum wallet funding amount is ${formatNaira(MAX_WALLET_FUNDING_KOBO)}.`,
      );
    }

    const feeSettings = await this.getFundingFee();
    const feeKobo = this.feeForAmount(amountKobo, feeSettings);
    const creditedAmount = amountKobo - feeKobo;
    if (creditedAmount <= 0) {
      throw new BadRequestException(
        `The funding amount must be more than the platform fee of ${formatNaira(feeSettings.amountKobo)}.`,
      );
    }

    const user = await this.usersService.findByIdWithKycOrFail(userId);
    const wallet = await this.walletsService.findByUserIdOrFail(userId);
    this.assertKycAndBalanceLimit(user, wallet.availableBalance, creditedAmount);

    const reference = generatePaymentReference();
    const payment = await this.paymentRepo.save(
      this.paymentRepo.create({
        userId,
        walletId: wallet.id,
        reference,
        amount: amountKobo,
        status: PaymentStatus.PENDING,
        gateway: this.isSimulated ? 'simulated' : 'paystack',
        metadata: { simulated: this.isSimulated, feeKobo },
      }),
    );

    if (this.isSimulated) {
      return {
        reference,
        amount: amountKobo,
        feeKobo,
        creditedAmount,
        status: payment.status,
        paymentUrl: null,
        simulated: true,
      };
    }

    const paystackUrl = await this.initializePaystack(payment, amountKobo, user.email);
    return {
      reference,
      amount: amountKobo,
      feeKobo,
      creditedAmount,
      status: payment.status,
      paymentUrl: paystackUrl,
      simulated: false,
    };
  }

  /**
   * Monnify one-time dynamic account number. No BVN or NIN is needed. The
   * customer transfers the exact amount before the account expires (about 40
   * minutes). The webhook credits the wallet, minus the platform fee.
   */
  async createDynamicAccount(userId: string, amountKobo: number): Promise<DynamicAccountResult> {
    if (this.provider !== 'monnify') {
      throw new BadRequestException('Dynamic account funding is only available with Monnify.');
    }
    if (!this.monnifyClient.isConfigured()) {
      throw new ServiceUnavailableException('Monnify is not configured');
    }
    const methods = await this.getEffectiveMethods();
    if (!methods.dynamicAccount) {
      throw new BadRequestException('Dynamic account funding is turned off.');
    }
    if (amountKobo < MIN_WALLET_FUNDING_KOBO) {
      throw new BadRequestException(
        `The minimum wallet funding amount is ${formatNaira(MIN_WALLET_FUNDING_KOBO)}.`,
      );
    }
    if (amountKobo > MAX_WALLET_FUNDING_KOBO) {
      throw new BadRequestException(
        `The maximum wallet funding amount is ${formatNaira(MAX_WALLET_FUNDING_KOBO)}.`,
      );
    }

    const feeSettings = await this.getFundingFee();
    const feeKobo = this.feeForAmount(amountKobo, feeSettings);
    const creditedAmount = amountKobo - feeKobo;
    if (creditedAmount <= 0) {
      throw new BadRequestException(
        `The funding amount must be more than the platform fee of ${formatNaira(feeSettings.amountKobo)}.`,
      );
    }

    const user = await this.usersService.findByIdWithKycOrFail(userId);
    const wallet = await this.walletsService.findByUserIdOrFail(userId);
    // No KYC check here, but the wallet balance cap still applies.
    const tier = effectiveWalletTier(user);
    const limit = getTierLimit(tier);
    if (
      limit.maxBalanceKobo !== null &&
      Number(wallet.availableBalance) + creditedAmount > limit.maxBalanceKobo
    ) {
      throw new BadRequestException(
        `This would pass your Tier ${limit.tier} wallet limit of ${formatNaira(limit.maxBalanceKobo)}. Complete KYC to raise your tier.`,
      );
    }

    const reference = generatePaymentReference();
    const payment = await this.paymentRepo.save(
      this.paymentRepo.create({
        userId,
        walletId: wallet.id,
        reference,
        amount: amountKobo,
        status: PaymentStatus.PENDING,
        gateway: 'monnify',
        metadata: { simulated: false, feeKobo, dynamicAccount: true },
      }),
    );

    const frontendUrl = (
      this.configService.get<string>('FRONTEND_URL') || 'http://localhost:3001'
    ).replace(/\/$/, '');
    const customerName = `${user.firstName} ${user.lastName}`.trim();
    let init: Awaited<ReturnType<MonnifyClient['initBankTransferTransaction']>>;
    let account: Awaited<ReturnType<MonnifyClient['createDynamicAccount']>>;
    try {
      init = await this.monnifyClient.initBankTransferTransaction({
        amountNaira: amountKobo / 100,
        customerName,
        customerEmail: user.email,
        paymentReference: reference,
        paymentDescription: 'Wallet funding',
        redirectUrl: `${frontendUrl}/wallet`,
      });
      account = await this.monnifyClient.createDynamicAccount({
        transactionReference: init.transactionReference,
      });
    } catch (error) {
      void this.adminAlerts.alert({
        title: 'Dynamic account funding failed',
        message: `Could not create a Monnify dynamic account for reference ${reference} (${formatNaira(amountKobo)}). Error: ${error instanceof Error ? error.message : String(error)}`,
        metadata: { reference, userId },
      });
      throw error;
    }

    await this.virtualAccountRepo.save(
      this.virtualAccountRepo.create({
        userId,
        walletId: wallet.id,
        provider: 'monnify',
        accountNumber: account.accountNumber,
        bankName: account.bankName,
        accountName: account.accountName,
        accountReference: reference,
        providerReference: init.transactionReference,
        status: 'DYNAMIC',
        metadata: {
          dynamic: true,
          transactionReference: init.transactionReference,
          expiresOn: account.expiresOn,
          bankCode: account.bankCode,
        },
      }),
    );

    await this.paymentRepo.update(payment.id, {
      gatewayReference: init.transactionReference,
      metadata: {
        ...(payment.metadata ?? {}),
        monnifyTransactionReference: init.transactionReference,
        dynamicAccountNumber: account.accountNumber,
        dynamicAccountExpiresOn: account.expiresOn,
      },
    } as QueryDeepPartialEntity<Payment>);

    return {
      reference,
      amount: amountKobo,
      feeKobo,
      creditedAmount,
      accountNumber: account.accountNumber,
      accountName: account.accountName,
      bankName: account.bankName,
      bankCode: account.bankCode,
      ussdPayment: account.ussdPayment,
      expiresOn: account.expiresOn,
      expiresInSeconds: account.accountDurationSeconds,
      transactionReference: init.transactionReference,
    };
  }

  private assertKycAndBalanceLimit(
    user: {
      kycTier: number;
      identityVerified?: boolean | null;
      role?: string | null;
    },
    currentBalanceKobo: number,
    amountKobo: number,
  ): void {
    const tier = effectiveWalletTier(user);
    const missing = isStaffRole(user.role)
      ? []
      : missingKycForTier(tier, isVerifiedIdentity(user));
    if (this.fundingConfig.kycRequired && missing.length > 0) {
      throw new BadRequestException(
        `Add and verify your ${missing.join(' and ')} before you fund your wallet.`,
      );
    }
    const limit = getTierLimit(tier);
    if (limit.maxBalanceKobo !== null && currentBalanceKobo + amountKobo > limit.maxBalanceKobo) {
      throw new BadRequestException(
        `This would pass your Tier ${limit.tier} wallet limit of ${formatNaira(limit.maxBalanceKobo)}. Verify your BVN and NIN to raise your tier.`,
      );
    }
  }

  private async initializePaystack(
    payment: Payment,
    amountKobo: number,
    email: string,
  ): Promise<string> {
    const secretKey = this.configService.get<string>('PAYSTACK_SECRET_KEY')!;
    const frontendUrl = (
      this.configService.get<string>('FRONTEND_URL') || 'http://localhost:3001'
    ).replace(/\/$/, '');
    let res: Response;
    try {
      res = await fetch('https://api.paystack.co/transaction/initialize', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secretKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          email,
          amount: amountKobo,
          reference: payment.reference,
          currency: 'NGN',
          callback_url: `${frontendUrl}/wallet`,
          metadata: { reference: payment.reference, userId: payment.userId },
        }),
      });
    } catch (error) {
      this.logger.error('Paystack initialize network error', error as Error);
      void this.adminAlerts.alert({
        title: 'Payment gateway unreachable',
        message: `Paystack initialize network error for reference ${payment.reference}: ${(error as Error).message}`,
        metadata: { reference: payment.reference },
      });
      throw new ServiceUnavailableException('Payment gateway unreachable. Try again shortly.');
    }

    const json = (await res.json().catch(() => null)) as
      | { status?: boolean; message?: string; data?: { authorization_url?: string } }
      | null;

    if (!res.ok || !json?.status || !json.data?.authorization_url) {
      this.logger.error(`Paystack initialize failed: ${json?.message ?? res.status}`);
      void this.adminAlerts.alert({
        title: 'Payment gateway error',
        message: `Paystack initialize failed for reference ${payment.reference}: ${json?.message ?? `HTTP ${res.status}`}`,
        metadata: { reference: payment.reference },
      });
      throw new ServiceUnavailableException('Could not start the payment. Try again shortly.');
    }
    return json.data.authorization_url;
  }

  /**
   * The single entry point that credits a wallet exactly once for a reference.
   * Used by the Paystack webhook and by dev-mode simulation.
   */
  async settleSuccessfulPayment(
    reference: string,
    gatewayReference?: string,
    metadata?: Record<string, unknown>,
  ): Promise<boolean> {
    const payment = await this.paymentRepo.findOne({ where: { reference } });
    if (!payment) {
      this.logger.warn(`Funding webhook for unknown reference ${reference}`);
      return false;
    }
    if (payment.status === PaymentStatus.COMPLETED || payment.status === PaymentStatus.FAILED) {
      return false;
    }
    return this.completePayment(payment, gatewayReference, metadata);
  }

  private async holdPayment(
    payment: Payment,
    reason: string,
    metadata?: Record<string, unknown>,
  ): Promise<false> {
    this.logger.error(`Funding ${payment.reference} held for compliance: ${reason}`);
    await this.paymentRepo.update(payment.id, {
      status: PaymentStatus.FAILED,
      metadata: {
        ...(payment.metadata ?? {}),
        ...(metadata ?? {}),
        complianceHold: true,
        holdReason: reason,
      },
    });
    await this.notificationsService.create({
      userId: payment.userId,
      event: NotificationEvent.SECURITY_ALERT,
      title: 'Wallet funding on hold',
      body: `${reason} Contact support so we can return the money.`,
      metadata: { reference: payment.reference },
    });
    void this.adminAlerts.alert({
      title: 'Wallet funding on hold',
      message: `Funding ${payment.reference} (${formatNaira(Number(payment.amount))}) was put on hold for user ${payment.userId}. Reason: ${reason}`,
      metadata: { reference: payment.reference, userId: payment.userId },
    });
    return false;
  }

  private async completePayment(
    payment: Payment,
    gatewayReference?: string,
    metadata?: Record<string, unknown>,
  ): Promise<boolean> {
    const grossAmount = Number(payment.amount);
    const feeSettings = await this.getFundingFee();
    const storedFee = payment.metadata?.['feeKobo'];
    const feeKobo =
      storedFee !== undefined && Number.isFinite(Number(storedFee))
        ? Math.min(Math.max(0, Math.round(Number(storedFee))), grossAmount)
        : this.feeForAmount(grossAmount, feeSettings);
    const creditAmount = grossAmount - feeKobo;
    if (creditAmount <= 0) {
      return this.holdPayment(
        payment,
        `The funding amount does not cover the platform fee of ${formatNaira(feeKobo)}.`,
        metadata,
      );
    }

    const user = await this.usersService.findByIdWithKycOrFail(payment.userId);
    const limit = getTierLimit(effectiveWalletTier(user));
    const paymentMetadata = {
      ...(payment.metadata ?? {}),
      ...(metadata ?? {}),
      feeKobo,
      creditedAmountKobo: creditAmount,
    };
    const description =
      payment.gateway === 'monnify' ? 'Wallet funding (bank transfer)' : 'Wallet funding';

    // The status change, balance cap check and wallet credit run in one
    // transaction, so a crash can never mark a payment paid without crediting.
    const qr = this.dataSource.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();
    let holdReason: string | null = null;
    let settled = false;
    try {
      const lockedPayment = await qr.manager
        .createQueryBuilder(Payment, 'p')
        .setLock('pessimistic_write')
        .where('p.id = :id', { id: payment.id })
        .getOne();
      if (
        !lockedPayment ||
        lockedPayment.status === PaymentStatus.COMPLETED ||
        lockedPayment.status === PaymentStatus.FAILED
      ) {
        await qr.rollbackTransaction();
        return false;
      }
      const wallet = await qr.manager
        .createQueryBuilder(Wallet, 'wallet')
        .setLock('pessimistic_write')
        .where('wallet.userId = :userId', { userId: payment.userId })
        .getOne();
      if (!wallet) {
        holdReason = 'Wallet not found';
      } else if (wallet.status !== WalletStatus.ACTIVE) {
        holdReason = 'Wallet is not active';
      } else if (
        limit.maxBalanceKobo !== null &&
        Number(wallet.availableBalance) + creditAmount > limit.maxBalanceKobo
      ) {
        holdReason = `This funding would pass your Tier ${limit.tier} wallet limit of ${formatNaira(limit.maxBalanceKobo)}. Verify your BVN and NIN to raise your tier.`;
      }

      if (holdReason) {
        await qr.rollbackTransaction();
      } else {
        await qr.manager.update(
          Payment,
          { id: payment.id },
          {
            status: PaymentStatus.COMPLETED,
            verifiedAt: new Date(),
            gatewayReference: gatewayReference ?? payment.gatewayReference,
            metadata: paymentMetadata,
          } as QueryDeepPartialEntity<Payment>,
        );
        await this.walletsService.creditWithManager(
          qr.manager,
          payment.userId,
          creditAmount,
          LedgerEntryType.WALLET_FUNDING,
          payment.reference,
          description,
        );
        await qr.commitTransaction();
        settled = true;
      }
    } catch (error) {
      await qr.rollbackTransaction().catch(() => undefined);
      this.logger.error(`Credit failed for funding ${payment.reference}`, error as Error);
      void this.adminAlerts.alert({
        title: 'Wallet credit failed after payment',
        message: `Payment ${payment.reference} could not be credited for user ${payment.userId} (${formatNaira(creditAmount)}). Error: ${error instanceof Error ? error.message : String(error)}`,
        metadata: { reference: payment.reference, userId: payment.userId },
      });
      throw error;
    } finally {
      await qr.release();
    }

    if (holdReason) {
      return this.holdPayment(payment, holdReason, metadata);
    }
    if (!settled) return false;

    const feeLine =
      feeKobo > 0
        ? ` A platform fee of ₦${(feeKobo / 100).toFixed(2)} was deducted.`
        : '';
    await this.notificationsService.create({
      userId: payment.userId,
      event: 'WALLET_FUNDED',
      title: 'Wallet funded',
      body: `Your wallet has been credited with ₦${(creditAmount / 100).toFixed(2)}.${feeLine}`,
      metadata: { reference: payment.reference, feeKobo, creditedAmountKobo: creditAmount },
    });

    return true;
  }

  /** Paystack webhook processor — assumes signature already verified. */
  async handlePaystackWebhook(event: { event: string; data: Record<string, unknown> }): Promise<void> {
    if (event.event !== WEBHOOK_EVENT_TYPE) return;
    const reference = event.data['reference'];
    const gatewayReference = event.data['id'];
    if (typeof reference !== 'string') return;
    const payment = await this.paymentRepo.findOne({ where: { reference } });
    if (!payment) {
      this.logger.warn(`Paystack webhook for unknown reference ${reference}`);
      return;
    }
    const status = String(event.data['status'] ?? '').toLowerCase();
    if (status && status !== 'success') return;
    const currency = String(event.data['currency'] ?? 'NGN').toUpperCase();
    const paidKobo = Math.round(Number(event.data['amount'] ?? 0));
    if (
      currency !== 'NGN' ||
      !Number.isFinite(paidKobo) ||
      paidKobo !== Math.round(Number(payment.amount))
    ) {
      if (
        payment.status === PaymentStatus.COMPLETED ||
        payment.status === PaymentStatus.FAILED
      ) {
        return;
      }
      await this.holdPayment(
        payment,
        `Paystack reported ${currency} ${(paidKobo / 100).toFixed(2)} but the payment was for NGN ${(Number(payment.amount) / 100).toFixed(2)}.`,
        { paystackStatus: status || null, paystackAmountKobo: paidKobo, paystackCurrency: currency },
      );
      return;
    }
    await this.settleSuccessfulPayment(
      reference,
      gatewayReference != null ? String(gatewayReference) : undefined,
    );
  }

  /** Monnify webhook: SUCCESSFUL_TRANSACTION for a reserved-account transfer. */
  async handleMonnifyWebhook(rawBody: Buffer, signature: string | undefined): Promise<void> {
    if (!this.monnifyClient.isConfigured()) {
      throw new BadRequestException('Payment gateway not configured');
    }
    const hasSignature = typeof signature === 'string' && signature.length > 0;
    if (hasSignature) {
      if (!this.monnifyClient.verifyWebhookSignature(rawBody, signature)) {
        this.logger.warn('Rejected Monnify webhook: signature mismatch');
        void this.adminAlerts.alert({
          title: 'Webhook rejected: Monnify signature mismatch',
          message: 'A Monnify webhook arrived with an invalid signature and was rejected.',
          metadata: { provider: 'monnify' },
        });
        throw new BadRequestException('Invalid signature');
      }
    } else if (this.fundingConfig.environment === 'production') {
      throw new BadRequestException('Invalid webhook request');
    } else {
      this.logger.warn('Monnify webhook has no signature header (allowed outside production)');
    }

    let parsed: {
      eventType?: string;
      eventId?: string;
      eventData?: Record<string, unknown>;
    };
    try {
      parsed = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new BadRequestException('Invalid webhook payload');
    }

    if (parsed.eventType !== 'SUCCESSFUL_TRANSACTION') return;
    const data = (parsed.eventData ?? {}) as Record<string, unknown>;
    const status = String(data['paymentStatus'] ?? '').toUpperCase();
    if (status && !['PAID', 'SUCCESSFUL', 'SUCCESS'].includes(status)) return;

    // Monnify sends amountPaid in naira.
    const amountNaira = Number(data['amountPaid'] ?? data['totalPayable'] ?? 0);
    const amountKobo = Math.round(amountNaira * 100);
    if (!Number.isFinite(amountKobo) || amountKobo <= 0) return;

    const product = (data['product'] ?? {}) as Record<string, unknown>;
    const destination = (data['destinationAccountInformation'] ?? {}) as Record<
      string,
      unknown
    >;
    const accountReference =
      typeof data['accountReference'] === 'string'
        ? data['accountReference']
        : typeof product['reference'] === 'string'
          ? product['reference']
          : typeof destination['accountReference'] === 'string'
            ? destination['accountReference']
            : undefined;
    const accountNumber =
      typeof data['accountNumber'] === 'string'
        ? data['accountNumber']
        : typeof destination['accountNumber'] === 'string'
          ? destination['accountNumber']
          : undefined;

    const transactionReference = data['transactionReference'];
    const paymentReference = data['paymentReference'];
    const reference = String(
      paymentReference ?? transactionReference ?? `MN-${randomUUID().slice(0, 12)}`,
    );

    let virtualAccount = await this.findVirtualAccount(
      'monnify',
      accountReference,
      accountNumber,
    );
    if (!virtualAccount) {
      // Dynamic (one-time) account transfers may not carry the account number
      // in the webhook. Match the pending payment by its reference instead.
      const byRef =
        typeof paymentReference === 'string' && paymentReference
          ? await this.paymentRepo.findOne({ where: { reference: paymentReference } })
          : null;
      const byTxn =
        !byRef && transactionReference != null
          ? await this.paymentRepo.findOne({
              where: { gatewayReference: String(transactionReference) },
            })
          : null;
      const paymentMatch = byRef ?? byTxn;
      if (paymentMatch && paymentMatch.metadata?.['dynamicAccount'] === true) {
        virtualAccount = {
          userId: paymentMatch.userId,
          walletId: paymentMatch.walletId,
          accountReference: paymentMatch.reference,
          accountNumber: accountNumber ?? '',
          provider: 'monnify',
          bankName: '',
          accountName: '',
          status: 'DYNAMIC',
          metadata: paymentMatch.metadata,
        } as unknown as VirtualAccount;
      }
    }
    if (!virtualAccount) {
      const label = parsed.eventId ?? data['paymentReference'] ?? 'unknown';
      this.logger.warn(`Monnify transfer does not match any funding account: ${label}`);
      void this.adminAlerts.alert({
        title: 'Unmatched Monnify transfer received',
        message: `A Monnify transfer of ${formatNaira(amountKobo)} arrived but no funding account matched (event ${label}). Check the Monnify dashboard and credit the customer manually if needed.`,
        metadata: { provider: 'monnify', eventId: label, amountKobo },
      });
      return;
    }

    const sources = Array.isArray(data['paymentSourceInformation'])
      ? (data['paymentSourceInformation'] as Array<Record<string, unknown>>)
      : [];
    const sender = sources[0] ?? {};

    await this.handleIncomingTransfer({
      gateway: 'monnify',
      eventId: String(
        parsed.eventId ?? transactionReference ?? paymentReference ?? reference,
      ),
      reference,
      amountKobo,
      gatewayReference:
        transactionReference != null ? String(transactionReference) : undefined,
      virtualAccount,
      metadata: {
        provider: 'monnify',
        accountReference: virtualAccount.accountReference,
        accountNumber: virtualAccount.accountNumber,
        sender: {
          accountName: sender['accountName'] ?? null,
          accountNumber: sender['accountNumber'] ?? null,
          bankName: sender['bankName'] ?? null,
        },
        paymentMethod: data['paymentMethod'] ?? null,
        currency: data['currency'] ?? 'NGN',
        paidOn: data['paidOn'] ?? null,
      },
      raw: parsed as Record<string, unknown>,
    });
  }

  /** Ask Monnify again about one pending payment. */
  async requeryMonnifyPaymentById(paymentId: string): Promise<FundingRequeryResult> {
    const payment = await this.paymentRepo.findOne({ where: { id: paymentId } });
    if (!payment) throw new NotFoundException('Payment not found');
    return this.requeryMonnifyPaymentRecord(payment);
  }

  /** Customer check for one of their own payments (for example a dynamic account). */
  async requeryMonnifyPaymentForCustomer(
    userId: string,
    reference: string,
  ): Promise<FundingRequeryResult> {
    const payment = await this.paymentRepo.findOne({
      where: { reference, userId },
    });
    if (!payment) throw new NotFoundException('Payment not found');
    return this.requeryMonnifyPaymentRecord(payment);
  }

  /**
   * Customer check for their static reserved account. Reads the transfers on
   * the account from Monnify and credits any paid transfer the webhook missed.
   */
  async requeryMonnifyAccountForCustomer(
    userId: string,
  ): Promise<{ summary: FundingUserRequerySummary; message: string }> {
    const summary = await this.requeryMonnifyForUser(userId);
    let message = 'No new transfer was found yet. Check again in a moment.';
    if (summary.credited > 0) {
      message =
        summary.credited === 1
          ? 'Monnify confirms your transfer. Your wallet was credited.'
          : `Monnify confirms your transfers. ${summary.credited} payments were credited to your wallet.`;
    } else if (summary.held > 0) {
      message =
        'Monnify confirms a transfer, but it is on hold for a manual check. Support has been alerted.';
    } else if (summary.errors.length > 0) {
      message = summary.errors[0] ?? message;
    } else if (summary.stillPending > 0) {
      message = 'Monnify shows your payment as still pending. Check again in a moment.';
    } else if (summary.alreadyCredited > 0) {
      message = 'This transfer was already added to your wallet.';
    }
    return { summary, message };
  }

  /**
   * Monnify payments a staff member may want to check: newest first, filtered
   * by status (OPEN = pending, processing or abandoned) and a text search.
   */
  async listFundingPayments(filter: {
    status?: string;
    search?: string;
    limit?: number;
  }): Promise<FundingPaymentRow[]> {
    const limit = Math.min(Math.max(Math.round(filter.limit ?? 20), 1), 100);
    const status = (filter.status ?? '').toUpperCase();
    const qb = this.paymentRepo
      .createQueryBuilder('p')
      .leftJoinAndSelect('p.user', 'u')
      .where('p.gateway = :gateway', { gateway: 'monnify' })
      .orderBy('p.createdAt', 'DESC')
      .take(limit);
    if (status === 'OPEN') {
      qb.andWhere('p.status IN (:...openStatuses)', {
        openStatuses: [PaymentStatus.PENDING, PaymentStatus.PROCESSING, PaymentStatus.ABANDONED],
      });
    } else if (status && status !== 'ALL') {
      qb.andWhere('p.status = :status', { status });
    }
    const search = filter.search?.trim();
    if (search) {
      qb.andWhere(
        `(p.reference ILIKE :search OR p."gatewayReference" ILIKE :search OR u.email ILIKE :search OR u.phone ILIKE :search OR u."firstName" ILIKE :search OR u."lastName" ILIKE :search)`,
        { search: `%${search}%` },
      );
    }
    const payments = await qb.getMany();
    return payments.map((payment) => ({
      id: payment.id,
      userId: payment.userId,
      customerName: payment.user
        ? `${payment.user.firstName ?? ''} ${payment.user.lastName ?? ''}`.trim() || null
        : null,
      customerEmail: payment.user?.email ?? null,
      customerPhone: payment.user?.phone ?? null,
      reference: payment.reference,
      amount: Number(payment.amount),
      status: payment.status,
      gatewayReference: payment.gatewayReference,
      dynamic: payment.metadata?.['dynamicAccount'] === true,
      createdAt: payment.createdAt,
      verifiedAt: payment.verifiedAt,
      lastRequeryAt:
        typeof payment.metadata?.['lastRequeryAt'] === 'string'
          ? (payment.metadata['lastRequeryAt'] as string)
          : null,
      lastRequeryStatus:
        typeof payment.metadata?.['lastRequeryStatus'] === 'string'
          ? (payment.metadata['lastRequeryStatus'] as string)
          : null,
      requeryAttempts: Number(payment.metadata?.['requeryAttempts'] ?? 0) || 0,
    }));
  }

  /**
   * Background job: ask Monnify about pending payments whose webhook has not
   * arrived. A payment that Monnify reports as paid is credited once through
   * the same path as the webhook.
   */
  async requeryPendingMonnifyPayments(): Promise<PendingFundingRequerySummary> {
    const summary: PendingFundingRequerySummary = {
      checked: 0,
      credited: 0,
      stillPending: 0,
      failed: 0,
      errors: 0,
    };
    if (this.provider !== 'monnify' || !this.monnifyClient.isConfigured()) return summary;
    const now = Date.now();
    const oldest = new Date(now - MONNIFY_REQUERY_WINDOW_MS);
    const newest = new Date(now - MONNIFY_REQUERY_MIN_AGE_MS);
    const candidates = await this.paymentRepo
      .createQueryBuilder('p')
      .where('p.gateway = :gateway', { gateway: 'monnify' })
      .andWhere('p.status IN (:...statuses)', {
        statuses: [PaymentStatus.PENDING, PaymentStatus.PROCESSING, PaymentStatus.ABANDONED],
      })
      .andWhere('p.createdAt >= :oldest AND p.createdAt <= :newest', { oldest, newest })
      .andWhere("COALESCE((p.metadata->>'requeryAttempts')::int, 0) < :maxAttempts", {
        maxAttempts: MONNIFY_REQUERY_MAX_ATTEMPTS,
      })
      .orderBy('p.createdAt', 'ASC')
      .take(MONNIFY_REQUERY_BATCH_SIZE)
      .getMany();
    for (const payment of candidates) {
      summary.checked += 1;
      try {
        const result = await this.requeryMonnifyPaymentRecord(payment);
        if (result.status === 'credited' || result.status === 'already-completed') {
          summary.credited += 1;
        } else if (result.status === 'failed') {
          summary.failed += 1;
        } else {
          summary.stillPending += 1;
        }
      } catch (error) {
        summary.errors += 1;
        this.logger.warn(
          `Monnify requery failed for ${payment.reference}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (summary.checked > 0) {
      this.logger.log(
        `Monnify requery sweep: ${summary.checked} checked, ${summary.credited} credited, ${summary.stillPending} still pending, ${summary.failed} failed, ${summary.errors} error(s)`,
      );
    }
    return summary;
  }

  /**
   * Staff check for one customer complaint: read the static account
   * transactions from Monnify and credit any paid transfer we missed, then
   * check the customer's pending one-time accounts.
   */
  async requeryMonnifyForUser(userId: string): Promise<FundingUserRequerySummary> {
    if (this.provider !== 'monnify' || !this.monnifyClient.isConfigured()) {
      throw new ServiceUnavailableException('Monnify is not configured');
    }
    const summary: FundingUserRequerySummary = {
      accountsChecked: 0,
      transactionsSeen: 0,
      credited: 0,
      alreadyCredited: 0,
      pendingChecked: 0,
      stillPending: 0,
      held: 0,
      errors: [],
    };
    const accounts = await this.virtualAccountRepo.find({
      where: { userId, provider: 'monnify', status: 'ACTIVE' },
    });
    for (const account of accounts) {
      summary.accountsChecked += 1;
      let records: MonnifyTransactionRecord[] = [];
      try {
        records = await this.monnifyClient.getReservedAccountTransactions(
          account.accountReference,
        );
      } catch (error) {
        summary.errors.push(
          `Could not read Monnify transactions for account ${account.accountNumber}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        continue;
      }
      for (const record of records) {
        if (!MONNIFY_PAID_STATUSES.includes(record.paymentStatus)) continue;
        const amountKobo = Math.round(record.amountPaid * 100);
        if (amountKobo <= 0) continue;
        const reference = (record.paymentReference ?? record.transactionReference ?? '').slice(0, 100);
        if (!reference) continue;
        summary.transactionsSeen += 1;
        const existing = await this.paymentRepo.findOne({ where: { reference } });
        if (existing?.status === PaymentStatus.COMPLETED) {
          summary.alreadyCredited += 1;
          continue;
        }
        if (existing?.status === PaymentStatus.FAILED) {
          summary.held += 1;
          continue;
        }
        try {
          await this.handleIncomingTransfer({
            gateway: 'monnify',
            eventId: `REQUERY-${record.transactionReference ?? reference}-${Date.now()}`,
            reference,
            amountKobo,
            gatewayReference: record.transactionReference ?? undefined,
            virtualAccount: account,
            metadata: this.monnifyTransferMetadata(record, {
              accountReference: account.accountReference,
              accountNumber: account.accountNumber,
              requeryAt: new Date().toISOString(),
            }),
            raw: record.raw,
          });
          const updated = await this.paymentRepo.findOne({ where: { reference } });
          if (updated?.status === PaymentStatus.COMPLETED) {
            summary.credited += 1;
          } else if (updated?.status === PaymentStatus.FAILED) {
            summary.held += 1;
          } else {
            summary.errors.push(
              `Monnify reports ${formatNaira(amountKobo)} paid (${reference}) but the wallet was not credited.`,
            );
          }
        } catch (error) {
          summary.errors.push(
            `Could not credit ${formatNaira(amountKobo)} (${reference}): ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }

    const pending = await this.paymentRepo.find({
      where: {
        userId,
        gateway: 'monnify',
        status: In([PaymentStatus.PENDING, PaymentStatus.PROCESSING, PaymentStatus.ABANDONED]),
      },
      order: { createdAt: 'DESC' },
      take: 10,
    });
    for (const payment of pending) {
      summary.pendingChecked += 1;
      try {
        const result = await this.requeryMonnifyPaymentRecord(payment);
        if (result.status === 'credited') summary.credited += 1;
        else if (result.status === 'failed') summary.held += 1;
        else if (result.status === 'still-pending') summary.stillPending += 1;
      } catch (error) {
        summary.errors.push(
          `Could not check payment ${payment.reference}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    return summary;
  }

  /** Check one payment record against Monnify and credit it when paid. */
  private async requeryMonnifyPaymentRecord(payment: Payment): Promise<FundingRequeryResult> {
    const at = new Date().toISOString();
    const base = { reference: payment.reference, at };
    if (payment.gateway !== 'monnify') {
      return {
        ...base,
        status: 'not-monnify',
        providerStatus: null,
        message: 'This payment was not made with Monnify.',
      };
    }
    if (payment.status === PaymentStatus.COMPLETED) {
      return {
        ...base,
        status: 'already-completed',
        providerStatus: null,
        message: 'This payment is already credited.',
      };
    }
    if (payment.status === PaymentStatus.FAILED) {
      return {
        ...base,
        status: 'failed',
        providerStatus: null,
        message:
          'This payment is failed or on hold. An admin can check it in the Monnify dashboard.',
      };
    }
    if (!this.monnifyClient.isConfigured()) {
      throw new ServiceUnavailableException('Monnify is not configured');
    }

    const meta = payment.metadata ?? {};
    const attempts = Number(meta['requeryAttempts'] ?? 0) || 0;
    const lastRequery = { requeryAttempts: attempts + 1, lastRequeryAt: at };
    const transactionReference =
      typeof meta['monnifyTransactionReference'] === 'string' && meta['monnifyTransactionReference']
        ? meta['monnifyTransactionReference']
        : payment.gatewayReference;
    const saveRequeryMeta = async (extra: Record<string, unknown>): Promise<void> => {
      const fresh = await this.paymentRepo.findOne({
        where: { id: payment.id },
        select: ['id', 'metadata'],
      });
      await this.paymentRepo.update(payment.id, {
        metadata: { ...(fresh?.metadata ?? meta), ...lastRequery, ...extra },
      } as QueryDeepPartialEntity<Payment>);
    };

    if (!transactionReference) {
      await saveRequeryMeta({ lastRequeryStatus: 'NO_REFERENCE' });
      return {
        ...base,
        status: 'no-transaction',
        providerStatus: null,
        message:
          'No Monnify transaction reference is stored for this payment. Check the Monnify dashboard.',
      };
    }

    let record: MonnifyTransactionRecord | null;
    try {
      record = await this.monnifyClient.getTransactionStatus(transactionReference);
    } catch (error) {
      await saveRequeryMeta({
        lastRequeryError: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    if (!record) {
      await saveRequeryMeta({ lastRequeryStatus: 'NOT_FOUND' });
      return {
        ...base,
        status: 'no-transaction',
        providerStatus: null,
        message: 'Monnify has no record of this transaction yet.',
      };
    }

    const providerStatus = record.paymentStatus || 'UNKNOWN';
    const amountKobo = Math.round(record.amountPaid * 100);
    await saveRequeryMeta({ lastRequeryStatus: providerStatus, lastRequeryAmountKobo: amountKobo });

    if (!MONNIFY_PAID_STATUSES.includes(providerStatus)) {
      const failed = MONNIFY_FAILED_STATUSES.includes(providerStatus);
      return {
        ...base,
        status: failed ? 'failed' : 'still-pending',
        providerStatus,
        amountPaidKobo: amountKobo,
        message: failed
          ? `Monnify shows this payment as ${providerStatus}. Nothing was credited.`
          : `Monnify shows this payment as ${providerStatus}. The money has not arrived yet.`,
      };
    }
    if (amountKobo <= 0) {
      return {
        ...base,
        status: 'failed',
        providerStatus,
        amountPaidKobo: 0,
        message:
          'Monnify shows the payment as paid, but with a zero amount. Check the Monnify dashboard.',
      };
    }

    let virtualAccount = await this.virtualAccountRepo.findOne({
      where: { provider: 'monnify', accountReference: payment.reference },
    });
    if (!virtualAccount) {
      virtualAccount = {
        userId: payment.userId,
        walletId: payment.walletId,
        accountReference: payment.reference,
        accountNumber: record.accountNumber ?? '',
        provider: 'monnify',
        bankName: '',
        accountName: '',
        status: 'DYNAMIC',
        metadata: payment.metadata,
      } as unknown as VirtualAccount;
    }

    try {
      await this.handleIncomingTransfer({
        gateway: 'monnify',
        eventId: `REQUERY-${record.transactionReference ?? transactionReference}-${Date.now()}`,
        reference: payment.reference,
        amountKobo,
        gatewayReference: record.transactionReference ?? transactionReference,
        virtualAccount,
        metadata: this.monnifyTransferMetadata(record, {
          accountReference: virtualAccount.accountReference,
          accountNumber: virtualAccount.accountNumber,
          requeryAt: at,
        }),
        raw: record.raw,
      });
    } catch (error) {
      await saveRequeryMeta({
        lastRequeryError: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }

    const updated = await this.paymentRepo.findOne({ where: { id: payment.id } });
    if (updated?.status === PaymentStatus.COMPLETED) {
      return {
        ...base,
        status: 'credited',
        providerStatus,
        amountPaidKobo: amountKobo,
        message: `Monnify confirms ${formatNaira(amountKobo)} was received. The wallet is credited.`,
      };
    }
    if (updated?.status === PaymentStatus.FAILED) {
      return {
        ...base,
        status: 'failed',
        providerStatus,
        amountPaidKobo: amountKobo,
        message:
          'Monnify reports the money arrived, but the credit was put on hold. Check the admin alerts.',
      };
    }
    return {
      ...base,
      status: 'still-pending',
      providerStatus,
      amountPaidKobo: amountKobo,
      message:
        'Monnify reports the money arrived, but the wallet was not credited. Try again or check the admin alerts.',
    };
  }

  /** Shared metadata from a Monnify transaction record. */
  private monnifyTransferMetadata(
    record: MonnifyTransactionRecord,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> {
    const sender = record.paymentSourceInformation[0] ?? {};
    return {
      provider: 'monnify',
      sender: {
        accountName: sender['accountName'] ?? null,
        accountNumber: sender['accountNumber'] ?? null,
        bankName: sender['bankName'] ?? null,
      },
      paymentMethod: record.paymentMethod,
      currency: record.currency || 'NGN',
      paidOn: record.paidOn,
      ...extra,
    };
  }

  private async findVirtualAccount(
    provider: 'monnify',
    accountReference?: string,
    accountNumber?: string,
  ): Promise<VirtualAccount | null> {
    if (accountNumber) {
      const byNumber = await this.virtualAccountRepo.findOne({ where: { provider, accountNumber } });
      if (byNumber) return byNumber;
    }
    if (accountReference) {
      return this.virtualAccountRepo.findOne({ where: { provider, accountReference } });
    }
    return null;
  }

  /**
   * Record the provider event for audit and idempotency, create the funding
   * payment, apply compliance checks, then credit the wallet once.
   */
  private async handleIncomingTransfer(input: {
    gateway: 'monnify';
    eventId: string;
    reference: string;
    amountKobo: number;
    gatewayReference?: string;
    virtualAccount: VirtualAccount;
    metadata: Record<string, unknown>;
    raw: Record<string, unknown>;
  }): Promise<boolean> {
    const event = this.webhookRepo.create({
      providerId: input.gateway,
      eventId: input.eventId.slice(0, 255),
      eventType: 'TRANSFER',
      payload: input.raw,
      signature: null,
      processed: false,
    });
    try {
      await this.webhookRepo.save(event);
    } catch (error) {
      if (isUniqueViolation(error)) {
        this.logger.log(`Duplicate ${input.gateway} webhook ${input.eventId} ignored`);
        return false;
      }
      throw error;
    }

    const reference = input.reference.slice(0, 100);
    let payment = await this.paymentRepo.findOne({ where: { reference } });
    if (payment) {
      if (payment.status === PaymentStatus.COMPLETED || payment.status === PaymentStatus.FAILED) {
        await this.markEventProcessed(event.id);
        return false;
      }
      // A one-time dynamic account asks for an exact amount. Never credit more
      // than the customer actually paid; hold it for a manual check instead.
      if (
        payment.metadata?.['dynamicAccount'] === true &&
        Math.round(input.amountKobo) !== Math.round(Number(payment.amount))
      ) {
        await this.holdPayment(
          payment,
          `The transfer received (${formatNaira(input.amountKobo)}) did not match the requested amount (${formatNaira(Number(payment.amount))}).`,
          input.metadata,
        );
        await this.markEventProcessed(event.id);
        return false;
      }
      await this.paymentRepo.update(payment.id, {
        gateway: input.gateway,
        gatewayReference: input.gatewayReference ?? payment.gatewayReference,
        metadata: { ...(payment.metadata ?? {}), ...input.metadata },
      } as QueryDeepPartialEntity<Payment>);
      payment.gateway = input.gateway;
      payment.gatewayReference = input.gatewayReference ?? payment.gatewayReference;
      payment.metadata = { ...(payment.metadata ?? {}), ...input.metadata };
    } else {
      payment = await this.paymentRepo.save(
        this.paymentRepo.create({
          userId: input.virtualAccount.userId,
          walletId: input.virtualAccount.walletId,
          reference,
          amount: input.amountKobo,
          status: PaymentStatus.PENDING,
          gateway: input.gateway,
          gatewayReference: input.gatewayReference ?? null,
          metadata: input.metadata,
        }),
      );
    }

    try {
      const settled = await this.completePayment(payment, input.gatewayReference, input.metadata);
      await this.markEventProcessed(event.id);
      return settled;
    } catch (error) {
      this.logger.error(
        `Failed to credit wallet for ${input.gateway} transfer ${reference}`,
        error as Error,
      );
      throw error;
    }
  }

  private async markEventProcessed(id: string): Promise<void> {
    await this.webhookRepo.update(id, { processed: true, processedAt: new Date() });
  }

  /**
   * Close one-time dynamic accounts that are past their expiry time. The
   * pending payment is marked ABANDONED, not FAILED, so a late webhook can
   * still credit the customer if the transfer actually arrived. No ledger
   * hold exists for dynamic funding (money is credited only on success).
   */
  async expireStaleDynamicAccounts(): Promise<{ expired: number }> {
    const now = Date.now();
    const pending = await this.paymentRepo
      .createQueryBuilder('p')
      .where('p.status = :status', { status: PaymentStatus.PENDING })
      .andWhere("p.metadata->>'dynamicAccount' = 'true'")
      .orderBy('p.createdAt', 'ASC')
      .take(500)
      .getMany();

    let expired = 0;
    for (const payment of pending) {
      const rawExpiry = payment.metadata?.['dynamicAccountExpiresOn'];
      let expiresAt = typeof rawExpiry === 'string' ? new Date(rawExpiry).getTime() : NaN;
      if (!Number.isFinite(expiresAt)) {
        expiresAt = payment.createdAt.getTime() + DYNAMIC_ACCOUNT_DEFAULT_TTL_MS;
      }
      if (expiresAt + DYNAMIC_ACCOUNT_GRACE_MS > now) continue;

      const result = await this.paymentRepo.update(
        { id: payment.id, status: PaymentStatus.PENDING },
        {
          status: PaymentStatus.ABANDONED,
          metadata: {
            ...(payment.metadata ?? {}),
            dynamicAccountExpiredAt: new Date(now).toISOString(),
          },
        } as QueryDeepPartialEntity<Payment>,
      );
      if (result.affected) {
        expired += 1;
        await this.virtualAccountRepo.update(
          { accountReference: payment.reference, provider: 'monnify', status: 'DYNAMIC' },
          { status: 'EXPIRED' },
        );
      }
    }
    if (expired > 0) {
      this.logger.log(`Expired ${expired} stale dynamic funding account(s)`);
    }
    return { expired };
  }

  /**
   * Dev-only: simulate a successful gateway charge for an existing pending
   * payment. No-ops when a real gateway is configured.
   */
  async simulatePayment(userId: string, reference: string): Promise<{ settled: boolean }> {
    if (!this.isSimulated) {
      throw new BadRequestException('Simulation is only available in development mode');
    }
    const payment = await this.paymentRepo.findOne({ where: { reference } });
    if (!payment || payment.userId !== userId) {
      throw new BadRequestException('Payment not found');
    }
    const settled = await this.settleSuccessfulPayment(reference, `SIM-${randomUUID().slice(0, 8)}`);
    return { settled };
  }
}

function isUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const asCode = error as { code?: string; driverError?: { code?: string } };
  return asCode.code === '23505' || asCode.driverError?.code === '23505';
}
