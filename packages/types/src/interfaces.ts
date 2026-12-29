import {
  ServiceType,
  TransactionStatus,
  LedgerDirection,
  LedgerEntryType,
  Currency,
  MeterType,
} from './enums';

// ─── Base Entity ──────────────────────────────────────────────
export interface BaseEntity {
  id: string;
  createdAt: Date;
  updatedAt: Date;
}

// ─── Paginated Response ───────────────────────────────────────
export interface PaginatedResponse<T> {
  data: T[];
  meta: {
    total: number;
    page: number;
    limit: number;
    hasNext: boolean;
    cursor?: string;
  };
}

// ─── API Response ─────────────────────────────────────────────
export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: {
    code: string;
    message: string;
    details?: unknown;
  };
  timestamp: string;
  path?: string;
  requestId?: string;
}

// ─── Transaction Reference ────────────────────────────────────
export interface TransactionReference {
  internalReference: string;
}

// ─── Provider Transaction Result ──────────────────────────────
export interface ProviderTransactionResult {
  success: boolean;
  providerReference?: string;
  /** Aggregator code that handled the request, e.g. "alrahuz". */
  providerCode?: string;
  message?: string;
  metadata?: Record<string, unknown>;
  unknown?: boolean; // Ambiguous outcome — requires reconciliation
}

// ─── Airtime Purchase Request ─────────────────────────────────
export interface AirtimePurchaseRequest {
  networkCode: string;
  phoneNumber: string;
  amount: number; // in kobo
}

// ─── Data Purchase Request ────────────────────────────────────
export interface DataPurchaseRequest {
  networkCode: string;
  phoneNumber: string;
  planId: string;
}

// ─── Cable Purchase Request ───────────────────────────────────
export interface CablePurchaseRequest {
  providerCode: string;
  smartcardNumber: string;
  planId: string;
  /** Buyer's phone — aggregators like VTPass require it on every purchase. */
  customerPhone?: string;
}

// ─── Electricity Purchase Request ─────────────────────────────
export interface ElectricityPurchaseRequest {
  providerCode: string;
  meterNumber: string;
  meterType: MeterType;
  amount: number; // in kobo
  /** Buyer's phone — aggregators like VTPass require it on every purchase. */
  customerPhone?: string;
}

// ─── Education (WAEC) Purchase Request ───────────────────────
export interface EducationPurchaseRequest {
  /** VTPass serviceID, e.g. "waec" (result checker PIN). */
  productCode: string;
  /** VTPass variation_code — fixed-price product variant. */
  variationCode: string;
  phoneNumber: string;
  /** Number of PINs to purchase (default 1). */
  quantity?: number;
}

// ─── Insurance Purchase Request ───────────────────────────────
export interface InsurancePurchaseRequest {
  /** VTPass serviceID, e.g. "ui-insure" (third-party motor insurance). */
  productCode: string;
  /** VTPass variation_code — vehicle class (1 Private, 2 Commercial, …). */
  variationCode: string;
  /** Vehicle plate number (also sent as billersCode). */
  plateNumber: string;
  insuredName: string;
  chassisNumber: string;
  engineCapacity: string;
  vehicleMake: string;
  vehicleModel: string;
  vehicleColor: string;
  yearOfMake: string;
  stateCode: string;
  lgaCode: string;
  customerPhone: string;
  customerEmail?: string;
}

// ─── Customer Verification Request ────────────────────────────
export interface CustomerVerificationRequest {
  identifier: string; // smartcard, meter, etc.
  providerCode: string;
  /** Prepaid vs postpaid — aggregators like VTPass need it to verify meters. */
  meterType?: MeterType;
}

// ─── Customer Verification Result ─────────────────────────────
export interface CustomerVerificationResult {
  valid: boolean;
  customerName?: string;
  customerAddress?: string;
  accountBalance?: number;
  meterType?: MeterType;
  error?: string;
}

// ─── Wallet Balance ───────────────────────────────────────────
export interface WalletBalance {
  available: number; // in kobo
  ledger: number; // in kobo
  currency: Currency;
}

// ─── Ledger Entry ─────────────────────────────────────────────
export interface LedgerEntryData {
  walletId: string;
  transactionId?: string;
  type: LedgerEntryType;
  direction: LedgerDirection;
  amount: number;
  balanceBefore: number;
  balanceAfter: number;
  reference: string;
  description: string;
  metadata?: Record<string, unknown>;
}

// ─── Transaction State Transition ─────────────────────────────
export interface TransactionTransition {
  from: TransactionStatus;
  to: TransactionStatus;
  description: string;
}

// ─── Valid State Transitions ──────────────────────────────────
export const VALID_TRANSACTION_TRANSITIONS: Record<
  TransactionStatus,
  TransactionStatus[]
> = {
  [TransactionStatus.PENDING]: [TransactionStatus.PROCESSING, TransactionStatus.FAILED],
  [TransactionStatus.PROCESSING]: [
    TransactionStatus.SUCCESS,
    TransactionStatus.FAILED,
    TransactionStatus.UNKNOWN,
    TransactionStatus.REVERSED,
    TransactionStatus.REFUNDED,
  ],
  [TransactionStatus.SUCCESS]: [TransactionStatus.REFUNDED, TransactionStatus.REVERSED],
  [TransactionStatus.FAILED]: [TransactionStatus.PENDING], // For retry
  [TransactionStatus.UNKNOWN]: [
    TransactionStatus.SUCCESS,
    TransactionStatus.FAILED,
    TransactionStatus.REFUNDED,
  ],
  [TransactionStatus.REVERSED]: [],
  [TransactionStatus.REFUNDED]: [],
};

// ─── Receipt Data ─────────────────────────────────────────────
export interface TransactionReceipt {
  reference: string;
  serviceType: ServiceType;
  amount: number;
  fee: number;
  discount: number;
  totalAmount: number;
  currency: Currency;
  status: TransactionStatus;
  date: Date;
  provider?: string;
  recipient?: string;
  token?: string; // For electricity
  units?: string; // For electricity
}
