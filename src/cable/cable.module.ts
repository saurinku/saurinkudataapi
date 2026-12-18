import { Module } from '@nestjs/common';
import { CableService } from './services/cable.service';
import { CableController } from './controllers/cable.controller';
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
  providers: [CableService],
  controllers: [CableController],
  exports: [CableService],
})
export class CableModule {}
