import { z } from 'zod';

export const PASSWORD_MIN_LENGTH = 8;

/**
 * Only a short list of exact, very common passwords is blocked. Most users
 * can pick a simple password they remember.
 */
const COMMON_PASSWORDS = new Set([
  'password',
  'password1',
  'password123',
  '12345678',
  '123456789',
  '1234567890',
  '11111111',
  '00000000',
  'aaaaaaaa',
  'qwertyuiop',
  'iloveyou',
  'abcdefgh',
]);

/**
 * Server and client share this rule. New passwords must be at least
 * PASSWORD_MIN_LENGTH characters and must not be on the short common list.
 * Existing passwords still work for login; the rule applies to set/change.
 */
export const passwordSchema = z
  .string()
  .max(128, 'Password must be at most 128 characters')
  .superRefine((value, ctx) => {
    if (value.length < PASSWORD_MIN_LENGTH) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Password must be at least ${PASSWORD_MIN_LENGTH} characters`,
      });
      return;
    }
    if (COMMON_PASSWORDS.has(value.toLowerCase())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'This password is too common. Pick another password.',
      });
    }
  });
