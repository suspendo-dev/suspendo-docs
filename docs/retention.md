# Journal retention

> **Opt-in, bounded deletion of terminal-run history — what is pruned, what never is, how to run a prune, and what to check before turning it on.**

Suspendo journals into your own database and never deletes on its own: every `COMPLETED` step, `FIRED` timer, `CONSUMED` signal, resolved wait, journaled side effect, and terminal queue item stays forever, because replay ([D2](design-notes.md#core-bets)) is read-the-journal. A deployment that runs for months accumulates closed-run history nothing reads. Journal retention ([D20](design-notes.md#core-bets)) is the operator lever that changes this — deliberate deletion of terminal-run history in bounded batches, with the guards deletion needs so it cannot destroy crash safety. The library never deletes anything unless you call the prune API or enable a host-scheduled prune; there is no default retention, and keep-everything remains the behavior until you ask.

## Why the journal grows

Every feature appends rows keyed by the run's workflow id, and until M9 nothing ever removed them:

| Feature | Table | What accumulates |
|---|---|---|
| Steps | `suspendo_step_journal` | one `COMPLETED` / `FAILED` row per step execution, kept for replay |
| Durable timers ([D4](design-notes.md#core-bets)) | `suspendo_timer_journal` | `SCHEDULED` and `FIRED` timer rows |
| Signals ([D17](signals.md)) | `suspendo_signals` | `PENDING` and `CONSUMED` rows — a terminal run consumes nothing more |
| Signal waits | `suspendo_signal_waits` | `WAITING`, `RESOLVED`, and `TIMED_OUT` wait rows |
| Updates ([D18](updates.md)) | `suspendo_signals`, `suspendo_signal_waits` | update rows and their durable replies (`reply_payload`) |
| Side effects ([D12](side-effects.md)) | `suspendo_side_effect_journal` | `INTENT_RECORDED`, `COMPLETED`, and `FAILED` intent rows |
| Queues ([D18](queues.md)) | `suspendo_queue_items` | the run's items in every status arm, `PENDING` through `DEAD` |

The run header itself — `suspendo_workflows` — is one row per workflow id, and its `updated_at` is the timestamp of the last verdict write (`COMPLETED` / `FAILED`).

## What is pruned, what never is

A run is prunable only when both hold:

1. its `suspendo_workflows` header is **terminal** — `COMPLETED` or `FAILED`; and
2. it has been terminal for **longer than the cutoff** — `updated_at <= now() - retention` on the backend's clock.

For a prunable run the prune deletes its children by feature — steps, timers, signals (both statuses), signal waits (durable replies included), side-effect rows (never `INTENT_RECORDED` ones — see below), and all of the run's queue items (matched by the run's `workflow_id`, whatever status each item is in) — then deletes the header. Never pruned, at any age:

- **Non-terminal runs.** A `RUNNING` header is never a candidate. An abandoned run is recovered by `AdminWriteOps.kill` (terminal from that instant) and becomes prunable by the *next* prune's cutoff — never deleted mid-flight.
- **Unknown-outcome side-effect intents.** `INTENT_RECORDED` rows ([D12](side-effects.md)) survive their run's prune even when the run is terminal and ancient — they are evidence awaiting manual resolution, deleted under a per-row status filter. `SideEffectResolutionOps` keeps resolving them after the header is gone, because its guard reads the row, not the header.
- **Schedules.** `suspendo_schedules` is configuration, not run history, and is never touched; a pruned tick header degrades safely because the [schedule overlap check](scheduled-workflows.md) treats a missing header as not-running.

Everything else that ages past the cutoff is fair game — that is the deal retention makes. The next sections describe the guards that make it safe.

## How time is judged

The **backend clock only**. Postgres computes the cutoff as `now() - retention` inside the prune/count SQL (the D4/D5 database-clock posture — the application never passes timestamps for clock-owned columns); SQLite judges with its journal's injected [`Clock`](sqlite-journal.md#clock-contract-divergence-from-postgres) (`Clock.system` by default, a virtual clock in tests). You always pass a `Duration` — the cutoff — never an application-computed `Instant`, so no call site can smuggle the application clock into the decision. Clock skew between your application servers is irrelevant to the cutoff; multi-clock deployments only need the clocks that write verdicts.

## Running a prune

### Dry run first

`Suspendo.countPrunable(journal, retention)` answers, without deleting anything, how many terminal runs a cutoff would prune right now — the cheap candidate count. Always run it before the first real prune, and re-run it after config changes:

```kotlin
import kotlin.time.Duration.Companion.days

val prunable: Int = Suspendo.countPrunable(journal, retention = 7.days)
```

### The batch loop

`Suspendo.prune` deletes **at most** `batchSize` runs per call — oldest header write first, each run in its own transaction — and returns the honest per-table outcome. To drain a backlog, repeat calls until a batch comes back below the batch size:

```kotlin
import dev.suspendo.core.DEFAULT_PRUNE_BATCH_SIZE
import dev.suspendo.core.PruneResult
import kotlin.time.Duration.Companion.days

// One bounded batch — default batch size 100 (DEFAULT_PRUNE_BATCH_SIZE)
val result: PruneResult = Suspendo.prune(journal, retention = 7.days)

// Drain: repeat until a batch prunes fewer runs than its size
while (true) {
    val batch = Suspendo.prune(journal, 7.days)
    if (batch.prunedRuns < DEFAULT_PRUNE_BATCH_SIZE) break
}
```

Every count in `PruneResult` is the number of rows the call **actually deleted** (`executeUpdate` counts, not candidates selected), so two concurrent prunes converge without double-counting:

```kotlin
public data class PruneResult(
    val prunedRuns: Int,         // run headers deleted (the unit of counting)
    val stepsDeleted: Int,       // suspendo_step_journal
    val timersDeleted: Int,      // suspendo_timer_journal
    val signalsDeleted: Int,     // suspendo_signals, both statuses
    val signalWaitsDeleted: Int, // suspendo_signal_waits, replies included
    val sideEffectsDeleted: Int, // suspendo_side_effect_journal, never INTENT_RECORDED
    val queueItemsDeleted: Int,  // suspendo_queue_items
    val eventsDeleted: Int,      // suspendo_workflow_events (D21)
)
```

A negative `retention` or a non-positive `batchSize` fails fast with `IllegalArgumentException`; calling either entry point on a journal that does not implement `RetentionOps` fails fast with `UnsupportedOperationException` (the established optional-capability posture — `PostgresJournal`, `SqliteJournal`, and the testkit `InMemoryJournal` all implement it). Both entry points — and `RetentionOps.prune` / `countPrunable` on the capability itself — also take a `kotlin.time.Duration` ([#252](https://github.com/suspendo-dev/suspendo/issues/252), [D23](design-notes.md#core-bets)): `Suspendo.prune(journal, 7.days)` converts and delegates to the `java.time.Duration` original, and `Duration.INFINITE` (or its negation) fails fast with `IllegalArgumentException`.

### The scheduled prune is an explicit opt-in

Neither host ever schedules a prune unless you ask. Enabling it means accepting, deliberately: deletion is deletion (no archival copy is kept), keep-everything ends, and the [consequences](#consequences-to-accept) below become the standing behavior of the deployment. Both hosts default off; both loops share the same semantics — bounded batches drained within a tick (capped at 100 batches per tick, so a giant backlog can never hold the loop forever; the remainder waits for the next tick), a failing prune logged and isolated (it ends the tick, never the loop, and is retried on the next tick), and cancellation before the worker drain at shutdown.

**Ktor** — the `retention { ... }` block on the [plugin](ktor-plugin.md#retention-scheduled-prune) is opt-in by presence: no block, nothing scheduled. `retention` is **required** (there is no default retention; enabling the block without a positive duration fails fast at install):

```kotlin
install(Suspendo) {
    this.journal = journal
    retention {
        retention = 30.days         // required — D20 fixes no default retention
        batchSize = 100             // optional — default: DEFAULT_PRUNE_BATCH_SIZE (100)
        pruneInterval = 5.minutes   // optional — default: 5 minutes
    }
}
```

The loop's job is exposed as `application.attributes[SuspendoRetentionPrunerJobKey]` and is cancelled at `ApplicationStopping`, before the workers drain.

**Spring Boot** — the `SuspendoRetentionPruner` loop is hosted in `SuspendoPollers` / `SuspendoLifecycle` exactly like the pollers, and the property gate is `suspendo.retention.enabled` (default `false`; absent or `false` → nothing is scheduled):

```yaml
suspendo:
  retention:
    enabled: true                 # default false — the explicit opt-in
    retention-millis: 2592000000  # required when enabled — D20 fixes no default retention (30 days here)
    batch-size: 100               # optional — default 100
    prune-interval-millis: 300000 # optional — default 300000 (5 minutes)
```

Starting the context with the loop enabled but `retention-millis` absent or non-positive fails fast at startup. See [Spring integration: retention](spring-integration.md#retention-scheduled-prune) for the bean-level variant.

### Admin routes

With [`admin { ... }`](ktor-plugin.md#admin-routes-run-listing-over-http) enabled, two operator routes are mounted under the same `basePath` as the run-listing routes:

| Route | Success | Errors | Console form |
|---|---|---|---|
| `GET {basePath}/retention/count?retention=PT168H` | `200` — `{"prunable": N}`, the dry run; deletes nothing | `400` missing / unparsable / negative `retention` (an ISO-8601 duration); `501` journal lacks `RetentionOps` | Count (dry run) |
| `POST {basePath}/retention/prune?retention=PT168H&batchSize=100` | `200` — the full per-table `PruneResult` counts; executes exactly **one** bounded prune | `400` invalid `retention` or non-positive `batchSize`; `501` journal lacks `RetentionOps` | Prune one batch |

`batchSize` defaults to 100 when absent and is capped at 1000 per request — a large backlog is drained by repeating the call, not by one giant delete. Protect `{basePath}` in production like the rest of the admin surface.

The last column is the opt-in [web console](console.md#retention) (ships in 0.12.0), whose Retention page mirrors both routes as plain forms over the same `RetentionOps` capability — on its own `basePath`, without `admin { ... }`. The dry run is a **Count** form that deletes nothing; **Prune one batch** executes exactly one bounded prune with the same `batchSize` default and cap, and returns the per-table counts as a message on the redirected page instead of a JSON body. The page states the no-prune-all posture itself: there is no button that deletes everything. Its scheduled-prune line reports only what the console can observe — whether the Ktor `retention { ... }` loop registered in the same application (never its configured retention or batch size; a Spring-hosted pruner is invisible to it) — and the page cannot start, stop, or reconfigure that loop.

### Micrometer meters

With [`suspendo-micrometer`](metrics.md#retention-meters) bound, two meters expose the story: the gauge `suspendo.retention.prunable` (base unit `runs`) re-runs the dry run on every scrape with the retention configured at bind time, and the counter `suspendo.retention.pruned` accumulates what prune loops actually deleted, one series per `table` tag value — `runs`, `steps`, `timers`, `signals`, `signal_waits`, `side_effects`, `queue_items`, `events` — all eight created at zero at bind time so the tag domain is visible before the first prune. Under Spring Boot with the [metrics opt-in](metrics.md) (`suspendo.metrics.enabled: true`, a `MeterRegistry` bean present), the retention meters are autoconfigured beside the pruner and the counter feeds itself through the registered `SuspendoPruneListener`; the Ktor loop does not report to the counter yet — bind the `SuspendoRetentionMetrics` binder yourself and call `incrementPruned(result)` if you need the series there. The gauge works the same way on both hosts once bound.

## What the caller sees

Anything still polling a row a prune deletes gets a **typed failure, immediately — never a spin until its timeout** ("vanished after seen", D20):

| Caller | Outcome when its row is pruned mid-poll |
|---|---|
| `Suspendo.enqueueAndAwait` / `enqueueAndAwaitOrNull` | throws `QueueItemPrunedException(itemId, queueName)` the moment the item row is gone |
| `UpdateHandle.reply` | throws `UpdateReplyPrunedException(updateId)` the moment the reply row is gone |

An awaited queue item or a polled update provably existed (the caller only ever holds an id minted by an accepted enqueue or update), so a missing row during the poll is always a prune and surfaces at once. `null` stays reserved for the timeout: `enqueueAndAwaitOrNull` and `UpdateHandle.reply` return `null` **only** when their deadline elapsed, exactly as before — a prune never masquerades as a timeout, and a timeout never masquerades as a prune. The underlying update lookup widened to a sealed `UpdateReplyLookup` (`Awaiting` / `Replied` / `Missing`) so the poll can tell the two nulls apart.

## Safety guarantees

Deletion is the one journal operation that could destroy crash safety, so the prune is guarded on every axis:

- **Children first, header last, one transaction per run.** Each run's deletes commit as a single transaction — children first, header last — so no lock is held longer than one run's worth of deletes. A crash mid-prune rolls the current run's transaction back (children reappear; the header went last): **no orphans by construction**, and the next prune simply re-selects the still-terminal run. Headerless child rows from journals that predate the run header are invisible to a header-driven selection and never touched.
- **Retry vs prune: exactly one wins.** `AdminWriteOps.retry` (flip a `FAILED` run back to `RUNNING`) and a prune of the same run serialize on the same locks — both take the run's child row locks before the header lock. If the retry won, the header reads `RUNNING` and the prune rolls that run's transaction back (children restored); if the prune won, the retry finds zero step rows and answers `NOT_FOUND`, and its header write never resurrects a pruned run.
- **The guarded replay start.** A run re-invoked **after** a prune committed is a clean first run — no header, no children, nothing to replay. And a replay whose journal is pruned **mid-flight** aborts without writing: until an invocation's first `markRunning` (which flips the header to the prune-excluded `RUNNING`), the engine touches the header before every journaled access (`Journal.touchWorkflowHeader`), and a touch that finds no row after the invocation had already observed the run's history aborts with `WorkflowHistoryPrunedException(workflowId)` — never a write over emptied history, never a resurrected header whose completed steps are gone. Host-side finalization goes through the same guard, so a pruned run cannot come back to life even as `COMPLETED`. On the Postgres backend the same guarded start also carries the admin fence (issue #223): a stale writer whose view of the run predates an admin `kill`/`retry` — which bump the header's `fence` — aborts with `WorkflowFenceChangedException` before its write lands; see [Postgres journal: workflow run-header](postgres-journal.md#workflow-run-header). The residue a fresh start can leave is one inert header (see [consequences](#consequences-to-accept)).

## Consequences to accept

Retention is honest about what bounded deletion costs. Three consequences are pinned behavior, not bugs:

- **Touches reset the retention clock.** Every replay guard touch freshens the header's `updated_at`. A terminal-header run kept alive by wake-up loops (`delayUntil` / `awaitSignal` re-invocations) touches on each wake and stays unprunable for as long as it keeps being re-invoked — a run someone keeps resuming is not "closed history". If you want such runs pruned, stop re-invoking them and let the cutoff pass. Reads never do this: the [D24](design-notes.md#core-bets) query surface touches no header by design — a [`Suspendo.queryRun`](run-query.md) snapshot (or the admin route over it) answers from plain scans, so a dashboard polling closed runs cannot reset the clock, only a genuine re-invocation can.
- **A wake-up row pruned in the yielded gap leaves the run unresumable-but-terminal.** If a timer/signal wake-up row is pruned while its run sits yielded, nothing will re-invoke that run; it stays terminal in the journal until its cutoff passes and the next prune removes it. This is accepted, documented behavior — not a crash-safety hole.
- **A fresh start on a pruned id that crashes before its first write leaves one inert header.** The run-start guard pays one touch before anything else; a start that crashes between that touch and its first `markRunning` leaves a `RUNNING` header with zero step rows — unprunable (non-terminal), invisible to the [run listing](ktor-plugin.md#the-runlisting-capability) (which groups step rows), and resumable only by re-invoking the id. One inert row is the only residue.

**Workflow id reuse.** A user-chosen `WorkflowId` becomes free once its run is pruned: starting the same id again is a **first run** — no header, no children, nothing to replay ([D2](design-notes.md#core-bets) replay is per-journal-content, and the journal is empty). Dedup keys free up the same way: a pruned queue item releases its `(queue_name, deduplication_key)`, and a pruned run releases its signal idempotency keys — dedup protection spans the retained lifetime, stated rather than hidden. Deterministic ids never repeat, so pruning is invisible to them: `queue:<queueName>:<itemId>` (the bigserial item id is never reused) and `schedule:<id>:<epochSecond>` (the tick's epoch second never recurs).

## Operator checklist before enabling

1. **Pick a cutoff longer than your longest `enqueueAndAwait` / `UpdateHandle.reply` wait.** A caller still polling when the row goes gets the typed prune exception of the previous section — legal, but surprising; a cutoff past every wait makes it unreachable in practice.
2. **Confirm no unknown-outcome side effects are pending.** `SideEffectResolutionOps.countUnknownSideEffects() == 0` (or `GET {basePath}/side-effects/unknown` empty). `INTENT_RECORDED` rows survive the prune regardless, but resolve them before turning deletion on — they are unresolved evidence, not garbage.
3. **Take the usual backup.** Deletion is deletion — retention is not archival; nothing is copied anywhere before removal.
4. **Dry-run count first.** `Suspendo.countPrunable` / `GET {basePath}/retention/count` with your intended cutoff; sanity-check the number against how long you have been running without pruning.
5. **Watch the counter on the first real prune.** `suspendo.retention.pruned` (per `table`) and the `suspendo.retention.prunable` gauge falling toward its steady state confirm the loop is behaving before you leave it unattended.

## Backends and migrations

- **Postgres (`suspendo-postgres`)** — apply the additive migration resource `db/V8__retention_indexes.sql` (the `RETENTION_DDL_RESOURCE` constant on `PostgresJournal`) **after** `db/V1__create_step_journal.sql` and `db/V4__create_signals.sql`, before calling `Suspendo.prune` / `Suspendo.countPrunable`. V8 adds exactly two indexes: a partial prunable-candidates index `suspendo_workflows_prunable` on `(updated_at ASC) WHERE status IN ('COMPLETED', 'FAILED')` — terminal rows are the long-term minority and `RUNNING` rows never enter it — and `suspendo_signals_workflow` on `(workflow_id)`. Every other child delete is already served, because `workflow_id` prefixes the primary keys of the step/timer/side-effect/signal-wait tables and `suspendo_queue_items.workflow_id` is `UNIQUE`. As always, Postgres is **never** auto-migrated by the module — see [Postgres journal](postgres-journal.md).
- **SQLite (`suspendo-sqlite`)** — nothing to do. SQLite keeps its no-migration-files contract and provisions the equivalent indexes in place when the journal opens; the retention age is judged by the journal's injected `Clock` (the documented [embedded-backend divergence](sqlite-journal.md#clock-contract-divergence-from-postgres)). See [SQLite journal](sqlite-journal.md).
- **Testkit** — the in-memory `InMemoryJournal` implements `RetentionOps` too, and the shared retention contract (including run-start-vs-prune ordering) is pinned on all three backends, so [testkit](testkit.md) exercises the same protocol your database runs.

## What this is NOT

- **Not archival.** Deletion is deletion — pruned history is not exported, copied, or recoverable from the journal. If you need closed-run history beyond the cutoff, take a database backup (or export before pruning); an archival/export escape hatch is deferred past 0.x.
- **Not per-workflow policies.** One cutoff per journal — no per-workflow, per-queue, or per-tenant retention policies in 0.x.
- **Not a way to delete live runs.** Non-terminal runs are never pruned; the path out for a stuck run is `AdminWriteOps.kill`, and the next prune cleans up after it.
- **Not per-step TTLs.** The unit of deletion is the whole terminal run, not individual steps.

The deferred list ([D20](design-notes.md#core-bets)): archival/export of pruned history, per-workflow or per-tenant retention policies, deleting non-terminal runs, per-step TTLs, and always-on pruning without an explicit host opt-in.
