import * as crypto from 'crypto';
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
 * Pairgate aggregator adapter (https://pairgate.com/developers).
 *
 * API reference (developer docs):
 * - Auth: `Authorization: Bearer <API_KEY>` on every request.
 * - Base: https://pairgate.com/api/v1 (a /test segment prefixes sandbox routes).
 * - Purchases (POST JSON): /airtime/purchase, /data/purchase,
 *   /cable/purchase, /electricity/purchase — each takes a unique 8–100 char
 *   `reference` for duplicate prevention.
 * - Verify (POST): /cable/verify (smartcard), /electricity/verify (meter,
 *   meter_type: 1=prepaid, 2=postpaid).
 * - Plans (GET): /data-plans?provider_id=…&plan_type=…,
 *   /cable-plans?provider_id=…
 * - Requery (GET): /transaction/status?reference_code=<Pairgate reference_code>
 * - Wallet (GET): /wallet/balance
 * - Amounts are in NAIRA; our internal money unit is KOBO.
 *
 * Response shape: { code: 200, status: 'success'|'failed', data: {...} }.
 * An outer `status: "success"` does NOT mean final delivery — purchases come
 * back as `data.status: true` with "…successful & processing", which is an
 * acceptance, not a delivery. Treat `processing`/`pending` (status string or
 * message) as in-flight (reconciliation requeries via /transaction/status);
 * only a settled `data.status: true` / `"successful"` is terminal success.
 */

// Internal network codes → Pairgate provider_id slugs
const AIRTIME_PROVIDER_IDS: Record<string, string> = {
  MTN: 'mtn',
  AIRTEL: 'airtel',
  GLO: 'glo',
  '9MOBILE': '9mobile',
};

const DATA_PROVIDER_IDS: Record<string, string> = {
  MTN: 'mtn',
  AIRTEL: 'airtel',
  GLO: 'glo',
  '9MOBILE': '9mobile',
};

// Internal disco codes → Pairgate provider_id slugs (matches Pairgate's official slugs)
const ELECTRICITY_PROVIDER_IDS: Record<string, string> = {
  IKEDC: 'ikedc',   // Ikeja Electricity - correct
  EKEDC: 'eko',     // Eko Electricity - Pairgate uses 'eko' not 'ekedc'
  IBEDC: 'ibedc',   // Ibadan Electricity - correct
  AEDC: 'aedc',     // Abuja Electricity - correct
  KEDCO: 'kedco',   // Kano Electricity - correct
  PHED: 'ph',       // Port Harcourt Electricity - Pairgate uses 'ph' not 'phed'
  JED: 'jedc',      // Jos Electricity - Pairgate uses 'jedc' not 'jed'
  KAEDCO: 'kaduna', // Kaduna Electricity - Pairgate uses 'kaduna' not 'kaedco' (FIXED!)
  EEDC: 'enugu',    // Enugu Electricity - Pairgate uses 'enugu' not 'eedc'
};

// Internal cable provider codes → Pairgate provider_id slugs
const CABLE_PROVIDER_IDS: Record<string, string> = {
  DSTV: 'dstv',
  GOTV: 'gotv',
  STARTIMES: 'startimes',
};

// Pairgate final/in-flight status strings (transaction/status + webhooks)
const STATUS_SUCCESS = 'successful';
const STATUS_PROCESSING = 'processing';
const STATUS_PENDING = 'pending';

interface PairgateResponse {
  code?: number;
  status?: string; // 'success' | 'failed'
  message?: string;
  data?: {
    status?: boolean | string; // true on immediate success, or a status string
    message?: string;
    reference_code?: string; // Pairgate's own transaction reference
    balance_before?: number;
    balance_after?: number;
    [key: string]: unknown;
  };
}

export interface PairgateAdapterOptions {
  baseUrl: string;
  apiKey: string;
  /**
   * When true, purchase/verify calls go to Pairgate's test routes (a /test
   * segment inserted after /api/v1, e.g. /api/v1/test/data/purchase).
   * Same Bearer key as production; no funds are deducted and no real
   * transaction occurs. Read-only catalogue/balance endpoints are unaffected.
   */
  testMode?: boolean;
}

export class PairgateAdapter implements BillPaymentProvider {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly testMode: boolean;

  constructor(options: PairgateAdapterOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.testMode = options.testMode ?? false;
  }

  getName(): string {
    return 'pairgate';
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  /** Prefix the /test segment when test mode is enabled. */
  private scopedPath(path: string): string {
    return this.testMode ? `/test${path}` : path;
  }

  // ─── Low-level helpers ─────────────────────────────────────────

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.apiKey}`,
    };
  }

  /**
   * Shared purchase call. `reference` must be unique per attempt (8–100
   * chars) — Pairgate rejects 422 on duplicates, which doubles as duplicate
   * prevention. Timeouts network errors return `unknown: true` because the
   * wallet may already have been debited; reconciliation requeries by our
   * client reference via /transaction/status?reference=…
   */
  private async purchase(
    path: string,
    body: Record<string, unknown>,
    clientReference: string,
  ): Promise<ProviderTransactionResult> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${this.scopedPath(path)}`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ ...body, reference: clientReference }),
        signal: AbortSignal.timeout(45_000),
      });
    } catch (error) {
      const isTimeout = error instanceof Error && error.name === 'TimeoutError';
      return {
        success: false,
        unknown: true,
        message: isTimeout
          ? 'Request timed out — transaction state unknown'
          : 'Could not reach service — transaction state unknown',
      };
    }

    let json: PairgateResponse;
    try {
      json = (await res.json()) as PairgateResponse;
    } catch {
      return {
        success: false,
        unknown: true,
        message: `Service returned HTTP ${res.status} with a non-JSON body`,
      };
    }

    return this.classify(json, clientReference);
  }

  /** Map a Pairgate purchase response to our result. */
  private classify(json: PairgateResponse, fallbackReference: string): ProviderTransactionResult {
    const data = json.data ?? {};
    const providerReference = typeof data.reference_code === 'string' && data.reference_code
      ? data.reference_code
      : undefined;
    // `data.status` can be boolean (immediate outcome) or a status string.
    const innerStatus =
      typeof data.status === 'string' ? data.status.trim().toLowerCase() : undefined;
    const description =
      data.message ?? (json.message as string) ?? 'No description from service';

    const metadata = {
      clientReference: fallbackReference,
      ...(data as Record<string, unknown>),
      ...(typeof data.balance_after === 'number' ? { balanceAfter: data.balance_after } : {}),
    };

    // Explicit rejection — safe to refund.
    if (
      json.status === 'failed' ||
      json.status === 'error' ||
      data.status === false ||
      innerStatus === 'failed'
    ) {
      return {
        success: false,
        providerReference,
        message: `Error ${json.code ?? ''}: ${description}`.trim(),
        metadata,
      };
    }

    // Pairgate accepts a purchase with `data.status: true` and a message such as
    // "Data purchase successful & processing." — the delivery is still in
    // flight and may end up failed on the aggregator. Treat `processing` /
    // `pending` (status string or message) as in-flight; reconciliation
    // requeries these.
    const inFlight =
      innerStatus === STATUS_PROCESSING ||
      innerStatus === STATUS_PENDING ||
      /processing|pending|queued|initiated/i.test(description);
    if (inFlight) {
      return {
        success: false,
        unknown: true,
        providerReference,
        message: `Transaction still processing: ${description}`,
        metadata: { clientReference: fallbackReference },
      };
    }

    // Terminal success: outer success + inner true, or an explicit "successful".
    const succeeded =
      json.status === 'success' &&
      (data.status === true || innerStatus === STATUS_SUCCESS);
    if (succeeded) {
      return {
        success: true,
        providerReference,
        message: description,
        metadata,
      };
    }

    // Unrecognised shape: do not guess and do not refund. Leave it for
    // reconciliation to requery.
    return {
      success: false,
      unknown: true,
      providerReference,
      message: `Transaction state unclear: ${description}`,
      metadata: { clientReference: fallbackReference },
    };
  }

  /**
   * Map a /transaction/status response. Only the documented string status
   * `successful` confirms delivery and only `failed` confirms failure. Pending,
   * processing, boolean `true`, a missing status or any unknown string stay
   * ambiguous so a sweep can neither mark an undelivered top-up successful nor
   * refund one that may still deliver.
   */
  private classifyStatus(json: PairgateResponse, reference: string): ProviderTransactionResult {
    const data = json.data ?? {};
    const providerReference =
      typeof data.reference_code === 'string' && data.reference_code ? data.reference_code : reference;
    const status = typeof data.status === 'string' ? data.status.trim().toLowerCase() : '';
    const description = data.message ?? (typeof json.message === 'string' ? json.message : undefined);
    const metadata = {
      ...(data as Record<string, unknown>),
      reference,
      providerStatus: status || null,
    };

    if (json.status === 'success' && status === STATUS_SUCCESS) {
      return {
        success: true,
        providerReference,
        message: description ?? 'Transaction successful',
        metadata,
      };
    }
    if (json.status === 'success' && status === 'failed') {
      return {
        success: false,
        providerReference,
        message: description ?? 'Provider confirmed transaction failed',
        metadata,
      };
    }
    return {
      success: false,
      unknown: true,
      providerReference,
      message: `Transaction not confirmed yet: ${status || 'status pending'}`,
      metadata,
    };
  }

  /**
   * Our client reference is what Pairgate echoes/requires; keep it bounded and
   * unique (8–100 chars, alphanumeric) per their duplicate-prevention rules.
   */
  private generateReference(): string {
    return `PG${Date.now()}` + crypto.randomBytes(4).toString('hex');
  }

  /** Pairgate expects 11-digit local (0803…) or 13-digit (234…) numbers. */
  private toPairgatePhone(phone: string): string {
    const digits = phone.replace(/\s+/g, '');
    if (/^\+234\d{10}$/.test(digits)) return `0${digits.slice(4)}`;
    return phone;
  }

  /** Shared GET; tolerant of Pairgate's `code` envelope. */
  private async getJson<T>(url: string): Promise<T | null> {
    try {
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${this.apiKey}`, 'Cache-Control': 'no-cache' },
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) return null;
      return (await res.json()) as T;
    } catch {
      return null;
    }
  }

  /**
   * Pairgate returns plan catalogues either as a bare array or — for
   * /data-plans and /cable-plans — as an object keyed by network/provider
   * name (e.g. `{ "MTN": [...] }`, `{ "DSTV": [...] }`). Accept both shapes;
   * error envelopes yield null so callers can tell "empty catalogue" apart
   * from "request failed".
   */
  private static planListFrom(
    json: (PairgateResponse & { data?: unknown }) | null,
  ): Array<Record<string, unknown>> | null {
    const data = json?.data;
    if (Array.isArray(data)) return data as Array<Record<string, unknown>>;
    if (data && typeof data === 'object') {
      return Object.values(data as Record<string, unknown>).flatMap((list) =>
        Array.isArray(list) ? (list as Array<Record<string, unknown>>) : [],
      );
    }
    return null;
  }

  /**
   * Pairgate rate-limits bursts with HTTP 201 +
   * `{ status: 'error', message: 'Please wait N seconds before retrying.' }`.
   * Returns the suggested wait in ms, or null when the response is not a
   * rate-limit envelope.
   */
  private static retryAfterMs(json: PairgateResponse | null): number | null {
    const match = /wait (\d+) seconds?/i.exec(String(json?.message ?? ''));
    return match ? Number(match[1]) * 1000 : null;
  }

  /** Sleep helper for spacing out rate-limited catalogue calls. */
  private static delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * GET a catalogue endpoint, waiting out Pairgate's burst rate-limiter
   * ("Please wait N seconds") with up to two retries before giving up.
   */
  private async getCatalogue(
    url: string,
  ): Promise<(PairgateResponse & { data?: unknown }) | null> {
    let json = await this.getJson<PairgateResponse & { data?: unknown }>(url);
    for (let attempt = 0; attempt < 2; attempt++) {
      const waitMs = PairgateAdapter.retryAfterMs(json);
      if (waitMs === null) break;
      await PairgateAdapter.delay(waitMs + 500);
      json = await this.getJson<PairgateResponse & { data?: unknown }>(url);
    }
    return json;
  }

  // ─── Airtime ───────────────────────────────────────────────────

  /** Networks this aggregator supports for airtime (its own catalogue, no DB). */
  async getAirtimeNetworks(): Promise<Array<{ code: string; name: string }>> {
    const names: Record<string, string> = {
      MTN: 'MTN',
      AIRTEL: 'Airtel',
      GLO: 'Glo',
      '9MOBILE': '9mobile',
    };
    return Object.keys(AIRTIME_PROVIDER_IDS).map((code) => ({ code, name: names[code] ?? code }));
  }

  /** Networks this aggregator supports for data bundles. */
  async getDataNetworks(): Promise<Array<{ code: string; name: string }>> {
    const names: Record<string, string> = {
      MTN: 'MTN',
      AIRTEL: 'Airtel',
      GLO: 'Glo',
      '9MOBILE': '9mobile',
    };
    return Object.keys(DATA_PROVIDER_IDS).map((code) => ({ code, name: names[code] ?? code }));
  }

  /**
   * Map a raw Pairgate plan record to our catalogue DTO. Pairgate amounts are
   * in NAIRA — convert to our internal KOBO unit here so services display and
   * debit the same numbers the aggregator prices its plans at.
   */
  private mapPairgatePlan(raw: Record<string, unknown>): Record<string, unknown> {
    const amountRaw =
      raw['amount'] ??
      raw['price'] ??
      raw['plan_price'] ??
      raw['planPrice'] ??
      raw['variation_amount'] ??
      raw['cost'] ??
      0;
    const naira = Number(String(amountRaw).replace(/[^0-9.]/g, '')) || 0;
    const price = Math.round(naira * 100); // naira → kobo
    const id = String(raw['plan_id'] ?? raw['planId'] ?? raw['id'] ?? raw['variation_code'] ?? '');
    // Pairgate's `duration` is a number of days — render it human-readable.
    const durationRaw = raw['validity'] ?? raw['duration'] ?? raw['plan_duration'];
    const validity =
      typeof durationRaw === 'number'
        ? `${durationRaw} day${durationRaw === 1 ? '' : 's'}`
        : String(durationRaw ?? '');
    return {
      id,
      providerPlanId: id,
      name: String(raw['name'] ?? raw['volume'] ?? raw['size'] ?? raw['description'] ?? ''),
      price,
      sellingPrice: price,
      validity,
    };
  }

  async purchaseAirtime(request: AirtimePurchaseRequest): Promise<ProviderTransactionResult> {
    const providerId = AIRTIME_PROVIDER_IDS[request.networkCode];
    if (!providerId) {
      return { success: false, message: `Network ${request.networkCode} is not supported` };
    }
    if (request.amount / 100 < 50) {
      return { success: false, message: 'Service requires a minimum airtime purchase of ₦50' };
    }

    return this.purchase(
      '/airtime/purchase',
      {
        provider_id: providerId,
        amount: request.amount / 100, // kobo → naira
        recipient: this.toPairgatePhone(request.phoneNumber),
      },
      this.generateReference(),
    );
  }

  // ─── Data ──────────────────────────────────────────────────────

  /**
   * Data plans for a network. Pairgate splits its catalogue by plan type
   * (the `plan_type` query param is required and one of SME / GIFTING / CG,
   * each holding different plans), so all three are fetched — spaced to stay
   * under the burst rate limiter — and merged, deduplicated by plan_id.
   * Plans come back network-keyed (e.g. `{ "MTN": [...] }`), not a bare array.
   */
  async getDataPlans(networkCode: string): Promise<unknown[]> {
    const providerId = DATA_PROVIDER_IDS[networkCode];
    if (!providerId) return [];
    const planTypes = ['SME', 'GIFTING', 'CG'];
    const merged: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();
    for (const [index, planType] of planTypes.entries()) {
      if (index > 0) await PairgateAdapter.delay(2200); // stay under the burst limit
      const json = await this.getCatalogue(
        `${this.baseUrl}/data-plans?provider_id=${encodeURIComponent(providerId)}&plan_type=${planType}`,
      );
      for (const plan of PairgateAdapter.planListFrom(json) ?? []) {
        const mapped = this.mapPairgatePlan(plan);
        const id = String(mapped['id'] ?? '');
        if (!id || seen.has(id)) continue;
        seen.add(id);
        // Keep the plan type so the UI can filter SME / Gifting / Corporate.
        mapped['planType'] = planType;
        merged.push(mapped);
      }
    }
    return merged;
  }

  async purchaseData(request: DataPurchaseRequest): Promise<ProviderTransactionResult> {
    const providerId = DATA_PROVIDER_IDS[request.networkCode];
    if (!providerId) {
      return { success: false, message: `Network ${request.networkCode} is not supported` };
    }
    return this.purchase(
      '/data/purchase',
      {
        provider_id: providerId,
        plan_id: request.planId,
        recipient: this.toPairgatePhone(request.phoneNumber),
      },
      this.generateReference(),
    );
  }

  // ─── Cable TV ──────────────────────────────────────────────────

  async getCableProviders(): Promise<unknown[]> {
    return Object.entries(CABLE_PROVIDER_IDS).map(([code, providerId]) => ({
      code,
      name: { DSTV: 'DSTV', GOTV: 'GOtv', STARTIMES: 'Startimes' }[code] ?? code,
      serviceId: providerId,
    }));
  }

  /**
   * Cable bouquets for a provider. Returned provider-keyed (e.g.
   * `{ "DSTV": [...] }`) rather than a bare array — see planListFrom.
   */
  async getCablePlans(providerCode: string): Promise<unknown[]> {
    const providerId = CABLE_PROVIDER_IDS[providerCode];
    if (!providerId) return [];
    const json = await this.getCatalogue(
      `${this.baseUrl}/cable-plans?provider_id=${encodeURIComponent(providerId)}`,
    );
    return (PairgateAdapter.planListFrom(json) ?? []).map((p) => this.mapPairgatePlan(p));
  }

  async verifyCableCustomer(
    request: CustomerVerificationRequest,
  ): Promise<unknown> {
    const providerId = CABLE_PROVIDER_IDS[request.providerCode];
    if (!providerId) {
      return { success: false, error: `Cable provider ${request.providerCode} is not supported` };
    }

    try {
      const requestParams = {
        provider_id: providerId,
        smartcard: request.identifier,
      };
      const json = await this.postJson('/cable/verify', requestParams);
      // Return EXACT response from API - no provider wrapping
      return json;
    } catch (error) {
      console.error('Cable verification network error:', error);
      return { success: false, error: error instanceof Error ? error.message : 'Network error' };
    }
  }

  async purchaseCable(request: CablePurchaseRequest): Promise<ProviderTransactionResult> {
    const providerId = CABLE_PROVIDER_IDS[request.providerCode];
    if (!providerId) {
      return { success: false, message: `Cable provider ${request.providerCode} is not supported` };
    }
    return this.purchase(
      '/cable/purchase',
      {
        provider_id: providerId,
        plan_id: request.planId,
        smartcard: request.smartcardNumber,
        ...(request.customerPhone ? { recipient_name: this.toPairgatePhone(request.customerPhone) } : {}),
      },
      this.generateReference(),
    );
  }

  // ─── Electricity ───────────────────────────────────────────────

  async getElectricityProviders(): Promise<unknown[]> {    return Object.entries(ELECTRICITY_PROVIDER_IDS).map(([code, providerId]) => ({
      code,
      name: {
        IKEDC: 'Ikeja Electric',
        EKEDC: 'Eko Electricity',
        IBEDC: 'Ibadan Electricity',
        AEDC: 'Abuja Electricity',
        KEDCO: 'Kano Electricity',
        PHED: 'Port Harcourt Electricity',
        JED: 'Jos Electricity',
        KAEDCO: 'Kaduna Electric',
        EEDC: 'Enugu Electricity',
      }[code] ?? code,
      serviceId: providerId,
    }));
  }

  // ─── Electricity (tariff variations) ──────────────────────────

  /** No tariff variations endpoint on Pairgate — electricity is amount-driven. */
  async getElectricityTariffs(_providerCode: string): Promise<unknown[]> {
    return [];
  }

  async verifyElectricityMeter(
    request: CustomerVerificationRequest & { meterType?: MeterType },
  ): Promise<unknown> {
    const providerId = ELECTRICITY_PROVIDER_IDS[request.providerCode];
    if (!providerId) {
      return { success: false, error: `Disco ${request.providerCode} is not supported` };
    }

    try {
      const requestParams = {
        provider_id: providerId,
        meter_number: request.identifier,
        // Pairgate meter_type: 1 = prepaid, 2 = postpaid
        meter_type: (request.meterType ?? MeterType.PREPAID) === MeterType.POSTPAID ? 2 : 1,
      };
      const json = await this.postJson('/electricity/verify', requestParams);
      // Return EXACT response from API - no provider wrapping
      return json;
    } catch (error) {
      console.error('Electricity verification network error:', error);
      return { success: false, error: error instanceof Error ? error.message : 'Network error' };
    }
  }

  async purchaseElectricity(
    request: ElectricityPurchaseRequest,
  ): Promise<ProviderTransactionResult> {
    const providerId = ELECTRICITY_PROVIDER_IDS[request.providerCode];
    if (!providerId) {
      return { success: false, message: `Disco ${request.providerCode} is not supported` };
    }
    if (request.amount / 100 < 1000) {
      return { success: false, message: 'Service requires a minimum electricity purchase of ₦1,000' };
    }
    return this.purchase(
      '/electricity/purchase',
      {
        provider_id: providerId,
        amount: request.amount / 100, // kobo → naira
        meter_number: request.meterNumber,
        // Pairgate meter_type: 1 = prepaid, 2 = postpaid
        meter_type: request.meterType === MeterType.POSTPAID ? 2 : 1,
      },
      this.generateReference(),
    );
  }

  // ─── Wallet float ──────────────────────────────────────────────

  async getProviderBalance(): Promise<{ balance: number; currency: string } | null> {
    const json = await this.getJson<PairgateResponse>(`${this.baseUrl}/wallet/balance`);
    const balance = Number(json?.data?.['balance']);
    if (!Number.isFinite(balance)) return null;
    return { balance, currency: String(json?.data?.['currency'] ?? 'NGN') };
  }

  // ─── Transaction status ────────────────────────────────────────

  /**
   * Requery by reference_code (Pairgate's own reference, from a purchase
   * response or webhook). Statuses: processing | successful | failed | pending.
   */
  async queryTransaction(providerReference: string): Promise<ProviderTransactionResult> {
    const json = await this.getJson<PairgateResponse>(
      `${this.baseUrl}/transaction/status?reference_code=${encodeURIComponent(providerReference)}`,
    );
    if (!json) {
      return { success: false, unknown: true, message: 'Could not reach service transaction status' };
    }
    // Pairgate rate-limits with `{ code: 201, status: "error", message: "Please
    // wait N seconds…" }`. That envelope says nothing about the transaction, so
    // it must stay ambiguous — classifying it as a failure would refund a
    // purchase that may still be delivering.
    if (json.status === 'error' || json.code === 201) {
      return {
        success: false,
        unknown: true,
        message: json.message ?? 'Provider transaction status unavailable',
      };
    }
    return this.classifyStatus(json, providerReference);
  }

  // ─── Webhook signature (optional, consumer-side verification) ──

  /**
   * Verify a Pairgate webhook HMAC (X-Pairgate-Timestamp + X-Pairgate-Signature)
   * computed over `timestamp + "." + raw_body` with SHA-256. Callers MUST pass
   * the raw body bytes, not re-serialized JSON.
   */
  static verifyWebhookSignature(
    rawBody: Buffer,
    timestamp: string,
    signature: string,
    secret: string,
    maxAgeMs = 5 * 60_000,
  ): boolean {
    if (!secret || !timestamp || !signature) return false;
    const ts = Number(timestamp);
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > maxAgeMs) return false;
    const expected = crypto
      .createHmac('sha256', secret)
      .update(`${timestamp}.${rawBody.toString('utf8')}`)
      .digest('hex');
    const provided = signature.replace(/^sha256=/, '');
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(provided, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  // ─── Internal POST helper (verification endpoints) ─────────────

  private async postJson(path: string, body: Record<string, unknown>): Promise<unknown> {
    try {
      const res = await fetch(`${this.baseUrl}${this.scopedPath(path)}`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      // Return EXACT response from API - even errors, just like VTPass
      const json = await res.json();
      return json;
    } catch (error) {
      console.error('Pairgate POST network error:', error);
      return { success: false, error: error instanceof Error ? error.message : 'Network error' };
    }
  }
}