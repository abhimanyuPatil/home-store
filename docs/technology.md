# Technology Specification

## Decision Summary

Home Store lives in a single monorepo containing two independently deployed packages: a React 19 Progressive Web App (`frontend/`) hosted on Vercel and a Node.js/TypeScript Express 4 modular monolith (`backend/`) deployed as a single AWS Lambda behind an API Gateway HTTP API in `ap-south-1`. Persistent data lives in managed PostgreSQL on Neon.

In Phase 1, the MVP's shared four-digit household PIN is retired in favor of a **hybrid mobile authentication model**: **Firebase Phone Authentication** (Google Identity Platform) handles `+91` SMS OTP delivery, abuse protection, and code verification on the client, and the backend verifies the resulting Firebase ID token against Google's public JWKS keys to issue a **30-day Home Store bearer JWT** bound to a Neon PostgreSQL user account.

## Technology Stack

| Area | Decision | Reasoning |
| --- | --- | --- |
| Repository layout | Single monorepo (`frontend/`, `backend/`, `docs/`) | Keeps product specs, API contracts, backend modules, and frontend UI synchronized in atomic commits while preserving independent deployment targets. |
| Frontend | React 19 with TypeScript, Vite, Tailwind CSS, React Router 7, React Hook Form, and Zod | Matches the mobile-first CRUD, filtered inventory, and two-step `+91` OTP sign-in flows with strong client-side validation and shared TypeScript ergonomics. |
| PWA | Web app manifest and service-worker installability | Provides mobile home-screen installability and app-shell behavior. Offline data synchronization remains out of scope. |
| Frontend hosting | Vercel | CDN-backed static hosting with zero-config builds and preview deployments from the `frontend/` workspace. |
| Backend | Node.js (>= 20) with TypeScript and Express 4 | Low operational overhead and clean modular structure (`auth`, `storage`, `supplies`, `inventory`). Express 4 is retained for `serverless-http` compatibility. |
| Compute | AWS Lambda (`ap-south-1`) | Pay-per-use serverless execution aligned with intermittent household inventory traffic and low latency for Indian (`+91`) users. |
| API gateway | AWS API Gateway HTTP API | Lightweight, low-cost HTTPS entry point for the Express Lambda application. |
| API style | Versioned HTTPS REST/JSON (`/api/v1`) | Fits resource-oriented CRUD, filtered inventory projections, and stateless bearer-token exchange cleanly. |
| Database | PostgreSQL on Neon (via PgBouncer `-pooler` endpoint) | Relational foreign keys, composite tenant constraints, and ACID transactions enforce per-user isolation and atomic deletion reassignments; pooled connections support concurrent Lambda invocations safely. |
| Local database | Local PostgreSQL instance | Local development runs `tsx` / `serverless-offline` against developer-managed PostgreSQL without sharing deployed Neon data. |
| Database access | Parameterized SQL via `pg` and ordered transactional SQL migrations | Keeps queries, composite foreign keys, and schema migrations explicit without ORM overhead. |
| Phone OTP & SMS delivery | Firebase Phone Authentication (Google Identity Platform, `+91` only) | Provides managed Indian SMS OTP delivery, invisible reCAPTCHA bot defense, and per-number/per-IP verification throttling without operating a custom OTP engine or separate SMS carrier integration. |
| Backend token verification | Lightweight RS256 JWKS verification (`jose` / Node Web Crypto) | Verifies Firebase ID tokens against Google's public SecureToken JWKS keys in memory without bundling the heavy `firebase-admin` SDK or storing a Google service-account private key secret in Lambda. |
| Session management | App-signed HS256 JWT (`30-day` expiry) stored in `localStorage` | Gives Home Store full ownership of the 30-day multi-device session lifecycle and device-local logout after the one-time Firebase OTP token exchange. |
| Rate-limit store | PostgreSQL in Neon | Persists API rate-limit windows across stateless Lambda cold starts and concurrent instances without introducing Redis/Upstash infrastructure. |
| Cache | None (except in-memory JWKS public-key caching per warm Lambda) | Per-user inventory datasets are small and indexed; an external cache layer is unnecessary at Phase 1 scale. |
| Queue / background jobs | None | All inventory and session-exchange operations execute synchronously; expired rate-limit windows are pruned opportunistically without background workers. |
| Search | PostgreSQL tenant-scoped indexed search | Case-insensitive supply-name matching scoped by `user_id` is fast in PostgreSQL without a dedicated search engine. |
| Object storage | None | Phase 1 has no user avatars, supply images, or file imports/exports. |
| CI/CD | GitHub Actions workflows + Vercel Git integration | Automates linting, typechecking, automated tests, controlled database migrations, and deployments. |
| Observability | AWS CloudWatch structured JSON logs/metrics + GCP/Firebase SMS billing alerts | Provides request tracing, error/latency visibility, PII-safe diagnostics, and spend guardrails against SMS abuse. |
| Testing | Vitest, Supertest, and React Testing Library | Fast TypeScript unit and integration testing across backend routes/migrations (with mocked JWKS verification) and frontend journeys (with mocked auth/API adapters). |

