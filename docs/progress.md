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

## Automated Test Coverage

| Area | Status | Notes |
|---|---|---|
| PIN/JWT session behavior | ✅ Done | 20 backend tests passing |
| Runtime configuration validation | ✅ Done | |
| Unlock screen UI | ✅ Done | 3 frontend tests passing |
| Storage reassignment logic | ⬜ Not started | Follow-up from handover |
| Supply CRUD | ⬜ Not started | Follow-up from handover |
| Inventory filters | ⬜ Not started | Follow-up from handover |
| Database migrations | ⬜ Not started | Follow-up from handover |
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
