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
import type { SupplyUnit } from '../../src/shared/validation.js';
import {
  createSupply,
  deleteBackupAssignment,
  deleteSupply,
  getSupply,
  updateBackupQuantity,
  updatePrimaryQuantity,
  updateSupply,
} from '../../src/supplies/index.js';
import { createSuppliesRouter } from '../../src/supplies/routes.js';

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

const createUniqueViolation = (constraint: string): Error => {
  const err = new Error(
    `duplicate key value violates "${constraint}"`,
  ) as Error & {
    code: string;
    constraint: string;
  };
  err.code = '23505';
  err.constraint = constraint;
  return err;
};

const createForeignKeyViolation = (constraint: string): Error => {
  const err = new Error(`foreign key violation "${constraint}"`) as Error & {
    code: string;
    constraint: string;
  };
  err.code = '23503';
  err.constraint = constraint;
  return err;
};

const createInMemorySuppliesEnvironment = () => {
  let clockMs = Date.UTC(2026, 11, 1, 12, 0, 0);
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

  const assertSupplyNameUnique = (
    state: InMemoryState,
    userId: string,
    name: string,
    excludeSupplyId?: string,
  ): void => {
    const targetLower = name.toLowerCase();
    for (const existing of state.supplies.values()) {
      if (
        existing.userId === userId &&
        existing.id !== excludeSupplyId &&
        existing.name.toLowerCase() === targetLower
      ) {
        throw createUniqueViolation('supplies_user_id_name_lower_key');
      }
    }
  };

  const assertAssignmentForeignKeys = (
    state: InMemoryState,
    userId: string,
    supplyId: string,
    locationId: string,
    subsectionId: string,
  ): void => {
    const supply = state.supplies.get(supplyId);
    if (!supply || supply.userId !== userId) {
      throw createForeignKeyViolation(
        'supply_assignments_supply_id_user_id_fkey',
      );
    }
    const subsection = state.subsections.get(subsectionId);
    if (
      !subsection ||
      subsection.locationId !== locationId ||
      subsection.userId !== userId
    ) {
      throw createForeignKeyViolation(
        'supply_assignments_subsection_id_location_id_user_id_fkey',
      );
    }
  };

  const buildProjectedSupplyRow = (
    state: InMemoryState,
    supplyId: string,
    userId: string,
  ): Record<string, unknown> | undefined => {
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

    const hasValidBackup =
      backup &&
      backupLoc &&
      backupLoc.userId === supply.userId &&
      backupSub &&
      backupSub.locationId === backup.locationId &&
      backupSub.userId === supply.userId;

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
      backup_id: hasValidBackup ? backup.id : null,
      backup_location_id: hasValidBackup ? backup.locationId : null,
      backup_location_name: hasValidBackup ? backupLoc.name : null,
      backup_subsection_id: hasValidBackup ? backup.subsectionId : null,
      backup_subsection_name: hasValidBackup ? backupSub.name : null,
      backup_quantity: hasValidBackup ? backup.quantity : null,
    };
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
      assertSupplyNameUnique(state, userId, name);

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
      const userId = String(values[0]);
      const supplyId = String(values[1]);
      const role = values[2] as 'primary' | 'backup';
      const locationId = String(values[3]);
      const subsectionId = String(values[4]);
      const quantity = String(values[5]);

      assertAssignmentForeignKeys(
        state,
        userId,
        supplyId,
        locationId,
        subsectionId,
      );

      for (const existing of state.assignments.values()) {
        if (existing.supplyId === supplyId && existing.role === role) {
          throw createUniqueViolation('supply_assignments_supply_id_role_key');
        }
      }

      const timestamp = nextDate();
      const assignment: InMemoryAssignment = {
        id: randomUUID(),
        userId,
        supplyId,
        role,
        locationId,
        subsectionId,
        quantity,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      state.assignments.set(assignment.id, assignment);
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
      const projected = buildProjectedSupplyRow(state, supplyId, userId);
      return {
        rows: projected ? ([projected] as unknown as T[]) : [],
        rowCount: projected ? 1 : 0,
      } as QueryResult<T>;
    }

    if (
      normalized.startsWith(
        'SELECT s.name, s.unit, p.location_id, p.subsection_id, p.quantity::text',
      ) &&
      normalized.includes('WHERE s.id = $1 AND s.user_id = $2')
    ) {
      const supplyId = String(values[0]);
      const userId = String(values[1]);
      const supply = state.supplies.get(supplyId);
      if (!supply || supply.userId !== userId) {
        return { rows: [], rowCount: 0 } as unknown as QueryResult<T>;
      }

      const ownedAssignments = [...state.assignments.values()].filter(
        (item) => item.supplyId === supplyId && item.userId === userId,
      );
      const primary = ownedAssignments.find((item) => item.role === 'primary');
      if (!primary) {
        return { rows: [], rowCount: 0 } as unknown as QueryResult<T>;
      }
      const backup = ownedAssignments.find((item) => item.role === 'backup');

      return {
        rows: [
          {
            name: supply.name,
            unit: supply.unit,
            location_id: primary.locationId,
            subsection_id: primary.subsectionId,
            quantity: primary.quantity,
            backup_location_id: backup ? backup.locationId : null,
            backup_subsection_id: backup ? backup.subsectionId : null,
            backup_quantity: backup ? backup.quantity : null,
          } as unknown as T,
        ],
        rowCount: 1,
      } as QueryResult<T>;
    }

    if (
      normalized.startsWith(
        'UPDATE supplies SET name = COALESCE($1, name), unit = COALESCE($2, unit), updated_at = NOW() WHERE id = $3 AND user_id = $4',
      )
    ) {
      const nextName = values[0] === null ? undefined : String(values[0]);
      const nextUnit =
        values[1] === null ? undefined : (values[1] as SupplyUnit);
      const supplyId = String(values[2]);
      const userId = String(values[3]);

      const supply = state.supplies.get(supplyId);
      if (!supply || supply.userId !== userId) {
        return { rows: [], rowCount: 0 } as unknown as QueryResult<T>;
      }

      const resolvedName = nextName ?? supply.name;
      assertSupplyNameUnique(state, userId, resolvedName, supplyId);

      supply.name = resolvedName;
      supply.unit = nextUnit ?? supply.unit;
      supply.updatedAt = nextDate();
      return { rows: [], rowCount: 1 } as unknown as QueryResult<T>;
    }

    if (
      normalized.startsWith(
        "UPDATE supply_assignments SET location_id = $1, subsection_id = $2, quantity = $3, updated_at = NOW() WHERE supply_id = $4 AND user_id = $5 AND role = 'primary'",
      )
    ) {
      const locationId = String(values[0]);
      const subsectionId = String(values[1]);
      const quantity = String(values[2]);
      const supplyId = String(values[3]);
      const userId = String(values[4]);

      assertAssignmentForeignKeys(
        state,
        userId,
        supplyId,
        locationId,
        subsectionId,
      );

      const primary = [...state.assignments.values()].find(
        (item) =>
          item.supplyId === supplyId &&
          item.userId === userId &&
          item.role === 'primary',
      );
      if (!primary) {
        return { rows: [], rowCount: 0 } as unknown as QueryResult<T>;
      }

      primary.locationId = locationId;
      primary.subsectionId = subsectionId;
      primary.quantity = quantity;
      primary.updatedAt = nextDate();
      return { rows: [], rowCount: 1 } as unknown as QueryResult<T>;
    }

    if (
      normalized.startsWith(
        "INSERT INTO supply_assignments (user_id, supply_id, role, location_id, subsection_id, quantity) VALUES ($1, $2, 'backup', $3, $4, $5) ON CONFLICT (supply_id, role) DO UPDATE",
      )
    ) {
      const userId = String(values[0]);
      const supplyId = String(values[1]);
      const locationId = String(values[2]);
      const subsectionId = String(values[3]);
      const quantity = String(values[4]);

      assertAssignmentForeignKeys(
        state,
        userId,
        supplyId,
        locationId,
        subsectionId,
      );

      const existing = [...state.assignments.values()].find(
        (item) => item.supplyId === supplyId && item.role === 'backup',
      );
      if (existing) {
        if (existing.userId !== userId) {
          return { rows: [], rowCount: 0 } as unknown as QueryResult<T>;
        }
        existing.locationId = locationId;
        existing.subsectionId = subsectionId;
        existing.quantity = quantity;
        existing.updatedAt = nextDate();
        return { rows: [], rowCount: 1 } as unknown as QueryResult<T>;
      }

      const timestamp = nextDate();
      const created: InMemoryAssignment = {
        id: randomUUID(),
        userId,
        supplyId,
        role: 'backup',
        locationId,
        subsectionId,
        quantity,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      state.assignments.set(created.id, created);
      return { rows: [], rowCount: 1 } as unknown as QueryResult<T>;
    }

    if (
      normalized.startsWith(
        'DELETE FROM supplies WHERE id = $1 AND user_id = $2 RETURNING id',
      )
    ) {
      const supplyId = String(values[0]);
      const userId = String(values[1]);
      const existing = state.supplies.get(supplyId);
      if (!existing || existing.userId !== userId) {
        return { rows: [], rowCount: 0 } as unknown as QueryResult<T>;
      }

      state.supplies.delete(supplyId);
      for (const [assignmentId, assignment] of state.assignments.entries()) {
        if (assignment.supplyId === supplyId && assignment.userId === userId) {
          state.assignments.delete(assignmentId);
        }
      }

      return {
        rows: [{ id: supplyId } as unknown as T],
        rowCount: 1,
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

    throw new Error(`Unhandled query in fake supplies DB: ${normalized}`);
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

  return {
    db,
    getState: () => committed,
    getRollbackCount: () => transactionRollbacks,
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

describe('Supplies module (BE-5): tenant-scoped supply CRUD, assignments & quantities', () => {
  const userAId = '11111111-1111-4111-8111-111111111111';
  const userBId = '22222222-2222-4222-8222-222222222222';

  let tokenA: string;
  let tokenB: string;

  beforeEach(() => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    tokenA = createToken(userAId);
    tokenB = createToken(userBId);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    restoreEnv();
  });

  const mountAppWithSuppliesEnv = () => {
    const env = createInMemorySuppliesEnvironment();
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
    const loc1 = (
      await request(app)
        .post('/api/v1/locations')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Kitchen' })
    ).body as { id: string; name: string };
    const sub1A = (
      await request(app)
        .post(`/api/v1/locations/${loc1.id}/subsections`)
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Top Shelf' })
    ).body as { id: string; name: string };
    const sub1B = (
      await request(app)
        .post(`/api/v1/locations/${loc1.id}/subsections`)
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Bottom Shelf' })
    ).body as { id: string; name: string };

    const loc2 = (
      await request(app)
        .post('/api/v1/locations')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Pantry' })
    ).body as { id: string; name: string };
    const sub2A = (
      await request(app)
        .post(`/api/v1/locations/${loc2.id}/subsections`)
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Reserve Bin' })
    ).body as { id: string; name: string };

    return { loc1, sub1A, sub1B, loc2, sub2A };
  };

  it('rejects unauthenticated requests across all supply endpoints and enforces valid userId in router and service functions', async () => {
    const { app, env } = mountAppWithSuppliesEnv();
    const someId = randomUUID();

    const requests = [
      request(app).get(`/api/v1/supplies/${someId}`),
      request(app)
        .post('/api/v1/supplies')
        .send({
          name: 'Oats',
          unit: 'g',
          primary: {
            locationId: randomUUID(),
            subsectionId: randomUUID(),
            quantity: '400',
          },
        }),
      request(app).patch(`/api/v1/supplies/${someId}`).send({ name: 'Oats' }),
      request(app).delete(`/api/v1/supplies/${someId}`),
      request(app).delete(`/api/v1/supplies/${someId}/backup`),
      request(app)
        .patch(`/api/v1/supplies/${someId}/primary-quantity`)
        .send({ quantity: '100' }),
      request(app)
        .patch(`/api/v1/supplies/${someId}/backup-quantity`)
        .send({ quantity: '100' }),
    ];

    for (const req of requests) {
      const res = await req;
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    }

    // Bare router mounted without requireAuth still fails closed with 401
    const bareApp = express();
    bareApp.use(express.json());
    bareApp.use('/api/v1', createSuppliesRouter({ db: env.db }));
    bareApp.use(errorHandler);

    const bareRes = await request(bareApp).get(`/api/v1/supplies/${someId}`);
    expect(bareRes.status).toBe(401);
    expect(bareRes.body.error.code).toBe('UNAUTHORIZED');

    // Direct service functions reject invalid userId strings
    await expect(
      getSupply('not-a-uuid', someId, { db: env.db }),
    ).rejects.toEqual(
      expect.objectContaining({ statusCode: 401, code: 'UNAUTHORIZED' }),
    );
    await expect(
      createSupply(
        '',
        {
          name: 'Oats',
          unit: 'g',
          primary: {
            locationId: randomUUID(),
            subsectionId: randomUUID(),
            quantity: '400',
          },
        },
        { db: env.db },
      ),
    ).rejects.toEqual(
      expect.objectContaining({ statusCode: 401, code: 'UNAUTHORIZED' }),
    );
    await expect(
      updateSupply('bad', someId, { name: 'Oats' }, { db: env.db }),
    ).rejects.toEqual(
      expect.objectContaining({ statusCode: 401, code: 'UNAUTHORIZED' }),
    );
    await expect(deleteSupply('bad', someId, { db: env.db })).rejects.toEqual(
      expect.objectContaining({ statusCode: 401, code: 'UNAUTHORIZED' }),
    );
    await expect(
      deleteBackupAssignment('bad', someId, { db: env.db }),
    ).rejects.toEqual(
      expect.objectContaining({ statusCode: 401, code: 'UNAUTHORIZED' }),
    );
    await expect(
      updatePrimaryQuantity('bad', someId, '10', { db: env.db }),
    ).rejects.toEqual(
      expect.objectContaining({ statusCode: 401, code: 'UNAUTHORIZED' }),
    );
    await expect(
      updateBackupQuantity('bad', someId, '10', { db: env.db }),
    ).rejects.toEqual(
      expect.objectContaining({ statusCode: 401, code: 'UNAUTHORIZED' }),
    );
  });

  it('allows User A and User B to both create "Oats" (201) while rejecting same-user case-insensitive duplicates with 409 SUPPLY_NAME_CONFLICT', async () => {
    const { app, env } = mountAppWithSuppliesEnv();
    const storageA = await seedUserStorage(app, tokenA);
    const storageB = await seedUserStorage(app, tokenB);

    // User A creates "Oats" (also verifying body userId injection is ignored)
    const createARes = await request(app)
      .post('/api/v1/supplies')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        userId: userBId,
        name: 'Oats',
        unit: 'g',
        primary: {
          locationId: storageA.loc1.id,
          subsectionId: storageA.sub1A.id,
          quantity: '400',
        },
      });
    expect(createARes.status).toBe(201);
    expect(createARes.body).toMatchObject({
      name: 'Oats',
      unit: 'g',
      primary: {
        locationId: storageA.loc1.id,
        locationName: 'Kitchen',
        subsectionId: storageA.sub1A.id,
        subsectionName: 'Top Shelf',
        quantity: '400',
      },
      backup: null,
    });

    // User B independently creates "Oats" -> 201
    const createBRes = await request(app)
      .post('/api/v1/supplies')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        name: 'Oats',
        unit: 'kg',
        primary: {
          locationId: storageB.loc1.id,
          subsectionId: storageB.sub1A.id,
          quantity: '2.5',
        },
      });
    expect(createBRes.status).toBe(201);
    expect(createBRes.body.id).not.toBe(createARes.body.id);
    expect(createBRes.body.name).toBe('Oats');
    expect(createBRes.body.unit).toBe('kg');

    // User A attempting to create "oats" (case-insensitive duplicate) receives 409 SUPPLY_NAME_CONFLICT
    const rollbacksBeforeDupCreate = env.getRollbackCount();
    const duplicateCreateRes = await request(app)
      .post('/api/v1/supplies')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        name: 'oats',
        unit: 'kg',
        primary: {
          locationId: storageA.loc2.id,
          subsectionId: storageA.sub2A.id,
          quantity: '1',
        },
      });
    expect(duplicateCreateRes.status).toBe(409);
    expect(duplicateCreateRes.body).toEqual({
      error: {
        code: 'SUPPLY_NAME_CONFLICT',
        message: 'A supply with this name already exists.',
        details: {},
      },
    });
    expect(env.getRollbackCount()).toBe(rollbacksBeforeDupCreate + 1);

    // User A creates "Basmati Rice", then attempts to rename it to "OATS" -> 409 SUPPLY_NAME_CONFLICT
    const riceARes = await request(app)
      .post('/api/v1/supplies')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        name: 'Basmati Rice',
        unit: 'kg',
        primary: {
          locationId: storageA.loc1.id,
          subsectionId: storageA.sub1B.id,
          quantity: '5',
        },
      });
    expect(riceARes.status).toBe(201);

    const duplicateRenameRes = await request(app)
      .patch(`/api/v1/supplies/${riceARes.body.id}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ name: 'OATS' });
    expect(duplicateRenameRes.status).toBe(409);
    expect(duplicateRenameRes.body).toEqual({
      error: {
        code: 'SUPPLY_NAME_CONFLICT',
        message: 'A supply with this name already exists.',
        details: {},
      },
    });

    // Changing casing of the SAME supply ("Oats" -> "oats") succeeds (200)
    const selfCasingRes = await request(app)
      .patch(`/api/v1/supplies/${createARes.body.id}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ name: 'oats' });
    expect(selfCasingRes.status).toBe(200);
    expect(selfCasingRes.body.name).toBe('oats');
  });

  it('returns 400 BAD_REQUEST and rolls back atomically when POST or PATCH references another user locationId or subsectionId, mismatched hierarchy, or identical primary/backup', async () => {
    const { app, env } = mountAppWithSuppliesEnv();
    const storageA = await seedUserStorage(app, tokenA);
    const storageB = await seedUserStorage(app, tokenB);

    // 1. User B POST /supplies with User A's primary locationId & subsectionId -> 400 BAD_REQUEST
    const foreignPrimaryPost = await request(app)
      .post('/api/v1/supplies')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        name: 'Olive Oil',
        unit: 'bottle',
        primary: {
          locationId: storageA.loc1.id,
          subsectionId: storageA.sub1A.id,
          quantity: '1',
        },
      });
    expect(foreignPrimaryPost.status).toBe(400);
    expect(foreignPrimaryPost.body.error.code).toBe('BAD_REQUEST');

    // 2. User B POST /supplies with owned primary but User A's backup locationId/subsectionId -> 400 BAD_REQUEST + rollback
    const foreignBackupPost = await request(app)
      .post('/api/v1/supplies')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        name: 'Olive Oil',
        unit: 'bottle',
        primary: {
          locationId: storageB.loc1.id,
          subsectionId: storageB.sub1A.id,
          quantity: '1',
        },
        backup: {
          locationId: storageA.loc2.id,
          subsectionId: storageA.sub2A.id,
          quantity: '2',
        },
      });
    expect(foreignBackupPost.status).toBe(400);
    expect(foreignBackupPost.body.error.code).toBe('BAD_REQUEST');
    expect(env.getState().supplies.size).toBe(0);

    // 3. Mixed User B locationId + User A subsectionId -> 400 BAD_REQUEST
    const mixedTenantPost = await request(app)
      .post('/api/v1/supplies')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        name: 'Olive Oil',
        unit: 'bottle',
        primary: {
          locationId: storageB.loc1.id,
          subsectionId: storageA.sub1A.id,
          quantity: '1',
        },
      });
    expect(mixedTenantPost.status).toBe(400);
    expect(mixedTenantPost.body.error.code).toBe('BAD_REQUEST');

    // 4. Mismatched location/subsection within User B's own storage -> 400 BAD_REQUEST
    const mismatchedOwnPost = await request(app)
      .post('/api/v1/supplies')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        name: 'Olive Oil',
        unit: 'bottle',
        primary: {
          locationId: storageB.loc1.id,
          subsectionId: storageB.sub2A.id,
          quantity: '1',
        },
      });
    expect(mismatchedOwnPost.status).toBe(400);
    expect(mismatchedOwnPost.body.error.code).toBe('BAD_REQUEST');

    // 5. Identical primary and backup on POST -> 400 BAD_REQUEST
    const identicalPost = await request(app)
      .post('/api/v1/supplies')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        name: 'Olive Oil',
        unit: 'bottle',
        primary: {
          locationId: storageB.loc1.id,
          subsectionId: storageB.sub1A.id,
          quantity: '1',
        },
        backup: {
          locationId: storageB.loc1.id,
          subsectionId: storageB.sub1A.id,
          quantity: '2',
        },
      });
    expect(identicalPost.status).toBe(400);
    expect(identicalPost.body.error.code).toBe('BAD_REQUEST');

    // Create a valid supply for User B with backup so we can test PATCH rollbacks
    const validSupplyB = (
      await request(app)
        .post('/api/v1/supplies')
        .set('Authorization', `Bearer ${tokenB}`)
        .send({
          name: 'Olive Oil',
          unit: 'bottle',
          primary: {
            locationId: storageB.loc1.id,
            subsectionId: storageB.sub1A.id,
            quantity: '1',
          },
          backup: {
            locationId: storageB.loc2.id,
            subsectionId: storageB.sub2A.id,
            quantity: '3',
          },
        })
    ).body as { id: string };

    // 6. User B PATCH referencing User A's locationId/subsectionId in primary or backup -> 400 BAD_REQUEST + rollback
    const foreignPatchPrimary = await request(app)
      .patch(`/api/v1/supplies/${validSupplyB.id}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        name: 'Extra Virgin Olive Oil',
        primary: {
          locationId: storageA.loc1.id,
          subsectionId: storageA.sub1A.id,
          quantity: '5',
        },
      });
    expect(foreignPatchPrimary.status).toBe(400);
    expect(foreignPatchPrimary.body.error.code).toBe('BAD_REQUEST');

    const foreignPatchBackup = await request(app)
      .patch(`/api/v1/supplies/${validSupplyB.id}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        name: 'Extra Virgin Olive Oil',
        backup: {
          locationId: storageA.loc2.id,
          subsectionId: storageA.sub2A.id,
          quantity: '5',
        },
      });
    expect(foreignPatchBackup.status).toBe(400);
    expect(foreignPatchBackup.body.error.code).toBe('BAD_REQUEST');

    // 7. User B PATCH moving primary onto existing backup (when backup is omitted) -> 400 BAD_REQUEST
    const collidingPatch = await request(app)
      .patch(`/api/v1/supplies/${validSupplyB.id}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        primary: {
          locationId: storageB.loc2.id,
          subsectionId: storageB.sub2A.id,
          quantity: '1',
        },
      });
    expect(collidingPatch.status).toBe(400);
    expect(collidingPatch.body.error.code).toBe('BAD_REQUEST');

    // Verify Olive Oil name & assignments were completely preserved across failed PATCHes
    const verifySupplyB = await request(app)
      .get(`/api/v1/supplies/${validSupplyB.id}`)
      .set('Authorization', `Bearer ${tokenB}`);
    expect(verifySupplyB.status).toBe(200);
    expect(verifySupplyB.body.name).toBe('Olive Oil');
    expect(verifySupplyB.body.primary.locationId).toBe(storageB.loc1.id);
    expect(verifySupplyB.body.backup.locationId).toBe(storageB.loc2.id);
  });

  it('always returns 404 NOT_FOUND (never 409 even when foreign supply lacks backup) when accessing or mutating another user supplyId', async () => {
    const { app } = mountAppWithSuppliesEnv();
    const storageA = await seedUserStorage(app, tokenA);
    const storageB = await seedUserStorage(app, tokenB);

    // User A creates one supply WITHOUT backup and one supply WITH backup
    const supplyANoBackup = (
      await request(app)
        .post('/api/v1/supplies')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          name: 'Salt',
          unit: 'g',
          primary: {
            locationId: storageA.loc1.id,
            subsectionId: storageA.sub1A.id,
            quantity: '500',
          },
        })
    ).body as { id: string };

    const supplyAWithBackup = (
      await request(app)
        .post('/api/v1/supplies')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          name: 'Sugar',
          unit: 'kg',
          primary: {
            locationId: storageA.loc1.id,
            subsectionId: storageA.sub1B.id,
            quantity: '1',
          },
          backup: {
            locationId: storageA.loc2.id,
            subsectionId: storageA.sub2A.id,
            quantity: '2',
          },
        })
    ).body as { id: string };

    const nonExistentId = randomUUID();

    for (const targetSupplyId of [supplyANoBackup.id, supplyAWithBackup.id]) {
      // 1. GET /supplies/:supplyId
      const foreignGet = await request(app)
        .get(`/api/v1/supplies/${targetSupplyId}`)
        .set('Authorization', `Bearer ${tokenB}`);
      const missingGet = await request(app)
        .get(`/api/v1/supplies/${nonExistentId}`)
        .set('Authorization', `Bearer ${tokenB}`);
      expect(foreignGet.status).toBe(404);
      expect(foreignGet.body).toEqual(missingGet.body);
      expect(foreignGet.body.error.code).toBe('NOT_FOUND');

      // 2. PATCH /supplies/:supplyId
      const foreignPatch = await request(app)
        .patch(`/api/v1/supplies/${targetSupplyId}`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({
          name: 'Hijacked',
          primary: {
            locationId: storageB.loc1.id,
            subsectionId: storageB.sub1A.id,
            quantity: '99',
          },
        });
      const missingPatch = await request(app)
        .patch(`/api/v1/supplies/${nonExistentId}`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({
          name: 'Hijacked',
          primary: {
            locationId: storageB.loc1.id,
            subsectionId: storageB.sub1A.id,
            quantity: '99',
          },
        });
      expect(foreignPatch.status).toBe(404);
      expect(foreignPatch.body).toEqual(missingPatch.body);

      // 3. PATCH /supplies/:supplyId/primary-quantity
      const foreignPrimaryQty = await request(app)
        .patch(`/api/v1/supplies/${targetSupplyId}/primary-quantity`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ quantity: '0' });
      const missingPrimaryQty = await request(app)
        .patch(`/api/v1/supplies/${nonExistentId}/primary-quantity`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ quantity: '0' });
      expect(foreignPrimaryQty.status).toBe(404);
      expect(foreignPrimaryQty.body).toEqual(missingPrimaryQty.body);

      // 4. PATCH /supplies/:supplyId/backup-quantity -> MUST be 404 (NEVER 409!)
      const foreignBackupQty = await request(app)
        .patch(`/api/v1/supplies/${targetSupplyId}/backup-quantity`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ quantity: '0' });
      const missingBackupQty = await request(app)
        .patch(`/api/v1/supplies/${nonExistentId}/backup-quantity`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ quantity: '0' });
      expect(foreignBackupQty.status).toBe(404);
      expect(foreignBackupQty.body).toEqual(missingBackupQty.body);
      expect(foreignBackupQty.body.error.code).toBe('NOT_FOUND');

      // 5. DELETE /supplies/:supplyId/backup
      const foreignDeleteBackup = await request(app)
        .delete(`/api/v1/supplies/${targetSupplyId}/backup`)
        .set('Authorization', `Bearer ${tokenB}`);
      const missingDeleteBackup = await request(app)
        .delete(`/api/v1/supplies/${nonExistentId}/backup`)
        .set('Authorization', `Bearer ${tokenB}`);
      expect(foreignDeleteBackup.status).toBe(404);
      expect(foreignDeleteBackup.body).toEqual(missingDeleteBackup.body);

      // 6. DELETE /supplies/:supplyId
      const foreignDelete = await request(app)
        .delete(`/api/v1/supplies/${targetSupplyId}`)
        .set('Authorization', `Bearer ${tokenB}`);
      const missingDelete = await request(app)
        .delete(`/api/v1/supplies/${nonExistentId}`)
        .set('Authorization', `Bearer ${tokenB}`);
      expect(foreignDelete.status).toBe(404);
      expect(foreignDelete.body).toEqual(missingDelete.body);
    }

    // Verify User A's supplies and quantities are completely untouched
    const saltVerify = await request(app)
      .get(`/api/v1/supplies/${supplyANoBackup.id}`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(saltVerify.status).toBe(200);
    expect(saltVerify.body.primary.quantity).toBe('500');

    const sugarVerify = await request(app)
      .get(`/api/v1/supplies/${supplyAWithBackup.id}`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(sugarVerify.status).toBe(200);
    expect(sugarVerify.body.primary.quantity).toBe('1');
    expect(sugarVerify.body.backup.quantity).toBe('2');
  });

  it('supports the full owned supply CRUD lifecycle, backup upsert/removal, independent quantity updates, and 409 CONFLICT when owned supply has no backup', async () => {
    const { app } = mountAppWithSuppliesEnv();
    const storageA = await seedUserStorage(app, tokenA);

    // 1. Create supply without backup
    const createdRes = await request(app)
      .post('/api/v1/supplies')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        name: 'Dish Soap',
        unit: 'bottle',
        primary: {
          locationId: storageA.loc1.id,
          subsectionId: storageA.sub1A.id,
          quantity: '2',
        },
      });
    expect(createdRes.status).toBe(201);
    const supplyId: string = createdRes.body.id;
    expect(createdRes.body.backup).toBeNull();

    // 2. Updating backup quantity on owned supply without backup -> 409 CONFLICT
    const noBackupQtyRes = await request(app)
      .patch(`/api/v1/supplies/${supplyId}/backup-quantity`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ quantity: '5' });
    expect(noBackupQtyRes.status).toBe(409);
    expect(noBackupQtyRes.body).toEqual({
      error: {
        code: 'CONFLICT',
        message: 'The supply has no backup assignment.',
        details: {},
      },
    });

    // 3. Deleting backup on owned supply without backup -> 404 NOT_FOUND
    const noBackupDeleteRes = await request(app)
      .delete(`/api/v1/supplies/${supplyId}/backup`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(noBackupDeleteRes.status).toBe(404);
    expect(noBackupDeleteRes.body.error.code).toBe('NOT_FOUND');

    // 4. PATCH adding backup assignment and updating unit/primary
    const addBackupRes = await request(app)
      .patch(`/api/v1/supplies/${supplyId}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        unit: 'pack',
        primary: {
          locationId: storageA.loc1.id,
          subsectionId: storageA.sub1A.id,
          quantity: '1',
        },
        backup: {
          locationId: storageA.loc2.id,
          subsectionId: storageA.sub2A.id,
          quantity: '4',
        },
      });
    expect(addBackupRes.status).toBe(200);
    expect(addBackupRes.body).toMatchObject({
      id: supplyId,
      name: 'Dish Soap',
      unit: 'pack',
      primary: {
        locationId: storageA.loc1.id,
        subsectionId: storageA.sub1A.id,
        quantity: '1',
      },
      backup: {
        locationId: storageA.loc2.id,
        locationName: 'Pantry',
        subsectionId: storageA.sub2A.id,
        subsectionName: 'Reserve Bin',
        quantity: '4',
      },
    });

    // 5. PATCH omitting backup preserves existing backup assignment
    const renameOnlyRes = await request(app)
      .patch(`/api/v1/supplies/${supplyId}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ name: 'Liquid Dish Soap' });
    expect(renameOnlyRes.status).toBe(200);
    expect(renameOnlyRes.body.name).toBe('Liquid Dish Soap');
    expect(renameOnlyRes.body.backup).toMatchObject({
      locationId: storageA.loc2.id,
      subsectionId: storageA.sub2A.id,
      quantity: '4',
    });

    // 6. PATCH updating existing backup assignment (upsert)
    const updateBackupRes = await request(app)
      .patch(`/api/v1/supplies/${supplyId}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        backup: {
          locationId: storageA.loc1.id,
          subsectionId: storageA.sub1B.id,
          quantity: '6',
        },
      });
    expect(updateBackupRes.status).toBe(200);
    expect(updateBackupRes.body.backup).toMatchObject({
      locationId: storageA.loc1.id,
      locationName: 'Kitchen',
      subsectionId: storageA.sub1B.id,
      subsectionName: 'Bottom Shelf',
      quantity: '6',
    });

    // 7. Independent primary and backup quantity updates (including decimal and 0)
    const primaryQtyRes = await request(app)
      .patch(`/api/v1/supplies/${supplyId}/primary-quantity`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ quantity: '0' });
    expect(primaryQtyRes.status).toBe(200);
    expect(primaryQtyRes.body.primary.quantity).toBe('0');
    expect(primaryQtyRes.body.backup.quantity).toBe('6');

    const backupQtyRes = await request(app)
      .patch(`/api/v1/supplies/${supplyId}/backup-quantity`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ quantity: '3.5' });
    expect(backupQtyRes.status).toBe(200);
    expect(backupQtyRes.body.primary.quantity).toBe('0');
    expect(backupQtyRes.body.backup.quantity).toBe('3.5');

    // 8. Remove backup assignment -> 200 with backup: null, retaining primary
    const deleteBackupRes = await request(app)
      .delete(`/api/v1/supplies/${supplyId}/backup`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(deleteBackupRes.status).toBe(200);
    expect(deleteBackupRes.body.backup).toBeNull();
    expect(deleteBackupRes.body.primary.quantity).toBe('0');

    // 9. Backup quantity update now fails with 409 CONFLICT again
    const afterRemoveBackupQty = await request(app)
      .patch(`/api/v1/supplies/${supplyId}/backup-quantity`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ quantity: '2' });
    expect(afterRemoveBackupQty.status).toBe(409);
    expect(afterRemoveBackupQty.body.error.code).toBe('CONFLICT');

    // 10. Delete supply -> 204, subsequent GET -> 404
    const deleteSupplyRes = await request(app)
      .delete(`/api/v1/supplies/${supplyId}`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(deleteSupplyRes.status).toBe(204);

    const getDeletedRes = await request(app)
      .get(`/api/v1/supplies/${supplyId}`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(getDeletedRes.status).toBe(404);
  });

  it.each([
    {
      label: 'empty supply name on POST',
      method: 'post' as const,
      path: '/api/v1/supplies',
      body: {
        name: '',
        unit: 'g',
        primary: {
          locationId: randomUUID(),
          subsectionId: randomUUID(),
          quantity: '10',
        },
      },
    },
    {
      label: 'unsupported unit on POST',
      method: 'post' as const,
      path: '/api/v1/supplies',
      body: {
        name: 'Milk',
        unit: 'ml',
        primary: {
          locationId: randomUUID(),
          subsectionId: randomUUID(),
          quantity: '10',
        },
      },
    },
    {
      label: 'missing primary object on POST',
      method: 'post' as const,
      path: '/api/v1/supplies',
      body: {
        name: 'Milk',
        unit: 'l',
      },
    },
    {
      label: 'array passed as primary on POST',
      method: 'post' as const,
      path: '/api/v1/supplies',
      body: {
        name: 'Milk',
        unit: 'l',
        primary: [],
      },
    },
    {
      label: 'negative quantity on primary-quantity PATCH',
      method: 'patch' as const,
      path: `/api/v1/supplies/${randomUUID()}/primary-quantity`,
      body: { quantity: '-1' },
    },
    {
      label: 'non-numeric quantity on backup-quantity PATCH',
      method: 'patch' as const,
      path: `/api/v1/supplies/${randomUUID()}/backup-quantity`,
      body: { quantity: 'abc' },
    },
    {
      label: 'invalid UUID supplyId on GET',
      method: 'get' as const,
      path: '/api/v1/supplies/not-a-uuid',
      body: undefined,
    },
  ])(
    'validates $label with 400 BAD_REQUEST',
    async ({ method, path, body }) => {
      const { app } = mountAppWithSuppliesEnv();
      const client = request(app);
      const req = client[method](path).set('Authorization', `Bearer ${tokenA}`);
      const res = body === undefined ? await req : await req.send(body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('BAD_REQUEST');
    },
  );
});

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const INTEGRATION_SCHEMA = 'supplies_be5_it_test';

