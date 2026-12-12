# GitHub Actions production deployment

The GitHub repository has two application directories: `client/` (React/Vite) and `server/` (Express/Prisma). Releases keep those names unchanged.

The production layout is:

```text
/opt/lakshmi-hyundai/
├── current -> releases/<40-character-commit-sha>
├── releases/
│   ├── initial/                 # existing; retained
│   ├── baseline-7fec106/        # existing; retained
│   └── <commit-sha>/
│       ├── client/dist/
│       └── server/
│           ├── src/
│           ├── package.json
│           └── node_modules/
└── shared/backend.env           # existing; never copied or replaced
```

The old `/opt/lakshmi-hyundai/releases/current` link, if present, is legacy state. This deployment uses only the top-level `/opt/lakshmi-hyundai/current` link. Existing release directories are not renamed, removed, or overwritten.

## Deployment flow

1. CI checks out the requested full commit SHA (a manual `deploy_sha` must already be an ancestor of `main`), tests the backend, validates Prisma, and builds the client with `VITE_API_BASE_URL=/api/v1` and the optional `VITE_CUSTOMER_NAVIGATION_ENABLED` repository variable.
2. CI packages only the selected source/configuration files from `server/` and `client/` plus `RELEASE_COMMIT`. It rejects secrets, `.env`, `node_modules`, tests, backups, links, and unexpected archive members. The newly-pending migration allowlist includes `20261121000000_nullable_unlinked_assignment_history`, `20261205000000_customer_navigation_sequences`, `20261206000000_auth_sessions`, `20261207000000_customer_navigation_followup_lists`, `20261207010000_already_serviced_outcome`, `20261207020000_vehicle_deactivation`, and `20261208000000_deactivation_scrapped_reason`. The six deferred candidate migrations remain excluded, and both the workflow and archive extractor reject unknown migration directories. Migration preflight permits an allowlisted migration to be newly pending only when it is new to the release; it also requires a verified database identity, an existing Prisma history table, and matching checksums for applied migrations. Explicit short-lived authorization is still required before execution. Inclusion is not approval to apply a migration: restored PostgreSQL 18.6 rehearsal and migration-history evidence remain required before production execution.
3. The production job waits for approval of the GitHub `production` Environment. Before SCP it verifies the existing `lakshmi-deploy` identity, Node.js `/usr/bin/node` `v24.22.2`, top-level `current`, protected helper/configuration, and installed systemd/Nginx configuration.
4. The remote deployment script verifies the archive marker equals the requested SHA, extracts safely, and creates `releases/<sha>` without renaming either application directory. For a new release, it runs `npm ci --omit=dev` in `server/`, generates Prisma Client, and verifies both Prisma Client and `@prisma/adapter-pg` import. It runs a full `npm ci` in `client/` so Vite development dependencies are present, then builds with `VITE_API_BASE_URL=/api/v1` and the validated navigation variable.
5. Before activation, it checks required files, verifies every local asset referenced by `client/dist/index.html`, validates the active systemd and Nginx configuration, and checks migration status for the migrations included in that release artifact. This check compares applied migration names/checksums with packaged files; it does not rule out manual schema drift or prove a complete historical baseline. Production dependencies include `prisma`, `@prisma/client`, `@prisma/adapter-pg`, and `pg`; the server lockfile is used.
6. Only a manual run with `apply_migrations: true`, after production Environment approval, can apply migrations. The release-specific Ed25519 authorization is time-limited, nonce-protected, and checked by the root-owned verifier. Ordinary deployment does not apply migrations.
7. The root-owned helper atomically switches top-level `current` to `releases/<sha>`. The script preserves the prior release through `releases/previous`, restarts the backend, reloads Nginx, and checks the backend health endpoint and local HTTPS frontend response. GitHub then checks the public frontend and `/api/v1/health`.
8. A failure after activation triggers locked, idempotent recovery to the previous release, followed by backend restart, Nginx reload, and health checks. Recovery never reverses database migrations or deletes releases. Migration compatibility must be backward-compatible across the active and rollback releases. The source baseline `e9df3bf72c0045753dad1523e8635213cfe1a042` is the rollback version assessed for the candidate, not confirmation of the currently active VPS release; verify the live supported rollback target before any migration approval.

