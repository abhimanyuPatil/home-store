import { randomUUID } from 'node:crypto';

import express from 'express';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import request from 'supertest';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { createApp } from '../../src/app.js';
import { createToken } from '../../src/auth/index.js';
import {
  listBackupInventory,
  listSupplies,
} from '../../src/inventory/index.js';
import { createInventoryRouter } from '../../src/inventory/routes.js';
import * as databaseModule from '../../src/persistence/database.js';
import type { Database } from '../../src/persistence/database.js';
import { migrate } from '../../src/persistence/migrations.js';
import { errorHandler } from '../../src/shared/errors.js';
import type { SupplyUnit } from '../../src/shared/validation.js';

const TEST_JWT_SECRET = 'test-secret-that-is-at-least-32-characters';

type InMemoryLocation = {
  id: string;
  userId: string;
  name: string;
  createdAt: Date;
  updatedAt: Date;
};

type InMemorySubsection = {
  id: string;
  userId: string;
  locationId: string;
  name: string;
  createdAt: Date;
  updatedAt: Date;
};

type InMemorySupply = {
  id: string;
  userId: string;
  name: string;
  unit: SupplyUnit;
  createdAt: Date;
  updatedAt: Date;
};

type InMemoryAssignment = {
  id: string;
  userId: string;
  supplyId: string;
  role: 'primary' | 'backup';
  locationId: string;
  subsectionId: string;
  quantity: string;
  createdAt: Date;
  updatedAt: Date;
};

type InMemoryState = {
  locations: Map<string, InMemoryLocation>;
  subsections: Map<string, InMemorySubsection>;
  supplies: Map<string, InMemorySupply>;
  assignments: Map<string, InMemoryAssignment>;
};

const cloneState = (state: InMemoryState): InMemoryState => ({
  locations: new Map(
    [...state.locations.entries()].map(([id, row]) => [
      id,
      {
        ...row,
        createdAt: new Date(row.createdAt),
        updatedAt: new Date(row.updatedAt),
      },
    ]),
  ),
  subsections: new Map(
    [...state.subsections.entries()].map(([id, row]) => [
      id,
      {
        ...row,
        createdAt: new Date(row.createdAt),
        updatedAt: new Date(row.updatedAt),
      },
    ]),
  ),
  supplies: new Map(
    [...state.supplies.entries()].map(([id, row]) => [
      id,
      {
        ...row,
        createdAt: new Date(row.createdAt),
        updatedAt: new Date(row.updatedAt),
      },
    ]),
  ),
  assignments: new Map(
    [...state.assignments.entries()].map(([id, row]) => [
      id,
      {
        ...row,
        createdAt: new Date(row.createdAt),
        updatedAt: new Date(row.updatedAt),
      },
    ]),
  ),
});

