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
import * as databaseModule from '../../src/persistence/database.js';
import type { Database } from '../../src/persistence/database.js';
import { migrate } from '../../src/persistence/migrations.js';
import { errorHandler } from '../../src/shared/errors.js';
import { createLocation, listLocations } from '../../src/storage/index.js';
import { createStorageRouter } from '../../src/storage/routes.js';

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
  unit: 'g' | 'kg' | 'l' | 'pack' | 'bottle';
};

type InMemoryAssignment = {
  id: string;
  userId: string;
  supplyId: string;
  role: 'primary' | 'backup';
  locationId: string;
  subsectionId: string;
  quantity: string;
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
    [...state.supplies.entries()].map(([id, row]) => [id, { ...row }]),
  ),
  assignments: new Map(
    [...state.assignments.entries()].map(([id, row]) => [
      id,
      { ...row, updatedAt: new Date(row.updatedAt) },
    ]),
  ),
});

const createInMemoryStorageEnvironment = () => {
  let clockMs = Date.UTC(2026, 11, 1, 10, 0, 0);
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

  const executeQuery = async <T extends QueryResultRow>(
    state: InMemoryState,
    sql: string,
    values: unknown[] = [],
  ): Promise<QueryResult<T>> => {
    const normalized = sql.replace(/\s+/g, ' ').trim();

    if (
      normalized.startsWith(
        'SELECT l.id, l.name, l.created_at, l.updated_at, s.id AS subsection_id',
      )
    ) {
      const userId = String(values[0]);
      const ownedLocations = [...state.locations.values()]
        .filter((location) => location.userId === userId)
        .sort(
          (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
        );

      const rows: Record<string, unknown>[] = [];
      for (const location of ownedLocations) {
        const subs = [...state.subsections.values()]
          .filter(
            (sub) => sub.locationId === location.id && sub.userId === userId,
          )
          .sort(
            (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
          );

        if (subs.length === 0) {
          rows.push({
            id: location.id,
            name: location.name,
            created_at: location.createdAt,
            updated_at: location.updatedAt,
            subsection_id: null,
            subsection_location_id: null,
            subsection_name: null,
            subsection_created_at: null,
            subsection_updated_at: null,
          });
        } else {
          for (const sub of subs) {
            rows.push({
              id: location.id,
              name: location.name,
              created_at: location.createdAt,
              updated_at: location.updatedAt,
              subsection_id: sub.id,
              subsection_location_id: sub.locationId,
              subsection_name: sub.name,
              subsection_created_at: sub.createdAt,
              subsection_updated_at: sub.updatedAt,
            });
          }
        }
      }
      return {
        rows: rows as unknown as T[],
        rowCount: rows.length,
      } as QueryResult<T>;
    }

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
        'UPDATE storage_locations SET name = $1, updated_at = NOW() WHERE id = $2 AND user_id = $3',
      )
    ) {
      const name = String(values[0]);
      const locationId = String(values[1]);
      const userId = String(values[2]);
      const existing = state.locations.get(locationId);
      if (!existing || existing.userId !== userId) {
        return { rows: [], rowCount: 0 } as unknown as QueryResult<T>;
      }
      existing.name = name;
      existing.updatedAt = nextDate();
      return {
        rows: [
          {
            id: existing.id,
            name: existing.name,
            created_at: existing.createdAt,
            updated_at: existing.updatedAt,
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
        'UPDATE storage_subsections SET name = $1, updated_at = NOW() WHERE id = $2 AND user_id = $3',
      )
    ) {
      const name = String(values[0]);
      const subsectionId = String(values[1]);
      const userId = String(values[2]);
      const existing = state.subsections.get(subsectionId);
      if (!existing || existing.userId !== userId) {
        return { rows: [], rowCount: 0 } as unknown as QueryResult<T>;
      }
      existing.name = name;
      existing.updatedAt = nextDate();
      return {
        rows: [
          {
            id: existing.id,
            location_id: existing.locationId,
            name: existing.name,
            created_at: existing.createdAt,
            updated_at: existing.updatedAt,
          } as unknown as T,
        ],
        rowCount: 1,
      } as QueryResult<T>;
    }

    if (
      normalized.startsWith(
        'SELECT id FROM storage_locations WHERE id = $1 AND user_id = $2',
      )
    ) {
      const locationId = String(values[0]);
      const userId = String(values[1]);
      const existing = state.locations.get(locationId);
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
        'SELECT id FROM storage_subsections WHERE id = $1 AND user_id = $2',
      )
    ) {
      const subsectionId = String(values[0]);
      const userId = String(values[1]);
      const existing = state.subsections.get(subsectionId);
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
        'SELECT a.id, a.supply_id, s.name AS supply_name, a.role',
      )
    ) {
      const userId = String(values[0]);
      const targetId = String(values[1]);
      const filterByLocation = normalized.includes('a.location_id = $2');

      const matched = [...state.assignments.values()]
        .filter((assignment) => {
          if (assignment.userId !== userId) return false;
          return filterByLocation
            ? assignment.locationId === targetId
            : assignment.subsectionId === targetId;
        })
        .map((assignment) => {
          const supply = state.supplies.get(assignment.supplyId);
          if (!supply || supply.userId !== userId) {
            throw new Error('Invariant violation in test fixture');
          }
          return {
            id: assignment.id,
            supply_id: assignment.supplyId,
            supply_name: supply.name,
            role: assignment.role,
            location_id: assignment.locationId,
            subsection_id: assignment.subsectionId,
            quantity: assignment.quantity,
          };
        })
        .sort(
          (a, b) =>
            a.supply_name.localeCompare(b.supply_name) ||
            a.role.localeCompare(b.role),
        );

      return {
        rows: matched as unknown as T[],
        rowCount: matched.length,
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
      normalized.startsWith('UPDATE supply_assignments SET location_id = $1')
    ) {
      const locationId = String(values[0]);
      const subsectionId = String(values[1]);
      const assignmentId = String(values[2]);
      const userId = String(values[3]);
      const assignment = state.assignments.get(assignmentId);
      if (!assignment || assignment.userId !== userId) {
        return { rows: [], rowCount: 0 } as unknown as QueryResult<T>;
      }
      const targetSub = state.subsections.get(subsectionId);
      if (
        !targetSub ||
        targetSub.locationId !== locationId ||
        targetSub.userId !== userId
      ) {
        const fkError = new Error('Foreign key violation') as Error & {
          code: string;
        };
        fkError.code = '23503';
        throw fkError;
      }
      assignment.locationId = locationId;
      assignment.subsectionId = subsectionId;
      assignment.updatedAt = nextDate();
      return { rows: [], rowCount: 1 } as unknown as QueryResult<T>;
    }

    if (normalized.startsWith('SELECT p.supply_id FROM supply_assignments p')) {
      const userId = String(values[0]);
      const supplyIds = new Set((values[1] as string[]) ?? []);
      const primaryBySupply = new Map<string, InMemoryAssignment>();
      const backupBySupply = new Map<string, InMemoryAssignment>();

      for (const assignment of state.assignments.values()) {
        if (
          assignment.userId !== userId ||
          !supplyIds.has(assignment.supplyId)
        ) {
          continue;
        }
        if (assignment.role === 'primary') {
          primaryBySupply.set(assignment.supplyId, assignment);
        } else {
          backupBySupply.set(assignment.supplyId, assignment);
        }
      }

      for (const [supplyId, primary] of primaryBySupply.entries()) {
        const backup = backupBySupply.get(supplyId);
        if (
          backup &&
          backup.locationId === primary.locationId &&
          backup.subsectionId === primary.subsectionId
        ) {
          return {
            rows: [{ supply_id: supplyId } as unknown as T],
            rowCount: 1,
          } as QueryResult<T>;
        }
      }

      return { rows: [], rowCount: 0 } as unknown as QueryResult<T>;
    }

    if (
      normalized.startsWith(
        'DELETE FROM storage_subsections WHERE location_id = $1 AND user_id = $2',
      )
    ) {
      const locationId = String(values[0]);
      const userId = String(values[1]);
      for (const assignment of state.assignments.values()) {
        if (assignment.locationId === locationId) {
          const fkError = new Error('Foreign key violation') as Error & {
            code: string;
          };
          fkError.code = '23503';
          throw fkError;
        }
      }
      let deletedCount = 0;
      for (const [subId, sub] of state.subsections.entries()) {
        if (sub.locationId === locationId && sub.userId === userId) {
          state.subsections.delete(subId);
          deletedCount += 1;
        }
      }
      return { rows: [], rowCount: deletedCount } as unknown as QueryResult<T>;
    }

    if (
      normalized.startsWith(
        'DELETE FROM storage_locations WHERE id = $1 AND user_id = $2',
      )
    ) {
      const locationId = String(values[0]);
      const userId = String(values[1]);
      const existing = state.locations.get(locationId);
      if (!existing || existing.userId !== userId) {
        return { rows: [], rowCount: 0 } as unknown as QueryResult<T>;
      }
      for (const sub of state.subsections.values()) {
        if (sub.locationId === locationId) {
          const fkError = new Error('Foreign key violation') as Error & {
            code: string;
          };
          fkError.code = '23503';
          throw fkError;
        }
      }
      state.locations.delete(locationId);
      return { rows: [], rowCount: 1 } as unknown as QueryResult<T>;
    }

    if (
      normalized.startsWith(
        'DELETE FROM storage_subsections WHERE id = $1 AND user_id = $2',
      )
    ) {
      const subsectionId = String(values[0]);
      const userId = String(values[1]);
      const existing = state.subsections.get(subsectionId);
      if (!existing || existing.userId !== userId) {
        return { rows: [], rowCount: 0 } as unknown as QueryResult<T>;
      }
      for (const assignment of state.assignments.values()) {
        if (assignment.subsectionId === subsectionId) {
          const fkError = new Error('Foreign key violation') as Error & {
            code: string;
          };
          fkError.code = '23503';
          throw fkError;
        }
      }
      state.subsections.delete(subsectionId);
      return { rows: [], rowCount: 1 } as unknown as QueryResult<T>;
    }

    throw new Error(`Unhandled query in fake storage DB: ${normalized}`);
  };

  let transactionRollbacks = 0;

  const db: Database = {
    query: <T extends QueryResultRow>(text: string, values?: unknown[]) =>
      executeQuery<T>(committed, text, values),
    transaction: async <T>(work: (client: PoolClient) => Promise<T>) => {
      const draft = cloneState(committed);
      const client = {
        query: <R extends QueryResultRow>(text: string, values?: unknown[]) =>
          executeQuery<R>(draft, text, values),
      } as unknown as PoolClient;

      try {
        const result = await work(client);
        committed = draft;
        return result;
      } catch (error) {
        transactionRollbacks += 1;
        throw error;
      }
    },
  };

  const seedSupplyWithAssignments = (input: {
    userId: string;
    name: string;
    unit?: 'g' | 'kg' | 'l' | 'pack' | 'bottle';
    primary: { locationId: string; subsectionId: string; quantity: string };
    backup?: { locationId: string; subsectionId: string; quantity: string };
  }) => {
    const supplyId = randomUUID();
    committed.supplies.set(supplyId, {
      id: supplyId,
      userId: input.userId,
      name: input.name,
      unit: input.unit ?? 'g',
    });

    const primaryAssignmentId = randomUUID();
    committed.assignments.set(primaryAssignmentId, {
      id: primaryAssignmentId,
      userId: input.userId,
      supplyId,
      role: 'primary',
      locationId: input.primary.locationId,
      subsectionId: input.primary.subsectionId,
      quantity: input.primary.quantity,
      updatedAt: nextDate(),
    });

    let backupAssignmentId: string | undefined;
    if (input.backup) {
      backupAssignmentId = randomUUID();
      committed.assignments.set(backupAssignmentId, {
        id: backupAssignmentId,
        userId: input.userId,
        supplyId,
        role: 'backup',
        locationId: input.backup.locationId,
        subsectionId: input.backup.subsectionId,
        quantity: input.backup.quantity,
        updatedAt: nextDate(),
      });
    }

    return { supplyId, primaryAssignmentId, backupAssignmentId };
  };

  return {
    db,
    getState: () => committed,
    getRollbackCount: () => transactionRollbacks,
    seedSupplyWithAssignments,
  };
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

describe('Storage module (BE-4): tenant-scoped locations, subsections & reassignments', () => {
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

  const mountAppWithStorageEnv = () => {
    const env = createInMemoryStorageEnvironment();
    vi.spyOn(databaseModule.database, 'query').mockImplementation(env.db.query);
    vi.spyOn(databaseModule.database, 'transaction').mockImplementation(
      env.db.transaction,
    );
    const app = createApp();
    return { app, env };
  };

  it('rejects unauthenticated requests across all storage endpoints and asserts valid userId in service/router', async () => {
    const { app, env } = mountAppWithStorageEnv();
    const someId = randomUUID();

    const endpoints = [
      request(app).get('/api/v1/locations'),
      request(app).post('/api/v1/locations').send({ name: 'Kitchen' }),
      request(app)
        .patch(`/api/v1/locations/${someId}`)
        .send({ name: 'Renamed' }),
      request(app)
        .post(`/api/v1/locations/${someId}/delete`)
        .send({ reassignments: [] }),
      request(app)
        .post(`/api/v1/locations/${someId}/subsections`)
        .send({ name: 'Shelf' }),
      request(app)
        .patch(`/api/v1/subsections/${someId}`)
        .send({ name: 'Shelf 2' }),
      request(app)
        .post(`/api/v1/subsections/${someId}/delete`)
        .send({ reassignments: [] }),
    ];

    for (const req of endpoints) {
      const res = await req;
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    }

    // Direct router mounted without requireAuth still fails closed with 401
    const bareApp = express();
    bareApp.use(express.json());
    bareApp.use('/api/v1', createStorageRouter({ db: env.db }));
    bareApp.use(errorHandler);

    const bareRes = await request(bareApp).get('/api/v1/locations');
    expect(bareRes.status).toBe(401);
    expect(bareRes.body.error.code).toBe('UNAUTHORIZED');

    // Direct service calls reject invalid userId strings
    await expect(listLocations('not-a-uuid', { db: env.db })).rejects.toEqual(
      expect.objectContaining({ statusCode: 401, code: 'UNAUTHORIZED' }),
    );
    await expect(createLocation('', 'Kitchen', { db: env.db })).rejects.toEqual(
      expect.objectContaining({ statusCode: 401, code: 'UNAUTHORIZED' }),
    );
  });

  it('returns [] for newly created user accounts and isolates identically named locations and subsections per user', async () => {
    const { app } = mountAppWithStorageEnv();

    // Brand-new account C starts with an empty storage hierarchy
    const emptyRes = await request(app)
      .get('/api/v1/locations')
      .set('Authorization', `Bearer ${tokenC}`);
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.body).toEqual([]);

    // User A creates "Kitchen" and "Pantry" (also verifying body/query userId injection is ignored)
    const locAKitchenRes = await request(app)
      .post('/api/v1/locations')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ name: 'Kitchen', userId: userBId });
    expect(locAKitchenRes.status).toBe(201);
    expect(locAKitchenRes.body).toMatchObject({
      name: 'Kitchen',
      subsections: [],
    });
    const locAKitchenId: string = locAKitchenRes.body.id;

    const locAPantryRes = await request(app)
      .post('/api/v1/locations')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ name: 'Cabinet' });
    expect(locAPantryRes.status).toBe(201);
    const locACabinetId: string = locAPantryRes.body.id;

    // User B creates "Kitchen" with the exact same name
    const locBKitchenRes = await request(app)
      .post('/api/v1/locations')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ name: 'Kitchen' });
    expect(locBKitchenRes.status).toBe(201);
    const locBKitchenId: string = locBKitchenRes.body.id;
    expect(locBKitchenId).not.toBe(locAKitchenId);

    // Both users create subsections named "Top Shelf" under their own "Kitchen"
    const subATopShelfRes = await request(app)
      .post(`/api/v1/locations/${locAKitchenId}/subsections`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ name: 'Top Shelf' });
    expect(subATopShelfRes.status).toBe(201);
    expect(subATopShelfRes.body).toMatchObject({
      locationId: locAKitchenId,
      name: 'Top Shelf',
    });

    const subBTopShelfRes = await request(app)
      .post(`/api/v1/locations/${locBKitchenId}/subsections`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ name: 'Top Shelf' });
    expect(subBTopShelfRes.status).toBe(201);
    expect(subBTopShelfRes.body).toMatchObject({
      locationId: locBKitchenId,
      name: 'Top Shelf',
    });

    // User A sees only User A's sorted hierarchy (even if query ?userId=userBId is passed)
    const listARes = await request(app)
      .get(`/api/v1/locations?userId=${userBId}`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(listARes.status).toBe(200);
    expect(listARes.body).toEqual([
      expect.objectContaining({
        id: locACabinetId,
        name: 'Cabinet',
        subsections: [],
      }),
      expect.objectContaining({
        id: locAKitchenId,
        name: 'Kitchen',
        subsections: [
          expect.objectContaining({
            id: subATopShelfRes.body.id,
            locationId: locAKitchenId,
            name: 'Top Shelf',
          }),
        ],
      }),
    ]);

    // User B sees only User B's hierarchy
    const listBRes = await request(app)
      .get('/api/v1/locations')
      .set('Authorization', `Bearer ${tokenB}`);
    expect(listBRes.status).toBe(200);
    expect(listBRes.body).toEqual([
      expect.objectContaining({
        id: locBKitchenId,
        name: 'Kitchen',
        subsections: [
          expect.objectContaining({
            id: subBTopShelfRes.body.id,
            locationId: locBKitchenId,
            name: 'Top Shelf',
          }),
        ],
      }),
    ]);

    // User C still sees []
    const listCRes = await request(app)
      .get('/api/v1/locations')
      .set('Authorization', `Bearer ${tokenC}`);
    expect(listCRes.status).toBe(200);
    expect(listCRes.body).toEqual([]);

    // User A renames location and subsection; User B's "Kitchen" / "Top Shelf" remain unchanged
    const renameLocARes = await request(app)
      .patch(`/api/v1/locations/${locAKitchenId}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ name: 'Main Kitchen' });
    expect(renameLocARes.status).toBe(200);
    expect(renameLocARes.body.name).toBe('Main Kitchen');

    const renameSubARes = await request(app)
      .patch(`/api/v1/subsections/${subATopShelfRes.body.id}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ name: 'Upper Shelf', locationId: locACabinetId });
    expect(renameSubARes.status).toBe(200);
    expect(renameSubARes.body).toMatchObject({
      id: subATopShelfRes.body.id,
      locationId: locAKitchenId, // parent location cannot be changed
      name: 'Upper Shelf',
    });

    const listBVerify = await request(app)
      .get('/api/v1/locations')
      .set('Authorization', `Bearer ${tokenB}`);
    expect(listBVerify.body[0].name).toBe('Kitchen');
    expect(listBVerify.body[0].subsections[0].name).toBe('Top Shelf');
  });

  it('returns 404 NOT_FOUND (identical to random non-existent UUID, never 409) when renaming, adding a subsection under, or deleting another user location or subsection', async () => {
    const { app, env } = mountAppWithStorageEnv();

    // User A sets up a location + subsection populated with supplies
    const locARes = await request(app)
      .post('/api/v1/locations')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ name: 'Pantry' });
    const locAId: string = locARes.body.id;

    const subARes = await request(app)
      .post(`/api/v1/locations/${locAId}/subsections`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ name: 'Jar Rack' });
    const subAId: string = subARes.body.id;

    const seededA = env.seedSupplyWithAssignments({
      userId: userAId,
      name: 'Rolled Oats',
      primary: { locationId: locAId, subsectionId: subAId, quantity: '500' },
    });

    // User B sets up their own replacement candidate location + subsection
    const locBRes = await request(app)
      .post('/api/v1/locations')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ name: 'Closet' });
    const locBId: string = locBRes.body.id;
    const subBRes = await request(app)
      .post(`/api/v1/locations/${locBId}/subsections`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ name: 'Bin 1' });
    const subBId: string = subBRes.body.id;

    const nonExistentId = randomUUID();

    // 1. PATCH /locations/:id -> 404 identical to non-existent UUID
    const foreignRenameLoc = await request(app)
      .patch(`/api/v1/locations/${locAId}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ name: 'Tampered' });
    const missingRenameLoc = await request(app)
      .patch(`/api/v1/locations/${nonExistentId}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ name: 'Tampered' });
    expect(foreignRenameLoc.status).toBe(404);
    expect(foreignRenameLoc.body).toEqual(missingRenameLoc.body);
    expect(foreignRenameLoc.body.error.code).toBe('NOT_FOUND');

    // 2. POST /locations/:id/subsections -> 404 identical to non-existent UUID
    const foreignAddSub = await request(app)
      .post(`/api/v1/locations/${locAId}/subsections`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ name: 'Intruder Shelf' });
    const missingAddSub = await request(app)
      .post(`/api/v1/locations/${nonExistentId}/subsections`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ name: 'Intruder Shelf' });
    expect(foreignAddSub.status).toBe(404);
    expect(foreignAddSub.body).toEqual(missingAddSub.body);

    // 3. PATCH /subsections/:id -> 404 identical to non-existent UUID
    const foreignRenameSub = await request(app)
      .patch(`/api/v1/subsections/${subAId}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ name: 'Tampered Sub' });
    const missingRenameSub = await request(app)
      .patch(`/api/v1/subsections/${nonExistentId}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ name: 'Tampered Sub' });
    expect(foreignRenameSub.status).toBe(404);
    expect(foreignRenameSub.body).toEqual(missingRenameSub.body);

    // 4. POST /locations/:id/delete -> 404 (never 409 even though locAId has supplies!)
    for (const reassignments of [
      [],
      [
        {
          assignmentId: seededA.primaryAssignmentId,
          replacementLocationId: locBId,
          replacementSubsectionId: subBId,
        },
      ],
    ]) {
      const foreignDeleteLoc = await request(app)
        .post(`/api/v1/locations/${locAId}/delete`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ reassignments });
      const missingDeleteLoc = await request(app)
        .post(`/api/v1/locations/${nonExistentId}/delete`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ reassignments });

      expect(foreignDeleteLoc.status).toBe(404);
      expect(foreignDeleteLoc.body).toEqual(missingDeleteLoc.body);
      expect(foreignDeleteLoc.body.error.code).toBe('NOT_FOUND');
      expect(foreignDeleteLoc.body.error.details).toEqual({});
    }

    // 5. POST /subsections/:id/delete -> 404 (never 409 even though subAId has supplies!)
    for (const reassignments of [
      [],
      [
        {
          assignmentId: seededA.primaryAssignmentId,
          replacementLocationId: locBId,
          replacementSubsectionId: subBId,
        },
      ],
    ]) {
      const foreignDeleteSub = await request(app)
        .post(`/api/v1/subsections/${subAId}/delete`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ reassignments });
      const missingDeleteSub = await request(app)
        .post(`/api/v1/subsections/${nonExistentId}/delete`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ reassignments });

      expect(foreignDeleteSub.status).toBe(404);
      expect(foreignDeleteSub.body).toEqual(missingDeleteSub.body);
      expect(foreignDeleteSub.body.error.code).toBe('NOT_FOUND');
      expect(foreignDeleteSub.body.error.details).toEqual({});
    }

    // Verify User A's location, subsection, and supply assignment were untouched
    expect(env.getState().locations.get(locAId)?.name).toBe('Pantry');
    expect(env.getState().subsections.get(subAId)?.name).toBe('Jar Rack');
    expect(
      env.getState().assignments.get(seededA.primaryAssignmentId),
    ).toMatchObject({
      locationId: locAId,
      subsectionId: subAId,
      quantity: '500',
    });
  });

  it('enforces 409 CONFLICT for incomplete/extra/duplicate reassignments and rolls back atomically with 400 BAD_REQUEST on foreign, deleted, mismatched, or colliding replacement targets', async () => {
    const { app, env } = mountAppWithStorageEnv();

    // User A creates Location 1 (Sub 1A, Sub 1B) and Location 2 (Sub 2A, Sub 2B)
    const loc1Id: string = (
      await request(app)
        .post('/api/v1/locations')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ name: 'Kitchen' })
    ).body.id;
    const sub1AId: string = (
      await request(app)
        .post(`/api/v1/locations/${loc1Id}/subsections`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ name: 'Shelf 1A' })
    ).body.id;
    const sub1BId: string = (
      await request(app)
        .post(`/api/v1/locations/${loc1Id}/subsections`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ name: 'Shelf 1B' })
    ).body.id;

    const loc2Id: string = (
      await request(app)
        .post('/api/v1/locations')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ name: 'Store Room' })
    ).body.id;
    const sub2AId: string = (
      await request(app)
        .post(`/api/v1/locations/${loc2Id}/subsections`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ name: 'Rack 2A' })
    ).body.id;

    // User B creates Location B1 (Sub B1)
    const locB1Id: string = (
      await request(app)
        .post('/api/v1/locations')
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ name: 'User B Pantry' })
    ).body.id;
    const subB1Id: string = (
      await request(app)
        .post(`/api/v1/locations/${locB1Id}/subsections`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ name: 'User B Shelf' })
    ).body.id;

    // Seed two supplies for User A under loc1Id (and backup for Oats on loc2Id/sub2AId)
    const dishSoap = env.seedSupplyWithAssignments({
      userId: userAId,
      name: 'Dish Soap',
      unit: 'bottle',
      primary: { locationId: loc1Id, subsectionId: sub1AId, quantity: '2' },
    });
    const oats = env.seedSupplyWithAssignments({
      userId: userAId,
      name: 'Oats',
      unit: 'g',
      primary: { locationId: loc1Id, subsectionId: sub1BId, quantity: '400' },
      backup: { locationId: loc2Id, subsectionId: sub2AId, quantity: '1000' },
    });

    // Also seed a supply for User B so we can test passing foreign assignmentId
    const userBSupply = env.seedSupplyWithAssignments({
      userId: userBId,
      name: 'Oats',
      unit: 'g',
      primary: { locationId: locB1Id, subsectionId: subB1Id, quantity: '750' },
    });

    // 1. Empty reassignments -> 409 CONFLICT with affectedAssignments for User A only
    const incompleteRes = await request(app)
      .post(`/api/v1/locations/${loc1Id}/delete`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ reassignments: [] });

    expect(incompleteRes.status).toBe(409);
    expect(incompleteRes.body).toEqual({
      error: {
        code: 'CONFLICT',
        message: 'Every affected assignment requires exactly one replacement.',
        details: {
          affectedAssignments: [
            {
              assignmentId: dishSoap.primaryAssignmentId,
              supplyId: dishSoap.supplyId,
              supplyName: 'Dish Soap',
              role: 'primary',
              locationId: loc1Id,
              subsectionId: sub1AId,
              quantity: '2',
            },
            {
              assignmentId: oats.primaryAssignmentId,
              supplyId: oats.supplyId,
              supplyName: 'Oats',
              role: 'primary',
              locationId: loc1Id,
              subsectionId: sub1BId,
              quantity: '400',
            },
          ],
        },
      },
    });

    // 2. Extra / foreign assignmentId or duplicate assignmentId -> 409 CONFLICT
    const extraRes = await request(app)
      .post(`/api/v1/locations/${loc1Id}/delete`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        reassignments: [
          {
            assignmentId: dishSoap.primaryAssignmentId,
            replacementLocationId: loc2Id,
            replacementSubsectionId: sub2AId,
          },
          {
            assignmentId: oats.primaryAssignmentId,
            replacementLocationId: loc2Id,
            replacementSubsectionId: sub2AId,
          },
          {
            assignmentId: userBSupply.primaryAssignmentId,
            replacementLocationId: loc2Id,
            replacementSubsectionId: sub2AId,
          },
        ],
      });
    expect(extraRes.status).toBe(409);
    expect(extraRes.body.error.code).toBe('CONFLICT');

    // Add a second subsection on loc2Id so valid distinct reassignment is also possible
    const sub2BId: string = (
      await request(app)
        .post(`/api/v1/locations/${loc2Id}/subsections`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ name: 'Rack 2B' })
    ).body.id;

    const rollbacksBefore400 = env.getRollbackCount();

    // 3. Multi-assignment batch where 1st assignment is valid (dishSoap -> loc2/sub2B)
    //    and 2nd assignment targets User B's location/subsection -> 400 BAD_REQUEST + atomic rollback!
    const crossTenantTargetRes = await request(app)
      .post(`/api/v1/locations/${loc1Id}/delete`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        reassignments: [
          {
            assignmentId: dishSoap.primaryAssignmentId,
            replacementLocationId: loc2Id,
            replacementSubsectionId: sub2BId,
          },
          {
            assignmentId: oats.primaryAssignmentId,
            replacementLocationId: locB1Id,
            replacementSubsectionId: subB1Id,
          },
        ],
      });
    expect(crossTenantTargetRes.status).toBe(400);
    expect(crossTenantTargetRes.body.error.code).toBe('BAD_REQUEST');
    expect(env.getRollbackCount()).toBe(rollbacksBefore400 + 1);

    // Verify 1st assignment (dishSoap) was rolled back to (loc1Id, sub1AId) and loc1Id still exists
    expect(
      env.getState().assignments.get(dishSoap.primaryAssignmentId),
    ).toMatchObject({
      locationId: loc1Id,
      subsectionId: sub1AId,
    });
    expect(env.getState().locations.has(loc1Id)).toBe(true);

    // 4. Reassigning to the location being deleted -> 400 BAD_REQUEST + rollback
    const selfLocationRes = await request(app)
      .post(`/api/v1/locations/${loc1Id}/delete`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        reassignments: [
          {
            assignmentId: dishSoap.primaryAssignmentId,
            replacementLocationId: loc1Id,
            replacementSubsectionId: sub1BId,
          },
          {
            assignmentId: oats.primaryAssignmentId,
            replacementLocationId: loc2Id,
            replacementSubsectionId: sub2BId,
          },
        ],
      });
    expect(selfLocationRes.status).toBe(400);
    expect(selfLocationRes.body.error.code).toBe('BAD_REQUEST');

    // 5. Reassigning to a subsection under the deleted location paired with loc2Id -> 400 BAD_REQUEST
    const mismatchedSubRes = await request(app)
      .post(`/api/v1/locations/${loc1Id}/delete`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        reassignments: [
          {
            assignmentId: dishSoap.primaryAssignmentId,
            replacementLocationId: loc2Id,
            replacementSubsectionId: sub1BId,
          },
          {
            assignmentId: oats.primaryAssignmentId,
            replacementLocationId: loc2Id,
            replacementSubsectionId: sub2BId,
          },
        ],
      });
    expect(mismatchedSubRes.status).toBe(400);
    expect(mismatchedSubRes.body.error.code).toBe('BAD_REQUEST');

    // 6. Reassigning Oats primary onto Oats backup's (loc2Id, sub2AId) -> 400 BAD_REQUEST + rollback
    const collidingRolesRes = await request(app)
      .post(`/api/v1/locations/${loc1Id}/delete`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        reassignments: [
          {
            assignmentId: dishSoap.primaryAssignmentId,
            replacementLocationId: loc2Id,
            replacementSubsectionId: sub2BId,
          },
          {
            assignmentId: oats.primaryAssignmentId,
            replacementLocationId: loc2Id,
            replacementSubsectionId: sub2AId,
          },
        ],
      });
    expect(collidingRolesRes.status).toBe(400);
    expect(collidingRolesRes.body.error.code).toBe('BAD_REQUEST');
    expect(
      env.getState().assignments.get(dishSoap.primaryAssignmentId)?.locationId,
    ).toBe(loc1Id);
    expect(env.getState().locations.has(loc1Id)).toBe(true);
  });

  it('atomically reassigns affected supplies and deletes owned subsections and locations (204) without affecting other users', async () => {
    const { app, env } = mountAppWithStorageEnv();

    // User A creates Kitchen (Shelf 1, Shelf 2) and Garage (Bin A)
    const kitchenId: string = (
      await request(app)
        .post('/api/v1/locations')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ name: 'Kitchen' })
    ).body.id;
    const shelf1Id: string = (
      await request(app)
        .post(`/api/v1/locations/${kitchenId}/subsections`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ name: 'Shelf 1' })
    ).body.id;
    const shelf2Id: string = (
      await request(app)
        .post(`/api/v1/locations/${kitchenId}/subsections`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ name: 'Shelf 2' })
    ).body.id;

    const garageId: string = (
      await request(app)
        .post('/api/v1/locations')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ name: 'Garage' })
    ).body.id;
    const binAId: string = (
      await request(app)
        .post(`/api/v1/locations/${garageId}/subsections`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ name: 'Bin A' })
    ).body.id;

    // User B creates Kitchen (Shelf 1) with a supply
    const userBKitchenId: string = (
      await request(app)
        .post('/api/v1/locations')
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ name: 'Kitchen' })
    ).body.id;
    const userBShelf1Id: string = (
      await request(app)
        .post(`/api/v1/locations/${userBKitchenId}/subsections`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ name: 'Shelf 1' })
    ).body.id;
    const userBSupply = env.seedSupplyWithAssignments({
      userId: userBId,
      name: 'Rice',
      unit: 'kg',
      primary: {
        locationId: userBKitchenId,
        subsectionId: userBShelf1Id,
        quantity: '5',
      },
    });

    // Seed User A supplies across Shelf 1 and Shelf 2
    const riceA = env.seedSupplyWithAssignments({
      userId: userAId,
      name: 'Basmati Rice',
      unit: 'kg',
      primary: { locationId: kitchenId, subsectionId: shelf1Id, quantity: '3' },
      backup: { locationId: garageId, subsectionId: binAId, quantity: '10' },
    });

    // Step 1: Delete subsection Shelf 1, reassigning Rice primary to sibling Shelf 2
    const deleteSubRes = await request(app)
      .post(`/api/v1/subsections/${shelf1Id}/delete`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        reassignments: [
          {
            assignmentId: riceA.primaryAssignmentId,
            replacementLocationId: kitchenId,
            replacementSubsectionId: shelf2Id,
          },
        ],
      });
    expect(deleteSubRes.status).toBe(204);
    expect(env.getState().subsections.has(shelf1Id)).toBe(false);
    expect(
      env.getState().assignments.get(riceA.primaryAssignmentId),
    ).toMatchObject({
      locationId: kitchenId,
      subsectionId: shelf2Id,
      quantity: '3',
    });

    // Step 2: Add Bin B under Garage, then delete Kitchen, reassigning Rice primary to Garage / Bin B
    const binBId: string = (
      await request(app)
        .post(`/api/v1/locations/${garageId}/subsections`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ name: 'Bin B' })
    ).body.id;

    const deleteLocRes = await request(app)
      .post(`/api/v1/locations/${kitchenId}/delete`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        reassignments: [
          {
            assignmentId: riceA.primaryAssignmentId,
            replacementLocationId: garageId,
            replacementSubsectionId: binBId,
          },
        ],
      });
    expect(deleteLocRes.status).toBe(204);
    expect(env.getState().locations.has(kitchenId)).toBe(false);
    expect(env.getState().subsections.has(shelf2Id)).toBe(false);
    expect(
      env.getState().assignments.get(riceA.primaryAssignmentId),
    ).toMatchObject({
      locationId: garageId,
      subsectionId: binBId,
      quantity: '3',
    });

    // User B's Kitchen, Shelf 1, and Rice assignment remain completely intact
    expect(env.getState().locations.has(userBKitchenId)).toBe(true);
    expect(env.getState().subsections.has(userBShelf1Id)).toBe(true);
    expect(
      env.getState().assignments.get(userBSupply.primaryAssignmentId),
    ).toMatchObject({
      locationId: userBKitchenId,
      subsectionId: userBShelf1Id,
      quantity: '5',
    });
  });

  it.each([
    {
      label: 'missing reassignments array',
      method: 'post' as const,
      path: `/api/v1/locations/${randomUUID()}/delete`,
      body: {},
    },
    {
      label: 'non-object reassignment item',
      method: 'post' as const,
      path: `/api/v1/locations/${randomUUID()}/delete`,
      body: { reassignments: ['invalid'] },
    },
    {
      label: 'invalid UUID in reassignment.assignmentId',
      method: 'post' as const,
      path: `/api/v1/subsections/${randomUUID()}/delete`,
      body: {
        reassignments: [
          {
            assignmentId: 'bad-id',
            replacementLocationId: randomUUID(),
            replacementSubsectionId: randomUUID(),
          },
        ],
      },
    },
    {
      label: 'invalid locationId path param on PATCH',
      method: 'patch' as const,
      path: '/api/v1/locations/not-a-uuid',
      body: { name: 'Valid' },
    },
    {
      label: 'empty location name on POST',
      method: 'post' as const,
      path: '/api/v1/locations',
      body: { name: '' },
    },
  ])(
    'validates $label with 400 BAD_REQUEST',
    async ({ method, path, body }) => {
      const { app } = mountAppWithStorageEnv();
      const client = request(app);
      const res = await client[method](path)
        .set('Authorization', `Bearer ${tokenA}`)
        .send(body);

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('BAD_REQUEST');
    },
  );
});

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const INTEGRATION_SCHEMA = 'storage_be4_it_test';

