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
 * - Wallet float: GET /v1/wallet-balance/ (classic fallback: GET /user/)
 * - Airtime (POST): /topup/  { network, amount, mobile_number, Ported_number, airtime_type: "VTU" }
 *   Query: GET /topup/<id>/
 * - Data (POST): /data/     { network, mobile_number, plan, Ported_number }
 *   Query: GET /data/<id>/
 * - Electricity (POST): /billpayment/ { disco_name, amount, meter_number, MeterType: "Prepaid"|"Postpaid", Customer_Phone }
 *   Query: GET /billpayment/<id>/
 * - Cable (POST): /cablesub/ { cablename, cableplan, smart_card_number }
 *   Query: GET /cablesub/<id>/ · Bouquet catalogue: GET /cable/ or v1 biller products
 * - Validate meter: GET /validatemeter?meternumber=&disconame=<company name>&mtype=<Prepaid|Postpaid>  → { invalid, name, address }
 * - Validate IUC:  GET /validateiuc?smart_card_number=&cablename=<provider name>       → { invalid, name, address }
 * - Education PIN (POST): /epin/ { exam_name: "WAEC"|"NECO"|"NABTEB", quantity }
 *
 * Amounts on the wire are NAIRA; our internal money unit is KOBO.
 * Purchases return `{ id, ... , Status: "successful"|"pending"|"failed" }`.
 *
 * IDs (network / disco / cable) are the numeric ids shown in the Alrahuz
 * dashboard dropdowns. The maps below match the standard Alrahuz ordering —
 * verify them against your own dashboard before routing live traffic.
 */

// Alrahuz network IDs: 1 MTN, 2 GLO, 3 9MOBILE, 4 AIRTEL.
const NETWORK_IDS: Record<string, number> = {
  MTN: 1,
  GLO: 2,
  '9MOBILE': 3,
  AIRTEL: 4,
};

