import { z } from 'zod';

/**
 * Normalise Nigerian phone input to E.164 (+234…).
 *
 * Accepts the forms people actually type — local `0803…`, bare `803…`,
 * `234803…` and already-international `+234803…` — and returns `+234…`.
 * Anything else is returned as typed (trimmed) so non-Nigerian numbers still
 * validate against the generic pattern below.
 */
export function normalizePhoneNumber(input: string): string {
  const digits = String(input ?? '').replace(/[\s\-().]/g, '');
  if (/^\+234\d{10}$/.test(digits)) return digits;
  if (/^234\d{10}$/.test(digits)) return `+${digits}`;
  if (/^0\d{10}$/.test(digits)) return `+234${digits.slice(1)}`;
  if (/^[789]\d{9}$/.test(digits)) return `+234${digits}`;
  return digits;
}

/** Phone number accepted as 0XX…, 234…, +234… or bare 10-digit; stored as +234… */
export const phoneNumberSchema = z
  .string()
  .trim()
  .transform(normalizePhoneNumber)
  .refine((value) => /^\+?[1-9]\d{6,14}$/.test(value), 'Invalid phone number');
