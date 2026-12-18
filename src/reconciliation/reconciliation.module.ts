import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ReconciliationRecord } from './entities/reconciliation-record.entity';
import { ReconciliationService } from './services/reconciliation.service';
import { SettlementWaiter } from './services/settlement-waiter.service';
import { ReconciliationWorker } from './reconciliation.worker';
import { ReconciliationController } from './controllers/reconciliation.controller';
import { RequeryController } from './controllers/requery.controller';
import { JobsModule } from '../jobs/jobs.module';
import { TransactionsModule } from '../transactions/transactions.module';
import { WalletsModule } from '../wallets/wallets.module';
import { ProvidersModule } from '../providers/providers.module';
import { PaymentsModule } from '../payments/payments.module';
import { NotificationsModule } from '../notifications/notifications.module';

@Module({
  imports: [
    JobsModule,
    TypeOrmModule.forFeature([ReconciliationRecord]),
    TransactionsModule,
    WalletsModule,
    ProvidersModule,
    PaymentsModule,
    NotificationsModule,
  ],
  providers: [ReconciliationService, SettlementWaiter, ReconciliationWorker],
  controllers: [ReconciliationController, RequeryController],
  exports: [ReconciliationService, SettlementWaiter],
})
export class ReconciliationModule {}
