import { database, type Database } from '../persistence/database.js';
import { mapDatabaseError } from '../shared/database-error.js';
import {
  badRequest,
  conflict,
  notFound,
  unauthorized,
} from '../shared/errors.js';

const AUTHENTICATED_USER_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type StorageSubsection = {
  id: string;
  locationId: string;
  name: string;
  createdAt: string;
  updatedAt: string;
};

export type StorageLocation = {
  id: string;
  name: string;
  subsections: StorageSubsection[];
  createdAt: string;
  updatedAt: string;
};

export type Reassignment = {
  assignmentId: string;
  replacementLocationId: string;
  replacementSubsectionId: string;
};

export type AffectedAssignmentSummary = {
  assignmentId: string;
  supplyId: string;
  supplyName: string;
  role: 'primary' | 'backup';
  locationId: string;
  subsectionId: string;
  quantity: string;
};

export type StorageServiceDependencies = {
  db?: Database;
};

type LocationRow = {
  id: string;
  name: string;
  created_at: Date;
  updated_at: Date;
};

type SubsectionRow = {
  id: string;
  location_id: string;
  name: string;
  created_at: Date;
  updated_at: Date;
};

type LocationListRow = LocationRow & {
  subsection_id: string | null;
  subsection_location_id: string | null;
  subsection_name: string | null;
  subsection_created_at: Date | null;
  subsection_updated_at: Date | null;
};

type AffectedAssignmentRow = {
  id: string;
  supply_id: string;
  supply_name: string;
  role: 'primary' | 'backup';
  location_id: string;
  subsection_id: string;
  quantity: string;
};

const assertAuthenticatedUserId = (userId: string): string => {
  if (!AUTHENTICATED_USER_ID_PATTERN.test(userId)) {
    throw unauthorized();
  }
  return userId;
};

const resolveDatabase = (dependencies: StorageServiceDependencies): Database =>
  dependencies.db ?? database;

const toSubsection = (row: SubsectionRow): StorageSubsection => ({
  id: row.id,
  locationId: row.location_id,
  name: row.name,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
});

const toLocation = (
  row: LocationRow,
  subsections: SubsectionRow[] = [],
): StorageLocation => ({
  id: row.id,
  name: row.name,
  subsections: subsections.map(toSubsection),
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
});

const toAffectedAssignmentSummary = (
  assignment: AffectedAssignmentRow,
): AffectedAssignmentSummary => ({
  assignmentId: assignment.id,
  supplyId: assignment.supply_id,
  supplyName: assignment.supply_name,
  role: assignment.role,
  locationId: assignment.location_id,
  subsectionId: assignment.subsection_id,
  quantity: assignment.quantity,
});

