import type { PoolClient } from 'pg';

import { database, type Database } from '../persistence/database.js';
import { mapDatabaseError } from '../shared/database-error.js';
import {
  badRequest,
  conflict,
  notFound,
  unauthorized,
} from '../shared/errors.js';
import type { SupplyUnit } from '../shared/validation.js';

const AUTHENTICATED_USER_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type SupplyAssignmentInput = {
  locationId: string;
  subsectionId: string;
  quantity: string;
};

export type SupplyAssignment = {
  assignmentId: string;
  locationId: string;
  locationName: string;
  subsectionId: string;
  subsectionName: string;
  quantity: string;
};

export type Supply = {
  id: string;
  name: string;
  unit: SupplyUnit;
  primary: SupplyAssignment;
  backup: SupplyAssignment | null;
  createdAt: string;
  updatedAt: string;
};

export type CreateSupplyInput = {
  name: string;
  unit: SupplyUnit;
  primary: SupplyAssignmentInput;
  backup?: SupplyAssignmentInput;
};

export type UpdateSupplyInput = {
  name?: string;
  unit?: SupplyUnit;
  primary?: SupplyAssignmentInput;
  backup?: SupplyAssignmentInput;
};

export type SuppliesServiceDependencies = {
  db?: Database;
};

export type SupplyRow = {
  id: string;
  name: string;
  unit: SupplyUnit;
  created_at: Date;
  updated_at: Date;
  primary_id: string;
  primary_location_id: string;
  primary_location_name: string;
  primary_subsection_id: string;
  primary_subsection_name: string;
  primary_quantity: string;
  backup_id: string | null;
  backup_location_id: string | null;
  backup_location_name: string | null;
  backup_subsection_id: string | null;
  backup_subsection_name: string | null;
  backup_quantity: string | null;
};

type ExistingSupplyStateRow = {
  name: string;
  unit: SupplyUnit;
  location_id: string;
  subsection_id: string;
  quantity: string;
  backup_location_id: string | null;
  backup_subsection_id: string | null;
  backup_quantity: string | null;
};

export const supplyAssignmentQuery = `
  SELECT s.id, s.name, s.unit, s.created_at, s.updated_at,
         p.id AS primary_id, p.location_id AS primary_location_id,
         pl.name AS primary_location_name, p.subsection_id AS primary_subsection_id,
         ps.name AS primary_subsection_name, p.quantity::text AS primary_quantity,
         b.id AS backup_id, b.location_id AS backup_location_id,
         bl.name AS backup_location_name, b.subsection_id AS backup_subsection_id,
         bs.name AS backup_subsection_name, b.quantity::text AS backup_quantity
    FROM supplies s
    JOIN supply_assignments p
      ON p.supply_id = s.id AND p.user_id = s.user_id AND p.role = 'primary'
    JOIN storage_locations pl
      ON pl.id = p.location_id AND pl.user_id = s.user_id
    JOIN storage_subsections ps
      ON ps.id = p.subsection_id AND ps.location_id = p.location_id AND ps.user_id = s.user_id
    LEFT JOIN supply_assignments b
      ON b.supply_id = s.id AND b.user_id = s.user_id AND b.role = 'backup'
    LEFT JOIN storage_locations bl
      ON bl.id = b.location_id AND bl.user_id = s.user_id
    LEFT JOIN storage_subsections bs
      ON bs.id = b.subsection_id AND bs.location_id = b.location_id AND bs.user_id = s.user_id`;

const assertAuthenticatedUserId = (userId: string): string => {
  if (!AUTHENTICATED_USER_ID_PATTERN.test(userId)) {
    throw unauthorized();
  }
  return userId;
};

const resolveDatabase = (dependencies: SuppliesServiceDependencies): Database =>
  dependencies.db ?? database;

