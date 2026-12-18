# Go-live checklist: coupons and wallet

Work through this list on the production server before opening the platform.

## 1. Database migrations

Run the migration runner on the production database:

```bash
cd apps/api
DATABASE_URL="postgresql://..." npm run migration:run
```

The runner creates the full schema from `src/database/migrations/00000000000000_full_schema.sql` when the database is empty, then runs these four SQL files in order:

1. `src/database/migrations/20261216_production_kyc.sql`
2. `src/database/migrations/20261217_funding_methods_coupons.sql`
3. `src/database/migrations/20261218_coupon_ledger_type.sql`
4. `src/database/migrations/20261219_coupon_bulk_event.sql`

The four incremental files are safe to run again (uses `IF NOT EXISTS` / guarded updates). The full schema file is only for an empty database.

After truncating data, keep the schema. Do not drop tables.

## 2. Production environment variables (`apps/api`)

The API refuses to start in production when any of these is missing or unsafe:

- `NODE_ENV=production`
- `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`: different random values, 32+ characters each
- `DATABASE_URL`: production Postgres, not localhost
- `REDIS_URL`: production Redis, not localhost
- `FRONTEND_URL`: public `https://` address
- `FUNDING_SIMULATION=false`
- `FUNDING_PROVIDER`: `monnify` or `paystack` (not `simulated`) with live keys
- `MONNIFY_BASE_URL`: live URL (no `sandbox`)
- `PAYSTACK_SECRET_KEY`: live key (`sk_live_...`) when Paystack is used. The Paystack webhook signature is checked with this same secret key.
- `VTPASS_ENV=production`, `PAIRGATE_TEST_MODE=false`
- `RESEND_API_KEY`, `MAIL_FROM`: so coupon, admin alert and account emails deliver
- `COOKIE_SAMESITE` / `COOKIE_DOMAIN` (set when the web app and API are on different hosts)

Rotate any vendor key that was ever shared in chat or committed. Check `apps/api/.env` now.

## 3. Webhooks

Register these public URLs with each provider:

- Monnify: `https://<api-host>/api/v1/wallet/funding/webhook/monnify` (set `MONNIFY_WEBHOOK_SECRET`; if unset, the Monnify secret key is used). On the Monnify dashboard, tick **Transaction completion** only. The API handles `SUCCESSFUL_TRANSACTION` and ignores the other event types. The Monnify requery job (section 6) is the safety net for a missed webhook.
- Paystack: `https://<api-host>/api/v1/wallet/funding/webhook` (the signature is checked with `PAYSTACK_SECRET_KEY`; `PAYSTACK_WEBHOOK_SECRET` is not used)

## 3b. Seed the super admin (after truncating data)

Run the seed once with strong values. It never changes the schema and never adds a test balance. It creates only the super admin user (with a zero-balance wallet) and the reference providers/products.

```bash
cd apps/api
NODE_ENV=production \
DATABASE_URL="postgresql://..." \
INITIAL_ADMIN_EMAIL="you@yourdomain.com" \
INITIAL_ADMIN_PASSWORD="a-long-random-password" \
INITIAL_ADMIN_PIN="4826" \
npm run seed
```

The seed refuses weak or default values. After the admin is created, you may delete `src/database/seeds/seed.ts` and remove the `seed` script from `package.json` so it cannot be run again in production.

## 4. Admin and finance checks in the browser

- Log in as ADMIN: `/admin/funding-methods` toggles each method on/off; the customer Fund Wallet dropdown follows.
- `/admin/funding-fee`: the fee shows on the reserved account card and the wallet page.
- `/admin/coupons`:
  - Create a single free coupon and a purchased coupon. The ledger type is BONUS for free and WALLET FUNDING for purchased.
  - Bulk create an event batch with each amount option: same, random range, chosen list.
  - Download the PDF in all layouts (1, 4, 12, 24 per A4) with Saurinku brand and a custom brand + logo. Print one 24-up page and check the small text.
  - Download the CSV and check creator + redeemer columns.
  - Expire one coupon, void one coupon, and void unused coupons in a batch.
- Log in as a user: Fund Wallet shows a coupon box (when turned on). Apply an active coupon: wallet is credited, a receipt email arrives, and the admin sees who redeemed it.
- Check an expired, void and already-used coupon are all rejected.
- Check a user cannot apply more than 20 coupons in one day.

## 5. Money checks

- Run one real low-value transfer to a reserved account and one to a dynamic account. Confirm wallet credit, fee deduction and ledger entry.
- Leave one dynamic account unpaid past expiry (about 55 minutes). Confirm the payment becomes ABANDONED and nothing is debited. The reconciliation sweep runs every 5 minutes and does this automatically.
- Confirm a late webhook for an abandoned dynamic payment still credits the wallet.
- Trigger a failed webhook signature: admin users get an in-app notification and an email.

## 6. Monnify pending funding requery

### Background job

The API schedules a BullMQ job named `requery-funding-pending` on the `reconciliation` queue. It runs every 5 minutes and starts when the API starts, so no cron or extra service is needed. Check the API log for `Reconciliation and Monnify funding requery jobs scheduled (every 5 minutes)` at boot.

