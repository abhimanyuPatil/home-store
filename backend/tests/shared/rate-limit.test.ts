import express from 'express';
import type { QueryResult, QueryResultRow } from 'pg';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closePool, query } from '../../src/persistence/database.js';
import { migrate } from '../../src/persistence/migrations.js';
import { AppError, errorHandler } from '../../src/shared/errors.js';
import {
  DEFAULT_RATE_LIMIT_MAX_ATTEMPTS,
  DEFAULT_RATE_LIMIT_WINDOW_MS,
  createPostgresRateLimiter,
  enforcePostgresRateLimit,
  type RateLimitQueryExecutor,
} from '../../src/shared/rate-limit.js';

type StoredWindow = {
  bucketKey: string;
  windowStartMs: number;
  count: number;
  expiresAtMs: number;
};

const createFakeRateLimitDb = () => {
  const rows = new Map<string, StoredWindow>();
  const executedSql: Array<{ text: string; values: unknown[] | undefined }> =
    [];

  const db: RateLimitQueryExecutor = {
    query: async <T extends QueryResultRow>(
      text: string,
      values?: unknown[],
    ): Promise<QueryResult<T>> => {
      executedSql.push({ text: text.trim(), values });

      if (text.includes('DELETE FROM auth_rate_limits')) {
        const cutoffMs = Date.parse(String(values?.[0]));
        for (const [compositeKey, entry] of rows.entries()) {
          if (entry.expiresAtMs <= cutoffMs) {
            rows.delete(compositeKey);
          }
        }
        return { rows: [] } as unknown as QueryResult<T>;
      }

      if (text.includes('INSERT INTO auth_rate_limits')) {
        const bucketKey = String(values?.[0]);
        const windowStartMs = Date.parse(String(values?.[1]));
        const expiresAtMs = Date.parse(String(values?.[2]));
        const compositeKey = `${bucketKey}|${windowStartMs}`;

        const existing = rows.get(compositeKey);
        const nextCount = existing ? existing.count + 1 : 1;
        rows.set(compositeKey, {
          bucketKey,
          windowStartMs,
          count: nextCount,
          expiresAtMs,
        });

        return {
          rows: [{ count: nextCount } as unknown as T],
        } as unknown as QueryResult<T>;
      }

      throw new Error(`Unexpected SQL in fake rate-limit DB: ${text}`);
    },
  };

  return { db, rows, executedSql };
};

const originalRateLimitEnv = {
  windowMs: process.env.RATE_LIMIT_WINDOW_MS,
  maxAttempts: process.env.RATE_LIMIT_MAX_ATTEMPTS,
};

const restoreRateLimitEnv = () => {
  if (originalRateLimitEnv.windowMs === undefined) {
    delete process.env.RATE_LIMIT_WINDOW_MS;
  } else {
    process.env.RATE_LIMIT_WINDOW_MS = originalRateLimitEnv.windowMs;
  }

  if (originalRateLimitEnv.maxAttempts === undefined) {
    delete process.env.RATE_LIMIT_MAX_ATTEMPTS;
  } else {
    process.env.RATE_LIMIT_MAX_ATTEMPTS = originalRateLimitEnv.maxAttempts;
  }
};

