# Design notes (draft)

Working decisions for M1. Everything here is open to revision before the first
release — these notes exist so design conversations have a concrete anchor.

## Core bets

**D1 — suspend-first, not annotation-first.** Steps are `suspend` functions
taken as arguments. No annotation processing, no runtime reflection on user
classes, no dedicated thread pools. This is the differentiator against every
JVM competitor (see landscape.md); the whole engine runs on coroutines.

**D2 — explicit steps, no bytecode magic (v1).** Durability comes from the
journal, not from transforming user code. Each `step(name) { ... }` call:
(1) looks up the journal — if this name already has a *completed* record for
this workflow run, returns the recorded result and never runs the block;
(2) otherwise runs the block and appends the result. Replay of a *running*
step after a crash re-executes the block — the workflow author is responsible
for step-level idempotency (documented loudly), exactly like DBOS/Restate.

**D3 — journal-first storage.** One append-only table per backend,
keyed by `(workflow_id, step_name)` with status `RUNNING` / `COMPLETED` /
`FAILED` and the serialized result. "Step completes exactly once" = a
transactional insert unique on that key: a `COMPLETED` record is **terminal**
and never overwritten; a later attempt may only supersede a *failed* one.
Postgres first (`suspendo-postgres`);
the protocol is an interface so SQLite (dev/test) and others can follow.

