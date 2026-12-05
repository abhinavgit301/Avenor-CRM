# Atomic freshness and maintenance closure: design investigation

## Decision

**NO-GO.** A short exclusive gate-row transaction is a plausible minimum database barrier for **freshness at its commit**, provided every relevant writer is enforced to hold the matching shared gate lock and journal its source changes atomically. The test-specific version excluded covered writer commits between a separate fresh journal scan and its completion commit. This is not an implemented worker or a proof of the required host-wide guarantees.

The experiments also found a critical PostgreSQL-specific failure: **combining acquisition of a waiting gate lock and the journal scan in one READ COMMITTED statement can scan the old statement snapshot and commit stale completion**. The scan must be a **subsequent SQL statement after the exclusive lock has returned**, not merely another CTE or subquery.

Further failed requirements include an uncovered writer committing under the exclusive gate, authority loss after the last file check but before DB commit, expiry between check and commit, and old context acceptance without incarnation rotation. Even with a correct database commit-time barrier, a new writer can commit after that commit but before a response is sent. The required meaning of a “successful” response and subsequent invalidation must therefore be specified and enforced; a DB commit is not a permanent freshness certificate.

## 1. Verified existing evidence

| Component | Current source behavior |
|---|---|
| [Snapshot guard](server/src/utils/navigationJournalRetention.js#L78) | Sets a local source-write flag, requires REPEATABLE READ and no previously assigned XID, and returns `pg_current_snapshot()`. It does not detect other transactions' commits. |
| [Builder and staging](server/src/utils/navigationContextStaging.js#L144) | The REPEATABLE READ builder captures, uses builder/context locks and writes staging and `builtAt`; it exposes the transaction client to its callback. The candidate context schema permits only `state='building'`. There is no atomic success marker, publication or lookup. |
| [Snapshot lifecycle](server/src/utils/navigationJournalRetention.js#L144) | Staging commits before separate READ COMMITTED protection and inspection transactions. Inspection is a point-in-time query and does not prevent a writer from committing afterward. |
| [Journal and trigger](server/prisma/migrations/20261202000000_navigation_change_journal/migration.sql#L68) | Candidate statement triggers record `pg_current_xact_id()` in the source transaction, but have **no admission lock**. Thirteen source tables are named; exhaustive deployed writer/trigger coverage and privileges are unverified. |
| [Leases and cleanup](server/src/utils/navigationJournalRetention.js#L42) | Registration, protection, inspection and cleanup take an exclusive transaction-scoped advisory retention lock. Registration XID must be visible in the build snapshot; cleanup preserves entries still needed by leases. This advisory lock does not coordinate source writers or maintenance. |
| [Authority wrapper](server/src/utils/navigationJournalRetention.js#L11) | Authority file checks occur before, inside and after the database transaction; no file/DB atomic commit or host drain exists. |
| [Prisma and tests](server/src/config/prisma.js#L27) | The wrapper supplies an interactive transaction client. Existing integration tests demonstrate [raw transaction-control escape](server/tests/navigationJournalRetention.integration.test.js#L431), [late commits and retention](server/tests/navigationJournalRetention.integration.test.js#L155), [prepared XIDs](server/tests/navigationJournalRetention.integration.test.js#L957) and [authority commit race](server/tests/navigationJournalRetention.integration.test.js#L1089). |
| [Prior safety report](SNAPSHOT-FIRST-SAFETY-PROOF.md) | The actual build helper returned success after an in-flight writer committed following a clean scan. The latest investigation independently inspected the source and produced new experiments below. |

No actual gate-row implementation exists in the working tree; [the existing design](ISOLATED-NAVIGATION-WORKER-DESIGN-REVISION.md#L45) is proposed only. The [release workflow](.github/workflows/deploy.yml#L226) still excludes the candidate migration.

## 2. Recommended minimum candidate protocol

This is a **design**, not authorization to implement, deploy, publish or enable navigation. It retains the existing journal, leases and snapshot guard; it does not introduce another journal, queue or database.

### 2.1 Enforced writer and builder admission

1. A protected singleton gate has fixed identity, `open`/`closed`, generation, database identity and incarnation/revision binding. Deletion, replacement, updates and reopening are restricted to the controller/owner. Missing or inconsistent state fails closed.
2. Every relevant source write, including cascading, bulk, direct partition, external and privileged paths, must be covered by an enforceable trigger/admission mechanism. The trigger takes the same row `FOR SHARE`, verifies `open` and binding, then appends the journal XID in the **source transaction**. Its shared lock remains until commit/rollback. The runtime cannot disable/replace/bypass the trigger or perform unjournaled relevant writes. This is a prerequisite, **not an established property** of the current deployment.
3. Register a retention lease and commit its registration before building. Begin one confined worker-owned REPEATABLE READ transaction. Acquire the MVCC snapshot and run the existing no-XID guard **before** the gate row lock. Take the gate `FOR SHARE`, check `open`/binding, then read the source and stage under that snapshot. Hold the gate through staging commit. A gate update after the snapshot causes an old RR locking read to fail `40001`; roll back completely.
4. Persist the original snapshot, exact lease/context binding and stage integrity metadata. A stage commit is **not** build success. Protect the snapshot through the existing retention mechanism; lease failure, expiry or binding mismatch fails closed. All later worker transactions, cleanup and release must participate in the agreed gate/retention/context lock order.

### 2.2 Atomic database finalization

Use a **new, worker-owned READ COMMITTED transaction**, never the old RR build snapshot:

1. `BEGIN ISOLATION LEVEL READ COMMITTED`.
2. By fixed primary key, `SELECT ... FOR UPDATE` the gate. Wait for all admitted shared-lock holders. Validate exactly one `open` row and the database/incarnation/revision/generation. Do **not** acquire source/business locks while holding the gate.
3. In a **separate SQL statement after step 2 has returned**, acquire the existing exclusive transaction-scoped retention advisory lock. In a subsequent statement, lock and verify the exact lease/context, registration visibility, snapshot equality, lifecycle, integrity and authorization/binding requirements. Any failure rolls back; unknown commit outcome is reconciled, not blindly retried.
4. In another **new READ COMMITTED statement**, query the journal for a committed event whose XID is not visible in the original snapshot, using the existing `pg_snapshot_xmin`/`pg_visible_in_snapshot` predicate. Reject and roll back if one exists. The new statement snapshot must be acquired **after** the exclusive gate was obtained.
5. If the check is clean and all prerequisites are valid, record a durable, fenced **validated build completion** in the same DB transaction and commit while holding the gate and retention coordination. **The successful database `COMMIT` is the proposed build-success linearization point.** A staged `builtAt`, `UPDATE` execution, clean SELECT, application callback or response is not that point.

The current candidate schema has no validated state and its `state` check permits only `building`; it would need a narrowly scoped, separately approved schema extension and idempotent reconciliation metadata. The test's `test_build.state='completed'` is only a disposable marker, not a production schema or publication API.

**Conditional ordering argument:** a covered writer that reached its trigger and holds G shared must commit/rollback before the finalizer obtains G exclusive. Because the scan is a later READ COMMITTED statement, its statement snapshot sees any such committed journal event that the build snapshot missed. A covered writer which has not yet reached its trigger may already hold business-row locks, but it cannot finish that protected statement and commit while G is exclusive. New covered writers also wait. Thus no covered source transaction can commit between the final scan and the finalizer's commit. Rollback releases the exclusive lock without recording success.

The argument requires complete and immutable trigger enforcement, source/journal atomicity, correct retention, a confined transaction and no privileged bypass. It does **not** follow from locks alone. It does not make the sequence fresh forever: once G is released, another writer can commit. A later successful response may already be stale, as reproduced. Define and approve the response/use contract and enforce invalidation or current freshness at use; no lookup or publication is implemented here.

**Lease expiry is unresolved:** the existing code checks wall-clock expiry in SQL. An expiry deadline can pass between that check and commit even while rows are locked. The test reproduced a completed marker with an expired lease. A design must explicitly specify a transactionally pinned lifecycle or reject/handle expired results on use; a precommit time check alone cannot prove “unexpired at commit.” Changing lease semantics requires separate review and tests.

### 2.3 Exact synthetic SQL used for the barrier

These are illustrative test-only statements; full exact SQL and ordering are in the trace below. `test_*` objects are **not** application objects.

```sql
-- Builder: actual repository guard runs before the row lock.
BEGIN ISOLATION LEVEL REPEATABLE READ;
-- captureNavigationJournalSnapshot executes its current guard SQL here.
SELECT state,incarnation,revision,generation
FROM public.test_gate WHERE id=1 FOR SHARE;
-- Stage synthetic snapshot and count in this transaction, then COMMIT.

-- Finalizer: each SELECT below is a separate SQL statement.
BEGIN ISOLATION LEVEL READ COMMITTED;
SELECT state,incarnation,revision,generation
FROM public.test_gate WHERE id=1 FOR UPDATE;
SELECT pg_advisory_xact_lock(hashtextextended('navigation-journal-retention', 0));
SELECT EXISTS (
  SELECT 1 FROM public.test_journal j
  WHERE j.xid >= pg_snapshot_xmin($1::pg_snapshot)
    AND NOT pg_visible_in_snapshot(j.xid,$1::pg_snapshot)
) AS stale;
UPDATE public.test_build SET state='completed'
WHERE id=$1 AND state='building';
COMMIT;
```

In the experiment, the finalizer also checks its synthetic lease/context binding before the scan. The real design must additionally validate all authorization, ownership, digest, fencing and lifecycle requirements; those were not simulated. The retention lock is acquired **after** the gate. No production lock names or grants were changed.

## 3. Maintenance closure and reopening

The host and DB must cooperate; neither a file update, timeout, process exit nor advisory lock by itself constitutes acknowledgement.

1. **Request:** an independently trusted host controller publishes and verifies closed external authority, blocks new worker commands, CRM ingress/schedulers/imports and all identified writer/maintenance/replication entry paths, and prevents their restart/reconnection. Authority loss initiates this fail-closed procedure; it does not instantly close the DB gate.
2. **Inventory and drain:** enumerate all relevant processes, pools and DB sessions using trusted process identity and database identity, backend PID **plus backend start time**, role and ownership. Unknown sessions are treated as relevant until classified and fenced. Drain or terminate stuck sessions and verify backend termination/rollback, not just process exit.
3. **Exclusive DB closure:** a short READ COMMITTED controller transaction locks G `FOR UPDATE`, waits for covered shared holders and commits `closed`. This waits for an exclusive finalizer as well. A writer still paused before its trigger may not hold G: close can commit while that session is active, so do not acknowledge yet.
4. **Prepared transactions:** inspect `pg_prepared_xacts` across relevant databases and resolve each through an approved owner policy. A prepared writer can hold the gate without an active client session. `max_prepared_transactions=0` is an optional separately approved policy only after verifying no incompatible workload or existing prepared transaction; a setting alone is not proof.
5. **Acknowledgement:** only after the external barrier remains effective, DB gate is verifiably closed on the identified database, all relevant live **and prepared** transactions, unknown sessions and pending worker responses have been drained or terminated, and no new path can reconnect, the trusted controller durably records an authenticated closure acknowledgement for this epoch. That record is the **proposed closure-acknowledgement linearization point**. Its implementation, durability and host-wide enforcement have not been tested or supplied. Ordinary pre-trigger, disabled-trigger, privileged or external writers must not remain able to commit.
6. **Restart/restore:** keep host ingress and workers fenced independently of PostgreSQL state. DB locks vanish on restart; restore can revert G to `open`, revive old leases/contexts and roll back a DB epoch. Force/verify closed on the correct database, verify triggers, grants, sessions, prepared transactions and recovery, and rotate a never-reused **external** incarnation not restored from the backup.
7. **Reopen:** explicitly provision the new binding/generation, invalidate all prior contexts/leases and ambiguous attempts, verify host and DB state, then commit the DB open transition and publish an authenticated open authority in a defined crash-recoverable sequence. Any mismatch, failed verification or ambiguous partial step remains closed. The actual ordering, durable ack and restart recovery controller remain unimplemented.

The guarantee “no previously admitted relevant transaction can commit after acknowledged closure” is conditional on the actual inventory, privileges, isolation and drain remaining effective throughout maintenance. The synthetic closed-row test is not a host acknowledgement.

## 4. Alternative comparison

| Alternative | Freshness and closure | XID, contention, failure and enforcement |
|---|---|---|
| **Gate row shared for writers/builders; exclusive for finalization and closure** | Recommended candidate: short exclusive finalization plus a **later** fresh journal statement and atomic completion commit. Controller exclusive update drains covered holders; host handles pre-trigger and unknown sessions. | Capture snapshot before builder `FOR SHARE` so the XID guard passes. Open writes share the gate, but finalizations serialize briefly and may stall writers; hot tuple/MultiXact and deadlocks require measurement. Requires protected trigger coverage; locks disappear on restart and restore can revert state. |
| **Transaction advisory shared/exclusive** | Can implement the same mutual exclusion only if every writer and finalizer is forced to participate and state is checked correctly. No durable closed state remains when an exclusive transaction ends. | Advisory calls do not assign an XID in prior tests, but an RR transaction waiting for one can retain an old snapshot and read stale open state. Raw transaction control and unrestricted clients escape; role/trigger and host controls remain necessary. Lock keys and DB identity require rigorous scoping. |
| **Gate plus advisory admission locks** | Could use a second shared/exclusive lock and persistent gate state, but does not independently establish mandatory participation, fresh snapshots or host drain. | Adds namespaces, lock-order cycles and overhead; gate-first still assigns a builder XID. No demonstrated need for duplicate admission locks. The **existing retention advisory lock** is still required for lease/cleanup coordination, not a second admission barrier. |
| **Security-definer admission functions** | Can centralize fixed-row state checks and locks, but only if every relevant source path is forced through them, they execute inside the actual source transaction and privilege/ownership controls prevent bypass. | Not a substitute for transaction confinement, trigger/role coverage or host isolation. Functions and search paths need review and disposable privilege tests. Stored functions cannot atomically read or control the external authority file. |
| **Serializable isolation alone** | SSI may abort transactions, but is not a host admission/drain fence; a transaction not participating or a privileged bypass is outside its proof. | Current guard rejects SERIALIZABLE; independent source transactions and external authority are not automatically certified. Retries, aborts and potential predicate-lock overhead need testing. |
| **Journal generation/version counter** | A transactional version compared at finalization could support invalidation, but cannot alone prevent a writer from committing after the comparison or supply durable host closure. Snapshot and retention still matter. | One globally updated counter can serialize all ordinary source writers; nontransactional sequence values or journal IDs do not reliably reflect commit order. Sharding needs a proven exhaustive dependency map. No extra counter is recommended here. |

## 5. Disposable PostgreSQL 18.6 tests and results

A unique container from local image `postgres:18.6` (`sha256:e3d24f6906d0760bf4da0dae872415391ededefad23fd471c47dc53b0ddf3c42`) was checked for version `180006`, unique cluster/database, loopback host binding and its container network address. No production/shared database, candidate migration, role or grant was touched. Test-only tables and triggers were created inside the disposable database, then the container and authority file were removed. The actual snapshot guard and authority reader were imported; synthetic stage/finalizer/trigger logic used node-postgres, a privileged disposable role and synthetic data.

The [experiment harness](<C:/Users/vasud/.copilot/session-state/9edd45f7-d22d-4a64-be72-111dd4502ea0/files/atomic-finalization-experiment.mjs>) contains all exact setup, SQL, orchestration and assertions. The [JSONL trace](<C:/Users/vasud/.copilot/session-state/9edd45f7-d22d-4a64-be72-111dd4502ea0/files/atomic-finalization-trace.jsonl>) records each statement, bind parameters, result/error and event order. **22 experiments: 15 asserted expected behavior; 7 reproduced failed safety requirements or unsafe variants.** The seven are explicitly **FAIL**, even though their counterexample assertions executed successfully.

| Scenario | Expected safety property and actual assertion | Result |
|---|---|---|
| Writer commits immediately before final validation | Writer commits after B's snapshot. F locks G exclusively, then the fresh later statement sees the event; synthetic stage remains `building`. | **PASS**, covered synthetic writer. |
| Writer commits while F waits for G | W holds G shared after its trigger; F is observed blocked. W commits, F acquires G, and a separate statement sees `stale=true`; no completion. | **PASS**, covered synthetic writer. |
| **Single waiting statement** | A materialized `FOR UPDATE` CTE plus journal `EXISTS` in the same READ COMMITTED statement begins while W holds G. W commits while it waits; the statement returns `stale=false`, a fresh observer returns `true`, and the intentionally unsafe synthetic finalizer commits `completed`. | **FAIL: stale-at-commit completion possible** with this variant. Never combine lock and scan into the waiting statement. |
| Writer attempts immediately after clean scan | W's insert blocks in its trigger while F holds G exclusive. `completed` is not externally visible before F commits; after F commit W proceeds and commits; later inspection is stale. | **PASS** for no covered commit between scan and **DB completion commit**; not for continuing freshness. |
| Response after correct DB completion | After F cleanly commits `completed`, W commits a source insert before a test-only simulated success response; a fresh scan is stale. No real response or publication exists. | **FAIL** for fresh-at-response semantics; DB commit LP itself was before W. |
| Uncovered writer during exclusive finalization | With F holding G and a clean scan, a deliberately untriggered synthetic source insert commits; F then commits `completed` and journal inspection stays clean. | **FAIL** if an uncovered relevant path exists. This is a synthetic bypass demonstration, not proof of a deployed bypass. |
| Lease expires before completion | Lease passes finalizer's time check; finalizer marks completion, waits until `expires_at > clock_timestamp()` is false, then commits. | **FAIL** for unexpired-at-commit semantics; lock ownership alone does not stop time. |
| Closure while writer is before trigger | W waits in a test-only BEFORE trigger. G closes while W's backend is still active; after release, its covered AFTER trigger rejects with `23514`, transaction rolls back and no event/source row remains. | **PASS** for the gated statement; DB close alone cannot acknowledge a complete drain. |
| Closure while writer is after trigger | C waits for W's shared gate lock; W commits source and journal before C closes; a subsequent covered write fails `23514`. | **PASS** in this synthetic schedule. |
| Simulated acknowledgement | After the covered writer commits, test checks G closed, no prepared transactions and four **known test sessions** not active/in-transaction, records a synthetic test event, then asserts two covered writes fail. | **PASS only for these known synthetic sessions**. No real host isolation, unknown-session fencing or durable acknowledgement was implemented. |
| Uncovered writer after gate close | A deliberately untriggered writer starts, C closes G, then W commits its source row with no journal. | **FAIL** for treating DB closed state alone as a closure guarantee. No host acknowledgement was actually issued. |
| Two builders and two writers | Both actual RR guards pass, both builders take G shared, both covered writers commit concurrently with them; the builders retain old snapshots and an observer detects both changes. | **PASS** for compatibility/concurrency in this small synthetic schedule; not a throughput benchmark. |
| Two finalizers and two writers | Both writers hold G shared; both finalizers wait. After writers commit, the finalizers serialize on exclusive G and both fresh scans detect changes; neither completes. | **PASS** for this interleaving. |
| Worker crash before commit | A separately spawned test process holds exclusive G and writes uncommitted `completed`; it is killed. Observer verifies exact backend PID/start disappears, marker rolls back and G can be acquired. | **PASS** for this crash schedule, not all commit outcomes. |
| Worker dies after commit | A test process commits a marker and is then killed before any real caller response; marker persists. The helper is deliberately minimal and does not establish freshness. | **PASS** for demonstrating process death does not imply rollback. Lost/ambiguous commit requires reconciliation. |
| Prepared transaction | A prepared covered writer blocks F until `COMMIT PREPARED`, after which a fresh scan detects the change. A second prepared writer blocks C until `ROLLBACK PREPARED`; no source row remains. | **PASS** for the synthetic prepared holders. Prepared-transaction policy remains unprovisioned. |
| Authority unavailable before last check | The actual authority reader rejects after the file is removed; F rolls back its marker. | **PASS** for this ordering. |
| Authority lost after last check | Actual `requireUnchangedNavigationAuthority` passes, then the authority file is removed before F commits. DB `completed` persists; the later actual file check rejects. | **FAIL** for “no completion commit while authority is unavailable.” A later rejected response does not undo the DB commit; external and DB state are not atomic. |
| Reopen with rotation | Synthetic gate is closed then reopened with new incarnation/revision. The old context and lease do not match the new binding, so no finalization occurs. | **PASS** for binding rejection only; no real restore/host rotation was tested. |
| Reopen without rotation | Synthetic gate is closed and reopened with the same incarnation/revision. The old lease/context passes the test finalizer and commits `completed`. | **FAIL** for rejecting old contexts without a correctly enforced epoch/rotation policy. |
| PostgreSQL restart while closed | Same disposable cluster is restarted after sessions are disconnected. The gate remains closed, a covered write fails `23514`, and the old staged marker is still `building`. | **PASS** for this simple restart only; no live-holder crash, restore, host fencing or incarnation rotation was tested. |

### Critical single-statement counterexample SQL

W inserts but holds its transaction open. F starts this **one** statement while W holds G shared:

```sql
WITH locked_gate AS MATERIALIZED (
  SELECT state FROM public.test_gate WHERE id=1 FOR UPDATE
)
SELECT locked_gate.state, EXISTS (
  SELECT 1 FROM public.test_journal j
  WHERE j.xid >= pg_snapshot_xmin($1::pg_snapshot)
    AND NOT pg_visible_in_snapshot(j.xid,$1::pg_snapshot)
) AS stale FROM locked_gate;
```

Observer confirms F waits for W. W commits; F obtains the row lock, but the statement's snapshot was established before the wait and its journal subquery returns `false`. The planner may also evaluate an independent subquery before the lock is acquired; the test does not claim to distinguish that execution order. A separate observer's new statement sees `true`; F's intentionally unsafe test marker commits. The corrected candidate separates gate acquisition from freshness inspection and checks the latter only after the former has returned.

## 6. Deadlock, performance and unresolved risks

- Normal source transactions already hold business/table locks before an AFTER statement trigger reaches G. Finalizer/controller must not hold G while requesting source-row locks. The [prior disposable deadlock test](SNAPSHOT-FIRST-SAFETY-PROOF.md#6-lock-ordering-deadlock-and-performance) deliberately reversed that order and observed `40P01`; real paths require a complete lock-order audit, bounded timeouts, rollback and error handling.
- All normal covered writers share G while open, but one exclusive finalization briefly blocks new participating commits and waits for existing ones. Long-running writers, prepared transactions, a large journal scan, lock queues and many builders may make the interval long. A hot row, MultiXact and WAL costs are unmeasured; no claim of acceptable CRM latency or absence of starvation is justified.
- Finalizer lock order must be gate exclusive, then retention advisory, then lease/context and any other navigation locks. Every cleanup, release, builder and controller path must use a compatible order. Acquiring retention/context first while another transaction holds G and waits on those objects can deadlock.
- Actual writer inventory, trigger privileges, cascades/partition/COPY behavior, schema ownership, external writers, backup/restore control, durable host authority, all-process drain and deployment role permissions remain unverified. No host-level closure was demonstrated.
- Snapshot-to-lease retention, XID wraparound/type semantics, lease expiry, authorization/provenance, digest persistence and unknown commit reconciliation need end-to-end tests in the eventual isolated worker. The experimental candidate's staging metadata alone is not a publication mechanism.
- External authority loss/revision and DB commit are separate failure domains. The demonstrated check-to-commit gap needs a defined durable fencing and reconciliation contract. A final postcommit authority check can suppress a response but cannot roll back a committed marker.
- An unexpired and fresh-at-DB-commit result can become stale before the response or next lookup. Clarify the requested guarantee and the permissible linearization point; if response-time/current-use freshness is required, the DB barrier alone is insufficient.

**Final decision: NO-GO.** The exact original race is closed only at the tested, synthetic **database commit point** for covered writers with a separate post-lock scan. It remains unresolved end-to-end because real writer enforcement, authority/expiry fencing, fresh response/use semantics and host-wide closure acknowledgement have not been demonstrated.