describe('PostgreSQL fixed-window IP rate limiter (unit & HTTP)', () => {
  afterEach(() => {
    restoreRateLimitEnv();
  });

  it('defaults to 20 attempts per 15-minute (900,000 ms) window per client IP and throws 429 on the 21st attempt', async () => {
    delete process.env.RATE_LIMIT_WINDOW_MS;
    delete process.env.RATE_LIMIT_MAX_ATTEMPTS;

    expect(DEFAULT_RATE_LIMIT_WINDOW_MS).toBe(900_000);
    expect(DEFAULT_RATE_LIMIT_MAX_ATTEMPTS).toBe(20);

    const fakeStore = createFakeRateLimitDb();
    let currentTimeMs = Date.UTC(2026, 11, 1, 12, 5, 0);

    for (let attempt = 1; attempt <= 20; attempt += 1) {
      await expect(
        enforcePostgresRateLimit('203.0.113.42', {
          db: fakeStore.db,
          now: () => currentTimeMs,
        }),
      ).resolves.toBeUndefined();
      currentTimeMs += 1_000;
    }

    await expect(
      enforcePostgresRateLimit('203.0.113.42', {
        db: fakeStore.db,
        now: () => currentTimeMs,
      }),
    ).rejects.toEqual(
      expect.objectContaining({
        statusCode: 429,
        code: 'RATE_LIMITED',
        message: 'Too many attempts. Try again later.',
      }),
    );

    // Independent IP in the same window is unaffected
    await expect(
      enforcePostgresRateLimit('203.0.113.99', {
        db: fakeStore.db,
        now: () => currentTimeMs,
      }),
    ).resolves.toBeUndefined();

    // Verify parameterized SQL contract
    expect(fakeStore.executedSql[0]?.text).toBe(
      'DELETE FROM auth_rate_limits WHERE expires_at <= $1',
    );
    expect(fakeStore.executedSql[1]?.text).toContain(
      'ON CONFLICT (bucket_key, window_start)',
    );
    expect(fakeStore.executedSql[1]?.text).toContain(
      'DO UPDATE SET count = auth_rate_limits.count + 1',
    );
    expect(fakeStore.executedSql[1]?.text).toContain('RETURNING count');
  });

  it('rolls over to a fresh counter in the next fixed window and opportunistically prunes expired rows', async () => {
    const fakeStore = createFakeRateLimitDb();
    const windowMs = 60_000;
    let currentTimeMs = Date.UTC(2026, 11, 1, 12, 0, 10);

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await enforcePostgresRateLimit('198.51.100.7', {
        db: fakeStore.db,
        windowMs,
        maxAttempts: 3,
        now: () => currentTimeMs,
      });
    }

    await expect(
      enforcePostgresRateLimit('198.51.100.7', {
        db: fakeStore.db,
        windowMs,
        maxAttempts: 3,
        now: () => currentTimeMs,
      }),
    ).rejects.toBeInstanceOf(AppError);

    expect(fakeStore.rows.size).toBe(1);

    // Advance into the next 60s fixed window -> expired row is pruned and request succeeds
    currentTimeMs = Date.UTC(2026, 11, 1, 12, 1, 0);
    await expect(
      enforcePostgresRateLimit('198.51.100.7', {
        db: fakeStore.db,
        windowMs,
        maxAttempts: 3,
        now: () => currentTimeMs,
      }),
    ).resolves.toBeUndefined();

    expect(fakeStore.rows.size).toBe(1);
    const activeEntry = [...fakeStore.rows.values()][0]!;
    expect(activeEntry.windowStartMs).toBe(Date.UTC(2026, 11, 1, 12, 1, 0));
    expect(activeEntry.count).toBe(1);
  });

  it('respects RATE_LIMIT_WINDOW_MS and RATE_LIMIT_MAX_ATTEMPTS environment overrides in Express middleware', async () => {
    process.env.RATE_LIMIT_WINDOW_MS = '300000';
    process.env.RATE_LIMIT_MAX_ATTEMPTS = '2';

    const fakeStore = createFakeRateLimitDb();
    const fixedNowMs = Date.UTC(2026, 11, 1, 14, 0, 0);

    // Simulate two separate stateless Lambda handler instances sharing only the DB store
    const buildApp = () => {
      const app = express();
      app.post(
        '/api/v1/auth/session',
        createPostgresRateLimiter({
          db: fakeStore.db,
          now: () => fixedNowMs,
        }),
        (_req, res) => {
          res.status(200).json({ ok: true });
        },
      );
      app.use(errorHandler);
      return app;
    };

    const res1 = await request(buildApp()).post('/api/v1/auth/session');
    const res2 = await request(buildApp()).post('/api/v1/auth/session');
    const res3 = await request(buildApp()).post('/api/v1/auth/session');

    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(res3.status).toBe(429);
    expect(res3.body).toEqual({
      error: {
        code: 'RATE_LIMITED',
        message: 'Too many attempts. Try again later.',
        details: {},
      },
    });
  });
});

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const originalDatabaseUrl = process.env.DATABASE_URL;
const INTEGRATION_SCHEMA = 'rate_limit_it_test';

const withSearchPath = (connectionString: string, schema: string): string => {
  const url = new URL(connectionString);
  url.searchParams.set('options', `-c search_path=${schema},public`);
  return url.toString();
};

