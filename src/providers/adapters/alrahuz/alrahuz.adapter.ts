import {
  AirtimePurchaseRequest,
  DataPurchaseRequest,
  CablePurchaseRequest,
  ElectricityPurchaseRequest,
  CustomerVerificationRequest,
  ProviderTransactionResult,
  MeterType,
} from '@vtu/types';
import { BillPaymentProvider } from '../../interfaces/bill-payment-provider.interface';

/**
 * AlrahuzData aggregator adapter.
 *
 * API reference: https://documenter.getpostman.com/view/18957639/2s9YR6buRK
 * - Auth: `Authorization: Token <API_KEY>` on every request.
 * - Base: https://alrahuzdata.com.ng/api
 * - User detail / wallet float: GET /user/
 * - Airtime (POST): /topup/  { network, amount, mobile_number, Ported_number, airtime_type: "VTU" }
 * - Data (POST): /data/     { network, mobile_number, plan, Ported_number }
 * - Electricity (POST): /billpayment/ { disco_name, amount, meter_number, MeterType } (1 prepaid, 2 postpaid)
 *   Query: GET /billpayment/<id>/
 * - Cable (POST): /cablesub/ { cablename, cableplan, smart_card_number }
 *   Query: GET /cablesub/<id>/ · Bouquet catalogue: GET /cable/
 * - Validate meter: GET /validatemeter?meternumber=&disconame=&mtype=  → { invalid, name, address }
 * - Validate IUC:  GET /validateiuc?smart_card_number=&cablename=       → { invalid, name, address }
 * - Education PIN (POST): /epin/ { exam_name: "WAEC"|"NECO"|"NABTEB", quantity }
 *
 * Amounts on the wire are NAIRA; our internal money unit is KOBO.
 * Purchases return `{ id, ... , Status: "successful"|"pending"|"failed" }`.
 *
 * IDs (network / disco / cable) are the numeric ids shown in the Alrahuz
 * dashboard dropdowns. The maps below match the standard Alrahuz ordering —
 * verify them against your own dashboard before routing live traffic.
 */

const NETWORK_IDS: Record<string, number> = {
  MTN: 1,
  GLO: 2,
  AIRTEL: 3,
  '9MOBILE': 4,
};

const CABLE_IDS: Record<string, number> = {
  DSTV: 1,
  GOTV: 2,
  STARTIMES: 3,
};

const DISCO_IDS: Record<string, number> = {
  IKEDC: 1,
  EKEDC: 2,
  IBEDC: 3,
  AEDC: 4,
  KEDCO: 5,
  PHED: 6,
  JED: 7,
  KAEDCO: 8,
  EEDC: 9,
};

const NETWORK_NAMES: Record<string, string> = {
  MTN: 'MTN',
  GLO: 'Glo',
  AIRTEL: 'Airtel',
  '9MOBILE': '9mobile',
};

const CABLE_NAMES: Record<string, string> = {
  DSTV: 'DSTV',
  GOTV: 'GOtv',
  STARTIMES: 'Startimes',
};

const DISCO_NAMES: Record<string, string> = {
  IKEDC: 'Ikeja Electric',
  EKEDC: 'Eko Electricity',
  IBEDC: 'Ibadan Electricity',
  AEDC: 'Abuja Electricity',
  KEDCO: 'Kano Electricity',
  PHED: 'Port Harcourt Electricity',
  JED: 'Jos Electricity',
  KAEDCO: 'Kaduna Electric',
  EEDC: 'Enugu Electricity',
};

/** Service path used to requery a transaction (prefix stored in providerReference). */
type AlrahuzPath = 'data' | 'topup' | 'billpayment' | 'cablesub';

interface AlrahuzEnvelope {
  [key: string]: unknown;
}

export interface AlrahuzAdapterOptions {
  baseUrl: string;
  apiKey: string;
}

export class AlrahuzAdapter implements BillPaymentProvider {
  private readonly baseUrl: string;
  private readonly apiKey: string;

  constructor(options: AlrahuzAdapterOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
  }

