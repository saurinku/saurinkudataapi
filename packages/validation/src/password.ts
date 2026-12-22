import { z } from 'zod';

export const PASSWORD_MIN_LENGTH = 10;

/**
 * Passwords that attackers try first. The list holds common passwords and
 * their usual base words. A trailing number or two on a base word is also
 * rejected (for example "password123").
 */
const COMMON_PASSWORDS = new Set([
  'password',
  'password1',
  'password123',
  'passw0rd',
  'p@ssword',
  'p@ssw0rd',
  'admin',
  'admin123',
  'welcome',
  'welcome1',
  'letmein',
  'qwerty',
  'qwerty123',
  'qwertyuiop',
  'abc123',
  'iloveyou',
  'monkey',
  'dragon',
  'football',
  'baseball',
  'sunshine',
  'princess',
  'master',
  'shadow',
  'superman',
  'trustno1',
  'changeme',
  '1q2w3e4r',
  '1qaz2wsx',
  'zaq12wsx',
  'qazwsx',
  'asdfgh',
  'zxcvbn',
  '123456',
  '1234567',
  '12345678',
  '123456789',
  '1234567890',
  '123123',
  '111111',
  '000000',
  '112233',
  '121212',
  '654321',
  '666666',
  '888888',
  '999999',
  '87654321',
  '987654321',
  'saurinku',
  'saurinkudata',
  'access',
  'login',
  'root',
  'guest',
  'default',
  'secret',
  'money',
  'nigeria',
  'kaduna',
]);

function isCommonPassword(value: string): boolean {
  const lower = value.toLowerCase();
  if (COMMON_PASSWORDS.has(lower)) return true;
  const base = lower.replace(/\d+$/, '');
  return base.length > 0 && COMMON_PASSWORDS.has(base);
}

/**
 * Server and client share this rule. New passwords must be at least
 * PASSWORD_MIN_LENGTH characters and must not be a common password.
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
    if (isCommonPassword(value) || /(password|saurinku|123456|qwerty|letmein)/i.test(value)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'This password is too common. Pick a stronger password.',
      });
      return;
    }
    if (/^(.)\1+$/.test(value)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'This password is too easy to guess. Pick a stronger password.',
      });
    }
  });
