# System Architecture

## Overview

Home Store is a multi-user, online-only household inventory application organized in a single monorepo (`frontend/` and `backend/`) with strict per-account data isolation. Authentication uses a hybrid flow combining **Firebase Phone Authentication** (`+91` SMS OTP) with a **30-day Home Store bearer JWT** backed by **Neon PostgreSQL**:

```text
React 19 PWA on Vercel (frontend/)
   |
   |-- (1) +91 Phone OTP send & verify (HTTPS + invisible reCAPTCHA)
   |       +--> Firebase Phone Authentication (Google Identity Platform)
   |
   |-- (2) Exchange Firebase ID token once -> 30-day Home Store JWT
   |-- (3) Authenticated CRUD & inventory queries (HTTPS REST/JSON + Bearer JWT)
   v
AWS API Gateway HTTP API (ap-south-1)
   |
   v
Node.js / TypeScript / Express 4 Modular Monolith in one AWS Lambda (backend/)
   |--- Verifies Firebase RS256 ID tokens via cached Google SecureToken JWKS
   |--- Enforces stateless 30-day HS256 JWT auth & tenant context (userId)
   |
   | Pooled PostgreSQL connection (Neon PgBouncer -pooler)
   v
Neon PostgreSQL (users, tenant-scoped storage/supplies/assignments, rate limits)
```

Product rules and user experience are defined in [design.md](design.md) and [requirements/phase1.md](requirements/phase1.md). Technology choices are documented in [technology.md](technology.md), and endpoint contracts are specified in [api.md](api.md).

## Application Structure

The repository is a monorepo with two deployable packages (`frontend/` and `backend/`) and shared documentation (`docs/`).

The backend remains a **modular monolith** deployed as a single AWS Lambda function, partitioned internally by domain capability:

- `auth/` — Firebase ID token JWKS verification, user account resolution/provisioning, 30-day HS256 JWT signing and verification, bearer auth middleware, and session-exchange rate limiting.
- `storage/` — Tenant-scoped storage location and subsection CRUD plus transactional reassignment on deletion.
- `supplies/` — Tenant-scoped supply CRUD and independent primary/backup assignment and quantity updates.
- `inventory/` — Tenant-scoped primary, backup, and out-of-stock projections, supply-name search, and location/subsection filters.
- `shared/` — Startup configuration validation, input validation helpers, structured error types, database error mapping, and PII-safe request logging.
- `persistence/` — Pooled `pg` client, transaction helper, and advisory-locked ordered SQL migration runner.

Modules share `shared/` and `persistence/` utilities without reaching into each other's internal handlers or queries. Microservices are intentionally avoided to keep deployment, transactions, and operational overhead simple.

## Request Flows

### 1. Unified Mobile Sign-In & Session Exchange

1. An unauthenticated visitor opening any route is redirected by the PWA router guard to the unified `+91` mobile authentication screen.
2. The PWA normalizes the 10-digit Indian mobile number to E.164 (`+91XXXXXXXXXX`) and invokes Firebase Phone Authentication (`signInWithPhoneNumber`) with an invisible reCAPTCHA verifier—without querying or disclosing whether an account already exists.
3. The PWA transitions to the OTP verification screen, starts a 60-second resend cooldown timer and 5-minute verification window, and discards any prior pending confirmation handle if the user triggers **Resend code** or **Change mobile number**.
4. When the user submits the 6-digit OTP, Firebase verifies the code and returns a short-lived signed RS256 Firebase ID token.
5. The PWA sends the Firebase ID token to the Home Store session-exchange endpoint (see [api.md](api.md)), immediately signs out the ephemeral Firebase client state and clears all in-memory OTP state, and stores only the returned **30-day Home Store JWT** in `localStorage`.
6. On the backend, the session-exchange handler checks PostgreSQL IP rate limits, verifies the Firebase ID token signature and claims against Google's JWKS keys, atomically resolves or creates the `users` row for that verified `+91` number, and returns the signed 30-day HS256 JWT.

