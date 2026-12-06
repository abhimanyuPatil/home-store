# Home Store — Phase 1 Functional Specification: Mobile User Accounts

## Goals

Phase 1 replaces the shared four-digit household PIN gate with individual user accounts identified by a verified Indian mobile number (`+91`), enabling Home Store to serve many independent users while keeping each user's household inventory strictly isolated.

Phase 1 must allow the product to:

- Authenticate users through a single unified mobile-number and SMS one-time verification code (OTP) flow without exposing whether a number is already registered.
- Automatically provision an isolated, empty inventory for first-time verified mobile numbers and sign returning users into their existing inventory.
- Preserve every MVP capability (storage locations, subsections, supplies, primary and backup assignments, quantity updates, search, and filters) scoped to the authenticated user's account.
- Maintain authenticated sessions for 30 days across multiple devices, with device-local sign-out.
- Retire shared PIN access and migrate any existing unowned PIN-era inventory data once to a single designated Indian mobile number.

---

## Features

- **F-1: Unified Mobile Number Entry & OTP Request (`+91` Only)** — A single authentication entry experience that collects a 10-digit Indian mobile number under a fixed `+91` country code and dispatches a 6-digit OTP without revealing account registration status.
- **F-2: OTP Verification, Automatic Account Creation & Sign-In** — A verification step accepting a 6-digit numeric OTP (5-minute validity) with resend cooldown and number-change controls, creating a new account on first verification or signing into an existing account.
- **F-3: Multi-Device Session Lifecycle & Device-Local Logout** — 30-day authenticated sessions supporting simultaneous use across devices, route protection for unauthenticated visitors, and a logout action that clears only the current device's session.
- **F-4: Per-Account Inventory Isolation** — Strict tenant scoping of all MVP storage, supply, assignment, search, filter, and uniqueness rules so users can only view and manage their own household data.
- **F-5: PIN Access Retirement & One-Time Legacy Data Migration** — Removal of the four-digit PIN unlock experience and session gate, paired with a one-time migration assigning existing PIN-era inventory records to a designated `+91` mobile number.

---

## Functional Requirements

### FR-1: Unified mobile number capture and OTP request

1. Unauthenticated users are presented with a single unified mobile authentication screen rather than separate Sign up and Log in screens.
2. The mobile number input displays a fixed India country code (`+91`) and collects a 10-digit Indian mobile number.
3. Incidental spaces in entered or pasted input are ignored, and valid numbers are normalized to international E.164 format (`+91` followed by 10 digits).
4. Submitting a valid mobile number requests delivery of a 6-digit numeric OTP via SMS and transitions the user to the OTP verification screen.
5. OTP send requests are rate-limited per mobile number and per client network origin to curb abuse and messaging costs.
6. Responses and UI messaging during OTP request must not disclose whether the mobile number already corresponds to an existing user account.

### FR-2: OTP verification, resend, and account provisioning

1. The OTP verification screen displays the target `+91` mobile number and provides an input for the 6-digit numeric code, a **Resend code** control, and a **Change mobile number** control.
2. Each issued OTP expires 5 minutes after creation.
3. After an OTP is sent, **Resend code** remains unavailable for a 60-second cooldown period before a new code can be requested.
4. Issuing a new OTP for a mobile number immediately invalidates any previously issued unverified OTP for that number.
5. Selecting **Change mobile number** returns the user to the mobile number entry screen without creating an account or establishing a session.
6. Submitting a valid, unexpired OTP for an unregistered mobile number creates a new user account with an empty inventory (zero locations and zero supplies) and establishes an authenticated session.
7. Submitting a valid, unexpired OTP for a registered mobile number establishes an authenticated session for that existing user account without creating a duplicate user.
8. OTP verification attempts are rate-limited separately from OTP send requests; repeated failed attempts are blocked before exhaustive guessing is possible.
9. OTP values must never be persisted on the client after verification completes.

### FR-3: Session lifecycle, route protection, and logout

