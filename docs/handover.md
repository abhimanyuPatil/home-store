# Home Store handover

## Purpose

Home Store is a small household inventory PWA. It answers: **what supplies do we have, where are they stored, how much is available, and is anything completely out of stock?**

It supports a primary storage position for every supply and an optional backup position. This makes it possible to find the active container first while still tracking reserve stock elsewhere in the home.

**Phase 1** replaces the MVP household PIN with per-account `+91` mobile OTP authentication (Firebase Phone Auth → Home Store 30-day JWT). Each signed-in user owns an isolated inventory; there is no shared household PIN or multi-user permissions model within one account.

## Current state

MVP inventory functionality plus Phase 1 multi-user mobile auth (`BE-1`–`BE-6`, `FE-1`–`FE-4`) are implemented in this checkout. The repository is one workspace with separately deployable applications:

| Area | Location | State |
| --- | --- | --- |
| Frontend | `frontend/` | React 19 + TypeScript + Vite PWA; inventory screens, `+91` OTP AuthPage, route guards, and API client. |
| API | `backend/` | Express 4 + TypeScript Lambda; Firebase ID-token session exchange, tenant-scoped storage/supplies/inventory. |
| Database | `backend/migrations/` | `001_initial.sql` (MVP) and `002_phase1_multi_user.sql` (users, tenant FKs, rate limits, legacy backfill). |
| Product/delivery docs | `docs/` | Requirements, design, architecture, API, technology, Phase 1 delivery tasks, and progress tracker. |

No deployed environment, database instance, secret store, or CI/CD workflow is present in this repository. Deployment configuration is prepared, but production provisioning and release automation remain operational work to complete.

## Implemented functionality

### Access and sessions (Phase 1)

- Unified `+91` mobile OTP sign-in (no Sign up / Log in split; PIN unlock retired).
- Firebase Phone Authentication on the client; `POST /api/v1/auth/session` exchanges a Firebase ID token for a 30-day Home Store HS256 JWT (`sub = userId`).
- Atomic user provisioning / `firebase_uid` linking on first and returning sign-in.
- Client persists only the Home Store JWT (restore unexpired tokens; purge expired/malformed; never store OTP or Firebase tokens).
- Auth middleware attaches `request.userId`; all inventory APIs are tenant-scoped.
- PostgreSQL fixed-window IP rate limiting for session exchange; JWKS verification with warm-memory caching and cold-cache `503`.
- Protected route guards (`/sign-in`), `401`/expired-JWT recovery with re-auth prompt, and device-local **Log out** (mobile + desktop).
- Legacy `POST /api/v1/session` and `HOUSEHOLD_PIN` are retired. Migration `002` can assign PIN-era rows to `LEGACY_OWNER_MOBILE` when legacy data exists.

### Storage management

- Create, list, rename, and delete storage locations (scoped to the authenticated user).
- Create, rename, and delete subsections belonging to a location.
- Deleting a location or subsection with affected supplies requires explicit replacement assignments and occurs transactionally.
- Cross-tenant IDs return `404` (non-disclosure); foreign reassignment targets fail with `400` and roll back.

### Supplies and inventory

- Create, view, edit, and delete supplies with **per-user** case-insensitive name uniqueness (`409` `SUPPLY_NAME_CONFLICT`).
- Units: `g`, `kg`, `l`, `pack`, and `bottle`.
- Required primary location/subsection/quantity and optional backup assignment.
- Quantity updates for both primary and backup stock.
- Primary inventory search and filters by location/subsection.
- Backup inventory view and location/search filters.
- Out-of-stock view: primary quantity is zero and the backup is absent or also zero.
- Empty-account UX on inventory, storage, and supply creation; account-switch isolation clears client cache/view state.

### Frontend routes

- `/sign-in` unified `+91` mobile OTP authentication
- `/` primary inventory (protected)
- `/backup` backup inventory (protected)
- `/out-of-stock` depleted supplies (protected)
- `/storage` storage locations and subsections (protected)
- `/supplies/new` create supply (protected)
- `/supplies/:supplyId/edit` edit supply (protected)

Unauthenticated visits to protected or unknown paths redirect to `/sign-in`; authenticated visits to `/sign-in` redirect to `/`.

## Architecture and data model

The intended production path is:

```text
React PWA (Vercel) → API Gateway HTTP API → Lambda API → Neon PostgreSQL
```

