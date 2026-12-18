import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, LessThan } from 'typeorm';
import { IdempotencyRecord } from '../entities/idempotency-record.entity';
import * as crypto from 'crypto';

@Injectable()
export class IdempotencyService {
  constructor(
    @InjectRepository(IdempotencyRecord)
    private readonly idempotencyRepo: Repository<IdempotencyRecord>,
  ) {}

  async check(
    userId: string,
    idempotencyKey: string,
    endpoint: string,
    requestPayload: unknown,
  ): Promise<IdempotencyRecord | null> {
    const requestHash = this.hashPayload(requestPayload);
    await this.cleanupExpired();
    const existing = await this.idempotencyRepo.findOne({ where: { userId, idempotencyKey } });
    if (existing) return existing;
    const record = this.idempotencyRepo.create({
      userId,
      idempotencyKey,
      endpoint,
      requestHash,
      status: 'PENDING',
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });
    return this.idempotencyRepo.save(record);
  }

  async complete(
    userId: string,
    idempotencyKey: string,
    transactionId: string,
    response: Record<string, unknown>,
  ): Promise<void> {
    const record = await this.idempotencyRepo.findOne({ where: { userId, idempotencyKey } });
    if (record) {
      record.status = 'COMPLETED';
      record.transactionId = transactionId;
      record.response = response;
      await this.idempotencyRepo.save(record);
    }
  }

  async cleanupExpired(): Promise<void> {
    await this.idempotencyRepo.delete({ expiresAt: LessThan(new Date()) });
  }

  private hashPayload(payload: unknown): string {
    return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  }
}
