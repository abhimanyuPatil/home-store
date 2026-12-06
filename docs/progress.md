# Home Store — Progress Tracker

This is a living document. Update it whenever a feature lands, a gap is closed, or a new feature is planned.

---

## MVP Implementation Status

### Household Access

| Feature | Status | Notes |
|---|---|---|
| PIN submission (`POST /api/v1/session`) | ✅ Done | |
| Signed bearer JWT, one-day expiry | ✅ Done | |
| Client-side session persistence (no PIN stored) | ✅ Done | |
| Auth middleware on all protected endpoints | ✅ Done | |
| Session attempt rate limiting | ✅ Done | Configurable via env vars |
| Unlock screen UI (`/`) | ✅ Done | |

### Storage Management

| Feature | Status | Notes |
|---|---|---|
| Create storage location | ✅ Done | |
| List storage locations and subsections | ✅ Done | |
| Rename storage location | ✅ Done | |
| Delete storage location (with reassignment flow) | ✅ Done | Transactional |
| Create subsection under a location | ✅ Done | |
| Rename subsection | ✅ Done | |
| Delete subsection (with reassignment flow) | ✅ Done | Transactional |
| Storage management UI (`/storage`) | ✅ Done | |

### Supplies & Inventory

| Feature | Status | Notes |
|---|---|---|
| Create supply (name, unit, primary assignment) | ✅ Done | |
| Edit supply (name, unit, primary + backup assignment) | ✅ Done | |
| Delete supply | ✅ Done | |
| Unique supply name enforcement | ✅ Done | Server-side |
| Units: `g`, `kg`, `l`, `pack`, `bottle` | ✅ Done | |
| Primary location/subsection/quantity assignment | ✅ Done | |
| Optional backup assignment (different from primary) | ✅ Done | |
| Independent primary and backup quantity updates | ✅ Done | |
| Create/Edit supply UI (`/supplies/new`, `/supplies/:id/edit`) | ✅ Done | |

### Inventory Views

| Feature | Status | Notes |
|---|---|---|
| Primary inventory view (`/`) | ✅ Done | Name, location, subsection, quantity |
| Supply name search | ✅ Done | |
| Filter by primary location | ✅ Done | |
| Filter by primary subsection | ✅ Done | Applies to primary assignment only |
| Filter by out-of-stock status | ✅ Done | |
| Backup inventory view (`/backup`) | ✅ Done | Backup location/subsection/quantity |
| Filter by backup location | ✅ Done | |
| Out-of-stock view (`/out-of-stock`) | ✅ Done | Primary = 0, backup absent or = 0 |
| Clear search/filter | ✅ Done | |

### API & Backend Infrastructure

| Feature | Status | Notes |
|---|---|---|
| Modular Express API (`auth`, `storage`, `supplies`, `inventory`) | ✅ Done | |
| PostgreSQL schema and migration runner | ✅ Done | Ordered discovery, advisory lock, version tracking |
| Serverless packaging (Lambda + API Gateway HTTP API) | ✅ Done | `backend/serverless.yml` |
| Structured JSON request logging with request IDs | ✅ Done | |
| JSON error envelope | ✅ Done | |
| CORS restricted by `FRONTEND_ORIGIN`/`ALLOWED_ORIGINS` | ✅ Done | |
| Server-side validation (quantities, UUIDs, units, relationships) | ✅ Done | |

---

## Phase 1 Implementation Status (Mobile User Accounts)

| Feature | Status | Notes |
|---|---|---|
| Multi-user PostgreSQL schema & composite tenant FKs (`002`) | ✅ Done | `users`, `auth_rate_limits`, `user_id` scoping, per-user supply-name uniqueness |
| Deterministic one-time legacy PIN data migration (`LEGACY_OWNER_MOBILE`) | ✅ Done | Atomic backfill when legacy rows exist; no-op on empty DB |
| Neon PgBouncer pool sizing (`DB_POOL_MAX=3`) & Phase 1 error mappings | ✅ Done | `SUPPLY_NAME_CONFLICT` (`409`), `SERVICE_UNAVAILABLE` (`503`) |
| Firebase ID token JWKS verifier & PostgreSQL rate limiter | ✅ Done | Web Crypto RS256 JWKS verification (3s timeout, `Cache-Control` caching) + `auth_rate_limits` fixed-window limiter |
| Session exchange (`POST /api/v1/auth/session`), 30-day JWT & PIN retirement | ✅ Done | Atomic `users` upsert/`firebase_uid` linking, 30-day HS256 JWT (`sub = userId`), `request.userId` context, log redaction, retired `/session` & `HOUSEHOLD_PIN` |
| Tenant-scoped storage, supplies & inventory APIs | ✅ Done | `BE-4` – `BE-6` complete: tenant-scoped storage, supplies & primary/backup/out-of-stock inventory projections, search & filters |
| Unified `+91` mobile OTP UI & 30-day client session lifecycle | ✅ Done | `FE-1`–`FE-4` complete: Firebase adapter, AuthPage, route guards, empty-account UX, account-switch isolation & journey tests |

---

## Automated Test Coverage