The API is a modular monolith: `auth`, `storage`, `supplies`, `inventory`, `persistence`, and shared validation/error utilities. Phase 1 adds a `users` table and `user_id` on inventory tables with composite tenant foreign keys and multi-tenant indexes. Every supply has exactly one `primary` assignment and can have one `backup` assignment; assignments reference a location and a subsection that belongs to it, all under the same `user_id`.

The backend has structured request logging with request IDs (including `userId`, never tokens or raw mobile numbers) and a JSON error envelope. CORS is restricted by `FRONTEND_ORIGIN`/`ALLOWED_ORIGINS` configuration. Neon PgBouncer pool sizing defaults to `DB_POOL_MAX=3`.

## Local development

1. Create environment files from `frontend/.env.example` and `backend/.env.example` without committing secrets.
2. Configure a Firebase project with Phone Authentication enabled for the frontend public keys and backend `FIREBASE_PROJECT_ID`.
3. Start local PostgreSQL and set `backend/.env` `DATABASE_URL` accordingly.
4. If migrating a database that still has PIN-era unowned rows, set `LEGACY_OWNER_MOBILE` to a valid `+91[6-9]\d{9}` number before `npm run migrate`; empty databases do not require it.
5. From `backend/`, run `npm run migrate`, then `npm run dev` (or `npm run offline` for API Gateway/Lambda emulation).
6. From `frontend/`, run `npm run dev`.

The frontend expects `VITE_API_BASE_URL` (normally `http://localhost:3000/api/v1`) plus `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, and `VITE_FIREBASE_PROJECT_ID`. The API needs `DATABASE_URL`, `JWT_SECRET` (at least 32 characters), `FIREBASE_PROJECT_ID`, and `ALLOWED_ORIGINS`. Do not use example secret values in production.

## Verification at handover

Run on 6 December 2026 from this checkout (Phase 1 complete):

| Application | Checks | Result |
| --- | --- | --- |
| Backend | `npm test`, `npm run build`, `npm run lint` | Passed — 137 tests (15 skipped without `TEST_DATABASE_URL`). |
| Frontend | `npm test`, `npm run build`, `npm run lint` | Passed — 42 tests. |

Backend PostgreSQL integration tests (`TEST_DATABASE_URL`) cover migration `002`, tenant isolation, rate limiting, and domain CRUD when a test database is available. Backend HTTP tests require permission to bind a local port.

## Important follow-ups

1. Provision production infrastructure: Neon project/database, protected backend secrets (`DATABASE_URL`, `JWT_SECRET`, `FIREBASE_PROJECT_ID`, optional `LEGACY_OWNER_MOBILE` for one-time legacy backfill), AWS deployment permissions, Lambda/API Gateway deployment, and Vercel project/environment variables (including Firebase public config). Use `backend/serverless.yml` and `docs/deployment.md` as the starting point.
2. Add CI/CD workflows. The documentation describes GitHub-based CI/CD, but no workflow files are currently checked in.
3. Reconcile documentation before release. `docs/deployment.md` may still describe obsolete migration or PIN-era setup details; update it to match Phase 1 env vars, migration `002`, and Firebase configuration rather than following stale warnings.
4. Expand browser end-to-end coverage. Unit/HTTP/integration coverage for auth, storage, supplies, inventory, and migrations is in place; checked-in browser E2E journeys are still outstanding.
5. Perform a production smoke test after deployment: Firebase OTP → session exchange, confirm unauthenticated requests return `401`, verify CORS from the deployed frontend origin, create/edit a supply under two accounts for isolation, test reassignment deletion, and check CloudWatch/API Gateway logs and metrics (confirm no token/mobile PII in logs).
6. Decide whether repository/deployment wording should change. Some older docs described separate frontend and API repositories; this checkout is a monorepo (`frontend/` + `backend/`) that can still deploy independently—state ownership/layout consistently.

## Reference documents

- `docs/progress.md` — living feature and coverage tracker
- `docs/requirements/phase1.md` — Phase 1 functional specification
- `docs/delivery/phase1/` — Phase 1 delivery plan and task lists (`BE-1`–`BE-6`, `FE-1`–`FE-4` Implemented)
- `docs/architecture.md` — system and security design
- `docs/api.md` — endpoint and error contract
- `docs/deployment.md` — production deployment runbook
- `docs/technology.md` — stack decisions
- `docs/design.md` and `docs/style-guide.md` — UI direction
- `backend/README.md` — backend-specific setup notes
