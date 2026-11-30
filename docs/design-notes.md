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

*(D9 — cancellation semantics — is tracked separately under
[open question 2](#open-questions) /
[#45](https://github.com/suspendo-dev/suspendo/issues/45).)*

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
for strict environments). Automatic migration, bytecode hashing, and
workflow-level pinned version routing (`suspendo_workflows` table + single-JAR
version router) are deferred to v2. Full problem taxonomy, competitor research,
option analysis, worked examples, and minimal M-scope live in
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
shut me down" cannot mistake a durable step failure for a shutdown. The two
meanings are told apart structurally: a `TimeoutCancellationException` is
treated as our timeout only while the workflow coroutine is still active, so an
external cancellation — host shutdown, admin kill, or an outer `withTimeout`
cancelling the whole workflow, which also arrives as a
`TimeoutCancellationException` — always propagates without journaling
`Failed`. Timeout does **not** un-happen anything: cancellation is cooperative
and stops the block at its next suspension point, but a side effect already
performed has happened, and the retry (or a later replay) runs on top of it —
the D2 idempotency contract applies with extra force to any step that sets a
`timeout`. Implementation note: the block's failure crosses the `withTimeout`
boundary as a captured value rather than a rethrown exception, because kotlinx
stack-trace recovery clones every exception crossing a coroutine boundary and
D8 pins the original-exception-identity contract.

## Deferred (deliberately)

- Deterministic replay of arbitrary code (Temporal/Restate-style) — needs
  codegen or a compiler plugin; revisit post-M2 as an optional strict mode.
- KMP targets (engine logic is platform-free; Postgres driver and timers are
  not) — JVM first.
- Alternative storage backends, exactly-once *external effects* (vs exactly-once
  *steps*), multi-tenancy.

## Open questions

1. ~~Step results: kotlinx.serialization payload vs in-memory memo only~~ —
   resolved as D7 (serialized payloads; memo-only stays a documented
   non-durable fallback).
2. Cancellation semantics: what cancels what (workflow vs step vs attempt)?
   Minimal M1 posture (implemented in the step engine): a
   `CancellationException` escaping a step body propagates **without**
   journaling `Failed` — a cancelled step is unfinished, not failed, so a
   later replay re-executes it. For admin `kill` (M2), we chose the
   no-protocol-change posture: `Completed` remains the only terminal status in
   `StepStatus`; `kill` marks non-completed steps `FAILED` (`retryable = false`,
   `killed by admin`), clears any expired lease, refuses live-leased runs
   (`409 Conflict`), and `PostgresJournal.claimNext` skips killed rows. A
   dedicated `CANCELLED` status remains a future protocol-change option if
   preemptive cancellation of live-leased runs is needed. Per-step `timeout`
   (D11) refines this posture on one axis: the engine's **own** timeout
   cancellation is converted to a journaled `Failed`, while every external
   cancellation of the run — host shutdown, admin kill, an outer `withTimeout`
   — still propagates without journaling.
3. ~~Retry policy surface: per-step `Backoff` vs workflow-level defaults~~ —
   resolved as D8 (per-step `RetryPolicy` / `Backoff`, defaulting to
   `RetryPolicy.none`; `StepOutcome.Failed.retryable` records whether the
   step's policy still has attempts remaining).
4. Versioning: what happens to in-flight runs when step code changes? —
   proposed resolution in [D10](#core-bets) and the full
   [workflow versioning design doc](workflow-versioning.md)
   ([#49](https://github.com/suspendo-dev/suspendo/issues/49), awaiting decision).
