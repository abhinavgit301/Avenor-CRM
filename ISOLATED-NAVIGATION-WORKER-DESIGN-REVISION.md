# Isolated Navigation Worker - Design Revision

Status: **design only; no implementation or production authorization**. Navigation remains disconnected and disabled, and the candidate migration remains excluded from release artifacts. This document proposes contracts; it does not assert that a barrier, worker, role configuration, or restore fence exists.

## Evidence labels

- **[V] Verified repository evidence:** source or existing test assertions inspected in the current working tree. A test assertion is not a production guarantee.
- **[I] Inference, unverified:** a conclusion dependent on deployment, library configuration, or an incomplete inventory.
- **[P] Proposed:** design or acceptance criteria, not existing behavior.
- **[T] Disposable PostgreSQL 18.6 testing required.**
- **[H] Host provisioning required.**
- **[A] Separate approval required:** production-facing configuration, credential, schema, issuer, workload, or deployment change.

The publicly referenced PostgreSQL 18 documentation is currently labeled 18.7. Its descriptions guide the proposed protocol; they are not a fresh 18.6 runtime test.

## Architecture

```text
 user token
     |
 CRM runtime  -- mutually authenticated local TLS, typed commands -->  navigation worker
 CRM DB role                                                    worker OS + DB role
     |                                                            |
 ordinary source DML                         fixed commands, one owned DB transaction
     |                                                            |
 source statement triggers --> shared admission row lock + existing journal
                                      ^
          host controller --> close external authority, isolate, close DB gate, drain
                                      |
                         protected DB gate and operation records
```

The gate and operation records are proposed control metadata, not a second journal or sequence store. Worker, host controller, database roles, protected functions, operation records and gate do not currently exist.

## 1. Repository baseline

1. **[V]** The [candidate migration](server/prisma/migrations/20261202000000_navigation_change_journal/migration.sql) creates four navigation tables, one identity sequence, and `public.record_navigation_source_change()`. Statement triggers on 13 listed source tables append `pg_current_xact_id()` and the source table to the journal. The trigger does not acquire an admission lock or read a gate.
2. **[V]** [navigationJournalRetention.js](server/src/utils/navigationJournalRetention.js) serializes retention with a transaction advisory lock, not a maintenance gate. `navigationAuthorityTransaction` reads the file before, inside, and after a transaction; `releaseNavigationJournalLease` uses neither the authority wrapper nor an admission lock. Snapshot protection and freshness inspection are separate transactions.
3. **[V]** [navigationContextStaging.js](server/src/utils/navigationContextStaging.js) exposes `build(tx, append)`, including the transaction client, and stores an in-memory build digest only. [prisma.js](server/src/config/prisma.js) passes the actual interactive-transaction client to callbacks.
4. **[V]** [integration test](server/tests/navigationJournalRetention.integration.test.js) contains tests demonstrating raw `COMMIT`, `ROLLBACK`, a nested global transaction, synthetic trigger bypasses, and a synthetic function that can be called from another connection or after rollback. Prior disposable 18.6 runs were reported as passing; no database tests were run for this revision.
5. **[V]** Source writers include [importController.js](server/src/controllers/importController.js), [allocationController.js](server/src/controllers/allocationController.js), [recordsController.js](server/src/controllers/recordsController.js), [callWorkflowController.js](server/src/controllers/callWorkflowController.js), [monthlyCustomerDataController.js](server/src/controllers/monthlyCustomerDataController.js), [importRollbackService.js](server/src/services/importRollbackService.js), [permanentImportDeletionService.js](server/src/services/permanentImportDeletionService.js), and [reconcileFreeServiceMilestones.js](server/src/utils/reconcileFreeServiceMilestones.js). Dynamic delegates, raw SQL, startup repair and external writers prevent treating this list as exhaustive.
6. **[V]** The external reader's canonical file has `incarnation`, `revision`, `state`, issuance and expiry. It is uncached and short lived; each replacement, including heartbeat, is documented to change revision and invalidate existing work. It does not lock PostgreSQL. See [navigationAuthority.js](server/src/utils/navigationAuthority.js) and [authority contract](server/PERFORMANCE-AGGREGATES.md).
7. **[V]** [deploy.yml](.github/workflows/deploy.yml) excludes the candidate migration and [archive-security.test.mjs](deploy/tests/archive-security.test.mjs) checks the exclusion. No inference is made about deployed artifacts.

## 2. PostgreSQL admission and closure

### 2.1 Contract and definitions

