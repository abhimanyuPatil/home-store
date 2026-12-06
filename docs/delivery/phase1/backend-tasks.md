# Phase 1 Backend Tasks

Implement tasks strictly **one at a time** in dependency order following `.cursor/rules/backend.mdc` and `.cursor/rules/common-engineering.mdc`. After completing a task, verify `npm run build`, `npm run lint`, and `npm test` inside `backend/`, mark the task status as `Implemented`, and update `docs/progress.md`.

---

## Task `BE-1`: Phase 1 Multi-User Schema, Legacy Data Migration (`002`), and Persistence Configuration

- **Status:** Implemented
- **Objective:** Introduce the multi-tenant relational schema (`users`, `auth_rate_limits`, tenant `user_id` columns, composite tenant foreign keys, per-user case-insensitive supply-name uniqueness, and multi-tenant indexes), implement the deterministic one-time legacy data migration (`002`) driven by `LEGACY_OWNER_MOBILE`, bound `pg.Pool` for Neon PgBouncer (`max: 3`), and extend shared error/constraint mappings for Phase 1.
- **Inputs:**
  - `docs/requirements/phase1.md` (FR-4, FR-5, Validation, Architect Handoff)
  - `docs/architecture.md` (Data Architecture, Multi-Tenant Indexing, One-Time Legacy PIN Data Migration, Database Pooling)
  - `docs/api.md` (Error Contract)
  - `backend/migrations/001_initial.sql`
  - `backend/src/persistence/migrations.ts`
  - `backend/src/persistence/database.ts`
  - `backend/src/shared/errors.ts`
  - `backend/src/shared/database-error.ts`
- **Expected Output:**
  - `backend/migrations/002_phase1_multi_user.sql` implementing:
    - `users` table (`id UUID PRIMARY KEY DEFAULT gen_random_uuid()`, `mobile_number TEXT UNIQUE NOT NULL CHECK (mobile_number ~ '^\+91[6-9][0-9]{9}$')`, `firebase_uid TEXT UNIQUE NULL`, `created_at`, `updated_at`).
    - `auth_rate_limits` table (`bucket_key TEXT NOT NULL`, `window_start TIMESTAMPTZ NOT NULL`, `count INTEGER NOT NULL CHECK (count >= 1)`, `expires_at TIMESTAMPTZ NOT NULL`, `PRIMARY KEY (bucket_key, window_start)`) plus index on `expires_at`.
    - Nullable `user_id UUID` columns added to `storage_locations`, `storage_subsections`, `supplies`, and `supply_assignments`.
    - Transactional PL/pgSQL backfill block inspecting unowned rows (`user_id IS NULL` in `storage_locations` or `supplies`): when rows exist, reads `current_setting('app.legacy_owner_mobile', true)`, raises an exception if missing or not matching `^\+91[6-9][0-9]{9}$`, upserts `users(mobile_number)` with `firebase_uid = NULL`, and populates `user_id` across `storage_locations`, `storage_subsections`, `supplies`, and `supply_assignments`; when no legacy rows exist, performs no user creation or row updates and does not require `LEGACY_OWNER_MOBILE`.
    - Removal of global `supplies_name_key` constraint (and legacy single-tenant indexes superseded by composite tenant indexes), enforcement of `user_id SET NOT NULL` across all four inventory tables, addition of composite unique keys `(id, user_id)` on `storage_locations` and `supplies` and `(id, location_id, user_id)` on `storage_subsections`, composite foreign keys `(location_id, user_id)`, `(supply_id, user_id) ON DELETE CASCADE`, and `(subsection_id, location_id, user_id)`, and multi-tenant indexes including unique `(user_id, LOWER(name))` on `supplies`.
  - `backend/src/persistence/migrations.ts` passing `process.env.LEGACY_OWNER_MOBILE ?? ''` via `SELECT set_config('app.legacy_owner_mobile', $1, true)` inside each pending migration's transaction without logging the mobile number.
  - `backend/src/persistence/database.ts` defaulting `DB_POOL_MAX` to `'3'`.
  - `backend/src/shared/errors.ts` adding `SUPPLY_NAME_CONFLICT` (`409`) and `SERVICE_UNAVAILABLE` (`503`) error helpers, and `backend/src/shared/database-error.ts` mapping the per-user `(user_id, LOWER(name))` unique index violation to `409` `SUPPLY_NAME_CONFLICT` (`"A supply with this name already exists."`).
  - Unit tests for error/database-error mapping and `TEST_DATABASE_URL`-gated PostgreSQL integration tests (`backend/tests/persistence/migration-002.test.ts`).
