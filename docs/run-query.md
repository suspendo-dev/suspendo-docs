# Run queries

> **See a run without being the workflow — one typed snapshot of its header, steps, pending timers, and open waits, plus one typed read of what a step recorded.**

An HTTP handler, webhook, or dashboard is not the workflow: it holds none of the run's process state, and before milestone 17 its windows into a run were indirect — the [admin run listing](ktor-plugin.md#admin-routes-run-listing-over-http)'s per-status counts, the global [Micrometer gauges](metrics.md), or `pollEvent` for the names the body chose to publish ([outbound events](events.md)). The read-only query API ([D24](design-notes.md#core-bets), issue [#277](https://github.com/suspendo-dev/suspendo/issues/277)) makes the per-run question one call: `Suspendo.queryRun` answers a typed `RunSnapshot` — which steps completed, which is running, which timers are pending, which waits are open, is the run terminal — and `Suspendo.readStepResult<T>` reads what one completed step recorded. Over HTTP the same snapshot is the admin route `GET {basePath}/runs/{workflowId}/snapshot` ([Ktor plugin](ktor-plugin.md#admin-routes-run-listing-over-http)); the opt-in [web console](console.md#run-detail) (ships in 0.12.0) renders it as HTML on its Run detail page — with the retry/kill forms over `AdminWriteOps`, and an opt-in Result column that is this page's `readStepResult` under serializers the host registers (`StepResultPeek`).

## The run snapshot: `Suspendo.queryRun`

```kotlin
// External caller — an HTTP endpoint, a dashboard poller, a test
val snapshot: RunSnapshot? = Suspendo.queryRun(journal, workflowId)

data class RunSnapshot(
    val workflowId: WorkflowId,
    val header: RunSnapshotHeader?,        // status, updatedAt, fence — null on a headerless legacy run
    val steps: List<RunStepRow>,           // payload-less step rows
    val pendingTimers: List<TimerRecord>,  // SCHEDULED timers only
    val openWaits: List<SignalWaitRecord>, // WAITING waits only
)
```

A journal that does not implement the optional `RunQuery` capability fails fast at the call with `UnsupportedOperationException`. `null` means **never started** — no header row and no child rows. Rows are ordered by name within each list, and rows carry no payloads: the snapshot is the observability view, and results stay behind the journal handles (read one on demand with [`readStepResult`](#the-typed-step-result-read-suspendoreadstepresult) below).

What each part answers:

| Part | Fields | Answers |
|---|---|---|
| `header` (`RunSnapshotHeader?`) | `status`, `updatedAt`, `fence` | the workflow-level verdict, the instant of the last header write — the field an operator correlating a `kill` or `retry` needs — and the monotone admin fence (issue [#223](https://github.com/suspendo-dev/suspendo/issues/223)) |
| `steps` (`RunStepRow`) | `name`, `status`, `attempt`, `retryable?`, `errorMessage?`, `schemaHash?`, `updatedAt?` | which steps completed, which is running, which failed and why — **never the payloads**; `retryable`/`errorMessage` are failure detail (absent on `RUNNING`/`COMPLETED` rows), `schemaHash` is the [D10 v2](workflow-versioning.md) fingerprint (`null` on a pre-guardrail row), and `updatedAt` is `null` for a backend that records no per-row timestamps (the in-memory journals) |
| `pendingTimers` (`TimerRecord`) | name, `dueAt` | the run's `SCHEDULED` durable sleeps only — fired timers are history |
| `openWaits` (`SignalWaitRecord`) | name, `signalName`, `deadline?` | the run's `WAITING` signal/update waits only, with the pinned deadline — update waits included, since an update wait **is** a signal wait; resolved and timed-out waits are history whose payloads stay behind the existing handles |

## `null` means never started

`Suspendo.queryRun` returns `null` only when the id has no header row **and** no child rows. Two honest edge shapes fall out of the journal's own rules: a headerless legacy journal whose step rows exist answers a snapshot with a `null` header, and the [D20](design-notes.md#core-bets)-accepted inert residue — a `RUNNING` header with zero step rows left by a fresh start that crashed before its first write ([retention consequences](retention.md#consequences-to-accept)) — answers a header-only snapshot, stated rather than hidden. Everything else a snapshot shows is exactly what the journal answers at read time.

## The typed step-result read: `Suspendo.readStepResult`

```kotlin
// "What did step X record?" — one primary-key lookup, decoded through the D7 codec
val charged: ChargeReceipt? = Suspendo.readStepResult<ChargeReceipt>(journal, workflowId, "charge")

// Explicit-serializer overload for callers holding a KSerializer directly
val charged2: ChargeReceipt? = Suspendo.readStepResult(journal, workflowId, "charge", ChargeReceipt.serializer())
```

The [`pollEvent`](events.md) shape applied to a completed step record: one primary-key `Journal.lookup` — no optional capability needed, every backend answers it — decoded under the [D23](design-notes.md#core-bets) codec rules verbatim. `null` when the step has not completed (absent, `RUNNING`, or `FAILED` — a failure's detail is a row-level read via the snapshot's `errorMessage`, not a decode); a `null` payload decodes only into a nullable type; payload drift surfaces as `PayloadDecodeException`. This is "what did step X record" without being the workflow — the question `pollEvent` answers only for names the body chose to publish.

## Read-only by construction

A query **never touches the workflow header**. Every replay guard touch freshens the header's `updated_at` and resets the retention clock ([D20](design-notes.md#core-bets) cost (b)) — a read that did the same would mean every dashboard poll keeps closed runs alive forever, so reads are plain scans and the clock moves only when a run is genuinely re-invoked (see [retention: consequences to accept](retention.md#consequences-to-accept)). Reads are also never fence-checked: a stale read cannot resurrect anything, so there is nothing to guard against ([D20](design-notes.md#core-bets) amendment).

A prune committing mid-snapshot surfaces honestly — the [D21](design-notes.md#core-bets) contract: the snapshot answers exactly what the journal answers at read time, so a prune that commits under a read shows as a partial view (a terminal header beside some already-deleted children) or `null` on the next call. It never shows children that outlive their header, because a prune deletes children-first-header-last in one per-run transaction ([retention: safety guarantees](retention.md#safety-guarantees)).

The listing is bounded by construction — a run cannot hold more step/timer/wait rows than the distinct names its body declared (name-keyed primary keys) — so the snapshot needs no [issue #136](https://github.com/suspendo-dev/suspendo/issues/136)-style backend `LIMIT` and the admin route renders it whole.

## Capability and backends

`RunQuery` is an optional capability in the read posture of `RunListing`/`StepStatusCounts` — deliberately **not** an extension of `RunListing`: the listing is a global scan of per-run count projections, while the snapshot is per-run and multi-table (the header plus the step, timer, and wait tables), and forcing every listed row to carry per-run detail would tax listing call sites that never asked for it. Bind it explicitly the same way — `(journal as? RunQuery)` — or call through `Suspendo.queryRun`, which fails fast on a backend without it.

`PostgresJournal`, `SqliteJournal`, and the testkit `InMemoryJournal` all implement it, pinned by the shared `AbstractRunQueryContract` in suspendo-test (never-started `null`, the header-only residue, the pending-timer and open-wait filters, the typed decode rules, and the partial-snapshot-under-prune case on real Postgres). **No migration**: every per-run read is already a primary-key-prefix scan (`workflow_id` prefixes the step, timer, and signal-wait tables) or the [V8](retention.md#backends-and-migrations) `suspendo_signals (workflow_id)` index.

## What this is NOT

- **Not a workflow-side API.** Never call `queryRun` or `readStepResult` inside a workflow body: a query is not journaled, so a crash-replayed workflow would re-query non-deterministically ([D1](design-notes.md#core-bets)/[D2](design-notes.md#core-bets)) — the same exclusion [`pollEvent`](events.md) and `UpdateHandle.reply` document.
- **Not an event feed.** The snapshot carries no events: [D21](design-notes.md#core-bets)'s `pollEvent` stays the publish channel, and composing `pollEvent` with `queryRun` is the caller's job.
- **Not run search.** One id in, one snapshot out — cross-run filtered listings ("all `RUNNING` runs with pending timers"), visibility indexes, and run search stay deferred past 0.x ([D24](design-notes.md#core-bets)); the [issue #136](https://github.com/suspendo-dev/suspendo/issues/136) rule (the limit applied by the backend query, never materialize-then-`take()`) keeps governing any future cross-run listing. The [web console](console.md#runs)'s Runs page (ships in 0.12.0) is no search either: its filters apply in memory over the whole `RunListing.runs()` listing, and the page states that ceiling.
- **Not a payload dump.** Snapshot rows carry statuses, never payloads; step results are read one at a time, typed, through `readStepResult`.
