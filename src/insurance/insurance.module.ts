import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InsuranceOption } from './entities/insurance-option.entity';
import { InsuranceService } from './services/insurance.service';
import { InsuranceController, } from './controllers/insurance.controller';
import { InsuranceOptionsController } from './controllers/insurance-options.controller';
import { WalletsModule } from '../wallets/wallets.module';
import { TransactionsModule } from '../transactions/transactions.module';
import { IdempotencyModule } from '../idempotency/idempotency.module';
import { ProvidersModule } from '../providers/providers.module';
import { UsersModule } from '../users/users.module';
import { ReconciliationModule } from '../reconciliation/reconciliation.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([InsuranceOption]),
    WalletsModule,
    TransactionsModule,
    IdempotencyModule,
    ProvidersModule,
    UsersModule,
    ReconciliationModule,
  ],
  providers: [InsuranceService],
  controllers: [InsuranceController, InsuranceOptionsController],
  exports: [InsuranceService],
})
export class InsuranceModule {}