const matchesSqlLikeEscapeBackslash = (
  candidateLower: string,
  patternLower: string,
): boolean => {
  let regexSource = '^';
  for (let i = 0; i < patternLower.length; i += 1) {
    const ch = patternLower[i]!;
    if (ch === '\\' && i + 1 < patternLower.length) {
      i += 1;
      regexSource += patternLower[i]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    } else if (ch === '%') {
      regexSource += '.*';
    } else if (ch === '_') {
      regexSource += '.';
    } else {
      regexSource += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  regexSource += '$';
  return new RegExp(regexSource, 's').test(candidateLower);
};

const createInMemoryInventoryEnvironment = () => {
  let clockMs = Date.UTC(2026, 11, 1, 14, 0, 0);
  const nextDate = (): Date => {
    clockMs += 1_000;
    return new Date(clockMs);
  };

  let committed: InMemoryState = {
    locations: new Map(),
    subsections: new Map(),
    supplies: new Map(),
    assignments: new Map(),
  };

  const buildFullProjectedRow = (
    state: InMemoryState,
    supplyId: string,
    userId: string,
  ) => {
    const supply = state.supplies.get(supplyId);
    if (!supply || supply.userId !== userId) {
      return undefined;
    }

    const ownedAssignments = [...state.assignments.values()].filter(
      (assignment) =>
        assignment.supplyId === supply.id &&
        assignment.userId === supply.userId,
    );
    const primary = ownedAssignments.find((item) => item.role === 'primary');
    if (!primary) return undefined;

    const primaryLoc = state.locations.get(primary.locationId);
    const primarySub = state.subsections.get(primary.subsectionId);
    if (
      !primaryLoc ||
      primaryLoc.userId !== supply.userId ||
      !primarySub ||
      primarySub.locationId !== primary.locationId ||
      primarySub.userId !== supply.userId
    ) {
      return undefined;
    }

    const backup = ownedAssignments.find((item) => item.role === 'backup');
    const backupLoc = backup
      ? state.locations.get(backup.locationId)
      : undefined;
    const backupSub = backup
      ? state.subsections.get(backup.subsectionId)
      : undefined;

    const hasValidBackup = Boolean(
      backup &&
      backupLoc &&
      backupLoc.userId === supply.userId &&
      backupSub &&
      backupSub.locationId === backup.locationId &&
      backupSub.userId === supply.userId,
    );

    return {
      id: supply.id,
      name: supply.name,
      unit: supply.unit,
      created_at: supply.createdAt,
      updated_at: supply.updatedAt,
      primary_id: primary.id,
      primary_location_id: primary.locationId,
      primary_location_name: primaryLoc.name,
      primary_subsection_id: primary.subsectionId,
      primary_subsection_name: primarySub.name,
      primary_quantity: primary.quantity,
      backup_id: hasValidBackup ? backup!.id : null,
      backup_location_id: hasValidBackup ? backup!.locationId : null,
      backup_location_name: hasValidBackup ? backupLoc!.name : null,
      backup_subsection_id: hasValidBackup ? backup!.subsectionId : null,
      backup_subsection_name: hasValidBackup ? backupSub!.name : null,
      backup_quantity: hasValidBackup ? backup!.quantity : null,
    };
  };

  const parseParamIndex = (clause: string, prefix: string): number => {
    const match = new RegExp(`${prefix}\\$(\\d+)`).exec(clause);
    if (!match?.[1]) {
      throw new Error(
        `Expected parameter placeholder for ${prefix} in ${clause}`,
      );
    }
    return Number.parseInt(match[1], 10) - 1;
  };

  const executeQuery = async <T extends QueryResultRow>(
    state: InMemoryState,
    sql: string,
    values: unknown[] = [],
  ): Promise<QueryResult<T>> => {
    const normalized = sql.replace(/\s+/g, ' ').trim();

    if (
      normalized.startsWith('INSERT INTO storage_locations (user_id, name)')
    ) {
      const userId = String(values[0]);
      const name = String(values[1]);
      const timestamp = nextDate();
      const created: InMemoryLocation = {
        id: randomUUID(),
        userId,
        name,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      state.locations.set(created.id, created);
      return {
        rows: [
          {
            id: created.id,
            name: created.name,
            created_at: created.createdAt,
            updated_at: created.updatedAt,
          } as unknown as T,
        ],
        rowCount: 1,
      } as QueryResult<T>;
    }

    if (
      normalized.startsWith(
        'INSERT INTO storage_subsections (user_id, location_id, name)',
      )
    ) {
      const locationId = String(values[0]);
      const userId = String(values[1]);
      const name = String(values[2]);
      const parent = state.locations.get(locationId);
      if (!parent || parent.userId !== userId) {
        return { rows: [], rowCount: 0 } as unknown as QueryResult<T>;
      }
      const timestamp = nextDate();
      const created: InMemorySubsection = {
        id: randomUUID(),
        userId,
        locationId,
        name,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      state.subsections.set(created.id, created);
      return {
        rows: [
          {
            id: created.id,
            location_id: created.locationId,
            name: created.name,
            created_at: created.createdAt,
            updated_at: created.updatedAt,
          } as unknown as T,
        ],
        rowCount: 1,
      } as QueryResult<T>;
    }

    if (
      normalized.startsWith(
        'SELECT id FROM storage_subsections WHERE id = $1 AND location_id = $2 AND user_id = $3',
      )
    ) {
      const subsectionId = String(values[0]);
      const locationId = String(values[1]);
      const userId = String(values[2]);
      const sub = state.subsections.get(subsectionId);
      if (!sub || sub.locationId !== locationId || sub.userId !== userId) {
        return { rows: [], rowCount: 0 } as unknown as QueryResult<T>;
      }
      return {
        rows: [{ id: sub.id } as unknown as T],
        rowCount: 1,
      } as QueryResult<T>;
    }

    if (
      normalized.startsWith(
        'INSERT INTO supplies (user_id, name, unit) VALUES ($1, $2, $3) RETURNING id',
      )
    ) {
      const userId = String(values[0]);
      const name = String(values[1]);
      const unit = values[2] as SupplyUnit;
      const timestamp = nextDate();
      const created: InMemorySupply = {
        id: randomUUID(),
        userId,
        name,
        unit,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      state.supplies.set(created.id, created);
      return {
        rows: [{ id: created.id } as unknown as T],
        rowCount: 1,
      } as QueryResult<T>;
    }

    if (
      normalized.startsWith(
        'INSERT INTO supply_assignments (user_id, supply_id, role, location_id, subsection_id, quantity) VALUES ($1, $2, $3, $4, $5, $6)',
      )
    ) {
      const timestamp = nextDate();
      const created: InMemoryAssignment = {
        id: randomUUID(),
        userId: String(values[0]),
        supplyId: String(values[1]),
        role: values[2] as 'primary' | 'backup',
        locationId: String(values[3]),
        subsectionId: String(values[4]),
        quantity: String(values[5]),
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      state.assignments.set(created.id, created);
      return { rows: [], rowCount: 1 } as unknown as QueryResult<T>;
    }

    if (
      normalized.startsWith(
        'SELECT s.id, s.name, s.unit, s.created_at, s.updated_at',
      ) &&
      normalized.endsWith('WHERE s.id = $1 AND s.user_id = $2')
    ) {
      const supplyId = String(values[0]);
      const userId = String(values[1]);
      const projected = buildFullProjectedRow(state, supplyId, userId);
      return {
        rows: projected ? ([projected] as unknown as T[]) : [],
        rowCount: projected ? 1 : 0,
      } as QueryResult<T>;
    }

    if (
      normalized.startsWith(
        'SELECT id FROM supplies WHERE id = $1 AND user_id = $2 FOR UPDATE',
      )
    ) {
      const supplyId = String(values[0]);
      const userId = String(values[1]);
      const existing = state.supplies.get(supplyId);
      if (!existing || existing.userId !== userId) {
        return { rows: [], rowCount: 0 } as unknown as QueryResult<T>;
      }
      return {
        rows: [{ id: existing.id } as unknown as T],
        rowCount: 1,
      } as QueryResult<T>;
    }

    if (
      normalized.startsWith(
        'UPDATE supply_assignments SET quantity = $1, updated_at = NOW() WHERE supply_id = $2 AND user_id = $3 AND role =',
      )
    ) {
      const quantity = String(values[0]);
      const supplyId = String(values[1]);
      const userId = String(values[2]);
      const role = normalized.includes("role = 'primary'")
        ? 'primary'
        : 'backup';
      const target = [...state.assignments.values()].find(
        (item) =>
          item.supplyId === supplyId &&
          item.userId === userId &&
          item.role === role,
      );
      if (!target) {
        return { rows: [], rowCount: 0 } as unknown as QueryResult<T>;
      }
      target.quantity = quantity;
      target.updatedAt = nextDate();
      return {
        rows: [{ id: target.id } as unknown as T],
        rowCount: 1,
      } as QueryResult<T>;
    }

    if (
      normalized.startsWith(
        "DELETE FROM supply_assignments WHERE supply_id = $1 AND user_id = $2 AND role = 'backup' RETURNING id",
      )
    ) {
      const supplyId = String(values[0]);
      const userId = String(values[1]);
      const backup = [...state.assignments.values()].find(
        (item) =>
          item.supplyId === supplyId &&
          item.userId === userId &&
          item.role === 'backup',
      );
      if (!backup) {
        return { rows: [], rowCount: 0 } as unknown as QueryResult<T>;
      }
      state.assignments.delete(backup.id);
      return {
        rows: [{ id: backup.id } as unknown as T],
        rowCount: 1,
      } as QueryResult<T>;
    }

    // Primary & out-of-stock projection query (inventory/index.ts)
    if (
      normalized.startsWith(
        'SELECT s.id, s.name, s.unit, p.id AS primary_id, p.location_id AS primary_location_id',
      )
    ) {
      const userId = String(values[0]);
      const searchLike = normalized.includes('LOWER(s.name) LIKE LOWER(')
        ? String(
            values[
              parseParamIndex(normalized, 'LOWER\\(s\\.name\\) LIKE LOWER\\(')
            ],
          ).toLowerCase()
        : undefined;
      const primaryLocationId = normalized.includes('p.location_id = $')
        ? String(values[parseParamIndex(normalized, 'p\\.location_id = ')])
        : undefined;
      const primarySubsectionId = normalized.includes('p.subsection_id = $')
        ? String(values[parseParamIndex(normalized, 'p\\.subsection_id = ')])
        : undefined;
      const outOfStockOnly = normalized.includes(
        'p.quantity = 0 AND (b.id IS NULL OR b.quantity = 0)',
      );

      const rows = [...state.supplies.values()]
        .filter((supply) => supply.userId === userId)
        .map((supply) => buildFullProjectedRow(state, supply.id, userId))
        .filter((row): row is NonNullable<typeof row> => Boolean(row))
        .filter((row) => {
          if (
            searchLike !== undefined &&
            !matchesSqlLikeEscapeBackslash(row.name.toLowerCase(), searchLike)
          ) {
            return false;
          }
          if (
            primaryLocationId !== undefined &&
            row.primary_location_id !== primaryLocationId
          ) {
            return false;
          }
          if (
            primarySubsectionId !== undefined &&
            row.primary_subsection_id !== primarySubsectionId
          ) {
            return false;
          }
          if (outOfStockOnly) {
            const primaryZero = Number(row.primary_quantity) === 0;
            const backupAbsentOrZero =
              row.backup_id === null || Number(row.backup_quantity) === 0;
            if (!primaryZero || !backupAbsentOrZero) {
              return false;
            }
          }
          return true;
        })
        .sort(
          (a, b) =>
            a.name.toLowerCase().localeCompare(b.name.toLowerCase()) ||
            a.id.localeCompare(b.id),
        )
        .map((row) => ({
          id: row.id,
          name: row.name,
          unit: row.unit,
          primary_id: row.primary_id,
          primary_location_id: row.primary_location_id,
          primary_location_name: row.primary_location_name,
          primary_subsection_id: row.primary_subsection_id,
          primary_subsection_name: row.primary_subsection_name,
          primary_quantity: row.primary_quantity,
        }));

      return {
        rows: rows as unknown as T[],
        rowCount: rows.length,
      } as QueryResult<T>;
    }

    // Backup projection query (inventory/index.ts)
    if (
      normalized.startsWith(
        'SELECT s.id, s.name, s.unit, b.id AS backup_id, b.location_id AS backup_location_id',
      )
    ) {
      const userId = String(values[0]);
      const backupLocationId = normalized.includes('b.location_id = $')
        ? String(values[parseParamIndex(normalized, 'b\\.location_id = ')])
        : undefined;
      const searchLike = normalized.includes('LOWER(s.name) LIKE LOWER(')
        ? String(
            values[
              parseParamIndex(normalized, 'LOWER\\(s\\.name\\) LIKE LOWER\\(')
            ],
          ).toLowerCase()
        : undefined;

      const rows = [...state.supplies.values()]
        .filter((supply) => supply.userId === userId)
        .map((supply) => buildFullProjectedRow(state, supply.id, userId))
        .filter(
          (row): row is NonNullable<typeof row> =>
            Boolean(row) && row!.backup_id !== null,
        )
        .filter((row) => {
          if (
            backupLocationId !== undefined &&
            row.backup_location_id !== backupLocationId
          ) {
            return false;
          }
          if (
            searchLike !== undefined &&
            !matchesSqlLikeEscapeBackslash(row.name.toLowerCase(), searchLike)
          ) {
            return false;
          }
          return true;
        })
        .sort(
          (a, b) =>
            a.name.toLowerCase().localeCompare(b.name.toLowerCase()) ||
            a.id.localeCompare(b.id),
        )
        .map((row) => ({
          id: row.id,
          name: row.name,
          unit: row.unit,
          backup_id: row.backup_id,
          backup_location_id: row.backup_location_id,
          backup_location_name: row.backup_location_name,
          backup_subsection_id: row.backup_subsection_id,
          backup_subsection_name: row.backup_subsection_name,
          backup_quantity: row.backup_quantity,
        }));

      return {
        rows: rows as unknown as T[],
        rowCount: rows.length,
      } as QueryResult<T>;
    }

    throw new Error(`Unhandled query in fake inventory DB: ${normalized}`);
  };

  const db: Database = {
    query: <T extends QueryResultRow>(text: string, values?: unknown[]) =>
      executeQuery<T>(committed, text, values),
    transaction: async <T>(work: (client: PoolClient) => Promise<T>) => {
      const draft = cloneState(committed);
      const client = {
        query: <R extends QueryResultRow>(text: string, values?: unknown[]) =>
          executeQuery<R>(draft, text, values),
      } as unknown as PoolClient;

      const result = await work(client);
      committed = draft;
      return result;
    },
  };

  return { db };
};

const originalEnv = {
  jwtSecret: process.env.JWT_SECRET,
  databaseUrl: process.env.DATABASE_URL,
};

const restoreEnv = (): void => {
  if (originalEnv.jwtSecret === undefined) {
    delete process.env.JWT_SECRET;
  } else {
    process.env.JWT_SECRET = originalEnv.jwtSecret;
  }

  if (originalEnv.databaseUrl === undefined) {
    delete process.env.DATABASE_URL;
  } else {
    process.env.DATABASE_URL = originalEnv.databaseUrl;
  }
};

describe('Inventory module (BE-6): tenant-scoped primary, backup & out-of-stock projections', () => {
  const userAId = '11111111-1111-4111-8111-111111111111';
  const userBId = '22222222-2222-4222-8222-222222222222';
  const userCId = '33333333-3333-4333-8333-333333333333';

  let tokenA: string;
  let tokenB: string;
  let tokenC: string;

  beforeEach(() => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    tokenA = createToken(userAId);
    tokenB = createToken(userBId);
    tokenC = createToken(userCId);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    restoreEnv();
  });

  const mountAppWithInventoryEnv = () => {
    const env = createInMemoryInventoryEnvironment();
    vi.spyOn(databaseModule.database, 'query').mockImplementation(env.db.query);
    vi.spyOn(databaseModule.database, 'transaction').mockImplementation(
      env.db.transaction,
    );
    const app = createApp();
    return { app, env };
  };

  const seedUserStorage = async (
    app: ReturnType<typeof createApp>,
    token: string,
  ) => {
    const kitchen = (
      await request(app)
        .post('/api/v1/locations')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Kitchen' })
    ).body as { id: string; name: string };
    const topShelf = (
      await request(app)
        .post(`/api/v1/locations/${kitchen.id}/subsections`)
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Top Shelf' })
    ).body as { id: string; name: string };
    const bottomShelf = (
      await request(app)
        .post(`/api/v1/locations/${kitchen.id}/subsections`)
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Bottom Shelf' })
    ).body as { id: string; name: string };

    const pantry = (
      await request(app)
        .post('/api/v1/locations')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Pantry' })
    ).body as { id: string; name: string };
    const reserveBin = (
      await request(app)
        .post(`/api/v1/locations/${pantry.id}/subsections`)
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Reserve Bin' })
    ).body as { id: string; name: string };

    return { kitchen, topShelf, bottomShelf, pantry, reserveBin };
  };

  it('rejects unauthenticated requests across inventory endpoints and enforces valid userId in router and service functions', async () => {
    const { app, env } = mountAppWithInventoryEnv();

    for (const req of [
      request(app).get('/api/v1/supplies'),
      request(app).get('/api/v1/supplies?outOfStock=true'),
      request(app).get('/api/v1/inventory/backup'),
    ]) {
      const res = await req;
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    }

    // Bare router mounted without requireAuth still fails closed with 401
    const bareApp = express();
    bareApp.use(express.json());
    bareApp.use('/api/v1', createInventoryRouter({ db: env.db }));
    bareApp.use(errorHandler);

    for (const path of ['/api/v1/supplies', '/api/v1/inventory/backup']) {
      const bareRes = await request(bareApp).get(path);
      expect(bareRes.status).toBe(401);
      expect(bareRes.body.error.code).toBe('UNAUTHORIZED');
    }

    // Direct service functions reject invalid userId strings
    await expect(
      listSupplies('not-a-uuid', {}, { db: env.db }),
    ).rejects.toEqual(
      expect.objectContaining({ statusCode: 401, code: 'UNAUTHORIZED' }),
    );
    await expect(listSupplies('', {}, { db: env.db })).rejects.toEqual(
      expect.objectContaining({ statusCode: 401, code: 'UNAUTHORIZED' }),
    );
    await expect(
      listBackupInventory('not-a-uuid', {}, { db: env.db }),
    ).rejects.toEqual(
      expect.objectContaining({ statusCode: 401, code: 'UNAUTHORIZED' }),
    );
    await expect(listBackupInventory('', {}, { db: env.db })).rejects.toEqual(
      expect.objectContaining({ statusCode: 401, code: 'UNAUTHORIZED' }),
    );
  });

  it('returns [] for newly created accounts on GET /supplies, GET /supplies?outOfStock=true, and GET /inventory/backup even when other users own supplies', async () => {
    const { app } = mountAppWithInventoryEnv();
    const storageA = await seedUserStorage(app, tokenA);

    // Populate User A with an out-of-stock supply and a stocked backup supply
    await request(app)
      .post('/api/v1/supplies')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        name: 'Oats',
        unit: 'g',
        primary: {
          locationId: storageA.kitchen.id,
          subsectionId: storageA.topShelf.id,
          quantity: '0',
        },
        backup: {
          locationId: storageA.pantry.id,
          subsectionId: storageA.reserveBin.id,
          quantity: '0',
        },
      });

    // Newly provisioned User C sees [] everywhere (even if query attempts ?userId=userAId)
    const primaryRes = await request(app)
      .get(`/api/v1/supplies?userId=${userAId}`)
      .set('Authorization', `Bearer ${tokenC}`);
    expect(primaryRes.status).toBe(200);
    expect(primaryRes.body).toEqual([]);

    const outOfStockRes = await request(app)
      .get(`/api/v1/supplies?outOfStock=true&userId=${userAId}`)
      .set('Authorization', `Bearer ${tokenC}`);
    expect(outOfStockRes.status).toBe(200);
    expect(outOfStockRes.body).toEqual([]);

    const backupRes = await request(app)
      .get(`/api/v1/inventory/backup?userId=${userAId}`)
      .set('Authorization', `Bearer ${tokenC}`);
    expect(backupRes.status).toBe(200);
    expect(backupRes.body).toEqual([]);
  });

  it('isolates primary, out-of-stock, and backup projections per user across all combinations of search, primaryLocationId, primarySubsectionId, outOfStock=true, and backupLocationId', async () => {
    const { app } = mountAppWithInventoryEnv();
    const storageA = await seedUserStorage(app, tokenA);
    const storageB = await seedUserStorage(app, tokenB);

    // Seed User A supplies covering every stock/assignment permutation:
    // 1. "Rolled Oats": primary=400 (Kitchen/Top Shelf), backup=1000 (Pantry/Reserve Bin) -> stocked
    const oatsA = (
      await request(app)
        .post('/api/v1/supplies')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          name: 'Rolled Oats',
          unit: 'g',
          primary: {
            locationId: storageA.kitchen.id,
            subsectionId: storageA.topShelf.id,
            quantity: '400',
          },
          backup: {
            locationId: storageA.pantry.id,
            subsectionId: storageA.reserveBin.id,
            quantity: '1000',
          },
        })
    ).body;

    // 2. "Almond Milk": primary=0 (Kitchen/Top Shelf), NO backup -> OUT OF STOCK
    const almondMilkA = (
      await request(app)
        .post('/api/v1/supplies')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          name: 'Almond Milk',
          unit: 'l',
          primary: {
            locationId: storageA.kitchen.id,
            subsectionId: storageA.topShelf.id,
            quantity: '0',
          },
        })
    ).body;

    // 3. "Dish_Soap": primary=0 (Kitchen/Bottom Shelf), backup=0 (Kitchen/Top Shelf) -> OUT OF STOCK
    //    Note: backup is in Kitchen/Top Shelf so we also test primarySubsectionId applies to primary ONLY!
    const dishSoapA = (
      await request(app)
        .post('/api/v1/supplies')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          name: 'Dish_Soap',
          unit: 'bottle',
          primary: {
            locationId: storageA.kitchen.id,
            subsectionId: storageA.bottomShelf.id,
            quantity: '0',
          },
          backup: {
            locationId: storageA.kitchen.id,
            subsectionId: storageA.topShelf.id,
            quantity: '0',
          },
        })
    ).body;

    // 4. "100% Cotton Pads": primary=0 (Pantry/Reserve Bin), backup=2 (Kitchen/Bottom Shelf) -> NOT out of stock (backup > 0)
    const cottonPadsA = (
      await request(app)
        .post('/api/v1/supplies')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          name: '100% Cotton Pads',
          unit: 'pack',
          primary: {
            locationId: storageA.pantry.id,
            subsectionId: storageA.reserveBin.id,
            quantity: '0',
          },
          backup: {
            locationId: storageA.kitchen.id,
            subsectionId: storageA.bottomShelf.id,
            quantity: '2',
          },
        })
    ).body;

    // 5. "Basmati Rice": primary=1.5 (Pantry/Reserve Bin), backup=0 (Kitchen/Bottom Shelf) -> NOT out of stock (primary > 0)
    await request(app)
      .post('/api/v1/supplies')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        name: 'Basmati Rice',
        unit: 'kg',
        primary: {
          locationId: storageA.pantry.id,
          subsectionId: storageA.reserveBin.id,
          quantity: '1.5',
        },
        backup: {
          locationId: storageA.kitchen.id,
          subsectionId: storageA.bottomShelf.id,
          quantity: '0',
        },
      });

    // 6. "Zero Decimal Spice": primary=0.0 (Pantry/Reserve Bin), backup=0.0 (Kitchen/Top Shelf) -> OUT OF STOCK
    await request(app)
      .post('/api/v1/supplies')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        name: 'Zero Decimal Spice',
        unit: 'g',
        primary: {
          locationId: storageA.pantry.id,
          subsectionId: storageA.reserveBin.id,
          quantity: '0.0',
        },
        backup: {
          locationId: storageA.kitchen.id,
          subsectionId: storageA.topShelf.id,
          quantity: '0.0',
        },
      });

    // Seed User B with overlapping names & out-of-stock items to prove strict isolation
    await request(app)
      .post('/api/v1/supplies')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        name: 'Rolled Oats',
        unit: 'kg',
        primary: {
          locationId: storageB.kitchen.id,
          subsectionId: storageB.topShelf.id,
          quantity: '0',
        },
        backup: {
          locationId: storageB.pantry.id,
          subsectionId: storageB.reserveBin.id,
          quantity: '0',
        },
      });
    await request(app)
      .post('/api/v1/supplies')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        name: 'User B Exclusive Tea',
        unit: 'pack',
        primary: {
          locationId: storageB.kitchen.id,
          subsectionId: storageB.topShelf.id,
          quantity: '0',
        },
      });

    // A. Unfiltered GET /api/v1/supplies for User A: sorted by LOWER(name), exact projection shape
    const allARes = await request(app)
      .get('/api/v1/supplies')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(allARes.status).toBe(200);
    expect(allARes.body.map((item: { name: string }) => item.name)).toEqual([
      '100% Cotton Pads',
      'Almond Milk',
      'Basmati Rice',
      'Dish_Soap',
      'Rolled Oats',
      'Zero Decimal Spice',
    ]);
    expect(allARes.body[1]).toEqual({
      id: almondMilkA.id,
      name: 'Almond Milk',
      unit: 'l',
      primary: {
        assignmentId: almondMilkA.primary.assignmentId,
        locationId: storageA.kitchen.id,
        locationName: 'Kitchen',
        subsectionId: storageA.topShelf.id,
        subsectionName: 'Top Shelf',
        quantity: '0',
      },
    });

    // Empty ?search= returns the full unfiltered list
    const emptySearchARes = await request(app)
      .get('/api/v1/supplies?search=')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(emptySearchARes.status).toBe(200);
    expect(emptySearchARes.body).toHaveLength(6);

    // B. Case-insensitive substring search & SQL LIKE wildcard escaping
    const searchOatsA = await request(app)
      .get('/api/v1/supplies?search=OATS')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(searchOatsA.status).toBe(200);
    expect(searchOatsA.body.map((item: { id: string }) => item.id)).toEqual([
      oatsA.id,
    ]);

    const searchPercentA = await request(app)
      .get('/api/v1/supplies?search=100%25')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(searchPercentA.status).toBe(200);
    expect(searchPercentA.body.map((item: { id: string }) => item.id)).toEqual([
      cottonPadsA.id,
    ]);

    const searchUnderscoreA = await request(app)
      .get('/api/v1/supplies?search=_')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(searchUnderscoreA.status).toBe(200);
    expect(
      searchUnderscoreA.body.map((item: { id: string }) => item.id),
    ).toEqual([dishSoapA.id]);

    const searchForeignOnly = await request(app)
      .get('/api/v1/supplies?search=Exclusive')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(searchForeignOnly.status).toBe(200);
    expect(searchForeignOnly.body).toEqual([]);

    // C. primaryLocationId & primarySubsectionId (must match PRIMARY assignment only, never backup!)
    const kitchenPrimaryA = await request(app)
      .get(`/api/v1/supplies?primaryLocationId=${storageA.kitchen.id}`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(kitchenPrimaryA.status).toBe(200);
    expect(
      kitchenPrimaryA.body.map((item: { name: string }) => item.name),
    ).toEqual(['Almond Milk', 'Dish_Soap', 'Rolled Oats']);

    // Dish_Soap and Zero Decimal Spice have backups in Top Shelf, NOT primary — must be excluded!
    const topShelfPrimaryA = await request(app)
      .get(`/api/v1/supplies?primarySubsectionId=${storageA.topShelf.id}`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(topShelfPrimaryA.status).toBe(200);
    expect(
      topShelfPrimaryA.body.map((item: { name: string }) => item.name),
    ).toEqual(['Almond Milk', 'Rolled Oats']);

    // Combined search + primaryLocationId + primarySubsectionId
    const combinedPrimaryA = await request(app)
      .get(
        `/api/v1/supplies?search=milk&primaryLocationId=${storageA.kitchen.id}&primarySubsectionId=${storageA.topShelf.id}`,
      )
      .set('Authorization', `Bearer ${tokenA}`);
    expect(combinedPrimaryA.status).toBe(200);
    expect(
      combinedPrimaryA.body.map((item: { name: string }) => item.name),
    ).toEqual(['Almond Milk']);

    // D. outOfStock=true (primary = 0 AND (backup absent OR backup = 0))
    const outOfStockARes = await request(app)
      .get('/api/v1/supplies?outOfStock=true')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(outOfStockARes.status).toBe(200);
    expect(
      outOfStockARes.body.map((item: { name: string }) => item.name),
    ).toEqual(['Almond Milk', 'Dish_Soap', 'Zero Decimal Spice']);

    // Combined outOfStock=true + primaryLocationId + search
    const filteredOutOfStockA = await request(app)
      .get(
        `/api/v1/supplies?outOfStock=true&primaryLocationId=${storageA.kitchen.id}&search=soap`,
      )
      .set('Authorization', `Bearer ${tokenA}`);
    expect(filteredOutOfStockA.status).toBe(200);
    expect(
      filteredOutOfStockA.body.map((item: { name: string }) => item.name),
    ).toEqual(['Dish_Soap']);

    // E. Backup inventory view (GET /api/v1/inventory/backup)
    const allBackupARes = await request(app)
      .get('/api/v1/inventory/backup')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(allBackupARes.status).toBe(200);
    expect(
      allBackupARes.body.map((item: { name: string }) => item.name),
    ).toEqual([
      '100% Cotton Pads',
      'Basmati Rice',
      'Dish_Soap',
      'Rolled Oats',
      'Zero Decimal Spice',
    ]);
    expect(allBackupARes.body[3]).toEqual({
      id: oatsA.id,
      name: 'Rolled Oats',
      unit: 'g',
      backup: {
        assignmentId: oatsA.backup.assignmentId,
        locationId: storageA.pantry.id,
        locationName: 'Pantry',
        subsectionId: storageA.reserveBin.id,
        subsectionName: 'Reserve Bin',
        quantity: '1000',
      },
    });

    // Backup filter by backupLocationId + search
    const pantryBackupA = await request(app)
      .get(`/api/v1/inventory/backup?backupLocationId=${storageA.pantry.id}`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(pantryBackupA.status).toBe(200);
    expect(
      pantryBackupA.body.map((item: { name: string }) => item.name),
    ).toEqual(['Rolled Oats']);

    const kitchenBackupSearchA = await request(app)
      .get(
        `/api/v1/inventory/backup?backupLocationId=${storageA.kitchen.id}&search=100%25`,
      )
      .set('Authorization', `Bearer ${tokenA}`);
    expect(kitchenBackupSearchA.status).toBe(200);
    expect(
      kitchenBackupSearchA.body.map((item: { name: string }) => item.name),
    ).toEqual(['100% Cotton Pads']);

    // F. Dynamic transitions: deleting backup of "100% Cotton Pads" (where primary=0, backup=2)
    //    removes it from /inventory/backup and makes it appear in /supplies?outOfStock=true!
    const removePadsBackup = await request(app)
      .delete(`/api/v1/supplies/${cottonPadsA.id}/backup`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(removePadsBackup.status).toBe(200);

    const outOfStockAfterDeleteBackup = await request(app)
      .get('/api/v1/supplies?outOfStock=true')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(
      outOfStockAfterDeleteBackup.body.map(
        (item: { name: string }) => item.name,
      ),
    ).toEqual([
      '100% Cotton Pads',
      'Almond Milk',
      'Dish_Soap',
      'Zero Decimal Spice',
    ]);

    const backupAfterDelete = await request(app)
      .get('/api/v1/inventory/backup?search=100%25')
      .set('Authorization', `Bearer ${tokenA}`);
    expect(backupAfterDelete.body).toEqual([]);
  });

  it('returns 200 [] without exposing foreign records when passing another user primaryLocationId, primarySubsectionId, or backupLocationId', async () => {
    const { app } = mountAppWithInventoryEnv();
    const storageA = await seedUserStorage(app, tokenA);
    const storageB = await seedUserStorage(app, tokenB);

    await request(app)
      .post('/api/v1/supplies')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        name: 'Shared Supply Name',
        unit: 'pack',
        primary: {
          locationId: storageA.kitchen.id,
          subsectionId: storageA.topShelf.id,
          quantity: '0',
        },
        backup: {
          locationId: storageA.pantry.id,
          subsectionId: storageA.reserveBin.id,
          quantity: '0',
        },
      });

    await request(app)
      .post('/api/v1/supplies')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        name: 'Shared Supply Name',
        unit: 'pack',
        primary: {
          locationId: storageB.kitchen.id,
          subsectionId: storageB.topShelf.id,
          quantity: '0',
        },
        backup: {
          locationId: storageB.pantry.id,
          subsectionId: storageB.reserveBin.id,
          quantity: '0',
        },
      });

    const nonExistentId = randomUUID();

    // User B querying with User A's primaryLocationId
    const foreignPrimaryLoc = await request(app)
      .get(`/api/v1/supplies?primaryLocationId=${storageA.kitchen.id}`)
      .set('Authorization', `Bearer ${tokenB}`);
    const randomPrimaryLoc = await request(app)
      .get(`/api/v1/supplies?primaryLocationId=${nonExistentId}`)
      .set('Authorization', `Bearer ${tokenB}`);
    expect(foreignPrimaryLoc.status).toBe(200);
    expect(foreignPrimaryLoc.body).toEqual([]);
    expect(foreignPrimaryLoc.body).toEqual(randomPrimaryLoc.body);

    // User B querying with User A's primarySubsectionId (+ outOfStock=true)
    const foreignPrimarySub = await request(app)
      .get(
        `/api/v1/supplies?primarySubsectionId=${storageA.topShelf.id}&outOfStock=true`,
      )
      .set('Authorization', `Bearer ${tokenB}`);
    expect(foreignPrimarySub.status).toBe(200);
    expect(foreignPrimarySub.body).toEqual([]);

    // User B querying with User A's backupLocationId
    const foreignBackupLoc = await request(app)
      .get(`/api/v1/inventory/backup?backupLocationId=${storageA.pantry.id}`)
      .set('Authorization', `Bearer ${tokenB}`);
    const randomBackupLoc = await request(app)
      .get(`/api/v1/inventory/backup?backupLocationId=${nonExistentId}`)
      .set('Authorization', `Bearer ${tokenB}`);
    expect(foreignBackupLoc.status).toBe(200);
    expect(foreignBackupLoc.body).toEqual([]);
    expect(foreignBackupLoc.body).toEqual(randomBackupLoc.body);
  });

  it.each([
    {
      label: 'malformed primaryLocationId UUID',
      path: '/api/v1/supplies?primaryLocationId=not-a-uuid',
    },
    {
      label: 'empty primaryLocationId',
      path: '/api/v1/supplies?primaryLocationId=',
    },
    {
      label: 'repeated primaryLocationId array',
      path: `/api/v1/supplies?primaryLocationId=${randomUUID()}&primaryLocationId=${randomUUID()}`,
    },
    {
      label: 'malformed primarySubsectionId UUID',
      path: '/api/v1/supplies?primarySubsectionId=invalid',
    },
    {
      label: 'empty primarySubsectionId',
      path: '/api/v1/supplies?primarySubsectionId=',
    },
    {
      label: 'outOfStock=false',
      path: '/api/v1/supplies?outOfStock=false',
    },
    {
      label: 'outOfStock=1',
      path: '/api/v1/supplies?outOfStock=1',
    },
    {
      label: 'outOfStock=yes',
      path: '/api/v1/supplies?outOfStock=yes',
    },
    {
      label: 'empty outOfStock=',
      path: '/api/v1/supplies?outOfStock=',
    },
    {
      label: 'repeated outOfStock array',
      path: '/api/v1/supplies?outOfStock=true&outOfStock=true',
    },
    {
      label: 'repeated search array on /supplies',
      path: '/api/v1/supplies?search=oats&search=rice',
    },
    {
      label: 'malformed backupLocationId UUID',
      path: '/api/v1/inventory/backup?backupLocationId=not-a-uuid',
    },
    {
      label: 'empty backupLocationId',
      path: '/api/v1/inventory/backup?backupLocationId=',
    },
    {
      label: 'repeated backupLocationId array',
      path: `/api/v1/inventory/backup?backupLocationId=${randomUUID()}&backupLocationId=${randomUUID()}`,
    },
    {
      label: 'repeated search array on /inventory/backup',
      path: '/api/v1/inventory/backup?search=oats&search=rice',
    },
  ])('rejects $label with 400 BAD_REQUEST', async ({ path }) => {
    const { app } = mountAppWithInventoryEnv();
    const res = await request(app)
      .get(path)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('BAD_REQUEST');
  });

  it('validates UUID filter arguments in direct service calls', async () => {
    const { env } = mountAppWithInventoryEnv();

    await expect(
      listSupplies(userAId, { primaryLocationId: 'bad-id' }, { db: env.db }),
    ).rejects.toEqual(
      expect.objectContaining({ statusCode: 400, code: 'BAD_REQUEST' }),
    );
    await expect(
      listSupplies(userAId, { primarySubsectionId: 'bad-id' }, { db: env.db }),
    ).rejects.toEqual(
      expect.objectContaining({ statusCode: 400, code: 'BAD_REQUEST' }),
    );
    await expect(
      listBackupInventory(
        userAId,
        { backupLocationId: 'bad-id' },
        { db: env.db },
      ),
    ).rejects.toEqual(
      expect.objectContaining({ statusCode: 400, code: 'BAD_REQUEST' }),
    );
  });
});

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const INTEGRATION_SCHEMA = 'inventory_be6_it_test';

