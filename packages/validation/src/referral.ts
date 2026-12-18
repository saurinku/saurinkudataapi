import { z } from 'zod';

export const referralStatsSchema = z.object({}).strict();

const commissionRate = z.number().min(0).max(100);

export const referralCommissionSettingsSchema = z
  .object({
    enabled: z.boolean().optional(),
    duration: z.enum(['LIFETIME', 'UNTIL_DATE']).optional(),
    /** Inclusive last day for commission, YYYY-MM-DD. */
    endDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'endDate must be a date in YYYY-MM-DD format')
      .nullable()
      .optional(),
    /** Percentage of the purchase margin, per service. */
    services: z
      .object({
        AIRTIME: commissionRate.optional(),
        DATA: commissionRate.optional(),
        CABLE: commissionRate.optional(),
        ELECTRICITY: commissionRate.optional(),
        EDUCATION: commissionRate.optional(),
        INSURANCE: commissionRate.optional(),
      })
      .strict()
      .optional(),
    /** Skip commissions below this margin. Naira; converted to kobo server-side. */
    minMargin: z.number().min(0).max(1_000_000).optional(),
    /** Monthly cap per referrer. Naira; 0 = no cap. */
    monthlyCap: z.number().min(0).max(100_000_000).optional(),
  })
  .strict();

export const updateReferralSettingsSchema = z
  .object({
    enabled: z.boolean().optional(),
    /** Bonus to the referrer, in naira (converted to kobo server-side). */
    referrerBonus: z.number().positive().max(1_000_000).optional(),
    /** Optional welcome bonus for the new user, in naira. 0 disables. */
    refereeBonus: z.number().min(0).max(1_000_000).optional(),
    trigger: z.enum(['REGISTRATION', 'FIRST_PURCHASE']).optional(),
    /** Minimum first-purchase amount (naira) required for the award. */
    minPurchaseAmount: z.number().min(0).max(1_000_000).optional(),
    commission: referralCommissionSettingsSchema.optional(),
  })
  .strict();
