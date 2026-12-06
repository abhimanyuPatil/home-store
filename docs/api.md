# API Specification

## API Conventions

- **Protocol:** HTTPS.
- **Style:** Versioned REST/JSON.
- **Base path:** `/api/v1`.
- **Content type:** `application/json`.
- **Authentication:** `Authorization: Bearer <home-store-jwt>` required on every endpoint except `POST /api/v1/auth/session` (and operational health checks if exposed).
- **Tenant scoping:** The acting user account (`userId`) is derived **exclusively** from the verified bearer JWT (`sub` claim). Endpoints never accept `userId` or `mobileNumber` as tenant selectors in paths, query parameters, or request bodies.
- **Identifiers:** Opaque UUID strings.
- **Quantities:** Non-negative decimal strings paired with the supply's unit (`g`, `kg`, `l`, `pack`, `bottle`).
- **Pagination:** Not required in Phase 1 (queries are bounded to one user's household inventory).
- **CORS:** Restricted to origins configured in `ALLOWED_ORIGINS`.

## Authentication

Phase 1 retires the MVP PIN endpoint (`POST /api/v1/session` is removed). SMS OTP dispatch and 6-digit OTP verification are performed client-side between the PWA and Firebase Phone Authentication (`+91` only), followed by a one-time token exchange with the Home Store API to establish a 30-day session.

### Exchange Firebase ID token for a Home Store session

`POST /api/v1/auth/session`

Verifies a freshly issued Firebase Phone Authentication RS256 ID token against Google's SecureToken JWKS keys, provisions an empty user account on first verification (or resolves the existing account for returning and migrated `+91` numbers), and issues a 30-day Home Store bearer JWT.

Request:

```json
{
  "idToken": "<firebase-rs256-id-token>"
}
```

Response `200`:

```json
{
  "token": "<signed-home-store-hs256-jwt>",
  "expiresAt": "2026-12-30T12:00:00.000Z",
  "user": {
    "id": "b6d9c7a4-5c4b-4b2e-9a4a-3e8a7f12b901",
    "mobileNumber": "+919876543210"
  }
}
```

Behavior and validation rules:

- `idToken` must be a non-empty string (`400` if missing or malformed JSON).
- The verified Firebase ID token must match `FIREBASE_PROJECT_ID` (`iss` and `aud`), be unexpired, contain a non-empty `sub` (`firebase_uid`), and contain a verified `phone_number` claim matching `^\+91[6-9][0-9]{9}$`. Any token failing signature, expiry, or `+91` claim validation returns `401` with a generic authentication error.
- First-time and returning `+91` numbers both return `200` with the exact same response shape.
- Subject to PostgreSQL-backed per-IP rate limiting (`429` when exceeded).
- If Google's JWKS keys cannot be reached during a cold-cache fetch within the upstream timeout, returns `503` with a safe retry-later message.
- Neither `idToken` nor `token` may be written to server logs.

### Authenticated requests & device-local logout

All protected endpoints require:

```http
Authorization: Bearer <signed-home-store-hs256-jwt>
```

- Missing, malformed, invalidly signed, or expired (> 30 days) tokens return `401`.
- **Device-local logout:** Because sessions are stateless 30-day bearer tokens and logout applies only to the current device, logging out is completed locally by removing the stored token and clearing client state on that device without calling a server revocation endpoint.

## Storage Locations

All location operations are scoped to the authenticated user's inventory.

### List locations

`GET /api/v1/locations`

Returns all locations and nested subsections owned by the authenticated user. Returns an empty list (`[]` / empty collection) for newly created accounts.

### Create a location

`POST /api/v1/locations`

Request:

```json
{
  "name": "Cabinet"
}
```

Creates a location owned by the authenticated user (`201`).

### Rename a location

`PATCH /api/v1/locations/{locationId}`

Request:

```json
{
  "name": "Kitchen Cabinet"
}
```

Returns `404` if `locationId` does not exist within the authenticated user's inventory.

### Delete a location with reassignment

`POST /api/v1/locations/{locationId}/delete`

Request:

```json
{
  "reassignments": [
    {
      "assignmentId": "assignment-id",
      "replacementLocationId": "replacement-location-id",
      "replacementSubsectionId": "replacement-subsection-id"
    }
  ]
}
```

Validates that `locationId`, every affected primary/backup assignment, and every replacement location and subsection belong to the authenticated user, applies all replacements, and deletes the location in a single transaction. If `locationId` is not owned by the caller, returns `404`. If any affected assignment is omitted or any replacement target is invalid or outside the caller's inventory, no changes are committed (`400` / `409`).

## Storage Subsections

All subsection operations are scoped to the authenticated user's inventory.

### Create a subsection

`POST /api/v1/locations/{locationId}/subsections`

Request:

```json
{
  "name": "Top Shelf"
}
```

Returns `201`, or `404` if `locationId` is not owned by the authenticated user.

### Rename a subsection

`PATCH /api/v1/subsections/{subsectionId}`

Request:

```json
{
  "name": "Upper Shelf"
}
```

Parent location cannot be changed. Returns `404` if `subsectionId` is not owned by the authenticated user.

### Delete a subsection with reassignment

`POST /api/v1/subsections/{subsectionId}/delete`

Request:

```json
{
  "reassignments": [
    {
      "assignmentId": "assignment-id",
      "replacementLocationId": "replacement-location-id",
      "replacementSubsectionId": "replacement-subsection-id"
    }
  ]
}
```

Atomically reassigns all affected assignments within the authenticated user's inventory and deletes the subsection. Returns `404` if `subsectionId` is not owned by the caller.

## Supplies

All supply queries, mutations, and uniqueness checks are scoped to the authenticated user's inventory.

### List supplies (Primary & Out-of-Stock views)

`GET /api/v1/supplies`

Query parameters:

- `search`: case-insensitive supply-name substring search within the user's supplies.
- `primaryLocationId`: filter by primary assignment location UUID (within user's inventory).
- `primarySubsectionId`: filter by primary assignment subsection UUID (applies to primary assignment only).
- `outOfStock`: `true` to return only supplies whose primary quantity is `0` and whose backup assignment is either absent or `0`.

Returns supplies owned by the authenticated user with primary assignment details (and optional backup details).

### Get a supply

`GET /api/v1/supplies/{supplyId}`

Returns the supply, unit, primary assignment, and optional backup assignment. Returns `404` if `supplyId` is not owned by the authenticated user.

### Create a supply

`POST /api/v1/supplies`

Request:

```json
{
  "name": "Oats",
  "unit": "g",
  "primary": {
    "locationId": "location-id",
    "subsectionId": "subsection-id",
    "quantity": "400"
  },
  "backup": {
    "locationId": "backup-location-id",
    "subsectionId": "backup-subsection-id",
    "quantity": "1000"
  }
}
```

`backup` is optional. Returns `201`. Rejects:

- Duplicate supply names within the same user's inventory, matched case-insensitively (`409` `SUPPLY_NAME_CONFLICT`). Different users may independently use identical supply names.
- Unsupported units, negative quantities, identical primary and backup assignments, or location/subsection IDs that do not belong to the authenticated user or to each other (`400`).

### Update a supply

`PATCH /api/v1/supplies/{supplyId}`

Accepts any editable combination of `name`, `unit`, `primary`, and `backup` within the authenticated user's inventory. Omitting `backup` leaves the existing backup assignment unchanged. Returns `404` if `supplyId` is not owned by the caller.

### Remove a backup assignment

`DELETE /api/v1/supplies/{supplyId}/backup`

Removes the optional backup assignment while retaining the primary assignment. Returns `404` if the supply or its backup assignment does not exist in the caller's inventory.

### Delete a supply

`DELETE /api/v1/supplies/{supplyId}`

Deletes the supply and its assignments (`204`). Returns `404` if `supplyId` is not owned by the caller. The frontend must prompt for confirmation before invoking this endpoint.

### Update primary quantity

`PATCH /api/v1/supplies/{supplyId}/primary-quantity`

Request:

```json
{
  "quantity": "250"
}
```

Returns `404` if `supplyId` is not owned by the authenticated user.

### Update backup quantity

`PATCH /api/v1/supplies/{supplyId}/backup-quantity`

Request:

```json
{
  "quantity": "500"
}
```

Returns `404` if `supplyId` is not owned by the authenticated user, or `409` if that supply exists in the caller's inventory without a backup assignment.

## Backup Inventory

### List backup assignments

`GET /api/v1/inventory/backup`

Query parameters:

- `backupLocationId`: filter by backup location UUID within the user's inventory.
- `search`: optional case-insensitive supply-name search text.

Returns supplies owned by the authenticated user that currently have a backup assignment, including backup location, subsection, quantity, and unit.

## Error Contract

All API errors return a consistent JSON envelope:

```json
{
  "error": {
    "code": "SUPPLY_NAME_CONFLICT",
    "message": "A supply with this name already exists.",
    "details": {}
  }
}
```

Status code semantics:

- `400`: Malformed JSON, invalid field formats/units/quantities, subsection-location mismatch, or invalid/unowned assignment target reference in a payload.
- `401`: Missing, malformed, invalid, or expired Home Store bearer JWT, or invalid/expired/non-`+91` Firebase ID token during session exchange.
- `404`: Target resource does not exist in the authenticated user's inventory (also returned when a foreign user's resource UUID is referenced, preventing cross-account enumeration), or unknown endpoint (including retired `/api/v1/session`).
- `409`: Per-user supply-name uniqueness conflict, incomplete/conflicting deletion reassignment, or updating backup quantity when no backup assignment exists (`409` only after confirming the caller owns `supplyId`).
- `429`: Session-exchange rate limit exceeded.
- `500`: Unexpected internal server or database error.
- `503`: Upstream JWKS verification keys temporarily unavailable on cold cache miss.

Error responses must never expose SQL statements, constraint names, stack traces, database credentials, token secrets, or whether a mobile number or resource UUID exists under another account.

## API Invariants

The API enforces these invariants server-side regardless of client behavior:

- Every protected operation executes strictly within the authenticated user's isolated inventory (`sub` from verified bearer JWT).
- Only verified Indian mobile numbers (`+91` followed by 10 digits starting with `6`–`9`) can establish a Home Store session.
- Supply names are case-insensitively unique per user account, never globally across accounts.
- Every supply has exactly one primary assignment and at most one distinct backup assignment.
- Every assignment's location and subsection belong to each other and to the same user account as the supply.
- Units are restricted to `g`, `kg`, `l`, `pack`, and `bottle`; quantities are non-negative decimals (`0` allowed).
- Location and subsection deletion with affected assignments is atomic and requires complete replacement mappings within the same user account.