- **Acceptance Criteria:**
  - Running `migrate()` on an empty database applies `001` and `002` cleanly without `LEGACY_OWNER_MOBILE` set and creates zero `users` or inventory rows.
  - Running `migrate()` on a database populated with `001` PIN-era locations, subsections, supplies, and assignments with a valid `LEGACY_OWNER_MOBILE` (`+919876543210`) creates the designated user (`firebase_uid IS NULL`) and assigns `user_id` to every legacy row with zero data loss.
  - Running `migrate()` when PIN-era rows exist and `LEGACY_OWNER_MOBILE` is missing or invalid (e.g., `9876543210` or `+14155552671`) aborts and rolls back atomically so `002` is not recorded in `schema_migrations` and `001` data remains intact.
  - Re-running `migrate()` after `002` is applied is a safe no-op.
  - PostgreSQL rejects cross-tenant foreign-key references across `storage_locations`, `storage_subsections`, `supplies`, and `supply_assignments`, allows two different `user_id`s to insert supplies with the same name, and rejects case-insensitive duplicate supply names under the same `user_id` mapped to `409` `SUPPLY_NAME_CONFLICT`.
  - `npm run build`, `npm run lint`, and `npm test` pass in `backend/`.
- **Dependencies:** None

---

## Task `BE-2`: Firebase ID Token JWKS Verifier & PostgreSQL Session Rate Limiter

- **Status:** Implemented
- **Objective:** Implement RS256 Firebase Phone Authentication ID token verification against Google's SecureToken JWKS keys (with warm-memory caching and a 3-second fetch timeout) and replace in-memory rate limiting with a PostgreSQL-backed fixed-window IP rate limiter using `auth_rate_limits`.
- **Inputs:**
  - `docs/technology.md` (Backend token verification, Rate-limit store, Environment Model)
  - `docs/architecture.md` (Firebase JWKS Verification, Strict Claim Validation, Abuse Prevention)
  - `docs/api.md` (`POST /api/v1/auth/session` behavior and `401`/`429`/`503` error semantics)
  - `backend/package.json`
  - `backend/src/shared/rate-limit.ts`
  - `backend/src/shared/errors.ts`
- **Expected Output:**
  - Lightweight RS256 JWKS verification module in `backend/src/auth/` (using `jose` or Node Web Crypto per `docs/technology.md`) that:
    - Fetches public keys from `https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com` with a strict **3-second HTTP timeout**.
    - Caches verified JWKS keys in warm Lambda memory honoring upstream `Cache-Control` `max-age` headers.
    - Throws `503` (`SERVICE_UNAVAILABLE`) with a safe retry-later message when a cold-cache JWKS fetch fails or times out.
    - Verifies RS256 signature, `iss === https://securetoken.google.com/${FIREBASE_PROJECT_ID}`, `aud === FIREBASE_PROJECT_ID`, unexpired `exp`, valid `iat`, non-empty `sub` (`firebaseUid`), and `phone_number` matching `^\+91[6-9][0-9]{9}$`, throwing `401` (`UNAUTHORIZED`) with a generic error message on any invalid/missing claim or signature failure.
  - PostgreSQL-backed rate limiter in `backend/src/shared/rate-limit.ts` (or `backend/src/auth/`) executing atomic `INSERT INTO auth_rate_limits ... ON CONFLICT (bucket_key, window_start) DO UPDATE SET count = auth_rate_limits.count + 1 RETURNING count`, opportunistically pruning expired rows (`expires_at <= NOW()`), defaulting to `20` requests per `15`-minute (`900,000` ms) window per client IP (configurable via environment variables), and returning `429` (`RATE_LIMITED`) when exceeded.
  - Unit tests covering JWKS verification, caching, timeout handling, claim validation, and rate-limit window enforcement.
