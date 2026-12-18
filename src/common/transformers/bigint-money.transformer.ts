import { ValueTransformer } from 'typeorm';

/**
 * Postgres returns bigint columns as strings; financial logic must operate on
 * JS numbers (all kobo amounts fit safely in Number.MAX_SAFE_INTEGER at our
 * scale). This transformer normalizes every money column to a number.
 *
 * Also fixes comparisons/arithmetics that would otherwise be string ops
 * (e.g. "500000" < "1000000" is false, which let negative balances through).
 */
export class BigIntMoneyTransformer implements ValueTransformer {
  to(value: number | null | undefined): number | null | undefined {
    return value;
  }

  from(value: unknown): number {
    if (value === null || value === undefined) return 0;
    const n = typeof value === 'bigint' ? Number(value) : parseInt(String(value), 10);
    return Number.isFinite(n) ? n : 0;
  }
}

/** Shared instance for reuse across entities. */
export const bigintMoney = new BigIntMoneyTransformer();
