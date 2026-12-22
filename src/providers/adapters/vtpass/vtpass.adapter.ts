import {
  AirtimePurchaseRequest,
  DataPurchaseRequest,
  CablePurchaseRequest,
  ElectricityPurchaseRequest,
  EducationPurchaseRequest,
  InsurancePurchaseRequest,
  CustomerVerificationRequest,
  ProviderTransactionResult,
  MeterType,
} from '@vtu/types';
import { BillPaymentProvider } from '../../interfaces/bill-payment-provider.interface';

/**
 * VTPass aggregator adapter.
 *
 * API reference: https://vtpass.com/documentation/
 * - Auth: `api-key` + `secret-key` headers (POST), `api-key` + `public-key` (GET)
 * - Purchase: POST /pay with request_id, serviceID, billersCode, variation_code, amount, phone
 * - Status: GET /requery?request_id=...
 * - Verify: POST /merchant-verify (smartcard / meter)
 * - Catalogue: GET /service-categories, GET /services?identifier=…
 * - Wallet float: GET /balance
 * - Education: POST /pay serviceID=waec (variation_code + quantity) → cards[] PINs
 * - Insurance: POST /pay serviceID=ui-insure (vehicle fields) → certUrl
 * - Amounts are in NAIRA; our internal money unit is KOBO, hence the /100 conversions.
 *
 * Response codes: 000 success · 020 biller confirmed · 099 processing · others failed.
 * Transaction status: delivered (terminal success), pending/initiated (in flight).
 */

// Internal network codes → VTPass serviceIDs
const AIRTIME_SERVICE_IDS: Record<string, string> = {
  MTN: 'mtn',
  AIRTEL: 'airtel',
  GLO: 'glo',
  '9MOBILE': 'etisalat',
};

const DATA_SERVICE_IDS: Record<string, string> = {
  MTN: 'mtn-data',
  AIRTEL: 'airtel-data',
  GLO: 'glo-data',
  '9MOBILE': '9mobile-sme-data',
  SMILE: 'smile-direct',
  SPECTRANET: 'spectranet',
};

// Internal disco codes → VTPass serviceIDs
const ELECTRICITY_SERVICE_IDS: Record<string, string> = {
  IKEDC: 'ikeja-electric',
  EKEDC: 'eko-electric',
  IBEDC: 'ibadan-electric',
  AEDC: 'abuja-electric',
  KEDCO: 'kano-electric',
  PHED: 'portharcourt-electric',
  JED: 'jos-electric',
  KAEDCO: 'kaduna-electric',
  EEDC: 'enugu-electric',
};

// Internal cable provider codes → VTPass serviceIDs
const CABLE_SERVICE_IDS: Record<string, string> = {
  DSTV: 'dstv',
  GOTV: 'gotv',
  STARTIMES: 'startimes',
  SHOWMAX: 'showmax',
};

// VTPass response codes
const CODE_SUCCESS = '000';
const CODE_BILLER_CONFIRMED = '020';
const CODE_PROCESSING = '099';

interface VTPassResponse {
  code?: string;
  response_description?: string;
  request_id?: string;
  // Top-level fields present on education/insurance responses
  purchased_code?: string;
  certUrl?: string;
  cards?: Array<Record<string, unknown>> | null;
  content?: {
    transactions?: {
      status?: string;
      transactionId?: string | number;
      product_name?: string;
      extraData?: Record<string, unknown>;
    };
    error?: string | Record<string, unknown>;
    [key: string]: unknown;
  };
}

export interface VTPassAdapterOptions {
  baseUrl: string;
  apiKey: string;
  secretKey: string;
  publicKey: string;
}

export class VTPassAdapter implements BillPaymentProvider {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly secretKey: string;
  private readonly publicKey: string;

  constructor(options: VTPassAdapterOptions) {
    let baseUrl = options.baseUrl.replace(/\/+$/, '');
    // Normalise: VTPass endpoints always live under the /api segment
    if (!/\/api$/i.test(baseUrl)) baseUrl += '/api';
    this.baseUrl = baseUrl;
    this.apiKey = options.apiKey;
    this.secretKey = options.secretKey;
    this.publicKey = options.publicKey;
  }

