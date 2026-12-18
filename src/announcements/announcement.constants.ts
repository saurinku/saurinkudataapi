export const ANNOUNCEMENT_TONES = ['PROMO', 'INFO', 'WARNING', 'OUTAGE'] as const;
export type AnnouncementTone = (typeof ANNOUNCEMENT_TONES)[number];

/** Purchasable services an announcement can be targeted at. */
export const ANNOUNCEMENT_SERVICES = [
  'AIRTIME',
  'DATA',
  'CABLE',
  'ELECTRICITY',
  'EDUCATION',
  'INSURANCE',
] as const;

export const ANNOUNCEMENT_AUDIENCES = ['ALL', 'NEW_USERS', ...ANNOUNCEMENT_SERVICES] as const;
export type AnnouncementAudience = (typeof ANNOUNCEMENT_AUDIENCES)[number];

/**
 * Where the live announcement is rendered:
 * BANNER  — strip at the top of every protected page
 * OVERLAY — modal over the dashboard screen
 * SIDE    — floating panel docked to the right edge
 */
export const ANNOUNCEMENT_DISPLAY_TYPES = ['BANNER', 'OVERLAY', 'SIDE'] as const;
export type AnnouncementDisplayType =
  (typeof ANNOUNCEMENT_DISPLAY_TYPES)[number];

/** How long a user counts as "new" for NEW_USERS announcements. */
export const NEW_USER_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
