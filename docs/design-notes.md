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
timers errors at the call site instead of silently dropping sleeps
(Postgres timer ops follow the step-journal work).

**D5 — recovery by lease.** Any worker can adopt workflows orphaned by a dead
process: rows carry a `lease_until` timestamp; workers claim pending/timed-out
work with `FOR UPDATE SKIP LOCKED` (Postgres). No coordinator process.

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
   later replay re-executes it.
3. Retry policy surface: per-step `Backoff` vs workflow-level defaults.
4. Versioning: what happens to in-flight runs when step code changes?