const applyReassignmentDelete = async (
  userId: string,
  targetType: 'location' | 'subsection',
  targetId: string,
  reassignments: Reassignment[],
  dependencies: StorageServiceDependencies = {},
): Promise<void> => {
  const verifiedUserId = assertAuthenticatedUserId(userId);
  const db = resolveDatabase(dependencies);

  try {
    await db.transaction(async (client) => {
      if (targetType === 'location') {
        const targetResult = await client.query<{ id: string }>(
          'SELECT id FROM storage_locations WHERE id = $1 AND user_id = $2 FOR UPDATE',
          [targetId, verifiedUserId],
        );
        if (!targetResult.rows[0]) {
          throw notFound('The storage location was not found.');
        }
      } else {
        const targetResult = await client.query<{ id: string }>(
          'SELECT id FROM storage_subsections WHERE id = $1 AND user_id = $2 FOR UPDATE',
          [targetId, verifiedUserId],
        );
        if (!targetResult.rows[0]) {
          throw notFound('The storage subsection was not found.');
        }
      }

      const targetColumn =
        targetType === 'location' ? 'location_id' : 'subsection_id';
      const affectedResult = await client.query<AffectedAssignmentRow>(
        `SELECT a.id, a.supply_id, s.name AS supply_name, a.role,
                a.location_id, a.subsection_id, a.quantity::text
           FROM supply_assignments a
           JOIN supplies s ON s.id = a.supply_id AND s.user_id = a.user_id
          WHERE a.user_id = $1
            AND a.${targetColumn} = $2
          ORDER BY s.name, a.role`,
        [verifiedUserId, targetId],
      );

      const affected = affectedResult.rows;
      const affectedIds = new Set(affected.map((assignment) => assignment.id));
      const suppliedIds = new Set(
        reassignments.map((assignment) => assignment.assignmentId),
      );
      const missing = affected.filter(
        (assignment) => !suppliedIds.has(assignment.id),
      );
      const extra = reassignments.filter(
        (assignment) => !affectedIds.has(assignment.assignmentId),
      );

      if (
        missing.length > 0 ||
        extra.length > 0 ||
        suppliedIds.size !== reassignments.length
      ) {
        throw conflict(
          'Every affected assignment requires exactly one replacement.',
          {
            affectedAssignments: affected.map(toAffectedAssignmentSummary),
          },
        );
      }

      for (const replacement of reassignments) {
        if (
          replacement.replacementLocationId === targetId ||
          replacement.replacementSubsectionId === targetId
        ) {
          throw badRequest(
            'An assignment cannot be reassigned to the resource being deleted.',
          );
        }

        const subsectionResult = await client.query<{ id: string }>(
          `SELECT id
             FROM storage_subsections
            WHERE id = $1
              AND location_id = $2
              AND user_id = $3`,
          [
            replacement.replacementSubsectionId,
            replacement.replacementLocationId,
            verifiedUserId,
          ],
        );
        if (!subsectionResult.rows[0]) {
          throw badRequest(
            'A replacement subsection must belong to its replacement location.',
          );
        }

        const updated = await client.query(
          `UPDATE supply_assignments
              SET location_id = $1, subsection_id = $2, updated_at = NOW()
            WHERE id = $3 AND user_id = $4`,
          [
            replacement.replacementLocationId,
            replacement.replacementSubsectionId,
            replacement.assignmentId,
            verifiedUserId,
          ],
        );
        if (updated.rowCount !== 1) {
          throw badRequest('Affected assignment could not be updated.');
        }
      }

      const affectedSupplyIds = [
        ...new Set(affected.map((assignment) => assignment.supply_id)),
      ];
      if (affectedSupplyIds.length > 0) {
        const collisionResult = await client.query<{ supply_id: string }>(
          `SELECT p.supply_id
             FROM supply_assignments p
             JOIN supply_assignments b
               ON b.supply_id = p.supply_id
              AND b.user_id = p.user_id
              AND b.role = 'backup'
            WHERE p.user_id = $1
              AND p.role = 'primary'
              AND p.supply_id = ANY($2::uuid[])
              AND p.location_id = b.location_id
              AND p.subsection_id = b.subsection_id
            LIMIT 1`,
          [verifiedUserId, affectedSupplyIds],
        );
        if (collisionResult.rows[0]) {
          throw badRequest(
            'The backup assignment must differ from the primary assignment.',
          );
        }
      }

      if (targetType === 'location') {
        await client.query(
          'DELETE FROM storage_subsections WHERE location_id = $1 AND user_id = $2',
          [targetId, verifiedUserId],
        );
        const deleted = await client.query(
          'DELETE FROM storage_locations WHERE id = $1 AND user_id = $2',
          [targetId, verifiedUserId],
        );
        if (deleted.rowCount !== 1) {
          throw notFound('The storage location was not found.');
        }
      } else {
        const deleted = await client.query(
          'DELETE FROM storage_subsections WHERE id = $1 AND user_id = $2',
          [targetId, verifiedUserId],
        );
        if (deleted.rowCount !== 1) {
          throw notFound('The storage subsection was not found.');
        }
      }
    });
  } catch (error) {
    throw mapDatabaseError(error) ?? error;
  }
};

export const listLocations = async (
  userId: string,
  dependencies: StorageServiceDependencies = {},
): Promise<StorageLocation[]> => {
  const verifiedUserId = assertAuthenticatedUserId(userId);
  const db = resolveDatabase(dependencies);

  const result = await db.query<LocationListRow>(
    `SELECT l.id, l.name, l.created_at, l.updated_at,
            s.id AS subsection_id, s.location_id AS subsection_location_id,
            s.name AS subsection_name, s.created_at AS subsection_created_at,
            s.updated_at AS subsection_updated_at
       FROM storage_locations l
       LEFT JOIN storage_subsections s
         ON s.location_id = l.id AND s.user_id = l.user_id
      WHERE l.user_id = $1
      ORDER BY l.name, l.id, s.name, s.id`,
    [verifiedUserId],
  );

  const locations = new Map<string, StorageLocation>();
  for (const row of result.rows) {
    const location = locations.get(row.id) ?? toLocation(row, []);
    if (
      row.subsection_id &&
      row.subsection_location_id &&
      row.subsection_name &&
      row.subsection_created_at &&
      row.subsection_updated_at
    ) {
      location.subsections.push(
        toSubsection({
          id: row.subsection_id,
          location_id: row.subsection_location_id,
          name: row.subsection_name,
          created_at: row.subsection_created_at,
          updated_at: row.subsection_updated_at,
        }),
      );
    }
    locations.set(row.id, location);
  }

  return [...locations.values()];
};

