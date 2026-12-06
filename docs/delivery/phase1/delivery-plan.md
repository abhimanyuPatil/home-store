# Phase 1 Delivery Plan — Mobile User Accounts (`+91` OTP & Multi-User Isolation)

## 1. Overview & Sequencing Strategy

Phase 1 replaces the shared four-digit household PIN gate with individual user accounts authenticated via Indian mobile numbers (`+91`) and SMS one-time verification codes (OTP), backed by strict per-account inventory isolation in PostgreSQL and 30-day multi-device bearer sessions.

Per team planning decisions:

- **Execution order:** **Backend first, then frontend.** Stabilizing the multi-tenant schema, one-time legacy data migration (`002`), Firebase JWKS session exchange (`POST /api/v1/auth/session`), and tenant-scoped domain APIs first ensures the backend contract is complete and verified before rewiring the PWA authentication flow and navigation shell.
- **Backend testing strategy:** Every backend task ships deterministic unit and Supertest HTTP tests in `npm test` (with mocked JWKS and database adapters where appropriate), paired with **local PostgreSQL integration tests** (gated via `TEST_DATABASE_URL`) that verify Migration `002` backfill/rollback behavior, composite tenant foreign keys, per-user case-insensitive uniqueness, and cross-account isolation against real PostgreSQL.

Reference specifications:

- Product requirements: `docs/requirements/phase1.md` (building on `docs/requirements/mvp.md`)
- Product design: `docs/design.md` and `docs/style-guide.md`
- Technical architecture & stack: `docs/architecture.md` and `docs/technology.md`
- API contract: `docs/api.md`

---

## 2. Development Phases

### Phase 1A — Database Multi-Tenancy & Legacy Migration Foundation (`BE-1`)

Establishes the relational multi-user schema (`users`, `auth_rate_limits`, `user_id` ownership columns, composite tenant foreign keys, per-user case-insensitive supply-name index), updates the migration runner to pass `LEGACY_OWNER_MOBILE` into the migration transaction for conditional PIN-era data backfill, bounds Lambda connection pooling (`max: 3`), and adds Phase 1 error codes/mappings (`SUPPLY_NAME_CONFLICT`, `503` upstream JWKS unavailability).

### Phase 1B — Hybrid Authentication & PIN Retirement (`BE-2`, `BE-3`)

Implements RS256 Firebase ID token verification against Google's SecureToken JWKS (warm-Lambda `Cache-Control` caching + 3-second HTTP timeout) and PostgreSQL-backed fixed-window IP rate limiting (`BE-2`), then exposes `POST /api/v1/auth/session` for atomic user provisioning/`firebase_uid` linking and 30-day HS256 JWT issuance, attaches `userId` (`sub` UUID) in `requireAuth`, enforces PII/token log redaction, and permanently retires `POST /api/v1/session`, `passphrase.ts`, and `HOUSEHOLD_PIN` (`BE-3`).

### Phase 1C — Tenant-Scoped Domain APIs (`BE-4`, `BE-5`, `BE-6`)

Updates every storage, supply, and inventory endpoint to derive tenant context exclusively from `request.userId`, enforce cross-tenant non-disclosure (`404` on unowned target resources, `400` on invalid/unowned assignment references, empty projections on foreign filter IDs), and preserve all MVP workflows per user account:

- `BE-4`: Storage locations, subsections, and transactional reassignment deletion.
- `BE-5`: Supply CRUD, per-user case-insensitive `SUPPLY_NAME_CONFLICT`, backup removal, and independent primary/backup quantity updates.
- `BE-6`: Primary, out-of-stock, and backup inventory projections, supply-name search, and location/subsection filters.

### Phase 1D — PWA Mobile OTP Authentication, Route Protection & Verification (`FE-1` – `FE-4`)

