import { database, type Database } from '../persistence/database.js';
import { mapDatabaseError } from '../shared/database-error.js';
import { unauthorized } from '../shared/errors.js';
import { parseUuid, type SupplyUnit } from '../shared/validation.js';

const AUTHENTICATED_USER_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type InventoryAssignment = {
  assignmentId: string;
  locationId: string;
  locationName: string;
  subsectionId: string;
  subsectionName: string;
  quantity: string;
};

export type PrimaryInventoryItem = {
  id: string;
  name: string;
  unit: SupplyUnit;
  primary: InventoryAssignment;
};

export type BackupInventoryItem = {
  id: string;
  name: string;
  unit: SupplyUnit;
  backup: InventoryAssignment;
};

export type ListSuppliesFilters = {
  search?: string;
  primaryLocationId?: string;
  primarySubsectionId?: string;
  outOfStock?: boolean;
};

export type ListBackupInventoryFilters = {
  backupLocationId?: string;
  search?: string;
};

export type InventoryServiceDependencies = {
  db?: Database;
};

type PrimaryInventoryRow = {
  id: string;
  name: string;
  unit: SupplyUnit;
  primary_id: string;
  primary_location_id: string;
  primary_location_name: string;
  primary_subsection_id: string;
  primary_subsection_name: string;
  primary_quantity: string;
};

type BackupInventoryRow = {
  id: string;
  name: string;
  unit: SupplyUnit;
  backup_id: string;
  backup_location_id: string;
  backup_location_name: string;
  backup_subsection_id: string;
  backup_subsection_name: string;
  backup_quantity: string;
};

const primaryProjectionQuery = `
  SELECT s.id,
         s.name,
         s.unit,
         p.id AS primary_id,
         p.location_id AS primary_location_id,
         pl.name AS primary_location_name,
         p.subsection_id AS primary_subsection_id,
         ps.name AS primary_subsection_name,
         p.quantity::text AS primary_quantity
    FROM supplies s
    JOIN supply_assignments p
      ON p.supply_id = s.id AND p.user_id = s.user_id AND p.role = 'primary'
    JOIN storage_locations pl
      ON pl.id = p.location_id AND pl.user_id = s.user_id
    JOIN storage_subsections ps
      ON ps.id = p.subsection_id AND ps.location_id = p.location_id AND ps.user_id = s.user_id
    LEFT JOIN supply_assignments b
      ON b.supply_id = s.id AND b.user_id = s.user_id AND b.role = 'backup'`;

const backupProjectionQuery = `
  SELECT s.id,
         s.name,
         s.unit,
         b.id AS backup_id,
         b.location_id AS backup_location_id,
         bl.name AS backup_location_name,
         b.subsection_id AS backup_subsection_id,
         bs.name AS backup_subsection_name,
         b.quantity::text AS backup_quantity
    FROM supplies s
    JOIN supply_assignments b
      ON b.supply_id = s.id AND b.user_id = s.user_id AND b.role = 'backup'
    JOIN storage_locations bl
      ON bl.id = b.location_id AND bl.user_id = s.user_id
    JOIN storage_subsections bs
      ON bs.id = b.subsection_id AND bs.location_id = b.location_id AND bs.user_id = s.user_id`;

const assertAuthenticatedUserId = (userId: string): string => {
  if (!AUTHENTICATED_USER_ID_PATTERN.test(userId)) {
    throw unauthorized();
  }
  return userId;
};

const resolveDatabase = (
  dependencies: InventoryServiceDependencies,
): Database => dependencies.db ?? database;

const escapeLikePattern = (value: string): string =>
  value.replace(/[\\%_]/g, '\\$&');

const toPrimaryInventoryItem = (
  row: PrimaryInventoryRow,
): PrimaryInventoryItem => ({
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
});

const toBackupInventoryItem = (
  row: BackupInventoryRow,
): BackupInventoryItem => ({
  id: row.id,
  name: row.name,
  unit: row.unit,
  backup: {
    assignmentId: row.backup_id,
    locationId: row.backup_location_id,
    locationName: row.backup_location_name,
    subsectionId: row.backup_subsection_id,
    subsectionName: row.backup_subsection_name,
    quantity: row.backup_quantity,
  },
});

export const listSupplies = async (
  userId: string,
  filters: ListSuppliesFilters = {},
  dependencies: InventoryServiceDependencies = {},
): Promise<PrimaryInventoryItem[]> => {
  const verifiedUserId = assertAuthenticatedUserId(userId);
  const db = resolveDatabase(dependencies);

  const conditions: string[] = [
    's.user_id = $1',
    'p.user_id = $1',
    "p.role = 'primary'",
  ];
  const values: unknown[] = [verifiedUserId];

  if (filters.search !== undefined && filters.search.length > 0) {
    values.push(`%${escapeLikePattern(filters.search)}%`);
    conditions.push(`LOWER(s.name) LIKE LOWER($${values.length}) ESCAPE '\\'`);
  }

  if (filters.primaryLocationId !== undefined) {
    values.push(parseUuid(filters.primaryLocationId, 'primaryLocationId'));
    conditions.push(`p.location_id = $${values.length}`);
  }

  if (filters.primarySubsectionId !== undefined) {
    values.push(parseUuid(filters.primarySubsectionId, 'primarySubsectionId'));
    conditions.push(`p.subsection_id = $${values.length}`);
  }

  if (filters.outOfStock === true) {
    conditions.push('p.quantity = 0 AND (b.id IS NULL OR b.quantity = 0)');
  }

  try {
    const result = await db.query<PrimaryInventoryRow>(
      `${primaryProjectionQuery} WHERE ${conditions.join(' AND ')} ORDER BY LOWER(s.name), s.id`,
      values,
    );
    return result.rows.map(toPrimaryInventoryItem);
  } catch (error) {
    throw mapDatabaseError(error) ?? error;
  }
};

export const listBackupInventory = async (
  userId: string,
  filters: ListBackupInventoryFilters = {},
  dependencies: InventoryServiceDependencies = {},
): Promise<BackupInventoryItem[]> => {
  const verifiedUserId = assertAuthenticatedUserId(userId);
  const db = resolveDatabase(dependencies);

  const conditions: string[] = [
    's.user_id = $1',
    'b.user_id = $1',
    "b.role = 'backup'",
  ];
  const values: unknown[] = [verifiedUserId];

  if (filters.backupLocationId !== undefined) {
    values.push(parseUuid(filters.backupLocationId, 'backupLocationId'));
    conditions.push(`b.location_id = $${values.length}`);
  }

  if (filters.search !== undefined && filters.search.length > 0) {
    values.push(`%${escapeLikePattern(filters.search)}%`);
    conditions.push(`LOWER(s.name) LIKE LOWER($${values.length}) ESCAPE '\\'`);
  }

  try {
    const result = await db.query<BackupInventoryRow>(
      `${backupProjectionQuery} WHERE ${conditions.join(' AND ')} ORDER BY LOWER(s.name), s.id`,
      values,
    );
    return result.rows.map(toBackupInventoryItem);
  } catch (error) {
    throw mapDatabaseError(error) ?? error;
  }
};
