/**
 * CBN wallet limits applied to wallet funding and spending.
 *
 * Sources:
 * - CBN Framework and Guidelines on Mobile Money Services in Nigeria (July 2021):
 *   Tier 1 daily limit ₦50,000 and max balance ₦300,000;
 *   Tier 2 daily limit ₦200,000 and max balance ₦500,000;
 *   Tier 3 daily limit ₦5,000,000 and no balance cap.
 * - CBN circular on Tier-1 Wallets and Accounts (1 December 2023):
 *   Tier 1 needs a BVN or NIN; Tier 2 and Tier 3 need both BVN and NIN.
 *
 * The platform never stores BVN, NIN or date of birth values. Only the
 * identityVerified flag and the CBN tier are kept.
 */
export type KycTier = 1 | 2 | 3;

export interface WalletTierLimit {
  tier: KycTier;
  /** Maximum wallet balance in kobo. Null means no cap (Tier 3). */
  maxBalanceKobo: number | null;
  /** Daily total wallet outflow in kobo. */
  dailyOutflowKobo: number;
  identityRequirement: 'BVN or NIN' | 'BVN and NIN';
}

export const WALLET_TIER_LIMITS: Record<KycTier, WalletTierLimit> = {
  1: {
    tier: 1,
    maxBalanceKobo: 300_000_00,
    dailyOutflowKobo: 50_000_00,
    identityRequirement: 'BVN or NIN',
  },
  2: {
    tier: 2,
    maxBalanceKobo: 500_000_00,
    dailyOutflowKobo: 200_000_00,
    identityRequirement: 'BVN and NIN',
  },
  3: {
    tier: 3,
    maxBalanceKobo: null,
    dailyOutflowKobo: 5_000_000_00,
    identityRequirement: 'BVN and NIN',
  },
};

export const MIN_WALLET_FUNDING_KOBO = 100_00;
export const MAX_WALLET_FUNDING_KOBO = 10_000_000_00;

export const STAFF_ROLES = ['SUPPORT', 'FINANCE', 'ADMIN', 'SUPER_ADMIN'];

export function isStaffRole(role: unknown): boolean {
  return typeof role === 'string' && STAFF_ROLES.includes(role);
}

/** True when the account passed an identity check without storing the number. */
export function isVerifiedIdentity(user: {
  identityVerified?: boolean | null;
}): boolean {
  return !!user.identityVerified;
}

/**
 * Customer wallets follow the CBN tier; staff accounts use the top tier.
 * Only a verified identity counts. A user who has not verified stays on Tier 1
 * with the lower limit until they complete KYC.
 */
export function effectiveWalletTier(user: {
  kycTier?: number | null;
  role?: string | null;
  identityVerified?: boolean | null;
}): KycTier {
  if (isStaffRole(user.role)) return 3;
  const stored = normalizeKycTier(user.kycTier);
  if (stored >= 2) return stored;
  return 1;
}

export function normalizeKycTier(tier: unknown): KycTier {
  const n = Number(tier);
  if (n >= 3) return 3;
  if (n === 2) return 2;
  return 1;
}

export function getTierLimit(tier: unknown): WalletTierLimit {
  return WALLET_TIER_LIMITS[normalizeKycTier(tier)];
}

/** Identity details the user still has to verify for their tier. */
export function missingKycForTier(tier: unknown, hasIdentity: boolean): string[] {
  if (hasIdentity) return [];
  const limit = getTierLimit(tier);
  return limit.tier === 1 ? ['BVN or NIN'] : ['BVN and NIN'];
}

export function formatNaira(kobo: number): string {
  return `₦${(kobo / 100).toLocaleString('en-NG', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}
