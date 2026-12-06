# Product Design

## Product Purpose

Home Store helps individual household users know what supplies they have, where each supply is stored, and how much is available, with each user's household inventory isolated behind their own verified mobile-number account.

## Information Model

The product is organized around four concepts:

- User accounts, each identified by a verified Indian mobile number (`+91`) and owning one isolated household inventory.
- Storage locations, each belonging to one user account and containing subsections.
- Supplies, each belonging to one user account with a per-account unique name and one quantity unit.
- Storage assignments, with one primary assignment and an optional backup assignment per supply.

Primary and backup assignments have independent latest quantities. The product retains the latest value only; it does not present quantity history.

## Navigation and Views

### Authentication and session access

Unauthenticated users see a single unified mobile sign-in screen with a fixed `+91` country code rather than separate sign-up and log-in paths or a shared PIN screen. Entering a valid 10-digit Indian mobile number sends a 6-digit SMS one-time verification code (OTP) valid for 5 minutes, with controls on the verification screen to resend after a 60-second cooldown or change the mobile number.

Verifying the OTP automatically creates an empty account for a first-time number or signs a returning user into their existing inventory. Sessions last 30 days and may be active on multiple devices simultaneously. Logging out from the app clears only the current device's session and returns that device to the mobile sign-in screen. Unauthenticated access to any inventory, storage, or supply route redirects to authentication.

### Primary inventory

The primary inventory view is the default all-supplies view. It shows each supply's name, primary location, primary subsection, and primary quantity with unit.

It supports supply-name search and filters for primary location, primary subsection, and out-of-stock status. The primary subsection filter applies only to the primary assignment.

### Backup inventory

The backup view is separate from the primary inventory view. It shows supplies that have an optional backup assignment, including backup location, backup subsection, and backup quantity with unit. It supports filtering by backup location.

### Out-of-stock inventory

The out-of-stock view is separate from the backup view. It shows supplies with zero quantity at both available assignments, or zero primary quantity when no backup assignment exists.

### Storage management

The storage-management experience allows the user to create, rename, and delete locations and subsections. Subsections can be renamed but cannot be moved between locations.

Deleting a location or subsection opens a reassignment flow for all affected assignments. Deletion completes only after replacement assignments have been supplied.

### Supply management

The supply-management experience allows the user to create, edit, update, and delete supplies. A supply has one supported unit, one primary assignment, and an optional different backup assignment. Primary and backup quantities can be updated independently.

## Product Rules

- Each verified `+91` mobile number identifies one user account owning one strictly isolated inventory; shared PIN access is retired, with existing PIN-era data migrated once to a designated `+91` number.
- New accounts start with an empty inventory.
- Supply names are unique within each user's inventory.
- Supported units are `g`, `kg`, `l`, `pack`, and `bottle`.
- Decimal and zero quantities are allowed.
- A supply is out of stock only when both quantities are zero, treating a missing backup as having no backup stock.
- A storage subsection belongs to one location and cannot be moved through editing.
- Location or subsection deletion requires reassignment of affected supply assignments within the same user's inventory.

Baseline inventory requirements are maintained in [requirements/mvp.md](requirements/mvp.md). Phase 1 user account requirements, acceptance criteria, and Architect handoff are maintained in [requirements/phase1.md](requirements/phase1.md).

## Explicitly Deferred

The product does not currently define multi-user household sharing or roles, non-Indian (`+91`) phone numbers, email/password or social login, profile management, changing a registered mobile number, self-service account deletion, quantity history, unit conversion, import/export, non-OTP notifications, low-stock thresholds, expiration dates, images, or additional quantity units.
