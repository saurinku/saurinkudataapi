import { Module } from '@nestjs/common';
import { DataService } from './services/data.service';
import { DataController } from './controllers/data.controller';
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
  providers: [DataService],
  controllers: [DataController],
  exports: [DataService],
})
export class DataModule {}