An already active and healthy commit is a no-op: it does not reinstall dependencies or switch links.

The `20261208000000_deactivation_scrapped_reason` migration adds the `CAR_SCRAPPED` ticket reason and is included in the release and archive allowlists. This allows source packaging and migration preflight only; it is not approval to execute the migration. Before production migration approval, rehearse it against a representative restored database and assess the actual rollback release: older application versions may not recognize the new reason, and rolling back application code does not remove enum values or existing tickets. Do not remove or rewrite ticket data to facilitate rollback.

## GitHub configuration

Configure these repository variables:

| Variable | Requirement |
|---|---|
| `PRODUCTION_FRONTEND_URL` | HTTPS URL of the production site, such as `https://lakshmi-hyundai-crm.tech`. |
| `VITE_CUSTOMER_NAVIGATION_ENABLED` | Optional `true` or `false`; unset defaults to `false` and leaves the navigation UI disabled in the client build. |

Configure these as **secrets on the `production` Environment**:

| Secret | Requirement |
|---|---|
| `VPS_HOST` | VPS DNS name or IP. |
| `VPS_USER` | Exactly `lakshmi-deploy`. |
| `VPS_SSH_PRIVATE_KEY` | Deployment Ed25519 private key; keep it only in GitHub and the ephemeral runner. |
| `VPS_SSH_KNOWN_HOSTS` | Host key verified out-of-band against the VPS console fingerprint. |
| `MIGRATION_AUTH_PRIVATE_KEY` | Ed25519 signing key for short-lived migration authorizations. |

Create the `production` Environment, require authorized reviewers, enable prevent-self-review where available, disable administrator bypass where supported, and restrict deployment branches to `main`. Third-party workflow actions are pinned to full commit SHAs. SSH requires strict host-key checking.

Do not configure `DATABASE_URL`, backend `.env`, JWT keys, or database passwords in GitHub. The workflow never transfers or prints the existing `shared/backend.env`.

Customer navigation has two independent gates: the repository variable above controls the client build, while the API also requires `CUSTOMER_NAVIGATION_ENABLED=true` in the protected runtime `shared/backend.env`. Configure the server gate separately through the authorized backend-configuration process; do not put it in GitHub or have the release workflow modify the protected environment file. Setting only one gate does not enable navigation end to end.

For latency diagnosis, optional backend setting `CUSTOMER_NAVIGATION_TIMING_LOG=true` logs navigation phase durations without customer IDs or filter values. Creation reports the list type, role, active filter names, list snapshot, customer preflight, sequence insertion, and list-specific sub-phases under one request ID. Master SQL selection and identity loading, due candidate selection and record loading, service record and milestone loading, and follow-up loading can be compared separately. Validate/next/previous report their total navigation phase. Use the authorized backend-configuration process for runtime changes.

For the 1-year and 6-month list pages, `DUE_CALL_LIST_TIMING_LOG=true` separately logs candidate selection, record loading, cohort classification, and page appointment loading. The unrequested cohort count is `null`, not a count of the entire other list. The setting is diagnostic only and does not enable the optimization.

## VPS prerequisites (manual; not performed here)

The VPS already has the backend service, PostgreSQL, environment file, and releases. Do not create/rename/delete users or alter the existing release directories. Keep using `lakshmi-deploy` for SSH, backend, and migration execution.

### One-time layout and service configuration

First inspect the running service and links without printing environment values:

```bash
sudo systemctl show lakshmi-hyundai-backend.service \
  -p User -p Group -p WorkingDirectory -p ExecStart -p EnvironmentFiles
sudo readlink -f /opt/lakshmi-hyundai/releases/current
sudo readlink -f /opt/lakshmi-hyundai/current
sudo test -s /opt/lakshmi-hyundai/releases/initial/server/src/server.js
sudo test -s /opt/lakshmi-hyundai/releases/initial/client/dist/index.html
id lakshmi-deploy
/usr/bin/node --version
```