## Environment Model

- **Local development** uses local PostgreSQL, backend `.env` configuration, and either Firebase Auth test phone numbers / Firebase Auth Emulator or mocked auth adapters during automated test runs.
- **Deployed production** uses Vercel (`frontend/`), AWS Lambda + API Gateway in `ap-south-1` (`backend/`), Firebase Identity Platform (`+91` region-locked), and Neon PostgreSQL (pooled connection string).
- **Frontend public configuration** contains only non-secret build variables:
  - `VITE_API_BASE_URL`
  - `VITE_FIREBASE_API_KEY`
  - `VITE_FIREBASE_AUTH_DOMAIN`
  - `VITE_FIREBASE_PROJECT_ID`
- **Backend runtime configuration** is injected via environment secrets/variables and never committed to git:
  - `DATABASE_URL` (Neon pooled `-pooler` connection URL in production)
  - `JWT_SECRET` (minimum 32 characters, used to sign 30-day Home Store HS256 JWTs)
  - `FIREBASE_PROJECT_ID` (used to validate Firebase ID token `iss` and `aud` claims against Google's JWKS)
  - `ALLOWED_ORIGINS` (comma-separated allowed CORS origins for the deployed PWA and local dev)
  - Optional rate-limit overrides (window duration and max requests for session exchange)
- **Migration-only configuration:**
  - `LEGACY_OWNER_MOBILE` (`+91XXXXXXXXXX`) — required **only** when running the Phase 1 migration against a database that contains pre-existing unowned PIN-era records; unused afterwards and omitted in empty environments.
- **Retired configuration:**
  - `HOUSEHOLD_PIN` is retired in Phase 1 and removed from backend startup validation.

## Cost and Hosting Rationale

Phase 1 targets an early consumer launch of **up to ~1,000 users and fewer than 50 concurrent sessions**:

- **Neon PostgreSQL** scales down during idle periods and handles multi-user row-scoped workloads efficiently when accessed through its built-in PgBouncer pooler.
- **AWS Lambda + API Gateway (`ap-south-1`)** and **Vercel** preserve near-zero baseline compute cost while keeping API latency low for users in India.
- **Firebase Phone Authentication** eliminates upfront carrier/DLT plumbing for launch while shifting variable cost to per-verification SMS usage on Google's Blaze plan. Locking Firebase's SMS Region Policy to India (`+91`), enforcing resend cooldowns, and configuring GCP/Firebase budget alerts and daily quota caps keep messaging spend predictable.
- **PostgreSQL-backed rate limiting** avoids paying for or operating an external Redis cluster solely to throttle authentication exchanges across Lambda instances.

## Explicit Non-decisions

Phase 1 does not introduce microservices, GraphQL, WebSockets, offline PWA sync, `firebase-admin` service-account credentials, server-side session revocation tables, RBAC/ABAC authorization engines, Redis/Upstash caching, message queues, scheduled cron workers, full-text search engines, or object storage.
