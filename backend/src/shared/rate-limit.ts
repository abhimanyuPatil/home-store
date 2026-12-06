import type { Request, RequestHandler } from 'express';

import { database, type Database } from '../persistence/database.js';
import { rateLimited } from './errors.js';

export const DEFAULT_RATE_LIMIT_WINDOW_MS = 900_000;
export const DEFAULT_RATE_LIMIT_MAX_ATTEMPTS = 20;
const DEFAULT_BUCKET_PREFIX = 'ip';

export type RateLimitQueryExecutor = Pick<Database, 'query'>;

export type PostgresRateLimiterOptions = {
  windowMs?: number;
  maxAttempts?: number;
  bucketPrefix?: string;
  db?: RateLimitQueryExecutor;
  now?: () => number;
};

type RateLimitCounterRow = {
  count: number | string;
};

const parsePositiveIntegerEnv = (
  rawValue: string | undefined,
  fallback: number,
): number => {
  if (!rawValue) return fallback;
  const parsed = Number.parseInt(rawValue, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const resolvePositiveIntegerOption = (
  explicitValue: number | undefined,
  envValue: string | undefined,
  fallback: number,
  optionName: string,
): number => {
  if (explicitValue !== undefined) {
    if (!Number.isFinite(explicitValue) || explicitValue <= 0) {
      throw new Error(`${optionName} must be a positive number.`);
    }
    return Math.floor(explicitValue);
  }
  return parsePositiveIntegerEnv(envValue, fallback);
};

export const resolveClientIp = (request: Request): string => {
  const candidate = request.ip || request.socket?.remoteAddress || '';
  const trimmed = candidate.trim();
  return trimmed.length > 0 ? trimmed : 'unknown';
};

export const enforcePostgresRateLimit = async (
  clientKey: string,
  options: PostgresRateLimiterOptions = {},
): Promise<void> => {
  const windowMs = resolvePositiveIntegerOption(
    options.windowMs,
    process.env.RATE_LIMIT_WINDOW_MS,
    DEFAULT_RATE_LIMIT_WINDOW_MS,
    'windowMs',
  );
  const maxAttempts = resolvePositiveIntegerOption(
    options.maxAttempts,
    process.env.RATE_LIMIT_MAX_ATTEMPTS,
    DEFAULT_RATE_LIMIT_MAX_ATTEMPTS,
    'maxAttempts',
  );
  const bucketPrefix = options.bucketPrefix ?? DEFAULT_BUCKET_PREFIX;
  const db = options.db ?? database;
  const getNowMs = options.now ?? Date.now;

  const normalizedClientKey = clientKey.trim() || 'unknown';
  const bucketKey = `${bucketPrefix}:${normalizedClientKey}`;

  const nowMs = getNowMs();
  const windowStartMs = Math.floor(nowMs / windowMs) * windowMs;
  const expiresAtMs = windowStartMs + windowMs;

  const nowIso = new Date(nowMs).toISOString();
  const windowStartIso = new Date(windowStartMs).toISOString();
  const expiresAtIso = new Date(expiresAtMs).toISOString();

  await db.query('DELETE FROM auth_rate_limits WHERE expires_at <= $1', [
    nowIso,
  ]);

  const result = await db.query<RateLimitCounterRow>(
    `INSERT INTO auth_rate_limits (bucket_key, window_start, count, expires_at)
     VALUES ($1, $2, 1, $3)
     ON CONFLICT (bucket_key, window_start)
     DO UPDATE SET count = auth_rate_limits.count + 1
     RETURNING count`,
    [bucketKey, windowStartIso, expiresAtIso],
  );

  const currentCount = Number(result.rows[0]?.count ?? 0);
  if (currentCount > maxAttempts) {
    throw rateLimited();
  }
};

export const createPostgresRateLimiter = (
  options: PostgresRateLimiterOptions = {},
): RequestHandler => {
  return (request, _response, next) => {
    enforcePostgresRateLimit(resolveClientIp(request), options)
      .then(() => next())
      .catch(next);
  };
};