const toSupply = (row: SupplyRow): Supply => ({
  id: row.id,
  name: row.name,
  unit: row.unit,
  primary: {
    assignmentId: row.primary_id,
    locationId: row.primary_location_id,
    locationName: row.primary_location_name,
    subsectionId: row.primary_subsection_id,
    subsectionName: row.primary_subsection_name,
    quantity: row.primary_quantity,
  },
  backup:
    row.backup_id &&
    row.backup_location_id &&
    row.backup_location_name &&
    row.backup_subsection_id &&
    row.backup_subsection_name &&
    row.backup_quantity !== null
      ? {
          assignmentId: row.backup_id,
          locationId: row.backup_location_id,
          locationName: row.backup_location_name,
          subsectionId: row.backup_subsection_id,
          subsectionName: row.backup_subsection_name,
          quantity: row.backup_quantity,
        }
      : null,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
});

const assertDistinctAssignments = (
  primary: SupplyAssignmentInput,
  backup?: SupplyAssignmentInput,
): void => {
  if (
    backup &&
    backup.locationId === primary.locationId &&
    backup.subsectionId === primary.subsectionId
  ) {
    throw badRequest(
      'The backup assignment must differ from the primary assignment.',
    );
  }
};

const assertOwnedAssignmentTarget = async (
  client: PoolClient,
  userId: string,
  assignment: SupplyAssignmentInput,
): Promise<void> => {
  const result = await client.query<{ id: string }>(
    `SELECT id
       FROM storage_subsections
      WHERE id = $1
        AND location_id = $2
        AND user_id = $3`,
    [assignment.subsectionId, assignment.locationId, userId],
  );
  if (!result.rows[0]) {
    throw badRequest('The subsection must belong to the selected location.');
  }
};

