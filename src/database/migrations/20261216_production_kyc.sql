-- Production schema update for identity verification and reserved accounts.
-- Safe to run more than once.
--
-- The platform does not store BVN, NIN or date of birth, so this file does NOT
-- add columns for them. It only adds the identityVerified flag, the CBN tier
-- (if missing), and the indexes that let one user hold more than one virtual
-- account while keeping every account number unique per provider.

BEGIN;

ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "identityVerified" boolean NOT NULL DEFAULT false;

ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "kycTier" integer NOT NULL DEFAULT 1;

-- Drop an old unique constraint that allowed only one virtual account per user.
DO $$
DECLARE
  rec record;
BEGIN
  FOR rec IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'virtual_accounts'
      AND c.contype = 'u'
      AND array_length(c.conkey, 1) = 1
      AND (
        SELECT a.attname
        FROM pg_attribute a
        WHERE a.attrelid = t.oid AND a.attnum = c.conkey[1]
      ) = 'userId'
  LOOP
    EXECUTE format('ALTER TABLE public.virtual_accounts DROP CONSTRAINT IF EXISTS %I', rec.conname);
  END LOOP;
END $$;

-- Drop an old single-column unique index on virtual_accounts("userId") if present.
DO $$
DECLARE
  rec record;
BEGIN
  FOR rec IN
    SELECT i.indexname
    FROM pg_indexes i
    WHERE i.schemaname = 'public'
      AND i.tablename = 'virtual_accounts'
      AND i.indexdef LIKE 'CREATE UNIQUE INDEX%'
      AND i.indexdef LIKE '%("userId")%'
      AND i.indexdef NOT LIKE '%,%'
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS public.%I', rec.indexname);
  END LOOP;
END $$;

-- One account number can belong to only one provider; a user may have several.
CREATE UNIQUE INDEX IF NOT EXISTS "IDX_virtual_accounts_provider_account_number"
  ON "virtual_accounts" ("provider", "accountNumber");

CREATE INDEX IF NOT EXISTS "IDX_virtual_accounts_provider_reference"
  ON "virtual_accounts" ("provider", "accountReference");

CREATE INDEX IF NOT EXISTS "IDX_virtual_accounts_account_number"
  ON "virtual_accounts" ("accountNumber");

COMMIT;