  getName(): string {
    return 'alrahuz';
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  // ─── Low-level helpers ─────────────────────────────────────────

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Authorization: `Token ${this.apiKey}`,
    };
  }

  /** Shared request helper. Network failures surface as `networkError`. */
  private async request(
    method: 'GET' | 'POST',
    path: string,
    options: {
      query?: Record<string, string | number | undefined>;
      body?: Record<string, unknown>;
    } = {},
  ): Promise<{ ok: boolean; status: number; json: AlrahuzEnvelope | null; networkError?: string }> {
    const qs = new URLSearchParams();
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined && value !== null && String(value) !== '') qs.append(key, String(value));
    }
    const query = qs.toString();
    const url = `${this.baseUrl}${path}${query ? `?${query}` : ''}`;

    try {
      const res = await fetch(url, {
        method,
        headers: this.headers(),
        ...(options.body ? { body: JSON.stringify(options.body) } : {}),
        signal: AbortSignal.timeout(45_000),
      });
      let json: AlrahuzEnvelope | null = null;
      try {
        json = (await res.json()) as AlrahuzEnvelope;
      } catch {
        json = null;
      }
      return { ok: res.ok, status: res.status, json };
    } catch (error) {
      const isTimeout = error instanceof Error && error.name === 'TimeoutError';
      return {
        ok: false,
        status: 0,
        json: null,
        networkError: isTimeout
          ? 'Request timed out — transaction state unknown'
          : 'Could not reach service — transaction state unknown',
      };
    }
  }

  private static errorMessage(json: AlrahuzEnvelope | null): string | null {
    if (!json) return null;
    for (const key of ['error', 'Error', 'detail', 'message', 'msg']) {
      const value = json[key];
      if (!value) continue;
      if (typeof value === 'string') return value;
      if (Array.isArray(value)) return value.map((v) => String(v)).join('; ');
      if (typeof value === 'object') return JSON.stringify(value);
    }
    return null;
  }

  private static statusOf(json: AlrahuzEnvelope | null): unknown {
    if (!json) return undefined;
    const pick = (value: unknown): { found: boolean; status?: unknown } => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return { found: false };
      const obj = value as AlrahuzEnvelope;
      for (const key of ['Status', 'transaction_status', 'transactionStatus', 'status']) {
        if (obj[key] !== undefined && obj[key] !== null && obj[key] !== '') {
          return { found: true, status: obj[key] };
        }
      }
      return { found: false };
    };
    // A nested transaction block is more specific than the API envelope, so it
    // wins (e.g. `{ status: "success", data: { status: "pending" } }`).
    const nested = pick(json['data']);
    if (nested.found) return nested.status;
    const nestedTx = pick(json['transaction']);
    if (nestedTx.found) return nestedTx.status;
    return pick(json).status;
  }

  private static referenceOf(json: AlrahuzEnvelope | null): string | undefined {
    if (!json) return undefined;
    const id = json['id'] ?? json['transaction_id'] ?? json['reference'];
    if (id === undefined || id === null || String(id) === '') return undefined;
    return String(id);
  }

  /**
   * Map an Alrahuz response onto our ProviderTransactionResult.
   * - explicit `Status: successful|completed|delivered` → success
   * - `pending` / `processing` / `initiated` → unknown (reconciliation requeries it)
   * - explicit failure tokens (`failed`, `unsuccessful`, `rejected`, …) → failure
   * - unrecognised answers → unknown (never guess success or refund)
   *
   * In `strict` mode (status requery) only an explicit transaction success word
   * counts; a bare `status: "success"` envelope is not a delivery proof, and a
   * 2xx with no status at all stays unknown.
   */
  private classify(
    json: AlrahuzEnvelope | null,
    httpStatus: number,
    servicePath: AlrahuzPath,
    strict = false,
  ): ProviderTransactionResult {
    const providerId = AlrahuzAdapter.referenceOf(json);
    const providerReference = providerId ? `${servicePath}:${providerId}` : undefined;
    const metadata = this.extractMetadata(json);

    // Server-side errors are ambiguous — the request may have been processed.
    if (httpStatus >= 500) {
      return {
        success: false,
        unknown: true,
        providerReference,
        message: AlrahuzAdapter.errorMessage(json) ?? `Service returned HTTP ${httpStatus} — state unknown`,
        metadata,
      };
    }
    const status = AlrahuzAdapter.statusOf(json);
    const errorMessage = AlrahuzAdapter.errorMessage(json);
    const description =
      errorMessage ?? (typeof json?.['message'] === 'string' ? String(json['message']) : undefined);

    const statusText = typeof status === 'string' ? status.trim().toLowerCase() : '';

    // Explicit failure first: "unsuccessful" must never match the success test.
    if (
      status === false ||
      /^(fail|failed|failure|unsuccessful|decline|declined|reject|rejected|refund|refunded|invalid|cancelled|canceled|reversed)$/.test(statusText)
    ) {
      return {
        success: false,
        providerReference,
        message: description ?? 'Provider rejected the transaction',
        metadata,
      };
    }

    const successPattern = strict
      ? /^(successful|successfully|completed?|delivered)$/
      : /^(success|successful|successfully|completed?|delivered)$/;
    if (status === true || successPattern.test(statusText)) {
      return {
        success: true,
        providerReference,
        message: description ?? 'Transaction successful',
        metadata,
      };
    }

    if (/pending|processing|initiated|awaiting|queued|in[\s_-]?progress|review/.test(statusText)) {
      return {
        success: false,
        unknown: true,
        providerReference,
        message: `Transaction still processing: ${description ?? statusText}`,
        metadata,
      };
    }

    // Purchase response with no explicit status: trust a 2xx carrying an id,
    // but never during a requery — there the outcome must be explicit.
    if (!strict && httpStatus >= 200 && httpStatus < 300 && providerId && !errorMessage) {
      return {
        success: true,
        providerReference,
        message: 'Transaction submitted successfully',
        metadata,
      };
    }

    if (errorMessage && httpStatus >= 400 && httpStatus < 500) {
      return {
        success: false,
        providerReference,
        message: description ?? `Service rejected the request (HTTP ${httpStatus})`,
        metadata,
      };
    }

    // Anything else is ambiguous: defer to the next requery instead of guessing.
    return {
      success: false,
      unknown: true,
      providerReference,
      message: `Transaction state unclear: ${description ?? (statusText || `HTTP ${httpStatus}`)}`,
      metadata,
    };
  }

  /** Pull useful fields (electricity token, units, PINs, …) out of a response. */
  private extractMetadata(json: AlrahuzEnvelope | null): Record<string, unknown> {
    const meta: Record<string, unknown> = {};
    if (!json) return meta;

    const token =
      json['token'] ?? json['Token'] ?? json['meter_token'] ?? json['purchased_token'] ?? json['Token_units'];
    if (typeof token === 'string' && token) meta['token'] = token;

    const units = json['units'] ?? json['Units'] ?? json['unit'] ?? json['token_amount'];
    if (units !== undefined && units !== null && String(units) !== '') meta['units'] = String(units);

    const pin = json['pin'] ?? json['Pin'];
    if (typeof pin === 'string' && pin) meta['pin'] = pin;

    return meta;
  }

  /** Pairgate-style envelope so existing verify flows (service + UI) read it. */
  private verificationEnvelope(
    valid: boolean,
    customerName?: string,
    customerAddress?: string,
    error?: string,
  ): Record<string, unknown> {
    return {
      code: valid ? 200 : 400,
      status: valid ? 'success' : 'failed',
      valid,
      data: {
        status: valid,
        ...(customerName ? { customer_name: customerName } : {}),
        ...(customerAddress ? { customer_address: customerAddress } : {}),
      },
      ...(customerName ? { customerName } : {}),
      ...(customerAddress ? { customerAddress } : {}),
      ...(error ? { error } : {}),
    };
  }

  /**
   * Interpret a validate{meter,iuc} response. Alrahuz answers with
   * `{ invalid, name, address }` for a real check but `{ detail: "Invalid token." }`
   * when the API key is wrong — so verification is fail-closed: only an explicit
   * non-invalid response carrying a customer name counts as valid.
   */
  private verificationFromJson(json: AlrahuzEnvelope | null): Record<string, unknown> {
    if (!json) return this.verificationEnvelope(false, undefined, undefined, 'Could not verify this customer');

    const invalid = json['invalid'] === true || String(json['invalid']).toLowerCase() === 'true';
    const name = json['name'] ?? json['customer_name'] ?? json['customerName'];
    const address = json['address'] ?? json['customer_address'] ?? json['customerAddress'];

    if (invalid) {
      return this.verificationEnvelope(
        false,
        undefined,
        undefined,
        'Invalid number — check it and try again.',
      );
    }

    // No customer name (error envelope, wrong key, unexpected shape) ⇒ not verified.
    if (!name) {
      const message =
        AlrahuzAdapter.errorMessage(json) ?? 'Could not verify this customer — no customer record returned.';
      return this.verificationEnvelope(false, undefined, undefined, message);
    }

    return this.verificationEnvelope(
      true,
      String(name),
      address ? String(address) : undefined,
    );
  }

  /** Alrahuz expects 11-digit local (0803…) numbers. */
  private toLocalPhone(phone: string): string {
    const digits = phone.replace(/\s+/g, '');
    if (/^\+234\d{10}$/.test(digits)) return `0${digits.slice(4)}`;
    if (/^234\d{10}$/.test(digits)) return `0${digits.slice(3)}`;
    return phone;
  }

  private static toNaira(kobo: number): number {
    return Math.round(kobo) / 100;
  }

  // ─── Airtime ───────────────────────────────────────────────────

  async getAirtimeNetworks(): Promise<Array<{ code: string; name: string }>> {
    return Object.keys(NETWORK_IDS).map((code) => ({ code, name: NETWORK_NAMES[code] ?? code }));
  }

  async purchaseAirtime(request: AirtimePurchaseRequest): Promise<ProviderTransactionResult> {
    const network = NETWORK_IDS[request.networkCode];
    if (!network) {
      return { success: false, message: `Network ${request.networkCode} is not supported` };
    }
    if (request.amount / 100 < 50) {
      return { success: false, message: 'Service requires a minimum airtime purchase of ₦50' };
    }

    const { ok, status, json, networkError } = await this.request('POST', '/topup/', {
      body: {
        network,
        amount: AlrahuzAdapter.toNaira(request.amount),
        mobile_number: this.toLocalPhone(request.phoneNumber),
        Ported_number: true,
        airtime_type: 'VTU',
      },
    });
    if (networkError) return { success: false, unknown: true, message: networkError };
    if (!json) return { success: false, message: `Service returned HTTP ${status} with a non-JSON body` };
    // Airtime transactions are requeried through the /data/ endpoint (per docs).
    return this.classify(json, ok ? 200 : status, 'data');
  }

  // ─── Data ──────────────────────────────────────────────────────

  async getDataNetworks(): Promise<Array<{ code: string; name: string }>> {
    return Object.keys(NETWORK_IDS).map((code) => ({ code, name: NETWORK_NAMES[code] ?? code }));
  }

  /**
   * Alrahuz's API exposes no plan catalogue endpoint (plans are chosen by the
   * numeric id shown in the dashboard), so there is nothing live to list here.
   */
  async getDataPlans(_networkCode: string): Promise<unknown[]> {
    return [];
  }

  async purchaseData(request: DataPurchaseRequest): Promise<ProviderTransactionResult> {
    const network = NETWORK_IDS[request.networkCode];
    if (!network) {
      return { success: false, message: `Network ${request.networkCode} is not supported` };
    }

    const plan = /^\d+$/.test(request.planId) ? Number(request.planId) : request.planId;
    const { ok, status, json, networkError } = await this.request('POST', '/data/', {
      body: {
        network,
        mobile_number: this.toLocalPhone(request.phoneNumber),
        plan,
        Ported_number: true,
      },
    });
    if (networkError) return { success: false, unknown: true, message: networkError };
    if (!json) return { success: false, message: `Service returned HTTP ${status} with a non-JSON body` };
    return this.classify(json, ok ? 200 : status, 'data');
  }

  // ─── Cable TV ──────────────────────────────────────────────────

  async getCableProviders(): Promise<unknown[]> {
    return Object.entries(CABLE_IDS).map(([code, id]) => ({
      code,
      name: CABLE_NAMES[code] ?? code,
      serviceId: id,
    }));
  }

  /**
   * Bouquets from GET /cable/. The endpoint returns the dashboard's cable
   * catalogue; entries that carry a provider/cablename field are filtered to
   * the requested provider, untagged entries are kept.
   */
  async getCablePlans(providerCode: string): Promise<unknown[]> {
    const cableId = CABLE_IDS[providerCode];
    if (!cableId) return [];

    const { json } = await this.request('GET', '/cable/');
    const rows: Array<Record<string, unknown>> = [];
    const pushRows = (value: unknown) => {
      if (Array.isArray(value)) {
        for (const row of value) if (row && typeof row === 'object') rows.push(row as Record<string, unknown>);
      }
    };
    if (Array.isArray(json)) pushRows(json);
    else if (json) {
      // Some deployments key the catalogue by provider name (e.g. { "DSTV": [...] }).
      pushRows(json['data'] ?? json['plans'] ?? json['results']);
      for (const [key, value] of Object.entries(json)) {
        if (Array.isArray(value) && key.toLowerCase().includes(providerCode.toLowerCase())) pushRows(value);
      }
    }

    const ownName = (CABLE_NAMES[providerCode] ?? providerCode).toLowerCase();
    return rows
      .filter((row) => {
        const tag = String(row['cablename'] ?? row['cable'] ?? row['provider'] ?? row['network'] ?? '').toLowerCase();
        if (!tag) return true;
        return tag === ownName || tag === providerCode.toLowerCase() || tag === String(cableId);
      })
      .map((row) => {
        const id = row['id'] ?? row['plan_id'] ?? row['cableplan'] ?? row['plan'];
        const priceRaw = Number(String(row['price'] ?? row['amount'] ?? 0).replace(/[^0-9.]/g, '')) || 0;
        const price = Math.round(priceRaw * 100); // naira → kobo
        return {
          id: String(id ?? ''),
          providerPlanId: String(id ?? ''),
          name: String(row['name'] ?? row['plan_name'] ?? row['bouquet'] ?? ''),
          price,
          sellingPrice: price,
          validity: String(row['validity'] ?? row['duration'] ?? ''),
        };
      })
      .filter((row) => row.id);
  }

  async verifyCableCustomer(request: CustomerVerificationRequest): Promise<unknown> {
    const cablename = CABLE_IDS[request.providerCode];
    if (!cablename) {
      return this.verificationEnvelope(false, undefined, undefined, `Cable provider ${request.providerCode} is not supported`);
    }

    const { json, networkError } = await this.request('GET', '/validateiuc/', {
      query: { smart_card_number: request.identifier, cablename },
    });
    if (networkError) return this.verificationEnvelope(false, undefined, undefined, networkError);
    return this.verificationFromJson(json);
  }

  async purchaseCable(request: CablePurchaseRequest): Promise<ProviderTransactionResult> {
    const cablename = CABLE_IDS[request.providerCode];
    if (!cablename) {
      return { success: false, message: `Cable provider ${request.providerCode} is not supported` };
    }

    const { ok, status, json, networkError } = await this.request('POST', '/cablesub/', {
      body: {
        cablename,
        cableplan: /^\d+$/.test(request.planId) ? Number(request.planId) : request.planId,
        smart_card_number: request.smartcardNumber,
      },
    });
    if (networkError) return { success: false, unknown: true, message: networkError };
    if (!json) return { success: false, message: `Service returned HTTP ${status} with a non-JSON body` };
    return this.classify(json, ok ? 200 : status, 'cablesub');
  }

  // ─── Electricity ───────────────────────────────────────────────

  async getElectricityProviders(): Promise<unknown[]> {
    return Object.entries(DISCO_IDS).map(([code, id]) => ({
      code,
      name: DISCO_NAMES[code] ?? code,
      serviceId: id,
    }));
  }

  /** Electricity is amount-driven; there is no tariff catalogue to expose. */
  async getElectricityTariffs(_providerCode: string): Promise<unknown[]> {
    return [];
  }

  async verifyElectricityMeter(
    request: CustomerVerificationRequest & { meterType?: MeterType },
  ): Promise<unknown> {
    const disconame = DISCO_IDS[request.providerCode];
    if (!disconame) {
      return this.verificationEnvelope(false, undefined, undefined, `Disco ${request.providerCode} is not supported`);
    }

    const { json, networkError } = await this.request('GET', '/validatemeter/', {
      query: {
        meternumber: request.identifier,
        disconame,
        mtype: (request.meterType ?? MeterType.PREPAID) === MeterType.POSTPAID ? 2 : 1,
      },
    });
    if (networkError) return this.verificationEnvelope(false, undefined, undefined, networkError);
    return this.verificationFromJson(json);
  }

  async purchaseElectricity(
    request: ElectricityPurchaseRequest,
  ): Promise<ProviderTransactionResult> {
    const disco = DISCO_IDS[request.providerCode];
    if (!disco) {
      return { success: false, message: `Disco ${request.providerCode} is not supported` };
    }
    if (request.amount / 100 < 1000) {
      return { success: false, message: 'Service requires a minimum electricity purchase of ₦1,000' };
    }

    const { ok, status, json, networkError } = await this.request('POST', '/billpayment/', {
      body: {
        disco_name: disco,
        amount: AlrahuzAdapter.toNaira(request.amount),
        meter_number: request.meterNumber,
        MeterType: request.meterType === MeterType.POSTPAID ? 2 : 1,
      },
    });
    if (networkError) return { success: false, unknown: true, message: networkError };
    if (!json) return { success: false, message: `Service returned HTTP ${status} with a non-JSON body` };
    return this.classify(json, ok ? 200 : status, 'billpayment');
  }

  // ─── Wallet float ──────────────────────────────────────────────

  async getProviderBalance(): Promise<{ balance: number; currency: string } | null> {
    const { ok, json } = await this.request('GET', '/user/');
    if (!ok || !json) return null;
    const candidates = [
      json['balance'],
      json['wallet_balance'],
      json['WalletBalance'],
      (json['user'] as Record<string, unknown> | undefined)?.['balance'],
      (json['data'] as Record<string, unknown> | undefined)?.['balance'],
    ];
    for (const candidate of candidates) {
      const balance = Number(candidate);
      if (Number.isFinite(balance)) return { balance, currency: 'NGN' };
    }
    return null;
  }

  // ─── Transaction status ────────────────────────────────────────

  /**
   * Requery by our stored reference (`<path>:<id>`, e.g. `billpayment:123`).
   * Falls back to the other service paths when the hinted one 404s, so
   * references created before a path was corrected still resolve.
   */
  async queryTransaction(providerReference: string): Promise<ProviderTransactionResult> {
    const match = /^([a-z]+):(.+)$/.exec(providerReference);
    const hint = (match?.[1] ?? 'data') as AlrahuzPath;
    const id = match?.[2] ?? providerReference;

    const paths: AlrahuzPath[] = [hint, 'data', 'billpayment', 'cablesub'];
    for (const path of Array.from(new Set(paths))) {
      const { ok, status, json, networkError } = await this.request(
        'GET',
        `/${path}/${encodeURIComponent(id)}`,
      );
      // A transport/auth/server error says nothing about the transaction —
      // leave it UNKNOWN so reconciliation retries instead of refunding.
      if (networkError) return { success: false, unknown: true, message: networkError };
      if (status === 401 || status === 403 || status >= 500) {
        return {
          success: false,
          unknown: true,
          message:
            AlrahuzAdapter.errorMessage(json) ?? `Service requery returned HTTP ${status}`,
        };
      }
      if (ok && json) return this.classify(json, 200, path, true);
    }
    return { success: false, unknown: true, message: 'Could not query service transaction status' };
  }

  // ─── Education PIN ─────────────────────────────────────────────

  /**
   * Alrahuz's /epin/ endpoint sells WAEC/NECO/NABTEB PINs but the API exposes
   * no product catalogue or price, so the platform's priced education flow is
   * not routed here.
   */
  async getEducationProducts(): Promise<unknown[]> {
    return [];
  }
}
