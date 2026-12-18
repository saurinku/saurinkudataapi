import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ReferralAward } from './entities/referral-award.entity';
import { ReferralCommission } from './entities/referral-commission.entity';
import { Transaction } from '../transactions/entities/transaction.entity';
import { ReferralsService } from './services/referrals.service';
import {
  ReferralsController,
  ReferralSettingsController,
  ReferralPublicController,
  ReferralCommissionAdminController,
} from './controllers/referrals.controller';
import { WalletsModule } from '../wallets/wallets.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { UsersModule } from '../users/users.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([ReferralAward, ReferralCommission, Transaction]),
    WalletsModule,
    NotificationsModule,
    UsersModule,
  ],
  providers: [ReferralsService],
  controllers: [
    ReferralsController,
    ReferralSettingsController,
    ReferralPublicController,
    ReferralCommissionAdminController,
  ],
  exports: [ReferralsService],
})
export class ReferralsModule {}