The currently running service uses `initial`; the reported top-level `current` link points to `baseline-7fec106`, which has the legacy `backend/` and `frontend/` layout. Preserve that legacy release and `/opt/lakshmi-hyundai/releases/current` link. After confirming the inspected service still runs `initial` and the top-level link is either absent or points to that legacy baseline, point only the top-level link at the valid rollback release. This leaves both existing release directories untouched:

```bash
sudo ln -s /opt/lakshmi-hyundai/releases/initial /opt/lakshmi-hyundai/.current.next
sudo mv -Tf /opt/lakshmi-hyundai/.current.next /opt/lakshmi-hyundai/current
```

If inspection shows any other target or the `initial` validation fails, stop and investigate rather than replacing the link.

Install the service override and hardening drop-in as root, retaining any other existing drop-ins and environment settings:

```bash
sudo install -d -o root -g root -m 0755 \
  /etc/systemd/system/lakshmi-hyundai-backend.service.d
sudo install -o root -g root -m 0644 \
  deploy/systemd/lakshmi-hyundai-backend-current.conf \
  /etc/systemd/system/lakshmi-hyundai-backend.service.d/20-current-release.conf
sudo install -o root -g root -m 0644 \
  deploy/systemd/lakshmi-hyundai-backend-hardening.conf \
  /etc/systemd/system/lakshmi-hyundai-backend.service.d/30-readonly.conf
```

The override sets the required `WorkingDirectory=/opt/lakshmi-hyundai/current/server`, `ExecStart=/usr/bin/node src/server.js`, `User/Group=lakshmi-deploy`, and existing environment-file path. It does not contain or replace environment values. Review the effective unit and validate before the deployment job is enabled:

```bash
sudo systemctl daemon-reload
sudo systemd-analyze verify /etc/systemd/system/lakshmi-hyundai-backend.service
sudo systemctl cat lakshmi-hyundai-backend.service
sudo systemctl show lakshmi-hyundai-backend.service \
  -p User -p Group -p WorkingDirectory -p ExecStart -p EnvironmentFiles
```

Keep `/opt/lakshmi-hyundai/shared/backend.env` and its values intact. It should remain root-owned and inaccessible to the `lakshmi-deploy` login; systemd reads it before starting the service. Never print it, copy it into a release, or place secrets in a unit drop-in.

The shared backend environment must define `JWT_SECRET` with at least 32 characters and `CORS_ALLOWED_ORIGINS` as a comma-separated list of exact HTTPS frontend origins (scheme and host, no path or trailing slash). Include each production hostname that serves the CRM, such as the apex and `www` hostnames when both are used. The backend now refuses to start in production if either setting is missing or invalid. Keep both values only in the protected backend environment; do not add them to GitHub secrets or print them during verification.

The Master Call List SQL paging and due-candidate narrowing paths are enabled by default. Keep `MASTER_CALL_LIST_SQL_ENABLED` and `MASTER_CALL_LIST_DUE_CANDIDATES_ENABLED` unset or set to `true`; set either to `false` only as a rollback. The SQL page path requires PostgreSQL's `und-x-icu` collation and fails explicitly if it is unavailable. Verify that collation on the target database before deploying; do not change PostgreSQL's global locale or timezone to enable it.

### Nginx configuration

In the existing HTTPS virtual host for `lakshmi-hyundai-crm.tech` and `www.lakshmi-hyundai-crm.tech`, change only the SPA root to the repository-owned fragment:

```nginx
root /opt/lakshmi-hyundai/current/client/dist;
```

The fragment is `deploy/nginx/lakshmi-hyundai-crm-root.conf`. Preserve the existing domain names, TLS/SSL directives, `/api/` proxy to `http://127.0.0.1:4000`, proxy headers, security settings, and SPA `try_files` fallback. Do not replace the VPS virtual-host file with a generic template.

Validate the edited site before enabling deployment:

```bash
sudo nginx -t
sudo nginx -T 2>&1 | grep -E 'server_name|root |proxy_pass|try_files'
```

