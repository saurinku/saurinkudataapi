import 'reflect-metadata';
import { DataSource } from 'typeorm';

/**
 * TypeORM data source used by the schema and migration scripts.
 * The API itself connects through AppModule; this file is for CLI tools.
 */
export default new DataSource({
  type: 'postgres',
  url:
    process.env['DATABASE_URL'] ||
    'postgresql://vtu_user:vtu_password@localhost:5432/vtu_platform',
  entities: ['src/**/*.entity.ts'],
  migrations: ['src/database/migrations/*.ts'],
  synchronize: false,
});