**[P][T][H]** Add a protected singleton `public.navigation_admission_gate` with exactly one fixed key and `state IN ('open','closed')`, a generation, and current database-binding metadata. A missing, duplicate, malformed or unreadable row fails closed. Only controller-only protected functions may change it. This DB row is a coordination latch, **not** the restore authority: database restore can roll it back.

Define distinct moments:

- **External closure requested:** controller writes and verifies a new closed external authority revision and blocks host admission. This alone does not immediately reject a source transaction in PostgreSQL.
- **DB closure committed:** a controller transaction has committed the singleton's transition to `closed`. From this point a correctly protected new source write must fail or roll back.
- **Closure acknowledged:** the controller has additionally verified host isolation, completed the drain and resolved relevant prepared transactions, as specified below. Only this is the no-later-commit promise.

**[P]** Relevant means every navigation-state mutation and every source write affecting membership, ordering, identity, authorization, freshness, or provenance, including all dependencies established by the future exhaustive inventory. Privileged, explicitly authorized restore/maintenance transactions are not ordinary admissions and may operate only within the isolated maintenance window.

### 2.2 Participant acquisition and journal

**[P][T]** The lock is a PostgreSQL **row lock**, not a cooperative advisory-lock wrapper:

1. Source DML runs the existing `AFTER ... FOR EACH STATEMENT` journal trigger, extended so its security-definer body first selects the singleton row **by fixed key**, using `SELECT state, generation ... FOR SHARE`. Do not put `state='open'` in the search predicate; lock the fixed row and then validate exactly one returned row and `state='open'`. No ordinary writer has direct access to the gate.
2. If open, the same trigger inserts its journal event and the row's shared lock remains associated with the transaction until commit or rollback. The source change and event are atomic. If missing, closed, inaccessible or errored, raise an exception and abort the source statement/transaction; do not suppress it.
3. Every worker operation, including registration, build, snapshot protection/inspection, release, invalidation and cleanup, uses a narrowly granted admission function that takes the same `FOR SHARE` lock and checks `open` **before** navigation writes or sensitive reads. For a repeatable-read build, the existing snapshot/XID guard must run before that lock; see the [focused investigation](NAVIGATION-GATE-SNAPSHOT-INVESTIGATION.md). The worker then verifies the external authority/binding while holding the lock, performs fixed operations, and commits or rolls back. The external read and DB commit still are not atomic.
4. Lock order for worker code: gate row, retention coordination, builder/context/lease locks, then entries and journal work. Existing builder and retention locks are not substitutes for the gate. Source transactions may already hold business-row/table locks when their `AFTER` trigger reaches the gate; therefore controller close must not acquire business locks while waiting. Reconciliation, cleanup, migrations, trigger chains and cascades must be analyzed for reverse ordering and tested for deadlocks.

The controller uses `SELECT ... FOR UPDATE` on the same singleton in a short **READ COMMITTED** transaction, waits for existing shared holders, updates it to `closed`, and commits. This conflicts with `FOR SHARE`; the committed row, not continued possession of an exclusive lock, rejects later entrants. Controller privileges are restricted to a dedicated close/open function. Never delete or recreate the gate row while admissions are possible.