Integrates the Firebase Web SDK Phone Authentication adapter and `+91` validation schemas (`FE-1`), replaces the PIN unlock flow with `POST /api/v1/auth/session`, 30-day `localStorage` JWT management, and the unified two-step `+91` mobile + 6-digit OTP verification screen (`FE-2`), enforces unauthenticated deep-link redirects, `401` session-expiry recovery, and mobile/desktop device-local **Log out** (`FE-3`), and verifies empty-account onboarding and cross-user browser state isolation across all inventory views (`FE-4`).

---

## 3. Milestones

| Milestone | Completed Tasks | Exit Criteria |
| --- | --- | --- |
| **M1: Multi-Tenant Schema & Migration Ready** | `BE-1` | Migration `002` passes empty-DB, legacy-backfill (`LEGACY_OWNER_MOBILE`), invalid-mobile rollback, idempotency, and composite-FK PostgreSQL tests; backend build/lint/tests green. |
| **M2: Hybrid Auth API Live & PIN Retired** | `BE-2`, `BE-3` | `POST /api/v1/auth/session` verifies `+91` Firebase ID tokens via JWKS, enforces PostgreSQL IP rate limits, upserts/links `users`, issues 30-day JWTs, attaches `request.userId`, and `POST /api/v1/session` + `HOUSEHOLD_PIN` are removed. |
| **M3: Backend Multi-User API Complete** | `BE-4`, `BE-5`, `BE-6` | All storage, supply, reassignment, quantity, search, and filter endpoints enforce strict per-user isolation and non-disclosure; full backend build, lint, unit/HTTP, and PG integration suites pass. |
| **M4: PWA Unified `+91` OTP & Session Lifecycle Complete** | `FE-1`, `FE-2`, `FE-3` | PIN UI removed; unified `+91` mobile entry + 6-digit OTP verification (60s resend cooldown, number change, 5m window), 30-day session persistence, deep-link route guards, `401` redirect, and mobile/desktop **Log out** pass all frontend checks. |
| **M5: Phase 1 Feature Complete** | `FE-4` | All backend and frontend tasks marked `Implemented`; empty-account UX and multi-user client state isolation verified; `npm run build`, `npm run lint`, and `npm test` pass in both `backend/` and `frontend/`; `docs/progress.md` updated. |

---

## 4. Critical Path

```text
BE-1 (Schema & Migration 002)
  └─► BE-2 (JWKS Verifier & PG Rate Limiter)
        └─► BE-3 (POST /auth/session, requireAuth userId & PIN Retirement)
              └─► BE-4 (Tenant-Scoped Storage & Reassignment)
                    └─► BE-5 (Tenant-Scoped Supplies & Quantities)
                          └─► BE-6 (Tenant-Scoped Inventory Projections)
                                └─► FE-4 (End-to-End Journey & Multi-User State Verification)
```

Frontend foundational tasks (`FE-1` → `FE-2` → `FE-3`) follow `BE-3` in the backend-first sequence (with `FE-1` having no code-level dependency on backend runtime if started early, and `FE-4` converging after both `BE-6` and `FE-3`).

---

## 5. Task & External Dependencies

### Internal Task Dependency Matrix

| Task | Depends On | Unlocks |
| --- | --- | --- |
| `BE-1`: Multi-User Schema, Migration `002` & Persistence Config | None | `BE-2`, `BE-3` |
| `BE-2`: Firebase JWKS Verifier & PostgreSQL Rate Limiter | `BE-1` | `BE-3` |
| `BE-3`: Session Exchange API, 30-Day Auth Context & PIN Retirement | `BE-1`, `BE-2` | `BE-4`, `BE-5`, `FE-2` |
| `BE-4`: Tenant-Scoped Storage Locations & Subsections | `BE-3` | `BE-5` |
| `BE-5`: Tenant-Scoped Supplies & Assignment Quantities | `BE-3`, `BE-4` | `BE-6`, `FE-4` |
| `BE-6`: Tenant-Scoped Inventory Views, Search & Filters | `BE-5` | `FE-4` |
| `FE-1`: `+91` Validation Schemas & Firebase Phone Auth Adapter | None (scheduled after `BE-6` in backend-first plan) | `FE-2` |
| `FE-2`: Session Exchange Client, 30-Day `AuthProvider` & Unified Auth Screen | `FE-1`, `BE-3` | `FE-3` |
| `FE-3`: Deep-Link Route Guards, `401` Expiry Recovery & Device-Local Logout | `FE-2` | `FE-4` |
| `FE-4`: Authenticated Inventory Journeys & Cross-User State Cleanup | `FE-3`, `BE-4`, `BE-5`, `BE-6` | Phase 1 Release |