Verify that the effective config retains both hostnames, the `current/client/dist` root, the existing `/api/` proxy target, and the SPA fallback. The deployment script repeats `systemd-analyze verify` and `nginx -t` before activation and reloads Nginx only after switching `current`.

### Release directory and trusted deployment controls

Provision `/opt/lakshmi-hyundai/incoming` and `/opt/lakshmi-hyundai/releases` so the existing `lakshmi-deploy` account can upload/create new release directories and atomically update the `releases/previous` pointer, while the root-owned helper seals releases. Do not chown, rename, or delete `initial`, `baseline-7fec106`, or any backup.

Install root-owned, non-writable copies of the helper, migration verifier, public key, database identity file, and all migration systemd templates. Install the root-owned restricted sudoers entry naming only `/usr/local/sbin/lakshmi-hyundai-deploy-control`; the helper permits only fixed validated actions (seal, activate a direct release child, validate configuration, restart/reload/status, and release-scoped migration actions). Do not grant direct `systemctl`, shell, or arbitrary root commands. Run `visudo -cf` and `systemd-analyze verify` on the installed units.

After the GitHub repository rename to `abhinavgit301/Avenor-CRM`, the updated CI guard and migration authorization scripts must be merged before using the renamed workflow. Before approving a migration deployment, an authorized administrator must separately update the root-owned installed migration verifier to the matching reviewed version; the previous verifier rejects authorizations for the new repository name. This repository change does not install or modify production files.

Install migration templates from `deploy/systemd/` under `/etc/systemd/system/` and run `daemon-reload`. Migration units use `/opt/lakshmi-hyundai/releases/%i/server`; the instance is the exact 40-character commit SHA. Keep authorization replay state and the Ed25519 public key root-owned. The migration guard verifies the configured database identity and Prisma history/checksums. Production deploys never run `db push`, reset, seed, or automatic startup repairs.

The migration units require a systemd version supporting `LoadCredential=` and `%d`. Keep `/etc/lakshmi-hyundai/database-identity.json` a root-owned regular file with mode `0600` in a root-owned, non-group/other-writable `/etc/lakshmi-hyundai` directory. Systemd delivers a per-unit read-only copy; the privileged pre-start helper checks the source and compares it to the delivered copy before the unprivileged migration guard reads it. Missing or mismatched credentials fail the unit; there is no direct-file fallback. Install the matching updated helper and all three migration templates together, reload systemd, and verify their effective configuration before deployment. `/opt/lakshmi-hyundai/shared/migration.env` must be a separate root-owned, group/other-inaccessible file containing `MIGRATION_DATABASE_URL`; it must not use the backend's runtime login. These files and the required non-superuser database roles must be provisioned independently.

The credential-delivery design has not been validated by these local tests on the target Linux systemd installation. Validate the installed units and credential permissions with an isolated, non-production systemd test before relying on them. Skipping a restore rehearsal leaves migration safety, locking, rollback and production compatibility unverified.

The deployment and backend processes share the same Unix account. Systemd read-only/private filesystem restrictions, root-sealed releases, protected helpers and configuration, and keeping the SSH private key only in GitHub reduce exposure, but cannot eliminate same-UID process inspection risk. Do not claim Unix identity isolation between the backend and SSH session.

### SSH and first deployment

Append the restricted deployment public key to the existing `lakshmi-deploy` `authorized_keys` only after reviewing existing entries. Preserve the account UID/GID, home, SSH ownership/configuration, and all existing authorized keys. The private key remains a GitHub Environment secret, never on the VPS.

Before the first approved deployment, verify:

- The top-level `current` symlink points to the active valid `initial` server/client release.
- Effective systemd service uses `current/server` and the existing shared environment file.
- Nginx serves `current/client/dist` and still proxies `/api/` to port 4000 with HTTPS and SPA fallback unchanged.
- Root helper, sudoers, release directories, migration verifier/keys, and systemd templates are installed and validated.
- `/usr/bin/node --version` is exactly `v24.22.2`.