**[T]** At READ COMMITTED, a locking read that waited for an update must inspect the updated row. At REPEATABLE READ/SERIALIZABLE, an old snapshot encountering the changed row must fail with a serialization error rather than use an old open value. Require complete transaction rollback on that error; verify in real trigger invocations. PostgreSQL documents this distinction in [transaction isolation](https://www.postgresql.org/docs/18/transaction-iso.html). Lock acquisition inside a savepoint can be released when rolling back that savepoint; the source change and its journal event in that savepoint must also roll back, and later writes must reacquire the gate. Verify nested triggers, savepoints and exceptions.

**[V][T] Compatibility finding:** On disposable PostgreSQL 18.6, gate-row `FOR SHARE` assigned an XID and caused the unchanged guard to reject. Capturing first, then taking the gate lock in the same repeatable-read transaction, passed focused tests; if closure intervened, the lock failed with `40001`. See the [focused investigation](NAVIGATION-GATE-SNAPSHOT-INVESTIGATION.md) for the actual staging adapter test, the advisory-lock stale-snapshot counterexample, and unverified prerequisites. This ordering is not implemented or a complete safety proof. Do not remove the existing guard or use a separate short gate transaction as a shortcut.

**[P][T]** Trigger coverage must include direct and cascaded DML, `SET NULL`, `INSERT ... ON CONFLICT`, `MERGE`, bulk imports, `COPY`, zero-row statements, `TRUNCATE`, direct child/partition writes and all relevant source dependencies. Statement-trigger behavior on partitions cannot be assumed: direct writes to children require their own protection or must be denied. Journal failure must abort source writes. Privileged roles, replication apply, disabled/replaced triggers and maintenance operations remain bypass paths; protect or isolate them separately. PostgreSQL's [trigger documentation](https://www.postgresql.org/docs/18/sql-createtrigger.html) describes statement and FK action behavior, not this implementation's coverage.

**[P][T]** PostgreSQL functions cannot independently validate the external file. Authority expiry/loss immediately blocks worker checks, while the host monitor must initiate isolation and close the DB gate. Ordinary source writes can still commit between external authority loss and DB closure. No acknowledgement is permitted in that interval.

### 2.3 Controller closure and proof

**[P][H][T]**

1. The root-controlled external supervisor atomically publishes a closed revision, verifies it, stops new worker commands, and fences all CRM ingress, schedulers, pools, external SQL/import clients and replication/maintenance entry points that could produce relevant work. It must prevent restarts and reconnections from reintroducing writers. This isolation is outside PostgreSQL and outside database backups.
2. Inventory all application instances and relevant DB connections using independently authenticated infrastructure and backend PID **plus backend start time**, database identity, role and application/session ownership. Treat unknown sessions as relevant until safely classified. Drain or terminate stuck processes and sessions. Never identify an operation solely by a reusable PID or client-provided `application_name`.
3. In a short transaction, obtain the gate row `FOR UPDATE`, set `closed`, commit, and verify the closed state on the same identified database. If shared holders are stuck, cancel/terminate them or fail closure; do not mark it acknowledged. Avoid waiting for source table locks while holding the gate exclusively.
4. Drain transactions that began before triggering, and any workers or responses that could still expose a result. Verify no relevant live or prepared transaction remains, including transactions not yet holding a gate lock. Inspect `pg_prepared_xacts`; do not rely on disconnected backends releasing prepared transactions. Prefer `max_prepared_transactions=0` only after independently establishing that doing so does not break other systems; otherwise resolve each prepared transaction using an approved owner policy. See [PREPARE TRANSACTION](https://www.postgresql.org/docs/18/sql-prepare-transaction.html).
5. Confirm the external authority remains closed, host isolation remains effective, gate is closed, no relevant prepared/live sessions remain, and all known/unknown instances are fenced. Then acknowledge closure. Keep isolation enforced throughout maintenance.

**Why the intended no-commit property follows, subject to tests:** any transaction that reached a protected trigger or worker admission while open retains the shared row lock with its protected effects; the close transaction cannot commit `closed` until those holders finish. A transaction that has not yet reached its trigger after the close commit must see closed or abort on serialization; its source statement cannot commit. Host isolation and session/prepared-transaction verification close the gaps involving nonparticipating, privileged, unknown, escaped or pre-trigger writers. This is a conditional argument, not a demonstrated production guarantee.

**[P][H]** On worker crash, verify its exact DB backend has ended; process death alone is not proof of commit outcome. On PostgreSQL restart or restore, all untrusted connection paths stay blocked by the host. A restored gate might say `open`: before any admission, force and verify it `closed`, inspect journal/triggers/roles and database identity, rotate a never-used external incarnation while closed, and only reopen after explicit host approval. If any identity or protection check fails, remain closed.

### 2.4 Timelines and concurrency acceptance

| Interleaving | Expected future behavior | Evidence required |
|---|---|---|
| Source transaction paused before trigger | Host isolates; gate can close; resumed trigger rejects/aborts, or host terminates the transaction. No acknowledgement until verified drained. | [T] Real source statements and cascades; pre-trigger pause under multiple isolation levels. |
| Source trigger has shared lock | Controller's exclusive row lock waits until source commit/rollback. | [T] Independent processes, observed blockers and commit markers. |
| Worker paused immediately before commit | Controller waits for its shared lock or cancels and verifies rollback. No early acknowledgement. | [T] Actual confined worker; success, rollback, timeout and process death. |
| Trigger reaches gate during closure | It waits for the exclusive lock; after close commit it sees `closed` or serialization failure and aborts. | [T] READ COMMITTED, REPEATABLE READ and SERIALIZABLE, savepoints. |
| Request after acknowledgement | Host admission remains blocked and DB gate rejects protected writes. | [T][H] Multiple processes and direct restricted-role SQL, including reconnects. |
| Restart or restore | Host isolation remains closed independently of restored row and locks; gate reset and rotation before reopening. | [T][H] Disposable restart and restore rehearsal. |
| Authority unavailable | Worker fails closed; controller begins DB close/drain. Source writes before the DB-close cutoff are possible; no acknowledgement until drained. | [T][H] Missing/expired authority during admission and precommit. |
| Prepared or unknown transaction | Closure is not acknowledged until classified and resolved. | [T] Prepared transaction holding gate lock; unknown backend and process death. |

**[I][T]** `FOR SHARE` participants are mutually compatible, so ordinary CRM writes need not serialize on a single exclusive gate during open operation. However, a hot row, MultiXact pressure, trigger latency, lock-manager load, WAL and global journal invalidation may be material. Benchmark representative concurrency, long transactions and 18.6 lock behavior before any approval; no acceptable overhead has been measured.

## 3. User authentication and worker identity

### 3.1 Existing behavior

**[V]** [authController.createToken](server/src/controllers/authController.js) signs `sub`, email, role and CCM with `JWT_SECRET` and `expiresIn: '8h'`; no issuer, audience, session ID or revocation version is supplied there. With the installed `jsonwebtoken` signing defaults and a string secret, this is HS256; verify the locked dependency and runtime behavior in tests. [getJwtSecret](server/src/middleware/securityMiddleware.js) requires at least 32 characters. [authMiddleware](server/src/middleware/authMiddleware.js) calls `jwt.verify(token, secret)` without explicit issuer/audience or algorithm options, then loads the user and checks active status. [logout](server/src/controllers/authController.js) clears a cookie; it does not itself revoke an already issued bearer token. No per-token revocation mechanism was found in the inspected auth paths.

**[V]** [authUserCache.js](server/src/utils/authUserCache.js) is process-local, disabled by default and capped at 30 seconds; cross-instance changes can remain cached for its TTL. [creAccess.js](server/src/utils/creAccess.js) scopes CRE access via assigned allocation or Master ownership within the same CCM; [creDueWhere](server/src/controllers/recordsController.js) and [service permissions](server/src/utils/creServicePermissions.js) add list-specific rules. Current scope is not established by JWT claims alone.

### 3.2 Decision

| Option | Assessment |
|---|---|
| A: worker receives existing HMAC secret | Smallest compatibility change, but worker can mint any CRM token. It cannot provide verification-only credentials, issuer/audience claims or per-session revocation that current tokens lack. Accept only for a disabled disposable prototype with explicit risk acceptance, not as the production security target. |
| B: verification-only identity | **[P][A] Recommended for production-bound design:** a separately approved issuer issues asymmetric tokens with fixed issuer, navigation audience, key ID, subject, issued-at, expiry and unique session/token ID. Worker receives public verification keys only, never signing keys. This requires an issuer/key-distribution and migration decision; it does not exist in this repository. |

**[P][T]** Worker pins allowed algorithms and trusted key IDs, validates exact issuer and audience, signature, subject, expiry and issuance/clock policy, and rejects absent or ambiguous claims. The existing HS256 tokens have no `iss`/`aud`; do not pretend they pass this validation. An explicit compatibility period would require a separately approved, constrained token-exchange/issuer design; until then navigation remains unavailable.

Each operation reads the current active user, role, CCM, service flags and assignment relationships from the authoritative primary database, without the auth cache. It applies the relevant existing scope rules and rejects revoked/deactivated users. Per-session logout or credential revocation requires a durable authoritative token/session version or revocation service and a defined lookup; neither exists today. Reauthorization and freshness checks need an explicit linearization point and concurrency tests: a database read cannot by itself promise a role will never change immediately after that read.

**[P][T]** Bind operation IDs and idempotent retries to the verified subject, authenticated command and incarnation. TLS channel replay protection does not make a bearer token single-use; token/session revocation and operation-id deduplication are separate. Never log tokens. Rotate issuer keys using versioned key IDs, bounded overlap, explicit revocation and fail-closed unknown keys. Rotate both mutually authenticated TLS identities independently; validate certificate chain, purpose, validity and exact peer identity in both directions. Protect private keys using separate OS identities and host-managed credential delivery.

**Threat boundary:** a compromised CRM process can send commands as any user whose valid bearer token it has, deny service, and—under current HS256—mint tokens because it holds the secret. An asymmetric verification-only worker does not make the CRM's own issuer or signing key uncompromisable. It does prevent the worker from minting tokens if only its public key is exposed. With sound OS/DB isolation, CRM compromise alone should not read worker keys, impersonate its TLS server identity, access navigation tables or execute arbitrary worker SQL. A compromised worker can use its own granted functions/reads; it is trusted code, not a sandbox against itself.

## 4. Ambiguous-commit reconciliation

### 4.1 Minimal proposed schema and invariants

**[P][T][A]** Existing contexts/leases contain no operation ID, fingerprint, result or attempt lifecycle. Extend the candidate schema with `public.navigation_operations` (control metadata, not a new journal), with:

- `incarnation`, `authorityRevision`, `subjectId`, `operationId UUID`, `command`, `fingerprintVersion`, `fingerprint BYTEA`, `state`, `attemptId UUID`, `backendPid`, `backendStart`, `databaseIdentity`, result reference/status, created/updated timestamps and a bounded reconciliation deadline.
- Primary key/unique constraint on `(incarnation, subjectId, operationId)`; `NOT NULL` and state/binding checks. Use 128-bit cryptographically random operation IDs and separate random attempt IDs. IDs are not authorization.
- A versioned, deterministic canonical encoding of the typed command, verified subject, relevant immutable parameters and external binding, hashed with SHA-256. Exclude bearer credentials, transport timing and mutable JWT role claims. Reject duplicate/unknown fields before canonicalization; do not expose fingerprints in responses or logs.

**[P][T]** First reserve the operation in a committed, gate-protected transaction with its fingerprint, attempt identity and exact worker connection/backend identity. Use an atomic uniqueness constraint to serialize simultaneous reservations. The worker must not begin effects before a successful reservation. The effect transaction, on that owned connection, locks the operation row `FOR UPDATE`, validates the reservation and current binding, performs **all** effects, and writes `COMPLETED` plus its non-sensitive result reference in the same commit. A multi-transaction lifecycle cannot be advertised as one atomic operation: give each stage its own operation ID and explicitly model intermediate durable states. Existing build/protect/inspect transactions are separate and require this treatment.

On duplicate ID with matching fingerprint, serialize against the existing operation and return the recorded outcome only after current authentication, authorization and binding checks. A different fingerprint returns `CONFLICT` without executing effects. Cross-user IDs do not disclose the other user's operation; normalize external errors.

### 4.2 State machine and retry proof

```text
no reservation --reserve commit--> RESERVED --effect commit--> COMPLETED
                                      |          |
                             crash / lost connection
                                      v          v
                              UNKNOWN_OUTCOME -> reconcile
                                      |
         verified same DB + binding + original attempt ended + no committed effects
                                      v
                                 SAFE_TO_RETRY
```

**[P][T]** A missing row is **never** sufficient for `SAFE_TO_RETRY`. If reservation outcome itself is ambiguous, first establish whether the reservation transaction is still alive or prepared, then reconcile using the same evidence; otherwise `UNKNOWN_OUTCOME`.

To issue `SAFE_TO_RETRY`, the trusted supervisor must verify all of the following: the expected cluster/database identity is unchanged; the authority incarnation **and revision** still match; no restore/failover boundary intervened; the original process/connection identified by PID plus backend start time has definitively ended; no corresponding prepared transaction exists; no other worker can continue that attempt; a fresh committed read after termination shows its reserved row and absence of a completed effect; and retained metadata proves the record has not been pruned. Lock the operation row while reconciling and before authorizing a replacement attempt. If any fact cannot be established, return `UNKNOWN_OUTCOME` or `TEMPORARY_UNAVAILABLE`. An external supervisor/session registry is required to make termination evidence reliable across worker death; PostgreSQL row absence alone is not evidence.

**[P]** `COMPLETED`: matching atomic record and effects committed. `SAFE_TO_RETRY`: all proof above holds, and only a new fenced attempt for the same operation/fingerprint may run. `UNKNOWN_OUTCOME`: termination or commit cannot be proven. `CONFLICT`: same scoped operation ID with different fingerprint. `STALE_INCARNATION`: binding differs or authority rotation/restore invalidated the attempt. `TEMPORARY_UNAVAILABLE`: authority, primary database, supervisor or required evidence unavailable.

**[P][T]** Keep operation records and non-sensitive result references for the entire accepted retry/reconciliation horizon and while any original attempt could remain alive or prepared. Until a verifiable expiry/replay policy exists, retain current-incarnation tombstones; capacity exhaustion rejects new operations rather than deleting proof. After a verified incarnation rotation, old requests must fail `STALE_INCARNATION` even after old records are deleted. Bound storage and cleanup only with explicit retry-window semantics, trusted timestamps, complete drain and tests. Do not equate retention cleanup with proof that an absent record never existed.

## 5. Object-level privilege specification

**[P][T][H][A]** Matrix describes the target, not grants currently deployed. `C` = CRM runtime, `W` = worker login, `O` = protected non-login schema/function owner activated only by approved migration operator, `H` = host controller identity, `B` = separately authorized backup/restore operator. `-` means no direct access, no implicit membership and no `SET ROLE`. Security-definer helper owners are non-login identities controlled by O; runtime roles are not members.

### 5.1 Existing and proposed objects

| Exact object | C | W | O / helper owners | H | B |
|---|---|---|---|---|---|
| `public` schema | Existing `USAGE` as required for CRM; no `CREATE` | `USAGE` only | Owner/controlled `CREATE` for approved objects | `USAGE` only for controller calls | Backup read/restore privileges only during approved maintenance |
| `public.navigation_change_journal` | - | No direct DML; reads only through approved helper | Trigger owner: `INSERT(transactionId,sourceTable)`; retention helper: `SELECT(id,transactionId,sourceTable)` and `DELETE`; no other runtime grants | - | Backup `SELECT`; restore via isolated privileged path |
| `public.navigation_change_journal_id_seq` (identity sequence; confirm actual generated name) | - | - | Journal insertion helper only the effective identity-generation privileges required on 18.6; verify actual sequence privilege requirements rather than granting broadly | - | Sequence read/restore only as needed |
| `public.navigation_journal_leases` | - | Execute approved lifecycle functions; no direct access | Helper columns: insert `id,fence,incarnation,authorityRevision,registrationXid,expiresAt`; select those plus `releasedAt,snapshot`; update `snapshot,expiresAt,releasedAt`; delete only for cleanup/release | - | Backup read; isolated restore |
| `public.navigation_contexts` | - | Execute approved lifecycle functions; no direct access | Helper insert `id,leaseId,incarnation,authorityRevision,ownerId,list,anchorKey,buildExpiresAt`; select required existing columns; update `rowCount,logicalBytes,builtAt,buildSnapshot`; delete only cleanup. Future publication columns require separately reviewed grants. | - | Backup read; isolated restore |
| `public.navigation_context_entries` | - | Execute approved staging functions; no direct access | Helper insert/select `contextId,ordinal,anchorHash,rowId,customerId,vehicleId,milestoneId`; delete for cleanup; no direct update | - | Backup read; isolated restore |
| Proposed `public.navigation_admission_gate` | - | -; admission only via function | Admission helper `SELECT` required columns and minimal column `UPDATE` privilege needed for `FOR SHARE`; controller helper `SELECT` and update only state/generation/binding. Verify exact row-lock privileges in 18.6. | No direct DML; execute close/open functions only | Backup read; restore only while externally isolated; restored `open` is never trusted |
| Proposed `public.navigation_operations` | - | Execute reservation/effect/reconciliation functions only | Helpers: narrow column `SELECT/INSERT/UPDATE` for specified state machine; `DELETE` only approved cleanup | - | Backup read; isolated restore |
| Existing `public.record_navigation_source_change()` | No direct `EXECUTE`; indirect invocation through installed triggers | No direct `EXECUTE` | Own/replace through approved migration; helper owner can lock gate and insert journal | No direct execute | Restore only under isolation |
| Existing `navigation_source_change` trigger on each of the 13 tables | Cannot create, replace, disable or drop | Cannot create, replace, disable or drop | Controlled schema owner installs/verifies trigger | Read-only catalog inspection; cannot alter | Privileged restoration may recreate; verify before reopen |
| Proposed worker lifecycle/admission functions | - | `EXECUTE` on exact approved signatures only | Owner has only necessary object/column privileges | - | Restore only |
| Proposed close/open functions | - | - | Protected owner has gate access only | `EXECUTE` on exact signatures; opening requires external verification and explicit authorization | - |
| Future publication/lookup functions and integrity metadata | - | No grant until separate approval; then exact `EXECUTE` signatures only | Minimum object/column privileges after design review | - | Backup/restore only during approved window |
| Procedures | None created by candidate migration | None | Future procedures require individually reviewed grants | None by default | Restore only |

`SELECT ... FOR SHARE` itself requires suitable `UPDATE` privilege in PostgreSQL; grant it to a tightly controlled definer, not CRM or worker. PostgreSQL does not support column-level `DELETE` or `TRUNCATE`: limit those by function, owner and operation, not by pretending they are column grants. All definer functions must schema-qualify objects, use a locked-down `search_path`, revoke `PUBLIC` execution, avoid dynamic SQL from callers, validate inputs, and be owned by a non-login role inaccessible via membership or `SET ROLE`. Verify helper owner can read/lock only the necessary objects and cannot be used as a general SQL executor.

### 5.2 Source object inventory and column grants

**[V]** Candidate trigger tables, all in `public`: `users`, `customers`, `physical_vehicles`, `vehicles`, `master_call_lists`, `allocations`, `workshop_visits`, `free_service_milestones`, `call_logs`, `follow_ups`, `appointments`, `monthly_customer_datasets`, `monthly_customer_data_entries`.

| Object / operation | C | W | O | H | B |
|---|---|---|---|---|---|
| Each of the 13 source tables | Existing business-specific `SELECT/INSERT/UPDATE/DELETE` only; no new `TRUNCATE`, `REFERENCES`, `TRIGGER`, ownership or DDL | **Column-level `SELECT` only after exact query inventory**; no `INSERT/UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER` | Schema owner controls DDL/triggers; use separately authorized migration session | No direct source DML; catalog and session inspection only | Backup `SELECT`; privileged restore only while isolated |
| `users` worker authorization read | Normal existing CRM access | At minimum `id,role,ccmId,status,freeServiceEnabled,warrantyEnabled`, plus `gmId` only where verified scope requires it; never `password` | Owner, not runtime | - | Backup/restore as above |
| Assignment and list dependencies | Existing business privileges | At minimum the verified fields in [creAssignmentSource.js](server/src/utils/creAssignmentSource.js): `master_call_lists(ccmId,ownerUserId,vehicleId)`, `allocations(ccmId,creId,vehicleId,status)`, `vehicles(id,ccmId)`; additional columns must be enumerated per approved query | Owner, not runtime | - | Backup/restore as above |
| Other source columns and additional dependent tables/views | Existing behavior unchanged | **Not yet grantable:** exact worker list-plan and current-scope column inventory is incomplete. No `SELECT *`, table-wide grant, or inferred grant. | Owner | - | Backup/restore as above |

**[P]** This is an exact deny-by-default specification, not a claim that the minimum fields listed suffice to build all lists. The incomplete exact query-level column inventory is a **provisioning blocker**. Queries, views, function access, FK effects, row-level-security behavior, sequence identity access and plans must be enumerated and tested before any additional grant.

### 5.3 Global restrictions and deployment checks

- C and W are non-superuser, non-owner, no `CREATEROLE`, `CREATEDB`, replication or `BYPASSRLS`; no memberships allowing inheritance or `SET ROLE` to owners, helpers, maintenance or each other. Do not grant `TRIGGER`, schema `CREATE`, function replacement, superuser powers, privileged `session_replication_role` setting or configuration-file access.
- Revoke `PUBLIC` access on navigation tables, sequences and functions and set owner-specific default privileges so new objects do not silently become executable/readable. Inspect effective privileges, default ACLs, grants via views/functions and `PUBLIC`, schema ownership, function ownership/security/search path, trigger enabled mode and definition, partitions, sequence ownership, membership chains, and ability to alter bypass-related settings.
- H may inspect necessary catalogs and terminate identified sessions using an explicitly scoped, independently controlled host capability; it must not receive general superuser access in normal operation. B's restore may inherently be privileged and is allowed only after acknowledged closure.
- **[H][A]** Verify the actual deployed role graph, database identity, source dependencies and backup/replication topology before provisioning. Repository migration text does not establish deployed settings. Any unverified or excess privilege is a blocker.

## 6. Adversarial verification plan

**[T]** No new DB tests were performed for this document. The following are acceptance tests, not claims:

1. Create a fresh disposable PostgreSQL 18.6 cluster with real source schema, isolated synthetic roles, separate worker processes and a test-only host controller. Verify exact cluster identity before any DDL. Destroy only the newly created fixture afterward.
2. Run the timeline matrix in section 2.4 with independent connections and deterministic pause points; observe gate locks, server-side transaction IDs and commit records. Include `COPY`, cascades, direct child tables, bulk and zero-row operations, savepoints, lock timeout, deadlock and serialization errors.
3. Attempt `COMMIT`, `ROLLBACK`, nested global-client use, retained handles, extra connections, direct protected-table DML and procedure calls through the actual typed interface. The protocol must reject arbitrary commands; verify that trusted worker code cannot accidentally leak a connection. Confirm that a holder of worker DB credentials can issue transaction control—this is a trusted-worker limitation, not a test expected to fail at PostgreSQL.
4. Test actual source writers, startup repairs, imports, rollback/deletion and external writers. Attempt owner membership, `SET ROLE`, `PUBLIC` function execution, trigger disable/replace, replica mode, `COPY`, DDL and direct journal/sequence writes using each runtime role. Verify helper function search path, temporary-schema shadowing and column grants.
5. Exercise invalid issuer/audience/algorithm/key, expired and revoked sessions, deactivated users, changed role/CCM/service flag, forged claims, mTLS impersonation and credential rotation. Ensure no user token or database credential appears in logs.
6. Crash the worker or terminate the backend before reservation, during reservation commit, before effect commit and while commit response is lost. Concurrent duplicates must converge to one effect; mismatched fingerprints conflict. A missing/pruned record or PID reuse must never authorize retry. Test prepared transactions, restart, restore and stale incarnation.
7. Close during pre-trigger, post-trigger and precommit pauses; verify no previously admitted relevant transaction can commit after acknowledgement. Include unknown clients and unavailable supervisor; acknowledgement must fail. Restart PostgreSQL and restore a backup with an `open` row while host isolation is closed; prove old work cannot resume.
8. Benchmark representative concurrent CRM writes and navigation builds, measure gate row contention, MultiXact growth, lock waits, deadlocks, journal/WAL overhead and invalidation rate against separately approved limits. Preserve ordinary CRM behavior outside approved maintenance.

## 7. Unresolved risk register

| Risk | Status / mitigation gate |
|---|---|
| Gate and controller protocol | Proposed only; [T][H] no end-to-end implementation or closure proof. |
| Gate versus snapshot capture | [V][T] gate-first locking assigned an XID and failed the current guard; capture-first passed focused disposable tests but full worker and lifecycle enforcement remain unproven. See [investigation](NAVIGATION-GATE-SNAPSHOT-INVESTIGATION.md). |
| Source and privileged writer coverage | [I][T][H] 13 tables are candidates; external clients, partitions, replication and role graph unverified. |
| Worker trust and transaction confinement | [P][T][H] separate process/credentials not implemented; worker compromise can use granted operations. |
| Issuer, session revocation and token migration | [P][A] verification-only issuer and durable revocation absent; legacy tokens lack issuer/audience. |
| Operation reservations and retry proof | [P][T] schema, supervisor evidence, prepared-transaction handling and retention policy absent. |
| Column-level least privilege | [I][T] complete query and authorization-field inventory absent; no safe full grant list yet. |
| Existing response provenance, current scope and integrity digest | Not certified or persisted; publication/lookup are out of scope and remain unavailable. |
| Authority revision churn | [V][T] heartbeat replacement invalidates bindings; availability and renewal model unresolved. |
| Hot gate row and global invalidation | [I][T] contention and performance unmeasured; normal CRM write impact requires acceptance. |
| Restore and host snapshots | [H][T] external authority and isolation must survive/escape backup rollback; no rehearsal exists. |

## 8. Final decision

1. **Four design gaps:** candidate contracts are specified, but **not resolved as verified guarantees**. The admission proof, identity migration, reconciliation mechanism and complete object/column grants remain unimplemented and untested.
2. **Minimum implementation sequence:** (a) complete source/query/role inventory and threat model; (b) approve worker command and identity contract; (c) implement isolated worker transaction ownership and operation reservations on disposable infrastructure; (d) implement protected gate, helper roles and source-trigger coordination in an excluded candidate migration; (e) implement and test host closure/restore controller; (f) run the full adversarial and load matrix. Publication and list integration remain separate later work.
3. **Provisioning prerequisites:** separate OS users and protected service credentials; mTLS identities and verification keys; verified database/cluster identity; non-login owners and restricted runtime/worker/controller roles; complete object and column grants; independently protected authority and host isolation; session/prepared-transaction inventory and termination; approved restore rehearsal and workload limits.
4. **Trusted assumptions:** host/root and migration/backup operators, database integrity and owner controls, worker executable and credential isolation, issuer signing key and token policy, authoritative clock, complete writer inventory, and the host's ability to fence every process and database entry point.
5. **Remaining NO-GO blockers:** no implemented gate or worker, no proof of closure or restart isolation, no complete writer/grant inventory, no verification-only issuer/revocation, no durable reconciliation or identity proof, unbenchmarked contention, and no certified provenance/authorization/publication.
6. **Recommendation: NO-GO for worker implementation** until the four contracts, especially exact source-column grants and token issuer/revocation strategy, receive separate design approval. A later disconnected disposable prototype may be authorized without authorizing production deployment; it must remain disabled and retain migration exclusion.
