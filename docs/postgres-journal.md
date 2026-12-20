# Postgres journal

`dev.suspendo.postgres.PostgresJournal` — the Postgres implementation of the
journal protocol ([D3](design-notes.md#core-bets)) over plain JDBC, no ORM.
Add the `suspendo-postgres` dependency and pass a pooled `DataSource`:

```kotlin
val journal = PostgresJournal(dataSource) // e.g. a HikariDataSource
```

The module ships the JDBC driver (`org.postgresql:postgresql`) but no
connection pool — use HikariCP or whatever pool your host environment
provides. Journal calls are `suspend` functions; every JDBC call runs inside
`withContext(Dispatchers.IO)` and each operation commits one database
transaction at the default READ COMMITTED level.

## Schema

The module ships the schema as classpath migration resources and never auto-migrates — you apply them, in order, against your database. The full chain, V1 through V13 (each later migration is additive and belongs to an optional feature; apply the ones your application uses, or all of them):

| Migration | Adds | For |
|---|---|---|
| `db/V1__create_step_journal.sql` | `suspendo_step_journal`, `suspendo_timer_journal`, and the `suspendo_workflows` run-header — the tables detailed below | the step journal ([D3](design-notes.md#core-bets)), durable timers ([D4](design-notes.md#core-bets)), and the workflow run-header ([D10](workflow-versioning.md)) |
| `db/V2__create_side_effect_journal.sql` | `suspendo_side_effect_journal` — detailed below | write-ahead side effects ([D12](side-effects.md)) |
| `db/V3__create_schedules.sql` | `suspendo_schedules` with a partial `suspendo_schedules_due` index over `ACTIVE` rows | scheduled workflows ([D16](scheduled-workflows.md)) |
| `db/V4__create_signals.sql` | `suspendo_signals` (partial unique idempotency index and partial FIFO `PENDING` index) and `suspendo_signal_waits` (partial `WAITING` and deadline indexes) | external signals ([D17](signals.md)) |
| `db/V5__create_queue_items.sql` | `suspendo_queue_items` with its deduplication and FIFO claim indexes, item leases gated by Postgres `now()` | durable queues ([D18](queues.md)) |
| `db/V6__queue_item_failure_policy.sql` | the `attempts` retry counter and the terminal `DEAD` dead-letter state on `suspendo_queue_items` | the queue failure policy (issue [#106](https://github.com/suspendo-dev/suspendo/issues/106)) |
| `db/V7__update_replies.sql` | the `reply_payload`, `replied_at`, and `expires_at` columns on `suspendo_signals` — an update row is a signal row | updates with result ([D19](updates.md)) |
| `db/V8__retention_indexes.sql` | the `suspendo_workflows_prunable` and `suspendo_signals_workflow` indexes the prune path scans by | journal retention ([D20](retention.md)) |
| `db/V9__workflow_events.sql` | `suspendo_workflow_events`, one row per `(workflow_id, event_name)` — the primary key is the upsert target, latest write wins | outbound events ([D21](events.md)) |
| `db/V10__queue_controls.sql` | no new table — the `priority` and `claimed_at` columns on `suspendo_queue_items` plus the index swap behind priority dispatch, DB-clock rate limits, and bounded-depth rejection | queue controls (issue [#167](https://github.com/suspendo-dev/suspendo/issues/167)) |
| `db/V11__run_fence.sql` | no new table — one additive column, `suspendo_workflows.fence bigint NOT NULL DEFAULT 0`: every admin write (`kill`, `retry`) bumps it in its own transaction, and the engine's guarded access fences off any writer that saw the run before the write | the admin fence (issue [#223](https://github.com/suspendo-dev/suspendo/issues/223)) |
| `db/V12__add_step_schema_hash.sql` | no new table — one additive column, `suspendo_step_journal.schema_hash text NULL`: the SHA-256 fingerprint of the step's decoded shape (the canonical `SerialDescriptor` tree for typed steps, the `raw` token for untyped ones) written with every `COMPLETED` completion; pre-V12 rows keep `NULL`, and a `NULL` hash never mismatches on replay | the workflow-versioning guardrails ([D10 v2](workflow-versioning.md), issue [#267](https://github.com/suspendo-dev/suspendo/issues/267)) |
| `db/V13__queue_pause.sql` | one additive table, `suspendo_queue_controls(queue_name text PRIMARY KEY, paused boolean NOT NULL DEFAULT false)` — the operator pause / resume dispatch gate: one row per paused (or once-paused) queue, read by `claimNextItem` inside its per-queue advisory lock | [pausing and resuming a queue](queues.md#pausing-and-resuming-a-queue) (issue [#291](https://github.com/suspendo-dev/suspendo/issues/291)) |

V6, V7, V10, V11, V12, and V13 are rerunnable — their DDL is `ADD COLUMN IF NOT EXISTS` / `DROP CONSTRAINT IF EXISTS` / `CREATE TABLE IF NOT EXISTS`, so re-applying one is a clean no-op (pinned by a double-apply spec, issue [#243](https://github.com/suspendo-dev/suspendo/issues/243)).

Apply `db/V1__create_step_journal.sql` (classpath resource of the module) to your database before use:

| Column | Type | Notes |
|---|---|---|
| `workflow_id` | text NOT NULL | key part |
| `step_name` | text NOT NULL | key part |
| `status` | text NOT NULL | `RUNNING` / `COMPLETED` / `FAILED` |
| `payload` | jsonb NULL | serialized result of a COMPLETED step |
| `error_message` | text NULL | detail of a FAILED step |
| `retryable` | boolean NULL | retryability of a FAILED step |
| `attempt` | int NOT NULL | counted by `markRunning` replays |
| `updated_at` | timestamptz NOT NULL | written by `now()` |
| `leased_by` | text NULL | worker id holding the active lease |
| `lease_until` | timestamptz NULL | lease expiry written by `now() + interval` |
| `schema_hash` | text NULL | SHA-256 fingerprint of the step's decoded shape, written by every `COMPLETED` completion (D10 v2, migration `V12__add_step_schema_hash.sql`); the migration is rerunnable (`ADD COLUMN IF NOT EXISTS`, so re-applying is a no-op) and never backfills — a `NULL` hash is a pre-guardrail row and never mismatches on replay ([workflow versioning](workflow-versioning.md)) |

`PRIMARY KEY (workflow_id, step_name)` is the uniqueness guarantee behind
"a step completes exactly once". A partial index `suspendo_step_journal_due`
on `(lease_until ASC NULLS FIRST, updated_at ASC) WHERE status <> 'COMPLETED'`
keeps adoption scans narrow (`COMPLETED` rows are terminal and never leased).

`error_message` and `retryable` extend the M1 draft schema: failure messages
are not JSON, so a failure's detail lives in its own columns instead of the
jsonb payload. `leased_by` and `lease_until` extend V1 in place (pre-release
M1, no shipped schema to migrate from), and the same DDL carries the timer
journal (issue #34, pre-release) — a second table, extended into the same
`V1__create_step_journal.sql` in place:

| Column | Type | Notes |
|---|---|---|
| `workflow_id` | text NOT NULL | key part |
| `timer_name` | text NOT NULL | key part |
| `due_at` | timestamptz NOT NULL | the deadline the engine scheduled |
| `status` | text NOT NULL | `SCHEDULED` / `FIRED` |

The same DDL also carries the workflow run-header table (issue #60, pulling
the minimal [D10](workflow-versioning.md) run-header forward, pre-release) —
a third table, `suspendo_workflows`:

| Column | Type | Notes |
|---|---|---|
| `workflow_id` | text NOT NULL | primary key — one row per workflow run |
| `status` | text NOT NULL | `RUNNING` / `COMPLETED` / `FAILED` |
| `updated_at` | timestamptz NOT NULL | written by `now()` |
| `fence` | bigint NOT NULL DEFAULT 0 | monotone admin fence (issue #223, migration `V11__run_fence.sql`) — bumped by every admin write; the migration is rerunnable (`ADD COLUMN IF NOT EXISTS`, so re-applying is a no-op) and `DEFAULT 0` backfills existing rows |

`PRIMARY KEY (workflow_id, timer_name)` is the uniqueness guarantee behind
`scheduleTimer`'s replace-on-ref and `markTimerFired`'s transactional
consume. A partial index `suspendo_timer_journal_due` on
`(due_at ASC, workflow_id ASC, timer_name ASC) WHERE status = 'SCHEDULED'`
mirrors the lease index pattern: `pollDueTimers` is one narrow indexed read
in delivery order, and `FIRED` rows (the steady-state majority) never enter
the index.

### V2 migration — write-ahead side effects (D12)

To use `WorkflowContext.sideEffect` ([D12](side-effects.md)), also apply the
additive `db/V2__create_side_effect_journal.sql` classpath resource
(`SIDE_EFFECT_JOURNAL_DDL_RESOURCE`) after V1 — like V1, the library never
auto-migrates. It creates `suspendo_side_effect_journal` keyed by
`(workflow_id, step_name)` (`idempotency_key`, `status` in
`INTENT_RECORDED` / `COMPLETED` / `FAILED`, `payload` `jsonb`, `error_message`,
`created_at` and `updated_at` written by `now()`) and the partial index
`suspendo_side_effect_unknown` over `INTENT_RECORDED` rows.

## Clock contract

Lease times are owned strictly by the database: every `updated_at` and
`lease_until` is written by Postgres via `now()` and compared against `now()`
only — the application never passes those timestamps, so no wall-clock skew
between workers can affect recovery
([D5](design-notes.md#core-bets)). Timer rows carry the due instant the
engine scheduled (the `TimerRecord` the protocol hands over), and their
**delivery** is additionally gated by Postgres `now()`: a timer is delivered
only when its deadline has passed by both the scan's `now` and the database
clock, so a host ahead of the database can never fire a timer early and a
host behind only fires late ([D4](design-notes.md#core-bets)).

## Completion semantics

`complete` runs one transaction:

1. `INSERT ... ON CONFLICT (workflow_id, step_name) DO UPDATE ... WHERE
   status <> 'COMPLETED'` — an absent, RUNNING, or FAILED row transitions to
   COMPLETED with the payload; an already-COMPLETED row is left untouched
   (a completed record is terminal — a duplicate completion never overwrites
   the recorded result);
2. a read-back of the committed row in the same transaction.

So two workers racing on the same step can never record different results:
the unique index serializes them, the loser's update branch is filtered out,
and both read back the same recorded payload. A FAILED record is *not*
terminal: the next attempt's completion supersedes it (failed steps
re-execute on replay, design note D2).

`fail` upserts absent, RUNNING, and FAILED rows: a failure replaces whatever
was recorded, stores `error_message`, `retryable`, and `attempt` (which
`lookup` reads back on `StepOutcome.Failed`), and clears any result payload.
A COMPLETED row is never overwritten by a failure (issue
[#177](https://github.com/suspendo-dev/suspendo/issues/177)): a stale worker
whose lease expired while it was still running can journal its late failure,
and it is a no-op — the winner's recorded result stands, and the next adoption
replays it instead of re-executing the step. `markRunning` records the
attempt now in flight: attempt 1 on insert, +1 per replay of a RUNNING
step, and a FAILED row returns to RUNNING (failure cleared) when its
re-execution begins — only a COMPLETED row is left untouched.

## Durable timers

`PostgresJournal` implements the full timer protocol ([D4](design-notes.md#core-bets))
— `delayUntil` works against the bare journal, no storage adapter needed:

- `scheduleTimer` upserts the record as given (`ON CONFLICT
  (workflow_id, timer_name) DO UPDATE`), transactional, unique per timer ref;
- `pollDueTimers` is one indexed read of every `SCHEDULED` timer whose
  deadline has passed by the scan's `now` **and** by Postgres `now()`, in
  due-time, workflow-id, name order — and it never mutates;
- `markTimerFired` flips `SCHEDULED` to `FIRED` in one transactional update —
  idempotent, an unknown ref is a no-op;
- `lookupTimer` reads the record back as stored.

Delivery is **at-least-once**: a due record stays `SCHEDULED` until its
resumed run consumes it, so a crash between wake-up and consumption
re-delivers. Timers that came due while the host was down are delivered on
the first scan after restart. Wire the wake-up side with
[TimerPoller](timer-poller-wiring.md).

Payloads are `jsonb` in every user-payload column — step results, signal and update payloads, the wait claim's `resolved_payload`, event payloads, queue-item payloads, and side-effect results: a payload Postgres accepts is stored as JSON text, and Postgres normalizes its formatting — content is preserved, byte-exact layout is not. Any payload Postgres rejects — text that is not valid JSON, or text containing U+0000 — is stored losslessly as a base64 raw-payload wrapper (`{"dev.suspendo.raw.v1":"…"}`) and unwrapped on every read that returns a payload to the caller, so every column round-trips any `String?` (issue [#173](https://github.com/suspendo-dev/suspendo/issues/173), extended to every column by [#191](https://github.com/suspendo-dev/suspendo/issues/191): the wrapper retry reruns the whole transaction once — no JDBC savepoint on the common path — and a stored text copied column-to-column, the wait claim's `signals.payload` → `resolved_payload` write, binds as stored). The "stored as jsonb" comments in the applied migration files (V2, V4, V5, V9) are historical — Flyway verifies checksums of applied migrations, so this rule lives here instead of in those files.

## Lease-based recovery

Orphaned workflows are recovered without a coordinator process
([D5](design-notes.md#core-bets)):

- `markRunning` leases the row to the journal's `WorkerId` until
  `now() + leaseDuration`; `complete` and `fail` clear `leased_by` and
  `lease_until`.
- `claimNext` atomically claims one non-`COMPLETED` row whose lease is `NULL`
  or `<= now()` using `FOR UPDATE SKIP LOCKED`, assigning it to the claimant
  with a fresh DB-time deadline. Rows whose workflow run-header is terminal
  (`COMPLETED`/`FAILED`, see below) are never claimed; rows without a header
  (journals written before the run-header existed) stay claimable.
- `renewLease` / `renewWorkflowLease` extend active, unexpired leases still
  owned by the claimant (`leased_by = claimant AND lease_until > now()`).
- `PostgresWorker` polls for adoptable runs (`adoptOnce` / `run`), replays
  each claimed workflow via `Suspendo.workflow` (completed steps are skipped;
  `RUNNING`/`FAILED` steps re-execute), and maintains a bounded coroutine
  heartbeat on `LeasePolicy.heartbeatInterval` while the run is executing.
  The journal you pass is the journal that executes: a `PostgresJournal`
  subclass is honoured verbatim (the worker never substitutes its own
  instance), and a subclass whose `leaseDuration` conflicts with the policy's
  fails fast at worker construction.

```kotlin
val journal = PostgresJournal(dataSource, workerId = WorkerId("worker-1"))
val worker = PostgresWorker(journal, LeasePolicy()) {
    val charge = step("charge") { /* idempotent work */ }
    step("notify") { /* idempotent work */ }
}
worker.run() // runs until the enclosing coroutine is cancelled
```

## Workflow run-header

The journal is step-keyed, so before issue #60 a workflow-level question —
"has this run finished?" — had no row to answer with. The operational hazard:
a deployed jar **deletes a step** that an in-flight run left in `RUNNING` or
`FAILED`; the row is claimable forever (`status <> 'COMPLETED'`), the replayed
body never calls the step again, the lease expires, and `claimNext` re-claims
it in an infinite loop until an admin `kill`.

The minimal [D10](workflow-versioning.md) run-header closes it. Every step
start (`markRunning`) upserts `suspendo_workflows` to `RUNNING`, and when a
`PostgresWorker` replay finishes — the body returning normally, which is the
engine's verdict of workflow terminality, not a count of completed rows — the
worker marks the header `COMPLETED` via `markWorkflowCompleted`. `claimNext`
skips every row of a run whose header is terminal, so the orphaned row of the
deleted step is left exactly as recorded in the journal and never claimed
again.

Lifecycle of the header:

- `markRunning` (any step start) — upserts `RUNNING` in the step's transaction;
- `PostgresWorker` replay returns normally — `markWorkflowCompleted` (the
  loop eliminator);
- admin `kill` — finalizes `FAILED` in the kill transaction;
- admin `retry` — reopens `RUNNING` in the retry transaction (a killed run
  becomes adoptable again);
- `markWorkflowFailed(workflowId)` — the explicit terminal lever for a host
  that decides a run must stop being adopted (e.g. after its own bounded
  retry budget). Ordinary replay failures do **not** reach it: a failed step
  stays claimable by the journal's contract (failed is not terminal), so
  automatic retry-by-readoption is preserved.

A killed run stays dead (issue [#223](https://github.com/suspendo-dev/suspendo/issues/223)): every admin write bumps the header's monotone `fence` counter in its own transaction (`ADD COLUMN ... DEFAULT 0` migration `db/V11__run_fence.sql`, `RUN_FENCE_DDL_RESOURCE`, applied after V10 — the module ships it as a resource and never auto-migrates), and the engine's guarded access fences off any writer that saw the run before the write: the invocation's first touch records the fence it observed (`Journal.touchWorkflowHeader` returns a `WorkflowHeaderTouch` carrying the fence, or `null` for no header), and every journaled step write (`markRunning`, `complete`, `fail`) re-touches and compares — a mismatch aborts with `WorkflowFenceChangedException` before the write lands, so a stale writer whose lease expired mid-flight can neither supersede the kill's step marks nor flip the FAILED header back to RUNNING. Admin `retry` bumps the fence too, so a pre-kill stale writer cannot write into a freshly reopened run either; a fresh adoption after the retry anchors at the moved fence and works. Upgrade story: existing rows take `fence = 0`, runs killed before the upgrade stay dead through the claim-scan arm that refuses `"killed by admin"` steps, and fencing begins at the first admin write after the upgrade. The queue poller's boundary header verdict and the worker's `finalizeRun` verdict are fence-checked the same way — a kill that commits under an execution skips the header verdict, the item verdict always commits.

Replay semantics of a completed run: non-completed rows of a run whose header
reached `COMPLETED` stay in the journal exactly as recorded (an orphaned
`RUNNING` row remains `RUNNING`) — the header, not row statuses, is what
stops adoption. Two known limitations, stated honestly: the run-header is a
Postgres-journal protocol, deliberately not part of the shared `Journal`
contract yet, so the testkit's `InMemoryJournal` does not model workflow-level
status; and runs resumed by a `TimerPoller` callback (not adopted by a
`PostgresWorker`) keep their header `RUNNING` even when their replay finishes.
The full versioning scope on top of this table (workflow type/version
columns, version routing) remains deferred to D10 v2.

## Testing your setup

The module's integration tests run against a real Postgres 18 via
Testcontainers (a Docker daemon is required; without one the tests are
skipped and the build stays green). Protocol contract, row semantics,
multi-worker completion races, crash recovery, `SKIP LOCKED` claim
concurrency, lease renewal heartbeats, and the timer protocol (contract
cases, database-clock delivery gate, due-time boundary, restart recovery)
are covered there.