// Fallback IDs only. The live v1 billers catalogue supplies the real IDs.
const CABLE_IDS: Record<string, number> = {
  GOTV: 1,
  DSTV: 2,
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
  YEDC: 10,
  BEDC: 11,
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
  EKEDC: 'Eko Electric',
  IBEDC: 'Ibadan Electric',
  AEDC: 'Abuja Electric',
  KEDCO: 'Kano Electric',
  PHED: 'Port Harcourt Electric',
  JED: 'Jos Electric',
  KAEDCO: 'Kaduna Electric',
  EEDC: 'Enugu Electric',
  YEDC: 'Yola Electric',
  BEDC: 'Benin Electric',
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

interface AlrahuzDirectoryEntry {
  id: number;
  name: string;
  slug?: string;
}

export class AlrahuzAdapter implements BillPaymentProvider {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private cableDirectory: Map<string, AlrahuzDirectoryEntry> | null = null;
  private discoDirectory: Map<string, AlrahuzDirectoryEntry> | null = null;
  private classicDataplansCache: { data: Record<string, unknown>; fetchedAt: number } | null = null;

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
    baseUrl: string = this.baseUrl,
  ): Promise<{ ok: boolean; status: number; json: AlrahuzEnvelope | null; networkError?: string }> {
    const qs = new URLSearchParams();
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined && value !== null && String(value) !== '') qs.append(key, String(value));
    }
    const query = qs.toString();
    const url = `${baseUrl}${path}${query ? `?${query}` : ''}`;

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
    for (const key of ['error', 'Error', 'detail', 'message', 'msg', 'api_response']) {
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

  /** Pull rows out of common list envelopes from the v1 API. */
  private static extractRows(root: unknown): unknown[] {
    if (Array.isArray(root)) return root;
    if (!root || typeof root !== 'object') return [];
    const obj = root as Record<string, unknown>;
    for (const key of ['data', 'billers', 'products', 'plans', 'results']) {
      const value = obj[key];
      if (Array.isArray(value)) return value;
    }
    const data = obj['data'];
    if (data && typeof data === 'object') {
      const nested = data as Record<string, unknown>;
      for (const key of ['billers', 'products', 'plans', 'results', 'data']) {
        const value = nested[key];
        if (Array.isArray(value)) return value;
      }
    }
    return [];
  }

  private static positiveId(value: unknown): number | null {
    const id = Number(value);
    return Number.isFinite(id) && id > 0 ? Math.trunc(id) : null;
  }

  private static cableCodeOf(text: string): string | null {
    const lower = text.toLowerCase();
    if (/dstv/.test(lower)) return 'DSTV';
    if (/gotv|go\s*tv/.test(lower)) return 'GOTV';
    if (/startime/.test(lower)) return 'STARTIMES';
    return null;
  }

  private static discoCodeOf(text: string): string | null {
    const lower = text.toLowerCase();
    if (/ikeja/.test(lower)) return 'IKEDC';
    if (/\bek[oa]\b|eko\s*electric|ekedc/.test(lower)) return 'EKEDC';
    if (/ibadan|ibedc/.test(lower)) return 'IBEDC';
    if (/abuja|aedc/.test(lower)) return 'AEDC';
    if (/kaduna|kaedco/.test(lower)) return 'KAEDCO';
    if (/\bkano\b|kedco/.test(lower)) return 'KEDCO';
    if (/port\s*harcourt|phed/.test(lower)) return 'PHED';
    if (/\bjos\b|\bjed\b/.test(lower)) return 'JED';
    if (/enugu|eedc/.test(lower)) return 'EEDC';
    if (/yola|yedc/.test(lower)) return 'YEDC';
    if (/benin|bedc/.test(lower)) return 'BEDC';
    return null;
  }

  private async loadBillers(category: string): Promise<{ ok: boolean; rows: Array<Record<string, unknown>> }> {
    const res = await this.request(
      'GET',
      '/v1/billers/',
      { query: { category } },
      this.v1BaseUrl(),
    );
    if (!res.ok || !res.json) return { ok: false, rows: [] };
    const rows = AlrahuzAdapter.extractRows(res.json).filter(
      (row): row is Record<string, unknown> => !!row && typeof row === 'object' && !Array.isArray(row),
    );
    return { ok: true, rows };
  }

  /**
   * Cable provider codes → live price-list cable IDs and names. Falls back to
   * the static table only when the live catalogue cannot be reached.
   */
  private async cableDirectoryMap(): Promise<Map<string, AlrahuzDirectoryEntry>> {
    if (this.cableDirectory) return this.cableDirectory;
    const fallback = new Map<string, AlrahuzDirectoryEntry>();
    for (const [code, id] of Object.entries(CABLE_IDS)) {
      fallback.set(code, { id, name: CABLE_NAMES[code] ?? code });
    }
    const { ok, rows } = await this.loadBillers('cable');
    const live = new Map<string, AlrahuzDirectoryEntry>();
    for (const row of rows) {
      const text = [row['name'], row['slug'], row['code']]
        .filter((v) => v !== undefined && v !== null)
        .map(String)
        .join(' ');
      const code = AlrahuzAdapter.cableCodeOf(text);
      if (!code) continue;
      const id = AlrahuzAdapter.positiveId(row['id'] ?? row['cable_id'] ?? row['service_id'] ?? row['biller_id']);
      if (!id) continue;
      const name = String(row['name'] ?? CABLE_NAMES[code] ?? code).trim() || (CABLE_NAMES[code] ?? code);
      const slug = String(row['slug'] ?? row['biller_slug'] ?? '').trim() || undefined;
      live.set(code, { id, name, slug });
    }
    if (ok && live.size > 0) {
      this.cableDirectory = live;
      return live;
    }
    return fallback;
  }

  /** Disco codes → live price-list disco IDs and company names. */
  private async discoDirectoryMap(): Promise<Map<string, AlrahuzDirectoryEntry>> {
    if (this.discoDirectory) return this.discoDirectory;
    const fallback = new Map<string, AlrahuzDirectoryEntry>();
    for (const [code, id] of Object.entries(DISCO_IDS)) {
      fallback.set(code, { id, name: DISCO_NAMES[code] ?? code });
    }
    const { ok, rows } = await this.loadBillers('electricity');
    const live = new Map<string, AlrahuzDirectoryEntry>();
    for (const row of rows) {
      const text = [row['name'], row['slug'], row['code']]
        .filter((v) => v !== undefined && v !== null)
        .map(String)
        .join(' ');
      const code = AlrahuzAdapter.discoCodeOf(text);
      if (!code) continue;
      const id = AlrahuzAdapter.positiveId(row['id'] ?? row['disco_id'] ?? row['service_id'] ?? row['biller_id']);
      if (!id) continue;
      const name = String(row['name'] ?? DISCO_NAMES[code] ?? code).trim() || (DISCO_NAMES[code] ?? code);
      live.set(code, { id, name });
    }
    if (ok && live.size > 0) {
      this.discoDirectory = live;
      return live;
    }
    return fallback;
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
        amount: String(Math.round(AlrahuzAdapter.toNaira(request.amount))),
        mobile_number: this.toLocalPhone(request.phoneNumber),
        Ported_number: false,
        airtime_type: 'VTU',
      },
    });
    if (networkError) return { success: false, unknown: true, message: networkError };
    if (!json) return { success: false, message: `Service returned HTTP ${status} with a non-JSON body` };
    return this.classify(json, ok ? 200 : status, 'topup');
  }

  // ─── Data ──────────────────────────────────────────────────────

  async getDataNetworks(): Promise<Array<{ code: string; name: string }>> {
    return Object.keys(NETWORK_IDS).map((code) => ({ code, name: NETWORK_NAMES[code] ?? code }));
  }

  /** The newer catalogue API lives on the www host; the legacy API works on both. */
  private v1BaseUrl(): string {
    try {
      const url = new URL(this.baseUrl);
      if (url.hostname === 'alrahuzdata.com.ng') url.hostname = 'www.alrahuzdata.com.ng';
      return url.toString().replace(/\/+$/, '');
    } catch {
      return this.baseUrl;
    }
  }

  /** Map a biller/plan label to our network code. */
  private static networkCodeOf(text: string, id?: unknown): string | null {
    const lower = text.toLowerCase();
    if (/9mobile|etisalat|t2mobile/.test(lower)) return '9MOBILE';
    if (/mtn/.test(lower)) return 'MTN';
    if (/glo/.test(lower)) return 'GLO';
    if (/airtel/.test(lower)) return 'AIRTEL';
    const numericId = Number(id);
    if (Number.isFinite(numericId)) {
      for (const [code, value] of Object.entries(NETWORK_IDS)) {
        if (value === numericId) return code;
      }
    }
    return null;
  }

  /** Pull the label, validity and price out of one catalogue plan row. */
  private static dataPlanFromRow(
    row: Record<string, unknown>,
    networkCode: string,
  ): Record<string, unknown> | null {
    const id = row['id'] ?? row['plan_id'] ?? row['planId'] ?? row['code'];
    if (id === undefined || id === null || String(id).trim() === '') return null;

    const baseName = String(
      row['name'] ??
        row['plan'] ??
        row['plan_name'] ??
        row['title'] ??
        row['size'] ??
        row['plan_size'] ??
        '',
    ).trim();
    const planType = String(row['plan_type'] ?? row['type'] ?? '').trim();
    if (!baseName) return null;
    const planName = planType && !baseName.toLowerCase().includes(planType.toLowerCase())
      ? `${baseName} (${planType})`
      : baseName;

    const rawPrice = row['effective_amount'] ?? row['effective_total'] ?? row['amount'] ?? row['price'] ?? row['selling_price'] ?? row['plan_amount'];
    const naira = Number(String(rawPrice ?? '').replace(/[^0-9.]/g, ''));
    if (!Number.isFinite(naira) || naira <= 0) return null;
    const priceKobo = Math.round(naira * 100);
    if (priceKobo <= 0) return null;

    const days = Number(row['validity_days'] ?? row['duration_days']);
    let validity = String(
      row['validity'] ?? row['duration'] ?? row['month_validate'] ?? row['valid_until'] ?? '',
    ).trim();
    if (!validity && Number.isFinite(days) && days > 0) validity = `${days} days`;
    if (!validity) {
      const match = baseName.match(/(\d+)\s*(day|days|week|weeks|month|months)/i);
      if (match) validity = match[0];
    }

    return {
      id: String(id),
      providerPlanId: String(id),
      name: planName,
      price: priceKobo,
      sellingPrice: priceKobo,
      validity,
      planType: planType || undefined,
      networkCode,
    };
  }

  /**
   * Data plan catalogue from the Alrahuz v1 billers API. The legacy API docs
   * have no plan list; this endpoint returns each data network with its plans.
   * Any unexpected answer returns an empty list so a routed plan cannot be
   * guessed or bought without a live catalogue entry.
   */
  /**
   * The v1 billers catalogue omits 9mobile (and sometimes other networks),
   * but the classic profile endpoint exposes a full `Dataplans` map keyed by
   * `<NETWORK>_PLAN` with SME / Gifting / Corporate Gifting lists. Fetch and
   * cache that map so networks missing from v1 still get a plan list.
   */
  private async fetchClassicDataplans(): Promise<Record<string, unknown> | null> {
    const now = Date.now();
    if (this.classicDataplansCache && now - this.classicDataplansCache.fetchedAt < 5 * 60 * 1000) {
      return this.classicDataplansCache.data;
    }
    const { ok, json } = await this.request('GET', '/user/');
    if (!ok || !json) return null;
    const dataplans = json['Dataplans'];
    if (!dataplans || typeof dataplans !== 'object' || Array.isArray(dataplans)) return null;
    this.classicDataplansCache = { data: dataplans as Record<string, unknown>, fetchedAt: now };
    return dataplans as Record<string, unknown>;
  }

  /** Map a classic Dataplans entry for one network into our plan shape. */
  private static classicPlansFromDataplans(
    dataplans: Record<string, unknown>,
    networkCode: string,
  ): Array<Record<string, unknown>> {
    const bucket = dataplans[`${networkCode}_PLAN`];
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) return [];
    const categories = bucket as Record<string, unknown>;
    const plans: Array<Record<string, unknown>> = [];
    for (const [category, rows] of Object.entries(categories)) {
      if (category.toUpperCase() === 'ALL') continue;
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
        const r = row as Record<string, unknown>;
        const id = r['id'] ?? r['dataplan_id'];
        if (id === undefined || id === null || String(id).trim() === '') continue;
        const baseName = String(r['plan'] ?? r['name'] ?? '').trim();
        const planType = String(r['plan_type'] ?? r['type'] ?? '').trim();
        if (!baseName) continue;
        const planName =
          planType && !baseName.toLowerCase().includes(planType.toLowerCase())
            ? `${baseName} (${planType})`
            : baseName;
        const rawPrice = r['plan_amount'] ?? r['amount'] ?? r['price'];
        const naira = Number(String(rawPrice ?? '').replace(/[^0-9.]/g, ''));
        if (!Number.isFinite(naira) || naira <= 0) continue;
        const priceKobo = Math.round(naira * 100);
        if (priceKobo <= 0) continue;
        const validity = String(r['month_validate'] ?? r['validity'] ?? r['duration'] ?? '').trim();
        plans.push({
          id: String(id),
          providerPlanId: String(id),
          name: planName,
          price: priceKobo,
          sellingPrice: priceKobo,
          validity,
          planType: planType || undefined,
          networkCode,
        });
      }
    }
    return plans;
  }

  async getDataPlans(networkCode: string): Promise<unknown[]> {
    const { ok, json, networkError } = await this.request(
      'GET',
      '/v1/billers/',
      { query: { category: 'data' } },
      this.v1BaseUrl(),
    );
    if (networkError || !ok || !json) return [];

    const rowsFrom = (root: unknown): unknown[] => {
      if (Array.isArray(root)) return root;
      if (!root || typeof root !== 'object') return [];
      const obj = root as Record<string, unknown>;
      for (const key of ['data', 'billers', 'products', 'plans', 'results']) {
        const value = obj[key];
        if (Array.isArray(value)) return value;
      }
      const data = obj['data'];
      if (data && typeof data === 'object') {
        const nested = data as Record<string, unknown>;
        for (const key of ['billers', 'products', 'plans', 'results', 'data']) {
          const value = nested[key];
          if (Array.isArray(value)) return value;
        }
      }
      return [];
    };

    const groups = rowsFrom(json);
    const plans: Array<Record<string, unknown>> = [];
    const addPlan = (row: unknown, groupCode: string | null) => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return;
      const planRow = row as Record<string, unknown>;
      const text = [
        planRow['network_name'],
        planRow['network'],
        planRow['biller_slug'],
        planRow['slug'],
      ]
        .filter((v) => v !== undefined && v !== null)
        .map(String)
        .join(' ');
      const code = groupCode ?? AlrahuzAdapter.networkCodeOf(text, planRow['network_id']);
      if (!code || code !== networkCode) return;
      const plan = AlrahuzAdapter.dataPlanFromRow(planRow, code);
      if (plan) plans.push(plan);
    };

    for (const item of groups) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const biller = item as Record<string, unknown>;
      const billerText = [biller['name'], biller['slug'], biller['network'], biller['network_name']]
        .filter((v) => v !== undefined && v !== null)
        .map(String)
        .join(' ');
      const code = AlrahuzAdapter.networkCodeOf(billerText, biller['id'] ?? biller['network_id']);
      const rows = biller['plans'] ?? biller['products'];
      if (Array.isArray(rows)) {
        for (const row of rows) addPlan(row, code);
        continue;
      }
      if (code !== networkCode) continue;

      // Some answers list only the billers (networks). Load that biller's products.
      const slug = String(biller['slug'] ?? biller['biller_slug'] ?? '').trim();
      if (slug) {
        const products = await this.request(
          'GET',
          `/v1/billers/${encodeURIComponent(slug)}/products/`,
          {},
          this.v1BaseUrl(),
        );
        if (products.ok && products.json) {
          for (const row of rowsFrom(products.json)) addPlan(row, code);
        }
      } else {
        // Flat plan rows that carry their own network field.
        addPlan(biller, code);
      }
    }

    // The v1 billers catalogue omits some plan types for networks that do have
    // a v1 group (e.g. MTN has no "Corporate Gifting" group in v1) and omits
    // whole networks (e.g. 9mobile). The classic profile's Dataplans map
    // carries the full set, so merge it in; the dedup below drops overlaps.
    const classic = await this.fetchClassicDataplans();
    const classicPlans = classic
      ? AlrahuzAdapter.classicPlansFromDataplans(classic, networkCode)
      : [];
    // Prefer the classic catalogue (which carries Corporate Gifting and other
    // types v1 omits) over v1 overlaps, so a shared id never drops a classic
    // plan such as a Corporate Gifting bundle.
    const merged = [...classicPlans, ...plans];

    const seen = new Set<string>();
    const unique = merged.filter((plan) => {
      const key = String(plan['id']);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    unique.sort((a, b) => Number(a['price']) - Number(b['price']) || String(a['name']).localeCompare(String(b['name'])));
    return unique;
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
        Ported_number: false,
      },
    });
    if (networkError) return { success: false, unknown: true, message: networkError };
    if (!json) return { success: false, message: `Service returned HTTP ${status} with a non-JSON body` };
    return this.classify(json, ok ? 200 : status, 'data');
  }

  // ─── Cable TV ──────────────────────────────────────────────────

  async getCableProviders(): Promise<unknown[]> {
    const directory = await this.cableDirectoryMap();
    return Array.from(directory.entries()).map(([code, entry]) => ({
      code,
      name: CABLE_NAMES[code] ?? entry.name,
      serviceId: entry.id,
    }));
  }

  /**
   * Bouquets from GET /cable/. The endpoint returns the dashboard's cable
   * catalogue; entries that carry a provider/cablename field are filtered to
   * the requested provider, untagged entries are kept.
   */
  async getCablePlans(providerCode: string): Promise<unknown[]> {
    const directory = await this.cableDirectoryMap();
    const provider = directory.get(providerCode);
    if (!provider) return [];
    const cableId = provider.id;

    // Primary source: the live biller products list that matches the package
    // IDs accepted by the classic purchase route.
    if (provider.slug) {
      const products = await this.request(
        'GET',
        `/v1/billers/${encodeURIComponent(provider.slug)}/products/`,
        {},
        this.v1BaseUrl(),
      );
      if (products.ok && products.json) {
        const livePlans = AlrahuzAdapter.extractRows(products.json)
          .filter((row): row is Record<string, unknown> => !!row && typeof row === 'object' && !Array.isArray(row))
          .map((row) => {
            const id = row['id'] ?? row['plan_id'] ?? row['product_id'] ?? row['cableplan'];
            const name = row['name'] ?? row['plan'] ?? row['package'] ?? row['plan_name'] ?? row['title'] ?? '';
            const rawPrice = row['effective_amount'] ?? row['effective_total'] ?? row['amount'] ?? row['price'] ?? row['selling_price'];
            const naira = Number(String(rawPrice ?? '').replace(/[^0-9.]/g, ''));
            const price = Number.isFinite(naira) && naira > 0 ? Math.round(naira * 100) : 0;
            const validity = row['validity'] ?? row['duration'] ?? row['month_validate'] ?? '';
            return {
              id: String(id ?? ''),
              providerPlanId: String(id ?? ''),
              name: String(name),
              price,
              sellingPrice: price,
              validity: String(validity),
            };
          })
          .filter((row) => row.id && row.price > 0);
        if (livePlans.length > 0) return livePlans;
      }
    }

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

    const ownName = (provider.name || CABLE_NAMES[providerCode] || providerCode).toLowerCase();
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
    const directory = await this.cableDirectoryMap();
    const provider = directory.get(request.providerCode);
    if (!provider) {
      return this.verificationEnvelope(false, undefined, undefined, `Cable provider ${request.providerCode} is not supported`);
    }
    // The validation route takes the provider name (DSTV, GOTV, STARTIMES),
    // not the numeric cable ID used by the purchase route.
    const cablename = (CABLE_NAMES[request.providerCode] ?? provider.name ?? request.providerCode).toUpperCase();

    const { json, networkError } = await this.request('GET', '/validateiuc/', {
      query: { smart_card_number: request.identifier, cablename },
    });
    if (networkError) return this.verificationEnvelope(false, undefined, undefined, networkError);
    return this.verificationFromJson(json);
  }

  async purchaseCable(request: CablePurchaseRequest): Promise<ProviderTransactionResult> {
    const directory = await this.cableDirectoryMap();
    const provider = directory.get(request.providerCode);
    if (!provider) {
      return { success: false, message: `Cable provider ${request.providerCode} is not supported` };
    }

    const { ok, status, json, networkError } = await this.request('POST', '/cablesub/', {
      body: {
        cablename: provider.id,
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
    const directory = await this.discoDirectoryMap();
    return Array.from(directory.entries()).map(([code, entry]) => ({
      code,
      name: DISCO_NAMES[code] ?? entry.name,
      serviceId: entry.id,
    }));
  }

  /** Electricity is amount-driven; there is no tariff catalogue to expose. */
  async getElectricityTariffs(_providerCode: string): Promise<unknown[]> {
    return [];
  }

  async verifyElectricityMeter(
    request: CustomerVerificationRequest & { meterType?: MeterType },
  ): Promise<unknown> {
    const directory = await this.discoDirectoryMap();
    const disco = directory.get(request.providerCode);
    if (!disco) {
      return this.verificationEnvelope(false, undefined, undefined, `Disco ${request.providerCode} is not supported`);
    }
    // The validation route takes the company name and text meter type.
    const disconame = disco.name || DISCO_NAMES[request.providerCode] || request.providerCode;
    const mtype = (request.meterType ?? MeterType.PREPAID) === MeterType.POSTPAID ? 'Postpaid' : 'Prepaid';

    const { json, networkError } = await this.request('GET', '/validatemeter/', {
      query: {
        meternumber: request.identifier,
        disconame,
        mtype,
      },
    });
    if (networkError) return this.verificationEnvelope(false, undefined, undefined, networkError);
    return this.verificationFromJson(json);
  }

  async purchaseElectricity(
    request: ElectricityPurchaseRequest,
  ): Promise<ProviderTransactionResult> {
    const directory = await this.discoDirectoryMap();
    const discoEntry = directory.get(request.providerCode);
    if (!discoEntry) {
      return { success: false, message: `Disco ${request.providerCode} is not supported` };
    }
    const disco = discoEntry.id;
    if (request.amount / 100 < 1000) {
      return { success: false, message: 'Service requires a minimum electricity purchase of ₦1,000' };
    }
    if (!request.customerPhone) {
      return { success: false, message: 'Customer phone number is required for electricity purchase' };
    }

    const { ok, status, json, networkError } = await this.request('POST', '/billpayment/', {
      body: {
        disco_name: disco,
        amount: AlrahuzAdapter.toNaira(request.amount),
        meter_number: request.meterNumber,
        MeterType: request.meterType === MeterType.POSTPAID ? 'Postpaid' : 'Prepaid',
        Customer_Phone: this.toLocalPhone(request.customerPhone),
      },
    });
    if (networkError) return { success: false, unknown: true, message: networkError };
    if (!json) return { success: false, message: `Service returned HTTP ${status} with a non-JSON body` };
    return this.classify(json, ok ? 200 : status, 'billpayment');
  }

  // ─── Wallet float ──────────────────────────────────────────────

  async getProviderBalance(): Promise<{ balance: number; currency: string } | null> {
    // v1 wallet-balance is the current read-only endpoint: { balance,
    // pending_balance, savings_balance, bonus_balance, currency }.
    const v1 = await this.request('GET', '/v1/wallet-balance/', {}, this.v1BaseUrl());
    const v1Parsed = v1.ok && v1.json ? AlrahuzAdapter.balanceFrom(v1.json) : null;
    if (v1Parsed) return v1Parsed;

    // Classic profile fallback: GET /user/ also includes the balance.
    const { ok, json } = await this.request('GET', '/user/');
    if (!ok || !json) return null;
    return AlrahuzAdapter.balanceFrom(json);
  }

  /** Read the spendable balance and currency from an Alrahuz balance answer. */
  private static balanceFrom(json: AlrahuzEnvelope): { balance: number; currency: string } | null {
    const currency = typeof json['currency'] === 'string' && json['currency'].trim()
      ? json['currency'].trim()
      : 'NGN';
    const candidates = [
      json['balance'],
      json['wallet_balance'],
      json['WalletBalance'],
      (json['user'] as Record<string, unknown> | undefined)?.['balance'],
      (json['data'] as Record<string, unknown> | undefined)?.['balance'],
    ];
    for (const candidate of candidates) {
      if (candidate === undefined || candidate === null || candidate === '') continue;
      const balance = Number(candidate);
      if (Number.isFinite(balance)) return { balance, currency };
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

    const paths: AlrahuzPath[] = [hint, 'data', 'topup', 'billpayment', 'cablesub'];
    for (const path of Array.from(new Set(paths))) {
      const { ok, status, json, networkError } = await this.request(
        'GET',
        `/${path}/${encodeURIComponent(id)}/`,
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