1. A verified session remains valid for 30 days from issuance unless the user logs out on that device.
2. The same user account may hold active sessions concurrently across multiple browsers or devices, with all devices accessing the same household inventory.
3. Every inventory, storage, and supply screen and operation requires a valid authenticated user session.
4. Unauthenticated visitors navigating directly to any protected route or deep link are redirected to the unified mobile authentication screen.
5. When a session expires or is rejected as invalid, persisted client session state is cleared and the user is returned to the mobile authentication screen.
6. Authenticated users can trigger **Log out** from the application navigation; logging out clears the session on the current device only and returns that device to the mobile authentication screen without invalidating active sessions on other devices.

### FR-4: Authenticated, isolated use of MVP inventory features

1. Authenticated users have access to all MVP features: managing storage locations and subsections (including mandatory reassignment before deletion), managing supplies and units, managing primary and optional backup assignments, updating independent latest quantities, and browsing primary, backup, and out-of-stock views with search and filters.
2. Every storage location, subsection, supply, and assignment created during a session is owned exclusively by the authenticated user's account.
3. All queries, searches, filters, edits, reassignments, and deletions are restricted to records owned by the authenticated user.
4. During location or subsection deletion, replacement locations and subsections must belong to the same authenticated user's account.

### FR-5: PIN retirement and one-time legacy inventory migration

1. The four-digit PIN unlock screen is removed from the application, and PIN-based session creation is disabled.
2. Standard Phase 1 operation does not require or accept a household PIN.
3. A one-time legacy data migration assigns all existing unowned (PIN-era) storage locations, subsections, supplies, and assignments to a single designated Indian mobile number (`+91XXXXXXXXXX`).
4. If no user account exists yet for the designated mobile number when migration executes, the account is created and linked to all migrated records so the owner sees their complete prior inventory upon first OTP verification.
5. If an environment contains no unowned legacy records, no data reassignment occurs and newly created accounts begin with empty inventories.

---

## User Journeys

### First-time user onboarding

1. A new user opens Home Store and sees the unified mobile sign-in screen with `+91` pre-fixed.
2. The user enters their 10-digit mobile number and requests a verification code.
3. The user receives a 6-digit SMS OTP, enters it within 5 minutes, and submits it.
4. A new user account is created automatically, a 30-day session is established, and the user lands in an empty primary inventory view ready to set up storage locations and supplies.

### Returning user sign-in

1. A returning user opens Home Store on a new browser or after logging out and sees the unified mobile sign-in screen.
2. The user enters their registered 10-digit `+91` mobile number and requests a verification code.
3. The user enters the 6-digit SMS OTP within 5 minutes.
4. A 30-day session is established and the user lands in their primary inventory view displaying their existing supplies and storage assignments.

### Resending an OTP or correcting a mistyped number

1. After requesting an OTP, the user notices a typo in the displayed `+91` number or does not receive the SMS.
2. To fix a typo, the user selects **Change mobile number**, edits the 10-digit number on the entry screen, and requests a fresh code.
3. To request another SMS for the same number, the user waits for the 60-second cooldown to finish and selects **Resend code**, which issues a new 6-digit OTP and invalidates the previous code.

### Multi-device use and device-local logout

1. A user signs in on both their phone and laptop using the same `+91` mobile number; both devices display and update the same inventory.
2. On the laptop, the user selects **Log out**.
3. The laptop session is cleared and returns to the mobile sign-in screen, while the phone remains signed in for the remainder of its 30-day session.

### Legacy household owner transition

1. Existing PIN-era inventory data is assigned during the one-time Phase 1 migration to the household owner's designated `+91` mobile number.
2. The owner opens the updated app (no PIN screen is shown), enters that `+91` mobile number, and verifies the 6-digit OTP.
3. The owner lands in their primary inventory view with all prior locations, subsections, supplies, and quantities preserved.

---

## Business Rules