- **Acceptance Criteria:**
  - Valid RS256 Firebase ID tokens for `+91` numbers (`+91[6-9]\d{9}`) resolve `{ firebaseUid, mobileNumber }`.
  - Expired tokens, tampered signatures, wrong `iss`/`aud`, missing `sub`, missing `phone_number`, or non-`+91` phone numbers (e.g., `+1...`, `+915...`) all fail with `401` `UNAUTHORIZED` without leaking claim details.
  - Repeated verifications within the `Cache-Control` window reuse cached JWKS keys without additional upstream HTTP fetches.
  - Cold-cache upstream fetch failure or > 3-second stall throws `503` `SERVICE_UNAVAILABLE` with a generic retry message.
  - Rate limiter enforces configured max attempts per IP window across stateless handler invocations, returns `429` `RATE_LIMITED` once exceeded, allows requests again in a new window, and prunes expired rows.
  - `npm run build`, `npm run lint`, and `npm test` pass in `backend/`.
- **Dependencies:** `BE-1`

---

## Task `BE-3`: Session Exchange Endpoint (`POST /api/v1/auth/session`), 30-Day Bearer Auth Context & PIN Retirement

- **Status:** Implemented
- **Objective:** Implement `POST /api/v1/auth/session` to exchange a verified Firebase ID token for a 30-day Home Store HS256 JWT while atomically provisioning or linking the user account, update `requireAuth` and Express request typing to propagate `request.userId`, enforce PII/token redaction in structured logs, and retire `POST /api/v1/session`, `passphrase.ts`, and `HOUSEHOLD_PIN`.
- **Inputs:**
  - `docs/requirements/phase1.md` (FR-1, FR-2, FR-3, FR-5, Acceptance Criteria F-1, F-2, F-3, F-5)
  - `docs/architecture.md` (Unified Mobile Sign-In & Session Exchange, Stateless Bearer JWT, PII & Secret Hygiene)
  - `docs/api.md` (Authentication, Error Contract)
  - `backend/src/auth/routes.ts`
  - `backend/src/auth/jwt.ts`
  - `backend/src/auth/middleware.ts`
  - `backend/src/auth/passphrase.ts`
  - `backend/src/auth/index.ts`
  - `backend/src/shared/config.ts`
  - `backend/src/app.ts`
  - `backend/serverless.yml`
  - `backend/.env.example`
