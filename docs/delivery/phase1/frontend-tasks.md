# Phase 1 Frontend Tasks

Implement tasks strictly **one at a time** in dependency order following `.cursor/rules/frontend.mdc`, `.cursor/rules/common-engineering.mdc`, and `docs/style-guide.md`. After completing a task, verify `npm run build`, `npm run lint`, and `npm test` inside `frontend/`, mark the task status as `Implemented`, and update `docs/progress.md`.

---

## Task `FE-1`: Indian Mobile & OTP Validation Utilities and Firebase Phone Auth Client Adapter

- **Status:** Implemented
- **Objective:** Add the Firebase Web SDK and public environment configuration, build the `+91` Indian mobile number normalization/validation and 6-digit OTP Zod schemas, and encapsulate Firebase Phone Authentication (`signInWithPhoneNumber` + invisible `RecaptchaVerifier` + immediate client sign-out after ID token extraction) behind a clean, testable adapter.
- **Inputs:**
  - `docs/requirements/phase1.md` (FR-1, FR-2, Validation, Error Handling)
  - `docs/technology.md` (Frontend stack, Phone OTP & SMS delivery, Environment Model)
  - `docs/architecture.md` (Unified Mobile Sign-In & Session Exchange, Anti-Enumeration, PII & Secret Hygiene)
  - `frontend/package.json`
  - `frontend/.env.example`
  - `frontend/src/vite-env.d.ts`
