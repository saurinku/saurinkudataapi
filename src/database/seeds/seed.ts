import { DataSource } from 'typeorm';
import * as argon2 from 'argon2';

async function seed() {
  const dataSource = new DataSource({
    type: 'postgres',
    url: process.env['DATABASE_URL'] || 'postgresql://vtu_user:vtu_password@localhost:5432/vtu_platform',
    entities: ['src/**/*.entity.ts'],
    // Never let a seed run alter the production schema.
    synchronize: process.env['NODE_ENV'] !== 'production',
  });

  await dataSource.initialize();
  console.log('Database connected for seeding...');

  const queryRunner = dataSource.createQueryRunner();
  await queryRunner.connect();
  await queryRunner.startTransaction();

  try {
    // No catalogue is seeded here. Data plans, cable plans and electricity discos
    // are shown from the routed aggregator's live catalogue and priced by
    // PricingService, so local copies would only be stale dummy rows that
    // nothing reads.

    const isProduction = process.env['NODE_ENV'] === 'production';
    const adminEmail = process.env['INITIAL_ADMIN_EMAIL'] || 'admin@vtu-platform.com';
    const configuredPassword = process.env['INITIAL_ADMIN_PASSWORD'];
    const configuredPin = process.env['INITIAL_ADMIN_PIN'];
    if (isProduction) {
      if (!configuredPassword || configuredPassword === 'ChangeMe123!' || configuredPassword.length < 12) {
        throw new Error('Set a strong INITIAL_ADMIN_PASSWORD (12+ characters) before seeding production.');
      }
      if (!configuredPin || !/^\d{4,6}$/.test(configuredPin) || configuredPin === '1234') {
        throw new Error('Set a non-default INITIAL_ADMIN_PIN (4-6 digits) before seeding production.');
      }
    }
    const adminPassword = configuredPassword || 'ChangeMe123!';
    const adminPin = configuredPin || '1234';
    const adminHash = await argon2.hash(adminPassword);
    const adminPinHash = await argon2.hash(adminPin);

    await queryRunner.query(
      `INSERT INTO users ("firstName", "lastName", email, phone, "passwordHash", "pinHash", status, "emailVerified", "phoneVerified", role, "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE', true, true, 'SUPER_ADMIN', NOW(), NOW())
       ON CONFLICT (email) DO UPDATE SET "pinHash" = EXCLUDED."pinHash" WHERE users."pinHash" IS NULL`,
      ['Admin', 'User', adminEmail, '+2348000000000', adminHash, adminPinHash],
    );
    console.log('Admin user seeded (' + adminEmail + ')');

    // ── Admin wallet with a development float (never in production) ──
    const adminRows = isProduction
      ? []
      : await queryRunner.query(`SELECT id FROM users WHERE email = $1 LIMIT 1`, [adminEmail]);
    if (adminRows.length > 0) {
      const adminId: string = adminRows[0].id;
      const fundingAmount = 100_000_000; // ₦1,000,000 in kobo — dev float for testing purchases
      const insertedWallet = await queryRunner.query(
        `INSERT INTO wallets ("userId", currency, "availableBalance", "ledgerBalance", status, version, "createdAt", "updatedAt")
         VALUES ($1, 'NGN', $2, $2, 'ACTIVE', 0, NOW(), NOW())
         ON CONFLICT ("userId") DO NOTHING
         RETURNING id`,
        [adminId, fundingAmount],
      );
      if (insertedWallet.length > 0) {
        const walletId: string = insertedWallet[0].id;
        await queryRunner.query(
          `INSERT INTO ledger_entries ("walletId", "transactionId", type, direction, amount, "balanceBefore", "balanceAfter", reference, description)
           VALUES ($1, NULL, 'WALLET_FUNDING', 'CREDIT', $2, 0, $2, 'SEED-ADMIN-FUNDING', 'Development seed funding for admin wallet')`,
          [walletId, fundingAmount],
        );
        console.log('Admin wallet seeded (₦1,000,000 dev float)');
      } else {
        console.log('Admin wallet already exists — skipping');
      }
    }

    // Seed WAEC education products (source: https://vtpass.com/documentation/waec-result-checker-api/)
    const educationProducts = [
      { name: 'WAEC Result Checker PIN (WASSCE)', productCode: 'waec', variationCode: 'waecdirect', sellingPrice: 90000, displayOrder: 1 },
    ];
    for (const p of educationProducts) {
      await queryRunner.query(
        `INSERT INTO education_products ("productCode", "variationCode", name, "costPrice", "sellingPrice", "isActive", "displayOrder", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, true, $6, NOW(), NOW()) ON CONFLICT DO NOTHING`,
        [p.productCode, p.variationCode, p.name, p.sellingPrice, p.sellingPrice, p.displayOrder],
      );
    }
    console.log('Education products seeded');

    // Seed third-party motor insurance options (source: https://vtpass.com/documentation/third-party-insurance/)
    const insuranceOptions = [
      { name: 'Third-Party Motor Insurance — Private', productCode: 'ui-insure', variationCode: '1', sellingPrice: 300000, displayOrder: 1 },
      { name: 'Third-Party Motor Insurance — Commercial', productCode: 'ui-insure', variationCode: '2', sellingPrice: 500000, displayOrder: 2 },
      { name: 'Third-Party Motor Insurance — Tricycles', productCode: 'ui-insure', variationCode: '3', sellingPrice: 150000, displayOrder: 3 },
      { name: 'Third-Party Motor Insurance — Motorcycle', productCode: 'ui-insure', variationCode: '4', sellingPrice: 300000, displayOrder: 4 },
    ];
    for (const o of insuranceOptions) {
      await queryRunner.query(
        `INSERT INTO insurance_options ("productCode", "variationCode", name, "costPrice", "sellingPrice", "isActive", "displayOrder", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, true, $6, NOW(), NOW()) ON CONFLICT DO NOTHING`,
        [o.productCode, o.variationCode, o.name, o.sellingPrice, o.sellingPrice, o.displayOrder],
      );
    }
    console.log('Insurance options seeded');

    // Real aggregators are seeded active so they can receive traffic
    // VTPass requires credentials in environment variables to be functional
    await queryRunner.query(
      `INSERT INTO providers (name, "code", status, "supportedServices", priority, "isDefault", "isActive", "createdAt", "updatedAt")
       VALUES ($1, $2, 'UP', $3, 5, true, true, NOW(), NOW()) ON CONFLICT ("code") DO NOTHING`,
      ['VTPass', 'vtpass', ['AIRTIME', 'DATA', 'CABLE', 'ELECTRICITY', 'EDUCATION', 'INSURANCE']],
    );
    console.log('VTPass provider seeded (active - configure credentials to use)');

    // AlrahuzData — appears in dashboard routing once ALRAHUZ_API_KEY is set.
    // Priority 4 keeps auto-routing on VTPass unless Alrahuz is chosen explicitly.
    await queryRunner.query(
      `INSERT INTO providers (name, "code", status, "supportedServices", priority, "isDefault", "isActive", "createdAt", "updatedAt")
       VALUES ($1, $2, 'UP', $3, 4, false, true, NOW(), NOW()) ON CONFLICT ("code") DO NOTHING`,
      ['AlrahuzData', 'alrahuz', ['AIRTIME', 'DATA', 'CABLE', 'ELECTRICITY']],
    );
    console.log('AlrahuzData provider seeded (configure ALRAHUZ_API_KEY to use)');

    // Pairgate is commented out - use VTPass or configure real credentials
    // await queryRunner.query(
    //   `INSERT INTO providers (name, "code", status, "supportedServices", priority, "isDefault", "isActive", "createdAt", "updatedAt")
    //      VALUES ($1, $2, 'UP', $3, 5, false, true, NOW(), NOW()) ON CONFLICT ("code") DO UPDATE SET "isActive" = true`,
    //      ['Pairgate', 'pairgate', ['AIRTIME', 'DATA', 'CABLE', 'ELECTRICITY']]
    //   );
    // console.log('Pairgate provider seeded (active by default in this workspace)');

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
