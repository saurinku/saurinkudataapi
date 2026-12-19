import { registerAs } from '@nestjs/config';

export type FundingProviderName = 'monnify' | 'paystack' | 'simulated' | 'none';

const PROVIDERS: FundingProviderName[] = [
  'monnify',
  'paystack',
  'simulated',
  'none',
];

function normalizeProvider(value: string | undefined): FundingProviderName | null {
  const v = value?.trim().toLowerCase();
  return PROVIDERS.includes(v as FundingProviderName) ? (v as FundingProviderName) : null;
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

export default registerAs('funding', () => {
  const environment = process.env['NODE_ENV'] || 'development';
  const simulation = /^true$/i.test(process.env['FUNDING_SIMULATION'] ?? '');

  const monnify = {
    baseUrl: stripTrailingSlash(
      process.env['MONNIFY_BASE_URL'] ||
        (environment === 'production'
          ? 'https://api.monnify.com'
          : 'https://sandbox.monnify.com'),
    ),
    apiKey: process.env['MONNIFY_API_KEY'] || '',
    secretKey: process.env['MONNIFY_SECRET_KEY'] || '',
    contractCode: process.env['MONNIFY_CONTRACT_CODE'] || '',
    // Monnify signs webhooks with the client secret unless a separate key is set.
    webhookSecret:
      process.env['MONNIFY_WEBHOOK_SECRET'] || process.env['MONNIFY_SECRET_KEY'] || '',
  };

  const monnifyConfigured = !!(
    monnify.apiKey &&
    monnify.secretKey &&
    monnify.contractCode
  );
  const paystackConfigured = !!process.env['PAYSTACK_SECRET_KEY'];

  const requested = normalizeProvider(process.env['FUNDING_PROVIDER']);
  const provider: FundingProviderName =
    requested ??
    (simulation
      ? 'simulated'
      : monnifyConfigured
        ? 'monnify'
        : paystackConfigured
          ? 'paystack'
          : environment === 'production'
            ? 'none'
            : 'simulated');

  // CBN wants identity details before a wallet receives money. Keep the check
  // on in production; development can opt in with FUNDING_REQUIRE_KYC=true.
  const kycEnv = process.env['FUNDING_REQUIRE_KYC'];
  const kycRequired =
    kycEnv != null && kycEnv !== ''
      ? /^true$/i.test(kycEnv)
      : environment === 'production';

  return {
    provider,
    simulation,
    environment,
    monnify,
    paystackSecretKey: process.env['PAYSTACK_SECRET_KEY'] || '',
    kycRequired,
  };
});
