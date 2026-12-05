# Navigation: atomic publication and per-use validation

**Status: design only; NO-GO for implementation.** The revised contract does not promise that data remains fresh until a response reaches the browser. The smallest candidate is an isolated worker, mandatory database-enforced participation by every relevant writer, atomic publication, per-use validation and independent host fencing. None of that combination is implemented or demonstrated end to end.

## Evidence labels and baseline

- **[V] Verified:** repository source or configuration inspected, not a claim about a deployment.
- **[E] Experiment:** earlier disposable PostgreSQL 18.6 observation, limited to its fixture and schedule.
- **[P] Proposed:** design or acceptance condition, not current behavior.
- **[U] Unverified:** assumption or unresolved fact.
- **[T] Required test:** not yet demonstrated.
- **[H] Host provisioning** and **[A] separate approval** required.

**[V]** The excluded [candidate migration](server/prisma/migrations/20261202000000_navigation_change_journal/migration.sql) contains four navigation tables and statement triggers on 13 source tables. It has no admission gate, and `navigation_contexts.state` only allows `building`. It does not implement publication or lookup. The [release workflow](.github/workflows/deploy.yml#L226) excludes this migration.

**[V]** [captureNavigationJournalSnapshot](server/src/utils/navigationJournalRetention.js#L78) requires REPEATABLE READ and no previously assigned transaction XID. [readNavigationJournalSnapshot](server/src/utils/navigationJournalRetention.js#L144) commits staging and then separately protects and inspects a lease; its clean query is not atomic with success. [buildNavigationContext](server/src/utils/navigationContextStaging.js#L144) passes a transaction client to its callback and checks an in-memory digest. [navigationAnchors.js](server/src/utils/navigationAnchors.js) supplies internal opaque-anchor primitives, not authorization or freshness. The current [authority reader](server/src/utils/navigationAuthority.js) checks a short-lived file; file state and database commits are not atomic.

**[E]** The [atomic freshness investigation](ATOMIC-FRESHNESS-CLOSURE-DESIGN.md#5-disposable-postgresql-186-tests-and-results) records 22 previous disposable experiments: 15 asserted expected behavior and seven reproduced failed requirements or unsafe variants. The one-statement waiting lock plus journal scan returned a stale result; a separate later statement observed the committed event. A simulated response arrived after a later source commit. The tests did **not** implement production publication, lookup, a host controller or comprehensive writer enforcement. Earlier integration tests also demonstrate [raw transaction-control and independent-transaction escape](server/tests/navigationJournalRetention.integration.test.js#L431). No new experiment or database change was performed for this design.

## 1. Revised correctness contract

Relevant changes include everything affecting the requested list's membership, ordering, row identities, returned data, access scope or provenance, including authorization and configuration. Exact dependencies remain to be inventoried; the 13 candidate tables are not proof of completeness.

| Boundary | Enforceable target and proposed linearization point |
|---|---|
| **A. Construction** | **[P]** A confined REPEATABLE READ transaction reads one source snapshot and builds one deterministic, totally ordered sequence with unique stable identities. The snapshot acquisition is the construction-state linearization point. A committed candidate is private and is not published or usable. |
| **B. Publication** | **[P]** If all stated enforcement and retention assumptions hold, source state is fresh relative to the build snapshot at the publication transaction's **COMMIT**, with a fixed, explicitly recorded evaluation time and timezone. The transaction checks source changes after acquiring exclusive writer coordination, then atomically publishes the sealed candidate. A success response reports this historical commit. |
| **C. Adjacent-row processing** | **[P]** Each request obtains exclusive writer coordination and performs a fresh, combined final decision statement on the primary. The statement's snapshot and evaluation time, acquired after the coordination lock returns, are the request's **decision linearization point**. It checks current authorization, context, anchor, source journal and exact target in that same coherent decision. The worker holds coordination and retention protection through successful transaction end; no row is returned if it cannot complete. |
| **D. Browser receipt** | Not guaranteed current. A relevant write or revocation may commit after B or C and before delivery. The response is a historical decision, not a perpetual freshness certificate; a later request validates again. Network delivery and DB commit are not atomic. |

For C, success is **linearizable at the database decision**, not at browser receipt or necessarily at transaction commit. The final statement uses one time value for token/context expiry and time-sensitive checks. An operation admitted while valid may finish after a wall-clock deadline, but a later operation after expiry must reject. This admission-time policy is **[P][A]**, not a claim that locks stop time or that the context remains unexpired at commit.

**Time-sensitive lists:** Existing due calculations use `asOf`/`now` ([recordsController.js](server/src/controllers/recordsController.js#L1479), [serviceLists.js](server/src/utils/serviceLists.js#L239)). The candidate and every use bind the same immutable `asOf`, timezone and filter semantics. Freshness means current database source state evaluated using those bound parameters, not necessarily membership as of the browser's current wall clock. If product requires a live-time list instead, derive and enforce an exact validity boundary at C's decision statement or reject/rebuild when it cannot be proven; a fixed `asOf` cannot silently be called live. **[A][T]**

Authentication and time assumptions: every use verifies a trusted identity token and checks authoritative DB user/session/revocation state at C, with a trusted clock and exact expiry policy. The present JWT issuer does not provide a complete independent verification/revocation design; this is a blocker, not an existing guarantee.

## 2. State, identity and retention

### 2.1 State machine

```text
NEW -> BUILDING -> SEALED -> PUBLISHED
          |           |            |
          +-----------+------------+-> INVALID / EXPIRED / REVOKED -> CLEANING -> DELETED
```

**[P]**

- `BUILDING`: private lease and staging; zero entries is a valid candidate if the list is empty.
- `SEALED`: complete ordered immutable entries, source snapshot, source/lease binding, canonical query/filter/sort/time identity, owner, list and persisted integrity metadata. Sealing is **not** publication.
- `PUBLISHED`: reached only by successful atomic finalization. Store incarnation, authority revision, gate generation, snapshot, immutable sealed identity, publication operation ID and committed outcome. A published row is **necessary but never sufficient** for a use.
- A relevant journal event, epoch change, expired/released lease, authorization failure, time boundary or damaged integrity makes a context unusable immediately under the next decision; physical `PUBLISHED` need not be synchronously rewritten on every source commit. `INVALID` may be persisted lazily. Never “revalidate” a stale sequence into validity without a new build.
- Cleanup marks the context unavailable and releases retention under coordinated locks before deleting immutable entries/metadata in bounded batches. No cleanup can delete a still-required journal record or entry used by an admitted transaction. Capacity or proof exhaustion rejects work rather than silently dropping evidence.

The candidate schema currently permits only `building`, lacks durable publication/integrity/operation metadata, and does not provide these transitions. Any extension is **[A][T]**, not a migration in this task.

### 2.2 Snapshot, journal and generation

**[P]** Register and commit a fenced lease before acquiring the build snapshot; verify its registration XID is visible in that snapshot. Keep retention protection continuously from registration through the last admitted use, including the build-to-protection interval. Store the exact `pg_snapshot`, database identity, lease/fence, incarnation, authority revision and query identity; reject a missing or mismatched component. Late-committing transactions active at snapshot time must remain detectable.

Each protected source statement's enforced trigger acquires the fixed open gate in **shared** mode and validates its epoch. In the **same source transaction**, it inserts a journal event containing the source XID and protected gate generation. The shared lock persists to commit/rollback; the source effect and event commit together. Event identity allocation order is not commit order. A rolled-back savepoint must roll back its effects and event; a subsequent protected mutation must participate again. Prepared transactions retain relevant locks until resolved.

The **gate generation** is a lifecycle fence: a protected value changed on close/reopen or incarnation transitions, recorded in both candidate and events. It is not incremented for every ordinary source write and is not a freshness counter. Every writer participates by taking/checking/stamping the current generation. Relevant source changes are detected by the retained journal plus the build snapshot; comparing only the generation cannot detect a normal write.

An alternative transactionally incremented global data version can detect covered changes if read and updated under a correctly designed atomic protocol, but a single updated row serializes all relevant writers. Sequence numbers are nontransactional allocation order, not reliable commit order. Sharded versions require a proven dependency map. No per-write global version is assumed in the minimum candidate. **[U][T]**

The existing [journal predicate](server/src/utils/navigationJournalRetention.js#L121) examines XIDs not visible in the original snapshot, constrained by `pg_snapshot_xmin`. Correctness depends on verified XID/snapshot, late commit, retention and prepared-transaction behavior for the entire published lifetime; prior focused tests are not a complete proof. PostgreSQL restart/restore or a changed DB identity invalidates the snapshot binding.

## 3. Candidate construction and atomic publication

### 3.1 Candidate construction and provenance

1. **[P]** A trusted worker verifies the requester and obtains an authorized typed list request. Register the lease, select the exact primary and authority binding, and commit registration. No arbitrary SQL or caller callbacks are accepted by the worker.
2. Begin a worker-owned REPEATABLE READ transaction. Run the existing snapshot guard **before** any row-lock/write that assigns an XID. Then acquire the protected gate shared, verify open state and exact incarnation/revision/generation; abort the entire transaction on a changed gate or serialization failure. The [prior gate investigation](NAVIGATION-GATE-SNAPSHOT-INVESTIGATION.md) supports this ordering only in focused experiments.
3. Use only this transaction/snapshot to read the full approved source plan and stage entries. Disallow source writes and outside connections for this build; no list helper may implicitly synchronize data. Define deterministic ordering with an immutable unique tie-breaker, canonical filters, owner, list version, `asOf` and timezone.
4. Verify contiguous ordinals, uniqueness, row count/size limits, anchor derivation and a persisted digest over the ordered immutable entries and bound metadata. Protect the exact snapshot and retention lifecycle. Seal the candidate and commit. A builder-produced digest is an integrity check, not independent proof that the list plan, scope or all inputs were correct.
5. Provenance requires a trusted worker to execute the approved query with current scope; database ownership and privileges prevent runtime/caller manipulation of staging, filters, ordinals and digest. An initial list page must be derived from this same published sequence with its own validation; independently fetched list data must not be presented as if it had this provenance. UI/list integration is outside this task.

### 3.2 Final publication transaction

**[P][T]** Proposed fixed worker command, not current code:

1. Begin a fresh **READ COMMITTED** transaction on the identified authoritative primary. Acquire the protected singleton gate `FOR UPDATE`; after it returns, validate exactly one open row and the immutable DB identity, incarnation, authority revision and gate generation. Take no source/business row locks while holding the gate.
2. In **subsequent separate SQL statements**, acquire retention coordination and lock/check the exact sealed context and lease. Confirm current authenticated owner/scope, immutable query and digest, snapshot/registration relationship, protected retention, admission-time expiry and binding. A failed or uncertain check rolls back.
3. In a **fresh statement after the gate acquisition**, inspect the retained journal for every committed relevant event not visible to the original build snapshot, including transactions active at capture. Reject `SEQUENCE_STALE` if any exists or if evidence may have been lost. The waiting gate lock and scan must not be combined in one statement: [E] that variant returned a stale statement snapshot.
4. While still holding the gate and retention protection, atomically change `SEALED -> PUBLISHED` and record the idempotent operation result in the same transaction. Commit. **Publication COMMIT is the publication linearization point.** Only after known commit may the worker report publication. A successful build, a clean query, an `UPDATE` before commit, or an ambiguous commit is not a success response.

**Conditional proof:** a covered writer that reached its trigger and holds the shared gate must commit or roll back before the publisher acquires exclusive ownership; a new journal statement then sees its committed event. A writer paused before the trigger can hold business locks but cannot complete its protected statement and commit until exclusivity ends. Covered writers arriving later also wait. Therefore no covered writer can commit between the post-lock scan and publication COMMIT. This argument fails if any relevant write bypasses the trigger, external authority changes without fencing, retention loses evidence, or validation takes an old snapshot.

**Need for coordination:** some mechanism must make validation and publication atomic relative to all relevant commits. Transactional shared-writer/exclusive-finalizer coordination is the minimum proposed mechanism for this journal design; it is not the only conceivable PostgreSQL mechanism. Isolation, a version comparison, trigger, or journal query alone does not close the check-to-commit race. Gate-row sharing avoids a mandatory per-write counter update but creates a hot lock/MultiXact and finalizers block source commits. Journal scans, long source transactions and prepared work can extend the pause. Actual latency, starvation and normal CRM impact are **[U][T]**, not presumed acceptable.

## 4. Every Previous/Next request

**[P][T]** Only a typed command containing context ID, one opaque anchor and direction is accepted; no caller-provided row IDs, ordinals, query, callback or SQL. The browser receives at most **one adjacent row**, its opaque anchor and necessary context/status metadata, never the sequence or a list of IDs.

1. Verify token signature, allowed algorithm, issuer, audience, expiry and subject against an approved verifier; mutually authenticate the CRM and worker. Authenticate the channel separately from the end user. Reject untrusted/expired identity without using stale claims as scope.
2. Begin a fresh worker-owned READ COMMITTED transaction on the current primary. Acquire exclusive gate; in later statements verify open authority/identity/epoch, obtain retention coordination and lock the protected context/lease. Immutable authority revision semantics must be synchronized with host fencing; checking a file alone cannot guarantee this.
3. In **one final decision statement after gate acquisition**, use one DB statement snapshot/time to verify: published state and exact context owner; active DB user, current role, CCM, assignment and service permissions; authoritative session/revocation state; admission-time token/context/lease validity; exact database identity, incarnation, authority revision and generation; sealed integrity and retained journal completeness; no relevant committed source event invisible in the build snapshot; canonical opaque anchor membership; and the unique target at ordinal `current +/- 1`.
4. Check the target against the same current authorization and list eligibility under the same coherent decision. Do **not** skip an inaccessible or missing target to find another: reject the sequence. Check the current anchor and target are each bound to this exact context; an opaque anchor is not an authorization credential.
5. Hold the barrier and required protection through transaction end. After a successful commit return the already determined single row and opaque target anchor. If transaction completion or authority/identity proof is uncertain, return no row and an unavailable outcome. Read-only retried requests must reauthenticate and revalidate; do not replay a previously authorized row after scope changes.

| Interleaving | Required outcome |
|---|---|
| Relevant write commits before gate acquisition | The later decision statement sees its journal event and rejects `SEQUENCE_STALE` unless the event was already visible in the original build snapshot. |
| Writer holds shared gate during acquisition | Request waits for commit/rollback, then uses a new statement snapshot. Its committed event is detected; rollback contributes no source effect/event. Prepared holders may block until resolved. |
| Writer is before its trigger, or arrives during the final decision | Covered writer cannot complete the source statement and commit while the request holds exclusive coordination. The decision uses the source state before that commit. |
| Writer commits after decision/transaction | The just-completed decision remains valid at its linearization point; it may already be stale at browser receipt. The next request detects the event and rejects. |
| Authorization, assignment or revocation changes | These are covered relevant writes and follow the same ordering. A change after the decision may precede delivery; no claim of receipt-time authorization is made. |

**Explicit outcomes:** `OK` plus exactly one row and anchor; `AT_START` / `AT_END` plus no row for a valid boundary; `SEQUENCE_STALE` for changed/missing/inaccessible adjacent data, invalid integrity or stale binding where safe to disclose; `UNAUTHENTICATED` / `FORBIDDEN` for identity or current access failure; `INVALID_CONTEXT` for malformed/unknown anchor or mismatched ownership without leaking other users' contexts; `TEMPORARY_UNAVAILABLE` for missing authority, lock timeout, lost retention evidence, DB/worker/controller outage or indeterminate operation; `UNKNOWN_OUTCOME` for ambiguous state-changing publication commit. Public error mapping must avoid leaking context or row existence. None of these are implemented.

## 5. Writer inventory and enforceable boundary

**[V][U]** The [architecture decision's table inventory](NAVIGATION-CONSISTENCY-ARCHITECTURE-DECISION.md#41-thirteen-candidate-source-tables-and-observed-mutation-families) lists all 13 candidate-trigger tables and representative writers. It is a bounded source inventory, **not** an exhaustive deployed writer/dependency inventory. Complete query-to-column, transaction-to-table and role-to-path coverage is a prerequisite; unknown writers prevent GO.

| Writer category | Repository evidence / gaps | Required enforcement |
|---|---|---|
| Application ORM paths | User/scope changes in [userController.js](server/src/controllers/userController.js), customer/vehicle writes in [customerController.js](server/src/controllers/customerController.js), allocations in [allocationController.js](server/src/controllers/allocationController.js), calls/follow-ups in [callWorkflowController.js](server/src/controllers/callWorkflowController.js), appointments in [appointmentController.js](server/src/controllers/appointmentController.js), list records in [recordsController.js](server/src/controllers/recordsController.js). | Mandatory triggers on every actual dependency, including identity/auth tables, in the same source transaction; runtime cannot opt out. |
| Raw SQL and dynamic/bulk | [creAssignmentProjection.js](server/src/utils/creAssignmentProjection.js#L85) writes a projection outside the 13 names; [importRollbackService.js](server/src/services/importRollbackService.js#L90) and [permanentImportDeletionService.js](server/src/services/permanentImportDeletionService.js#L24) use dynamic delegates; `createMany`/`updateMany` are used. | Trigger every actual relevant table/partition or deny direct writes; verify raw SQL, bulk, `ON CONFLICT` and `MERGE`. Decide whether projection and other derived data are actually read by the final list. |
| `COPY`, `TRUNCATE`, child tables | Production use is unknown; candidate trigger includes `TRUNCATE` only on listed relations. | Deny unneeded operations and direct child access, or install and verify equivalent mandatory protection. Exercise `COPY` and partition behavior explicitly; do not infer coverage from a parent trigger. |
| FK actions | [schema.prisma](server/prisma/schema.prisma#L172) contains `Cascade` and `SetNull`. | Inventory parent/child effects and verify nested trigger firing, savepoint rollback and journal atomicity using actual schema and roles. |
| Imports, deletion, recovery, reconciliation | [importController.js](server/src/controllers/importController.js), [monthlyCustomerDataController.js](server/src/controllers/monthlyCustomerDataController.js), [legacyImportReconciliationService.js](server/src/services/legacyImportReconciliationService.js), rollback/deletion services and [reconcileFreeServiceMilestones.js](server/src/utils/reconcileFreeServiceMilestones.js). | Cover every dynamic target and process credential; journal failure aborts source work. Include external import tools and retry paths. |
| Jobs, startup and scripts | [server.js](server/src/server.js#L12) can run assignment/sale-date repairs and starts a performance scheduler; [seed-benchmark.mjs](server/scripts/seed-benchmark.mjs#L492) has dynamic bulk writes. | Inventory actual schedules, startup and credentials; disable/fence restart during closure. Do not assume a scheduler is relevant or irrelevant without tracing its dependencies. |
| Maintenance, DDL, backup/restore | Schema owners and restore operators can bypass or replace triggers and revert DB state. | Isolate under host-controlled maintenance; never treat restored state as authority; reverify schema, privileges and rotate incarnation before reopen. |
| Privileged/replication/unknown | Superuser, owner, role membership, `SET ROLE`, trigger disabling, `session_replication_role`, logical apply, direct storage, extra clusters and external SQL may bypass. Actual role graph and topology are unknown. | Deny bypass to runtime identities; independently inventory/fence privileged and replication paths. Unknown paths block navigation and closure acknowledgement. |

**Mechanism comparison:** triggers can enforce admission for restricted ordinary table writers; admission functions centralize fixed logic only when invocation is mandatory; restricted non-owner roles prevent trigger/DDL/replication bypass; a controlled source-operation boundary denies direct DML and is stronger when trigger coverage cannot be established; a host-enforced source-write pause is a separate high-availability-cost alternative, not a substitute for current per-use checks after reopening. A function callable voluntarily, advisory lock alone, or source-table count proves nothing.

**Minimum conditional choice B:** existing ordinary CRM source DML may continue under restricted roles if mandatory protected triggers invoke the admission/journal function on every relevant path, gate and journal ownership are inaccessible, and host fencing covers privileged bypass. Escalate to C if this cannot be proven. Trusted actors remain schema/database owners and superusers, host root/controller, backup/restore, replication/failover operators, identity issuer/key authority, and worker code within its privileges. Their compromise or unauthorized bypass is outside this guarantee; isolation reduces but does not erase trust.

## 6. Host fencing and maintenance

**[P][H][A]** A separate privileged, durable host controller must enforce all writer/worker paths, not just publish an authority file. A single host needs a supervisor that inhibits restart and restricts both sockets and network access, plus independent DB-session verification. Multi-host/HA requires an external non-rollbackable coordinator and enforceable fencing/STONITH or equivalent for every writer-capable node and promotion path. Actual topology, controller and isolation are **[U]**.

1. **Close request:** persist an externally protected close request; stop/inhibit CRM ingress, workers, schedulers, imports, maintenance sessions, replicas and alternate connection/promotion paths. Closed/unavailable authority fails new operations, but is not yet a closure acknowledgement.
2. **Inventory/drain:** account for every instance and session using cluster/database identity and backend PID **plus backend start** and independently authenticated owner. Treat unknown sessions as relevant; drain or terminate and verify server-side transaction end. A worker crash or process exit alone does not prove its backend ended or its commit outcome.
3. **DB closure:** a controller-only transaction obtains the gate exclusive, waits for admitted holders, sets `closed` and commits. This does not prove that a transaction paused before its trigger, a privileged writer or an unknown session has ended.
4. **Prepared work:** enumerate and resolve `pg_prepared_xacts` in every participating database under an approved policy. A timeout, disconnected client or `max_prepared_transactions=0` configuration alone does not resolve existing prepared work.
5. **Acknowledgement:** only when the external fence remains effective, exact DB identity and closed gate are verified, all relevant live/unknown/prepared transactions and worker operations are drained or terminated, and no path can reconnect or promote, durably record an authenticated closure acknowledgement for that epoch. This record is the **closure linearization point**. While acknowledgement is in force, **no relevant transaction, including privileged maintenance SQL, may commit**. A file update, timeout, advisory lock or process exit alone is insufficient.
6. **Restart/restore:** keep the independent fence effective before PostgreSQL or restored instances can accept writers. Verify backend/prepared state, schema/trigger/role protections and identity; rotate a never-reused incarnation in an authority not rolled back with the database or VM. Old contexts, leases and ambiguous operations must reject. Before rotation becomes effective, drain old epoch operations; file comparisons alone do not provide this ordering.
7. **Maintenance writes/reopen:** if relevant SQL maintenance writes are necessary, explicitly end the acknowledged closure first while keeping ordinary writers/navigation fenced; perform authorized work, drain and obtain a new acknowledgement before claiming closure again. Reopen is a separately authorized, crash-recoverable sequence binding the new incarnation/revision/generation, verifying gate and fencing, then releasing host admission. Partial or unknown states remain closed.

Authority revision churn is unresolved: the existing authority contract binds work to the revision of each short-lived file replacement. A redesigned stable security epoch versus liveness heartbeat must be explicitly approved and tested; silently ignoring a changed revision is not safe.

## 7. Architecture comparison

| Choice | Correctness | Scope, performance, operations and trust |
|---|---|---|
| **A. Isolated worker, existing CRM writers** | Insufficient: current journal has no mandatory gate; no publication, complete writer coverage or host fence. Worker isolation alone cannot fix it. | Lowest change but fails contract. Existing owner, runtime and host remain trusted. |
| **B. Isolated worker, DB-enforced journal/admission/generation functions and restricted roles** | Smallest conditional design: mandatory triggers invoke fixed admission function and journal the gate generation in the source transaction; publication and use obtain exclusive coordination; host fence handles privileged bypass. No per-write global counter assumed. | Requires schema, trigger/privilege and worker changes plus host controller; ordinary writers share lock but publication/use may block them. MultiXact, journal growth, global invalidation and long/prepared transactions unmeasured. Owner/host/restore/issuer remain trusted. |
| **C. Controlled access boundary for every relevant mutation** | Deny direct DML and route every mutation through reviewed DB operations or a confined mutation service; can enforce admission if the full transactional surface and bypasses are controlled. Still needs host fence and per-use checks. | Broad refactor of imports, cascades and transaction flows; stronger interface but greater implementation/regression/operational cost. Trusted owners and privileged actors remain. |
| **D. Scheduled source-write pause** | An actually fenced, drained global pause can stabilize publication/maintenance; after reopening, each use still needs freshness and authorization validation. A schedule or app flag is not an enforced pause. | Potentially large CRM outage/latency and strong operational coordination; pending/prepared transactions and unknown hosts still require proof. |

**Recommendation:** B is the smallest plausible target for the revised contract, conditional on complete role/trigger and host proofs and acceptable benchmarks. C is required if B cannot enforce coverage. D is an approved operational trade-off, not the default or proof of browser-receipt freshness.

## 8. Failure, recovery and threat model

| Failure | Required fail-closed behavior |
|---|---|
| Journal mismatch, missing evidence, bad digest, invalid anchor, inaccessible target | No row or published success. Return stale/invalid or unavailable according to the actual failure; never skip rows or silently rebuild. |
| Gate closed, lock timeout, serialization failure, deadlock, cleanup race | Roll back fully; no success or row. Surface temporary unavailability and retry only as a fresh authorized operation when appropriate. |
| Lease/context/token expires | Admit only if valid at the defined decision time; pin required retention and context through transaction end. Subsequent requests at/after expiry reject. The source-at-commit contract uses bound `asOf`, not a claim about live wall-clock membership. |
| Authority unavailable/changes, epoch mismatch or restored DB | No row/success. Controller fences and drains; stale contexts/operations remain unusable. A successful precommit file check cannot prove the authority will not change before commit. |
| Worker crash, backend termination or lost commit response | If publication outcome is ambiguous, return `UNKNOWN_OUTCOME`. Reconcile a unique scoped operation ID/fingerprint against an atomic result record only after proving the original backend/prepared attempt ended, database identity/incarnation unchanged and retained evidence complete. Missing record alone is not permission to retry. |
| Failed current auth or revoked/deactivated user | No row; current DB-backed authorization at the decision, independent of cached JWT role/CCM. Ambiguous auth state is unavailable/denied. |
| Compromised CRM runtime | Can use identities/tokens and ordinary writer privileges it holds, and cause denial of service; existing shared HMAC signing secret can permit token minting. It must not possess worker DB/OS credentials or arbitrary worker commands. A verification-only issuer requires separate approval and does not make a compromised issuer trustworthy. |
| Compromised worker or privileged owner/controller | Worker can abuse granted operations; schema owner/superuser/host root/restore/replication authority can bypass controls. These actors are trusted and isolated/audited; this design is not protection against their compromise. |
| Split brain, promotion, restored old gate | No operation until old paths are physically fenced, identity and trigger/privilege state verified, old transactions resolved, and a fresh external incarnation installed. |

## 9. Required experiments, trade-offs and implementation sequence

**No new tests were run.** Before implementation approval:

1. **[A] Approve contract:** commit-time publication, decision-time use, admission-time expiry, fixed `asOf`/timezone or a proven live-time boundary, outcome mapping, list provenance and authorized maintenance transitions.
2. **[U][H] Complete inventory:** all query/authorization dependencies and all application, dynamic/raw, cascade, partition, `COPY`, import, job, owner, replication and external writer paths; inspect actual topology and effective grants only under separate authorization.
3. **[P][A] Specify bounded metadata and access:** immutable sealed entries/digest, atomic publication and operation records, journal generation binding, retention, protected state/lock order, exact worker column grants, trigger/function ownership and no-public-execute, token verifier/revocation, mTLS and host authority semantics.
4. **[T] Disposable real-schema tests:** demonstrate snapshot/provenance and integrity; all writer categories and bypass attempts under actual restricted test roles; separate-statement lock/scan; writes before/during/after publication and use; exact anchor, inaccessible target/no-skip and one-row output; auth/CCM/revocation changes; time and expiry boundaries; cleanup/retention, late XIDs and prepared transactions; worker/DB crashes and ambiguous commits.
5. **[T][H] Host rehearsals:** test genuine all-process and all-node fencing, unknown sessions, authority loss, restart, backup restore, failover/promotion, old-context rejection, durable acknowledgement and explicit reopen. Simulated known-session tests are not host proof.
6. **[T][A] Benchmark:** set approved CRM and navigation latency/throughput budgets; measure shared gate/MultiXact/WAL overhead, exclusive use/publication waits, long writers, deadlocks, journal retention and global stale/rebuild rate. Global per-use exclusion may make this design unusable; no acceptability claim exists.
7. **Only after passing and separate approval:** build a disconnected disabled worker/schema prototype, then independently verify; integration, production provisioning and enabling navigation require further approvals. This report does not authorize implementation.

## 10. Decision and remaining blockers

1. **Atomic publication technically enforceable?** **Conditionally yes in principle** at a database COMMIT using mandatory writer coordination, a fresh post-lock validation statement, protected retention and atomic state transition. This exact complete architecture is **not demonstrated**.
2. **Per-use validation sufficient?** **Conditionally yes** for decision-time freshness and current authorization, with complete enforcement, integrity, exact anchor/target checks and no skipped rows. It does not promise freshness at browser receipt; it is not implemented or proven.
3. **Writer enforcement without unacceptable CRM disruption?** **Unknown.** Restricted-role mandatory triggers can avoid serializing writers with one another, but exclusive publication/use pauses and high invalidation may be unacceptable. Complete inventory, deployed privilege verification and benchmarks are missing.
4. **Host fencing proven?** **No.** The required independent all-path fencing, prepared-session drain, non-rollbackable incarnation and restart/restore acknowledgement are unimplemented and untested.
5. **NO-GO blockers:** complete writer/dependency inventory and privileges; current identity/revocation and authoritative scope; atomic publication and use; retention/XID/integrity and expiry proof; host fencing/restore; ambiguous commit reconciliation; real-schema adversarial tests and accepted performance budgets.
6. **Recommendation: NO-GO for implementation.** B is a design target, not a verified architecture or authorization to change production.
