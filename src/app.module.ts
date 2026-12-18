import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { RedisThrottlerStorage } from './common/storage/redis-throttler.storage';

import { appConfig, databaseConfig, redisConfig, jwtConfig, aggregatorsConfig, fundingConfig } from './config';

import { AuthModule } from './auth/auth.module';
import { UsersModule } from './users/users.module';
import { WalletsModule } from './wallets/wallets.module';
import { LedgerModule } from './ledger/ledger.module';
import { TransactionsModule } from './transactions/transactions.module';
import { IdempotencyModule } from './idempotency/idempotency.module';
import { ProvidersModule } from './providers/providers.module';
import { AirtimeModule } from './airtime/airtime.module';
import { DataModule } from './data/data.module';
import { CableModule } from './cable/cable.module';
import { ElectricityModule } from './electricity/electricity.module';
import { EducationModule } from './education/education.module';
import { InsuranceModule } from './insurance/insurance.module';
import { AdminModule } from './admin/admin.module';
import { BeneficiariesModule } from './beneficiaries/beneficiaries.module';
import { NotificationsModule } from './notifications/notifications.module';
import { ReconciliationModule } from './reconciliation/reconciliation.module';
import { JobsModule } from './jobs/jobs.module';
import { SettingsModule } from './settings/settings.module';
import { ReferralsModule } from './referrals/referrals.module';
import { PaymentsModule } from './payments/payments.module';
import { PricingModule } from './pricing/pricing.module';
import { AnnouncementsModule } from './announcements/announcements.module';
import { SupportModule } from './support/support.module';
import { HealthController } from './health.controller';

// Entities
import { User } from './users/entities/user.entity';
import { UserSession } from './users/entities/user-session.entity';
import { Wallet } from './wallets/entities/wallet.entity';
import { LedgerEntry } from './ledger/entities/ledger-entry.entity';
import { Transaction } from './transactions/entities/transaction.entity';
import { IdempotencyRecord } from './idempotency/entities/idempotency-record.entity';
import { Provider } from './providers/entities/provider.entity';
import { EducationProduct } from './education/entities/education-product.entity';
import { InsuranceOption } from './insurance/entities/insurance-option.entity';
import { Payment } from './payments/entities/payment.entity';
import { VirtualAccount } from './payments/entities/virtual-account.entity';
import { Coupon } from './payments/entities/coupon.entity';
import { WebhookEvent } from './webhooks/entities/webhook-event.entity';
import { PasswordResetToken } from './auth/entities/password-reset-token.entity';
import { VerificationToken } from './auth/entities/verification-token.entity';
import { Beneficiary } from './beneficiaries/entities/beneficiary.entity';
import { Notification } from './notifications/entities/notification.entity';
import { PushToken } from './notifications/entities/push-token.entity';
import { ReconciliationRecord } from './reconciliation/entities/reconciliation-record.entity';
import { PlatformSetting } from './settings/entities/platform-setting.entity';
import { ReferralAward } from './referrals/entities/referral-award.entity';
import { ReferralCommission } from './referrals/entities/referral-commission.entity';
import { Announcement } from './announcements/entities/announcement.entity';
import { AnnouncementView } from './announcements/entities/announcement-view.entity';
import { SupportTicket } from './support/entities/support-ticket.entity';
import { SupportMessage } from './support/entities/support-message.entity';
import { RoleChange } from './admin/entities/role-change.entity';

@Module({
  imports: [
    // Configuration
    ConfigModule.forRoot({
      isGlobal: true,
      load: [appConfig, databaseConfig, redisConfig, jwtConfig, aggregatorsConfig, fundingConfig],
      envFilePath: ['.env.local', '.env'],
    }),

    // Database
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      useFactory: (configService: ConfigService) => ({
        type: 'postgres' as const,
        url: configService.get<string>('DATABASE_URL', 'postgresql://vtu_user:vtu_password@localhost:5432/vtu_platform'),
        entities: [
          User,
          UserSession,
          Wallet,
          LedgerEntry,
          Transaction,
          IdempotencyRecord,
          Provider,
          EducationProduct,
          InsuranceOption,
          Payment,
          VirtualAccount,
          Coupon,
          WebhookEvent,
          PasswordResetToken,
          VerificationToken,
          Beneficiary,
          Notification,
          PushToken,
          ReconciliationRecord,
          PlatformSetting,
          ReferralAward,
          ReferralCommission,
          Announcement,
          AnnouncementView,
          SupportTicket,
          SupportMessage,
          RoleChange,
        ],
        synchronize: configService.get<string>('NODE_ENV') === 'development',
        logging: configService.get<string>('NODE_ENV') === 'development',
      }),
      inject: [ConfigService],
    }),

    // Rate limiting for every route. Auth and KYC endpoints override this
    // with stricter limits; payment webhooks skip it. Redis keeps the counts
    // shared when more than one API server runs.
    ThrottlerModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        throttlers: [{ name: 'default', ttl: 60_000, limit: 120 }],
        storage: new RedisThrottlerStorage(
          configService.get<string>('REDIS_URL', 'redis://localhost:6379'),
        ),
      }),
    }),

    // Events
    EventEmitterModule.forRoot(),

    // Feature modules
    AuthModule,
    UsersModule,
    WalletsModule,
    LedgerModule,
    TransactionsModule,
    IdempotencyModule,
    ProvidersModule,
    AirtimeModule,
    DataModule,
    CableModule,
    ElectricityModule,
    EducationModule,
    InsuranceModule,
    AdminModule,
    BeneficiariesModule,
    NotificationsModule,
    JobsModule,
    ReconciliationModule,
    SettingsModule,
    ReferralsModule,
    PaymentsModule,
    PricingModule,
    AnnouncementsModule,
    SupportModule,
  ],
  controllers: [HealthController],
  providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
})
export class AppModule {}