- **One account, one inventory:** Each verified `+91` mobile number identifies at most one user account, and each user account owns exactly one isolated household inventory.
- **India-only mobile scope:** Phase 1 accepts only 10-digit Indian mobile numbers under country code `+91`, normalized and stored in E.164 format (`+91XXXXXXXXXX`).
- **Unified authentication:** Sign-up and sign-in share a single user flow; account existence is neither checked visibly nor disclosed prior to valid OTP verification.
- **OTP lifecycle:** OTPs are 6-digit numeric codes, expire after 5 minutes, may only be used once, and are superseded whenever a newer OTP is issued for the same number.
- **Resend cooldown:** A 60-second cooldown applies between consecutive OTP requests from the verification flow.
- **Session rules:** Sessions last 30 days from verification; multiple concurrent device sessions per account are permitted; logout affects only the device where logout was invoked.
- **Initial account state:** Newly created accounts start with an empty inventory (no pre-populated locations, subsections, or supplies).
- **Per-account MVP rules:** All MVP product rules continue to apply within each user's isolated inventory:
  - Supply names are unique within a single user's inventory (different users may independently create supplies with the same name).
  - Storage locations and subsections are scoped to a single user's inventory; subsections cannot move across parent locations, and location/subsection deletion requires complete reassignment within that user's inventory.
  - Supported units (`g`, `kg`, `l`, `pack`, `bottle`), independent primary/backup latest quantities, decimal/zero quantities, and out-of-stock derivation remain unchanged from MVP.
- **Complete legacy ownership:** After Phase 1 migration, no unowned inventory records exist; all pre-existing PIN-era records belong to the single designated `+91` mobile number, and PIN authentication is unavailable.

---

## Validation

- **Mobile number input:** Must be a valid 10-digit Indian mobile number (10 digits starting with `6`, `7`, `8`, or `9` after stripping incidental whitespace) combined with `+91`. Reject empty, alphabetic, incomplete, overlong, or non-Indian numbers before requesting an OTP.
- **OTP input:** Must be exactly 6 numeric digits (`0`–`9`) before verification is submitted.
- **OTP state validation:** Reject OTP submissions that do not match the latest active code for that mobile number, have already been consumed, have expired past the 5-minute window, or have exceeded allowed verification attempts.
- **Cooldown & rate limits:** Block OTP resend requests during the 60-second cooldown and reject OTP send or verify requests that exceed abuse rate limits.
- **Tenant-scoped inventory validation:** Validate supply-name uniqueness, location-subsection parent-child integrity, distinct primary vs. backup assignments, and deletion reassignments strictly within the authenticated user's inventory.
- **Legacy migration validation:** When unowned inventory rows exist at migration time, require a valid designated `+91` E.164 mobile number before completing the migration; reject migration rather than leaving unowned records or attaching them to an invalid identifier.

---

## Permissions

| Actor | Permitted actions | Prohibited actions |
| --- | --- | --- |
| Unauthenticated user | View unified mobile authentication screen; submit `+91` mobile number to request OTP; submit OTP to verify and start session. | View or mutate any inventory views, storage locations, subsections, supplies, or assignments. |
| Authenticated user | Read and mutate all storage locations, subsections, supplies, and assignments owned by their own account; log out on the current device. | View, reference, reassign into, or mutate any data owned by another user account; share inventory with other accounts. |

Phase 1 defines no administrative, support, viewer, or shared-household roles.

---

## Error Handling

- **Client-side format errors:** Invalid mobile numbers or incomplete OTPs show clear inline feedback without clearing user input.
- **OTP send failures:** If OTP delivery cannot be completed, display a safe, generic error advising the user to try again shortly, without disclosing whether the number is registered or exposing provider failure details.
- **Invalid or expired OTP:** Display a generic verification error stating that the code is invalid or expired, keeping the user on the verification step so they can retry or request a new code once eligible.
- **Rate-limit blocks:** When OTP send or verify limits are exceeded, display a clear message asking the user to wait before trying again, without revealing account existence.
- **Expired or missing session:** When any protected action fails due to an expired or invalid session, clear local session state and redirect the user to the mobile authentication screen with a prompt to sign in again.
- **Unauthorized or cross-account resource references:** Any attempt to read, edit, delete, or reassign against an identifier not owned by the authenticated user fails safely without disclosing whether the record exists under another account.