describe.skipIf(!testDatabaseUrl)(
  'PostgreSQL auth_rate_limits integration',
  () => {
    beforeEach(async () => {
      await closePool();
      process.env.DATABASE_URL = withSearchPath(
        testDatabaseUrl!,
        INTEGRATION_SCHEMA,
      );
      restoreRateLimitEnv();
      await query(`DROP SCHEMA IF EXISTS ${INTEGRATION_SCHEMA} CASCADE`);
      await query(`CREATE SCHEMA ${INTEGRATION_SCHEMA}`);
      await migrate();
    });

    afterAll(async () => {
      if (testDatabaseUrl) {
        await closePool();
        process.env.DATABASE_URL = withSearchPath(
          testDatabaseUrl,
          INTEGRATION_SCHEMA,
        );
        await query(`DROP SCHEMA IF EXISTS ${INTEGRATION_SCHEMA} CASCADE`);
      }
      await closePool();

      if (originalDatabaseUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = originalDatabaseUrl;
      }
      restoreRateLimitEnv();
    });

    it('atomically increments counters across concurrent invocations, blocks with 429 when exceeded, rolls over windows, and prunes expired rows in PostgreSQL', async () => {
      const windowMs = 900_000;
      const maxAttempts = 4;
      let currentTimeMs = Date.UTC(2026, 11, 1, 15, 2, 30);

      // Seed a stale expired row from an earlier IP to verify opportunistic pruning
      await query(
        `INSERT INTO auth_rate_limits (bucket_key, window_start, count, expires_at)
         VALUES ('ip:192.0.2.1', $1, 9, $2)`,
        [
          new Date(Date.UTC(2026, 11, 1, 14, 30, 0)).toISOString(),
          new Date(Date.UTC(2026, 11, 1, 14, 45, 0)).toISOString(),
        ],
      );

      // Fire 5 concurrent requests for the same IP against real PostgreSQL (maxAttempts = 4)
      const outcomes = await Promise.allSettled(
        Array.from({ length: 5 }, () =>
          enforcePostgresRateLimit('203.0.113.55', {
            windowMs,
            maxAttempts,
            now: () => currentTimeMs,
          }),
        ),
      );

      const fulfilledCount = outcomes.filter(
        (outcome) => outcome.status === 'fulfilled',
      ).length;
      const rejectedReasons = outcomes
        .filter(
          (outcome): outcome is PromiseRejectedResult =>
            outcome.status === 'rejected',
        )
        .map((outcome) => outcome.reason as AppError);

      expect(fulfilledCount).toBe(4);
      expect(rejectedReasons).toHaveLength(1);
      expect(rejectedReasons[0]?.statusCode).toBe(429);
      expect(rejectedReasons[0]?.code).toBe('RATE_LIMITED');

      // Verify stale row was pruned and active window count is 5
      const activeRows = await query<{
        bucket_key: string;
        count: number;
      }>('SELECT bucket_key, count FROM auth_rate_limits ORDER BY bucket_key');
      expect(activeRows.rows).toEqual([
        { bucket_key: 'ip:203.0.113.55', count: 5 },
      ]);

      // Advance clock to next 15-minute window (15:15:00Z) -> prior window expires & gets pruned, new request succeeds
      currentTimeMs = Date.UTC(2026, 11, 1, 15, 15, 0);
      await expect(
        enforcePostgresRateLimit('203.0.113.55', {
          windowMs,
          maxAttempts,
          now: () => currentTimeMs,
        }),
      ).resolves.toBeUndefined();

      const rolledOverRows = await query<{
        bucket_key: string;
        window_start: Date;
        count: number;
      }>(
        'SELECT bucket_key, window_start, count FROM auth_rate_limits ORDER BY bucket_key',
      );
      expect(rolledOverRows.rows).toHaveLength(1);
      expect(rolledOverRows.rows[0]?.bucket_key).toBe('ip:203.0.113.55');
      expect(rolledOverRows.rows[0]?.window_start.toISOString()).toBe(
        '2026-12-01T15:15:00.000Z',
      );
      expect(rolledOverRows.rows[0]?.count).toBe(1);
    });
  },
);