const withSearchPath = (connectionString: string, schema: string): string => {
  const url = new URL(connectionString);
  url.searchParams.set('options', `-c search_path=${schema},public`);
  return url.toString();
};

describe.skipIf(!testDatabaseUrl)(
  'Supplies module (BE-5) PostgreSQL integration',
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

    it('enforces PostgreSQL per-user case-insensitive supply-name uniqueness, cross-tenant 400 assignment rejection, cross-tenant 404 non-disclosure, and full owned CRUD lifecycle', async () => {
      const app = createApp();

      const userAId = await insertUser('+919876543210');
      const userBId = await insertUser('+919876543211');

      const tokenA = createToken(userAId);
      const tokenB = createToken(userBId);

      // Seed locations & subsections for User A and User B via API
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
      const subAKitchen1 = (
        await request(app)
          .post(`/api/v1/locations/${locAKitchen.id}/subsections`)
          .set('Authorization', `Bearer ${tokenA}`)
          .send({ name: 'Top Shelf' })
      ).body as { id: string };
      const subAPantry1 = (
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
      const subBKitchen1 = (
        await request(app)
          .post(`/api/v1/locations/${locBKitchen.id}/subsections`)
          .set('Authorization', `Bearer ${tokenB}`)
          .send({ name: 'Top Shelf' })
      ).body as { id: string };
      const subBCloset1 = (
        await request(app)
          .post(`/api/v1/locations/${locBCloset.id}/subsections`)
          .set('Authorization', `Bearer ${tokenB}`)
          .send({ name: 'Bin 1' })
      ).body as { id: string };

      // 1. User A and User B both create "Oats" (201)
      const oatsARes = await request(app)
        .post('/api/v1/supplies')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          name: 'Oats',
          unit: 'g',
          primary: {
            locationId: locAKitchen.id,
            subsectionId: subAKitchen1.id,
            quantity: '400',
          },
        });
      expect(oatsARes.status).toBe(201);
      const oatsAId: string = oatsARes.body.id;

      const oatsBRes = await request(app)
        .post('/api/v1/supplies')
        .set('Authorization', `Bearer ${tokenB}`)
        .send({
          name: 'Oats',
          unit: 'kg',
          primary: {
            locationId: locBKitchen.id,
            subsectionId: subBKitchen1.id,
            quantity: '1.5',
          },
          backup: {
            locationId: locBCloset.id,
            subsectionId: subBCloset1.id,
            quantity: '3',
          },
        });
      expect(oatsBRes.status).toBe(201);
      const oatsBId: string = oatsBRes.body.id;

      // 2. User A creating "oats" receives 409 SUPPLY_NAME_CONFLICT
      const dupCreateA = await request(app)
        .post('/api/v1/supplies')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          name: 'oats',
          unit: 'kg',
          primary: {
            locationId: locAPantry.id,
            subsectionId: subAPantry1.id,
            quantity: '2',
          },
        });
      expect(dupCreateA.status).toBe(409);
      expect(dupCreateA.body.error.code).toBe('SUPPLY_NAME_CONFLICT');

      // 3. User B referencing User A's locationId/subsectionId on POST or PATCH receives 400 BAD_REQUEST + atomic rollback
      const foreignPostB = await request(app)
        .post('/api/v1/supplies')
        .set('Authorization', `Bearer ${tokenB}`)
        .send({
          name: 'Coffee',
          unit: 'g',
          primary: {
            locationId: locAKitchen.id,
            subsectionId: subAKitchen1.id,
            quantity: '250',
          },
        });
      expect(foreignPostB.status).toBe(400);
      expect(foreignPostB.body.error.code).toBe('BAD_REQUEST');

      const foreignPatchB = await request(app)
        .patch(`/api/v1/supplies/${oatsBId}`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({
          name: 'Tampered Oats',
          backup: {
            locationId: locAPantry.id,
            subsectionId: subAPantry1.id,
            quantity: '10',
          },
        });
      expect(foreignPatchB.status).toBe(400);
      expect(foreignPatchB.body.error.code).toBe('BAD_REQUEST');

      // Confirm PostgreSQL rolled back name update on oatsBId
      const verifyOatsBAfterRollback = await request(app)
        .get(`/api/v1/supplies/${oatsBId}`)
        .set('Authorization', `Bearer ${tokenB}`);
      expect(verifyOatsBAfterRollback.body.name).toBe('Oats');

      // 4. Cross-tenant operations by User B against User A's supply (which has NO backup!) always return 404 NOT_FOUND (never 409)
      const randomId = randomUUID();

      const bGetA = await request(app)
        .get(`/api/v1/supplies/${oatsAId}`)
        .set('Authorization', `Bearer ${tokenB}`);
      const bGetRandom = await request(app)
        .get(`/api/v1/supplies/${randomId}`)
        .set('Authorization', `Bearer ${tokenB}`);
      expect(bGetA.status).toBe(404);
      expect(bGetA.body).toEqual(bGetRandom.body);

      const bPatchA = await request(app)
        .patch(`/api/v1/supplies/${oatsAId}`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ name: 'Hijacked' });
      expect(bPatchA.status).toBe(404);

      const bPrimaryQtyA = await request(app)
        .patch(`/api/v1/supplies/${oatsAId}/primary-quantity`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ quantity: '0' });
      expect(bPrimaryQtyA.status).toBe(404);

      const bBackupQtyA = await request(app)
        .patch(`/api/v1/supplies/${oatsAId}/backup-quantity`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ quantity: '500' });
      expect(bBackupQtyA.status).toBe(404);
      expect(bBackupQtyA.body.error.code).toBe('NOT_FOUND');

      const bDeleteBackupA = await request(app)
        .delete(`/api/v1/supplies/${oatsAId}/backup`)
        .set('Authorization', `Bearer ${tokenB}`);
      expect(bDeleteBackupA.status).toBe(404);

      const bDeleteA = await request(app)
        .delete(`/api/v1/supplies/${oatsAId}`)
        .set('Authorization', `Bearer ${tokenB}`);
      expect(bDeleteA.status).toBe(404);

      // 5. Owned PATCH /backup-quantity when oatsAId has no backup -> 409 CONFLICT
      const aNoBackupQty = await request(app)
        .patch(`/api/v1/supplies/${oatsAId}/backup-quantity`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ quantity: '500' });
      expect(aNoBackupQty.status).toBe(409);
      expect(aNoBackupQty.body.error.code).toBe('CONFLICT');

      // 6. Full owned lifecycle for User A: add backup -> update quantities -> delete backup -> delete supply
      const aAddBackup = await request(app)
        .patch(`/api/v1/supplies/${oatsAId}`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          name: 'Rolled Oats',
          backup: {
            locationId: locAPantry.id,
            subsectionId: subAPantry1.id,
            quantity: '1000',
          },
        });
      expect(aAddBackup.status).toBe(200);
      expect(aAddBackup.body.name).toBe('Rolled Oats');
      expect(aAddBackup.body.backup.quantity).toBe('1000');

      const aUpdatePrimaryQty = await request(app)
        .patch(`/api/v1/supplies/${oatsAId}/primary-quantity`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ quantity: '250.5' });
      expect(aUpdatePrimaryQty.status).toBe(200);
      expect(aUpdatePrimaryQty.body.primary.quantity).toBe('250.5');
      expect(aUpdatePrimaryQty.body.backup.quantity).toBe('1000');

      const aUpdateBackupQty = await request(app)
        .patch(`/api/v1/supplies/${oatsAId}/backup-quantity`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ quantity: '750' });
      expect(aUpdateBackupQty.status).toBe(200);
      expect(aUpdateBackupQty.body.primary.quantity).toBe('250.5');
      expect(aUpdateBackupQty.body.backup.quantity).toBe('750');

      const aRemoveBackup = await request(app)
        .delete(`/api/v1/supplies/${oatsAId}/backup`)
        .set('Authorization', `Bearer ${tokenA}`);
      expect(aRemoveBackup.status).toBe(200);
      expect(aRemoveBackup.body.backup).toBeNull();

      const aDeleteSupply = await request(app)
        .delete(`/api/v1/supplies/${oatsAId}`)
        .set('Authorization', `Bearer ${tokenA}`);
      expect(aDeleteSupply.status).toBe(204);

      const remainingAssignmentsA = await databaseModule.query<{ id: string }>(
        'SELECT id FROM supply_assignments WHERE user_id = $1',
        [userAId],
      );
      expect(remainingAssignmentsA.rows).toHaveLength(0);

      // User B's Oats and its primary + backup assignments remain intact
      const verifyOatsB = await request(app)
        .get(`/api/v1/supplies/${oatsBId}`)
        .set('Authorization', `Bearer ${tokenB}`);
      expect(verifyOatsB.status).toBe(200);
      expect(verifyOatsB.body.primary.quantity).toBe('1.5');
      expect(verifyOatsB.body.backup.quantity).toBe('3');
    });
  },
);
