/**
 * What a customer's request is about. Kept as a fixed list so the admin inbox
 * can group and filter requests without free-text drift.
 */
export const SUPPORT_CATEGORIES = [
  'TRANSACTION',
  'WALLET',
  'ACCOUNT',
  'AIRTIME',
  'DATA',
  'CABLE',
  'ELECTRICITY',
  'EDUCATION',
  'INSURANCE',
  'OTHER',
] as const;

export type SupportCategory = (typeof SUPPORT_CATEGORIES)[number];

/** Statuses a support agent may set on a request. */
export const SUPPORT_STATUSES = [
  'OPEN',
  'IN_PROGRESS',
  'WAITING_FOR_USER',
  'RESOLVED',
  'CLOSED',
] as const;

/** Statuses that still need someone's attention. */
export const ACTIVE_SUPPORT_STATUSES = ['OPEN', 'IN_PROGRESS', 'WAITING_FOR_USER'] as const;