No VPS provisioning, existing-release modification, production database operation, migration, or deployment is part of repository validation.

## Deployment and recovery commands

Use the approved GitHub Actions production job as the deployment entry point; do not invoke the release script directly on the VPS because that would bypass the workflow’s approval boundary. From the repository checkout, request a normal deployment of a full commit SHA already merged to `main`:

```bash
gh workflow run deploy.yml --ref main \
  --field deploy_sha=<FULL_40_CHARACTER_COMMIT_SHA> \
  --field apply_migrations=false
```

GitHub will then require the configured `production` Environment approval. Applying migrations requires a separate manual run with `apply_migrations=true`, the same environment approval, and a valid short-lived signed authorization.

After runtime preflight, the approved job transfers the archive and safe extractor, then executes the repository deployment script remotely with the checked-out SHA for both the release directory and commit marker:

```bash
ssh -F "$RUNNER_TEMP/lhcrm-ssh/config" production-vps \
  "bash -s -- '$RELEASE_ID' '$DEPLOY_SHA' '$APPLY_MIGRATIONS'" \
  < deploy/deploy-release.sh
```

Here `RELEASE_ID` must equal the approved full `DEPLOY_SHA`; the archive and extractor must already be staged under `/opt/lakshmi-hyundai/incoming/`. Do not bypass the approved workflow to deploy a different commit.

The workflow runs recovery on failed or uncertain SSH outcomes:

```bash
ssh -F "$RUNNER_TEMP/lhcrm-ssh/config" production-vps \
  "bash -s -- '$RELEASE_ID'" < deploy/recover-release.sh
```

Manual rollback after inspection:

```bash
ssh -F "$RUNNER_TEMP/lhcrm-ssh/config" production-vps \
  'bash -s' < deploy/rollback-release.sh
```

Rollback changes the application only; it does not reverse database migrations. Keep both active and previous application versions compatible with any expanded schema.

## Service contact status rollout

The `20261114000000_service_contact_status` migration adds nullable vehicle status columns and a nullable unique appointment request key. It does not backfill historical calls; existing rows remain intact. The new Prisma client can select these columns even when `SERVICE_CONTACT_STATUS_ENABLED=false`, so **the migration must be applied before this release is activated**. Older application code can use the expanded schema; rollback does not remove it.

1. Review all changes included in the exact release commit, including the unrelated performance and workshop-graph changes, and verify CI for that commit. CI exercises this migration against existing test rows and runs the service status workflow integration test on disposable PostgreSQL. These checks do not substitute for testing against a production-like restored copy.
2. Before approval, verify a recent, restorable database backup and rehearse the migration and rollback-release compatibility on a representative isolated restore. Review the existing service-classification audit and any other pending migrations; the workflow applies **all** pending committed migrations, not only this one. Stop if an unexpected migration is pending or the prior release is incompatible.
3. Keep `SERVICE_CONTACT_STATUS_ENABLED` unset or `false`. Pushes to `main` start an approval-gated deployment with migrations disabled; an unapplied migration blocks activation. After the commit is on `main`, use the approved manual workflow with `apply_migrations=true` for that exact SHA. The existing preflight and signed authorization must succeed before migration and activation. Do not edit the database or bypass the workflow to force activation.
4. With the feature still off, verify startup and health checks, login, Master Call List, due lists, follow-ups and appointment creation using authorized test records. Confirm migration status using the existing controlled workflow; do not expose credentials or customer data in logs.
5. In a separately approved change, set `SERVICE_CONTACT_STATUS_ENABLED=true` in the protected shared backend environment without printing or replacing unrelated values, then restart the backend through the existing operational procedure. Verify a new contacted call, a follow-up, and a successfully booked service-call appointment appear consistently in Master and the active due list, in Pending → Contacted → Follow-up → Appointment order across pages. Confirm a failed booking does not set Appointment and that other teams cannot access the test records.
6. If verification fails, set the flag back to `false` and restart; use the documented application recovery procedure if needed. Do not drop the new columns or reverse the migration during application rollback. Actions taken while the flag is off are not backfilled and status changes made while it was on remain stored; document and review any resulting gaps before re-enabling.

