-- Register Pairgate as a selectable aggregator.
-- Safe to run more than once.

BEGIN;

INSERT INTO "providers" (
  "name",
  "code",
  "status",
  "supportedServices",
  "priority",
  "isDefault",
  "isActive",
  "createdAt",
  "updatedAt"
)
VALUES (
  'Pairgate',
  'pairgate',
  'UP',
  'AIRTIME,DATA,CABLE,ELECTRICITY',
  3,
  false,
  true,
  NOW(),
  NOW()
)
ON CONFLICT ("code") DO NOTHING;

COMMIT;
