# Ktor plugin

> **Worker lifecycle for Ktor — start with the app, drain on shutdown.**

The `suspendo-ktor` module wires Suspendo's worker coroutines into the Ktor application lifecycle (design notes, [D6](design-notes.md)): they start when the application starts and drain cleanly on shutdown — the same shape as the Kubernetes readiness/drain model. The plugin starts no adoption loop today: the workers poll a stub that always reports "no work", so nothing is pulled from the journal and no orphaned run is adopted by installing the plugin (see [Workers today: no adoption loop](#workers-today-no-adoption-loop)).

## Install

```kotlin
install(Suspendo) {
    journal = PostgresJournal(dataSource)
    workers = 4                      // default: CPU count
    drainTimeout = 30.seconds        // default: 30 s
}
```

- `journal` — the journal (a `dev.suspendo.core.Journal`) Suspendo operates
  on: workflows' steps, pollers, and admin routes read and append to it (the
  placeholder workers poll nothing today). Required; installing without one
  fails at startup.
- `workers` — number of placeholder worker coroutines; they pull nothing today (no adoption loop is wired — see [Workers today: no adoption loop](#workers-today-no-adoption-loop)).
- `drainTimeout` — upper bound for the shutdown drain.
- `admin { ... }` — optional; enables the admin routes (the reads, plus the write routes when the journal implements `AdminWriteOps`)
  (see [Admin routes](#admin-routes-run-listing-over-http)).
- `timers { ... }` — optional; runs the durable-sleep poller with the
  application, cancelled before the shutdown drain
  (see [Timer poller wiring](timer-poller-wiring.md)).
- `retention { ... }` — optional; runs the drain-aware scheduled prune loop
  (design notes, [D20](design-notes.md)), cancelled before the shutdown drain
  (see [Retention: scheduled prune](#retention-scheduled-prune)).

A failing scan never stops a plugin-hosted poller: every scan loop (timers, schedules, signals, queues) delivers a non-cancellation failure of one scan to the plugin scope's `CoroutineExceptionHandler` — logged — and keeps scanning on its interval (issue [#174](https://github.com/suspendo-dev/suspendo/issues/174)), so a database blip can no longer silently disable wake-ups until restart.

## Workers today: no adoption loop

The plugin starts no adoption loop: the `workers` coroutines poll a stub that always reports "no work", so no orphaned run is ever adopted by installing the plugin and nothing pulls work from the journal on the plugin's side. `workers` (default: CPU count) currently sizes only these placeholder coroutines and the shutdown drain. A host that wants crash recovery starts the real adoption loop itself — [PostgresWorker](postgres-journal.md#lease-based-recovery) over a `PostgresJournal` on a scope it owns, exactly the loop the [ktor-postgres example](https://github.com/suspendo-dev/examples/tree/main/ktor-postgres) runs alongside the plugin (the example writes that same loop out with the public claim APIs so its adoption log lines stay explicit):

```kotlin
val worker = PostgresWorker(journal) {   // the workflow body: suspend WorkflowContext.() -> Unit
    step("charge") { /* idempotent work */ }
    step("notify") { /* idempotent work */ }
}
scope.launch { worker.run() }            // claims due or lease-expired runs (D5), replays with a lease heartbeat
```

## Shutdown: what happens, in order

When the server stops (`server.stop(gracePeriod, timeout)`), the sequence is:

1. **Ktor drains requests** — the engine stops the connectors and waits for
   in-flight *requests* up to `gracePeriod` (force-cancelling at `timeout`).
2. **Suspendo drains work** — Ktor then raises `ApplicationStopping`, and the plugin runs the worker drain inside that handler: the worker coroutines stop polling and are released, with the wait bounded by `drainTimeout`. Nothing is in flight from Suspendo's side today (the workers pull no work), so the drain is bounded bookkeeping rather than a step gracedown — its contract matters the day a real claim loop is wired. The handler blocks the stopping thread, so `stop(...)` does not return while the worker coroutines are alive. With the `timers { ... }` block enabled, the plugin cancels the timer poller *before* this drain, so no new runs are resumed while the workers wind down — and the `retention { ... }` prune loop (issue [#120](https://github.com/suspendo-dev/suspendo/issues/120)) is cancelled at the same point, before the drain.
3. **Backstop** — on `ApplicationStopped` the plugin closes the worker host
   again, so no worker coroutine can outlive the application.

The drain bound is enforced by the plugin, not by `stop(...)`'s own timeout:
a drain that overruns makes the process outlive the `stop(...)` limits.
Size `drainTimeout` to fit your termination budget — including the
orchestrator's (e.g. Kubernetes `terminationGracePeriodSeconds`); a drain
cancelled mid-way aborts in-flight steps at the point they reached (safe by
the journal protocol, but wasteful).

An embedded server's wall-clock shutdown is therefore roughly
`gracePeriod (+ timeout) + drain`.

## Admin routes: run listing over HTTP

Read-only observability routes over the journal's `RunListing` capability
(issue #28), **disabled by default** — an operator opts in explicitly:

```kotlin
install(Suspendo) {
    journal = PostgresJournal(dataSource)
    admin {
        basePath = "/admin"   // default
    }
}
```

- `GET {basePath}/runs` — JSON array of run summaries: workflow id,
  per-status step counts, last activity, lease pair (each field present
  only where the backend reports it honestly).
- `GET {basePath}/runs/{workflowId}` — one run summary.
- `GET {basePath}/runs/{workflowId}/snapshot` — one run's typed snapshot: the
  run header (`status`, `updatedAt`, `fence`), payload-less step rows, the
  pending timers with their deadlines, and the open waits (issue #278; the
  shape is [`Suspendo.queryRun`](run-query.md)'s answer).
- `POST {basePath}/runs/{workflowId}/retry` — clears any expired lease and
  marks failed steps retryable so a worker adopts the run again. Completed
  steps stay skipped on replay. The retry bumps the run header's admin fence
  (issue #223): a stale writer that saw the run before the retry is fenced
  off and cannot write into the freshly reopened run.
- `POST {basePath}/runs/{workflowId}/kill` — marks non-completed steps as
  non-retryable failures (`FAILED`, `retryable = false`, `killed by admin`)
  and clears any expired lease so `claimNext` never adopts the run again.
  Completed steps are untouched. A killed run stays dead (issue #223): the
  kill bumps the run header's monotone admin fence, and any writer that saw
  the run before the kill is fenced off — its next journaled step write
  aborts with `WorkflowFenceChangedException` ("the admin verdict stands;
  re-adopt or retry the run") instead of resurrecting the killed run, and the
  queue poller's boundary header verdict is skipped the same way.

The same `admin { ... }` block also mounts the schedule operator routes over
`dev.suspendo.core.ScheduleJournal` (list, pause, resume, trigger, delete,
backfill — issue #292) — see the
[scheduled workflows guide's admin routes section](scheduled-workflows.md#admin-http-routes)
— the queue operator routes over `dev.suspendo.core.QueueJournal` (issue #124)
— see the [queues guide's admin surface section](queues.md#admin-surface) —
and the retention operator routes over `dev.suspendo.core.RetentionOps` (issue
[#120](https://github.com/suspendo-dev/suspendo/issues/120)):

- `GET {basePath}/retention/count?retention=PT168H` — the dry run: how many
  terminal runs the given cutoff (an ISO-8601 duration) would prune right
  now. Deletes nothing.
- `POST {basePath}/retention/prune?retention=PT168H&batchSize=100` — executes
  exactly one bounded prune and returns the per-table deleted counts
  (`prunedRuns`, `stepsDeleted`, `timersDeleted`, `signalsDeleted`,
  `signalWaitsDeleted`, `sideEffectsDeleted`, `queueItemsDeleted`);
  `batchSize` defaults to 100 and is capped at 1000.

Status codes:

| Route | 200 / 202 | 404 | 409 | 501 |
|---|---|---|---|---|
| `GET {basePath}/runs` | `200` JSON array | — | — | lacks `RunListing` |
| `GET {basePath}/runs/{workflowId}` | `200` run summary | unknown id | — | lacks `RunListing` |
| `GET {basePath}/runs/{workflowId}/snapshot` | `200` run snapshot (header, steps, timers, open waits) | never-started id (no header and no child rows) | — | lacks `RunQuery` |
| `POST {basePath}/runs/{workflowId}/retry` | `202` accepted | unknown id | live lease held | lacks `AdminWriteOps` |
| `POST {basePath}/runs/{workflowId}/kill` | `202` accepted | unknown id | live lease held | lacks `AdminWriteOps` |
| `GET {basePath}/queues` | `200` JSON array of registered queues with `depth` and `dead` counts | — | — | lacks `QueueJournal` |
| `GET {basePath}/queues/{queueName}/items?status=&limit=` | `200` JSON array (`limit` default 50, capped 500) | unknown queue | — | lacks `QueueJournal` |
| `POST {basePath}/queues/{queueName}/items/{itemId}/requeue` | `202` requeued | unknown item | not a requeueable terminal state (`FAILED`/`DEAD` only) | lacks `QueueJournal` |
| `POST {basePath}/queues/{queueName}/items/{itemId}/dead-letter` | `202` dead-lettered | unknown item | item already terminal — `deadLetterItem` would be a no-op | lacks `QueueJournal` |
| `GET {basePath}/retention/count?retention=` | `200` prunable-run count (dry run — deletes nothing) | — | — | lacks `RetentionOps` |
| `POST {basePath}/retention/prune?retention=&batchSize=` | `200` per-table `PruneResult` counts (one bounded prune) | — | — | lacks `RetentionOps` |

The queue item routes additionally answer `400` for an invalid `itemId` path
segment or an invalid `status` / `limit` query value. The retention routes
answer `400` for a missing, unparsable, or negative `retention` (an ISO-8601
duration, parsed with `java.time.Duration.parse`) or an invalid `batchSize`
(a positive integer, capped at 1000).

Most of the operations in this table are also offered by the opt-in [web console](console.md#console-forms-and-the-admin-routes) (since 0.12.0) as plain HTML forms over the same capabilities — its forms-versus-routes table lists which, and which operations have no console form.

Enabling admin with a journal that does not implement `RunListing` fails fast
at startup with a clear message. Write routes bind optionally to
`dev.suspendo.core.AdminWriteOps` (implemented by `PostgresJournal`, absent
on `InMemoryJournal`): when absent, read routes work normally and write
routes answer `501`.

The snapshot route binds the same way to `dev.suspendo.core.RunQuery` (implemented by `PostgresJournal`, `SqliteJournal`, and the testkit `InMemoryJournal`): when absent it answers `501` while the other routes work normally; the full snapshot contract lives on [run queries](run-query.md).

Responses go through Ktor's standard JSON content negotiation; the plugin
installs kotlinx-serialization JSON when admin is enabled. If you configure
your own `ContentNegotiation`, install it **after** `install(Suspendo)` so
your configuration wins.

Deliberate scope choices:

- **Single-run lookup reuses `runs()`** and filters by workflow id, rather
  than extending the `RunListing` capability with a new member. The smaller
  blast radius wins: no core/contract/backend changes for a lookup admin
  tooling calls, not a hot path.
- **Kill semantics (M1-simple, no protocol change).** `Completed` remains the
  only terminal status in the `Journal` protocol (`StepStatus` is unchanged).
  `kill` marks non-completed steps `FAILED` with `retryable = false` and
  releases any expired lease, and `PostgresJournal.claimNext` skips killed
  rows. Runs holding a live lease are refused with `409 Conflict` rather than
  silently overridden (an active worker may still finish its in-flight step).

Protect `{basePath}` in production (auth middleware or network policy) —
the routes expose journal state to anyone who can reach them.

A web console over these same surfaces has shipped since 0.12.0 as the optional `suspendo-console` module ([web console](console.md), design notes [D25](design-notes.md#core-bets)): a second opt-in install in this same Ktor application — `install(SuspendoConsole) { journal = ... }`, independent of `install(Suspendo)` and of the `admin { ... }` block — your own middleware guards it (the console ships no auth of its own), server-rendered HTML with no JavaScript, reading and writing the same core capabilities these routes read and never their HTTP. Its forms mirror the run list, the per-run snapshot with retry/kill, the queue item requeue and dead-letter, the schedule pause/resume/trigger/backfill, the side-effect resolution, and the retention count and prune operations (queue pause/resume and schedule delete have no console form); the JSON contracts above are unchanged. Freshness is the reload — there are no live updates.

### The RunListing capability

The read API behind the run routes (issue #26): list the workflow runs a journal currently stores, one summary per run — the foundation the admin endpoints and the metrics page build on. Journals opt in via the optional `dev.suspendo.core.RunListing` capability (the same pattern as the `StepStatusCounts` capability behind the [Micrometer gauges](metrics.md)); it is deliberately not part of the journal protocol, because its lease and timestamp fields are backend-defined.

```kotlin
val runs: List<RunSummary> = journal.runs()
```

Each `RunSummary` carries:

| Field | Meaning |
|---|---|
| `workflowId` | the listed workflow run |
| `statusCounts` | stored step rows per status (statuses without rows are absent, not zero) |
| `lastActivityAt` | when the run's journal state was last written, in the backend's clock |
| `leasedBy` | worker holding the run's active lease, or `null` |
| `leaseUntil` | when that lease expires, or `null` |

Runs are listed in deterministic `workflowId` order — the stable order admin tooling renders.

Both the route and the capability take optional filters (issue [#287](https://github.com/suspendo-dev/suspendo/issues/287)): `GET {basePath}/runs?since=<ISO-8601 instant>&limit=<positive integer>` and `journal.runs(RunListFilter(since = ..., limit = ...))` list only runs whose `lastActivityAt` is **strictly after** `since` — a keyset cursor: re-fetch with the previous page's last `lastActivityAt` and it is never repeated — capped at `limit` rows of the same deterministic order. Every SQL backend applies both inside its query (`HAVING max(updated_at) > ?` / `LIMIT ?`), never by trimming an unbounded result, and an absent parameter means unfiltered — the route deliberately has no default page size. An invalid value answers `400` before the journal is consulted; a non-positive `limit` fails the capability call fast; the testkit `InMemoryJournal`, which records no timestamps, honestly lists nothing for a given `since`.

Backend semantics:

- `PostgresJournal` computes the whole listing in one `GROUP BY workflow_id` scan over the journal table: pivoted per-status counts, `max(updated_at)` as last activity (database time — the [clock contract](postgres-journal.md#clock-contract)), and the lease pair only while it is unexpired (`lease_until > now()`). A run whose steps are all terminal lists with no lease.
- the [testkit](testkit.md) `InMemoryJournal` aggregates its recorded outcomes; runs carry no timestamps or leases because nothing of the kind exists in-memory (`markRunning` records nothing durable).

Journals without the capability make `runs()` callers fail fast at the call site — bind the capability explicitly, e.g. `(journal as? RunListing)`.

## Retention: scheduled prune

Suspendo never deletes journal history on its own (design notes,
[D20](design-notes.md)) — the optional `retention { ... }` block is the explicit
opt-in that hosts a drain-aware scheduled prune loop beside the pollers (issue
[#120](https://github.com/suspendo-dev/suspendo/issues/120)). It is disabled by
default; with the block absent nothing is scheduled.

```kotlin
install(Suspendo) {
    journal = PostgresJournal(dataSource)
    retention {
        retention = 30.days         // required — D20 fixes no default retention
        batchSize = 100             // default: 100 runs per prune call
        pruneInterval = 5.minutes   // default: 5 minutes between scans
    }
}
```

- `retention` — the cutoff: a run whose header has been terminal (`COMPLETED` or `FAILED`) for longer than this duration is prunable, judged by the backend clock (Postgres `now()` / the SQLite journal's `Clock`). Required — enabling the block without a positive duration fails fast at startup.
- `batchSize` — upper bound on runs deleted per one `RetentionOps.prune` call; must be positive.
- `pruneInterval` — how often the loop scans; must be positive. Each tick repeats bounded prune calls while a batch pruned exactly `batchSize` runs — a backlog drains in bounded batches — capped at 100 batches per tick (`RETENTION_MAX_BATCHES_PER_TICK`) so one tick cannot loop forever on a giant backlog; the remainder waits for the next tick. A failing prune is logged and isolated — it never kills the loop and is retried on the next tick.

Enabling the block on a journal that does not implement `dev.suspendo.core.RetentionOps` fails fast at install with a clear message; `PostgresJournal`, `SqliteJournal`, and the testkit `InMemoryJournal` implement it. The loop's job is exposed as `application.attributes[SuspendoRetentionPrunerJobKey]` and is cancelled at `ApplicationStopping`, before the worker drain (the same safe order as the timer poller).

Run start is serialized with prune ([#140](https://github.com/suspendo-dev/suspendo/issues/140), the D20 guarded replay start): until a re-invoked run writes its first step, every journaled access touches the header first, and a replay whose journal a prune just truncated aborts with `WorkflowHistoryPrunedException` instead of resurrecting a live header over emptied history — a run re-invoked after a prune commits is a clean first run. The scheduled prune carries the same semantics as the manual `Suspendo.prune` and the admin `POST {basePath}/retention/prune`; see [journal retention](retention.md#safety-guarantees) for the full guarantees and the consequences to accept (every touch freshens the header's `updated_at`, so a run kept alive by wake-ups stays unprunable while it keeps being re-invoked).

## Observability

The plugin exposes its worker host and the shutdown outcome as application
attributes:

```kotlin
val host: WorkerHost?   = application.attributes.getOrNull(SuspendoWorkerHostKey)
val drain: DrainResult? = application.attributes.getOrNull(SuspendoDrainResultKey)
// DrainResult.Drained — in-flight work finished, no new work pulled after
//                       draining began
// DrainResult.TimedOut — the drainTimeout elapsed with work still in flight;
//                        remaining workers were cancelled
// with timers { ... } enabled:
val poller: Job? = application.attributes.getOrNull(SuspendoTimerPollerJobKey)
// with retention { ... } enabled:
val pruner: Job? = application.attributes.getOrNull(SuspendoRetentionPrunerJobKey)
```

## WorkerHost

`WorkerHost` is the lifecycle contract behind the plugin:
`start()`, `drain(timeout)`, `close()` — all idempotent. It is deliberately
small so the M1 polling stub can be swapped for the real engine without
touching the plugin DSL.