**D4 — durable sleep is a record, not a delay** (final shape: issue #4,
2026-11-30). `delayUntil(name, d)` appends a `TimerRecord`
(`TimerRef(workflowId, name)`, `dueAt`, `SCHEDULED`) to the journal and ends
the current run invocation with `WorkflowYieldedException` — nothing is
parked, no coroutine sleeps. The sleep is over when the journal says so: on
re-invocation, a deadline that has passed consumes the timer
(`markTimerFired`) and the body continues past the sleep — completed steps
are skipped by the normal journal rules (D2) — while a deadline still ahead
yields again (replays never move a deadline). Waking is a
`TimerPoller(journal, clock, scanInterval) { resume }`: a scan loop over
`Journal.pollDueTimers(now)` with injectable clock and interval, handing due
records to the host's resume callback — the host owns the workflow bodies,
so resumption is re-invoking the workflow function. Firing is
**at-least-once**: the scan never claims timers (a record stays `SCHEDULED`
until its resumed run consumes it), so a crash between wake-up and
consumption re-delivers, and scans fire late by up to one interval — both
harmless, because passing the sleep is idempotent and time-based. The timer
operations live in a `TimerJournal` interface that `Journal` extends, with
fail-fast defaults (`UnsupportedOperationException`) so a backend without
timers errors at the call site instead of silently dropping sleeps.
PostgresJournal implements the protocol natively (issue #34, 2026-11-30):
timer rows live in a `suspendo_timer_journal` table extended into the V1 DDL
in place (pre-release), backed by a partial index `suspendo_timer_journal_due`
on `(due_at, workflow_id, timer_name) WHERE status = 'SCHEDULED'` so a scan is
one indexed read; `pollDueTimers` orders by due time, workflow id and name and
never mutates. The D5 database-clock invariant covers delivery: a timer is
delivered only when its deadline has passed by **both** the scan's `now` and
Postgres `now()` — a host clock ahead of the database can never fire a timer
early, one behind only fires late.

**D5 — recovery by lease** (final shape: issue #6, 2026-11-30). Any worker
can adopt workflows orphaned by a dead process with no coordinator process:
journal rows carry `leased_by` (worker id) and `lease_until` (`timestamptz`,
extended in place in `V1__create_step_journal.sql` pre-release), backed by a
partial index `suspendo_step_journal_due` over non-`COMPLETED` rows. Lease
deadlines and expiry checks are owned strictly by Postgres `now()` — workers
never compare application wall clocks. `markRunning` leases the active row to
the owning worker; `complete` and `fail` release the lease (`NULL`). Workers
claim one due/expired non-`COMPLETED` row atomically via
`PostgresJournal.claimNext` (`SELECT ... FOR UPDATE SKIP LOCKED LIMIT 1`
followed by an in-statement `UPDATE ... RETURNING`), then `PostgresWorker`
replays the workflow via `Suspendo.workflow` (skipping `COMPLETED` steps,
re-executing `RUNNING`/`FAILED` steps per D2) while a bounded coroutine
heartbeat renews active leases via `renewWorkflowLease` (guarded by
`leased_by = claimant AND status <> 'COMPLETED' AND lease_until > now()`).
`LeasePolicy` configures lease duration, heartbeat interval (strictly shorter
than the lease, default `leaseDuration / 3`), and idle adoption cadence; an
injectable interval waiter drives poll and heartbeat loops deterministically
in tests without sleeps.

**D6 — lifecycle-aware workers.** Workers expose start/stop and drain hooks so
a host app (Ktor plugin) can stop pulling new work, finish in-flight steps and
shut down cleanly — same shape as the K8s readiness/drain model.

**D7 — step results are serialized payloads, not memo-only** (resolves open
question 1, 2026-11-30). A completed step's result is encoded by a `StepCodec`
into the journal payload (`String?` on `StepOutcome.Completed`); the default
`JsonStepCodec` uses kotlinx.serialization JSON, so step result types must be
`@Serializable`. Payloads are what make a completed result survive a restart
and resume cross-process — the point of D2 ("completed steps are skipped, not
re-run"). Memo-only (results kept in memory, lost on restart → step re-runs)
stays a documented non-durable fallback mode, never the default. Codec
contract: `decode(encode(r, s), s) == r`; a `null` result records a `null`
payload; a malformed payload fails with a typed `PayloadDecodeException`,
never a raw serializer exception.

**D8 — per-step retry policy and journaled `retryable` / `attempt` accounting**
(resolves open question 3, 2026-11-30). Retries are opted into **per step** via
`step(name, retry = RetryPolicy.none)` (with `Backoff.none`, `Backoff.fixed`,
`Backoff.exponential` as ergonomic aliases), not via a workflow-level default.
Retry safety is a step-level property tied directly to D2's idempotency
contract: silently retrying a non-idempotent step under a workflow-wide default
is a footgun, whereas requiring opt-in at the `step(...)` call site keeps the
idempotency check next to the code. Every failed attempt journals
`StepOutcome.Failed(message, retryable, attempt)` where `attempt` is 1-based
and `retryable` records the engine's verdict under the active policy: `true`
when attempts remain (`attempt < retry.maxAttempts`), `false` on the final
exhausted attempt or under `RetryPolicy.none`. Per D3, `Failed` remains
**non-terminal** regardless of `retryable`: `retryable` is observability and
scheduler metadata (for recovery workers and admin tooling), never a hard block
against a later manual replay. Single-attempt failures propagate the original
exception unchanged; multi-attempt exhaustion fails with
`StepRetriesExhaustedException` carrying all attempt causes. Backoff waits run
through an injectable `delay` functor on `Suspendo.workflow(..., delay = ...)`
so tests drive retries with virtual time and never sleep for real. Cross-restart
retry budgets belong to recovery (D5).

**D9 — cancellation semantics: minimal journaling, structural separation from
step timeout** (resolves open question 2, issue
[#45](https://github.com/suspendo-dev/suspendo/issues/45), 2026-12-01). Four
distinct cancellation mechanisms exist across Suspendo, each operating at its
own layer:

- **Host shutdown drain (D6)** — `WorkerHost.drain(drainTimeout)` stops pulling
  new work and waits for in-flight steps to finish within `drainTimeout` (steps
  that finish journal `Completed` or `Failed` and release their leases
  normally). If the drain window elapses (`DrainResult.TimedOut`),
  `WorkerHost.close()` cancels remaining worker coroutines; those in-flight
  steps exit as external cancellations below, their lease heartbeats stop, and
  a surviving worker adopts the run on the next `claimNext` once the lease
  expires (D5).
- **Admin `kill` (`AdminWriteOps.kill`,
  [#32](https://github.com/suspendo-dev/suspendo/pull/32))** — deliberately
  *not* preemptive coroutine cancellation and no protocol change (`StepStatus`
  stays `RUNNING` / `COMPLETED` / `FAILED`; `Completed` remains the only
  terminal status). Runs holding an unexpired lease (`lease_until > now()`) are
  refused with `AdminWriteResult.LIVE_LEASE` (`409 Conflict`) rather than
  silently racing an active worker. For unleased or expired-lease runs, `kill`
  marks non-completed steps `FAILED` (`retryable = false`,
  `error_message = 'killed by admin'`), clears any expired lease, and leaves
  `COMPLETED` steps untouched; `PostgresJournal.claimNext` skips killed rows
  unless an operator later calls `retry(workflowId)`.
- **External coroutine cancellation of a running workflow** — host shutdown
  after drain overrun, caller cancellation of the enclosing coroutine or scope,
  or an outer `withTimeout` wrapping the whole workflow (which arrives as a
  `TimeoutCancellationException` once `coroutineContext.isActive` is `false`).
  Sharing **D11**'s structural distinction (`WorkflowContext.classifyFailure`),
  external cancellation always propagates immediately **without** journaling
  `Failed` and **without** retrying or consuming a retry attempt;
  `PostgresWorker` rethrows `CancellationException` and cancels the lease
  heartbeat in `finally`.
- **Per-step execution timeout (D11)** — the sole cancellation converted into a
  journaled failure: when the step's own `withTimeout(timeout)` fires while the
  workflow coroutine is still active, the block is cancelled cooperatively and
  the engine journals `StepOutcome.Failed(timeout message, retryable, attempt)`
  under D8's retry budget, surfacing `StepTimedOutException` or
  `StepRetriesExhaustedException` (never `CancellationException`).

*Decision:* cancellation journaling stays **minimal** — external coroutine
cancellation journals **nothing**. A cancelled step is *unfinished*, not failed:
its row remains `RUNNING` (or absent if cancelled before `markRunning`), its
lease expires after the worker stops renewing it, and a later replay re-adopts
the run from the last `COMPLETED` step (D2/D5). This formalizes the same
posture **D11** already depends on, for two reasons: (1) journaling external
cancellations as `Failed` would **poison D8 retry semantics** — `retryable`
encodes the step's retry-policy verdict (`attempt < retry.maxAttempts`), so
writing `Failed` on a routine deploy or drain timeout would make `retryable`
lie, skew `attempt` counts, and pollute failure metrics with non-failures; and
(2) it would **make admin `kill` / `retry` ambiguous**, blurring the boundary
between business/timeout failures (adoptable), operator kills (excluded from
`claimNext` by the `killed by admin` sentinel), and host restarts mid-step.

*Workflow-level status and known limitation:* because Suspendo's v1 journal is
step-keyed (`(workflow_id, step_name)`) and external cancellation writes
nothing, a workflow cancelled before any step is journaled leaves zero rows —
after restart it is indistinguishable from a workflow that was never started
(and one cancelled mid-step leaves only a `RUNNING` row, indistinguishable
from a crash replay). The minimal run-header pulled forward in
[#60](https://github.com/suspendo-dev/suspendo/issues/60) (see D10) records
workflow-level `RUNNING`/`COMPLETED`/`FAILED`, but `CANCELLED` is **not**
part of that enum — a durable audit trail of external cancellations, and
preemptive cancellation of live-leased runs, still have no place to land until
the full D10 v2 scope adds it. Until then, operators who need a durable
permanent stop use admin `kill`, and observe shutdown-induced cancellations
through application logs and `SuspendoDrainResultKey`.

**D10 — workflow versioning via append-only discipline + step-schema hash
guardrails (proposed, issue [#49](https://github.com/suspendo-dev/suspendo/issues/49)).**
Because Suspendo's journal is name-keyed (`(workflow_id, step_name)`, D3) with
no external routing server or positional event log, v1 avoids Temporal-style
`patched()` ceremonies and Restate/DBOS-style parallel versioned deployments.
Instead, v1 pairs explicit authoring discipline (never rename or delete
in-flight steps; only append new steps at the tail; pin `@SerialName` on step
DTOs; use `kotlinx.serialization` optional fields or sealed unions for breaking
payload transitions) with a lightweight **step-schema hash** (`schema_hash`,
nullable column on `suspendo_step_journal`, SHA-256 of step name, explicit step
`version`, and canonical `SerialDescriptor` tree) checked on `COMPLETED` replay
under a configurable `SchemaMismatchPolicy` (`WARN_AND_CONTINUE` default with
structured warning + metric; `FAIL_FAST` throwing `StepSchemaMismatchException`
for strict environments). Automatic migration, bytecode hashing, and the full
version-router half of Option (c) (`workflow_type`/`workflow_version` columns
+ single-JAR router) are deferred to v2. One piece of Option (c) was **pulled
forward to M3** (issue [#60](https://github.com/suspendo-dev/suspendo/issues/60)):
the minimal run-header — a `suspendo_workflows` table (`workflow_id` PK,
`status` `RUNNING`/`COMPLETED`/`FAILED`, `updated_at` by `now()`) that
`PostgresWorker` finalizes when a replayed body returns normally — because the
name-keyed journal without it let a deleted step's orphaned `RUNNING`/`FAILED`
row be re-claimed forever (`claimNext` → lease expiry → re-claim). `claimNext`
now skips rows whose header is terminal; the versioning columns and router
remain v2 scope. Full problem taxonomy, competitor research, option analysis,
worked examples, and minimal M-scope live in
[Workflow versioning](workflow-versioning.md).

**D11 — per-step execution timeout is a journaled failure, never an external
cancellation** (issue #46, 2026-12-01). A step opts in per attempt via
`step(name, timeout = Duration.INFINITE, retry = RetryPolicy.none)`: the
default is INFINITE (steps that never opt in keep byte-for-byte the pre-timeout
semantics), and the window is measured **per attempt** — every retry starts a
fresh `withTimeout` window. A block that exceeds it is cancelled by standard
coroutine semantics and the timeout is journaled exactly like a thrown failure:
`StepOutcome.Failed(timeout message, retryable, attempt)`, sharing D8's retry
budget and attempt counter. As the final failure it surfaces as
`StepTimedOutException` (single-attempt) or as the last cause of
`StepRetriesExhaustedException` (multi-attempt) — deliberately **not** as a
`CancellationException`, so a caller catching cancellations to mean "the host
shut me down" cannot mistake a durable step failure for a shutdown. This forms
the other half of **D9**'s cancellation contract — the two meanings are told
apart structurally: a `TimeoutCancellationException` is treated as our per-step
timeout only while the workflow coroutine is still active, so any external
cancellation — host shutdown after drain, caller cancellation, or an outer
`withTimeout` cancelling the whole workflow (which also arrives as a
`TimeoutCancellationException`) — always propagates without journaling `Failed`
(see **D9**; admin `kill` is not coroutine cancellation — it refuses
live-leased runs and marks unleased non-completed steps `FAILED`
non-retryably). Timeout does **not** un-happen anything: cancellation is
cooperative
and stops the block at its next suspension point, but a side effect already
performed has happened, and the retry (or a later replay) runs on top of it —
the D2 idempotency contract applies with extra force to any step that sets a
`timeout`. Implementation note: the block's failure crosses the `withTimeout`
boundary as a captured value rather than a rethrown exception, because kotlinx
stack-trace recovery clones every exception crossing a coroutine boundary and
D8 pins the original-exception-identity contract.

**D12 — write-ahead intent journaling for external side effects (implemented,
issue [#77](https://github.com/suspendo-dev/suspendo/issues/77), design
[#48](https://github.com/suspendo-dev/suspendo/issues/48)).** True
end-to-end exactly-once external side effects are impossible without remote
cooperation (no atomic commit spans Postgres and an arbitrary payment or email
API), and plain `step(...)` (D2/D8/D11) stays at-least-once — `lookup` returns
`null` for `RUNNING` rows, so crash recovery or a per-step timeout silently
re-executes the block. D12 ships an opt-in `AdminWriteOps`-style backend
capability (`SideEffectJournal`, additive table `suspendo_side_effect_journal`
— Postgres V2 resource `db/V2__create_side_effect_journal.sql`, SQLite
auto-provisioned in V1, and testkit `InMemoryJournal`; `StepStatus` and
`suspendo_step_journal` unchanged) paired with `WorkflowContext.sideEffect(name,
idempotencyKey, onUnknownOutcome, timeout, retry) { persistedKey -> ... }`.
The engine atomically commits `INTENT_RECORDED` + the canonical
`idempotencyKey` *before* running the block and commits `COMPLETED(payload)`
after; on replay or timeout with an intent but no recorded outcome, the default
policy **`FAIL_WITH_MANUAL_RESOLUTION`** refuses automatic re-execution and
throws `SideEffectOutcomeUnknownException` carrying the persisted key for
out-of-band operator or reconciler resolution (while replay of a `FAILED`
record throws `SideEffectFailedException`). Workflows calling an API that
genuinely deduplicates by key can opt into **`IDEMPOTENT_RETRY`**, which
re-runs with the exact persisted key (never minting a fresh key on replay).
Calling `sideEffect` on a backend without `SideEffectJournal` fails fast with
`UnsupportedOperationException`. Lease-guarded `SideEffectResolutionOps` and
transactional step-row pairing remain deferred to a follow-up slice. Full
crash-window taxonomy, competitor research (Stripe, Temporal, Restate, DBOS),
worked credit-card walkthrough, and shipped behavior live in
[Exactly-once side effects](side-effects.md).

**D13 — payload byte-format contract: backend-defined formatting, semantic JSON equality in shared contracts** (issue [#47](https://github.com/suspendo-dev/suspendo/issues/47), 2026-12-01). Completed step payloads are serialized JSON (D7), but their on-disk byte representation is **backend-defined**: `PostgresJournal` stores payloads as `jsonb`, which normalizes whitespace and object key order (`{"amount":42}` → `{"amount": 42}`), whereas `SqliteJournal` stores payloads verbatim as `TEXT` (and `InMemoryJournal` retains strings verbatim). Because backends legitimately differ in formatting while preserving JSON content, shared protocol contract cases in `AbstractJournalContract` compare **semantic JSON equality** (parsing stored and expected payloads into JSON structures rather than comparing raw bytes) — rejecting opaque/non-JSON payloads while allowing every backend to subclass the single shared contract directly. Byte-exact format assertions remain backend-specific where they add value (`PostgresJournalRowSemanticsSpec` pins `jsonb` normalization; `SqliteJournalContractSpec` pins verbatim `TEXT` storage). Timer protocol cases carry no payloads and live in a separate `AbstractTimerJournalContract` (D4) so step and timer contracts stay decoupled across backends.

**D14 — strict mode / deterministic replay: no-go on KSP/IR, optional detekt rule only** (issue [#67](https://github.com/suspendo-dev/suspendo/issues/67), 2026-12-01). Full deterministic replay would buy byte-exact journal replay for time-travel debugging and catch silent control-flow divergence when workflow code branches on wall-clock time, randomness, or unjournaled I/O between steps. Competitors pay a heavy structural price for it: **Temporal** enforces determinism via SDK sandboxing (custom classloaders/interceptors and restricted `Workflow.*` APIs) plus a replay worker that re-runs positional event histories; **Restate** routes every non-deterministic call through its SDK context (`ctx.run`, `ctx.rand`, `ctx.date`) into a server-verified positional log; **DBOS** stops short of a bytecode sandbox and relies on checkpointed steps plus deterministic helper wrappers (`DBOS.now()`, `DBOS.randomUUID()`). Suspendo's core bet is plain `suspend` functions with no base classes, no bytecode rewriting, and a name-keyed step journal (`(workflow_id, step_name)`, D1–D3) — which is both its main selling point and the reason full runtime sandboxing does not fit. Evaluating the three Kotlin enforcement tiers: (1) **detekt custom rule** flagging common non-deterministic calls (`System.currentTimeMillis()`, `Instant.now()`, `Clock.System.now()`, `Random`, `UUID.randomUUID()`, `kotlinx.coroutines.delay`, direct `java.io`/`java.net` calls) inside `Suspendo.workflow { ... }` bodies outside `step { ... }` blocks — zero runtime overhead, zero compiler-API fragility, and steers callers to `WorkflowContext.clock`, `delayUntil`, or wrapping work in `step`, though heuristic (cannot see through arbitrary helper functions); (2) **KSP codegen wrapper** — KSP cannot inspect or rewrite method bodies of `suspend` lambdas, so enforcing determinism would require abandoning D1 for annotated workflow classes with still-incomplete coverage; (3) **Kotlin IR compiler plugin** — can inspect/rewrite call sites inside lambdas, but `IrGenerationExtension` is unstable across Kotlin minor releases (Suspendo tracks Kotlin 2.4), adds a compiler-plugin maintenance tax per release, and still cannot sandbox transitive third-party JVM libraries. *Verdict:* **no-go** on KSP and IR compiler plugins; **go (deferred, 0.x-era candidate)** on Tier 1 only — an opt-in `suspendo-detekt` rule module when prioritized, while full deterministic replay stays permanently out of scope for v1.

**D15 — KMP evaluation: no-go for now, stay JVM-first** (issue [#68](https://github.com/suspendo-dev/suspendo/issues/68), 2026-12-01). Evaluating what a Kotlin Multiplatform slice with native workers would require today shows four concrete costs: (1) although `suspendo-core` depends only on `kotlinx-coroutines-core` and `kotlinx-serialization-json`, its public API currently exposes `java.time.Instant` (`Journal`, `Clock`, `RunListing`) and `java.time.Duration` (`WorkflowContext`, `TimerPoller`), so moving `suspendo-core` to `commonMain` requires a breaking migration to `kotlin.time.Instant` / `kotlin.time.Duration`; (2) both durable backends (`suspendo-postgres`, `suspendo-sqlite`) rely on JVM-only JDBC drivers, and while Postgres lacks a mature official KMP native driver, SQLite via `androidx.sqlite:sqlite-bundled` or SQLDelight's `native-driver` is the only realistic native storage candidate; (3) `suspendo-spring`, `suspendo-spring-boot-starter`, `suspendo-micrometer`, and `suspendo-bench` are strictly JVM-only and would remain excluded, leaving only `suspendo-ktor` (CIO server on Linux/macOS native) as a partial host integration; (4) Kotlin/Native's multithreaded coroutine dispatchers can run a single-process worker loop and `TimerPoller` over a serialized native SQLite journal, so the runtime model is feasible but narrow. *Verdict:* **no-go for now** — Suspendo's core positioning is embedded durable execution over Postgres for JVM server apps (Ktor/Spring), and there is no demonstrated demand for native durable workers to justify breaking `java.time` API churn, dual SQLite driver maintenance, and a native CI matrix during 0.x. *What would change the verdict:* concrete user demand for native/edge/CLI durable workflows, or a planned 1.0 API break that already migrates `java.time` to `kotlin.time`; in that case, the minimal first slice is `suspendo-core` on `commonMain` + `jvm` + `linuxX64`, a `suspendo-sqlite-native` journal passing `AbstractJournalContract`, and a single-target native worker without touching `suspendo-postgres` or `suspendo-spring`.

**D16 — scheduled workflows: code-declared startup reconciliation over an additive schedules table, skipping overlaps and missed runs by default** (proposed, issue [#75](https://github.com/suspendo-dev/suspendo/issues/75), 2026-12-02). Today Suspendo only starts workflows imperatively from application code (`Suspendo.workflow`). Competitors split along their architecture: **Temporal Schedules** are independent server-managed entities supporting calendar/cron and epoch-aligned interval specs, exclusions, jitter, UTC-default with optional IANA time zones, six overlap policies (`Skip` default, `BufferOne`, `BufferAll`, `CancelOther`, `TerminateOther`, `AllowAll`), a Catchup Window (default 1 year, minimum 10s), and explicit `Backfill`; **DBOS** moved from its earlier static `@DBOS.scheduled` decorator to DB-stored schedules reconciled idempotently at startup via `apply_schedules` (plus runtime pause/resume/delete/backfill, UTC-default with optional IANA `cron_timezone`, deterministic `schedule_name + scheduled_time` workflow IDs for exactly-once per firing, and named queues for overlap control). *Verdict:* **go** — additive opt-in `ScheduleJournal` capability (same posture as `AdminWriteOps` / D12 `SideEffectJournal`, fail-fast `UnsupportedOperationException` on unsupported backends) rather than widening `Journal` for apps without schedules. *API shape (0.x):* **code-declared schedules reconciled into Postgres at startup** — `Suspendo.applySchedules(journal, listOf(ScheduleSpec(id, trigger, zone = ZoneOffset.UTC, overlap = OverlapPolicy.SKIP, missedRun = MissedRunPolicy.SKIP_MISSED) { scheduledAt -> ... }))` where `trigger` is a sealed `ScheduleTrigger` (`Cron(expr)` for standard 5-field cron or `OneShot(fireAt: Instant)`). Because Suspendo has no external server or reflective workflow registry (D1), the host owns the Kotlin lambda, so arbitrary admin-created schedule definitions are deferred past 0.x; startup reconciliation makes code the source of truth while persisting schedule state (`status`, `next_due_at`, `last_fired_at`) across restarts, and admin pause/resume/list/trigger over existing schedule rows can slot onto `AdminWriteOps` later. *Storage:* one additive table `suspendo_schedules` in the same Postgres schema next to `suspendo_step_journal`, `suspendo_timer_journal`, and `suspendo_workflows` (preserving the single-Postgres-database model, D3): `(schedule_id PK, trigger_type, cron_expr, timezone, next_due_at timestamptz, last_fired_at timestamptz, active_workflow_id text NULL, status 'ACTIVE'|'PAUSED'|'COMPLETED', overlap_policy, missed_run_policy, updated_at timestamptz DEFAULT now())` with a partial index on `(next_due_at ASC, schedule_id ASC) WHERE status = 'ACTIVE'`. *Fire mechanics and multi-worker safety:* rides the existing poller loop pattern (`TimerPoller`, D4) via a sibling `SchedulePoller(journal, clock, scanInterval, handlers)` (or optional `schedules { ... }` block on the Ktor/Spring host plugin) gated by Postgres `now()` (D4/D5 DB-clock invariant). Unlike `TimerPoller`'s read-only at-least-once scan, each schedule tick must mint **one** run across competing workers: `claimDueSchedule` claims one row atomically via D5's `SELECT ... FROM suspendo_schedules WHERE status = 'ACTIVE' AND next_due_at <= now() ORDER BY next_due_at ASC FOR UPDATE SKIP LOCKED LIMIT 1`, checks overlap against `suspendo_workflows` (`active_workflow_id` still `RUNNING`), computes the next `next_due_at` (or marks `OneShot` `COMPLETED`), inserts a deterministic `WorkflowId("schedule:$scheduleId:${scheduledAt.epochSecond}")` header into `suspendo_workflows` (`ON CONFLICT DO NOTHING` as a second exactly-once guard), updates `last_fired_at`/`active_workflow_id`, and commits before launching `Suspendo.workflow(workflowId, journal) { ... }`. *Overlap policy:* default **`SKIP`** (if `active_workflow_id` is still `RUNNING` in `suspendo_workflows`, advance `next_due_at` and record a skip without starting a concurrent run) plus **`ALLOW`** as the only second 0.x option; `BUFFER_ONE`/`BUFFER_ALL` (require per-schedule queues) and `CANCEL_OTHER`/`TERMINATE_OTHER` (require preemptive live-run cancellation, deferred by D9) stay out of 0.x. *Missed-run policy:* default **`SKIP_MISSED`** (advance `next_due_at` to the first tick after `now()`, avoiding post-outage thundering herds), plus opt-in **`FIRE_ONCE_LATEST(catchupWindow: Duration)`** (fire at most one run for the latest missed tick within `catchupWindow`, then advance past `now()`); multi-tick historical catchup is deferred to an explicit `backfill(scheduleId, from, to)` API rather than automatic replay. *Timezone and DST honesty:* store the IANA `ZoneId` string (`timezone`, defaulting to `UTC`, matching Temporal and DBOS recommendations), evaluate next-tick arithmetic on the JVM with `java.time.ZonedDateTime`, and persist the resolved UTC `timestamptz` in `next_due_at` so Postgres scans compare database `now()` only; spring-forward nonexistent wall times advance to the first valid instant after the gap (`ZonedDateTime` standard resolution) and fall-back ambiguous wall times fire **once** on the earlier offset — never twice. *Cancellation and deletion:* pausing (`status = 'PAUSED'`) or deleting a schedule row (via explicit `deleteSchedule(id)`; `applySchedules` never auto-deletes unlisted rows during rolling deploys) stops **future** ticks only and never cancels or alters already-started workflow runs, matching Temporal/DBOS semantics and D9.

**D17 — signals / external events: yield-model `awaitSignal` over additive signal tables, reusing D4 wakeup and D7 payloads** (proposed, issue [#76](https://github.com/suspendo-dev/suspendo/issues/76), 2026-12-02). Today a workflow can only wait on a fixed deadline via `delayUntil` (D4); human-in-the-loop approvals, payment webhooks, and async callbacks need an external event to wake a waiting run. Competitors split inbound control from outbound queries: **Temporal** offers async fire-and-forget **Signals** (appended to workflow history; no return value or handler exception to the sender, rejecting closed/missing workflows with `WorkflowNotFoundException`, and retrying a closing Workflow Task via `Unhandled Command` if a signal races completion) alongside synchronous RPC-with-result **Updates** (requiring a live worker and validator) and read-only **Queries**; **DBOS** offers inbound DB-backed per-topic FIFO queues (`DBOS.send(destination_id, message, topic, idempotency_key)` + `DBOS.recv(topic, timeout_seconds, suspend=True)`, which yields without holding threads and returns `None` on timeout), plus outbound workflow-to-caller KV **events** (`set_event`/`get_event`) and outbound append-only **streams** (`write_stream`/`read_stream` for progress/LLM output). *Verdict:* **go** — additive opt-in `SignalJournal` capability (fail-fast `UnsupportedOperationException` on backends without it) delivering async fire-and-forget signals via the D4 yield/resume model; synchronous RPC Updates and outbound streams/events are deferred past 0.x (callers needing status read `RunListing` / `suspendo_workflows`). *API shape (0.x):* **yield model, not callback handlers** — `WorkflowContext.awaitSignal<T>(name: String, signalName: String = name): T` and `WorkflowContext.awaitSignalOrNull<T>(name: String, signalName: String = name, timeout: Duration): T?` (plus `deadline: Instant` overload), paired with producer-side `Suspendo.sendSignal<T>(journal, workflowId, signalName, payload, idempotencyKey = null, codec = JsonStepCodec)`. Suspendo has no pinned workflow actor or positional event loop (D1–D4), so Temporal-style concurrent signal handlers would introduce handler-vs-main locking and unfinished-handler barriers; yielding mirrors `delayUntil` cleanly: `WorkflowYieldedException` generalizes its reason from `TimerRef` to a sealed `YieldReason` (`Timer(TimerRef)` or `Signal(SignalWaitRef)`) while remaining outside `SuspendoException` (M2), holding zero coroutines while waiting. *Storage and payloads:* two additive tables in the same Postgres schema (preserving D3 and leaving `StepStatus` unchanged): `suspendo_signals (signal_id bigserial PK, workflow_id text NOT NULL, signal_name text NOT NULL, idempotency_key text NULL, payload jsonb NULL, status 'PENDING'|'CONSUMED', received_at timestamptz DEFAULT now(), consumed_at timestamptz NULL, consumed_by_wait text NULL)` with a partial unique index on `(workflow_id, signal_name, idempotency_key) WHERE idempotency_key IS NOT NULL` and a partial index on `(workflow_id, signal_name, signal_id ASC) WHERE status = 'PENDING'`; and `suspendo_signal_waits (workflow_id, wait_name PK, signal_name, deadline timestamptz NULL, status 'WAITING'|'RESOLVED'|'TIMED_OUT', resolved_payload jsonb NULL)` with a partial index on `(workflow_id, signal_name) WHERE status = 'WAITING'` and `(deadline ASC) WHERE status = 'WAITING' AND deadline IS NOT NULL`. Payloads reuse D7 `StepCodec` (`JsonStepCodec` default, `@Serializable`, semantic JSON equality per D13, `PayloadDecodeException` on drift, Postgres `jsonb` / SQLite `TEXT`). Consumed signals and resolved waits stay in place for replay determinism and audit (matching `FIRED` timers and `COMPLETED` steps) until shared terminal-workflow retention/pruning cleans up closed runs. *Delivery semantics:* **at-least-once** end to end, upgradeable to producer-deduplicated via optional `idempotencyKey`, and **FIFO per `(workflow_id, signal_name)`** ordered by monotonic `signal_id ASC`. Early signals arriving before `awaitSignal` persist as `PENDING` and are consumed immediately when the run reaches the wait (no lost-signal race). On replay, `awaitSignal` checks `suspendo_signal_waits(workflowId, name)` first: `RESOLVED` returns `resolved_payload` without touching `suspendo_signals` (D2 determinism); `TIMED_OUT` returns `null`; otherwise a single DB transaction atomically claims the earliest `PENDING` signal (`FOR UPDATE SKIP LOCKED`), marks it `CONSUMED`, and writes `RESOLVED(payload)` to `suspendo_signal_waits` — or, if no signal is pending and `deadline <= now()`, marks `TIMED_OUT` and returns `null` — or else inserts `WAITING` (pinning `deadline = clock.now() + timeout` once, never shifted on replay) and throws `WorkflowYieldedException`. For signals arriving after a workflow already reached a terminal header (`suspendo_workflows.status IN ('COMPLETED', 'FAILED')`), `sendSignal` **rejects** with a typed `SendSignalResult.WorkflowAlreadyTerminal` without inserting an orphaned `PENDING` row (matching Temporal's closed-workflow rejection and avoiding unbounded unscanned garbage); headerless/not-yet-started workflow IDs remain signalable so webhook-before-start races work. *Wakeup on multi-worker:* mirrors `TimerPoller` (D4) via a read-only at-least-once `SignalPoller` scan (or unified host-plugin wakeup loop) querying `suspendo_signal_waits` rows in `WAITING` that either have a matching `PENDING` row in `suspendo_signals` or have `deadline <= now()` (gated by Postgres `now()`, D4/D5) and invoking the host's `resume` callback; concurrent wakeups from multiple pollers are safe because consumption into `RESOLVED` is transactional and idempotent. *Human-in-the-loop example (approval gate):* an expense workflow runs `step("notify-reviewer") { mailer.sendApprovalLink(workflowId) }`, then calls `val decision = awaitSignalOrNull<ApprovalDecision>("manager-approval", timeout = 7.days)` and yields with zero parked coroutines; when the reviewer clicks approve three days later, a Ktor endpoint `POST /approvals/{id}` calls `Suspendo.sendSignal(journal, WorkflowId(id), "manager-approval", ApprovalDecision(approved = true, reviewer), idempotencyKey = requestId)`, the poller wakes the workflow, replay skips `notify-reviewer` (D2), `awaitSignalOrNull` returns the recorded `ApprovalDecision` (or `null` after 7 days to escalate), and `step("disburse")` completes the flow.

**D18 — durable queues: durable workflow dispatch with a per-queue concurrency lease gate over one additive table** (decided, issue [#91](https://github.com/suspendo-dev/suspendo/issues/91), 2026-12-03). Today Suspendo only starts workflows in-process (`Suspendo.workflow`) or on a clock tick (`SchedulePoller`, D16); an HTTP handler or parent workflow that wants to hand off background work durably without unbounded fan-out has no queue primitive. The honest core question for a workflow-native engine is what a "queue" adds beyond schedules (D16) and signals (D17) when every work item can already be a workflow run: schedules are time-driven and signals target a known `WorkflowId`, whereas a queue provides **decoupled durable dispatch with per-queue concurrency backpressure** across workers. Competitors converge on workflow-or-handler dispatch rather than a general message broker: **DBOS** registers named Postgres-backed queues (`registerQueue` + `startWorkflow(..., withQueue)`) where every queued item *is* a workflow run, adding global/per-worker concurrency caps, rate limits, priority + FIFO ordering, deduplication IDs, and no separate dead-letter table (failed items stay failed workflows); **Temporal** routes all Workflow and Activity tasks through lightweight server-managed **Task Queues** polled by workers only when they have spare capacity (pull-based backpressure, no dead-letter queue); **Restate** durably logs invocations server-side and serializes per-key work via Virtual Objects rather than exposing user-managed queue tables. *Verdict:* **go** — additive opt-in `QueueJournal` capability (same posture as `AdminWriteOps` / D12 `SideEffectJournal` / D16 `ScheduleJournal` / D17 `SignalJournal`; fail-fast `UnsupportedOperationException` on unsupported backends) implementing durable dispatch with a per-queue max-concurrency lease gate riding D5's `FOR UPDATE SKIP LOCKED` + Postgres `now()` machinery. *Minimal API (0.x):* producer-side `Suspendo.enqueue<T>(journal, queueName, payload, deduplicationKey = null, codec = JsonStepCodec): QueueItemId` persists a `PENDING` item (idempotent on `(queueName, deduplicationKey)` when provided) and returns its ID without executing the consumer inline; consumer-side code-declared `QueueSpec<T>(name, maxConcurrency, codec = JsonStepCodec, handler: suspend WorkflowContext.(T) -> Unit)` registered on a sibling `QueuePoller(journal, clock, scanInterval, queues)` (or host plugin `queues { ... }` block, matching D1/D16 so the host owns the Kotlin lambda). Each claimed item runs as a normal `Suspendo.workflow` under a deterministic `WorkflowId("queue:$queueName:$itemId")` (mirroring D16's deterministic schedule IDs), inheriting full D2/D4/D5/D8/D11/D12/D17 durability. *Storage:* one additive table `suspendo_queue_items` in the same Postgres schema (`V5__create_queue_items.sql`; SQLite auto-provisioned; `InMemoryJournal` in testkit; preserving D3 and leaving `StepStatus` unchanged): `(item_id bigserial PK, queue_name text NOT NULL, deduplication_key text NULL, workflow_id text NOT NULL UNIQUE, payload jsonb NULL, status 'PENDING'|'RUNNING'|'COMPLETED'|'FAILED', leased_by text NULL, lease_until timestamptz NULL, enqueued_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`, with a partial unique index on `(queue_name, deduplication_key) WHERE deduplication_key IS NOT NULL`, a partial FIFO index on `(queue_name, item_id ASC) WHERE status = 'PENDING'`, and a partial active-slot index on `(queue_name) WHERE status = 'RUNNING'`. Payloads reuse D7 `StepCodec` (`JsonStepCodec` default, D13 semantic JSON equality). *Concurrency, ordering, and backpressure:* `claimNextItem(queueName, maxConcurrency, workerId, leaseDuration)` checks active `RUNNING` slots (`status = 'RUNNING' AND lease_until > now()`) against `maxConcurrency` atomically under Postgres `now()`, adopting expired-lease `RUNNING` rows before claiming the oldest `PENDING` row (`ORDER BY item_id ASC FOR UPDATE SKIP LOCKED LIMIT 1`) — giving **FIFO** ordering and per-queue concurrency control with zero external coordinator. `enqueue` **always persists** as `PENDING` even when `maxConcurrency` is saturated (never rejecting producers); backpressure is enforced strictly at dispatch. *Failure semantics:* once dispatched, step retries follow D8 (`RetryPolicy` per step) and mid-run crashes are re-adopted via D5 lease expiry; if the consumer workflow exits with an unhandled failure, the item is marked `FAILED` (releasing its concurrency slot) and remains inspectable/replayable via `suspendo_workflows` and `AdminWriteOps.retry` — no queue-level auto-retry and no separate dead-letter table in 0.x. *This is NOT:* a pub/sub broker, fan-out / broadcast (each item runs exactly one consumer workflow), a cross-service message bus, or an at-least-once-dedup guarantee beyond the optional `deduplicationKey` / item ID (step idempotency stays D2's contract). *Deferred past 0.x:* priority queues, rate limiting (starts per second), per-worker concurrency caps, partitioned queues, bounded-depth `enqueue` rejection, queue-level dead-letter/retry policies, and `enqueueAndAwait` result handles. *Follow-up (2026-12-04):* the queue failure policy shipped in the M7 window (issue [#106](https://github.com/suspendo-dev/suspendo/issues/106), PR [#110](https://github.com/suspendo-dev/suspendo/pull/110)) — opt-in per-`QueueSpec` `maxFailures` retry cap with a `retryDelay` re-claim gate, the attempt counter on the item row under the unchanged deterministic workflow id (retries resume the journaled workflow), and the terminal `QueueItemStatus.DEAD` status once the cap is exceeded — `DEAD` **is** the queue-level dead-letter equivalent for now (an external dead-letter transport stays deferred), so the deferred-past-0.x list above now reduces to priority queues, rate limiting, per-worker concurrency caps, partitioned queues, bounded-depth `enqueue` rejection, and `enqueueAndAwait` result handles. *Second follow-up (2026-12-04):* `enqueueAndAwait` result handles shipped (issue [#108](https://github.com/suspendo-dev/suspendo/issues/108)) — `Suspendo.enqueueAndAwait<P, R>(journal, queueName, payload, resultStepName = null, deduplicationKey = null, codec, pollInterval = 500 ms, clock)` plus the clock-gated bounded `enqueueAndAwaitOrNull(..., timeout)` (returns `null` only on timeout, the D17 `awaitSignalOrNull` convention), backed by the new `QueueJournal.getQueueItem(itemId)` per-item read on all backends. Per the [#108](https://github.com/suspendo-dev/suspendo/issues/108) mechanism decision the wait is **caller-side polling of the item row**, not the D17 yield machinery: `WorkflowYieldedException` unwinds and replays workflow invocations only, while the `enqueueAndAwait` caller is ordinary application code (an HTTP handler, a test, a parent process) with no journal to replay — the loop re-reads the item row every documented `pollInterval` with the deadline measured on the injected `Clock` (a testkit `VirtualClock` drives timeouts without real sleeps), and because a poll is not journaled the call must never appear inside a workflow body (a crash-replayed workflow would re-poll non-deterministically, D1/D2). Terminal `FAILED` (no failure policy) / `DEAD` (past the [#106](https://github.com/suspendo-dev/suspendo/issues/106) cap) surface as the typed `QueueItemFailedException` (`status` + `attempts`; the consumer's own exception stays worker-side), `COMPLETED` returns the consumer's journaled result step (`step(resultStepName)`) decoded via the D7 codec — the same reply-by-polling shape D19 chose for updates, reused rather than reinvented. The deferred-past-0.x list now reduces to priority queues, rate limiting, per-worker concurrency caps, partitioned queues, and bounded-depth `enqueue` rejection. *Third follow-up (2026-12-05):* operator requeue shipped (issue [#122](https://github.com/suspendo-dev/suspendo/issues/122)) — `QueueJournal.requeueItem(itemId)` (`REQUEUED` / `NOT_FOUND` / `NOT_TERMINAL`) returns a terminal `FAILED`/`DEAD` item to `PENDING` with its attempt counter reset to 0, its lease cleared, and the `updated_at` written by the database clock so the item re-enters at the tail of the FIFO `(updated_at, item_id)` claim order, and `QueueJournal.countQueueItems(queueName, status)` provides the bounded per-status count gauges and admin listings need; the deterministic workflow id `queue:<queueName>:<itemId>` is unchanged, so the requeued item resumes its journaled workflow — verified end-to-end on real Postgres, including a run whose header is `FAILED` (the queue claim path never consults the run-header, and the resumed run's first re-executed step re-opens it via `Journal.markRunning`). The deferred list above shrinks by operator requeue only: queue gauges and admin routes remain deferred until issues [#123](https://github.com/suspendo-dev/suspendo/issues/123) / [#124](https://github.com/suspendo-dev/suspendo/issues/124) ship.

**D19 — updates-with-result: a minimal first-class update primitive layered on D17's storage and wakeup machinery, with the caller awaiting by polling a durable reply row** (proposed, issue [#105](https://github.com/suspendo-dev/suspendo/issues/105), 2026-12-04). The honest core question: `sendSignal` (D17) is fire-and-forget — a caller cannot ask a running workflow a question and await the answer — and because `Suspendo.workflow(...)` runs its block to completion in-process and returns nothing else, a caller whose workflow runs on another worker (the HTTP-handler-asks-a-worker case) has no question channel at all. Competitor shapes, from primary sources (verified 2026-12-04): **Temporal Updates** are a synchronous tracked request — the caller blocks until a worker accepts it (an optional `@UpdateValidatorMethod` may reject before the `WorkflowExecutionUpdateAccepted` event is written to history; without a validator every update is accepted), the update handler runs concurrently with the main workflow method, `WorkflowExecutionUpdateCompleted` records the result, `startUpdate(..., WorkflowUpdateStage.ACCEPTED)` returns a `WorkflowUpdateHandle` whose result can be fetched later (blocking handlers may await timers and conditions — async completion), update IDs provide dedup, the docs state per-execution limits on total and concurrent in-progress updates — a busy workflow is the known rejection case — plus Update-with-Start and an explicit rule that updates cannot be sent workflow-to-workflow (use an Activity instead); **DBOS** keeps inbound and outbound strictly separate: `send`/`recv` are fire-and-forget DB-backed per-topic FIFO (`recv(suspend=True)` yields the workflow), while the caller-awaits-workflow need is answered by workflow-published KV events — `set_event` inside the workflow and `DBOSClient.get_event(workflow_id, key, timeout)` blocking the caller and returning `None` on timeout — correlated results via durable state plus a caller-side wait, never an RPC into running code; **Restate** makes durable request-response the default primitive — every handler call is a durable invocation awaited inline (a handle-based variant for timeouts and idempotency keys, one-way via `.send()`), with Virtual Objects serializing per-key access and documented cross-key deadlock caveats — possible only because the runtime owns the invocation log. *Verdict:* **go with shape (a) — a first-class update primitive — implemented as the thinnest layer over D17, and explicitly NOT shape (b) as a generalized `awaitSignal` with a correlated reply payload**, because the reply channel inverts D17's model: the yield machinery (`WorkflowYieldedException`, sealed `YieldReason { Timer, Signal }`) unwinds and replays workflow invocations only, and making the producer suspend too would require a caller-side yield Suspendo does not have; instead the caller is an ordinary coroutine that **polls a durable reply row** (the DBOS `get_event` pattern), leaving the yield machinery byte-for-byte untouched. Shape (c) — read-only queries over journal state — is acknowledged as a separate, cheaper follow-up (`RunListing` / `suspendo_workflows` already answer status reads) but cannot answer "ask a running workflow a question". *API shape (0.x):* workflow side `WorkflowContext.awaitUpdate<T>(name, updateName = name)` and `WorkflowContext.awaitUpdateOrNull<T>(name, timeout, updateName = name)` — a D17-shaped wait that consumes the earliest `PENDING` update for `(workflowId, updateName)` — plus `WorkflowContext.replyUpdate(name, reply)` writing the reply onto the wait row (journaled, so every replay returns the same reply per D2); producer side `Suspendo.sendUpdate(journal, workflowId, updateName, payload, idempotencyKey = null, codec = JsonStepCodec): SendUpdateResult` mirroring `SendSignalResult` (`Accepted` / `Duplicate` / `WorkflowAlreadyTerminal`) and returning an `UpdateHandle` whose `suspend fun reply(timeout: Duration): Reply?` polls the reply column under a bounded deadline; all three ride a fail-fast `UpdateJournal` capability extending `SignalJournal` (the same posture as `SideEffectJournal` / `ScheduleJournal` / `SignalJournal` / `QueueJournal`, D12/D16/D17/D18). *Storage:* prefer reusing the two D17 tables — an update row is a signal row (same `PENDING`/`CONSUMED` lifecycle, FIFO per key, same dedup index) — with an additive migration (V7 — V6 was taken by the queue failure policy's item-attempt column) adding reply columns to `suspendo_signal_waits` (`reply_payload`, `replied_at`) and an `expires_at` to `suspendo_signals` (an update, unlike a signal, promises a reply and must not sit `PENDING` forever); `StepStatus` unchanged, SQLite auto-provisioned, testkit `InMemoryJournal` extended. *Hard parts, called out:* (1) **updates arriving while no wait is registered** persist as `PENDING` exactly like D17's early signals, bounded by `expires_at` (DB-clock gated per D4/D5) — never dropped, never executed at a random later point; the wait name is the entire validation contract — there is no Temporal-style pre-accept validator, because in the yield model acceptance and consumption are the same replay step; (2) **busy rejection — Temporal's known hard case — does not arise**: Suspendo has no concurrent update handlers to serialize (D17 rejected them for good reason), so the honest equivalent of "the workflow is busy" is buffering until its next await point — the price, stated plainly, is latency: an answer arrives only when the run next awaits, never mid-step; rejection happens only against terminal headers (D17's `WorkflowAlreadyTerminal`); (3) **dedup/idempotency**: the optional `idempotencyKey` reuses D17's partial unique index across `PENDING` and `CONSUMED` rows — duplicates return `Duplicate(originalUpdateId)` and both callers read the same journaled reply; (4) **deadlines come in pairs**: the caller-side `reply(timeout)` poll bound (returns `null` on timeout, like DBOS `get_event`) and the workflow-side wait deadline pinned once and never shifted on replay (D17); (5) **the caller waits by polling, not by yielding** — `reply(...)` is a plain polling loop usable from HTTP handlers and tests, and must never be called inside a workflow body (a polling workflow is replay-nondeterministic, D1/D2), so workflow-to-workflow request/response stays composed from two signals or is deferred — the same exclusion Temporal documents. *Deferred past 0.x:* update-with-start (a `sendUpdate` that starts the workflow if absent, mirroring Temporal), a first-class read-only query API (shape (c) as its own feature), async completion handles outliving the caller's process, and unbounded concurrent-update semantics. The same caller-awaits-a-result need appears on the queue side as D18's `enqueueAndAwait` (shipped 2026-12-04, issue [#108](https://github.com/suspendo-dev/suspendo/issues/108)) — and it reuses this reply-by-polling shape rather than inventing a second one.

## Deferred (deliberately)

- Deterministic replay of arbitrary code (Temporal/Restate-style) — investigated in [D14](#core-bets) ([#67](https://github.com/suspendo-dev/suspendo/issues/67)): **no-go** on KSP/IR compiler plugins; an opt-in detekt rule flagging non-deterministic calls inside workflow lambdas is the only realistic 0.x-era candidate (still unscheduled).
- KMP targets / native workers — investigated in [D15](#core-bets) ([#68](https://github.com/suspendo-dev/suspendo/issues/68)): **no-go for now** (JVM-first through 0.x); revisit only on concrete native-worker demand or a 1.0 `java.time` → `kotlin.time` API break.
- Alternative storage backends, multi-tenancy (for external side effects, see
  proposed [D12](#core-bets) and [Exactly-once side effects](side-effects.md)).

## Open questions

1. **Versioning** *(formerly open question 4)*: what happens to in-flight runs
   when step code changes? — proposed resolution in [D10](#core-bets) and the
   full [workflow versioning design doc](workflow-versioning.md)
   ([#49](https://github.com/suspendo-dev/suspendo/issues/49), awaiting
   decision).

### Resolved

- ~~1. Step results: kotlinx.serialization payload vs in-memory memo only~~ —
  resolved as **D7** (serialized payloads; memo-only stays a documented
  non-durable fallback).
- ~~2. Cancellation semantics: what cancels what (workflow vs step vs attempt)?~~ —
  resolved as **D9** (minimal cancellation journaling; external coroutine
  cancellation propagates without journaling `Failed`; admin `kill` marks
  unleased non-completed rows `FAILED` non-retryably; workflow-level
  `CANCELLED` status waits on
  [#60](https://github.com/suspendo-dev/suspendo/issues/60)).
- ~~3. Retry policy surface: per-step `Backoff` vs workflow-level defaults~~ —
  resolved as **D8** (per-step `RetryPolicy` / `Backoff`, defaulting to
  `RetryPolicy.none`; `StepOutcome.Failed.retryable` records whether the
  step's policy still has attempts remaining).
- ~~Payload byte-format contract: jsonb normalization vs verbatim storage across backends~~ — resolved as **D13** (byte-format is backend-defined — Postgres `jsonb` normalizes, SQLite `TEXT` is verbatim; shared contract cases compare semantic JSON equality and byte-exact assertions stay backend-specific; issue [#47](https://github.com/suspendo-dev/suspendo/issues/47)).