export const createLocation = async (
  userId: string,
  name: string,
  dependencies: StorageServiceDependencies = {},
): Promise<StorageLocation> => {
  const verifiedUserId = assertAuthenticatedUserId(userId);
  const db = resolveDatabase(dependencies);

  try {
    const result = await db.query<LocationRow>(
      `INSERT INTO storage_locations (user_id, name)
       VALUES ($1, $2)
       RETURNING id, name, created_at, updated_at`,
      [verifiedUserId, name],
    );
    const location = result.rows[0];
    if (!location) {
      throw new Error('Location insert did not return an identifier.');
    }
    return toLocation(location);
  } catch (error) {
    throw mapDatabaseError(error) ?? error;
  }
};

export const renameLocation = async (
  userId: string,
  locationId: string,
  name: string,
  dependencies: StorageServiceDependencies = {},
): Promise<StorageLocation> => {
  const verifiedUserId = assertAuthenticatedUserId(userId);
  const db = resolveDatabase(dependencies);

  try {
    const result = await db.query<LocationRow>(
      `UPDATE storage_locations
          SET name = $1, updated_at = NOW()
        WHERE id = $2 AND user_id = $3
        RETURNING id, name, created_at, updated_at`,
      [name, locationId, verifiedUserId],
    );
    const location = result.rows[0];
    if (!location) {
      throw notFound('The storage location was not found.');
    }
    return toLocation(location);
  } catch (error) {
    throw mapDatabaseError(error) ?? error;
  }
};

export const deleteLocation = async (
  userId: string,
  locationId: string,
  reassignments: Reassignment[],
  dependencies: StorageServiceDependencies = {},
): Promise<void> =>
  applyReassignmentDelete(
    userId,
    'location',
    locationId,
    reassignments,
    dependencies,
  );

export const createSubsection = async (
  userId: string,
  locationId: string,
  name: string,
  dependencies: StorageServiceDependencies = {},
): Promise<StorageSubsection> => {
  const verifiedUserId = assertAuthenticatedUserId(userId);
  const db = resolveDatabase(dependencies);

  try {
    const result = await db.query<SubsectionRow>(
      `INSERT INTO storage_subsections (user_id, location_id, name)
       SELECT user_id, id, $3
         FROM storage_locations
        WHERE id = $1 AND user_id = $2
       RETURNING id, location_id, name, created_at, updated_at`,
      [locationId, verifiedUserId, name],
    );
    const subsection = result.rows[0];
    if (!subsection) {
      throw notFound('The storage location was not found.');
    }
    return toSubsection(subsection);
  } catch (error) {
    throw mapDatabaseError(error) ?? error;
  }
};

export const renameSubsection = async (
  userId: string,
  subsectionId: string,
  name: string,
  dependencies: StorageServiceDependencies = {},
): Promise<StorageSubsection> => {
  const verifiedUserId = assertAuthenticatedUserId(userId);
  const db = resolveDatabase(dependencies);

  try {
    const result = await db.query<SubsectionRow>(
      `UPDATE storage_subsections
          SET name = $1, updated_at = NOW()
        WHERE id = $2 AND user_id = $3
        RETURNING id, location_id, name, created_at, updated_at`,
      [name, subsectionId, verifiedUserId],
    );
    const subsection = result.rows[0];
    if (!subsection) {
      throw notFound('The storage subsection was not found.');
    }
    return toSubsection(subsection);
  } catch (error) {
    throw mapDatabaseError(error) ?? error;
  }
};

export const deleteSubsection = async (
  userId: string,
  subsectionId: string,
  reassignments: Reassignment[],
  dependencies: StorageServiceDependencies = {},
): Promise<void> =>
  applyReassignmentDelete(
    userId,
    'subsection',
    subsectionId,
    reassignments,
    dependencies,
  );
