-- Fix the ledger entry type for purchased coupons.
-- Old rows were saved as BONUS. A purchased coupon is wallet funding, not a bonus.
-- Safe to run more than once.

BEGIN;

UPDATE "ledger_entries" le
SET "type" = 'WALLET_FUNDING'
FROM "coupons" c
WHERE le."reference" = 'COUPON-' || c."id"
  AND c."kind" = 'PURCHASED'
  AND le."type" = 'BONUS';

COMMIT;