### External & Operational Dependencies (Pre-Release Configuration)

These environment prerequisites do not block local implementation or automated tests, but must be configured before production rollout:

1. **Firebase Identity Platform (`+91` Phone Auth):**
   - Enable Phone sign-in provider in Firebase Console.
   - Lock **SMS Region Policy** strictly to **Allow `+91` (India) only**.
   - Restrict **Authorized Domains** to `localhost` (dev) and the production Vercel domain.
   - Configure GCP/Firebase budget alerts and daily SMS quota caps.
2. **Environment Variables & Secrets:**
   - Backend runtime: `DATABASE_URL` (Neon `-pooler`), `JWT_SECRET` (>= 32 chars), `FIREBASE_PROJECT_ID`, `ALLOWED_ORIGINS`. Remove `HOUSEHOLD_PIN`.
   - Backend migration run (only when unowned PIN-era rows exist): `LEGACY_OWNER_MOBILE=+91XXXXXXXXXX`.
   - Frontend build (`Vercel`): `VITE_API_BASE_URL`, `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_PROJECT_ID`.

---

## 6. Risks & Mitigations

| Risk | Impact | Mitigation |
| --- | --- | --- |
| **Legacy migration run against PIN-era data without valid `LEGACY_OWNER_MOBILE`** | Unowned rows could fail `NOT NULL` constraints or attach to a malformed phone number. | Migration `002` checks for unowned rows inside a single advisory-locked transaction, validates `^\+91[6-9][0-9]{9}$` before mutating rows, and aborts with full rollback if missing or invalid (`BE-1`). |
| **Cross-tenant data disclosure via resource UUID guessing or error status side channels** | User B could infer whether a supply or location UUID exists under User A (e.g., `409` vs `404` on `backup-quantity` or location delete). | Enforce `user_id` predicates on every SQL query, composite `(..., user_id)` PostgreSQL foreign keys (`BE-1`), and explicit ownership verification before returning `409` domain conflicts (`BE-4`, `BE-5`). |
| **Account enumeration during OTP send or session exchange** | Attackers could probe which `+91` numbers have accounts. | Use a single unified UI flow, identical step transitions, uniform `200` response shapes on `POST /api/v1/auth/session`, and generic error messages across both client and API (`BE-3`, `FE-2`). |
| **Upstream Google JWKS latency or outage on Lambda cold start** | Hung requests could stall Lambda concurrency and time out API Gateway. | Cache JWKS public keys in warm Lambda memory per `Cache-Control` and enforce a strict 3-second HTTP fetch timeout returning `503` with a safe retry message (`BE-2`). |
| **SMS toll-fraud / OTP pumping costs** | Automated bots could trigger excessive SMS charges. | Lock Firebase SMS Region Policy to `+91` only, enforce invisible reCAPTCHA + 60-second resend cooldown in PWA (`FE-1`, `FE-2`), and enforce PostgreSQL-backed per-IP rate limiting on `/api/v1/auth/session` (`BE-2`). |
| **Stale client state leaking across user accounts on shared browsers** | User B signing in after User A logs out on the same browser could briefly see cached UI state or leftover Firebase auth tokens. | Immediately sign out ephemeral Firebase client auth after ID token exchange (`FE-1`), clear token + cached view state on logout/`401` (`FE-3`), and verify multi-user browser switching in `FE-4`. |