| Area | Status | Notes |
|---|---|---|
| PIN/JWT session behavior | ✅ Done | Unit, HTTP & PostgreSQL integration tests for `POST /api/v1/auth/session`, 30-day UUID JWTs, RS256 JWKS verification, rate limiting, PIN retirement & log redaction |
| Runtime configuration validation | ✅ Done | Unit + packaging hygiene tests requiring `DATABASE_URL`, `JWT_SECRET`, `FIREBASE_PROJECT_ID`, `ALLOWED_ORIGINS` (with `HOUSEHOLD_PIN` retired) |
| Unlock screen UI | ✅ Retired | Replaced by unified `+91` mobile OTP AuthPage (`FE-2`) |
| Indian mobile / OTP validation & Firebase Phone Auth adapter | ✅ Done | `FE-1`: Zod `+91`/OTP schemas, invisible reCAPTCHA phone adapter, anti-enumeration error mapping |
| Mobile OTP AuthPage & 30-day client session | ✅ Done | `FE-2`: `exchangeAuthSession`, JWT restore/purge, two-step AuthPage, `auth.test.tsx` |
| Protected route guards, session-expiry recovery & device-local logout | ✅ Done | `FE-3`: `/sign-in` guards, `401`/expired-JWT recovery prompt, mobile+desktop Log out, `route-guards.test.tsx` |
| Authenticated inventory journeys, empty-account UX & multi-user state isolation | ✅ Done | `FE-4`: empty states, `SUPPLY_NAME_CONFLICT` form preservation, session user cache + remount isolation, `inventory-journeys.test.tsx` |
| Storage reassignment logic | ✅ Done | Unit/HTTP + `TEST_DATABASE_URL` PostgreSQL integration tests for tenant-scoped storage CRUD, cross-tenant `404` non-disclosure & transactional reassignments |
| Supply CRUD | ✅ Done | Unit/HTTP + `TEST_DATABASE_URL` PostgreSQL integration tests for tenant-scoped supply CRUD, per-user case-insensitive supply-name uniqueness (`409` `SUPPLY_NAME_CONFLICT`), cross-tenant `400`/`404` isolation & independent primary/backup quantity updates |
| Inventory filters | ✅ Done | Unit/HTTP + `TEST_DATABASE_URL` PostgreSQL integration tests for tenant-scoped primary, backup & out-of-stock projections, case-insensitive supply-name search, primary/backup location & subsection filters, cross-tenant `200 []` non-disclosure & `400` query validation |
| Database migrations | ✅ Done | Unit + `TEST_DATABASE_URL` PostgreSQL integration tests (`001` & `002`) |
| Browser end-to-end journeys | ⬜ Not started | Follow-up from handover |

---

## Operational Gaps (Pre-Production)

These are the known blockers before the app can be deployed and used in production. See `docs/handover.md` and `docs/deployment.md` for details.

| Gap | Status | Notes |
|---|---|---|
| Provision Neon database project | ⬜ Not started | |
| Configure backend secrets (JWT secret, PIN, DB URL) | ⬜ Not started | |
| AWS Lambda + API Gateway deployment | ⬜ Not started | Use `backend/serverless.yml` |
| Vercel project + environment variables | ⬜ Not started | `VITE_API_BASE_URL` required |
| CI/CD workflows (GitHub Actions) | ⬜ Not started | No workflow files checked in yet |
| Production smoke test | ⬜ Not started | Session, 401 check, CORS, supply CRUD, reassignment |
| Reconcile `docs/deployment.md` migration notes | ⬜ Not started | Doc says ordered discovery unimplemented — it is implemented; update doc |
| Clarify repo layout documentation | ⬜ Not started | Docs describe two separate repos; this is a monorepo |

---

## Upcoming Features

> This section is populated as new requirements are introduced through the product workflow.
> Format: use the increment workflow (Product Consultant → Architect → Delivery Planner → Implementation).

### How to add a new feature

1. Write a brief requirements sketch in `docs/requirements/vX.md`
2. Run the **product-consultant** skill → produces `docs/requirements/phaseX.md`, updates `docs/design.md`
3. Run the **architect** skill → updates `docs/technology.md`, `docs/architecture.md`, `docs/api.md`
4. Run the **delivery-planner** skill → produces `docs/delivery/phaseX/delivery-plan.md`, `backend-tasks.md`, `frontend-tasks.md`
5. Implement tasks using the backend/frontend implementer workflows
6. Update the **Changelog** section below when each task lands

### Feature candidates (not yet scoped)

| Idea | Source | Priority |
|---|---|---|
| CI/CD GitHub Actions workflows | `docs/handover.md` follow-up #2 | High (ops) |
| Expanded test coverage (storage, supply CRUD, E2E) | `docs/handover.md` follow-up #4 | High (quality) |
| Production deployment | `docs/handover.md` follow-up #1 | High (ops) |
| Low-stock threshold notifications | `docs/design.md` deferred section | Future |
| Quantity history / consumption log | `docs/design.md` deferred section | Future |
| Import / export | `docs/design.md` deferred section | Future |
| Expiration dates | `docs/design.md` deferred section | Future |
| Multi-household / account system | `docs/architecture.md` scalability section | Future |

