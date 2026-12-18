/**
 * Safe pagination parsing for query-string values.
 *
 * Query params arrive as strings (or undefined). A bare `Number(...)` turns
 * missing/blank/non-numeric input into NaN, which TypeORM rejects at
 * `.skip()`/`.take()` with 'Provided "skip" value is not a number'.
 */
export interface PaginationParams {
  page: number;
  limit: number;
}

export function parsePagination(
  page: unknown,
  limit: unknown,
  defaults: { page: number; limit: number; maxLimit?: number } = { page: 1, limit: 20 },
): PaginationParams {
  const { page: defaultPage = 1, limit: defaultLimit = 20, maxLimit = 100 } = defaults;

  const parsedPage = Number.parseInt(String(page ?? ''), 10);
  const parsedLimit = Number.parseInt(String(limit ?? ''), 10);

  const safePage = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : defaultPage;
  const safeLimit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : defaultLimit;

  return {
    page: safePage,
    limit: Math.min(safeLimit, maxLimit),
  };
}