No production backup, migration, environment change, deployment, or smoke test is performed by preparing this repository.

## Already Serviced call outcome

The `20261207010000_already_serviced_outcome` migration adds `ALREADY_SERVICED` to the PostgreSQL `CallOutcome` enum. Apply it through the approved migration workflow before activating application code that queries or writes this value. No existing records are modified or backfilled.

For regular service, this outcome uses the existing vehicle/cohort status fields even when `SERVICE_CONTACT_STATUS_ENABLED` is off; other outcomes retain their existing flag-dependent behavior. Free Service records it as an answered milestone call, without completing the workshop milestone. A later regular cohort or Free Service milestone follows the existing eligibility rules.

Calls made from a customer profile remain regular-service calls. When the selected vehicle has one visible, pending Free Service milestone, the call also updates that milestone's call status. The latest answered outcome shows Appointment, Follow-up, Contacted (Already Serviced), or Called; no response and wrong number do not change that status. The appointment label reflects the recorded call outcome, not confirmation of a booking: an appointment request can fail after the call is saved, and cancellation does not change call history. Without a selected vehicle or an eligible milestone, no Free Service status changes. If multiple milestones are eligible, use the Free Service list to select the correct one. Follow-ups and appointments retain their regular-service behavior. Earlier profile calls cannot be reliably identified if their origin was not recorded.

After saving this outcome, the originating list uses a fresh read rather than the process-local cache. Other clients on other application processes can still see cached results until their cache expires or is invalidated.

The database enum addition is not reversed by application rollback. Once calls with the new outcome exist, older Prisma clients may not be able to read those rows; verify rollback compatibility before release rather than assuming the previous application can read them. Follow the existing backup, isolated rehearsal and approval process. Preparing the repository does not run the migration or change production configuration.

## Profile call origin candidate

The local candidate `20261208010000_profile_call_origin` adds nullable `call_logs.callOrigin` and nullable `vehicles.profileServiceContactStatus` and `vehicles.profileServiceStatusCohort`. New profile calls retain the `SERVICE` source and record `PROFILE`; existing calls remain null and are not inferred or backfilled. The new Prisma client requires these columns before activation. Application rollback leaves the columns and recorded values in place; verify the actual previous release against an isolated representative restore before approval. Do not drop the columns while any new-version process is running. An older application will not maintain the profile status fields, so reconcile any calls made during rollback before reactivating this candidate.

The candidate is included in the release package and archive allowlists and permitted by the migration-execution policy when it is new relative to the active release. Applying the migration and deploying still require the existing protected authorization, database identity and migration-history checks; policy inclusion does not itself apply or authorize a production migration. Complete an isolated representative restore and rollback rehearsal before production approval. The existing `SERVICE_CONTACT_STATUS_ENABLED` gate remains unchanged for ordinary calls. When it is off, profile-origin status is recorded separately and displayed only in Master, due and Service follow-up lists; shared reporting reads continue using their existing status fields. A profile appointment changes regular-service status only after booking succeeds. Warranty display includes explicitly marked profile calls without changing warranty reporting. Free Service and Warranty follow-up status uses the same workshop and current-vehicle visibility as their source lists, including after reassignment; raw call-log visibility remains unchanged. Cache invalidation is process-local; other server processes can retain cached responses until expiry.

## Vehicle deactivation release gate

`20261207020000_vehicle_deactivation`, `20261207010000_already_serviced_outcome`, and `20261208000000_deactivation_scrapped_reason` are admitted by the release migration and archive allowlists, but this is not approval to deploy or migrate. The deactivation schema and reason enum value must exist before starting this application version, even when approval is disabled. `DEACTIVATION_APPROVAL_ENABLED` is off unless explicitly set to `true`; enable it only in an independently verified test environment until release approval.

