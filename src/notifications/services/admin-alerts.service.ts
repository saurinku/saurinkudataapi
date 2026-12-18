import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { UserRole } from '@vtu/types';
import { User } from '../../users/entities/user.entity';
import { EmailerService } from '../../common/services/emailer.service';
import { NotificationsService } from './notifications.service';

/**
 * Sends an operational alert to every ADMIN and SUPER_ADMIN: an in-app
 * notification plus an email. Alerting must never break the payment flow, so
 * every error is logged and swallowed.
 */
@Injectable()
export class AdminAlertsService {
  private readonly logger = new Logger(AdminAlertsService.name);

  constructor(
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly notificationsService: NotificationsService,
    private readonly emailer: EmailerService,
  ) {}

  async alert(params: {
    title: string;
    message: string;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    try {
      const admins = await this.userRepo.find({
        where: { role: In([UserRole.ADMIN, UserRole.SUPER_ADMIN]) },
        select: ['id', 'email'],
      });
      if (admins.length === 0) {
        this.logger.warn(`Admin alert with no admin recipients: ${params.title}`);
        return;
      }
      for (const admin of admins) {
        try {
          await this.notificationsService.create({
            userId: admin.id,
            event: 'ADMIN_ALERT',
            title: params.title.slice(0, 255),
            body: params.message,
            metadata: params.metadata,
          });
        } catch (error) {
          this.logger.warn(`Could not create admin notification: ${(error as Error).message}`);
        }
        if (admin.email) {
          await this.emailer.send({
            to: admin.email,
            subject: `[Saurinku Admin] ${params.title}`,
            body: `${params.message}\n\nThis is an automated operations alert.`,
          });
        }
      }
    } catch (error) {
      this.logger.error(`Failed to send admin alert "${params.title}"`, error as Error);
    }
  }
}
