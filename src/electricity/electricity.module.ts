import { Module } from '@nestjs/common';
import { ElectricityService } from './services/electricity.service';
import { ElectricityController } from './controllers/electricity.controller';
import { WalletsModule } from '../wallets/wallets.module';
import { TransactionsModule } from '../transactions/transactions.module';
import { IdempotencyModule } from '../idempotency/idempotency.module';
import { ProvidersModule } from '../providers/providers.module';
import { UsersModule } from '../users/users.module';
import { ReconciliationModule } from '../reconciliation/reconciliation.module';

@Module({
  imports: [
    WalletsModule,
    TransactionsModule,
    IdempotencyModule,
    ProvidersModule,
    UsersModule,
    ReconciliationModule,
  ],
  providers: [ElectricityService],
  controllers: [ElectricityController],
  exports: [ElectricityService],
})
export class ElectricityModule {}