---

## Acceptance Criteria

### F-1: Unified Mobile Number Entry & OTP Request (`+91` Only)

- Opening the app without a valid session presents a single unified mobile authentication screen showing the fixed `+91` country code.
- Entering an invalid mobile number (e.g., fewer than 10 digits, non-digits, or invalid leading digit) prevents OTP submission and shows a clear validation message.
- Submitting a valid 10-digit Indian mobile number transitions to the OTP verification screen for both previously registered and brand-new numbers with identical user-facing behavior (no account enumeration).
- Repeated OTP requests beyond configured rate limits are rejected with a safe retry-later message.

### F-2: OTP Verification, Automatic Account Creation & Sign-In

- The verification screen shows the target `+91` number, accepts a 6-digit numeric OTP, enforces a 60-second cooldown before **Resend code** can be triggered, and allows returning to edit the mobile number via **Change mobile number**.
- Submitting a valid OTP within 5 minutes for a first-time number creates one user account, establishes a session, and opens an empty primary inventory view.
- Submitting a valid OTP within 5 minutes for an existing number signs into that account without creating a duplicate user and displays that user's saved inventory.
- Submitting an incorrect OTP, an OTP older than 5 minutes, or an OTP superseded by **Resend code** fails with a generic error and does not establish a session.
- Exceeding verification attempt limits blocks further guesses for that verification cycle with a clear error message.
- After verification succeeds, no OTP value remains stored on the client.

### F-3: Multi-Device Session Lifecycle & Device-Local Logout

- Refreshing or reopening the app within 30 days of verification keeps the user signed in without re-entering their mobile number or OTP.
- Direct navigation to `/`, `/backup`, `/out-of-stock`, `/storage`, or supply routes without a valid session redirects to the mobile authentication screen.
- Signing in with the same `+91` number on a second device succeeds while keeping the first device signed in, and both devices reflect the same inventory data.
- Selecting **Log out** clears the current device's session, redirects to the mobile authentication screen, prevents subsequent unauthenticated data access from that device, and leaves sessions on other devices active.
- When a 30-day session expires, the next protected interaction clears the stale session and prompts the user to sign in again.

### F-4: Per-Account Inventory Isolation

- All MVP storage, supply, assignment, quantity, search, filter, and deletion-reassignment journeys work identically for an authenticated user within their own inventory.
- User A and User B (authenticated with different `+91` numbers) cannot see, search, filter, edit, delete, or reassign into each other's locations, subsections, or supplies.
- User B can create a supply or storage location with the exact same name as one already created by User A without a uniqueness conflict, while duplicate supply names within the same user's inventory remain rejected.

### F-5: PIN Access Retirement & One-Time Legacy Data Migration

- No PIN entry screen is reachable in the UI, and legacy PIN session requests are no longer accepted.
- In a database containing pre-existing PIN-era locations, subsections, supplies, and assignments, running the one-time migration with a designated `+91` mobile number assigns all legacy records to that number's user account without data loss.
- Signing in via OTP with the designated `+91` mobile number displays all migrated locations, subsections, supplies, and quantities, while any other newly registered `+91` user sees an empty inventory.
- In an empty database with no PIN-era rows, migration completes cleanly without creating unintended inventory data.

---

## Out of Scope

Phase 1 does not include:

- International phone numbers outside India (`+91`) or country-code selection UI.
- Separate Sign up and Log in journeys, passwords, email authentication, or social login (OAuth).
- Sharing an inventory across multiple mobile numbers, household member invitations, or user roles/permissions.
- User profile attributes (display name, avatar, email), changing an account's mobile number, or self-service account/data deletion.
- Pre-seeded starter locations or sample supplies for newly created accounts.
- Server-wide "sign out of all devices" session management controls.
- Administrative dashboards, user impersonation, support tooling, or billing/subscriptions.
- Previously deferred MVP capabilities: quantity history, unit conversion, import/export, low-stock alerts, expiration dates, images, and additional quantity units.

