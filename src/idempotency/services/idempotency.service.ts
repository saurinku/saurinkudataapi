import { ConflictException, Injectable } from '@nestjs/common';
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
    if (existing) {
      if (existing.endpoint !== endpoint || existing.requestHash !== requestHash) {
        throw new ConflictException(
          'This idempotency key was already used for a different request.',
        );
      }
      if (existing.status === 'PENDING') {
        throw new ConflictException('This request is already being processed. Please wait.');
      }
      return existing;
    }
    const record = this.idempotencyRepo.create({
      userId,
      idempotencyKey,
      endpoint,
      requestHash,
      status: 'PENDING',
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });
    try {
      await this.idempotencyRepo.save(record);
      // A newly created record means this is a fresh request: return null so
      // callers proceed with the purchase instead of treating it as a replay.
      return null;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException('This request is already being processed. Please wait.');
      }
      throw error;
    }
  }

  /**
   * Release a PENDING idempotency record created for a request that failed
   * before any transaction was created (e.g. wrong PIN, low balance, invalid
   * plan). Removing it lets the client retry with the same idempotency key.
   */
  async release(userId: string, idempotencyKey: string): Promise<void> {
    await this.idempotencyRepo.delete({ userId, idempotencyKey, status: 'PENDING' });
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

function isUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const asCode = error as { code?: string; driverError?: { code?: string } };
  return asCode.code === '23505' || asCode.driverError?.code === '23505';
}