- **Expected Output:**
  - `firebase` added to `frontend/package.json` dependencies.
  - `frontend/.env.example` and `frontend/src/vite-env.d.ts` updated with `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, and `VITE_FIREBASE_PROJECT_ID` alongside `VITE_API_BASE_URL`.
  - Validation & normalization module (`frontend/src/auth/validation.ts` or similar) providing:
    - Whitespace stripping and validation for 10-digit Indian mobile numbers (`^[6-9][0-9]{9}$` after removing spaces) with clear inline error messages and E.164 formatter (`+91XXXXXXXXXX`).
    - Zod schema for 6-digit numeric OTP input (`^[0-9]{6}$`).
  - Firebase Phone Auth adapter (`frontend/src/auth/firebasePhoneAuth.ts` or similar) providing:
    - Invisible `RecaptchaVerifier` setup/reset bound to a container element.
    - `sendPhoneOtp(e164MobileNumber)` returning an opaque confirmation handle and discarding/superseding any prior pending confirmation handle on resend or mobile-number change.
    - `verifyPhoneOtp(handle, otpCode)` verifying the 6-digit code, obtaining the RS256 Firebase `idToken`, and immediately signing out the ephemeral Firebase client auth session so only the Home Store JWT governs session state.
    - Safe, non-enumerating error normalization mapping Firebase Auth errors to user-facing categories (`invalid_or_expired_otp`, `rate_limited`, `delivery_failed`) without exposing provider internals or registration status.
  - Unit tests in `frontend/tests/` covering mobile normalization/validation, OTP schema validation, Firebase adapter token retrieval + immediate Firebase `signOut`, confirmation handle superseding, and anti-enumeration error mapping.
- **Acceptance Criteria:**
  - Valid 10-digit Indian numbers with or without spaces (e.g., `"98765 43210"`, `" 6123456789 "`) normalize to `"+919876543210"` / `"+916123456789"`.
  - Empty strings, alphabetic characters, < 10 or > 10 digits, or leading digits `0`–`5` fail client validation before any OTP request is dispatched.
  - OTP inputs other than 6 numeric digits (`0`–`9`) fail client validation.
  - After `verifyPhoneOtp` resolves `idToken`, Firebase client `signOut` has been invoked and no OTP value is persisted in `localStorage` or `sessionStorage`.
  - `npm run build`, `npm run lint`, and `npm test` pass in `frontend/`.
- **Dependencies:** None

---

## Task `FE-2`: Session Exchange Client, 30-Day `AuthProvider`, and Unified `+91` Mobile OTP Sign-In Screen (Retire PIN Unlock)

- **Status:** Implemented
- **Objective:** Replace PIN session creation in `api.ts` and `auth.tsx` with `POST /api/v1/auth/session` (`{ idToken }`) and 30-day JWT session persistence, delete `UnlockPage.tsx`, and implement the unified two-step `+91` mobile authentication and 6-digit OTP verification screen.
- **Inputs:**
  - `docs/requirements/phase1.md` (FR-1, FR-2, FR-3, FR-5, Acceptance Criteria F-1, F-2, F-5)
  - `docs/design.md` (Authentication and session access)
  - `docs/style-guide.md`
  - `docs/api.md` (`POST /api/v1/auth/session`, Error Contract)
  - `frontend/src/api.ts`
  - `frontend/src/auth.tsx`
  - `frontend/src/types.ts`
  - `frontend/src/pages/UnlockPage.tsx`
  - `frontend/src/App.tsx`
  - `frontend/tests/unlock.test.tsx`
- **Expected Output:**
  - `frontend/src/api.ts` removing `createSession(pin)` (`/session`) and exposing `exchangeAuthSession(idToken)` calling `POST /auth/session` (`{ idToken }`) and returning `{ token, expiresAt, user }`.
  - `frontend/src/auth.tsx` managing the 30-day bearer JWT in `localStorage` (restoring unexpired tokens across browser refreshes, purging expired/malformed tokens on startup, exposing `completeSignIn(idToken)` and `signOut()`, and never storing OTP codes or Firebase tokens).
  - `frontend/src/pages/AuthPage.tsx` (replacing deleted `frontend/src/pages/UnlockPage.tsx`) styled per `docs/style-guide.md` using React Hook Form, Zod, and `FieldError`:
    - **Step 1 — Unified Mobile Entry:** Single sign-in experience (no separate Sign up / Log in toggle, no PIN field) displaying a fixed `+91` country code prefix, 10-digit mobile input (`inputMode="numeric"` / `tel`), inline validation preserving entered digits on error, and OTP submit action.
    - **Step 2 — OTP Verification:** Displays the target `+91` mobile number, 6-digit numeric OTP input (`autoComplete="one-time-code"`), **Resend code** control disabled during a 60-second cooldown countdown (requesting a new OTP, resetting the 5-minute window and 60-second cooldown, and invalidating the prior confirmation handle), 5-minute client expiry state handling, and **Change mobile number** control returning to Step 1 with the mobile input preserved for editing and without creating a session.
    - **Resilient & Anti-Enumerating Feedback:** Displays generic, non-enumerating inline/banner errors for OTP delivery failures, invalid/expired codes, `429` rate-limit blocks, and `503` service unavailability while preserving user-entered mobile numbers and OTP digits on transient failures; clears in-memory OTP state upon successful verification.
  - Comprehensive component/integration tests (replacing `frontend/tests/unlock.test.tsx` with `frontend/tests/auth.test.tsx`).
- **Acceptance Criteria:**
  - Opening the unauthenticated app renders the unified `+91` mobile sign-in screen; no PIN screen or `/session` request exists anywhere in `frontend/`.
  - Invalid mobile numbers show inline validation without clearing user input and do not invoke `sendPhoneOtp`.
  - Valid 10-digit Indian numbers transition identically to the OTP verification screen showing the formatted `+91` number and starting a 60-second **Resend code** cooldown.
  - **Resend code** cannot be triggered during the 60-second cooldown; once elapsed, triggering it dispatches a new OTP, invalidates the previous confirmation handle, and restarts the cooldown.
  - **Change mobile number** returns to the `+91` mobile entry step without calling `/auth/session` or persisting a token.
  - Submitting a valid 6-digit OTP within 5 minutes exchanges the Firebase `idToken` via `POST /api/v1/auth/session`, persists only the Home Store JWT in `localStorage`, and clears OTP state from memory.
  - Incorrect/expired OTPs, `429` rate limits, and network/`503` errors show clear, safe messages without disclosing account existence and keep user input intact for retry.
  - Refreshing the app with a valid 30-day JWT keeps the user signed in; an expired JWT in `localStorage` is purged on load.
  - `npm run build`, `npm run lint`, and `npm test` pass in `frontend/`.
- **Dependencies:** `FE-1`, `BE-3`

---

## Task `FE-3`: Protected Deep-Link Route Guards, `401` Session Expiry Recovery & Device-Local Logout Navigation

- **Status:** Implemented
- **Objective:** Enforce explicit router redirection to the mobile authentication screen for unauthenticated access to any protected route or deep link, clear stale session state with a re-sign-in prompt when a session expires or returns `401`, and update navigation from desktop-only "Lock app" to **Log out** accessible on both mobile and desktop viewports.
- **Inputs:**
  - `docs/requirements/phase1.md` (FR-3, Error Handling, Acceptance Criteria F-3)
  - `docs/design.md` (Navigation and Views)
  - `docs/style-guide.md`
  - `docs/api.md` (Authenticated requests & device-local logout)
  - `frontend/src/App.tsx`
  - `frontend/src/components/Layout.tsx`
  - `frontend/src/auth.tsx`
  - `frontend/src/api.ts`
- **Expected Output:**
  - `frontend/src/App.tsx` updated with explicit protected route guarding so unauthenticated visits to `/`, `/backup`, `/out-of-stock`, `/storage`, `/supplies/new`, `/supplies/:supplyId/edit`, or unknown paths redirect to the mobile authentication route (e.g., `/sign-in`), and authenticated visits to `/sign-in` redirect to `/`.
  - Session-expiry recovery in `frontend/src/auth.tsx` and `frontend/src/api.ts`: when a protected API call receives `401` or a stored JWT expires before a protected action, `localStorage` session state is cleared, the user is redirected to the mobile authentication screen, and a clear prompt informs the user that their session expired and asks them to sign in again.
  - `frontend/src/components/Layout.tsx` replacing the desktop-only `Lock app` button (`hidden ... lg:flex`) with a **Log out** control accessible on both mobile/tablet header/nav and desktop sidebar that clears only the current device's local session without calling a server logout endpoint.
  - Automated router, session-expiry, and logout tests in `frontend/tests/`.
- **Acceptance Criteria:**
  - Navigating directly to `/`, `/backup`, `/out-of-stock`, `/storage`, `/supplies/new`, or `/supplies/123/edit` without a valid session redirects to the unified `+91` mobile authentication screen.
  - Selecting **Log out** on either mobile or desktop viewport clears `localStorage` session state, redirects to the mobile authentication screen, and prevents protected routes from rendering until a new session is established.
  - Receiving a `401` from any protected API request clears `localStorage` session state, redirects to the mobile authentication screen, and displays a prompt to sign in again.
  - `npm run build`, `npm run lint`, and `npm test` pass in `frontend/`.
- **Dependencies:** `FE-2`

---

## Task `FE-4`: Authenticated Inventory Journeys, Empty-Account UX & Multi-User Client State Verification

- **Status:** Implemented
- **Objective:** Audit and verify all inventory, storage, and supply management screens (`InventoryPage`, `StoragePage`, `SupplyFormPage`) under the Phase 1 multi-user contract—ensuring clean empty-account onboarding states, proper handling of Phase 1 error envelopes (`SUPPLY_NAME_CONFLICT`, `404`, `409`), zero residual PIN artifacts, and zero stale client state leakage when switching accounts on the same browser.
- **Inputs:**
  - `docs/requirements/phase1.md` (FR-4, FR-5, Acceptance Criteria F-1 through F-5)
  - `docs/design.md`
  - `docs/style-guide.md`
  - `docs/api.md`
  - `frontend/src/pages/InventoryPage.tsx`
  - `frontend/src/pages/StoragePage.tsx`
  - `frontend/src/pages/SupplyFormPage.tsx`
  - `frontend/public/manifest.webmanifest`
- **Expected Output:**
  - Removal of any remaining PIN-era terminology, unused types, or cached state across `frontend/src/`, `frontend/public/`, and `frontend/tests/`.
  - Verification (and targeted fixes if needed) that:
    - Newly created accounts (`[]` locations and `[]` supplies) display clear empty states on Primary Inventory (`/`), Backup Inventory (`/backup`), Out of Stock (`/out-of-stock`), Storage Setup (`/storage`), and Supply creation (`/supplies/new`).
    - Logging out as User A and signing in as User B in the same browser session resets all view/filter/form state and fetches User B's isolated data cleanly.
    - Per-user `409` `SUPPLY_NAME_CONFLICT` and reassignment conflict responses surface clear feedback via existing `Feedback` / `FieldError` patterns while preserving user-entered form values.
  - Automated multi-screen journey tests in `frontend/tests/` validating first-time empty-account onboarding, authenticated CRUD/filter interaction, `SUPPLY_NAME_CONFLICT` form preservation, and User A → Log out → User B browser state isolation.
- **Acceptance Criteria:**
  - A newly authenticated first-time `+91` user lands on `/` seeing an empty primary inventory state without errors and can navigate to `/storage` and `/supplies/new`.
  - Signing in as User A (with supplies), logging out, and signing in as User B (empty inventory) immediately displays User B's empty inventory with zero flashes or remnants of User A's supplies or filters.
  - Submitting a duplicate supply name (`409` `SUPPLY_NAME_CONFLICT`) displays the conflict message while preserving all entered form fields on `SupplyFormPage`.
  - No references to `HOUSEHOLD_PIN`, `/session` PIN unlock, or "four-digit household PIN" remain anywhere in `frontend/`.
  - `npm run build`, `npm run lint`, and `npm test` pass in `frontend/`.
- **Dependencies:** `FE-3`, `BE-4`, `BE-5`, `BE-6`
