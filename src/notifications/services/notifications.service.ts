import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Notification } from '../entities/notification.entity';
import { PushService } from './push.service';
import { NotificationChannel, ServiceType, TransactionStatus } from '@vtu/types';

interface TransactionUpdatedEvent {
  transactionId: string;
  userId: string;
  internalReference: string;
  serviceType: ServiceType;
  previousStatus: TransactionStatus;
  status: TransactionStatus;
  amount: number;
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    @InjectRepository(Notification)
    private readonly notificationRepo: Repository<Notification>,
    private readonly pushService: PushService,
  ) {}

  async create(params: {
    userId: string;
    event: string;
    title: string;
    body: string;
    channel?: NotificationChannel;
    metadata?: Record<string, unknown>;
  }): Promise<Notification> {
    const notification = this.notificationRepo.create({
      userId: params.userId,
      event: params.event,
      channel: params.channel ?? NotificationChannel.IN_APP,
      title: params.title,
      body: params.body,
      metadata: params.metadata ?? null,
    });
    const saved = await this.notificationRepo.save(notification);

    // Fan out a push alongside the in-app copy (best-effort, fire-and-forget)
    void this.pushService.sendToUser(params.userId, {
      title: params.title,
      body: params.body,
      data: { event: params.event, transactionId: params.metadata?.transactionId ?? null },
    });

    return saved;
  }

  async list(userId: string, options: { page: number; limit: number }) {
    const [notifications, total] = await this.notificationRepo.findAndCount({
      where: { userId },
      order: { createdAt: 'DESC' },
      skip: (options.page - 1) * options.limit,
      take: options.limit,
    });
    return { notifications, total };
  }

  async markRead(userId: string, id: string): Promise<void> {
    await this.notificationRepo.update({ id, userId }, { readAt: true });
  }

  async markAllRead(userId: string): Promise<void> {
    await this.notificationRepo.update({ userId, readAt: false }, { readAt: true });
  }

  async unreadCount(userId: string): Promise<number> {
    return this.notificationRepo.count({ where: { userId, readAt: false } });
  }

  /**
   * Derives in-app notifications from transaction lifecycle events.
   * Email/SMS channels plug in here later without touching purchase flows.
   */
  @OnEvent('transaction.updated')
  async handleTransactionUpdated(payload: TransactionUpdatedEvent) {
    const { internalReference, serviceType, status, amount } = payload;
    const serviceLabel = serviceType.charAt(0) + serviceType.slice(1).toLowerCase();

    try {
      if (status === TransactionStatus.SUCCESS) {
        await this.create({
          userId: payload.userId,
          event: 'PURCHASE_SUCCESSFUL',
          title: `${serviceLabel} purchase successful`,
          body: `Your ${serviceLabel.toLowerCase()} purchase of ₦${(amount / 100).toFixed(2)} was successful. Reference: ${internalReference}`,
          metadata: { transactionId: payload.transactionId, reference: internalReference },
        });
      } else if (status === TransactionStatus.FAILED) {
        // A refund only ever follows a debit, and debits happen before the tx
        // leaves PENDING — so PENDING → FAILED means no money was ever taken.
        const wasRefunded = payload.previousStatus !== TransactionStatus.PENDING;
        const body = wasRefunded
          ? `Your ${serviceLabel.toLowerCase()} purchase of ₦${(amount / 100).toFixed(2)} failed and your wallet has been refunded. Reference: ${internalReference}`
          : `Your ${serviceLabel.toLowerCase()} purchase of ₦${(amount / 100).toFixed(2)} could not be completed. No money was deducted from your wallet. Reference: ${internalReference}`;
        await this.create({
          userId: payload.userId,
          event: 'PURCHASE_FAILED',
          title: `${serviceLabel} purchase failed`,
          body,
          metadata: { transactionId: payload.transactionId, reference: internalReference },
        });
      } else if (status === TransactionStatus.REFUNDED) {
        await this.create({
          userId: payload.userId,
          event: 'PURCHASE_REFUNDED',
          title: 'Wallet refunded',
          body: `A refund of ₦${(amount / 100).toFixed(2)} was credited to your wallet. Reference: ${internalReference}`,
          metadata: { transactionId: payload.transactionId, reference: internalReference },
        });
      }
      // UNKNOWN/PENDING intentionally produce no user notification yet
    } catch (error) {
      // Never let notification failures break the transaction flow
      this.logger.error(`Failed to create notification for ${internalReference}`, error);
    }
  }
}
