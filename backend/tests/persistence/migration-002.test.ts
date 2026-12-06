import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closePool, getPool, query } from '../../src/persistence/database.js';
import { migrate } from '../../src/persistence/migrations.js';
import { mapDatabaseError } from '../../src/shared/database-error.js';

const testDatabaseUrl = process.env.TEST_DATABASE_URL;

const originalEnvironment = {
  databaseUrl: process.env.DATABASE_URL,
  legacyOwnerMobile: process.env.LEGACY_OWNER_MOBILE,
};

const resetSchema = async (): Promise<void> => {
  await query(`
    DROP TABLE IF EXISTS supply_assignments CASCADE;
    DROP TABLE IF EXISTS supplies CASCADE;
    DROP TABLE IF EXISTS storage_subsections CASCADE;
    DROP TABLE IF EXISTS storage_locations CASCADE;
    DROP TABLE IF EXISTS auth_rate_limits CASCADE;
    DROP TABLE IF EXISTS users CASCADE;
    DROP TABLE IF EXISTS schema_migrations CASCADE;
  `);
};

const seedMigration001WithLegacyData = async () => {
  const initialMigrationSql = await readFile(
    path.resolve(process.cwd(), 'migrations/001_initial.sql'),
    'utf8',
  );
  await query(initialMigrationSql);
  await query("INSERT INTO schema_migrations (version) VALUES ('001_initial')");

  const kitchenResult = await query<{ id: string }>(
    "INSERT INTO storage_locations (name) VALUES ('Kitchen Cabinet') RETURNING id",
  );
  const pantryResult = await query<{ id: string }>(
    "INSERT INTO storage_locations (name) VALUES ('Utility Closet') RETURNING id",
  );
  const kitchenId = kitchenResult.rows[0]!.id;
  const pantryId = pantryResult.rows[0]!.id;

  const topShelfResult = await query<{ id: string }>(
    "INSERT INTO storage_subsections (location_id, name) VALUES ($1, 'Top Shelf') RETURNING id",
    [kitchenId],
  );
  const binResult = await query<{ id: string }>(
    "INSERT INTO storage_subsections (location_id, name) VALUES ($1, 'Reserve Bin') RETURNING id",
    [pantryId],
  );
  const topShelfId = topShelfResult.rows[0]!.id;
  const binId = binResult.rows[0]!.id;

  const oatsResult = await query<{ id: string }>(
    "INSERT INTO supplies (name, unit) VALUES ('Rolled Oats', 'g') RETURNING id",
  );
  const soapResult = await query<{ id: string }>(
    "INSERT INTO supplies (name, unit) VALUES ('Dish Soap', 'bottle') RETURNING id",
  );
  const oatsId = oatsResult.rows[0]!.id;
  const soapId = soapResult.rows[0]!.id;

  await query(
    `INSERT INTO supply_assignments (supply_id, role, location_id, subsection_id, quantity)
     VALUES ($1, 'primary', $2, $3, 450.5),
            ($1, 'backup', $4, $5, 1000),
            ($6, 'primary', $2, $3, 0)`,
    [oatsId, kitchenId, topShelfId, pantryId, binId, soapId],
  );

  return { kitchenId, pantryId, topShelfId, binId, oatsId, soapId };
};

