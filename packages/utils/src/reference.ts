import { ServiceType } from '@vtu/types';

/**
 * Generate a unique internal reference for transactions.
 * Format: VTU-{PREFIX}-{DATE}-{RANDOM}
 * @example generateTransactionReference(ServiceType.AIRTIME) // => "VTU-AIR-20260918-A1B2C3D4"
 */
export function generateTransactionReference(serviceType: ServiceType): string {
  const prefix = getServicePrefix(serviceType);
  const date = formatDate(new Date());
  const random = generateRandomHex(8);
  return `VTU-${prefix}-${date}-${random}`;
}

/**
 * Generate a unique payment reference
 * @example generatePaymentReference() // => "PAY-20260918-F5E6D7C8"
 */
export function generatePaymentReference(): string {
  const date = formatDate(new Date());
  const random = generateRandomHex(8);
  return `PAY-${date}-${random}`;
}

/**
 * Generate a unique idempotency key
 * @example generateIdempotencyKey() // => "01KXYZ1234..."
 */
export function generateIdempotencyKey(): string {
  return `01K${generateRandomHex(24).toUpperCase()}`;
}

function getServicePrefix(serviceType: ServiceType): string {
  const prefixes: Record<ServiceType, string> = {
    [ServiceType.AIRTIME]: 'AIR',
    [ServiceType.DATA]: 'DAT',
    [ServiceType.CABLE]: 'CBL',
    [ServiceType.ELECTRICITY]: 'ELC',
    [ServiceType.EDUCATION]: 'EDU',
    [ServiceType.INSURANCE]: 'INS',
    [ServiceType.WALLET_FUNDING]: 'WLT',
    [ServiceType.REFUND]: 'REF',
    [ServiceType.COMMISSION]: 'COM',
    [ServiceType.BONUS]: 'BNS',
  };
  return prefixes[serviceType];
}

function formatDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}${month}${day}`;
}

function generateRandomHex(length: number): string {
  const bytes = new Uint8Array(length / 2);
  // Use crypto if available, otherwise Math.random
  if (typeof globalThis.crypto !== 'undefined') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