What the job does:

- It runs only when `FUNDING_PROVIDER=monnify` and the Monnify keys are set.
- It finds Monnify payments in `PENDING`, `PROCESSING` or `ABANDONED` that are between 2 minutes and 24 hours old.
- It checks up to 50 payments per run and up to 24 times per payment.
- For each payment it calls `GET /api/v2/transactions/{txnRef}` on Monnify.
- If Monnify says the money arrived, it credits the wallet through the same path as the webhook (fee, daily tier cap, one-time credit, notification, ledger entry).
- It stores the check result on the payment: `requeryAttempts`, `lastRequeryAt`, `lastRequeryStatus`, `lastRequeryAmountKobo` and `lastRequeryError`.
- A credited payment becomes `COMPLETED` and is skipped in later runs. A payment is never credited twice.
- After 24 automatic checks, the job stops checking that payment. A staff member can still check it by hand from `/admin/support`.

Check the log line for each run that checks at least one payment:

`Monnify requery sweep: X checked, Y credited, Z still pending, F failed, E error(s)`

### Staff check steps

Roles allowed: `SUPPORT`, `ADMIN`, `SUPER_ADMIN`, `FINANCE`.

1. Log in and open `/admin/support`.
2. Find the card **Pending wallet funding (Monnify)**. It lists open Monnify payments, newest first, with amount, reference, customer, time and the last Monnify answer.
3. To check one payment, press **Check** on that row.
4. To check all pending payments now, press **Check all now**. This does the same work as the job (up to 50 payments). The API limits this button to 10 presses a minute per staff user.
5. To check one customer, open the customer in a ticket or in the customer lookup and press **Check wallet funding**. This reads the customer's Monnify reserved account transfers and credits any paid transfer that was missed. It also checks the customer's pending one-time (dynamic) accounts.
6. Read the result message. Each check returns one of these results:
   - `credited`: Monnify confirms the money arrived and the wallet is credited.
   - `still-pending`: Monnify shows `PENDING`, `PROCESSING` or `ABANDONED`. The money has not arrived yet.
   - `failed`: Monnify shows a failed status, or the credit was held by a limit or check. Nothing was credited. Check the admin alerts.
   - `already-completed`: the payment was already credited. No change is made.
   - `no-transaction`: Monnify has no record of the reference yet. Check the Monnify dashboard.
   - `not-monnify`: the payment did not use Monnify.
7. Ask the customer to refresh the wallet page after a credit. Do not credit the wallet by hand from the admin panel.

The staff endpoints are under `/api/v1/admin/funding`:

- `GET /payments?status=OPEN&search=<text>&limit=20`
- `POST /payments/requery-pending`
- `POST /payments/:id/requery`
- `POST /users/:userId/requery`

### Test the requery job after a real transfer

Do this on a test or staging copy first, or with a small amount in production.

1. Make sure the API runs with `FUNDING_PROVIDER=monnify` and live or sandbox Monnify keys. Confirm the boot log shows the requery job was scheduled.
2. To test the missed-webhook case, turn off the Monnify webhook for the test (remove the URL on the Monnify dashboard, or use a test API host that Monnify cannot reach). If the webhook stays on, the webhook may credit the payment first, and then the requery job will correctly skip it.
3. Log in as a customer and copy the reserved account number from the wallet page. Make one small real transfer to that account from your bank app. Keep the receipt (amount, sender, time).
4. Wait at least 2 minutes. The job does not check payments younger than 2 minutes.
5. Open `/admin/support` as `SUPPORT` or `ADMIN`. The new payment must show in the **Pending wallet funding (Monnify)** card. It is `PENDING` and shows `Not checked with Monnify yet.`
6. Press **Check** on that row. Expected result: a `credited` message with the amount received. The payment becomes `COMPLETED`, the row leaves the open list, the row stores Monnify status `SUCCESSFUL`, and the wallet balance increases by the amount minus the funding fee. Check the wallet ledger entry and the customer notification.
7. Press **Check** on the same payment again (use `status=ALL` to find it, or repeat the customer check). Expected result: `already-completed`, and the wallet balance does not change.
8. To test the automatic job instead of the button: make a second small transfer and do not press **Check**. Wait up to 5 minutes for the next run. Expected result: the API log shows the sweep line with `1 credited`, and the wallet is credited once without any staff action.
9. To test the missed reserved-account transfer case: with the webhook off, make one transfer and wait for the payment row to appear. Then run the customer check with **Check wallet funding** on that customer. Expected result: the card finds the transfer in the Monnify reserved account list and credits it once. Press it again: expected result `alreadyCredited`, with no second credit.
10. After the test, turn the Monnify webhook URL back on. The webhook and the requery job use the same credit path, so both on is safe.
11. Also check a failed or zero-amount case: leave one dynamic account unpaid past expiry (section 5). After it becomes `ABANDONED`, send a late payment. The requery job or a staff **Check** must still credit the wallet once.
