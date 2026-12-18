// ─── User Roles ───────────────────────────────────────────────
export enum UserRole {
  CUSTOMER = 'CUSTOMER',
  SUPPORT = 'SUPPORT',
  FINANCE = 'FINANCE',
  ADMIN = 'ADMIN',
  SUPER_ADMIN = 'SUPER_ADMIN',
}

// ─── User Status ──────────────────────────────────────────────
export enum UserStatus {
  ACTIVE = 'ACTIVE',
  SUSPENDED = 'SUSPENDED',
  PENDING_VERIFICATION = 'PENDING_VERIFICATION',
}

// ─── Transaction Service Types ────────────────────────────────
export enum ServiceType {
  AIRTIME = 'AIRTIME',
  DATA = 'DATA',
  CABLE = 'CABLE',
  ELECTRICITY = 'ELECTRICITY',
  EDUCATION = 'EDUCATION',
  INSURANCE = 'INSURANCE',
  WALLET_FUNDING = 'WALLET_FUNDING',
  REFUND = 'REFUND',
  COMMISSION = 'COMMISSION',
  BONUS = 'BONUS',
}

// ─── Transaction Status ───────────────────────────────────────
export enum TransactionStatus {
  PENDING = 'PENDING',
  PROCESSING = 'PROCESSING',
  SUCCESS = 'SUCCESS',
  FAILED = 'FAILED',
  UNKNOWN = 'UNKNOWN',
  REVERSED = 'REVERSED',
  REFUNDED = 'REFUNDED',
}

// ─── Ledger Entry Direction ───────────────────────────────────
export enum LedgerDirection {
  CREDIT = 'CREDIT',
  DEBIT = 'DEBIT',
}

// ─── Ledger Entry Type ────────────────────────────────────────
export enum LedgerEntryType {
  WALLET_FUNDING = 'WALLET_FUNDING',
  AIRTIME_PURCHASE = 'AIRTIME_PURCHASE',
  DATA_PURCHASE = 'DATA_PURCHASE',
  CABLE_PAYMENT = 'CABLE_PAYMENT',
  ELECTRICITY_PAYMENT = 'ELECTRICITY_PAYMENT',
  EDUCATION_PURCHASE = 'EDUCATION_PURCHASE',
  INSURANCE_PURCHASE = 'INSURANCE_PURCHASE',
  REFUND = 'REFUND',
  REVERSAL = 'REVERSAL',
  COMMISSION = 'COMMISSION',
  BONUS = 'BONUS',
  ADJUSTMENT = 'ADJUSTMENT',
}

// ─── Wallet Status ────────────────────────────────────────────
export enum WalletStatus {
  ACTIVE = 'ACTIVE',
  FROZEN = 'FROZEN',
  CLOSED = 'CLOSED',
}

// ─── Currency ─────────────────────────────────────────────────
export enum Currency {
  NGN = 'NGN',
}

// ─── Payment Status ───────────────────────────────────────────
export enum PaymentStatus {
  PENDING = 'PENDING',
  PROCESSING = 'PROCESSING',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
  ABANDONED = 'ABANDONED',
}

// ─── Provider Status ──────────────────────────────────────────
export enum ProviderStatus {
  UP = 'UP',
  DEGRADED = 'DEGRADED',
  DOWN = 'DOWN',
  MAINTENANCE = 'MAINTENANCE',
}

// ─── Meter Type ───────────────────────────────────────────────
export enum MeterType {
  PREPAID = 'PREPAID',
  POSTPAID = 'POSTPAID',
}

// ─── Notification Channel ─────────────────────────────────────
export enum NotificationChannel {
  EMAIL = 'EMAIL',
  SMS = 'SMS',
  PUSH = 'PUSH',
  IN_APP = 'IN_APP',
}

// ─── Notification Event ───────────────────────────────────────
export enum NotificationEvent {
  USER_REGISTERED = 'USER_REGISTERED',
  WALLET_FUNDED = 'WALLET_FUNDED',
  PURCHASE_SUCCESSFUL = 'PURCHASE_SUCCESSFUL',
  PURCHASE_FAILED = 'PURCHASE_FAILED',
  PURCHASE_REFUNDED = 'PURCHASE_REFUNDED',
  SECURITY_ALERT = 'SECURITY_ALERT',
  PASSWORD_CHANGED = 'PASSWORD_CHANGED',
  LOGIN_ALERT = 'LOGIN_ALERT',
  PROMOTION = 'PROMOTION',
}

// ─── Support Ticket Status ────────────────────────────────────
export enum TicketStatus {
  OPEN = 'OPEN',
  IN_PROGRESS = 'IN_PROGRESS',
  WAITING_FOR_USER = 'WAITING_FOR_USER',
  RESOLVED = 'RESOLVED',
  CLOSED = 'CLOSED',
}

// ─── Ticket Priority ──────────────────────────────────────────
export enum TicketPriority {
  LOW = 'LOW',
  MEDIUM = 'MEDIUM',
  HIGH = 'HIGH',
  URGENT = 'URGENT',
}

// ─── Beneficiary Type ─────────────────────────────────────────
export enum BeneficiaryType {
  AIRTIME = 'AIRTIME',
  DATA = 'DATA',
  CABLE = 'CABLE',
  ELECTRICITY = 'ELECTRICITY',
  EDUCATION = 'EDUCATION',
  INSURANCE = 'INSURANCE',
}

// ─── Pricing Level ────────────────────────────────────────────
export enum PricingLevel {
  CUSTOMER = 'CUSTOMER',
  AGENT = 'AGENT',
  RESELLER = 'RESELLER',
  PARTNER = 'PARTNER',
}

// ─── Audit Action ─────────────────────────────────────────────
export enum AuditAction {
  USER_SUSPENDED = 'USER_SUSPENDED',
  USER_ACTIVATED = 'USER_ACTIVATED',
  PRICE_UPDATED = 'PRICE_UPDATED',
  PROVIDER_DISABLED = 'PROVIDER_DISABLED',
  PROVIDER_ENABLED = 'PROVIDER_ENABLED',
  REFUND_CREATED = 'REFUND_CREATED',
  WALLET_ADJUSTED = 'WALLET_ADJUSTED',
  ADMIN_LOGIN = 'ADMIN_LOGIN',
  PRODUCT_CREATED = 'PRODUCT_CREATED',
  PRODUCT_UPDATED = 'PRODUCT_UPDATED',
  PRODUCT_DELETED = 'PRODUCT_DELETED',
}

// ─── Feature Flag ─────────────────────────────────────────────
export enum FeatureFlag {
  AIRTIME = 'AIRTIME',
  DATA = 'DATA',
  CABLE = 'CABLE',
  ELECTRICITY = 'ELECTRICITY',
  EDUCATION = 'EDUCATION',
  INSURANCE = 'INSURANCE',
  WALLET_FUNDING = 'WALLET_FUNDING',
  REFERRALS = 'REFERRALS',
  COMMISSIONS = 'COMMISSIONS',
  MAINTENANCE_MODE = 'MAINTENANCE_MODE',
}
