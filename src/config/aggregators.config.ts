import { registerAs } from '@nestjs/config';

export default registerAs('aggregators', () => ({
  // ── VTPass ────────────────────────────────────────────────────
  // VTPASS_ENV accepts "sandbox" (default), "production", or a full base URL
  // (e.g. https://sandbox.vtpass.com) — the /api suffix is normalised by the
  // adapter, so any of these resolve to a working base URL.
  vtpassBaseUrl: (() => {
    const raw = process.env['VTPASS_ENV']?.trim();
    if (raw && /^https?:\/\//i.test(raw)) return raw;
    if (raw === 'production') return 'https://vtpass.com/api';
    return 'https://sandbox.vtpass.com/api';
  })(),
  vtpassApiKey: process.env['VTPASS_API_KEY'] || '',
  vtpassSecretKey: process.env['VTPASS_SECRET_KEY'] || '',
  vtpassPublic:
    process.env['VTPASS_PUBLIC_KEY'] || process.env['VTPASS_API_KEY'] || '',

  // ── Future aggregators (VTU.ng, ClubKonnect, Buypower…) ───────
  // Each adapter reads its own env block; unconfigured aggregators are simply
  // not selectable in the dashboard.
  vtungBaseUrl: process.env['VTUNG_BASE_URL'] || 'https://vtu.ng/wp-json/api/v2',
  vtungUsername: process.env['VTUNG_USERNAME'] || '',
  vtungPassword: process.env['VTUNG_PASSWORD'] || '',

  clubkonnectBaseUrl:
    process.env['CLUBKONNECT_BASE_URL'] || 'https://clubkonnect.com/api',
  clubkonnectUserId: process.env['CLUBKONNECT_USERID'] || '',
  clubkonnectApiKey: process.env['CLUBKONNECT_API_KEY'] || '',

  buypowerBaseUrl: process.env['BUYPOWER_BASE_URL'] || 'https://api.buypower.ng/v1',
  buypowerEmail: process.env['BUYPOWER_EMAIL'] || '',
  buypowerPassword: process.env['BUYPOWER_PASSWORD'] || '',

  // ── Pairgate (pairgate.com) ──────────────────────────────────
  // Docs: https://pairgate.com/developers — Bearer-token JSON REST API.
  // Amounts on the wire are NAIRA; our internal money unit is KOBO.
  pairgateBaseUrl: process.env['PAIRGATE_BASE_URL'] || 'https://pairgate.com/api/v1',
  pairgateApiKey: process.env['PAIRGATE_API_KEY'] || '',
  pairgateWebhookSecret: process.env['PAIRGATE_WEBHOOK_SECRET'] || '',
  // "true" routes purchases/verifications through Pairgate's /test endpoints
  // (same API key, no funds deducted) — flip to false for live purchases.
  pairgateTestMode: /^true$/i.test(process.env['PAIRGATE_TEST_MODE'] ?? ''),

  // ── AlrahuzData (alrahuzdata.com.ng) ─────────────────────────
  // Docs: https://documenter.getpostman.com/view/18957639/2s9YR6buRK
  // Auth is a `Token <key>` Authorization header; amounts on the wire are NAIRA.
  alrahuzBaseUrl: process.env['ALRAHUZ_BASE_URL'] || 'https://alrahuzdata.com.ng/api',
  alrahuzApiKey: process.env['ALRAHUZ_API_KEY'] || '',
}));

export const AGGREGATOR_CONFIG_KEY = 'aggregators';