### 2. Authenticated Domain Requests

1. The PWA attaches `Authorization: Bearer <home-store-jwt>` on requests to `/api/v1/*`.
2. Express authentication middleware verifies the HS256 signature and `exp` timestamp and attaches `userId` (`sub` UUID) to the request context. No database lookup is required solely to validate the token.
3. Domain services execute parameterized SQL queries and transactions strictly scoped to the authenticated `userId`—never accepting user or tenant identifiers from request bodies, path params, or query strings.
4. When a token is missing, malformed, or expired (`401`), the PWA clears local session storage and cached view state and redirects to the mobile authentication screen.
5. Selecting **Log out** in the PWA clears `localStorage` and in-memory state on that device only, leaving concurrent 30-day sessions on the user's other devices active.

## Authentication, Multi-Tenancy, and Security

### Hybrid Identity & Stateless 30-Day Sessions

- **PIN Retirement:** The MVP four-digit PIN screen, PIN session endpoint, and `HOUSEHOLD_PIN` environment secret are permanently retired.
- **Firebase JWKS Verification:** The backend verifies Firebase ID tokens using RS256 public keys fetched from Google's SecureToken JWKS endpoint (`https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com`). Keys are cached in warm Lambda memory according to upstream `Cache-Control` headers, with a bounded **3-second HTTP timeout** on cache misses so upstream stalls fail fast rather than hanging Lambda execution.
- **Strict Claim Validation:** Accepted Firebase ID tokens must carry valid `iss` (`https://securetoken.google.com/<FIREBASE_PROJECT_ID>`), `aud` (`<FIREBASE_PROJECT_ID>`), unexpired `exp`, valid `iat`, non-empty `sub` (`firebase_uid`), and a verified `phone_number` matching `^\+91[6-9][0-9]{9}$`.
- **Stateless Bearer JWT:** Home Store issues an HS256 JWT containing `sub` (`users.id` UUID), `iat`, and `exp` (`iat + 2,592,000` seconds = 30 days). Because Phase 1 requires concurrent multi-device sessions and device-local logout without global sign-out, stateless verification avoids per-request session-table reads. Rotating `JWT_SECRET` remains an operational emergency lever that invalidates all active tokens globally.

### Abuse Prevention, Anti-Enumeration, and Privacy

- **SMS Toll-Fraud / Pumping Defense:**
  - **Firebase Console SMS Region Policy** is locked to **Allow `+91` (India) only**, blocking international premium-rate destinations at the identity provider boundary.
  - Firebase enforces invisible reCAPTCHA verification, per-phone OTP send quotas, and per-challenge OTP guess limits before exhaustive 6-digit brute-forcing is possible.
  - **PostgreSQL-backed IP rate limiting** protects the backend session-exchange endpoint across all Lambda instances and cold starts (default: `20` requests per `15`-minute window per client IP, configurable via environment variables).
- **Anti-Enumeration:** Both client OTP initiation and backend error responses use uniform behavior and generic messages regardless of whether a `+91` number already owns an account.
- **Cross-Tenant Non-Disclosure:** Queries filter by `user_id = $authenticatedUserId`. Referencing another user's resource ID returns the same not-found or invalid-reference error as a non-existent UUID.
- **PII & Secret Hygiene:**
  - Structured CloudWatch logs record internal `userId` UUIDs and request metadata only; bearer JWTs, Firebase ID tokens, and raw mobile numbers must never be logged (if a phone reference is ever needed for auth diagnostics, mask all but the last 2–4 digits or hash it).
  - Because the 30-day JWT resides in `localStorage`, the PWA must never render unsanitized HTML (`dangerouslySetInnerHTML`), must keep dependencies audited in CI, and restricts API access via strict `ALLOWED_ORIGINS` CORS headers.
  - Authorized domains in Firebase Authentication are restricted to the production Vercel domain and local development `localhost`.

## Data Architecture