const insertSupplyAssignment = async (
  client: PoolClient,
  userId: string,
  supplyId: string,
  role: 'primary' | 'backup',
  assignment: SupplyAssignmentInput,
): Promise<void> => {
  await client.query(
    `INSERT INTO supply_assignments (user_id, supply_id, role, location_id, subsection_id, quantity)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      userId,
      supplyId,
      role,
      assignment.locationId,
      assignment.subsectionId,
      assignment.quantity,
    ],
  );
};

type SupplyQueryExecutor = {
  query: Database['query'];
};

const fetchOwnedSupply = async (
  executor: SupplyQueryExecutor,
  userId: string,
  supplyId: string,
): Promise<Supply | undefined> => {
  const result = await executor.query<SupplyRow>(
    `${supplyAssignmentQuery} WHERE s.id = $1 AND s.user_id = $2`,
    [supplyId, userId],
  );
  const row = result.rows[0];
  return row ? toSupply(row) : undefined;
};

export const getSupply = async (
  userId: string,
  supplyId: string,
  dependencies: SuppliesServiceDependencies = {},
): Promise<Supply> => {
  const verifiedUserId = assertAuthenticatedUserId(userId);
  const db = resolveDatabase(dependencies);

  try {
    const supply = await fetchOwnedSupply(db, verifiedUserId, supplyId);
    if (!supply) {
      throw notFound('The supply was not found.');
    }
    return supply;
  } catch (error) {
    throw mapDatabaseError(error) ?? error;
  }
};

export const createSupply = async (
  userId: string,
  input: CreateSupplyInput,
  dependencies: SuppliesServiceDependencies = {},
): Promise<Supply> => {
  const verifiedUserId = assertAuthenticatedUserId(userId);
  const db = resolveDatabase(dependencies);

  assertDistinctAssignments(input.primary, input.backup);

  try {
    return await db.transaction(async (client) => {
      await assertOwnedAssignmentTarget(client, verifiedUserId, input.primary);
      if (input.backup) {
        await assertOwnedAssignmentTarget(client, verifiedUserId, input.backup);
      }

      const inserted = await client.query<{ id: string }>(
        `INSERT INTO supplies (user_id, name, unit)
         VALUES ($1, $2, $3)
         RETURNING id`,
        [verifiedUserId, input.name, input.unit],
      );
      const supplyId = inserted.rows[0]?.id;
      if (!supplyId) {
        throw new Error('Supply insert did not return an identifier.');
      }

      await insertSupplyAssignment(
        client,
        verifiedUserId,
        supplyId,
        'primary',
        input.primary,
      );
      if (input.backup) {
        await insertSupplyAssignment(
          client,
          verifiedUserId,
          supplyId,
          'backup',
          input.backup,
        );
      }

      const created = await fetchOwnedSupply(client, verifiedUserId, supplyId);
      if (!created) {
        throw new Error('Supply insert did not return an identifier.');
      }
      return created;
    });
  } catch (error) {
    throw mapDatabaseError(error) ?? error;
  }
};

export const updateSupply = async (
  userId: string,
  supplyId: string,
  input: UpdateSupplyInput,
  dependencies: SuppliesServiceDependencies = {},
): Promise<Supply> => {
  const verifiedUserId = assertAuthenticatedUserId(userId);
  const db = resolveDatabase(dependencies);

  try {
    return await db.transaction(async (client) => {
      const existing = await client.query<ExistingSupplyStateRow>(
        `SELECT s.name, s.unit, p.location_id, p.subsection_id, p.quantity::text,
                b.location_id AS backup_location_id, b.subsection_id AS backup_subsection_id,
                b.quantity::text AS backup_quantity
           FROM supplies s
           JOIN supply_assignments p
             ON p.supply_id = s.id AND p.user_id = s.user_id AND p.role = 'primary'
           LEFT JOIN supply_assignments b
             ON b.supply_id = s.id AND b.user_id = s.user_id AND b.role = 'backup'
          WHERE s.id = $1 AND s.user_id = $2
          FOR UPDATE OF s`,
        [supplyId, verifiedUserId],
      );
      const current = existing.rows[0];
      if (!current) {
        throw notFound('The supply was not found.');
      }

      const nextPrimary: SupplyAssignmentInput = input.primary ?? {
        locationId: current.location_id,
        subsectionId: current.subsection_id,
        quantity: current.quantity,
      };
      const nextBackup: SupplyAssignmentInput | undefined =
        input.backup ??
        (current.backup_location_id &&
        current.backup_subsection_id &&
        current.backup_quantity !== null
          ? {
              locationId: current.backup_location_id,
              subsectionId: current.backup_subsection_id,
              quantity: current.backup_quantity,
            }
          : undefined);

      assertDistinctAssignments(nextPrimary, nextBackup);
      await assertOwnedAssignmentTarget(client, verifiedUserId, nextPrimary);
      if (nextBackup) {
        await assertOwnedAssignmentTarget(client, verifiedUserId, nextBackup);
      }

      await client.query(
        `UPDATE supplies
            SET name = COALESCE($1, name),
                unit = COALESCE($2, unit),
                updated_at = NOW()
          WHERE id = $3 AND user_id = $4`,
        [input.name ?? null, input.unit ?? null, supplyId, verifiedUserId],
      );

      await client.query(
        `UPDATE supply_assignments
            SET location_id = $1,
                subsection_id = $2,
                quantity = $3,
                updated_at = NOW()
          WHERE supply_id = $4
            AND user_id = $5
            AND role = 'primary'`,
        [
          nextPrimary.locationId,
          nextPrimary.subsectionId,
          nextPrimary.quantity,
          supplyId,
          verifiedUserId,
        ],
      );

      if (input.backup) {
        await client.query(
          `INSERT INTO supply_assignments (user_id, supply_id, role, location_id, subsection_id, quantity)
           VALUES ($1, $2, 'backup', $3, $4, $5)
           ON CONFLICT (supply_id, role) DO UPDATE
             SET location_id = EXCLUDED.location_id,
                 subsection_id = EXCLUDED.subsection_id,
                 quantity = EXCLUDED.quantity,
                 updated_at = NOW()
           WHERE supply_assignments.user_id = EXCLUDED.user_id`,
          [
            verifiedUserId,
            supplyId,
            input.backup.locationId,
            input.backup.subsectionId,
            input.backup.quantity,
          ],
        );
      }

      const updated = await fetchOwnedSupply(client, verifiedUserId, supplyId);
      if (!updated) {
        throw new Error('Supply update did not return an identifier.');
      }
      return updated;
    });
  } catch (error) {
    throw mapDatabaseError(error) ?? error;
  }
};

export const deleteSupply = async (
  userId: string,
  supplyId: string,
  dependencies: SuppliesServiceDependencies = {},
): Promise<void> => {
  const verifiedUserId = assertAuthenticatedUserId(userId);
  const db = resolveDatabase(dependencies);

  try {
    const result = await db.query<{ id: string }>(
      'DELETE FROM supplies WHERE id = $1 AND user_id = $2 RETURNING id',
      [supplyId, verifiedUserId],
    );
    if (!result.rows[0]) {
      throw notFound('The supply was not found.');
    }
  } catch (error) {
    throw mapDatabaseError(error) ?? error;
  }
};

export const deleteBackupAssignment = async (
  userId: string,
  supplyId: string,
  dependencies: SuppliesServiceDependencies = {},
): Promise<Supply> => {
  const verifiedUserId = assertAuthenticatedUserId(userId);
  const db = resolveDatabase(dependencies);

  try {
    return await db.transaction(async (client) => {
      const owned = await client.query<{ id: string }>(
        'SELECT id FROM supplies WHERE id = $1 AND user_id = $2 FOR UPDATE',
        [supplyId, verifiedUserId],
      );
      if (!owned.rows[0]) {
        throw notFound('The supply was not found.');
      }

      const deleted = await client.query<{ id: string }>(
        `DELETE FROM supply_assignments
          WHERE supply_id = $1
            AND user_id = $2
            AND role = 'backup'
          RETURNING id`,
        [supplyId, verifiedUserId],
      );
      if (!deleted.rows[0]) {
        throw notFound('The backup assignment was not found.');
      }

      const updated = await fetchOwnedSupply(client, verifiedUserId, supplyId);
      if (!updated) {
        throw new Error('Backup removal did not return an identifier.');
      }
      return updated;
    });
  } catch (error) {
    throw mapDatabaseError(error) ?? error;
  }
};

export const updatePrimaryQuantity = async (
  userId: string,
  supplyId: string,
  quantity: string,
  dependencies: SuppliesServiceDependencies = {},
): Promise<Supply> => {
  const verifiedUserId = assertAuthenticatedUserId(userId);
  const db = resolveDatabase(dependencies);

  try {
    return await db.transaction(async (client) => {
      const result = await client.query<{ id: string }>(
        `UPDATE supply_assignments
            SET quantity = $1, updated_at = NOW()
          WHERE supply_id = $2
            AND user_id = $3
            AND role = 'primary'
          RETURNING id`,
        [quantity, supplyId, verifiedUserId],
      );
      if (!result.rows[0]) {
        throw notFound('The supply was not found.');
      }

      const updated = await fetchOwnedSupply(client, verifiedUserId, supplyId);
      if (!updated) {
        throw new Error('Quantity update did not return an identifier.');
      }
      return updated;
    });
  } catch (error) {
    throw mapDatabaseError(error) ?? error;
  }
};

export const updateBackupQuantity = async (
  userId: string,
  supplyId: string,
  quantity: string,
  dependencies: SuppliesServiceDependencies = {},
): Promise<Supply> => {
  const verifiedUserId = assertAuthenticatedUserId(userId);
  const db = resolveDatabase(dependencies);

  try {
    return await db.transaction(async (client) => {
      const owned = await client.query<{ id: string }>(
        'SELECT id FROM supplies WHERE id = $1 AND user_id = $2 FOR UPDATE',
        [supplyId, verifiedUserId],
      );
      if (!owned.rows[0]) {
        throw notFound('The supply was not found.');
      }

      const result = await client.query<{ id: string }>(
        `UPDATE supply_assignments
            SET quantity = $1, updated_at = NOW()
          WHERE supply_id = $2
            AND user_id = $3
            AND role = 'backup'
          RETURNING id`,
        [quantity, supplyId, verifiedUserId],
      );
      if (!result.rows[0]) {
        throw conflict('The supply has no backup assignment.');
      }

      const updated = await fetchOwnedSupply(client, verifiedUserId, supplyId);
      if (!updated) {
        throw new Error('Quantity update did not return an identifier.');
      }
      return updated;
    });
  } catch (error) {
    throw mapDatabaseError(error) ?? error;
  }
};