- **Expected Output:**
  - `backend/src/auth/jwt.ts` issuing HS256 JWTs with `sub = userId` (UUID) and default lifetime `2,592,000` seconds (30 days), and `verifyToken` validating `sub` is a valid UUID.
  - `backend/src/auth/index.ts` and `backend/src/auth/routes.ts` implementing `POST /api/v1/auth/session`:
    - Validates `request.body?.idToken` is a non-empty string (`400` `BAD_REQUEST` otherwise).
    - Applies the PostgreSQL IP rate limiter (`429` when exceeded).
    - Verifies the Firebase ID token via the `BE-2` verifier.
    - Inside a PostgreSQL transaction, atomically resolves or creates the `users` row for `mobileNumber` (`INSERT INTO users (mobile_number, firebase_uid) VALUES ($1, $2) ON CONFLICT (mobile_number) DO UPDATE SET firebase_uid = EXCLUDED.firebase_uid, updated_at = NOW() RETURNING id, mobile_number`), seamlessly binding `firebase_uid` for pre-migrated legacy accounts where `firebase_uid` was `NULL`.
    - Returns `200` `{ token, expiresAt, user: { id, mobileNumber } }` with identical shape and status for first-time, returning, and migrated users.
  - `backend/src/auth/middleware.ts` verifying the bearer token and attaching `request.userId` (typed via Express `Request` augmentation) so downstream handlers read tenant identity exclusively from `request.userId`.
  - `backend/src/app.ts` including `userId: request.userId ?? null` in structured `http_request` logs while never logging `idToken`, bearer `token`, `Authorization` headers, or raw mobile numbers.
  - Deletion of `backend/src/auth/passphrase.ts` and removal of `POST /api/v1/session`.
  - Updated `backend/src/shared/config.ts` (requiring `DATABASE_URL`, `JWT_SECRET`, `FIREBASE_PROJECT_ID`, `ALLOWED_ORIGINS` in production; removing `HOUSEHOLD_PIN`), `backend/serverless.yml`, and `backend/.env.example`.
  - Updated auth and config test suites (`backend/tests/auth/session.test.ts`, `backend/tests/shared/config.test.ts`).
- **Acceptance Criteria:**
  - `POST /api/v1/auth/session` returns `200` with `{ token, expiresAt, user: { id, mobileNumber } }` and a 30-day (`2,592,000`s) HS256 JWT (`sub === user.id`) for both brand-new and returning `+91` mobile numbers without creating duplicate user rows.
  - Signing in with a `LEGACY_OWNER_MOBILE` user created during Migration `002` (`firebase_uid = NULL`) links `firebase_uid` and returns that existing `user.id`.
  - Missing/empty `idToken` returns `400`; invalid/expired/non-`+91` Firebase token returns `401`; rate-limit exhaustion returns `429`; cold JWKS outage returns `503`.
  - Legacy `POST /api/v1/session` returns `404` `NOT_FOUND`, and `HOUSEHOLD_PIN` is completely removed from `config.ts`, `serverless.yml`, and `.env.example`.
  - Protected routes reject missing, invalid, non-UUID-`sub`, or expired JWTs with `401` and populate `request.userId` when valid.
  - Server logs never contain `idToken`, bearer JWTs, or raw `+91` phone numbers.
  - `npm run build`, `npm run lint`, and `npm test` pass in `backend/`.
- **Dependencies:** `BE-1`, `BE-2`

---

## Task `BE-4`: Tenant-Scoped Storage Locations & Subsections Module (`storage/`)

- **Status:** Implemented
- **Objective:** Scope all storage location and subsection CRUD operations and transactional deletion reassignments strictly to `request.userId`, extracting storage business and query logic into `backend/src/storage/index.ts`.
- **Inputs:**
  - `docs/requirements/phase1.md` (FR-4, Validation, Error Handling, Acceptance Criteria F-4)
  - `docs/architecture.md` (Data Architecture, Domain Transactions, Cross-Tenant Non-Disclosure)
  - `docs/api.md` (Storage Locations, Storage Subsections, Error Contract)
  - `backend/src/storage/routes.ts`
  - `backend/src/storage/index.ts`
