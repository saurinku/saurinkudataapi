import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ProvidersModule } from '../providers/providers.module';
import { AdminService } from './services/admin.service';
import { AdminOpsService } from './services/admin-ops.service';
import { AdminReportsService } from './services/admin-reports.service';
import { AdminController } from './controllers/admin.controller';
import { AdminOpsController } from './controllers/admin-ops.controller';
import { UsersModule } from '../users/users.module';
import { TransactionsModule } from '../transactions/transactions.module';
import { Provider } from '../providers/entities/provider.entity';
import { Transaction } from '../transactions/entities/transaction.entity';
import { User } from '../users/entities/user.entity';
import { Wallet } from '../wallets/entities/wallet.entity';
import { LedgerEntry } from '../ledger/entities/ledger-entry.entity';
import { RoleChange } from './entities/role-change.entity';
import { Payment } from '../payments/entities/payment.entity';

@Module({
  imports: [
    UsersModule,
    TransactionsModule,
    ProvidersModule,
    TypeOrmModule.forFeature([
      Provider,
      Transaction,
      User,
      Wallet,
      LedgerEntry,
      RoleChange,
      Payment,
    ]),
  ],
  providers: [AdminService, AdminOpsService, AdminReportsService],
  controllers: [AdminController, AdminOpsController],
})
export class AdminModule {}
