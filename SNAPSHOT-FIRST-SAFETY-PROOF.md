# Snapshot-first admission: safety investigation

## Decision

**NO-GO.** Snapshot-first gate locking is compatible with the existing repeatable-read XID guard in the tested schedules, and the gate rejects an old snapshot after a committed close/reopen. It does **not** by itself establish an atomic fresh-build outcome or a host-level closure acknowledgement.

The precise reproduced freshness race is: a source writer has an uncommitted journal event; the builder's separate READ COMMITTED journal inspection returns `false`; the writer commits before the inspection transaction finishes and before the actual build helper returns; the helper returns success for the old snapshot. A subsequent inspection returns `true`. Both the writer and the test-gated inspection held compatible shared gate locks. This is a successful building-state result, **not an actual publication**: publication and lookup do not exist. A contract explicitly allowing freshness at the earlier inspection snapshot could linearize there, but current code does not establish a fresh-at-completion guarantee or a complete publication contract.

Separately, no existing code implements the proposed gate, confined worker, host-wide drain or durable acknowledgement. An authority revision can change between the precommit file check and the database commit; the postcommit check rejects the result, but staged state can already be committed.

## 1. Repository facts, independently inspected

| Location | Actual behavior and isolation |
|---|---|
| [captureNavigationJournalSnapshot](server/src/utils/navigationJournalRetention.js#L78) | In one SQL statement sets `navigation.source_write_prohibited` locally, reads `pg_current_xact_id_if_assigned()` and `pg_current_snapshot()`, and requires `repeatable read` and no assigned XID. It is an own-transaction guard, **not** a detector of concurrent commits. |
| [readNavigationJournalSnapshot](server/src/utils/navigationJournalRetention.js#L144) | The builder uses REPEATABLE READ; its initial lease `SELECT` normally acquires the MVCC snapshot before capture. The transaction and callback finish first; protection and journal inspection then run in **separate READ COMMITTED transactions**. |
| [registerNavigationJournalLease](server/src/utils/navigationJournalRetention.js#L49), [protectNavigationJournalSnapshot](server/src/utils/navigationJournalRetention.js#L96), [inspectNavigationJournal](server/src/utils/navigationJournalRetention.js#L121) | Registration records `pg_current_xact_id()` under an exclusive transaction advisory retention lock. Protection requires `pg_visible_in_snapshot(registrationXid, snapshot)`. Inspection under the same retention lock asks whether a **committed visible journal row** satisfies `transactionId >= pg_snapshot_xmin(snapshot) AND NOT pg_visible_in_snapshot(transactionId, snapshot)`. |
| [cleanupNavigationJournal](server/src/utils/navigationJournalRetention.js#L190) | Uses the same retention lock. Its journal deletion keeps rows if any lease has a null snapshot or cannot see the event's XID. Source writers do **not** acquire that retention lock. Lease expiration, fencing and cleanup remain part of the proof. |
| [buildNavigationContext](server/src/utils/navigationContextStaging.js#L144) | After capture it uses try-advisory builder/owner locks and `FOR UPDATE OF c SKIP LOCKED`, stages entries and saves `buildSnapshot`/`builtAt` in the RR transaction. That transaction may commit even if later inspection reports stale. It exposes a transaction client to its callback. |
| [candidate journal trigger](server/prisma/migrations/20261202000000_navigation_change_journal/migration.sql#L68) | The statement-level SECURITY DEFINER trigger rejects the local guard and inserts `pg_current_xact_id()` into the journal in the source transaction. It does **not** lock a gate or check an incarnation. The migration names 13 trigger tables; deployed writer/trigger coverage and privileges remain unverified. |
| [authority wrapper](server/src/utils/navigationJournalRetention.js#L11), [authority reader](server/src/utils/navigationAuthority.js#L83) | File authority is read before the transaction, checked inside before commit and checked again after commit. This does not atomically bind file state to DB commit or host drain. |
| [Prisma transaction wrapper](server/src/config/prisma.js#L27), [existing PostgreSQL tests](server/tests/navigationJournalRetention.integration.test.js#L103) | Actual callbacks receive transaction clients. Existing tests include [raw commit escape](server/tests/navigationJournalRetention.integration.test.js#L431), [late commits and retention](server/tests/navigationJournalRetention.integration.test.js#L155), [prepared XIDs](server/tests/navigationJournalRetention.integration.test.js#L957) and [authority commit race](server/tests/navigationJournalRetention.integration.test.js#L1089). They do not implement a gate. |
| [prior investigation](NAVIGATION-GATE-SNAPSHOT-INVESTIGATION.md) | Gate-first `FOR SHARE` assigned an XID and caused the actual guard to reject. The report's capture-first result was preliminary; this report adds the schedules below and does not rely on that report as proof. |

There is **no repository gate-row locking or gate state transition implementation to inspect**. The design is in [the worker revision](ISOLATED-NAVIGATION-WORKER-DESIGN-REVISION.md#L45); `proof_gate` below is strictly test instrumentation. The candidate migration remains on the [release exclusion list](.github/workflows/deploy.yml#L226).

## 2. Exact candidate ordering and its limits

This is a proposed ordering for investigation, **not implemented code**:

1. Register the lease in a controlled READ COMMITTED transaction, protected against concurrent retention cleanup. Its committed registration XID must be visible in the builder snapshot.
2. Begin a worker-owned **REPEATABLE READ** transaction. The first snapshot-taking query establishes the snapshot. Run the existing guard before any XID-assigning lock or write; capture its snapshot and `transactionIdAssigned=false`. The current initial lease query can be the snapshot-taking query, but it does not authorize or expose a result.
3. In the **same transaction**, run the fixed-key gate `SELECT ... FOR SHARE`. Require exactly one row with `open`, the expected incarnation, revision and generation, and independently verify the intended external binding. Missing, mismatched, closed, timeout or `40001` means rollback; do not expose data or stage anything first. A plain SELECT of the gate is not admission. Hold the row lock until transaction end.
4. Read the source and build/stage only under that unchanged snapshot and while holding the gate. Deny source writes through a genuinely confined worker and enforced privileges; the settable guard is not by itself a security boundary. Do not silently retry a serialization failure inside the old transaction.
5. After the build transaction commits, protect its snapshot under the retention lock and inspect from a **fresh READ COMMITTED snapshot**, with admission/fencing for each helper transaction. Do not try to validate freshness by querying the journal inside the old RR snapshot: events committed after that snapshot are invisible there.
6. Reject on detected change, expiry, authorization or binding failure. A clean inspection certifies, at most, the absence of matching **committed and visible** journal events at that inspection statement's snapshot, conditional on complete journaling and retention. It does not exclude a later commit by an already-active writer.
7. Do not describe the result as fresh at completion or publishable until an independently approved atomic finalization/freshness contract, authorization and closure fence are implemented and tested. If the desired contract permits freshness at the inspection instant, document that exact semantics and handle subsequent invalidation at use; that is not proven here.

The numbered user ordering cannot simply be placed in one existing RR transaction: its step 7 would read the old snapshot. The current implementation instead commits staging before fresh inspection, creating cross-transaction lifecycle and response windows. A future separate READ COMMITTED exclusive-gate finalization could be investigated, but it would temporarily block protected writers, introduce lock-order/availability tradeoffs, still need post-finalization invalidation at lookup, and is **not implemented or approved**.

### Isolation and gate visibility

| Level | Actual guard | Locking read after snapshot and committed gate update | Consequence |
|---|---|---|---|
| READ COMMITTED | Rejects: isolation is not `repeatable read`. | A later `FOR SHARE` statement sees the committed `closed` row. Each statement can get a different snapshot. | Not a stable builder sequence using the current guard. |
| REPEATABLE READ | Passes if no XID is assigned at capture. | `FOR SHARE` against a row changed since the fixed snapshot fails `40001`; it does not refresh the source or journal snapshot. | Capture-first is viable for admission, subject to all listed assumptions; full rollback on `40001`. |
| SERIALIZABLE | Rejects even without an XID: the guard explicitly requires `repeatable read`. | In the tested old-snapshot schedule the lock failed `40001`. | Not supported by the current guard; SSI failures and a hypothetical changed guard need separate proof. |

The XID guard cannot detect another transaction's later commit. Gate locking detects an incompatible **gate-row update**, not unrelated source commits. A waiting row lock does not make the builder's previous RR source reads or its captured snapshot current.

## 3. Disposable experiments and SQL

On 2026-12-03, a newly named and uniquely tagged container used the locally present `postgres:18.6` image `sha256:e3d24f6906d0760bf4da0dae872415391ededefad23fd471c47dc53b0ddf3c42`. The test asserted `server_version_num=180006`, a unique cluster name and database, loopback-only host mapping and the container's own address. **No candidate or other migration was applied; no roles or grants were changed.** The container and temporary authority file were removed. The test-specific schema is deliberately simplified, not a reconstruction of production constraints or privileges.

**Final run: 17/17 named experiments passed their explicit assertions.** A passing counterexample means the unsafe outcome was successfully reproduced, not that the protocol passed a safety proof. The actual snapshot, lease, inspection, cleanup and staging functions were imported and driven through a test-only node-postgres adapter; the source trigger, gate, tables and adapter gate injection were synthetic. They do not establish worker confinement, real Prisma behavior, deployed trigger coverage or host controls.

The runnable [harness](<C:/Users/vasud/.copilot/session-state/9edd45f7-d22d-4a64-be72-111dd4502ea0/files/snapshot-first-proof.mjs>) contains every setup statement, schedule and assertion. The [JSONL trace](<C:/Users/vasud/.copilot/session-state/9edd45f7-d22d-4a64-be72-111dd4502ea0/files/snapshot-first-proof-trace.jsonl>) records actual SQL, parameters, query start/result/error order, blockers and case outcomes. Its data and keys are synthetic. Initial testing of G revealed an old snapshot could fail immediately before the intended wait; the final test queues the reopen transaction **before** the builder, and asserts both waits. An earlier deadlock test using `SET id=id` did not always establish the expected row conflict; the final test updates a version column and the full suite passed twice.

### Core SQL submitted

The synthetic gate has fixed key, state, incarnation, revision and generation. Its trigger takes the row lock and journals in the source transaction:

```sql
CREATE TABLE public.proof_gate (
  id int PRIMARY KEY, state text NOT NULL, incarnation text NOT NULL,
  revision text NOT NULL, generation int NOT NULL
);
INSERT INTO public.proof_gate VALUES (1, 'open', repeat('a',64), repeat('b',64), 1);
CREATE TABLE public.proof_source (id int PRIMARY KEY, version int NOT NULL DEFAULT 0);
CREATE TABLE public.navigation_change_journal (
  "id" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "transactionId" xid8 NOT NULL, "sourceTable" text NOT NULL
);
CREATE FUNCTION public.proof_source_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE admission text;
BEGIN
  IF current_setting('navigation.source_write_prohibited', true) = 'on' THEN
    RAISE EXCEPTION 'proof snapshot source write prohibited';
  END IF;
  SELECT state INTO STRICT admission FROM public.proof_gate WHERE id=1 FOR SHARE;
  IF admission <> 'open' THEN
    RAISE EXCEPTION 'proof gate closed' USING ERRCODE='23514';
  END IF;
  INSERT INTO public.navigation_change_journal ("transactionId","sourceTable")
    VALUES (pg_current_xact_id(),'proof_source');
  RETURN NULL;
END $$;
CREATE TRIGGER proof_source_event AFTER INSERT OR UPDATE OR DELETE
ON public.proof_source FOR EACH STATEMENT EXECUTE FUNCTION public.proof_source_trigger();
```

The test also creates minimal synthetic lease, context and entry tables needed by the actual helpers; their exact DDL is in the harness and trace. The real guard's exact SQL is:

```sql
WITH source_write_guard AS MATERIALIZED (
  SELECT set_config('navigation.source_write_prohibited', 'on', true) AS value
)
SELECT current_setting('transaction_isolation') AS isolation,
  pg_current_xact_id_if_assigned() IS NOT NULL AS "transactionIdAssigned",
  pg_current_snapshot()::text AS snapshot,
  source_write_guard.value AS "sourceWriteGuard"
FROM source_write_guard;
```

```sql
-- Builder or writer admission, checked for open and expected binding:
SELECT state, incarnation, revision, generation
FROM public.proof_gate WHERE id = 1 FOR SHARE;

-- Controller close / reopen, each in its own READ COMMITTED transaction:
UPDATE public.proof_gate SET state='closed', generation=generation+1 WHERE id=1;
UPDATE public.proof_gate SET state='open', generation=generation+1 WHERE id=1;

-- Observer proves a specific wait; binds are blocker PID, waiter PID:
SELECT $1::int = ANY(pg_blocking_pids($2::int)) AS blocked;

-- Representative exact freshness predicate in the actual helper:
SELECT EXISTS (
        SELECT 1 FROM "public"."navigation_change_journal" j
        WHERE j."transactionId" >= pg_snapshot_xmin(l."snapshot")
          AND NOT pg_visible_in_snapshot(j."transactionId", l."snapshot")
      ) AS "changesObserved"
      FROM "public"."navigation_journal_leases" l
      WHERE l."id" = $1::uuid AND l."fence" = $2::uuid
        AND l."incarnation" = $3 AND l."authorityRevision" = $4
        AND l."snapshot" IS NOT NULL AND l."expiresAt" > clock_timestamp()
```

The last SQL is the actual submitted query with its exact parameter placeholders; the trace includes its transaction, retention advisory lock and values. All other actual helper queries and assertions, including the full cleanup statements, are in the trace and harness.

## 4. Concurrency matrix: expected versus observed

`B` = builder, `W` = writer, `C` = controller, `G` = gate. “Guard passes” means the **actual** RR guard returned a snapshot with no XID assigned at capture; it does not assert freshness. “Ack” is a hypothetical host-level acknowledgement; **none was implemented or asserted by the tests**. A successful fresh-inspection assertion is conditional on the synthetic trigger and lease setup. Where no builder exists, builder snapshot/XID guard is explicitly **N/A**.

| Case and expected outcome | Observed snapshot, gate, journal and guard assertions | Stale acceptance and closure acknowledgement |
|---|---|---|
| **A** B captures; W commits; B locks G. Expected: gate admits B but later fresh journal check rejects. | Guard passed. W committed source `101` and its XID event before B's successful `open` gate lock. B's fixed snapshot saw neither row nor event; fresh observer saw both and `NOT pg_visible_in_snapshot` was true. Actual protection succeeded and actual inspection returned `true`. | Expected rejection observed. B did not refresh its source snapshot. G remained open; no closure/ack. A's separate protection/inspection used the ungated helper; J tests those helpers with a synthetic gate adapter. |
| **B** B captures; C commits closed; B locks G. Expected: whole RR transaction aborts. | Guard and snapshot comparison passed; observer saw `closed` while B was still `idle in transaction`. B `FOR SHARE` failed `40001`; B rolled back. Journal count was zero. | No staged result could be accepted in the tested schedule. The closed DB row committed while B was still active, so it alone is **not** a host acknowledgement. |
| **C** W begins before closure; B captures/admitted/stages; W commits during staging. Expected: RR source stays old, later check rejects. | Actual builder with synthetic capture-then-gate adapter passed guard and observed `open`; it saw zero source and zero journal rows for W even after W committed. Fresh observer saw the event; real inspection returned `true`; build threw `NavigationJournalStaleError`. Staging had already committed as `building` with `builtAt`. | Rejection observed, not publication. No C close was requested in this schedule; G stayed open and there is no ack. The committed building-state residue must not be interpreted as a published result. |
| **D** W explicitly acquires admission and pauses before source mutation; C requests closure. Expected: C waits through W commit. | Builder snapshot/guard N/A. W's READ COMMITTED transaction saw G `open`; observer saw no source/event before mutation or commit. W saw its own source/event after mutation; observer still saw neither until W committed. C was observed blocked by W, then closed after W committed; observer saw both source and journal. | No builder to accept a sequence. Ack is invalid while W remains active; even after C commits closed, host-wide drain and verification are still unproven. |
| **E** W's trigger completed but W pauses before commit. Expected: C waits; event atomic with source commit. | Builder snapshot/guard N/A. W observed `open` G and its own event; observer saw neither source nor event before commit. C blocked on W; after W committed, C closed, and observer saw both. | No builder result. Ack cannot precede W's completion; DB close alone does not prove host-wide acknowledgement. |
| **F** Two active builders and two writers, C requests closure. Expected: shared holders coexist; C waits for the last. | Both actual guards passed before both `open` locks. Their old RR snapshots and the observer saw no writer rows/events while W1/W2 were uncommitted. C was observed blocked after each of B1 rollback, W1 commit and B2 rollback; only W2 commit released the final blocker. Observer then saw two rows/events and `closed`. | No builders accepted a result; both rolled back. C could not validly acknowledge while any holder remained; the test does not implement host isolation or acknowledgement. |
| **G** G closes and reopens while B is waiting. Expected: old RR snapshot must not accept reopened row. | Guard passed and a diagnostic nonlocking pre-admission read saw old `open` generation. C held an uncommitted close; a second transaction queued the reopen before B queued `FOR SHARE`. After C committed, observer saw `closed` while B was still blocked by the reopener. Reopen committed; B failed `40001`, rolled back; final G was `open` with generation advanced by two. Journal count remained zero. The diagnostic pre-admission read is not part of the proposed protocol. | No stale builder accepted. A real reopen while an old builder remains is **not authorized** by this test; host acknowledgement/rotation is unverified. |
| **H** Restart with G closed. Expected: same-cluster durable closed state and no new admission. | G was committed closed; all test clients were disconnected, container restarted, same cluster/version verified. A new RR guard passed, then `FOR SHARE` returned `closed`; a source insert failed `23514`, with no source row or journal event. | No builder admitted; no result accepted. This does **not** test restart with live holders, backup restore, authority rotation, or actual host acknowledgement. |
| **I** Authority revision changes with B active. Expected: no successful returned result. | Actual builder guard passed and synthetic gate saw open/old DB binding; source/journal were empty. If file revision changed inside callback, actual precommit check rejected and staging rolled back. If it changed after that check but before DB `COMMIT`, the actual postcommit check rejected, yet `builtAt` and one staging row persisted. | No success was returned in either asserted schedule; committed residue exists in the second. The DB gate remained open; no host closure or ack was tested. The check is not atomic with DB commit or response exposure. |
| **J** Cleanup races validation with W active. Expected: retained late event is detected, not deleted. | Actual guard passed and G was `open`; B's RR source/journal excluded W's uncommitted row/event. Protection, cleanup and inspection used the test-gated helper adapter. Cleanup and inspection were both observed active at the retention advisory lock; W committed before its release. Cleanup returned zero deletions; actual inspection returned `true`, and observer found W's journal event. | Rejection condition observed; no result accepted. G remained open; no closure/ack. This schedule does not cover every expiry, crash, prepared transaction or unverified writer. |

### The unresolved acceptance race, exact schedule

1. W `BEGIN`; assigns XID and `INSERT INTO public.proof_source VALUES (1101)`. Its synthetic statement trigger locks `G FOR SHARE` and inserts the event, but W does not commit.
2. Actual `buildNavigationContext` begins RR, runs the actual guard, and the test adapter obtains G `FOR SHARE`. The builder sees neither W's source row nor its event; it stages a synthetic entry and commits building-state staging. Separate protection and inspection transactions each also acquire G `FOR SHARE` in the adapter.
3. The actual inspection's quoted SELECT returns `changesObserved=false`; an observer confirms W's event is not committed. **Before that inspection transaction commits**, the adapter commits W. The observer now sees W's event, while the inspection still holds its shared gate lock.
4. Inspection commits and the actual build helper returns `value='accepted'`. A fresh actual inspection subsequently returns `true`; the committed source row exists and was absent from B's snapshot.

All four assertions are in the final trace. This is not a failure of `pg_visible_in_snapshot`: the event was simply uncommitted and invisible to the inspection snapshot. Shared admission locks protect closure, not mutual exclusion between a writer commit and a freshness scan.

## 5. Linearization points and open contract

| Event | Candidate point and qualification |
|---|---|
| Writer admission | Successful fixed-row `FOR SHARE` plus `open`/binding validation in an enforced source trigger, retained in the source transaction. Source changes may already have occurred before the AFTER trigger; successful admission is not a source commit. Currently synthetic/unimplemented. |
| Builder admission | Successful fixed-row `FOR SHARE` plus valid state/binding **after** guard capture, retained through the builder transaction. A file check cannot be atomically coupled to this DB event without further protocol. Currently synthetic/unimplemented. |
| DB gate closure | Commit of the controller's update to `closed`, after all conflicting shared row locks release. This is **not** host closure acknowledgement. |
| Builder freshness | For a proposed explicitly **as-of-inspection** contract, the READ COMMITTED inspection statement's MVCC snapshot is the candidate instant for the committed journal evidence it reads, subject to complete triggers, correct lease, retention and authorization. It is not a proof of freshness at later helper return or persistent publication. The existing overall build has no specified, enforced end-to-end freshness/publication linearization point. |
| Maintenance closure acknowledgement | No existing event. A future host controller needs a durable acknowledgement only after host isolation, closed DB gate, verified relevant live and prepared transactions drained, identity/binding checked and isolation maintained. Database commit alone cannot atomically certify all external facts. |
| Gate reopening | DB open-update commit orders the DB row only. Safe host reopening additionally requires completed recovery, identity/incarnation rotation, verified writer and gate protections and a durable external admission transition; their ordering and recovery protocol are not implemented. No single end-to-end reopen linearization point is established. |

An as-of-inspection instant can legitimately precede a concurrent writer's commit because their operations overlap. Whether that semantics is acceptable must be explicitly specified; it must not be relabeled as “fresh when returned” or “valid indefinitely.” In particular, even an exclusive DB finalization transaction could be followed by a new source commit after it releases the lock; future lookup/invalidation semantics remain necessary.

## 6. Lock ordering, deadlock and performance

- Candidate worker order: snapshot/guard without row locks, then gate shared, then relevant retention/builder/context/entry locks. The controller must not hold or acquire source/business locks while waiting for or holding the gate; after-trigger writers naturally acquire business locks **before** their gate lock. No single global order across all real CRM paths has been verified.
- A deliberately reversed controller order was tested: C held the gate exclusively while W's source `UPDATE` held a source row and waited in its trigger for G; C then requested that source row `FOR UPDATE`. PostgreSQL raised `40P01` and chose W as victim in this run. Both transactions were rolled back; the seed row/event remained and G was open. This shows a concrete cycle, not an assertion that ordinary allowed controller behavior must deadlock.
- Shared gate locks let the tested writers and builders coexist while open; they do not prove acceptable throughput. A single hot tuple, row-lock/MultiXact churn, WAL, long RR builders, lock queues during closure, retention advisory lock, context locks and retries can increase latency. No workload benchmark was run; there is no evidence that overhead is acceptable for ordinary CRM traffic.
- Existing source transactions may have unrelated work before reaching an AFTER trigger; closure could reject and roll back the whole transaction or wait for long holders. A proposed exclusive freshness barrier would block ordinary participating writers temporarily and needs separate justification, performance measurement and deadlock analysis. No broad serialization is introduced by this investigation.

## 7. Remaining requirements

1. Specify whether successful construction is valid **as of inspection**, at a persistent atomic finalization, or at response/use; define the exact acceptable stale behavior and authorization contract. Prove the chosen mechanism against in-flight and pre-trigger writers, independent helper transactions and cleanup. The reproduced race blocks a fresh-at-completion claim.
2. Implement and verify, under separate approval, confined worker transactions and credentials; non-bypassable triggers and complete source writer inventory; gate incarnation/generation binding; all helper and response fencing; prepared transaction handling; host-wide admission, drain and durable closure acknowledgement.
3. Prove lock order, timeout/rollback behavior, authority loss and revision replacement races, crash/restart **with active and prepared transactions**, restore to an old open gate, identity rotation and controlled reopen. The synthetic same-cluster restart is not that proof.
4. Test actual production-stack transaction plumbing and disposable privilege configurations; benchmark representative ordinary CRM traffic, long builders and closure. Current role privileges and deployed database state were not inspected.
5. Preserve the existing journal and retention where justified, keep the candidate migration excluded, and leave navigation disconnected and disabled.

**Final decision: NO-GO.** The required complete safety proof and end-to-end linearization points are absent; in particular, a writer can commit after the clean freshness scan but before the build helper succeeds. Navigation publication and lookup remain unimplemented.