const withSearchPath = (connectionString: string, schema: string): string => {
  const url = new URL(connectionString);
  url.searchParams.set('options', `-c search_path=${schema},public`);
  return url.toString();
};

describe.skipIf(!testDatabaseUrl)(
  'Storage module (BE-4) PostgreSQL integration',
  () => {
    beforeEach(async () => {
      await databaseModule.closePool();
      process.env.JWT_SECRET = TEST_JWT_SECRET;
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

    it('enforces full PostgreSQL tenant isolation across storage CRUD, cross-tenant 404 non-disclosure, 400 rollback on foreign reassignment, and 204 atomic reassignment deletion', async () => {
      const app = createApp();

      const userAId = await insertUser('+919876543210');
      const userBId = await insertUser('+919876543211');
      const userCId = await insertUser('+919876543212');

      const tokenA = createToken(userAId);
      const tokenB = createToken(userBId);
      const tokenC = createToken(userCId);

      // 1. Newly created user C receives []
      const emptyC = await request(app)
        .get('/api/v1/locations')
        .set('Authorization', `Bearer ${tokenC}`);
      expect(emptyC.status).toBe(200);
      expect(emptyC.body).toEqual([]);

      // 2. User A and User B create identically named locations & subsections
      const locAKitchen = (
        await request(app)
          .post('/api/v1/locations')
          .set('Authorization', `Bearer ${tokenA}`)
          .send({ name: 'Kitchen' })
      ).body;
      const locAPantry = (
        await request(app)
          .post('/api/v1/locations')
          .set('Authorization', `Bearer ${tokenA}`)
          .send({ name: 'Pantry' })
      ).body;
      const subAKitchen1 = (
        await request(app)
          .post(`/api/v1/locations/${locAKitchen.id}/subsections`)
          .set('Authorization', `Bearer ${tokenA}`)
          .send({ name: 'Top Shelf' })
      ).body;
      const subAKitchen2 = (
        await request(app)
          .post(`/api/v1/locations/${locAKitchen.id}/subsections`)
          .set('Authorization', `Bearer ${tokenA}`)
          .send({ name: 'Bottom Shelf' })
      ).body;
      const subAPantry1 = (
        await request(app)
          .post(`/api/v1/locations/${locAPantry.id}/subsections`)
          .set('Authorization', `Bearer ${tokenA}`)
          .send({ name: 'Jar Rack' })
      ).body;

      const locBKitchen = (
        await request(app)
          .post('/api/v1/locations')
          .set('Authorization', `Bearer ${tokenB}`)
          .send({ name: 'Kitchen' })
      ).body;
      const subBKitchen1 = (
        await request(app)
          .post(`/api/v1/locations/${locBKitchen.id}/subsections`)
          .set('Authorization', `Bearer ${tokenB}`)
          .send({ name: 'Top Shelf' })
      ).body;

      // Seed supplies and assignments in PostgreSQL for User A and User B
      const supplyAOatsId = (
        await databaseModule.query<{ id: string }>(
          "INSERT INTO supplies (user_id, name, unit) VALUES ($1, 'Oats', 'g') RETURNING id",
          [userAId],
        )
      ).rows[0]!.id;
      const supplyASoapId = (
        await databaseModule.query<{ id: string }>(
          "INSERT INTO supplies (user_id, name, unit) VALUES ($1, 'Soap', 'pack') RETURNING id",
          [userAId],
        )
      ).rows[0]!.id;

      const assignAOatsPrimaryId = (
        await databaseModule.query<{ id: string }>(
          `INSERT INTO supply_assignments (user_id, supply_id, role, location_id, subsection_id, quantity)
           VALUES ($1, $2, 'primary', $3, $4, 400) RETURNING id`,
          [userAId, supplyAOatsId, locAKitchen.id, subAKitchen1.id],
        )
      ).rows[0]!.id;
      const assignASoapPrimaryId = (
        await databaseModule.query<{ id: string }>(
          `INSERT INTO supply_assignments (user_id, supply_id, role, location_id, subsection_id, quantity)
           VALUES ($1, $2, 'primary', $3, $4, 3) RETURNING id`,
          [userAId, supplyASoapId, locAKitchen.id, subAKitchen2.id],
        )
      ).rows[0]!.id;

      const supplyBOatsId = (
        await databaseModule.query<{ id: string }>(
          "INSERT INTO supplies (user_id, name, unit) VALUES ($1, 'Oats', 'g') RETURNING id",
          [userBId],
        )
      ).rows[0]!.id;
      await databaseModule.query(
        `INSERT INTO supply_assignments (user_id, supply_id, role, location_id, subsection_id, quantity)
         VALUES ($1, $2, 'primary', $3, $4, 900)`,
        [userBId, supplyBOatsId, locBKitchen.id, subBKitchen1.id],
      );

      // Verify GET /locations returns strictly isolated hierarchies
      const listA = await request(app)
        .get('/api/v1/locations')
        .set('Authorization', `Bearer ${tokenA}`);
      expect(listA.status).toBe(200);
      expect(listA.body.map((loc: { id: string }) => loc.id)).toEqual([
        locAKitchen.id,
        locAPantry.id,
      ]);

      const listB = await request(app)
        .get('/api/v1/locations')
        .set('Authorization', `Bearer ${tokenB}`);
      expect(listB.status).toBe(200);
      expect(listB.body.map((loc: { id: string }) => loc.id)).toEqual([
        locBKitchen.id,
      ]);

      // 3. Cross-tenant operations by User B against User A's populated location/subsection return 404 (never 409)
      const randomId = randomUUID();

      const bPatchLocA = await request(app)
        .patch(`/api/v1/locations/${locAKitchen.id}`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ name: 'Hijacked' });
      const bPatchMissingLoc = await request(app)
        .patch(`/api/v1/locations/${randomId}`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ name: 'Hijacked' });
      expect(bPatchLocA.status).toBe(404);
      expect(bPatchLocA.body).toEqual(bPatchMissingLoc.body);

      const bAddSubUnderLocA = await request(app)
        .post(`/api/v1/locations/${locAKitchen.id}/subsections`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ name: 'Shelf X' });
      expect(bAddSubUnderLocA.status).toBe(404);

      const bPatchSubA = await request(app)
        .patch(`/api/v1/subsections/${subAKitchen1.id}`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ name: 'Hijacked Sub' });
      expect(bPatchSubA.status).toBe(404);

      const bDeleteLocA = await request(app)
        .post(`/api/v1/locations/${locAKitchen.id}/delete`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ reassignments: [] });
      const bDeleteMissingLoc = await request(app)
        .post(`/api/v1/locations/${randomId}/delete`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ reassignments: [] });
      expect(bDeleteLocA.status).toBe(404);
      expect(bDeleteLocA.body).toEqual(bDeleteMissingLoc.body);

      const bDeleteSubA = await request(app)
        .post(`/api/v1/subsections/${subAKitchen1.id}/delete`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ reassignments: [] });
      expect(bDeleteSubA.status).toBe(404);

      // 4. User A deleting Kitchen with 1st assignment valid (Pantry/Jar Rack) and 2nd targeting User B's Kitchen/Top Shelf
      //    fails with 400 BAD_REQUEST and rolls back the entire PostgreSQL transaction
      const crossTenantReassignRes = await request(app)
        .post(`/api/v1/locations/${locAKitchen.id}/delete`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          reassignments: [
            {
              assignmentId: assignAOatsPrimaryId,
              replacementLocationId: locAPantry.id,
              replacementSubsectionId: subAPantry1.id,
            },
            {
              assignmentId: assignASoapPrimaryId,
              replacementLocationId: locBKitchen.id,
              replacementSubsectionId: subBKitchen1.id,
            },
          ],
        });
      expect(crossTenantReassignRes.status).toBe(400);
      expect(crossTenantReassignRes.body.error.code).toBe('BAD_REQUEST');

      // Confirm PostgreSQL rolled back assignAOatsPrimaryId to (locAKitchen, subAKitchen1)
      const oatsAfterRollback = await databaseModule.query<{
        location_id: string;
        subsection_id: string;
      }>(
        'SELECT location_id, subsection_id FROM supply_assignments WHERE id = $1',
        [assignAOatsPrimaryId],
      );
      expect(oatsAfterRollback.rows[0]).toEqual({
        location_id: locAKitchen.id,
        subsection_id: subAKitchen1.id,
      });

      // 5. Valid transactional subsection deletion (subAKitchen1 -> subAKitchen2) then location deletion (locAKitchen -> locAPantry)
      const validDeleteSub = await request(app)
        .post(`/api/v1/subsections/${subAKitchen1.id}/delete`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          reassignments: [
            {
              assignmentId: assignAOatsPrimaryId,
              replacementLocationId: locAKitchen.id,
              replacementSubsectionId: subAKitchen2.id,
            },
          ],
        });
      expect(validDeleteSub.status).toBe(204);

      const validDeleteLoc = await request(app)
        .post(`/api/v1/locations/${locAKitchen.id}/delete`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          reassignments: [
            {
              assignmentId: assignAOatsPrimaryId,
              replacementLocationId: locAPantry.id,
              replacementSubsectionId: subAPantry1.id,
            },
            {
              assignmentId: assignASoapPrimaryId,
              replacementLocationId: locAPantry.id,
              replacementSubsectionId: subAPantry1.id,
            },
          ],
        });
      expect(validDeleteLoc.status).toBe(204);

      // Verify User A's assignments now live in Pantry/Jar Rack and Kitchen is gone
      const updatedAssignmentsA = await databaseModule.query<{
        id: string;
        location_id: string;
        subsection_id: string;
      }>(
        'SELECT id, location_id, subsection_id FROM supply_assignments WHERE user_id = $1 ORDER BY id',
        [userAId],
      );
      expect(updatedAssignmentsA.rows).toEqual(
        expect.arrayContaining([
          {
            id: assignAOatsPrimaryId,
            location_id: locAPantry.id,
            subsection_id: subAPantry1.id,
          },
          {
            id: assignASoapPrimaryId,
            location_id: locAPantry.id,
            subsection_id: subAPantry1.id,
          },
        ]),
      );

      const remainingLocsA = await request(app)
        .get('/api/v1/locations')
        .set('Authorization', `Bearer ${tokenA}`);
      expect(remainingLocsA.body).toEqual([
        expect.objectContaining({
          id: locAPantry.id,
          name: 'Pantry',
          subsections: [
            expect.objectContaining({
              id: subAPantry1.id,
              name: 'Jar Rack',
            }),
          ],
        }),
      ]);

      // Verify User B's Kitchen and Oats assignment are still completely intact
      const remainingLocsB = await request(app)
        .get('/api/v1/locations')
        .set('Authorization', `Bearer ${tokenB}`);
      expect(remainingLocsB.body).toHaveLength(1);
      expect(remainingLocsB.body[0].id).toBe(locBKitchen.id);
    });
  },
);
