/**
 * Money utilities — all monetary values are integers (kobo).
 * 1 NGN = 100 kobo
 */

/**
 * Convert naira to kobo
 * @example nairaToKobo(500) // => 50000
 */
export function nairaToKobo(naira: number): number {
  return Math.round(naira * 100);
}

/**
 * Convert kobo to naira
 * @example koboToNaira(50000) // => 500
 */
export function koboToNaira(kobo: number): number {
  return kobo / 100;
}

/**
 * Format kobo as naira string
 * @example formatNaira(10050) // => "₦100.50"
 */
export function formatNaira(kobo: number): string {
  const naira = koboToNaira(kobo);
  return `₦${naira.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Add two amounts (in kobo) safely
 */
export function addAmounts(a: number, b: number): number {
  return a + b;
}

/**
 * Subtract two amounts (in kobo) safely
 */
export function subtractAmounts(a: number, b: number): number {
  return a - b;
}

/**
 * Validate that an amount is a positive integer (kobo)
 */
export function isValidAmount(amount: unknown): amount is number {
  return typeof amount === 'number' && Number.isInteger(amount) && amount > 0;
}