---

## Architect Handoff

This section captures architectural impacts, constraints, and open technical decisions for the Architect skill without prescribing implementation technologies.

### Data impacts

- Introduce a user account entity uniquely keyed by normalized E.164 Indian mobile number (`+91XXXXXXXXXX`).
- Establish strict ownership relationships linking every storage location (and transitively or directly every subsection, supply, and supply assignment) to a single owning user account.
- Re-scope uniqueness constraints — specifically supply-name uniqueness and any location/subsection constraints — from global scope to per-user scope.
- Model ephemeral OTP verification challenges supporting 6-digit codes, 5-minute expiry, 60-second resend cooldown enforcement, single-use consumption, invalidation of prior challenges on resend, and per-challenge verification attempt counters.
- Design a deterministic, idempotent one-time data migration that detects unowned PIN-era rows, creates or resolves the user account for a designated `+91` mobile number, attaches all existing rows to that account, and enforces non-null ownership thereafter (while safely succeeding when zero legacy rows exist).

### API impacts

- Retire PIN session creation and define authentication operations for requesting an OTP (`+91` mobile number) and verifying an OTP (issuing a 30-day user-bound session token).
- Derive the acting user identity exclusively from the verified bearer session across all storage, supply, and inventory endpoints; never accept user/tenant identifiers from request payloads or query parameters.
- Ensure error contracts for OTP send, OTP verify, cooldown/rate-limit rejections, and expired sessions are consistent and free of account-enumeration side channels.
- Ensure resource lookups, edits, deletions, and reassignment validations return safe not-found/validation responses when referencing IDs outside the caller's account.

### Security considerations

- **Anti-enumeration:** Identical response timing/semantics and generic error messages regardless of whether a `+91` number already has an account.
- **OTP confidentiality & brute-force resistance:** Never store plaintext OTPs at rest or emit OTPs in logs; use safe comparison and strict verification attempt caps so a 6-digit code cannot be brute-forced within its 5-minute lifetime.
- **SMS toll-fraud / pumping defense:** Enforce layered rate limits (per mobile number, per client IP, and resend cooldowns); leverage the strict `+91` validation boundary to block international premium-rate destinations.
- **PII in observability:** Mask or hash mobile numbers and redact session tokens in structured application logs.
- **30-day client-stored sessions:** Evaluate token claims, signing secret rotation impact, XSS mitigations, and whether stateless 30-day tokens are sufficient given device-local logout or if lightweight revocation hooks should be anticipated.
- **Configuration hygiene:** Remove `HOUSEHOLD_PIN` from required runtime secrets for Phase 1 deployments while introducing SMS provider credentials and optional one-time migration configuration safely.

### Performance considerations

- **Multi-tenant indexing:** Add composite indexes aligned with user-scoped access patterns (user + supply name search/uniqueness, user + locations/subsections, user + inventory view projections) so query latency stays bounded as account count grows.
- **SMS dispatch latency:** External SMS delivery sits in the OTP request path; apply bounded timeouts and clean failure handling so request processing does not stall on slow upstream carriers.
- **Multi-user scaling:** Revisit database connection limits and concurrency assumptions as usage shifts from one household to many independent user accounts.

### Unknowns

- **SMS/OTP provider & India DLT compliance:** Selection of the SMS/OTP vendor for `+91` traffic and operational setup for Telecom Regulatory Authority of India (TRAI) DLT entity, header, and template registration required for reliable transactional SMS delivery in India.
- **Exact rate-limit parameters:** Specific request quotas and window durations for per-number OTP sends, per-IP OTP sends, and max failed verification attempts per challenge.
- **Legacy migration execution mechanism:** How the designated `+91` owner mobile number will be supplied during deployment migration in environments that contain PIN-era data versus fresh deployments.
- **Target scale & cost guardrails:** Expected user count, peak concurrent sessions, and monthly SMS spend alerts/caps for launch.