Production migration remains blocked until all three migrations have been reviewed and rehearsed against a representative isolated PostgreSQL 18.6 restore with the actual migration history, and the active and rollback releases have been verified. In particular, older application versions do not enforce the new physical-vehicle deactivation state in calling lists; ordinary application rollback or mixed-version operation after approval can expose deactivated vehicles. The new reason enum value is not removed by an application rollback and may not be recognized by older application versions. The existing automatic rollback policy must not be assumed safe. Resolve and verify a compatible rollout and recovery procedure before requesting production approval.

### Disposable migration and recovery evidence

The repository has 37 migration directories including these three local candidates. The earliest committed schema already contains changes from the first migrations, but the history has no initial table-creation migration: deploying to an empty database fails at the first migration. On isolated PostgreSQL 18.3, pushing that earliest committed schema and then replaying all 37 migrations with an initially empty Prisma history succeeded. This is a synthetic experiment, not evidence that the actual production history or schema matches. Git history contains no committed modifications to migration files; this does not verify production's recorded checksums. The three candidate migrations are untracked at the time of this rehearsal.

Prisma's diff from that replay to the current schema is nonempty. It reports five navigation journal/context tables defined by SQL but not represented as Prisma models; foreign-key differences for navigation sequences and due-shadow entries; a due-shadow checkpoint default and index-name difference; and deactivation foreign-key names and generated ticket-code nullability. SQL-only triggers, partial indexes, checks and generated expressions also require catalog review because Prisma's schema diff is not a complete comparison. Do not apply a generated diff that would drop the SQL-only tables. A representative restore and its real migration records must be checked before interpreting or remediating this drift.

On a synthetic schema-push baseline with fabricated matching historical records, all three candidate migrations deployed successfully and retained the sample customer, vehicle and master-list row. This is not a production-like restore. The new client and current master-list SQL failed before the deactivation migration because the new column was absent. The historical rollback candidate `e9df3bf72c0045753dad1523e8635213cfe1a042` is not a verified live rollback target: its generated Prisma client could read a selected VIN but a full physical-vehicle read failed even before the candidate migrations because this synthetic baseline lacks `lastServiceDate`. The deferred `20261120000002_remove_unused_physical_vehicle_last_service_date` migration removes that column; whether it is present in production is unknown.

The deactivation migration depends on existing `customers`, `vehicles` and `physical_vehicles` tables and the unique vehicle `(id, physicalVehicleId)` key for its composite foreign key. Its role must be able to alter the existing tables and create the ticket/read tables, indexes, types, function and trigger. The preceding enum migration extends the existing `CallOutcome` type. Confirm these dependencies and all other pending migrations from the real migration history rather than assuming this synthetic baseline matches.

After synthetic deactivation on the expanded schema, the current master-list SQL excluded the VIN while the historical SQL selected it, despite the vehicle being inactive. The historical generated Prisma client also failed to read a call with `ALREADY_SERVICED`; the current client read it. These are targeted SQL/client compatibility checks, not a complete old-application or mixed-version deployment test. Application-only recovery to that historical version is therefore unsafe after such writes. Turning off approval does not undo prior decisions or enum-valued calls.

A custom-format backup taken **after** synthetic deactivation was restored into a separately verified empty disposable database. The sample customer, VIN, inactive marker, accepted ticket, new call outcome and current SQL exclusion survived the restore. This proves only that snapshot's isolated restore, not restoration of the real backup, service recovery, or preservation of writes made after a backup. Restoring an earlier backup can lose later writes and must not be treated as a routine rollback. The enum addition is not undone by application rollback; removing it or dropping ticket data would require a separately designed, reviewed data conversion or restore and risks losing recorded decisions. Do not improvise a reverse migration.

The deactivation migration adds a column to `physical_vehicles` and a trigger on `vehicles`, operations that require strong table locks; measure waiting and execution time against a representative restore and plan for active transactions before approval. A failed migration can leave the release unactivated and may require inspection of Prisma history and the actual database state; do not assume application recovery reverses schema changes or blindly retry. Establish a tested recovery point, write-quiescence and reconciliation plan, and a verified application version that safely handles all persisted states. Production remains **NO-GO** until those checks, the actual history and schema comparison, and old/new compatibility are complete.
