// Run the SQL migrations in order. On an empty database, create the full
// schema first from 00000000000000_full_schema.sql.
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const root = path.resolve(__dirname, '..');
const migrationsDir = path.join(root, 'src', 'database', 'migrations');
const fullSchemaFile = path.join(migrationsDir, '00000000000000_full_schema.sql');
const incrementalFiles = [
  '20261216_production_kyc.sql',
  '20261217_funding_methods_coupons.sql',
  '20261218_coupon_ledger_type.sql',
  '20261219_coupon_bulk_event.sql',
  '20261219_pairgate_provider.sql',
];

async function main() {
  const connectionString =
    process.env.DATABASE_URL ||
    'postgresql://vtu_user:vtu_password@localhost:5432/vtu_platform';
  const client = new Client({ connectionString });
  await client.connect();
  try {
    const existing = await client.query(
      "SELECT to_regclass('public.users') AS table_name",
    );
    if (!existing.rows[0]?.table_name) {
      if (!fs.existsSync(fullSchemaFile)) {
        throw new Error('Full schema file is missing: ' + fullSchemaFile);
      }
      console.log('Empty database: creating the full schema...');
      await client.query(fs.readFileSync(fullSchemaFile, 'utf8'));
    }
    for (const file of incrementalFiles) {
      const fullPath = path.join(migrationsDir, file);
      if (!fs.existsSync(fullPath)) {
        throw new Error('Migration file is missing: ' + fullPath);
      }
      console.log('Running ' + file + '...');
      await client.query(fs.readFileSync(fullPath, 'utf8'));
    }
    console.log('Migrations complete.');
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
