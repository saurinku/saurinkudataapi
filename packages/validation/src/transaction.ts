import { z } from 'zod';
import { phoneNumberSchema } from './phone';

export const airtimePurchaseSchema = z
  .object({
    networkCode: z.string().min(1).max(10),
    phoneNumber: phoneNumberSchema,
    amount: z.number().int().positive().max(50_000_00), // in kobo, cap ₦50,000
    pin: z.string().length(4).regex(/^\d{4}$/, 'Invalid transaction PIN'),
  })
  .strict();

export const fundWalletSchema = z
  .object({
    amount: z.number().int().positive().max(10_000_000_00), // kobo, cap ₦10m
  })
  .strict();

export type FundWalletDto = z.infer<typeof fundWalletSchema>;

export const dataPurchaseSchema = z
  .object({
    networkCode: z.string().min(1).max(10),
    phoneNumber: phoneNumberSchema,
    // Plan ids come from the aggregator's live catalogue (numeric ids / slugs),
    // not local UUID rows.
    planId: z.string().min(1),
    // The total (kobo) the client showed the user. When present it must match
    // the current price exactly, so a moved provider price is rejected rather
    // than silently charged.
    expectedPrice: z.number().int().positive().optional(),
    pin: z.string().length(4).regex(/^\d{4}$/, 'Invalid transaction PIN'),
  })
  .strict();

export const cableSubscribeSchema = z
  .object({
    providerCode: z.string().min(1).max(20),
    smartcardNumber: z.string().min(1).max(20).trim(),
    planId: z.string().min(1),
    // The total (kobo) the client showed the user; must match the current price.
    expectedPrice: z.number().int().positive().optional(),
    pin: z.string().length(4).regex(/^\d{4}$/, 'Invalid transaction PIN'),
  })
  .strict();

export const cableVerifySchema = z
  .object({
    providerCode: z.string().min(1).max(20),
    smartcardNumber: z.string().min(1).max(20).trim(),
  })
  .strict();

export const electricityVerifySchema = z
  .object({
    providerCode: z.string().min(1).max(20),
    meterNumber: z.string().min(1).max(20).trim(),
    meterType: z.enum(['PREPAID', 'POSTPAID']),
  })
  .strict();

export const electricityPaySchema = z
  .object({
    providerCode: z.string().min(1).max(20),
    meterNumber: z.string().min(1).max(20).trim(),
    meterType: z.enum(['PREPAID', 'POSTPAID']),
    amount: z.number().int().positive().max(50_000_00), // in kobo, cap ₦50,000
    validity: z.string().optional(),
    pin: z.string().length(4).regex(/^\d{4}$/, 'Invalid transaction PIN'),
  })
  .strict();

export const walletFundSchema = z
  .object({
    amount: z.number().int().positive(), // in kobo
  })
  .strict();export const educationPurchaseSchema = z
  .object({
    productCode: z.string().min(1).max(50),
    variationCode: z.string().min(1).max(50),
    phoneNumber: phoneNumberSchema,
    quantity: z.number().int().positive().max(10).optional(),
    // Total (kobo) for the quantity shown to the user; must match the charge.
    expectedPrice: z.number().int().positive().optional(),
    pin: z.string().length(4).regex(/^\d{4}$/, 'Invalid transaction PIN'),
  })
  .strict();

export const insurancePurchaseSchema = z
  .object({
    productCode: z.string().min(1).max(50),
    variationCode: z.string().min(1).max(20),
    plateNumber: z.string().min(2).max(15).trim().toUpperCase(),
    insuredName: z.string().min(2).max(100).trim(),
    chassisNumber: z.string().min(5).max(30).trim(),
    engineCapacity: z.string().min(1).max(10).trim(),
    vehicleMake: z.string().min(1).max(10).trim(),
    vehicleModel: z.string().min(1).max(10).trim(),
    vehicleColor: z.string().min(1).max(10).trim(),
    yearOfMake: z
      .string()
      .regex(/^\d{4}$/, 'Year of make must be a 4-digit year')
      .trim(),
    stateCode: z.string().min(1).max(10).trim(),
    lgaCode: z.string().min(1).max(10).trim(),
    phoneNumber: phoneNumberSchema,
    pin: z.string().length(4).regex(/^\d{4}$/, 'Invalid transaction PIN'),
  })
  .strict();

export const transactionPinSchema = z
  .object({
    pin: z.string().length(4).regex(/^\d{4}$/, 'PIN must be 4 digits'),
  })
  .strict();

export const setTransactionPinSchema = z
  .object({
    pin: z.string().length(4).regex(/^\d{4}$/, 'PIN must be 4 digits'),
    confirmPin: z.string().length(4).regex(/^\d{4}$/, 'PIN must be 4 digits'),
    currentPassword: z.string().min(1),
  })
  .strict()
  .refine((data) => data.pin === data.confirmPin, {
    message: 'PINs do not match',
    path: ['confirmPin'],
  });

export const changeTransactionPinSchema = z
  .object({
    currentPin: z.string().length(4).regex(/^\d{4}$/, 'Invalid current PIN'),
    newPin: z.string().length(4).regex(/^\d{4}$/, 'Invalid new PIN'),
  })
  .strict();

export type AirtimePurchaseDto = z.infer<typeof airtimePurchaseSchema>;
export type DataPurchaseDto = z.infer<typeof dataPurchaseSchema>;
export type CableSubscribeDto = z.infer<typeof cableSubscribeSchema>;
export type CableVerifyDto = z.infer<typeof cableVerifySchema>;
export type ElectricityVerifyDto = z.infer<typeof electricityVerifySchema>;
export type ElectricityPayDto = z.infer<typeof electricityPaySchema>;
export type EducationPurchaseDto = z.infer<typeof educationPurchaseSchema>;
export type InsurancePurchaseDto = z.infer<typeof insurancePurchaseSchema>;
export type WalletFundDto = z.infer<typeof walletFundSchema>;
export type TransactionPinDto = z.infer<typeof transactionPinSchema>;
export type SetTransactionPinDto = z.infer<typeof setTransactionPinSchema>;
export type ChangeTransactionPinDto = z.infer<typeof changeTransactionPinSchema>;
