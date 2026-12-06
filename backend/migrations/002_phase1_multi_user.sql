CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  mobile_number TEXT UNIQUE NOT NULL CHECK (mobile_number ~ '^\+91[6-9][0-9]{9}$'),
  firebase_uid TEXT UNIQUE NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS auth_rate_limits (
  bucket_key TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  count INTEGER NOT NULL CHECK (count >= 1),
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (bucket_key, window_start)
);

CREATE INDEX IF NOT EXISTS auth_rate_limits_expires_at_idx
  ON auth_rate_limits (expires_at);

ALTER TABLE storage_locations
  ADD COLUMN IF NOT EXISTS user_id UUID;

ALTER TABLE storage_subsections
  ADD COLUMN IF NOT EXISTS user_id UUID;

ALTER TABLE supplies
  ADD COLUMN IF NOT EXISTS user_id UUID;

ALTER TABLE supply_assignments
  ADD COLUMN IF NOT EXISTS user_id UUID;

DO $$
DECLARE
  has_unowned_rows BOOLEAN;
  legacy_mobile TEXT;
  legacy_user_id UUID;
BEGIN
  SELECT (
    EXISTS (SELECT 1 FROM storage_locations WHERE user_id IS NULL)
    OR EXISTS (SELECT 1 FROM storage_subsections WHERE user_id IS NULL)
    OR EXISTS (SELECT 1 FROM supplies WHERE user_id IS NULL)
    OR EXISTS (SELECT 1 FROM supply_assignments WHERE user_id IS NULL)
  )
  INTO has_unowned_rows;

  IF has_unowned_rows THEN
    legacy_mobile := current_setting('app.legacy_owner_mobile', true);

    IF legacy_mobile IS NULL OR legacy_mobile !~ '^\+91[6-9][0-9]{9}$' THEN
      RAISE EXCEPTION
        'LEGACY_OWNER_MOBILE must be set to a valid +91 E.164 Indian mobile number when migrating existing PIN-era inventory records.';
    END IF;

    INSERT INTO users (mobile_number, firebase_uid)
    VALUES (legacy_mobile, NULL)
    ON CONFLICT (mobile_number) DO UPDATE
      SET updated_at = users.updated_at
    RETURNING id INTO legacy_user_id;

    UPDATE storage_locations
    SET user_id = legacy_user_id
    WHERE user_id IS NULL;

    UPDATE storage_subsections
    SET user_id = legacy_user_id
    WHERE user_id IS NULL;

    UPDATE supplies
    SET user_id = legacy_user_id
    WHERE user_id IS NULL;

    UPDATE supply_assignments
    SET user_id = legacy_user_id
    WHERE user_id IS NULL;
  END IF;
END
$$;

ALTER TABLE supply_assignments
  DROP CONSTRAINT IF EXISTS supply_assignments_subsection_id_location_id_fkey,
  DROP CONSTRAINT IF EXISTS supply_assignments_location_id_fkey,
  DROP CONSTRAINT IF EXISTS supply_assignments_supply_id_fkey;

ALTER TABLE storage_subsections
  DROP CONSTRAINT IF EXISTS storage_subsections_id_location_id_key,
  DROP CONSTRAINT IF EXISTS storage_subsections_location_id_fkey;

ALTER TABLE supplies
  DROP CONSTRAINT IF EXISTS supplies_name_key;

DROP INDEX IF EXISTS supplies_name_lower_idx;
DROP INDEX IF EXISTS supply_assignments_primary_location_idx;
DROP INDEX IF EXISTS supply_assignments_primary_subsection_idx;
DROP INDEX IF EXISTS supply_assignments_backup_location_idx;

ALTER TABLE storage_locations
  ALTER COLUMN user_id SET NOT NULL;

ALTER TABLE storage_subsections
  ALTER COLUMN user_id SET NOT NULL;

ALTER TABLE supplies
  ALTER COLUMN user_id SET NOT NULL;

ALTER TABLE supply_assignments
  ALTER COLUMN user_id SET NOT NULL;

ALTER TABLE storage_locations
  ADD CONSTRAINT storage_locations_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users(id),
  ADD CONSTRAINT storage_locations_id_user_id_key
    UNIQUE (id, user_id);

ALTER TABLE storage_subsections
  ADD CONSTRAINT storage_subsections_id_location_id_user_id_key
    UNIQUE (id, location_id, user_id),
  ADD CONSTRAINT storage_subsections_location_id_user_id_fkey
    FOREIGN KEY (location_id, user_id)
    REFERENCES storage_locations(id, user_id);

ALTER TABLE supplies
  ADD CONSTRAINT supplies_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users(id),
  ADD CONSTRAINT supplies_id_user_id_key
    UNIQUE (id, user_id);

ALTER TABLE supply_assignments
  ADD CONSTRAINT supply_assignments_supply_id_user_id_fkey
    FOREIGN KEY (supply_id, user_id)
    REFERENCES supplies(id, user_id)
    ON DELETE CASCADE,
  ADD CONSTRAINT supply_assignments_subsection_id_location_id_user_id_fkey
    FOREIGN KEY (subsection_id, location_id, user_id)
    REFERENCES storage_subsections(id, location_id, user_id);

CREATE UNIQUE INDEX supplies_user_id_name_lower_key
  ON supplies (user_id, LOWER(name));

CREATE INDEX storage_locations_user_id_name_idx
  ON storage_locations (user_id, name);

CREATE INDEX storage_subsections_user_id_location_id_idx
  ON storage_subsections (user_id, location_id);

CREATE INDEX supply_assignments_user_id_primary_location_idx
  ON supply_assignments (user_id, location_id)
  WHERE role = 'primary';

CREATE INDEX supply_assignments_user_id_primary_subsection_idx
  ON supply_assignments (user_id, subsection_id)
  WHERE role = 'primary';

CREATE INDEX supply_assignments_user_id_backup_location_idx
  ON supply_assignments (user_id, location_id)
  WHERE role = 'backup';