### Relational Model & Database-Enforced Tenant Isolation

Every domain record belongs to exactly one user account. In addition to service-layer `WHERE user_id = $1` scoping, **composite foreign keys including `user_id`** enforce tenant isolation directly inside PostgreSQL so cross-account links are structurally impossible:

- **`users`**
  - `id` (`UUID` PK)
  - `mobile_number` (`TEXT UNIQUE NOT NULL`, constrained to `^\+91[6-9][0-9]{9}$`)
  - `firebase_uid` (`TEXT UNIQUE NULL` — nullable to support pre-login legacy migration; populated/updated on verified session exchange)
  - `created_at`, `updated_at` (`TIMESTAMPTZ`)
- **`storage_locations`**
  - `id` (`UUID` PK), `user_id` (`UUID NOT NULL REFERENCES users(id)`), `name` (`TEXT NOT NULL`), timestamps.
  - Composite unique key `(id, user_id)` to support tenant-safe child foreign keys.
- **`storage_subsections`**
  - `id` (`UUID` PK), `user_id` (`UUID NOT NULL`), `location_id` (`UUID NOT NULL`), `name` (`TEXT NOT NULL`), timestamps.
  - Composite foreign key `(location_id, user_id) REFERENCES storage_locations(id, user_id)`.
  - Composite unique key `(id, location_id, user_id)` so subsections cannot move across locations or tenants.