  getName(): string {
    return 'vtpass';
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey && this.secretKey);
  }

  // ─── Low-level helpers ─────────────────────────────────────────

  private postHeaders(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      'api-key': this.apiKey,
      'secret-key': this.secretKey,
    };
  }

  private getHeaders(): Record<string, string> {
    return {
      'api-key': this.apiKey,
      'public-key': this.publicKey,
    };
  }

  /**
   * POST /pay — purchases share one endpoint; the body shape varies by service.
   * Returns the raw JSON plus a classification of the outcome.
   */
  private async callPay(
    body: Record<string, unknown>,
  ): Promise<{ result: ProviderTransactionResult; raw: VTPassResponse }> {
    const requestId = this.generateRequestId();
    const payload = { ...body, request_id: requestId };

    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/pay`, {
        method: 'POST',
        headers: this.postHeaders(),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(45_000),
      });
    } catch (error) {
      // Timeout / network error — outcome is unknown, not failed.
      const isTimeout = error instanceof Error && error.name === 'TimeoutError';
      return {
        result: {
          success: false,
          unknown: true,
          message: isTimeout
            ? 'Request timed out — transaction state unknown'
            : 'Could not reach service — transaction state unknown',
        },
        raw: {},
      };
    }

    let json: VTPassResponse = {};
    try {
      json = (await res.json()) as VTPassResponse;
    } catch {
      if (!res.ok) {
        return {
          result: {
            success: false,
            unknown: true,
            message: `Service returned HTTP ${res.status} with a non-JSON body`,
          },
          raw: {},
        };
      }
      // 2xx but unparseable — treat as unknown; requery by request_id can resolve it.
      return {
        result: {
          success: false,
          unknown: true,
          message: `Service returned an unparseable response (HTTP ${res.status})`,
        },
        raw: {},
      };
    }

    return { result: this.classify(json, requestId), raw: json };
  }

  /** Map a VTPass /pay response onto our ProviderTransactionResult. */
  private classify(json: VTPassResponse, requestId: string): ProviderTransactionResult {
    const code = json.code;
    const tx = json.content?.transactions;
    const status = typeof tx?.status === 'string' ? tx.status.trim().toLowerCase() : undefined;
    const providerReference = tx?.transactionId != null ? String(tx.transactionId) : requestId;
    const description = json.response_description ?? 'No description from service';

    // Some products (education PINs, insurance) return their value without a
    // `transactions.status` block. Code 000 alone only says "processed" — it
    // is success only with delivered/successful or with the goods in the body.
    const hasDeliveredGoods =
      Boolean(json.purchased_code) ||
      Boolean(json.certUrl) ||
      (Array.isArray(json.cards) && json.cards.length > 0);
    const succeeded =
      code === CODE_SUCCESS &&
      (status === 'delivered' ||
        status === 'successful' ||
        (status === undefined && hasDeliveredGoods));

    if (succeeded) {
      return {
        success: true,
        providerReference,
        message: description,
        metadata: this.extractMetadata(json),
      };
    }

    // In-flight: 099, 020, or a pending/initiated/processing inner status.
    // 000 with no inner status and no goods is also still unknown.
    const inFlight =
      code === CODE_PROCESSING ||
      code === CODE_BILLER_CONFIRMED ||
      status === 'pending' ||
      status === 'initiated' ||
      status === 'processing' ||
      ((status === 'delivered' || status === 'successful') && code !== CODE_SUCCESS) ||
      (code === CODE_SUCCESS && status === undefined);
    if (inFlight) {
      return {
        success: false,
        unknown: true,
        providerReference,
        message: `Transaction still processing: ${description}`,
        metadata: { requestId },
      };
    }

    // Anything else is a definitive failure — safe to refund.
    return {
      success: false,
      providerReference,
      message: `Error ${code ?? 'unknown'}: ${description}`,
      metadata: { requestId },
    };
  }

  /**
   * Map a VTPass /requery response. Success needs an explicit
   * `content.transactions.status: delivered` with code 000. A bare 000 (no
   * inner transaction block) or any pending answer stays unknown, so the sweep
   * never marks an undelivered top-up successful.
   */
  private classifyRequery(json: VTPassResponse, requestId: string): ProviderTransactionResult {
    const code = json.code;
    const tx = json.content?.transactions;
    const status = typeof tx?.status === 'string' ? tx.status.trim().toLowerCase() : undefined;
    const providerReference = tx?.transactionId != null ? String(tx.transactionId) : requestId;
    const description = json.response_description ?? 'No description from service';
    const metadata = { requestId };

    if (code === CODE_SUCCESS && (status === 'delivered' || status === 'successful')) {
      return {
        success: true,
        providerReference,
        message: description,
        metadata: this.extractMetadata(json),
      };
    }

    // Definitive failure: documented failed / not-processed codes, or a failed
    // inner status on code 000.
    if (
      code === '016' ||
      code === '091' ||
      ((status === 'failed' || status === 'reversed') && code === CODE_SUCCESS)
    ) {
      return {
        success: false,
        providerReference,
        message: `Error ${code ?? 'unknown'}: ${description}`,
        metadata,
      };
    }

    // Everything else is still pending: 099, 020, 000 without an inner status,
    // pending, initiated and any response VTPass did not document as final.
    return {
      success: false,
      unknown: true,
      providerReference,
      message: `Transaction still pending: ${description}`,
      metadata,
    };
  }

  /** Pull useful fields (token, units, PINs, certificate, etc.) out of the response. */
  private extractMetadata(json: VTPassResponse): Record<string, unknown> {
    const meta: Record<string, unknown> = {};
    const content = json.content ?? {};

    // Electricity tokens arrive under content.purchased_token (and occasionally cards/pins)
    const token =
      content['purchased_token'] ??
      content['token'] ??
      (Array.isArray(content['cards']) ? (content['cards'] as Array<Record<string, unknown>>)[0]?.['pin'] : undefined);
    if (typeof token === 'string' && token) meta['token'] = token;

    const units = content['units'] ?? content['token_amount'];
    if (units !== undefined && units !== null && String(units) !== '') meta['units'] = String(units);

    // Education (WAEC) PINs arrive top-level: cards[{Serial, Pin}] and/or purchased_code text
    const cards = Array.isArray(json.cards) ? json.cards : Array.isArray(content['cards']) ? (content['cards'] as Array<Record<string, unknown>>) : null;
    if (cards && cards.length > 0) {
      meta['cards'] = cards.map((c) => ({
        serial: c['Serial'] ?? c['serial'] ?? null,
        pin: c['Pin'] ?? c['pin'] ?? null,
      }));
      meta['pin'] = cards[0]?.['Pin'] ?? cards[0]?.['pin'] ?? null;
    }
    if (typeof json.purchased_code === 'string' && json.purchased_code) {
      meta['purchasedCode'] = json.purchased_code;
    }

    // Insurance certificate URL
    if (typeof json.certUrl === 'string' && json.certUrl) meta['certUrl'] = json.certUrl;

    return meta;
  }

  private generateRequestId(): string {
    const now = new Date();
    const pad = (n: number, len = 2) => String(n).padStart(len, '0');
    const date = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`;
    const time = `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
    const rand = Math.random().toString(36).slice(2, 8);
    // VTPass expects ≤ 32 chars; format: YYYYMMDDHHIISS + short suffix
    return `${date}${time}${rand}`;
  }

  /**
   * VTPass expects Nigerian local phone format (0801…) — the platform stores
   * E.164 (+234…). Convert before sending; pass anything else through.
   */
  private toLocalPhone(phone: string): string {
    const digits = phone.replace(/\s+/g, '');
    if (/^\+234\d{10}$/.test(digits)) return `0${digits.slice(4)}`;
    if (/^234\d{10}$/.test(digits)) return `0${digits.slice(3)}`;
    return phone;
  }

  /** Shared GET for variation/product listing endpoints (accepts both /variation/:id and documented /service-variations?serviceID=). */
  private async fetchProducts(serviceId: string, extraQuery: Record<string, string> = {}): Promise<unknown[]> {
    const qs = new URLSearchParams({ serviceID: serviceId, ...extraQuery }).toString();
    const urls = [
      `${this.baseUrl}/service-variations?${qs}`,
      `${this.baseUrl}/variation/${encodeURIComponent(serviceId)}`,
    ]
    for (const url of urls) {
      try {
        const res = await fetch(url, { headers: this.getHeaders(), signal: AbortSignal.timeout(30_000) });
        if (!res.ok) continue;
        const json = (await res.json()) as {
          code?: string;
          content?: { variations?: unknown[]; varations?: unknown[] } | unknown[];
        };
        if (json.code && json.code !== CODE_SUCCESS) continue;
        const c = json.content;
        const variations = Array.isArray(c) ? c : (c?.variations ?? c?.varations ?? []);
        if (variations.length > 0) return variations as unknown[];
      } catch {
        continue;
      }
    }
    return [];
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
    return Object.keys(AIRTIME_SERVICE_IDS).map((code) => ({ code, name: names[code] ?? code }));
  }

  /** Networks this aggregator supports for data bundles. */
  async getDataNetworks(): Promise<Array<{ code: string; name: string }>> {
    const names: Record<string, string> = {
      MTN: 'MTN',
      AIRTEL: 'Airtel',
      GLO: 'Glo',
      '9MOBILE': '9mobile',
      SMILE: 'Smile',
      SPECTRANET: 'Spectranet',
    };
    return Object.keys(DATA_SERVICE_IDS).map((code) => ({ code, name: names[code] ?? code }));
  }

  /**
   * Map a raw VTPass /service-variations entry to our catalogue DTO. VTPass
   * variation_amount is in NAIRA — convert to our internal KOBO unit here so
   * services display and debit the same numbers they send for purchases.
   */
  private mapVariation(raw: Record<string, unknown>): Record<string, unknown> {
    const amountRaw = raw['variation_amount'] ?? raw['amount'] ?? raw['price'] ?? raw['plan_price'] ?? 0;
    const naira = Number(String(amountRaw).replace(/[^0-9.]/g, '')) || 0;
    const price = Math.round(naira * 100); // naira → kobo
    return {
      id: String(raw['variation_code'] ?? raw['id'] ?? raw['plan_id'] ?? ''),
      providerPlanId: String(raw['variation_code'] ?? raw['id'] ?? raw['plan_id'] ?? ''),
      name: String(raw['name'] ?? raw['variation_name'] ?? ''),
      price,
      sellingPrice: price,
      validity: String(
        raw['validate_period'] ?? raw['validity'] ?? raw['validityPeriod'] ?? raw['duration'] ?? '',
      ),
    };
  }

  async getDataPlans(networkCode: string): Promise<unknown[]> {
    const serviceId = DATA_SERVICE_IDS[networkCode];
    if (!serviceId) return [];
    const raw = await this.fetchProducts(serviceId);
    return (raw as Array<Record<string, unknown>>).map((v) => this.mapVariation(v));
  }

  async purchaseAirtime(request: AirtimePurchaseRequest): Promise<ProviderTransactionResult> {
    const serviceId = AIRTIME_SERVICE_IDS[request.networkCode];
    if (!serviceId) {
      return { success: false, message: `Network ${request.networkCode} is not supported` };
    }

    const { result } = await this.callPay({
      serviceID: serviceId,
      amount: request.amount / 100, // kobo → naira
      phone: this.toLocalPhone(request.phoneNumber),
      // Airtime takes no billersCode / variation_code
    });
    return result;
  }

  // ─── Data ──────────────────────────────────────────────────────

  async purchaseData(request: DataPurchaseRequest): Promise<ProviderTransactionResult> {
    const serviceId = DATA_SERVICE_IDS[request.networkCode];
    if (!serviceId) {
      return { success: false, message: `Network ${request.networkCode} is not supported by VTPass` };
    }

    const { result } = await this.callPay({
      serviceID: serviceId,
      billersCode: this.toLocalPhone(request.phoneNumber),
      variation_code: request.planId,
      phone: this.toLocalPhone(request.phoneNumber),
      // Data plans are priced by variation_code; amount is derived by VTPass.
    });
    return result;
  }

  // ─── Cable TV ──────────────────────────────────────────────────

  async getCableProviders(): Promise<unknown[]> {
    return Object.entries(CABLE_SERVICE_IDS).map(([code, serviceId]) => ({
      code,
      name: { DSTV: 'DSTV', GOTV: 'GOtv', STARTIMES: 'Startimes', SHOWMAX: 'Showmax' }[code] ?? code,
      serviceId,
    }));
  }

  async getCablePlans(providerCode: string): Promise<unknown[]> {
    const serviceId = CABLE_SERVICE_IDS[providerCode];
    if (!serviceId) return [];
    const raw = await this.fetchProducts(serviceId);
    return (raw as Array<Record<string, unknown>>).map((v) => this.mapVariation(v));
  }

  async verifyCableCustomer(
    request: CustomerVerificationRequest,
  ): Promise<unknown> {
    const serviceId = CABLE_SERVICE_IDS[request.providerCode];
    if (!serviceId) {
      return { success: false, error: `Cable provider ${request.providerCode} is not supported` };
    }

    try {
      const res = await fetch(`${this.baseUrl}/merchant-verify`, {
        method: 'POST',
        headers: this.postHeaders(),
        body: JSON.stringify({
          billersCode: request.identifier,
          serviceID: serviceId,
        }),
        signal: AbortSignal.timeout(30_000),
      });
      const json = await res.json();
      // Return EXACT response from API - no provider wrapping
      return json;
    } catch (error) {
      console.error('Cable verification network error:', error);
      return { success: false, error: error instanceof Error ? error.message : 'Network error' };
    }
  }

  async purchaseCable(request: CablePurchaseRequest): Promise<ProviderTransactionResult> {
    const serviceId = CABLE_SERVICE_IDS[request.providerCode];
    if (!serviceId) {
      return { success: false, message: `Cable provider ${request.providerCode} is not supported` };
    }

    const { result } = await this.callPay({
      serviceID: serviceId,
      billersCode: request.smartcardNumber,
      variation_code: request.planId,
      phone: request.customerPhone,
      subscription_type: 'renew',
      quantity: '1',
    });
    return result;
  }

  // ─── Electricity ───────────────────────────────────────────────

  async getElectricityProviders(): Promise<unknown[]> {
    return Object.entries(ELECTRICITY_SERVICE_IDS).map(([code, serviceId]) => ({
      code,
      name:
        {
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
      serviceId,
    }));
  }

  async verifyElectricityMeter(
    request: CustomerVerificationRequest & { meterType?: MeterType },
  ): Promise<unknown> {
    const serviceId = ELECTRICITY_SERVICE_IDS[request.providerCode];
    if (!serviceId) {
      return { success: false, error: `Disco ${request.providerCode} is not supported` };
    }

    try {
      const res = await fetch(`${this.baseUrl}/merchant-verify`, {
        method: 'POST',
        headers: this.postHeaders(),
        body: JSON.stringify({
          billersCode: request.identifier,
          serviceID: serviceId,
          type: (request.meterType ?? MeterType.PREPAID).toLowerCase(),
        }),
        signal: AbortSignal.timeout(30_000),
      });
      const json = await res.json();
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
    const serviceId = ELECTRICITY_SERVICE_IDS[request.providerCode];
    if (!serviceId) {
      return { success: false, message: `Disco ${request.providerCode} is not supported` };
    }

    const { result } = await this.callPay({
      serviceID: serviceId,
      billersCode: request.meterNumber,
      variation_code: request.meterType.toLowerCase(),
      amount: request.amount / 100, // kobo → naira
      phone: request.customerPhone,
    });
    return result;
  }

  // ─── Catalogue & wallet float ─────────────────────────────────

  async getProviderBalance(): Promise<{ balance: number; currency: string } | null> {
    try {
      const res = await fetch(`${this.baseUrl}/balance`, {
        headers: this.getHeaders(),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as {
        code?: string;
        content?: { wallet_balance?: string | number; wallet?: string | number; balance?: string | number };
        WalletBalance?: string | number;
      };
      if (json.code !== CODE_SUCCESS) return null;
      const raw = json.content?.wallet_balance ?? json.content?.wallet ?? json.content?.balance ?? json.WalletBalance;
      const balance = Number(raw);
      if (!Number.isFinite(balance)) return null;
      return { balance, currency: 'NGN' };
    } catch {
      return null;
    }
  }

  async getServiceCatalog(identifier?: string): Promise<Array<{
    serviceID: string;
    name: string;
    minimumAmount: number | null;
    maximumAmount: number | null;
    productType: string | null;
  }>> {
    const url = identifier
      ? `${this.baseUrl}/services?identifier=${encodeURIComponent(identifier)}`
      : `${this.baseUrl}/services`;
    try {
      const res = await fetch(url, { headers: this.getHeaders(), signal: AbortSignal.timeout(30_000) });
      if (!res.ok) return [];
      const json = (await res.json()) as {
        code?: string;
        content?: Array<{
          serviceID?: string;
          name?: string;
          minimium_amount?: string | number;
          maximum_amount?: string | number;
          product_type?: string;
        }>;
      };
      if (json.code !== CODE_SUCCESS || !Array.isArray(json.content)) return [];
      return json.content.map((s) => ({
        serviceID: String(s.serviceID ?? ''),
        name: String(s.name ?? ''),
        minimumAmount: s.minimium_amount != null ? Number(s.minimium_amount) : null,
        maximumAmount: s.maximum_amount != null ? Number(s.maximum_amount) : null,
        productType: s.product_type ?? null,
      }));
    } catch {
      return [];
    }
  }

  // ─── Education (WAEC) ─────────────────────────────────────────

  /** Meter-type/tariff variations the aggregator exposes for a disco. */
  async getElectricityTariffs(providerCode: string): Promise<unknown[]> {
    const serviceId = ELECTRICITY_SERVICE_IDS[providerCode];
    if (!serviceId) return [];
    const raw = await this.fetchProducts(serviceId);
    return (raw as Array<Record<string, unknown>>).map((rawItem) => {
      const flat = this.mapVariation(rawItem);
      // Electricity variations are the meter types (prepaid / postpaid).
      const meterType =
        String(rawItem['variation_code'] ?? '').toLowerCase() === 'postpaid' ? 'POSTPAID' : 'PREPAID';
      return { ...flat, meterType };
    });
  }

  async getEducationProducts(): Promise<unknown[]> {
    const raw = await this.fetchProducts('waec');
    return (raw as Array<Record<string, unknown>>).map((rawItem) => this.mapVariation(rawItem));
  }

  async purchaseEducation(request: EducationPurchaseRequest): Promise<ProviderTransactionResult> {
    const { result } = await this.callPay({
      serviceID: request.productCode,
      variation_code: request.variationCode,
      phone: this.toLocalPhone(request.phoneNumber),
      quantity: request.quantity && request.quantity > 1 ? String(request.quantity) : '1',
    });
    return result;
  }

  // ─── Insurance (third-party motor) ────────────────────────────

  async getInsuranceProducts(): Promise<unknown[]> {
    return this.fetchProducts('ui-insure');
  }

  /**
   * Generic GET for the universal-insurance reference lists
   * (options/color, options/engine-capacity, options/state, options/lga/{code},
   * options/brand, options/model/{code}). Exposed for the insurance options
   * controller; returns the raw response envelope.
   */
  async fetchUniversalInsuranceOptions(
    pathSuffix: string,
  ): Promise<{ code?: string; content?: Array<Record<string, unknown>> }> {
    try {
      const res = await fetch(`${this.baseUrl}/universal-insurance/${pathSuffix}`, {
        headers: this.getHeaders(),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) return {};
      return (await res.json()) as { code?: string; content?: Array<Record<string, unknown>> };
    } catch {
      return {};
    }
  }

  async purchaseInsurance(request: InsurancePurchaseRequest): Promise<ProviderTransactionResult> {
    const { result } = await this.callPay({
      serviceID: request.productCode,
      billersCode: request.plateNumber,
      variation_code: request.variationCode,
      phone: this.toLocalPhone(request.customerPhone),
      Insured_Name: request.insuredName,
      engine_capacity: request.engineCapacity,
      Chasis_Number: request.chassisNumber,
      Plate_Number: request.plateNumber,
      vehicle_make: request.vehicleMake,
      vehicle_color: request.vehicleColor,
      vehicle_model: request.vehicleModel,
      YearofMake: request.yearOfMake,
      state: request.stateCode,
      lga: request.lgaCode,
      ...(request.customerEmail ? { email: request.customerEmail } : {}),
    });
    return result;
  }

  // ─── Transaction status ────────────────────────────────────────

  async queryTransaction(providerReference: string): Promise<ProviderTransactionResult> {
    let json: VTPassResponse = {};
    try {
      const res = await fetch(
        `${this.baseUrl}/requery?request_id=${encodeURIComponent(providerReference)}`,
        { headers: this.getHeaders(), signal: AbortSignal.timeout(30_000) },
      );
      if (!res.ok) {
        return { success: false, unknown: true, message: `Service requery returned HTTP ${res.status}` };
      }
      json = (await res.json()) as VTPassResponse;
    } catch {
      return { success: false, unknown: true, message: 'Could not reach service requery' };
    }

    return this.classifyRequery(json, providerReference);
  }
}