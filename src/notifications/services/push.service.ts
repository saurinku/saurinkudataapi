import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In } from 'typeorm';
import { Expo } from 'expo-server-sdk';

import { PushToken } from '../entities/push-token.entity';

@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);
  private expo: Expo;

  constructor(
    @InjectRepository(PushToken)
    private readonly pushTokenRepo: Repository<PushToken>,
  ) {
    // No accessToken → works against Expo's push API without an account key;
    // when EXPO_ACCESS_TOKEN is set, rate limits are per-account (much higher).
    this.expo = new Expo({ accessToken: process.env.EXPO_ACCESS_TOKEN });
  }

  /** Register (or re-enable) a device push token. Idempotent per token. */
  async registerToken(
    userId: string,
    dto: { token: string; deviceId?: string; platform?: 'android' | 'ios' },
  ): Promise<void> {
    const existing = await this.pushTokenRepo.findOne({ where: { token: dto.token } });
    if (existing) {
      await this.pushTokenRepo.update(existing.id, {
        userId,
        enabled: true,
        deviceId: dto.deviceId ?? existing.deviceId,
        platform: dto.platform ?? existing.platform,
      });
      return;
    }
    await this.pushTokenRepo.insert({
      userId,
      token: dto.token,
      deviceId: dto.deviceId ?? null,
      platform: dto.platform ?? null,
    });
  }

  /** Fan a notification out to all enabled devices of a user (best-effort). */
  async sendToUser(
    userId: string,
    payload: { title: string; body: string; data?: Record<string, unknown> },
  ): Promise<void> {
    try {
      const tokens = await this.pushTokenRepo.find({ where: { userId, enabled: true } });
      if (tokens.length === 0) return;

      const messages = tokens
        .map((t) => t.token)
        .filter((token) => Expo.isExpoPushToken(token))
        .map((token) => ({
          to: token,
          title: payload.title,
          body: payload.body,
          data: payload.data ?? {},
          sound: 'default' as const,
        }));

      if (messages.length === 0) return;

      // Chunked per Expo rate limits; receipts can be checked later if needed.
      const chunks = this.expo.chunkPushNotifications(messages);
      for (const chunk of chunks) {
        await this.expo.sendPushNotificationsAsync(chunk);
      }
    } catch (error) {
      // Push is best-effort: never break the flow that triggered the notification
      this.logger.error(`Push send failed for user ${userId}`, error as Error);
    }
  }

  /** Tokens that Expo reports as no longer valid get disabled automatically. */
  async disableTokens(tokens: string[]): Promise<void> {
    if (tokens.length === 0) return;
    await this.pushTokenRepo.update({ token: In(tokens) }, { enabled: false });
  }
}