- **`supplies`**
  - `id` (`UUID` PK), `user_id` (`UUID NOT NULL REFERENCES users(id)`), `name` (`TEXT NOT NULL`), `unit` (`g`, `kg`, `l`, `pack`, `bottle`), timestamps.
  - Composite unique key `(id, user_id)`.
  - Per-user case-insensitive supply-name uniqueness index on `(user_id, LOWER(name))` (replacing MVP's global `supplies.name` uniqueness).
- **`supply_assignments`**
  - `id` (`UUID` PK), `user_id` (`UUID NOT NULL`), `supply_id` (`UUID NOT NULL`), `role` (`primary` | `backup`), `location_id` (`UUID NOT NULL`), `subsection_id` (`UUID NOT NULL`), `quantity` (`NUMERIC >= 0`), timestamps.
  - Unique `(supply_id, role)` ensuring one primary and at most one backup assignment per supply.
  - Composite foreign key `(supply_id, user_id) REFERENCES supplies(id, user_id) ON DELETE CASCADE`.
  - Composite foreign key `(subsection_id, location_id, user_id) REFERENCES storage_subsections(id, location_id, user_id)`.
- **`auth_rate_limits`**
  - Stores fixed-window request counters keyed by `(bucket_key, window_start)` (`count`, `expires_at`) for atomic `INSERT ... ON CONFLICT DO UPDATE` rate-limit checks across Lambda containers, with opportunistic deletion of expired rows.

### Multi-Tenant Indexing

Indexes are aligned with user-scoped access patterns:

- `(user_id, LOWER(name))` unique index on `supplies` for uniqueness enforcement and case-insensitive supply-name search.
- `(user_id, name)` on `storage_locations` and `(user_id, location_id)` on `storage_subsections` for storage hierarchy lookups.
- Partial composite indexes `(user_id, location_id)` and `(user_id, subsection_id)` where `role = 'primary'`, and `(user_id, location_id)` where `role = 'backup'`, on `supply_assignments` for primary, backup, and out-of-stock view filters.

## Transactional Operations & Legacy Migration

### Domain Transactions

The following operations execute inside a single PostgreSQL transaction scoped to the caller's `user_id`:

- Session exchange user provisioning / `firebase_uid` linking (`INSERT ... ON CONFLICT (mobile_number) DO UPDATE`).
- Creating or editing a supply and its primary/backup assignments.
- Adding, modifying, or removing a backup assignment.
- All-or-nothing reassignment of affected assignments during location or subsection deletion (validating that every affected assignment and every replacement location/subsection belongs to the same `user_id`).

### One-Time Legacy PIN Data Migration

Migration `002` transitions existing PIN-era schemas to Phase 1 deterministically and atomically under the migration runner's PostgreSQL advisory lock:

1. Creates `users` and `auth_rate_limits`, and adds nullable `user_id` columns to `storage_locations`, `storage_subsections`, `supplies`, and `supply_assignments`.
2. Inspects whether any unowned rows (`user_id IS NULL`) exist in `storage_locations` or `supplies`:
   - **When legacy rows exist:** Reads the designated `+91` mobile number passed from `LEGACY_OWNER_MOBILE` via transaction-scoped session config. If missing or not matching `^\+91[6-9][0-9]{9}$`, raises an exception and rolls back the entire migration without partial changes. Otherwise upserts `users(mobile_number)` with `firebase_uid = NULL` and backfills `user_id` across all four inventory tables.
   - **When no legacy rows exist:** Performs no user creation or row backfill and does not require `LEGACY_OWNER_MOBILE`.
3. Drops the legacy global `supplies_name_key` constraint, enforces `user_id SET NOT NULL` across all inventory tables, and adds the composite tenant foreign keys and `(user_id, LOWER(name))` unique index.
4. When the designated legacy owner later signs in with that `+91` number via Firebase OTP for the first time, session exchange matches `users.mobile_number`, binds `firebase_uid`, and grants immediate access to all migrated inventory.

## Deployment & Scalability Architecture

- **Frontend (`frontend/`):** Built with Vite and deployed to Vercel's CDN.
- **Backend (`backend/`):** Packaged and deployed as one AWS Lambda behind API Gateway HTTP API in `ap-south-1`.
- **Database Pooling:** Production `DATABASE_URL` points to Neon's PgBouncer `-pooler` endpoint, and each Lambda instance configures a bounded `pg.Pool` (`max: 3`) so concurrent Lambda cold starts cannot exhaust PostgreSQL connections.
- **Backups:** Relies on Neon's managed storage durability and point-in-time restore (PITR); no custom archival pipeline is required.
- **Target Scale:** Sized for **up to ~1,000 user accounts and < 50 concurrent sessions**. Per-user inventory cardinalities do not require API pagination, read replicas, or distributed caching in Phase 1. If growth exceeds tens of thousands of active users or introduces shared-household collaboration, cursor pagination, membership join tables (`household_members`), and dedicated WAF/Redis edge throttling can be layered cleanly onto the existing `user_id` model.

## Observability and Failure Handling

- **Structured Logging:** Emit JSON logs to CloudWatch containing `requestId`, HTTP method/path/status, latency, and authenticated `userId` UUID (with strict redaction of tokens and mobile numbers).
- **Metrics & Cost Alerts:** Monitor Lambda invocation/error/duration and API Gateway `4xx`/`5xx` metrics in CloudWatch alongside **Firebase/GCP Billing alerts and daily SMS quota caps**.
- **Resilient Client UX:** Preserve user-entered mobile numbers, OTP digits, and form inputs on transient network or validation failures so users can retry without retyping.

## Confirmed Architectural Decisions

- Single monorepo (`frontend/`, `backend/`, `docs/`) with independent Vercel and AWS `ap-south-1` deployments.
- Express 4 modular monolith in one AWS Lambda rather than microservices.
- Hybrid authentication: Firebase Phone Authentication (`+91` SMS OTP) + lightweight backend RS256 JWKS verification → stateless 30-day Home Store HS256 JWT.
- Device-local logout via client token removal; no server-side session table in Phase 1.
- Row-level multi-tenancy enforced by both query scoping and composite PostgreSQL foreign keys, with case-insensitive per-user supply-name uniqueness.
- PostgreSQL-backed rate limiting on session exchange instead of in-memory or Redis state.
- Transactional, idempotent one-time legacy data migration driven by `LEGACY_OWNER_MOBILE` when PIN-era rows exist.
