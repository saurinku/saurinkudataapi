import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Notification } from './entities/notification.entity';
import { PushToken } from './entities/push-token.entity';
import { NotificationsService } from './services/notifications.service';
import { PushService } from './services/push.service';
import { AdminAlertsService } from './services/admin-alerts.service';
import { EmailerService } from '../common/services/emailer.service';
import { User } from '../users/entities/user.entity';
import { NotificationsController } from './controllers/notifications.controller';

@Module({
  imports: [TypeOrmModule.forFeature([Notification, PushToken, User])],
  providers: [NotificationsService, PushService, AdminAlertsService, EmailerService],
  controllers: [NotificationsController],
  exports: [NotificationsService, PushService, AdminAlertsService, EmailerService],
})
export class NotificationsModule {}
