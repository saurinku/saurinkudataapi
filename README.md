# SaurinkuData API

NestJS API for SaurinkuData: accounts, KYC, wallets, Monnify and Paystack funding, bill payments, coupons, support and admin reports.

## Requirements

- Node.js 20 or newer
- PostgreSQL (with the `pgcrypto` extension if your setup needs it)
- Redis (background jobs use BullMQ)

## Setup

1. Copy the environment template and fill in your values:

   ```bash
   cp .env.example .env
   ```

2. Start PostgreSQL and Redis. A dev compose file is included:

   ```bash
   docker compose up -d
   ```

3. Install packages. The shared types, utils and validation packages live in `packages/` and build together with the API:

   ```bash
   npm install
   ```

4. Run the database migrations. On an empty database this creates the full schema first, then runs the incremental SQL files:

   ```bash
   npm run migration:run
   ```

5. Seed the super admin user. Strong values are required; the seed never changes the schema and never adds a test balance:

   ```bash
   INITIAL_ADMIN_EMAIL="you@yourdomain.com" \
   INITIAL_ADMIN_PASSWORD="a-long-random-password" \
   INITIAL_ADMIN_PIN="4826" \
   npm run seed
   ```

## Run

```bash
# development (watch mode)
npm run start:dev

# production
npm run build
npm run start:prod
```

The API listens on port `3000` by default (`APP_PORT`) with the prefix `/api/v1`. Swagger docs are served under `/api/docs` when enabled (development only). Health check: `GET /api/v1/health`.

## Background jobs

The API schedules repeatable BullMQ jobs every 5 minutes:

- `reconcile-pending`: reconciles pending purchases and expires stale one-time funding accounts.
- `requery-funding-pending`: asks Monnify about pending wallet funding payments and credits any paid transfer.

Staff can also check Monnify funding from the web admin support page. See `GO_LIVE_CHECKLIST.md` section 6.

## Webhooks

- Monnify: `https://<api-host>/api/v1/wallet/funding/webhook/monnify`
- Paystack: `https://<api-host>/api/v1/wallet/funding/webhook`

Set the matching webhook secret in `.env`.

## Before go-live

Read `GO_LIVE_CHECKLIST.md` for migrations, production environment variables, webhooks and money checks.