describe.skipIf(!testDatabaseUrl)(
  'Migration 002 PostgreSQL integration',
  () => {
    beforeEach(async () => {
      process.env.DATABASE_URL = testDatabaseUrl;
      delete process.env.LEGACY_OWNER_MOBILE;
      await resetSchema();
    });

    afterEach(async () => {
      delete process.env.LEGACY_OWNER_MOBILE;
    });

    afterAll(async () => {
      if (testDatabaseUrl) {
        process.env.DATABASE_URL = testDatabaseUrl;
        await resetSchema();
      }
      await closePool();

      if (originalEnvironment.databaseUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = originalEnvironment.databaseUrl;
      }

      if (originalEnvironment.legacyOwnerMobile === undefined) {
        delete process.env.LEGACY_OWNER_MOBILE;
      } else {
        process.env.LEGACY_OWNER_MOBILE = originalEnvironment.legacyOwnerMobile;
      }
    });

    it('applies 001 and 002 cleanly on an empty database without LEGACY_OWNER_MOBILE and creates zero users or inventory rows', async () => {
      await migrate();

      const applied = await query<{ version: string }>(
        'SELECT version FROM schema_migrations ORDER BY version',
      );
      expect(applied.rows.map((row) => row.version)).toEqual([
        '001_initial',
        '002_phase1_multi_user',
      ]);

      const counts = await query<{
        users_count: string;
        rate_limits_count: string;
        locations_count: string;
        subsections_count: string;
        supplies_count: string;
        assignments_count: string;
      }>(`
        SELECT
          (SELECT COUNT(*)::text FROM users) AS users_count,
          (SELECT COUNT(*)::text FROM auth_rate_limits) AS rate_limits_count,
          (SELECT COUNT(*)::text FROM storage_locations) AS locations_count,
          (SELECT COUNT(*)::text FROM storage_subsections) AS subsections_count,
          (SELECT COUNT(*)::text FROM supplies) AS supplies_count,
          (SELECT COUNT(*)::text FROM supply_assignments) AS assignments_count
      `);

      expect(counts.rows[0]).toEqual({
        users_count: '0',
        rate_limits_count: '0',
        locations_count: '0',
        subsections_count: '0',
        supplies_count: '0',
        assignments_count: '0',
      });

      await expect(
        query("INSERT INTO users (mobile_number) VALUES ('+14155552671')"),
      ).rejects.toMatchObject({ code: '23514' });

      await expect(
        query(
          "INSERT INTO auth_rate_limits (bucket_key, window_start, count, expires_at) VALUES ('ip:127.0.0.1', NOW(), 0, NOW() + INTERVAL '15 minutes')",
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('migrates PIN-era inventory data to the designated +91 user with firebase_uid = NULL and zero data loss, and is idempotent on re-run', async () => {
      const seeded = await seedMigration001WithLegacyData();
      process.env.LEGACY_OWNER_MOBILE = '+919876543210';

      await migrate();

      const usersResult = await query<{
        id: string;
        mobile_number: string;
        firebase_uid: string | null;
      }>('SELECT id, mobile_number, firebase_uid FROM users');

      expect(usersResult.rows).toHaveLength(1);
      const owner = usersResult.rows[0]!;
      expect(owner.mobile_number).toBe('+919876543210');
      expect(owner.firebase_uid).toBeNull();

      const locations = await query<{ id: string; user_id: string }>(
        'SELECT id, user_id FROM storage_locations ORDER BY name',
      );
      expect(locations.rows).toEqual([
        { id: seeded.kitchenId, user_id: owner.id },
        { id: seeded.pantryId, user_id: owner.id },
      ]);

      const subsections = await query<{ id: string; user_id: string }>(
        'SELECT id, user_id FROM storage_subsections ORDER BY name',
      );
      expect(subsections.rows).toEqual([
        { id: seeded.binId, user_id: owner.id },
        { id: seeded.topShelfId, user_id: owner.id },
      ]);

      const supplies = await query<{
        id: string;
        user_id: string;
        name: string;
        unit: string;
      }>('SELECT id, user_id, name, unit FROM supplies ORDER BY name');
      expect(supplies.rows).toEqual([
        {
          id: seeded.soapId,
          user_id: owner.id,
          name: 'Dish Soap',
          unit: 'bottle',
        },
        {
          id: seeded.oatsId,
          user_id: owner.id,
          name: 'Rolled Oats',
          unit: 'g',
        },
      ]);

      const assignments = await query<{
        supply_id: string;
        role: string;
        user_id: string;
        quantity: string;
      }>(
        'SELECT supply_id, role, user_id, quantity::text FROM supply_assignments ORDER BY quantity::numeric',
      );
      expect(assignments.rows).toEqual([
        {
          supply_id: seeded.soapId,
          role: 'primary',
          user_id: owner.id,
          quantity: '0',
        },
        {
          supply_id: seeded.oatsId,
          role: 'primary',
          user_id: owner.id,
          quantity: '450.5',
        },
        {
          supply_id: seeded.oatsId,
          role: 'backup',
          user_id: owner.id,
          quantity: '1000',
        },
      ]);

      // Re-running migrate() after 002 is applied (even without LEGACY_OWNER_MOBILE) is a safe no-op
      delete process.env.LEGACY_OWNER_MOBILE;
      await migrate();

      const usersAfterRerun = await query<{ id: string }>(
        'SELECT id FROM users',
      );
      expect(usersAfterRerun.rows).toEqual([{ id: owner.id }]);
    });

    it.each([undefined, '', '9876543210', '+915876543210', '+14155552671'])(
      'rolls back 002 atomically when PIN-era rows exist and LEGACY_OWNER_MOBILE is %s',
      async (invalidMobile) => {
        await seedMigration001WithLegacyData();
        if (invalidMobile === undefined) {
          delete process.env.LEGACY_OWNER_MOBILE;
        } else {
          process.env.LEGACY_OWNER_MOBILE = invalidMobile;
        }

        await expect(migrate()).rejects.toThrow(/LEGACY_OWNER_MOBILE/);

        const applied = await query<{ version: string }>(
          'SELECT version FROM schema_migrations ORDER BY version',
        );
        expect(applied.rows.map((row) => row.version)).toEqual(['001_initial']);

        const usersTableCheck = await query<{ regclass: string | null }>(
          "SELECT to_regclass('public.users')::text AS regclass",
        );
        expect(usersTableCheck.rows[0]?.regclass).toBeNull();

        const userIdColumnCheck = await query<{ column_name: string }>(
          `SELECT column_name
             FROM information_schema.columns
            WHERE table_schema = 'public'
              AND table_name = 'storage_locations'
              AND column_name = 'user_id'`,
        );
        expect(userIdColumnCheck.rows).toHaveLength(0);

        const intactSupplies = await query<{ count: string }>(
          'SELECT COUNT(*)::text AS count FROM supplies',
        );
        expect(intactSupplies.rows[0]?.count).toBe('2');
      },
    );

    it('enforces composite cross-tenant foreign keys, allows cross-user duplicate supply names, and maps same-user case-insensitive duplicates to 409 SUPPLY_NAME_CONFLICT', async () => {
      await migrate();
      expect(getPool().options.max).toBe(3);

      const userAResult = await query<{ id: string }>(
        "INSERT INTO users (mobile_number) VALUES ('+919876543210') RETURNING id",
      );
      const userBResult = await query<{ id: string }>(
        "INSERT INTO users (mobile_number) VALUES ('+919876543211') RETURNING id",
      );
      const userAId = userAResult.rows[0]!.id;
      const userBId = userBResult.rows[0]!.id;

      const locAResult = await query<{ id: string }>(
        "INSERT INTO storage_locations (user_id, name) VALUES ($1, 'Kitchen') RETURNING id",
        [userAId],
      );
      const locBResult = await query<{ id: string }>(
        "INSERT INTO storage_locations (user_id, name) VALUES ($1, 'Kitchen') RETURNING id",
        [userBId],
      );
      const locAId = locAResult.rows[0]!.id;
      const locBId = locBResult.rows[0]!.id;

      const subAResult = await query<{ id: string }>(
        "INSERT INTO storage_subsections (user_id, location_id, name) VALUES ($1, $2, 'Shelf 1') RETURNING id",
        [userAId, locAId],
      );
      const subBResult = await query<{ id: string }>(
        "INSERT INTO storage_subsections (user_id, location_id, name) VALUES ($1, $2, 'Shelf 1') RETURNING id",
        [userBId, locBId],
      );
      const subAId = subAResult.rows[0]!.id;
      const subBId = subBResult.rows[0]!.id;

      // Cross-tenant subsection -> location FK rejected
      await expect(
        query(
          "INSERT INTO storage_subsections (user_id, location_id, name) VALUES ($1, $2, 'Cross Shelf')",
          [userBId, locAId],
        ),
      ).rejects.toMatchObject({ code: '23503' });

      // Both users can insert supplies with the exact same name
      const supplyAResult = await query<{ id: string }>(
        "INSERT INTO supplies (user_id, name, unit) VALUES ($1, 'Oats', 'g') RETURNING id",
        [userAId],
      );
      const supplyBResult = await query<{ id: string }>(
        "INSERT INTO supplies (user_id, name, unit) VALUES ($1, 'Oats', 'g') RETURNING id",
        [userBId],
      );
      const supplyAId = supplyAResult.rows[0]!.id;
      const supplyBId = supplyBResult.rows[0]!.id;

      // Same-user case-insensitive duplicate supply name is rejected and mapped to 409 SUPPLY_NAME_CONFLICT
      let duplicateError: unknown;
      try {
        await query(
          "INSERT INTO supplies (user_id, name, unit) VALUES ($1, 'oats', 'kg')",
          [userAId],
        );
      } catch (error) {
        duplicateError = error;
      }

      expect(duplicateError).toBeDefined();
      const mappedConflict = mapDatabaseError(duplicateError);
      expect(mappedConflict?.statusCode).toBe(409);
      expect(mappedConflict?.code).toBe('SUPPLY_NAME_CONFLICT');
      expect(mappedConflict?.message).toBe(
        'A supply with this name already exists.',
      );

      // Cross-tenant supply_assignments FKs rejected
      await expect(
        query(
          "INSERT INTO supply_assignments (user_id, supply_id, role, location_id, subsection_id, quantity) VALUES ($1, $2, 'primary', $3, $4, 100)",
          [userBId, supplyAId, locBId, subBId],
        ),
      ).rejects.toMatchObject({ code: '23503' });

      await expect(
        query(
          "INSERT INTO supply_assignments (user_id, supply_id, role, location_id, subsection_id, quantity) VALUES ($1, $2, 'primary', $3, $4, 100)",
          [userAId, supplyAId, locBId, subBId],
        ),
      ).rejects.toMatchObject({ code: '23503' });

      // Valid same-tenant supply_assignments succeed and cascade on supply deletion
      await query(
        "INSERT INTO supply_assignments (user_id, supply_id, role, location_id, subsection_id, quantity) VALUES ($1, $2, 'primary', $3, $4, 250)",
        [userAId, supplyAId, locAId, subAId],
      );
      await query(
        "INSERT INTO supply_assignments (user_id, supply_id, role, location_id, subsection_id, quantity) VALUES ($1, $2, 'primary', $3, $4, 500)",
        [userBId, supplyBId, locBId, subBId],
      );

      await query('DELETE FROM supplies WHERE id = $1 AND user_id = $2', [
        supplyAId,
        userAId,
      ]);

      const remainingAssignments = await query<{
        supply_id: string;
        user_id: string;
      }>('SELECT supply_id, user_id FROM supply_assignments');
      expect(remainingAssignments.rows).toEqual([
        { supply_id: supplyBId, user_id: userBId },
      ]);
    });
  },
);
