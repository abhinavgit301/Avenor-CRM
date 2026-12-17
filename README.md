## Technology stack

![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white)
![Vite](https://img.shields.io/badge/Vite-8-646CFF?logo=vite&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-ES_Modules-339933?logo=nodedotjs&logoColor=white)
![Express](https://img.shields.io/badge/Express-5-000000?logo=express&logoColor=white)
![Prisma](https://img.shields.io/badge/Prisma-7-2D3748?logo=prisma&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-Database-4169E1?logo=postgresql&logoColor=white)
![JWT](https://img.shields.io/badge/JWT-Authentication-000000?logo=jsonwebtokens&logoColor=white)
![ESLint](https://img.shields.io/badge/ESLint-Linting-4B32C3?logo=eslint&logoColor=white)

**Also used:** React Router, Axios, Recharts, Lucide React, TanStack React Virtual, bcrypt, PDFKit, CSV Parse, ExcelJS, and Node's built-in test runner.



# AVENOR

**WORKSHOP CRM**

Know who to call. And when.

Service reminders, call tracking and follow-ups that bring customers back, so no lead goes cold and no service goes unbooked.

AVENOR is an internal customer and workshop management application. It supports customer and vehicle records, repair-order history, service follow-ups, calls, appointments, allocations, imports, performance analytics, and PDF reports.


## Repository structure

- `client/` — React and Vite frontend.
- `server/` — Express API, Prisma database access, application workflows, and PDF generation.
- `server/prisma/` — Prisma schema and migrations.
- `server/tests/` — backend tests using Node's built-in test runner.

## Features

### Customers and vehicles

- Search customer records by name, mobile number, VIN, registration number, or repair order.
- View customer profiles, vehicles, workshop visits, calls, and appointments.
- Use paginated customer lists and a separate customer-detail endpoint for large datasets.

### Master Call List and allocations

- Review workshop customers and their due-service information.
- Filter by team, CRE, due category, repair type, contact status (`Not contacted`, `Follow-up`, `Appointment`, `Contacted`, `Already serviced`), and text search (all in the primary search row), plus independent due-date year/month/day filters.
- Assign records and allocate vehicle workload to CREs.
- Open customer profiles and initiate calls where permitted.
- Browse large lists using pagination and virtualized rows.

### Service workflows

Dedicated lists support One-Year Due, Six-Month Due, Free Service, Warranty, and follow-up work. Dated Free Service visits on or after the sale date are considered chronologically. Each visit completes the earliest uncompleted milestone that has not expired on the visit date, including an early visit; expiry day is inclusive. Distinct visits from different CCMs count separately, and expired milestones no longer count as remaining. Only visible, non-future history is used, and expired milestones do not delete history.

### Calls, follow-ups, and appointments

Users can record calls and outcomes, track customer reach and appointment conversion, create follow-ups, and manage workshop appointments. Access to customers and service categories depends on the user's role and permissions.

In the monthly Performance view, Appointment Conversion Rate retains its original lifetime definition: visible appointments divided by visible calls ever logged, rounded to a whole percentage. It is not limited to the selected month; a CCM sees the selected CRE's scoped totals.

The local profile-call synchronization candidate keeps one Service call log and records the origin of new profile calls. Eligible calls update status displays in the Master Call List, Six-Month Due, One-Year Due, Free Service, Warranty, and their Service, Free Service, and Warranty follow-up lists, using the vehicle and workshop scope and the existing eligibility rules. Historical calls without a recorded origin are not inferred. Free Service attribution requires a single eligible milestone; when multiple milestones are eligible, use the Free Service list to select the correct one. Regular-service appointment status changes only after booking succeeds; a Free Service appointment label reflects the recorded call outcome even if booking fails. Follow-up completion and rescheduling remain separate from status display.

The candidate requires the `20261208010000_profile_call_origin` migration before the new application is activated. The migration is included in release packages and permitted by the migration policy when new to the release; production migration and deployment still require the protected approval process. Server cache invalidation is process-local, so other instances can retain cached results until expiry. See the [deployment guide](docs/GITHUB-ACTIONS-DEPLOYMENT.md#profile-call-origin-candidate) for rollout and rollback limitations.

The Master Call List and the Service, Free Service, and Warranty follow-up queues support independent year, month, and date filters. Master filters use the displayed lifecycle-derived Due Date; follow-up filters use the scheduled Call On timestamp. Dates are matched and displayed in the workshop timezone. A specific year must be from 100 through 9998. An impossible combination returns no records. With all components unset, records without a due date remain visible.

The Master Call List, One-Year Due, Six-Month Due, Free Service, Warranty, and Service/Free Service/Warranty follow-up lists all include a **Contact status** filter (`Not contacted`, `Follow-up`, `Appointment`, `Contacted`, `Already serviced`). In the Master Call List it sits in the primary search row; in the other lists it sits beside the date filters. All of these lists (including Free Service and Warranty) return full-list `statusCounts` (`Pending`, `Follow-up`, `Contacted`, `Already serviced`) across all matching records rather than counting only the current 50-row page.

In the follow-up lists (`Follow-up Service`, `Follow-up Free Service`, `Follow-up Warranty`), a `pending` follow-up displays **`Not contacted`** (while the originating list continues to show `Follow-up`). When a CRE logs a call from a follow-up and schedules another follow-up:
- **Same workshop day** (e.g. 11:00 AM → 3:00 PM on the same date): the existing follow-up's `followUpAt` time is updated in place and its contact status remains **`Not contacted`**.
- **Different workshop day** (e.g. 16th → 17th): the earlier follow-up remains on its original date with status `rescheduled` (displaying **`Follow-up`**), and a new `pending` follow-up (`Not contacted`) is created for the new date.

The `GET /call-list` and `GET /follow-ups` endpoints accept optional `dateYear`, `dateMonth`, and `dateDay` integer parameters, combined with AND. Filtered follow-up reads use bounded batches in a read-only repeatable-read transaction; broad recurring filters can take longer and may return 503 on read timeout. Filtered Master reads use the lifecycle-aware selection path. The standalone Free Service and Warranty customer lists do not use these date filters.

### Vehicle deactivation requests

CREs can request deactivation for an authorized vehicle with a reason and additional details; details are required for Other. Select a ticket number to view its saved request details. The requesting CRE can delete a pending request, and the responsible CCM can accept or reject it. Rejected requests can be resubmitted. Approval is feature-gated; the [deployment guide](docs/GITHUB-ACTIONS-DEPLOYMENT.md#vehicle-deactivation-release-gate) describes the migration and release restrictions.

### Imports

Repair-order and monthly customer-data import workflows provide validation, import history, error reporting, and rollback support. Use the application's supported workflows for import recovery and rollback rather than modifying production data directly. Target Franchise (for Admin) and Workshop selection is validated before opening the file picker or accepting dropped CSV/XLSX files; unselected targets are highlighted in red.

### Individual Performance, Workshop Performance, Reports, and Operations

- **Individual Performance** includes a GitHub/LeetCode-style **Call activity** contribution heatmap (`activityHeatmap`) paired with **Calls per day** (average calls per active day), **Active days**, and **Streak** metrics.
- **System Operations** (`/ops` / Operations Dashboard, Admin-only) surfaces infrastructure health (CPU, memory, swap, disk, uptime, container/service restarts), PostgreSQL health, API latency/throughput, Prometheus history (`1h`, `6h`, `24h`, `7d`), external uptime, and operational/security events without fabricating `HEALTHY` states when telemetry is unavailable or stale.

Workshop Service Performance provides:

- **Load Analysis** — compare selected years or months, with service-category and total-service comparisons.
- **Load Trend** — inspect monthly service volumes and category trends.
- **MTD Load** — compare a selected month against the same month in a selectable comparison year. The default month is the previous completed month.

Service categories include Free Service, Paid Service, Accidental Repair, Running Repair, and Others (including PMS). Reports and server-generated PDF exports provide analytics and operational summaries.

## User roles

| Role | Typical access |
| --- | --- |
| Admin | Organization & user administration (Franchises, GMs, Workshops, CCMs, CREs), platform-wide dashboard, imports, reports, workshop analytics, and System Operations monitoring (no operational customer/vehicle allocations) |
| GM | Scoped to assigned workshops and CCM teams: GM dashboard, Teams management, customer/vehicle workflows, imports, reports, and workshop analytics |
| CCM | Team workload, CRE assignments, allocations, calls, follow-ups, and team analytics |
| CRE | Assigned customers, calls, follow-ups, appointments, and personal performance |
| Free-Service CRE | Free-service workflows with restricted general customer-record access |

The API is the authority for access control. Frontend navigation visibility does not replace server-side authorization.

Organizational isolation follows the `Franchise -> GM -> Workshop -> CCM -> CRE` hierarchy, where GMs are isolated to their own assigned workshops and CCM partitions even within a shared Franchise.

## Technology

- **Frontend:** React 19, Vite, React Router, Axios, Recharts, Lucide React, and TanStack React Virtual.
- **Backend:** Node.js ES modules, Express 5, Prisma 7, PostgreSQL, bcrypt, JWT, PDFKit, CSV Parse, and ExcelJS.
- **Validation:** ESLint, Vite production build, and Node's built-in test runner.

## Requirements

- Node.js compatible with the versions required by the installed dependencies.
- PostgreSQL.
- Separate local development and test databases. Do not use production credentials for local tests.

## Local development

Install dependencies:

```powershell
cd .\server
npm install
cd ..\client
npm install
```

### Configure the server

Copy `server/.env.example` to `server/.env` and set values for your local environment:

```env
PORT=4000
DATABASE_URL=postgresql://postgres:password@localhost:5432/lakshmi_hyundai_crm?schema=public
JWT_SECRET=replace-with-a-random-secret-at-least-32-characters
NODE_ENV=development
WORKSHOP_TIMEZONE=Asia/Kolkata
```

### Configure the client

Copy `client/.env.example` to `client/.env`. For a local API, configure:

```env
VITE_API_BASE_URL=http://localhost:4000/api/v1
```

### Generate Prisma client and start services

Prepare the local schema as appropriate for your environment:

```powershell
cd .\server
npm run prisma:generate
npm run prisma:push
npm run dev
```

In another terminal:

```powershell
cd .\client
npm run dev
```

The API is mounted at `/api/v1`. Vite prints the local frontend URL when it starts.

## Environment variables

Required server configuration:

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection string |
| `JWT_SECRET` | Secret used to sign authentication tokens |
| `NODE_ENV` | Runtime environment |
| `PORT` | Port provided by the runtime or hosting platform |
| `WORKSHOP_TIMEZONE` | Recommended IANA timezone for workshop-day calculations |

Optional performance configuration:

| Variable | Default / example | Purpose |
| --- | --- | --- |
| `NODE_OPTIONS` | `--max-old-space-size=3072` | Optional Node heap setting for a 4 GB service; leave memory for other process needs. |
| `REPORT_MASTER_LIST_PAGE_SIZE` | `10000` | Page size for workshop report reads. The code caps this at `20000` to limit Prisma query parameters. |
| `REPORT_CACHE_TTL_SECONDS` | `60` | Short-lived workshop report cache duration; `0` disables the cache. |
| `DB_POOL_MAX` | Driver default | Optional PostgreSQL pool maximum. Check the database connection limit before increasing it. |
| `CUSTOMERS_MEMORY_LOG` | Off | Enables memory/count diagnostics without logging customer personal data. |
| `DASHBOARD_TIMING_LOG` | `false` | Logs instrumented dashboard query-phase durations and outcomes without user or customer data. Durations include database pool waits. |
| `DASHBOARD_SLIM_CALL_LIST_ENABLED` | `false` | Experimental CRE dashboard loader that omits list-only fields. Keep disabled until the documented parity and production-scale rollout checks pass. |
| `DASHBOARD_STREAMED_CALL_LIST_ENABLED` | `false` | Experimental CRE dashboard summary that processes vehicle histories in batches. Also requires the slim flag; keep disabled pending production-scale validation. |
| `PERFORMANCE_SNAPSHOT_STREAMED_CALL_LIST_ENABLED` | `false` | Experimental batched history processing for CRE performance snapshots; requires the snapshot slim flag and separate rollout validation. |
| `FREE_SERVICE_FOLLOW_UP_STREAMED_ELIGIBILITY_ENABLED` | `false` | Experimental batched follow-up eligibility for dashboards, snapshots and follow-up lists; keep disabled pending the documented validation. |
| `PERFORMANCE_SNAPSHOT_REFRESH_CONCURRENCY` | `2` | Snapshot refresh workers per backend process; set to `1` to reduce concurrent database load. This is not a deployment-wide limit. |
| `MASTER_CALL_LIST_SQL_ENABLED` | Enabled | Selects the Master Call List page in SQL before loading record details. Set to `false` or `0` to use the legacy loader. |
| `MASTER_CALL_LIST_DUE_CANDIDATES_ENABLED` | Enabled | Narrows due-list candidates before applying the existing lifecycle rules. Set to `false` or `0` to use the legacy loader. |
| `DUE_CALL_LIST_CONSISTENT_READS_ENABLED` | `false` | Bypasses due caches and loads each cohort in a read-only repeatable-read transaction. This is experimental, not a read model, and is not a production rollout gate. |
| `FOLLOW_UP_CONSISTENT_READS_ENABLED` | `false` | Runs follow-up list reads in a 60-second read-only repeatable-read transaction. Off until Free-Service/Warranty parity and concurrent-write gates pass. |
| `EXPERIMENTAL_LEGACY_CLEANUP_PHYSICAL_LOCKS` | `false` | Experimental visit-physical-vehicle prelocking during legacy cleanup. Keep disabled: concurrent visit reassignment can still deadlock, and this does not fix navigation/permanent-deletion lock ordering. |
| `DUE_CALL_LIST_CACHE_BYPASS` | `false` | Set to `true` to bypass both due-list caches and in-flight sharing. The live cohort run uses a 60-second read-only repeatable-read PostgreSQL transaction, so candidate and detail queries share one snapshot. This is not a read model or production freshness guarantee and does not cover concurrent writes after the snapshot; see the performance guide before enabling. |
| `SERVICE_CONTACT_STATUS_ENABLED` | `false` | Enables cohort-specific statuses and ordering for regular-service due lists. Apply the service contact status migration before deploying this schema, even when disabled; see the deployment guide. |

The client variable `VITE_API_BASE_URL` is used at build time. After changing hosting environment variables, restart or redeploy the relevant service.

### Customer list navigation

Customer profile navigation is disabled by default in both the server (`CUSTOMER_NAVIGATION_ENABLED`) and client build (`VITE_CUSTOMER_NAVIGATION_ENABLED`). Sequences expire after 15 minutes. Each navigation request rechecks the current CRM user, team, customer and vehicle access; a stored sequence does not grant authorization.

The stored sequence preserves the identities and order selected at creation; eligibility, filters and order are not rebuilt on each click. Newly eligible customers do not appear in an existing sequence, and customers who become ineligible can remain navigable while their current access and identity remain valid. Missing or inaccessible customers and vehicles fail closed without skipping. Navigation constructs a bounded profile and rechecks CRM authorization under row locks in the same transaction as the sequence update; failures do not return the profile. Navigation and permanent import deletion retry whole operations up to three times for PostgreSQL errors with SQLSTATE `40P01` or `40001`; exhaustion returns HTTP 409. Other failures, including lock timeouts, are not retried. Time-based session expiry can occur after its last check. External personnel-authority writers do not participate in a common fence. Production-scale performance remains unverified.

Date-filtered Master navigation is not supported: the client opens those profiles without navigation context, and sequence creation rejects Master date-component parameters instead of ignoring them. Successful Previous/Next and validation requests display the profile returned by the committed navigation transaction; call history is loaded separately. Authorization failures clear the displayed profile. An availability failure during initial sequence creation leaves an independently authorized profile visible, without navigation controls.

The sequence migration is packaged for explicit migration approval; ordinary release rollback does not roll back database schema. The experimental navigation journal is excluded from the release. Navigation and permanent deletion can deadlock because vehicle and physical-vehicle locks are acquired in opposite orders; bounded retries mitigate, but do not remove, this risk.

CRM session revocation is mandatory and independent of navigation. The packaged `20261206000000_auth_sessions` migration must be applied before this application version starts. Tokens issued before this change have no registered session and are rejected; users must sign in again.

## API overview

Protected API routes are grouped under `/api/v1`, including:

- `/auth` — login, current-user lookup, and logout.
- `/customers` — customer list and detail access.
- `/teams` — team and CRE information.
- `/call-list` — list, filtering, and assignment workflows.
- `/call-logs` and `/follow-ups` — customer contact activity.
- `/appointments` — workshop appointments.
- `/deactivation-tickets` — vehicle deactivation requests and decisions.
- `/allocations` — CRE workload assignments.
- `/imports` — data imports and import history.
- `/performance` — operational and workshop analytics.
- `/ops` — Admin-only infrastructure, database, and application operations telemetry.
- `/export` — server-generated PDF reports.

Authentication uses JWT. Route middleware and controllers enforce role permissions.

Every JWT is backed by an `auth_sessions` row. Logout revokes it for subsequent checks, but does
not cancel requests that already passed authentication. Protected requests and logout fail closed
with HTTP 503 if the session store is unavailable; login fails before issuing a cookie.

Roll out the approved session migration before the application, verify the runtime database role
can select, insert, update and delete session rows, and switch all application instances together.
Older instances do not enforce revocation; do not serve traffic from mixed versions. Application
rollback to an older version restores the old logout behavior and must not be used as a security
rollback. A database with the experimental `auth_sessions` table already installed requires
separate schema and migration-history reconciliation; the migration intentionally fails rather
than silently accepting an unknown table. Expired session rows can be removed with the existing
`cleanupExpiredAuthSessions` maintenance operation; arrange retention for the deployment.
If a token may have been exposed, revoke its session with logout where session revocation is
deployed. On an older deployment that does not enforce revocation, rotate `JWT_SECRET` across all
instances to invalidate existing tokens; this requires all users to sign in again.

## Performance and data safeguards

- CRE and CCM Performance includes appointment turnover: matched appointments divided by eligible appointments for completed workshop days, using same-team, same-vehicle repair-order visit dates. Pending, confirmed, no-show and cancelled bookings count; rescheduled and vehicle-less bookings do not. For duplicate same-vehicle bookings on one day, the earliest scheduled booking (then creation time and ID) receives the visit. Free-Service CREs are excluded.
- Turnover is calculated by the existing snapshot worker, not during dashboard reads. It requires the existing performance aggregate maintenance or read flag; when both are disabled the card reports that background snapshots are not enabled. Existing saved snapshots are refreshed in the background, including after imports and rollbacks. Stale or failed refreshes are indicated; the process-local response cache can briefly delay updates across instances. No flag is enabled by this feature.
- Customer lists use slim responses and pagination; full profiles load separately.
- Master Call List pages use SQL selection before loading details; CCM allocation-queue enrichment reads only allocations associated with the selected page. Due-category searches narrow candidate records before applying the existing lifecycle rules.
- Free-service follow-up filtering scopes its lookup to candidate milestones. Free-service and warranty detail lookups batch identifiers to limit query parameter counts; lifecycle filtering still examines the candidate set before paging.
- The pending assignment-read index migration supports existing scoped lookups but requires an approved window because index creation blocks writes; see `server/PERFORMANCE-AGGREGATES.md`.
- Large Master Call List report reads are paged to stay below Prisma/database parameter limits.
- Workshop report responses use a short-lived cache and share concurrent identical requests.
- Large tables use pagination or virtualization.
- Increasing query batch sizes also increases per-query memory and database load; keep values within application caps.
- When report requests cover overlapping date ranges, duplicate dates must be deduplicated, not added together.
- Never point tests, import experiments, or rollback checks at a production database.

## Common commands

Frontend:

```powershell
cd .\client
npm run dev
npm run lint
npm run build
npm run preview
```

Backend:

```powershell
cd .\server
npm run dev
npm start
npm test
npm run prisma:generate
npm run prisma:push
```

Integration tests may require a separately configured test database. If a test fails due to missing mock data or an unavailable integration prerequisite, report that prerequisite rather than bypassing it.

## Security and operations

- Passwords are stored as bcrypt hashes and cannot be retrieved as plaintext. Use a password reset or temporary-password workflow.
- Do not commit or log database credentials, JWT secrets, passwords, customer names, phone numbers, or VINs.
- Enforce authorization on the server even when a client view is hidden.
- Use separate development and test databases for imports, rollback, and other destructive operations.
- Server startup performs maintenance tasks such as vehicle sale-date backfills and allocation consistency checks.
- Keep server-generated PDF exports synchronized with the performance filters and calculations shown in the frontend.

## License and data ownership

This is an internal AVENOR application. Follow organizational policy before sharing source code, customer data, or generated reports.