const withSearchPath = (connectionString: string, schema: string): string => {
  const url = new URL(connectionString);
  url.searchParams.set('options', `-c search_path=${schema},public`);
  return url.toString();
};

describe.skipIf(!testDatabaseUrl)(
  'Inventory module (BE-6) PostgreSQL integration',
  () => {
    beforeEach(async () => {
      await databaseModule.closePool();
      process.env.JWT_SECRET = TEST_JWT_SECRET;
      process.env.DATABASE_URL = testDatabaseUrl!;
      await databaseModule.query(
        'CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public',
      );

      await databaseModule.closePool();
      process.env.DATABASE_URL = withSearchPath(
        testDatabaseUrl!,
        INTEGRATION_SCHEMA,
      );
      await databaseModule.query(
        `DROP SCHEMA IF EXISTS ${INTEGRATION_SCHEMA} CASCADE`,
      );
      await databaseModule.query(`CREATE SCHEMA ${INTEGRATION_SCHEMA}`);
      await migrate();
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    afterAll(async () => {
      if (testDatabaseUrl) {
        await databaseModule.closePool();
        process.env.DATABASE_URL = withSearchPath(
          testDatabaseUrl,
          INTEGRATION_SCHEMA,
        );
        await databaseModule.query(
          `DROP SCHEMA IF EXISTS ${INTEGRATION_SCHEMA} CASCADE`,
        );
      }
      await databaseModule.closePool();
      restoreEnv();
    });

    const insertUser = async (mobileNumber: string): Promise<string> => {
      const result = await databaseModule.query<{ id: string }>(
        'INSERT INTO users (mobile_number) VALUES ($1) RETURNING id',
        [mobileNumber],
      );
      return result.rows[0]!.id;
    };

    it('enforces PostgreSQL tenant-scoped primary, out-of-stock, and backup projections, cross-tenant empty filter non-disclosure, and 400 parameter validation', async () => {
      const app = createApp();

      const userAId = await insertUser('+919876543210');
      const userBId = await insertUser('+919876543211');
      const userCId = await insertUser('+919876543212');

      const tokenA = createToken(userAId);
      const tokenB = createToken(userBId);
      const tokenC = createToken(userCId);

      // Seed storage hierarchy for User A and User B
      const locAKitchen = (
        await request(app)
          .post('/api/v1/locations')
          .set('Authorization', `Bearer ${tokenA}`)
          .send({ name: 'Kitchen' })
      ).body as { id: string };
      const locAPantry = (
        await request(app)
          .post('/api/v1/locations')
          .set('Authorization', `Bearer ${tokenA}`)
          .send({ name: 'Pantry' })
      ).body as { id: string };
      const subAKitchenTop = (
        await request(app)
          .post(`/api/v1/locations/${locAKitchen.id}/subsections`)
          .set('Authorization', `Bearer ${tokenA}`)
          .send({ name: 'Top Shelf' })
      ).body as { id: string };
      const subAKitchenBottom = (
        await request(app)
          .post(`/api/v1/locations/${locAKitchen.id}/subsections`)
          .set('Authorization', `Bearer ${tokenA}`)
          .send({ name: 'Bottom Shelf' })
      ).body as { id: string };
      const subAPantryBin = (
        await request(app)
          .post(`/api/v1/locations/${locAPantry.id}/subsections`)
          .set('Authorization', `Bearer ${tokenA}`)
          .send({ name: 'Reserve Bin' })
      ).body as { id: string };

      const locBKitchen = (
        await request(app)
          .post('/api/v1/locations')
          .set('Authorization', `Bearer ${tokenB}`)
          .send({ name: 'Kitchen' })
      ).body as { id: string };
      const locBCloset = (
        await request(app)
          .post('/api/v1/locations')
          .set('Authorization', `Bearer ${tokenB}`)
          .send({ name: 'Closet' })
      ).body as { id: string };
      const subBKitchenTop = (
        await request(app)
          .post(`/api/v1/locations/${locBKitchen.id}/subsections`)
          .set('Authorization', `Bearer ${tokenB}`)
          .send({ name: 'Top Shelf' })
      ).body as { id: string };
      const subBClosetBin = (
        await request(app)
          .post(`/api/v1/locations/${locBCloset.id}/subsections`)
          .set('Authorization', `Bearer ${tokenB}`)
          .send({ name: 'Bin 1' })
      ).body as { id: string };

      // Seed User A supplies:
      // 1. Rolled Oats: primary=400 (Kitchen/Top), backup=1000 (Pantry/Bin) -> stocked
      const oatsA = (
        await request(app)
          .post('/api/v1/supplies')
          .set('Authorization', `Bearer ${tokenA}`)
          .send({
            name: 'Rolled Oats',
            unit: 'g',
            primary: {
              locationId: locAKitchen.id,
              subsectionId: subAKitchenTop.id,
              quantity: '400',
            },
            backup: {
              locationId: locAPantry.id,
              subsectionId: subAPantryBin.id,
              quantity: '1000',
            },
          })
      ).body;

      // 2. Almond Milk: primary=0 (Kitchen/Top), no backup -> out of stock
      await request(app)
        .post('/api/v1/supplies')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          name: 'Almond Milk',
          unit: 'l',
          primary: {
            locationId: locAKitchen.id,
            subsectionId: subAKitchenTop.id,
            quantity: '0',
          },
        });

      // 3. Dish_Soap: primary=0.0 (Kitchen/Bottom), backup=0.0 (Kitchen/Top) -> out of stock
      await request(app)
        .post('/api/v1/supplies')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          name: 'Dish_Soap',
          unit: 'bottle',
          primary: {
            locationId: locAKitchen.id,
            subsectionId: subAKitchenBottom.id,
            quantity: '0.0',
          },
          backup: {
            locationId: locAKitchen.id,
            subsectionId: subAKitchenTop.id,
            quantity: '0.0',
          },
        });

      // 4. 100% Cotton Pads: primary=0 (Pantry/Bin), backup=3 (Kitchen/Bottom) -> NOT out of stock
      const cottonPadsA = (
        await request(app)
          .post('/api/v1/supplies')
          .set('Authorization', `Bearer ${tokenA}`)
          .send({
            name: '100% Cotton Pads',
            unit: 'pack',
            primary: {
              locationId: locAPantry.id,
              subsectionId: subAPantryBin.id,
              quantity: '0',
            },
            backup: {
              locationId: locAKitchen.id,
              subsectionId: subAKitchenBottom.id,
              quantity: '3',
            },
          })
      ).body;

      // 5. Basmati Rice: primary=2 (Pantry/Bin), backup=0 (Kitchen/Bottom) -> NOT out of stock
      await request(app)
        .post('/api/v1/supplies')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          name: 'Basmati Rice',
          unit: 'kg',
          primary: {
            locationId: locAPantry.id,
            subsectionId: subAPantryBin.id,
            quantity: '2',
          },
          backup: {
            locationId: locAKitchen.id,
            subsectionId: subAKitchenBottom.id,
            quantity: '0',
          },
        });

      // Seed User B supplies (including overlapping name & out-of-stock)
      await request(app)
        .post('/api/v1/supplies')
        .set('Authorization', `Bearer ${tokenB}`)
        .send({
          name: 'Rolled Oats',
          unit: 'kg',
          primary: {
            locationId: locBKitchen.id,
            subsectionId: subBKitchenTop.id,
            quantity: '0',
          },
          backup: {
            locationId: locBCloset.id,
            subsectionId: subBClosetBin.id,
            quantity: '0',
          },
        });

      // 1. Newly created User C gets [] on all 3 views
      for (const path of [
        '/api/v1/supplies',
        '/api/v1/supplies?outOfStock=true',
        '/api/v1/inventory/backup',
      ]) {
        const resC = await request(app)
          .get(path)
          .set('Authorization', `Bearer ${tokenC}`);
        expect(resC.status).toBe(200);
        expect(resC.body).toEqual([]);
      }

      // 2. User A primary list, search (including % and _), primaryLocationId, primarySubsectionId
      const allA = await request(app)
        .get('/api/v1/supplies')
        .set('Authorization', `Bearer ${tokenA}`);
      expect(allA.status).toBe(200);
      expect(allA.body.map((item: { name: string }) => item.name)).toEqual([
        '100% Cotton Pads',
        'Almond Milk',
        'Basmati Rice',
        'Dish_Soap',
        'Rolled Oats',
      ]);

      const searchPercentPg = await request(app)
        .get('/api/v1/supplies?search=100%25')
        .set('Authorization', `Bearer ${tokenA}`);
      expect(searchPercentPg.status).toBe(200);
      expect(
        searchPercentPg.body.map((item: { name: string }) => item.name),
      ).toEqual(['100% Cotton Pads']);

      const searchUnderscorePg = await request(app)
        .get('/api/v1/supplies?search=_')
        .set('Authorization', `Bearer ${tokenA}`);
      expect(searchUnderscorePg.status).toBe(200);
      expect(
        searchUnderscorePg.body.map((item: { name: string }) => item.name),
      ).toEqual(['Dish_Soap']);

      // primarySubsectionId applies strictly to primary (excludes Dish_Soap whose backup is in Top Shelf)
      const topShelfA = await request(app)
        .get(`/api/v1/supplies?primarySubsectionId=${subAKitchenTop.id}`)
        .set('Authorization', `Bearer ${tokenA}`);
      expect(topShelfA.status).toBe(200);
      expect(topShelfA.body.map((item: { name: string }) => item.name)).toEqual(
        ['Almond Milk', 'Rolled Oats'],
      );

      // 3. outOfStock=true in PostgreSQL (including NUMERIC 0.0 = 0)
      const outOfStockA = await request(app)
        .get('/api/v1/supplies?outOfStock=true')
        .set('Authorization', `Bearer ${tokenA}`);
      expect(outOfStockA.status).toBe(200);
      expect(
        outOfStockA.body.map((item: { name: string }) => item.name),
      ).toEqual(['Almond Milk', 'Dish_Soap']);

      const outOfStockB = await request(app)
        .get('/api/v1/supplies?outOfStock=true')
        .set('Authorization', `Bearer ${tokenB}`);
      expect(outOfStockB.status).toBe(200);
      expect(
        outOfStockB.body.map((item: { name: string }) => item.name),
      ).toEqual(['Rolled Oats']);
      expect(outOfStockB.body[0].id).not.toBe(oatsA.id);

      // 4. Backup inventory & backupLocationId + search
      const backupA = await request(app)
        .get('/api/v1/inventory/backup')
        .set('Authorization', `Bearer ${tokenA}`);
      expect(backupA.status).toBe(200);
      expect(backupA.body.map((item: { name: string }) => item.name)).toEqual([
        '100% Cotton Pads',
        'Basmati Rice',
        'Dish_Soap',
        'Rolled Oats',
      ]);

      const backupPantryA = await request(app)
        .get(`/api/v1/inventory/backup?backupLocationId=${locAPantry.id}`)
        .set('Authorization', `Bearer ${tokenA}`);
      expect(backupPantryA.status).toBe(200);
      expect(
        backupPantryA.body.map((item: { name: string }) => item.name),
      ).toEqual(['Rolled Oats']);

      // Update backup quantity of 100% Cotton Pads to 0 -> now appears in outOfStock=true!
      const zeroPadsBackup = await request(app)
        .patch(`/api/v1/supplies/${cottonPadsA.id}/backup-quantity`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ quantity: '0' });
      expect(zeroPadsBackup.status).toBe(200);

      const outOfStockAAfterUpdate = await request(app)
        .get('/api/v1/supplies?outOfStock=true')
        .set('Authorization', `Bearer ${tokenA}`);
      expect(
        outOfStockAAfterUpdate.body.map((item: { name: string }) => item.name),
      ).toEqual(['100% Cotton Pads', 'Almond Milk', 'Dish_Soap']);

      // 5. Cross-tenant filter UUIDs return 200 [] without exposing foreign records
      const bWithALoc = await request(app)
        .get(`/api/v1/supplies?primaryLocationId=${locAKitchen.id}`)
        .set('Authorization', `Bearer ${tokenB}`);
      expect(bWithALoc.status).toBe(200);
      expect(bWithALoc.body).toEqual([]);

      const bWithASub = await request(app)
        .get(`/api/v1/supplies?primarySubsectionId=${subAKitchenTop.id}`)
        .set('Authorization', `Bearer ${tokenB}`);
      expect(bWithASub.status).toBe(200);
      expect(bWithASub.body).toEqual([]);

      const bWithABackupLoc = await request(app)
        .get(`/api/v1/inventory/backup?backupLocationId=${locAPantry.id}`)
        .set('Authorization', `Bearer ${tokenB}`);
      expect(bWithABackupLoc.status).toBe(200);
      expect(bWithABackupLoc.body).toEqual([]);

      // 6. Invalid filter query parameters return 400 BAD_REQUEST
      const badUuidRes = await request(app)
        .get('/api/v1/supplies?primaryLocationId=bad-uuid')
        .set('Authorization', `Bearer ${tokenA}`);
      expect(badUuidRes.status).toBe(400);
      expect(badUuidRes.body.error.code).toBe('BAD_REQUEST');

      const badOutOfStockRes = await request(app)
        .get('/api/v1/supplies?outOfStock=invalid')
        .set('Authorization', `Bearer ${tokenA}`);
      expect(badOutOfStockRes.status).toBe(400);
      expect(badOutOfStockRes.body.error.code).toBe('BAD_REQUEST');

      const badBackupUuidRes = await request(app)
        .get('/api/v1/inventory/backup?backupLocationId=bad-uuid')
        .set('Authorization', `Bearer ${tokenA}`);
      expect(badBackupUuidRes.status).toBe(400);
      expect(badBackupUuidRes.body.error.code).toBe('BAD_REQUEST');
    });
  },
);