- **Expected Output:**
  - Cohesive storage service in `backend/src/storage/index.ts` and thin route orchestration in `backend/src/storage/routes.ts` scoping every operation to `userId = request.userId`:
    - `GET /api/v1/locations`: returns only locations and subsections owned by `userId` (`[]` for new accounts).
    - `POST /api/v1/locations`: inserts `storage_locations(user_id, name)`.
    - `PATCH /api/v1/locations/:locationId`: updates only `WHERE id = $2 AND user_id = $3` (`404` if not found/unowned).
    - `POST /api/v1/locations/:locationId/subsections`: verifies parent location belongs to `userId` (`404` if missing/unowned) and inserts `storage_subsections(user_id, location_id, name)`.
    - `PATCH /api/v1/subsections/:subsectionId`: updates only `WHERE id = $2 AND user_id = $3` (`404` if missing/unowned).
    - `POST /api/v1/locations/:locationId/delete` & `POST /api/v1/subsections/:subsectionId/delete`: inside a single transaction, first verifies the target location or subsection exists under `userId` (`404` immediately if missing or owned by another user, preventing foreign UUID enumeration via `409`), queries affected `supply_assignments` scoped to `userId`, enforces complete 1-to-1 reassignment (`409` with `affectedAssignments` when incomplete/extra), validates every replacement `(replacementSubsectionId, replacementLocationId)` belongs to `userId` and is not the deleted target (`400`), updates assignments scoped to `userId`, and deletes the target.
  - Unit/HTTP tests (plus `TEST_DATABASE_URL` PostgreSQL isolation assertions) in `backend/tests/storage/`.
- **Acceptance Criteria:**
  - Newly created user accounts receive `[]` from `GET /api/v1/locations`.
  - User A and User B can create locations and subsections with identical names and only ever see their own hierarchy.
  - Attempting to rename, add a subsection under, or delete another user's location or subsection ID returns `404` `NOT_FOUND` (identical to a random non-existent UUID).
  - Attempting to reassign affected supplies during deletion to another user's `locationId` or `subsectionId` fails with `400` `BAD_REQUEST` and rolls back the entire deletion transaction.
  - Valid transactional deletion reassignment within the user's own inventory updates all affected assignments and deletes the location/subsection atomically (`204`).
  - `npm run build`, `npm run lint`, and `npm test` pass in `backend/`.
- **Dependencies:** `BE-3`

---

## Task `BE-5`: Tenant-Scoped Supplies & Assignment Quantities Module (`supplies/`)

- **Status:** Implemented
- **Objective:** Scope all supply CRUD operations, primary/backup assignment validation, per-user case-insensitive supply-name uniqueness, backup removal, and independent quantity updates strictly to `request.userId`, extracting supply service logic into `backend/src/supplies/index.ts`.
- **Inputs:**
  - `docs/requirements/phase1.md` (FR-4, Business Rules, Validation, Error Handling, Acceptance Criteria F-4)
  - `docs/architecture.md` (Data Architecture, Domain Transactions, Cross-Tenant Non-Disclosure)
  - `docs/api.md` (Supplies, Error Contract, API Invariants)
  - `backend/src/supplies/routes.ts`
  - `backend/src/supplies/index.ts`
