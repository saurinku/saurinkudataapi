import { Module } from '@nestjs/common';
import { AirtimeService } from './services/airtime.service';
import { AirtimeController } from './controllers/airtime.controller';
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
  providers: [AirtimeService],
  controllers: [AirtimeController],
  exports: [AirtimeService],
})
export class AirtimeModule {}
