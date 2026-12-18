import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { EducationProduct } from './entities/education-product.entity';
import { EducationService } from './services/education.service';
import { EducationController } from './controllers/education.controller';
import { WalletsModule } from '../wallets/wallets.module';
import { TransactionsModule } from '../transactions/transactions.module';
import { IdempotencyModule } from '../idempotency/idempotency.module';
import { ProvidersModule } from '../providers/providers.module';
import { UsersModule } from '../users/users.module';
import { ReconciliationModule } from '../reconciliation/reconciliation.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([EducationProduct]),
    WalletsModule,
    TransactionsModule,
    IdempotencyModule,
    ProvidersModule,
    UsersModule,
    ReconciliationModule,
  ],
  providers: [EducationService],
  controllers: [EducationController],
  exports: [EducationService],
})
export class EducationModule {}
