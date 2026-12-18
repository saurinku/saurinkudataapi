import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { SupportTicket } from './entities/support-ticket.entity';
import { SupportMessage } from './entities/support-message.entity';
import { User } from '../users/entities/user.entity';
import { NotificationsModule } from '../notifications/notifications.module';
import { SettingsModule } from '../settings/settings.module';
import { TransactionsModule } from '../transactions/transactions.module';
import { WalletsModule } from '../wallets/wallets.module';
import { SupportService } from './services/support.service';
import { WhatsAppSenderService } from './services/whatsapp-sender.service';
import { SupportController } from './controllers/support.controller';
import {
  AdminSupportSettingsController,
  SupportContactController,
} from './controllers/support-settings.controller';
import { AdminSupportController } from './controllers/admin-support.controller';
import { AdminSupportCustomersController } from './controllers/admin-support-customers.controller';
import { AdminSupportTransactionsController } from './controllers/admin-support-transactions.controller';
import { ReconciliationModule } from '../reconciliation/reconciliation.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([SupportTicket, SupportMessage, User]),
    NotificationsModule,
    SettingsModule,
    TransactionsModule,
    WalletsModule,
    ReconciliationModule,
  ],
  providers: [SupportService, WhatsAppSenderService],
  controllers: [
    SupportController,
    SupportContactController,
    AdminSupportController,
    AdminSupportCustomersController,
    AdminSupportTransactionsController,
    AdminSupportSettingsController,
  ],
  exports: [SupportService],
})
export class SupportModule {}