- **Expected Output:**
  - Cohesive supply service in `backend/src/supplies/index.ts` and route handlers in `backend/src/supplies/routes.ts` scoped to `userId = request.userId`:
    - Tenant-scoped `supplyAssignmentQuery` joining `supplies`, `supply_assignments`, `storage_locations`, and `storage_subsections` constrained by `user_id`.
    - `GET /api/v1/supplies/:supplyId`: returns `404` if `supplyId` is not owned by `userId`.
    - `POST /api/v1/supplies`: validates primary/backup `(subsectionId, locationId)` belong to `userId` (`400` if unowned or mismatched), inserts `supplies(user_id, name, unit)` and `supply_assignments(user_id, supply_id, role, location_id, subsection_id, quantity)` in one transaction, and maps duplicate per-user `(user_id, LOWER(name))` names to `409` `SUPPLY_NAME_CONFLICT`.
    - `PATCH /api/v1/supplies/:supplyId`: verifies supply ownership (`404` if unowned), validates updated assignments belong to `userId` (`400`), updates supply and assignments (including `user_id` on backup upsert) in one transaction, and enforces per-user case-insensitive name uniqueness (`409` `SUPPLY_NAME_CONFLICT`).
    - `DELETE /api/v1/supplies/:supplyId`: deletes `WHERE id = $1 AND user_id = $2` (`404` if unowned, `204` on success).
    - `DELETE /api/v1/supplies/:supplyId/backup`: deletes backup assignment only when owned by `userId` (`404` if supply or backup does not exist in caller's inventory).
    - `PATCH /api/v1/supplies/:supplyId/primary-quantity`: updates primary quantity scoped to `userId` (`404` if unowned).
    - `PATCH /api/v1/supplies/:supplyId/backup-quantity`: checks supply ownership under `userId` first (`404` if `supplyId` does not exist in caller's inventory) and returns `409` `CONFLICT` only when the caller owns `supplyId` and it has no backup assignment.
  - Unit/HTTP tests (plus `TEST_DATABASE_URL` PostgreSQL isolation assertions) in `backend/tests/supplies/`.
- **Acceptance Criteria:**
  - User A and User B can both create a supply named `"Oats"` (`201`), while User A creating `"oats"` (case-insensitive duplicate) receives `409` with `error.code === "SUPPLY_NAME_CONFLICT"`.
  - Referencing User A's `locationId` or `subsectionId` in User B's `POST /api/v1/supplies` or `PATCH /api/v1/supplies/:supplyId` payload returns `400` `BAD_REQUEST`.
  - Calling `GET`, `PATCH`, `DELETE`, `DELETE /backup`, `PATCH /primary-quantity`, or `PATCH /backup-quantity` with another user's `supplyId` always returns `404` `NOT_FOUND` (never `409` even if the foreign supply lacks a backup assignment).
  - Calling `PATCH /backup-quantity` on an owned supply without a backup assignment returns `409` `CONFLICT`.
  - `npm run build`, `npm run lint`, and `npm test` pass in `backend/`.
- **Dependencies:** `BE-3`, `BE-4`

---

## Task `BE-6`: Tenant-Scoped Primary, Backup & Out-of-Stock Inventory Projections (`inventory/`)

- **Status:** Implemented
- **Objective:** Scope `GET /api/v1/supplies` (primary & out-of-stock views, case-insensitive name search, and primary location/subsection filters) and `GET /api/v1/inventory/backup` (backup view, backup location filter, and search) strictly to `request.userId`, extracting projection queries into `backend/src/inventory/index.ts`.
- **Inputs:**
  - `docs/requirements/phase1.md` (FR-4, Acceptance Criteria F-4)
  - `docs/architecture.md` (Multi-Tenant Indexing, Cross-Tenant Non-Disclosure)
  - `docs/api.md` (List supplies, Backup Inventory)
  - `backend/src/inventory/routes.ts`
  - `backend/src/inventory/index.ts`
- **Expected Output:**
  - Cohesive inventory projection service in `backend/src/inventory/index.ts` and route handlers in `backend/src/inventory/routes.ts` enforcing `s.user_id = $1` (`request.userId`) on:
    - `GET /api/v1/supplies` supporting `search`, `primaryLocationId`, `primarySubsectionId`, and `outOfStock=true`.
    - `GET /api/v1/inventory/backup` supporting `backupLocationId` and `search`.
  - Unit/HTTP tests (plus `TEST_DATABASE_URL` PostgreSQL projection tests) in `backend/tests/inventory/`.
- **Acceptance Criteria:**
  - Newly created accounts receive `[]` on `GET /api/v1/supplies`, `GET /api/v1/supplies?outOfStock=true`, and `GET /api/v1/inventory/backup`.
  - `GET /api/v1/supplies` and `GET /api/v1/inventory/backup` return only the authenticated user's supplies across all combinations of `search`, `primaryLocationId`, `primarySubsectionId`, `outOfStock=true`, and `backupLocationId`.
  - Passing another user's `primaryLocationId`, `primarySubsectionId`, or `backupLocationId` returns `[]` (`200`) without exposing foreign records.
  - `outOfStock=true` returns supplies owned by the caller whose primary quantity is `0` and whose backup assignment is absent or `0`.
  - `npm run build`, `npm run lint`, and `npm test` pass in `backend/`.
- **Dependencies:** `BE-5`
