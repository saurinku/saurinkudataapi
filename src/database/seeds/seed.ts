import { DataSource } from 'typeorm';
import * as argon2 from 'argon2';

/**
 * Safe production seed.
 *
 * - Never changes the schema (synchronize is always off).
 * - Never creates a test balance or a weak default admin.
 * - Creates only the super admin user (with a zero-balance wallet) and the
 *   reference rows the app needs (providers, education and insurance options).
 *
 * Required environment variables:
 *   INITIAL_ADMIN_EMAIL, INITIAL_ADMIN_PASSWORD (12+ chars), INITIAL_ADMIN_PIN (4 digits)
 */
async function seed() {
  const email = (process.env['INITIAL_ADMIN_EMAIL'] ?? '').trim().toLowerCase();
  const password = process.env['INITIAL_ADMIN_PASSWORD'] ?? '';
  const pin = process.env['INITIAL_ADMIN_PIN'] ?? '';

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('Set a valid INITIAL_ADMIN_EMAIL before seeding.');
  }
  if (
    password.length < 12 ||
    password === 'ChangeMe123!' ||
    /change-in-production|changeme/i.test(password)
  ) {
    throw new Error('Set a strong INITIAL_ADMIN_PASSWORD (12+ characters) before seeding.');
  }
  if (!/^\d{4}$/.test(pin) || pin === '1234' || pin === '0000') {
    throw new Error('Set a non-default 4-digit INITIAL_ADMIN_PIN before seeding.');
  }

  const dataSource = new DataSource({
    type: 'postgres',
    url:
      process.env['DATABASE_URL'] ||
      'postgresql://vtu_user:vtu_password@localhost:5432/vtu_platform',
    // This seed only runs raw SQL, so it does not need to load entities.
    entities: [],
    synchronize: false,
  });

  await dataSource.initialize();
  console.log('Database connected for seeding...');

  const queryRunner = dataSource.createQueryRunner();
  await queryRunner.connect();
  await queryRunner.startTransaction();

  try {
    const passwordHash = await argon2.hash(password);
    const pinHash = await argon2.hash(pin);

    const existingAdmin = await queryRunner.query(
      `SELECT id FROM users WHERE email = $1 LIMIT 1`,
      [email],
    );
    let adminId: string;
    if (existingAdmin.length > 0) {
      adminId = existingAdmin[0].id;
      console.log('Super admin already exists; leaving the account unchanged.');
    } else {
      const inserted = await queryRunner.query(
        `INSERT INTO users ("firstName", "lastName", email, phone, "passwordHash", "pinHash", status, "emailVerified", "phoneVerified", role, roles, "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE', true, true, 'SUPER_ADMIN', ARRAY['SUPER_ADMIN']::text[], NOW(), NOW())
         RETURNING id`,
        ['Admin', 'User', email, '+2348000000000', passwordHash, pinHash],
      );
      adminId = inserted[0].id;
      console.log('Super admin created (' + email + ')');
    }

    // The admin needs a wallet for the wallet pages and purchase checks.
    await queryRunner.query(
      `INSERT INTO wallets ("userId", currency, "availableBalance", "ledgerBalance", status, version, "createdAt", "updatedAt")
       VALUES ($1, 'NGN', 0, 0, 'ACTIVE', 0, NOW(), NOW())
       ON CONFLICT ("userId") DO NOTHING`,
      [adminId],
    );

    // Reference rows the app needs. No test balances are created.
    const educationProducts = [
      { name: 'WAEC Result Checker PIN (WASSCE)', productCode: 'waec', variationCode: 'waecdirect', sellingPrice: 90000, displayOrder: 1 },
    ];
    for (const p of educationProducts) {
      await queryRunner.query(
        `INSERT INTO education_products ("productCode", "variationCode", name, "costPrice", "sellingPrice", "isActive", "displayOrder", "createdAt", "updatedAt")
         SELECT $1::varchar, $2::varchar, $3::varchar, $4::bigint, $5::bigint, true, $6::int, NOW(), NOW()
         WHERE NOT EXISTS (
           SELECT 1 FROM education_products WHERE "productCode" = $1::varchar AND "variationCode" = $2::varchar
         )`,
        [p.productCode, p.variationCode, p.name, p.sellingPrice, p.sellingPrice, p.displayOrder],
      );
    }
    console.log('Education products seeded');

    const insuranceOptions = [
      { name: 'Third-Party Motor Insurance — Private', productCode: 'ui-insure', variationCode: '1', sellingPrice: 300000, displayOrder: 1 },
      { name: 'Third-Party Motor Insurance — Commercial', productCode: 'ui-insure', variationCode: '2', sellingPrice: 500000, displayOrder: 2 },
      { name: 'Third-Party Motor Insurance — Tricycles', productCode: 'ui-insure', variationCode: '3', sellingPrice: 150000, displayOrder: 3 },
      { name: 'Third-Party Motor Insurance — Motorcycle', productCode: 'ui-insure', variationCode: '4', sellingPrice: 300000, displayOrder: 4 },
    ];
    for (const o of insuranceOptions) {
      await queryRunner.query(
        `INSERT INTO insurance_options ("productCode", "variationCode", name, "costPrice", "sellingPrice", "isActive", "displayOrder", "createdAt", "updatedAt")
         SELECT $1::varchar, $2::varchar, $3::varchar, $4::bigint, $5::bigint, true, $6::int, NOW(), NOW()
         WHERE NOT EXISTS (
           SELECT 1 FROM insurance_options WHERE "productCode" = $1::varchar AND "variationCode" = $2::varchar
         )`,
        [o.productCode, o.variationCode, o.name, o.sellingPrice, o.sellingPrice, o.displayOrder],
      );
    }
    console.log('Insurance options seeded');

    await queryRunner.query(
      `INSERT INTO providers (name, "code", status, "supportedServices", priority, "isDefault", "isActive", "createdAt", "updatedAt")
       VALUES ($1, $2, 'UP', $3, 5, true, true, NOW(), NOW()) ON CONFLICT ("code") DO NOTHING`,
      ['VTPass', 'vtpass', 'AIRTIME,DATA,CABLE,ELECTRICITY,EDUCATION,INSURANCE'],
    );
    await queryRunner.query(
      `INSERT INTO providers (name, "code", status, "supportedServices", priority, "isDefault", "isActive", "createdAt", "updatedAt")
       VALUES ($1, $2, 'UP', $3, 4, false, true, NOW(), NOW()) ON CONFLICT ("code") DO NOTHING`,
      ['AlrahuzData', 'alrahuz', 'AIRTIME,DATA,CABLE,ELECTRICITY'],
    );
    await queryRunner.query(
      `INSERT INTO providers (name, "code", status, "supportedServices", priority, "isDefault", "isActive", "createdAt", "updatedAt")
       VALUES ($1, $2, 'UP', $3, 3, false, true, NOW(), NOW()) ON CONFLICT ("code") DO NOTHING`,
      ['Pairgate', 'pairgate', 'AIRTIME,DATA,CABLE,ELECTRICITY'],
    );
    console.log('Providers seeded');

    await queryRunner.commitTransaction();
    console.log('Seeding completed successfully!');
  } catch (error) {
    await queryRunner.rollbackTransaction();
    console.error('Seeding failed:', error);
    throw error;
  } finally {
    await queryRunner.release();
    await dataSource.destroy();
  }
}

seed().catch((err) => {
  console.error(err);
  process.exit(1);
});
