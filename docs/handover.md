# Home Store handover

## Purpose

Home Store is a small household inventory PWA. It answers: **what supplies do we have, where are they stored, how much is available, and is anything completely out of stock?**

It supports a primary storage position for every supply and an optional backup position. This makes it possible to find the active container first while still tracking reserve stock elsewhere in the home.

The access model deliberately targets one household rather than individual users: a shared four-digit PIN creates a one-day signed session. It is an access gate, not an account or permissions system.

## Current state

The MVP implementation is present in this checkout and the working tree was clean before this handover was added. The repository is one workspace with separately deployable applications:

| Area | Location | State |
| --- | --- | --- |
| Frontend | `frontend/` | React 19 + TypeScript + Vite PWA; core screens and API client implemented. |
| API | `backend/` | Express 4 + TypeScript, packaged for a single AWS Lambda through API Gateway HTTP API. |
| Database | `backend/migrations/` | PostgreSQL schema and a versioned migration runner are implemented. |
| Product/deployment docs | `docs/` | Architecture, API, design, technology, and deployment material exists. |

No deployed environment, database instance, secret store, or CI/CD workflow is present in this repository. Deployment configuration is prepared, but production provisioning and release automation remain operational work to complete.

## Implemented functionality

### Household access

- PIN submission at `POST /api/v1/session`.
- Signed bearer JWT sessions lasting one day.
- Client-side session persistence without storing the PIN.
- Authentication middleware on every inventory, storage, and supply endpoint.
- Session attempt rate limiting, configured through environment variables.

### Storage management

- Create, list, rename, and delete storage locations.
- Create, rename, and delete subsections belonging to a location.
- Deleting a location or subsection with affected supplies requires explicit replacement assignments and occurs transactionally.

### Supplies and inventory

- Create, view, edit, and delete uniquely named supplies.
- Units: `g`, `kg`, `l`, `pack`, and `bottle`.
- Required primary location/subsection/quantity and optional backup assignment.
- Quantity updates for both primary and backup stock.
- Primary inventory search and filters by location/subsection.
- Backup inventory view and location/search filters.
- Out-of-stock view: primary quantity is zero and the backup is absent or also zero.
- Server-side validation of quantities, UUIDs, units, location/subsection relationships, and distinct primary/backup placements.

### Frontend routes

- `/` primary inventory
- `/backup` backup inventory
- `/out-of-stock` depleted supplies
- `/storage` storage locations and subsections
- `/supplies/new` create supply
- `/supplies/:supplyId/edit` edit supply

## Architecture and data model

The intended production path is:

```text
React PWA (Vercel) → API Gateway HTTP API → Lambda API → Neon PostgreSQL
```

The API is a modular monolith: `auth`, `storage`, `supplies`, `inventory`, `persistence`, and shared validation/error utilities. PostgreSQL enforces the main relationships and uniqueness constraints. Every supply has exactly one `primary` assignment and can have one `backup` assignment; assignments reference a location and a subsection that belongs to it.

The backend has structured request logging with request IDs and a JSON error envelope. CORS is restricted by `FRONTEND_ORIGIN`/`ALLOWED_ORIGINS` configuration.

## Local development

1. Create environment files from `frontend/.env.example` and `backend/.env.example` without committing secrets.
2. Start local PostgreSQL and set `backend/.env` `DATABASE_URL` accordingly.
3. From `backend/`, run `npm run migrate`, then `npm run dev` (or `npm run offline` for API Gateway/Lambda emulation).
4. From `frontend/`, run `npm run dev`.

The frontend expects `VITE_API_BASE_URL`, normally `http://localhost:3000/api/v1`. The API needs `DATABASE_URL`, `JWT_SECRET` (at least 32 characters), `HOUSEHOLD_PIN`, and `ALLOWED_ORIGINS`. Do not use the example secret values in production.

## Verification at handover

Run on 29 November 2026 from this checkout:

| Application | Checks | Result |
| --- | --- | --- |
| Backend | `npm test`, `npm run build`, `npm run lint`, `npm run format` | Passed — 20 tests. |
| Frontend | `npm test`, `npm run build`, `npm run lint`, `npm run format` | Passed — 3 tests. |

Backend HTTP tests require permission to bind a local port; they passed when run in an environment that permits it. The frontend build emits a Node experimental CommonJS/ESM warning from Tailwind configuration, but completes successfully.

## Important follow-ups

1. Provision production infrastructure: Neon project/database, protected backend secrets, AWS deployment permissions, Lambda/API Gateway deployment, and Vercel project/environment variables. Use `backend/serverless.yml` and `docs/deployment.md` as the starting point.
2. Add CI/CD workflows. The documentation describes GitHub-based CI/CD, but no workflow files are currently checked in.
3. Reconcile documentation before release. `docs/deployment.md` still says the migration runner only applies `001_initial.sql` and needs ordered discovery/advisory locking; `backend/src/persistence/migrations.ts` already implements ordered migration discovery, version tracking, transactions, and an advisory lock. The document should be updated rather than following that obsolete warning.
4. Expand automated coverage. Existing tests cover validation, runtime configuration, PIN/JWT session behavior, and the unlock screen. There are no checked-in tests for storage reassignment, supply CRUD, inventory filters, database migrations, or browser end-to-end journeys.
5. Perform a production smoke test after deployment: create a session, confirm unauthenticated requests return `401`, verify CORS from the deployed frontend origin, create/edit a supply, test reassignment deletion, and check CloudWatch/API Gateway logs and metrics.
6. Decide whether the repository/deployment wording should change. Architecture documents describe separate frontend and API repositories, while this checkout contains both as `frontend/` and `backend/`; they can still deploy independently, but repository ownership/layout should be stated consistently.

## Reference documents

- `docs/architecture.md` — system and security design
- `docs/api.md` — endpoint and error contract
- `docs/deployment.md` — production deployment runbook
- `docs/technology.md` — stack decisions
- `docs/design.md` and `docs/style-guide.md` — UI direction
- `backend/README.md` — backend-specific setup notes
