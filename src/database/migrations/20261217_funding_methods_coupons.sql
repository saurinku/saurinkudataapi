-- Production schema update for funding coupons.
-- Safe to run more than once.
--
-- Funding method on/off switches and the funding fee live in
-- platform_settings, so they need no schema change. Coupons need one table.
-- Dynamic (one-time) Monnify accounts are stored in virtual_accounts with
-- status = 'DYNAMIC', which needs no schema change.

BEGIN;

CREATE TABLE IF NOT EXISTS "coupons" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "code" varchar(32) NOT NULL,
  "amountKobo" bigint NOT NULL,
  "status" varchar(20) NOT NULL DEFAULT 'ACTIVE',
  "kind" varchar(20) NOT NULL DEFAULT 'FREE',
  "assignedUserId" uuid NULL,
  "createdByUserId" uuid NOT NULL,
  "createdByEmail" varchar(255) NOT NULL,
  "createdByRole" varchar(30) NULL,
  "redeemedByUserId" uuid NULL,
  "redeemedAt" timestamptz NULL,
  "redemptionReference" varchar(120) NULL,
  "expiresAt" timestamptz NULL,
  "note" varchar(255) NULL,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "IDX_coupons_code" ON "coupons" ("code");
CREATE INDEX IF NOT EXISTS "IDX_coupons_assigned_user" ON "coupons" ("assignedUserId");
CREATE INDEX IF NOT EXISTS "IDX_coupons_created_by" ON "coupons" ("createdByUserId");

COMMIT;
