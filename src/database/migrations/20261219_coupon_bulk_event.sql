-- Add event batch support to coupons.
-- Safe to run more than once.

BEGIN;

ALTER TABLE "coupons" ADD COLUMN IF NOT EXISTS "batchId" uuid NULL;
ALTER TABLE "coupons" ADD COLUMN IF NOT EXISTS "eventName" varchar(120) NULL;

CREATE INDEX IF NOT EXISTS "IDX_coupons_batch_id" ON "coupons" ("batchId");

COMMIT;
