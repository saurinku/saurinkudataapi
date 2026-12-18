import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import Redis from 'ioredis';

interface ThrottlerStorageRecordLike {
  totalHits: number;
  timeToExpire: number;
  isBlocked: boolean;
  timeToBlockExpire: number;
}

const INCREMENT_SCRIPT = `
local hitsKey = KEYS[1]
local blockKey = KEYS[2]
local ttl = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local blockDuration = tonumber(ARGV[3])

local blockTtl = redis.call('PTTL', blockKey)
if blockTtl and blockTtl > 0 then
  local hits = tonumber(redis.call('GET', hitsKey) or limit)
  local waitSeconds = math.max(1, math.ceil(blockTtl / 1000))
  return { hits, waitSeconds, 1, waitSeconds }
end

if redis.call('EXISTS', blockKey) == 1 then
  redis.call('DEL', hitsKey, blockKey)
end

local total = redis.call('INCR', hitsKey)
local currentTtl = redis.call('PTTL', hitsKey)
if currentTtl < 0 then
  redis.call('PEXPIRE', hitsKey, ttl)
  currentTtl = ttl
end

local waitSeconds = math.max(1, math.ceil(currentTtl / 1000))
if total > limit and blockDuration > 0 then
  redis.call('SET', blockKey, '1', 'PX', blockDuration)
  return { total, waitSeconds, 1, math.max(1, math.ceil(blockDuration / 1000)) }
end

return { total, waitSeconds, 0, 0 }
`;

/**
 * Shared rate-limit counters in Redis, so every API server enforces the same
 * limits. If Redis is unreachable for a request, the guard falls back to the
 * in-memory store instead of failing the request.
 */
@Injectable()
export class RedisThrottlerStorage implements ThrottlerStorage, OnApplicationShutdown {
  private readonly memory = new ThrottlerStorageService();
  private readonly redis: Redis;
  private redisFailedAt = 0;

  constructor(url: string) {
    this.redis = new Redis(url, {
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      connectTimeout: 2_000,
      commandTimeout: 1_000,
      retryStrategy: (times) => Math.min(times * 500, 5_000),
    });
    this.redis.on('error', () => {
      // Connection errors are handled by falling back to memory.
    });
  }

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecordLike> {
    if (Date.now() - this.redisFailedAt < 30_000) {
      return this.memory.increment(key, ttl, limit, blockDuration, throttlerName);
    }

    const hitsKey = `throttle:${throttlerName}:${key}`;
    const blockKey = `throttle:block:${throttlerName}:${key}`;
    try {
      const raw = (await this.redis.eval(
        INCREMENT_SCRIPT,
        2,
        hitsKey,
        blockKey,
        String(ttl),
        String(limit),
        String(blockDuration),
      )) as Array<number | string>;
      const [totalHits = 0, timeToExpire = 0, isBlocked = 0, timeToBlockExpire = 0] =
        raw.map(Number);
      return {
        totalHits,
        timeToExpire,
        isBlocked: isBlocked === 1,
        timeToBlockExpire,
      };
    } catch {
      this.redisFailedAt = Date.now();
      return this.memory.increment(key, ttl, limit, blockDuration, throttlerName);
    }
  }

  onApplicationShutdown(): void {
    this.memory.onApplicationShutdown();
    this.redis.disconnect();
  }
}
