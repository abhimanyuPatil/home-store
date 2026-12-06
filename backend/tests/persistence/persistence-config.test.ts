import { afterEach, describe, expect, it, vi } from 'vitest';

import * as databaseModule from '../../src/persistence/database.js';
import { migrate } from '../../src/persistence/migrations.js';

const originalEnvironment = {
  databaseUrl: process.env.DATABASE_URL,
  dbPoolMax: process.env.DB_POOL_MAX,
  legacyOwnerMobile: process.env.LEGACY_OWNER_MOBILE,
};

afterEach(async () => {
  vi.restoreAllMocks();
  await databaseModule.closePool();

  if (originalEnvironment.databaseUrl === undefined) {
    delete process.env.DATABASE_URL;
  } else {
    process.env.DATABASE_URL = originalEnvironment.databaseUrl;
  }

  if (originalEnvironment.dbPoolMax === undefined) {
    delete process.env.DB_POOL_MAX;
  } else {
    process.env.DB_POOL_MAX = originalEnvironment.dbPoolMax;
  }

  if (originalEnvironment.legacyOwnerMobile === undefined) {
    delete process.env.LEGACY_OWNER_MOBILE;
  } else {
    process.env.LEGACY_OWNER_MOBILE = originalEnvironment.legacyOwnerMobile;
  }
});

describe('database pool configuration', () => {
  it('defaults DB_POOL_MAX to 3 for Neon PgBouncer pooling', () => {
    process.env.DATABASE_URL = 'postgresql://localhost:5432/home_store_unit';
    delete process.env.DB_POOL_MAX;

    const pool = databaseModule.getPool();

    expect(pool.options.max).toBe(3);
  });

  it('allows overriding DB_POOL_MAX via environment variable', () => {
    process.env.DATABASE_URL = 'postgresql://localhost:5432/home_store_unit';
    process.env.DB_POOL_MAX = '7';

    const pool = databaseModule.getPool();

    expect(pool.options.max).toBe(7);
  });

  it('throws when DATABASE_URL is missing', () => {
    delete process.env.DATABASE_URL;

    expect(() => databaseModule.getPool()).toThrow(
      'DATABASE_URL is not configured.',
    );
  });
});

describe('migrate session configuration plumbing', () => {
  it('sets transaction-local app.legacy_owner_mobile for pending migrations without logging the mobile number', async () => {
    const secretMobile = '+919876543210';
    process.env.LEGACY_OWNER_MOBILE = secretMobile;

    const executedQueries: Array<{ sql: string; values?: unknown[] }> = [];
    const release = vi.fn();

    const fakeClient = {
      query: vi.fn(async (sql: string, values?: unknown[]) => {
        executedQueries.push({ sql: sql.trim(), values });
        if (sql.includes('SELECT version FROM schema_migrations')) {
          return { rows: [{ version: '001_initial' }] };
        }
        return { rows: [] };
      }),
      release,
    };

    vi.spyOn(databaseModule, 'getPool').mockReturnValue({
      connect: vi.fn(async () => fakeClient),
    } as unknown as ReturnType<typeof databaseModule.getPool>);

    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await migrate();

    const setConfigCall = executedQueries.find((entry) =>
      entry.sql.includes("set_config('app.legacy_owner_mobile', $1, true)"),
    );
    expect(setConfigCall).toEqual({
      sql: "SELECT set_config('app.legacy_owner_mobile', $1, true)",
      values: [secretMobile],
    });

    const recordedVersionCall = executedQueries.find((entry) =>
      entry.sql.startsWith('INSERT INTO schema_migrations'),
    );
    expect(recordedVersionCall?.values).toEqual(['002_phase1_multi_user']);
    expect(release).toHaveBeenCalledTimes(1);

    const loggedOutput = [
      ...infoSpy.mock.calls.flat(),
      ...errorSpy.mock.calls.flat(),
    ]
      .map(String)
      .join(' ');
    expect(loggedOutput).not.toContain(secretMobile);
  });

  it('defaults app.legacy_owner_mobile to empty string when LEGACY_OWNER_MOBILE is unset and rolls back on failure', async () => {
    delete process.env.LEGACY_OWNER_MOBILE;

    const executedQueries: Array<{ sql: string; values?: unknown[] }> = [];
    const release = vi.fn();

    const fakeClient = {
      query: vi.fn(async (sql: string, values?: unknown[]) => {
        executedQueries.push({ sql: sql.trim(), values });
        if (sql.includes('SELECT version FROM schema_migrations')) {
          return { rows: [{ version: '001_initial' }] };
        }
        if (sql.includes('CREATE TABLE IF NOT EXISTS users')) {
          throw new Error('LEGACY_OWNER_MOBILE validation failed');
        }
        return { rows: [] };
      }),
      release,
    };

    vi.spyOn(databaseModule, 'getPool').mockReturnValue({
      connect: vi.fn(async () => fakeClient),
    } as unknown as ReturnType<typeof databaseModule.getPool>);

    await expect(migrate()).rejects.toThrow(
      'LEGACY_OWNER_MOBILE validation failed',
    );

    expect(executedQueries).toContainEqual({
      sql: "SELECT set_config('app.legacy_owner_mobile', $1, true)",
      values: [''],
    });
    expect(executedQueries.map((entry) => entry.sql)).toContain('ROLLBACK');
    expect(
      executedQueries.some((entry) => entry.sql.includes('pg_advisory_unlock')),
    ).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
  });
});
