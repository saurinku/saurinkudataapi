import { z } from 'zod';

export const createBeneficiarySchema = z
  .object({
    type: z.enum(['AIRTIME', 'DATA', 'CABLE', 'ELECTRICITY']),
    name: z.string().min(1).max(100).trim(),
    identifier: z.string().min(1).max(50).trim(),
    providerCode: z.string().min(1).max(20).optional(),
    networkCode: z.string().min(1).max(10).optional(),
  })
  .strict();

export const updateBeneficiarySchema = createBeneficiarySchema
  .partial()
  .strict();

export type CreateBeneficiaryDto = z.infer<typeof createBeneficiarySchema>;
export type UpdateBeneficiaryDto = z.infer<typeof updateBeneficiarySchema>;

export const registerPushTokenSchema = z
  .object({
    token: z.string().regex(/^ExponentPushToken\[[^\]]+\]$/),
    deviceId: z.string().min(1).max(20).optional(),
    platform: z.enum(['android', 'ios']).optional(),
  })
  .strict();

export type RegisterPushTokenDto = z.infer<typeof registerPushTokenSchema>;

const identityNumberSchema = z
  .string()
  .trim()
  .regex(/^\d{11}$/, 'Must be 11 digits');

const dateOfBirthSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the format YYYY-MM-DD')
  .refine((value) => {
    const date = new Date(`${value}T00:00:00Z`);
    if (Number.isNaN(date.getTime())) return false;
    if (date.toISOString().slice(0, 10) !== value) return false;
    return date.getTime() <= Date.now();
  }, 'Enter a valid date of birth');

export const createKycAccountSchema = z
  .object({
    identityType: z.enum(['bvn', 'nin']),
    identityNumber: identityNumberSchema,
    dateOfBirth: dateOfBirthSchema.optional(),
    fullName: z.string().trim().min(3).max(100).optional(),
  })
  .strict();

export type CreateKycAccountDto = z.infer<typeof createKycAccountSchema>;

/** Identity check without saving the number or date of birth. */
export const verifyIdentitySchema = z
  .object({
    identityType: z.enum(['bvn', 'nin']),
    identityNumber: identityNumberSchema,
    dateOfBirth: dateOfBirthSchema.optional(),
    fullName: z.string().trim().min(3).max(100).optional(),
  })
  .strict();

export type VerifyIdentityDto = z.infer<typeof verifyIdentitySchema>;

export const redeemCouponSchema = z
  .object({
    code: z.string().trim().min(4, 'Enter a valid coupon code').max(32),
  })
  .strict();

export type RedeemCouponDto = z.infer<typeof redeemCouponSchema>;
