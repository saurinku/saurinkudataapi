import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Payment } from './entities/payment.entity';
import { VirtualAccount } from './entities/virtual-account.entity';
import { Coupon } from './entities/coupon.entity';
import { WebhookEvent } from '../webhooks/entities/webhook-event.entity';
import { User } from '../users/entities/user.entity';
import { FundingService } from './services/funding.service';
import { CouponsService } from './services/coupons.service';
import { IdentityVerificationService } from './services/identity-verification.service';
import { FundingController } from './controllers/funding.controller';
import { CouponsController } from './controllers/coupons.controller';
import { AdminFundingFeeController } from './controllers/admin-funding-fee.controller';
import { AdminFundingMethodsController } from './controllers/admin-funding-methods.controller';
import { AdminCouponsController } from './controllers/admin-coupons.controller';
import { AdminFundingRequeryController } from './controllers/admin-funding-requery.controller';
import { MonnifyClient } from './providers/monnify.client';
import { WalletsModule } from '../wallets/wallets.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { UsersModule } from '../users/users.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([Payment, VirtualAccount, WebhookEvent, Coupon, User]),
    WalletsModule,
    NotificationsModule,
    UsersModule,
  ],
  providers: [
    FundingService,
    CouponsService,
    IdentityVerificationService,
    MonnifyClient,
  ],
  controllers: [
    FundingController,
    CouponsController,
    AdminFundingFeeController,
    AdminFundingMethodsController,
    AdminCouponsController,
    AdminFundingRequeryController,
  ],
  exports: [FundingService, IdentityVerificationService],
})
export class PaymentsModule {}