---

## Changelog

| Date | Description | Author |
|---|---|---|
| 2026-11-29 | Initial progress tracker created at handover. MVP complete. | Handover |
| 2026-12-01 | Landed Phase 1 `BE-1`: multi-user schema & legacy data migration (`002_phase1_multi_user.sql`), `LEGACY_OWNER_MOBILE` session config plumbing, `DB_POOL_MAX=3` default, and `SUPPLY_NAME_CONFLICT`/`SERVICE_UNAVAILABLE` error mappings with unit + PostgreSQL integration tests. | Backend Implementer |
| 2026-12-01 | Landed Phase 1 `BE-2`: Node Web Crypto RS256 Firebase ID token JWKS verifier (`Cache-Control` warm-memory caching, strict 3s timeout, `+91` claim validation) and PostgreSQL fixed-window IP rate limiter (`auth_rate_limits` atomic upsert + opportunistic pruning) with unit and PostgreSQL integration tests. | Backend Implementer |
| 2026-12-01 | Landed Phase 1 `BE-3`: `POST /api/v1/auth/session` Firebase-to-Home-Store session exchange with atomic `users` provisioning/`firebase_uid` linking, 30-day (`2,592,000`s) UUID-`sub` HS256 JWTs, `requireAuth` `request.userId` context, PII/token log redaction, and full retirement of `POST /api/v1/session`, `passphrase.ts`, and `HOUSEHOLD_PIN`. | Backend Implementer |
| 2026-12-01 | Landed Phase 1 `BE-4`: extracted tenant-scoped storage service (`storage/index.ts`) and thin route handlers (`storage/routes.ts`) enforcing `request.userId` across location/subsection CRUD and atomic deletion reassignments (with `404` cross-tenant non-disclosure and `400` rollback on foreign/invalid targets), plus unit/HTTP and PostgreSQL integration tests. | Backend Implementer |
| 2026-12-01 | Landed Phase 1 `BE-5`: extracted tenant-scoped supplies service (`supplies/index.ts`) and thin route handlers (`supplies/routes.ts`) enforcing `request.userId` across supply CRUD, primary/backup assignment ownership validation (`400`), per-user case-insensitive supply-name uniqueness (`409` `SUPPLY_NAME_CONFLICT`), backup removal, and independent quantity updates (`404` before `409` on `PATCH /backup-quantity`), with unit/HTTP and PostgreSQL integration tests. | Backend Implementer |
| 2026-12-01 | Landed Phase 1 `BE-6`: extracted tenant-scoped inventory projection service (`inventory/index.ts`) and thin route handlers (`inventory/routes.ts`) enforcing `request.userId` across `GET /api/v1/supplies` (`search`, `primaryLocationId`, `primarySubsectionId`, `outOfStock=true`) and `GET /api/v1/inventory/backup` (`backupLocationId`, `search`) with cross-tenant `200 []` filter non-disclosure, strict `400` query validation, and unit/HTTP + PostgreSQL integration tests. | Backend Implementer |
| 2026-12-02 | Landed Phase 1 `FE-1`: added Firebase Web SDK and public Firebase env config, `+91` Indian mobile normalization/validation and 6-digit OTP Zod schemas, Firebase Phone Auth client adapter (invisible reCAPTCHA, confirmation-handle superseding, immediate `signOut` after ID token), and unit tests for validation, token+signOut, handle superseding, and anti-enumeration error mapping. | Frontend Implementer |
| 2026-12-02 | Landed Phase 1 `FE-2`: replaced PIN unlock with `exchangeAuthSession` (`POST /auth/session`), 30-day JWT AuthProvider (`completeSignIn`/`signOut`), unified two-step `+91` AuthPage (OTP resend cooldown, change-number, anti-enumerating errors), and `auth.test.tsx` covering the sign-in journey. | Frontend Implementer |
| 2026-12-02 | Landed Phase 1 `FE-3`: explicit `/sign-in` protected-route guards, `401`/expired-JWT session-expiry recovery with re-auth prompt, device-local **Log out** on mobile header and desktop sidebar, and `route-guards.test.tsx`. | Frontend Implementer |
| 2026-12-02 | Landed Phase 1 `FE-4`: empty-account onboarding states (inventory/storage/supply), `SUPPLY_NAME_CONFLICT` FieldError + form preservation, session user persistence with protected-route remount and filter reset on account switch, and `inventory-journeys.test.tsx` multi-screen journeys. | Frontend Implementer |

---

## Reference Documents

| Document | Purpose |
|---|---|
| `docs/handover.md` | Handover notes and follow-ups |
| `docs/requirements/mvp.md` | Full MVP requirements and acceptance criteria |
| `docs/design.md` | Product design and navigation model |
| `docs/architecture.md` | System and security architecture |
| `docs/technology.md` | Stack decisions and rationale |
| `docs/api.md` | API endpoint and error contract |
| `docs/deployment.md` | Production deployment runbook |
| `docs/style-guide.md` | UI design system and component patterns |
