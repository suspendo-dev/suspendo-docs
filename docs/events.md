# Outbound events

> **A workflow publishes typed state under a name, any caller reads it with a single poll — `publishEvent` in, `Suspendo.pollEvent` out, latest-write-wins, and no coroutine parks anywhere.**

Suspendo answers two outbound questions today: "what did this queue item produce" ([durable queues](queues.md), [D18](design-notes.md#core-bets)) and "what did this specific update get answered" ([updates](updates.md), [D19](design-notes.md#core-bets)). Outbound events ([D21](design-notes.md#core-bets)) answer the third question — *what has this workflow published so far* — without journaling the value in a step and hand-writing SQL, without abusing `awaitUpdate`/`replyUpdate` as a KV store (a reply is first-reply-wins: one reader, one shot, coupled to a wait that may never come), and without pushing the value out-of-band where a crash-replay would lose it ([D2](design-notes.md#core-bets)). Inside a workflow body, `WorkflowContext.publishEvent` journals the latest value for `(workflowId, name)` as a durable row; outside, `Suspendo.pollEvent` reads it with one plain poll — no wait, no paced loop, no consumption, many readers polling one row forever.

## Three outbound stories

| Need | Reach for | Shape |
|---|---|---|
| "What did this **queue item** produce?" | `Suspendo.enqueueAndAwait` ([queues](queues.md), [D18](design-notes.md#core-bets)) | One item, one awaited consumer — the caller holds an enqueue result and awaits the item's durable result step; a pruned row surfaces as `QueueItemPrunedException` ("vanished after seen"). |
| "What did this **specific update** get answered?" | `UpdateHandle.reply` ([updates](updates.md), [D19](design-notes.md#core-bets)) | One update, one reply, **first-reply-wins** — the caller polls the durable reply column under a bounded timeout; a pruned reply surfaces as `UpdateReplyPrunedException`. |
| "What has this workflow **published** so far?" | `WorkflowContext.publishEvent` + `Suspendo.pollEvent` ([D21](design-notes.md#core-bets)) | **Published state**: one row per `(workflowId, name)`, latest-write-wins, many readers, no consumption and no lifecycle — readable after the run finishes, until [retention](retention.md) prunes it with the run. |

Reach for queues when the caller *dispatched* the work and awaits its outcome; for updates when the caller *asked a question* and awaits its own correlated answer; for events when the workflow *publishes* state anyone may read at any time — "progress is 3 of 10", "the computed rate is 4.7", "the draft URL is …".

## Publishing

```kotlin
// Inside Suspendo.workflow(workflowId, journal) { ... }
suspend inline fun <reified T> WorkflowContext.publishEvent(
    name: String,
    value: T?,
    codec: StepCodec = JsonStepCodec(),
)

// Explicit-serializer overload for callers holding a KSerializer directly
suspend fun <T> WorkflowContext.publishEvent(
    name: String,
    value: T?,
    serializer: KSerializer<T>,
    codec: StepCodec = JsonStepCodec(),
)
```

The publish is **journaled, not side-effect-shaped**: `publishEvent` writes through the `EventJournal` capability in one engine-journaled transaction (its journal write *is* the publish), admitted through the guarded replay start exactly like `replyUpdate` — so it works inside a step body and between steps alike, and there is no user-journaled variant to choose between. Payloads reuse the [D7](design-notes.md#core-bets) `StepCodec` (`JsonStepCodec` default, `@Serializable` types, Postgres `jsonb` / SQLite `TEXT`); publishing a `null` value stores a `NULL` payload, and a null payload later decodes only into a nullable type — decoding it into a non-nullable type is a drift and fails with `PayloadDecodeException`.

Semantics, one row per `(workflowId, name)`:

| Dimension | Rule |
|---|---|
| Latest-write-wins | Re-publishing a name **is** the primitive — each publish overwrites the row's payload and its backend-clock `published_at` in a single upsert. The motivating shape ("progress is 3 of 10") is overwrite-shaped; the cost, stated plainly: a slow reader misses everything but the latest value. |
| No duplicate-name registry | Unlike steps, timers, and waits (which register per-invocation names and reject duplicates), events have **no** name registry — publishing the same name twice in one invocation is legal, and the last write wins. |
| Replay-safe by the primary key | A deterministic body re-publishes the same name+value onto the same row — a *refresh*, never a duplicate. A non-deterministic body overwrites on replay exactly as latest-write-wins says: the event row is a mutable projection, not journal history a replay trusts (determinism lives in the step/timer/wait journal). |
| Guard admission | The write is admitted through the guarded replay start ([D20](design-notes.md#core-bets)): a run pruned mid-replay aborts the invocation with `WorkflowHistoryPrunedException` **before** the publish can write — never a write over emptied history. |
| Fail-fast posture | Calling `publishEvent` on a journal that does not implement `EventJournal` fails fast with `UnsupportedOperationException`; a blank `name` fails with `IllegalArgumentException`. |
| No producer-side publish | `publishEvent` exists only on `WorkflowContext` — there is deliberately no `Suspendo.publishEvent` — so a publish against a terminal run is impossible by construction: a body only executes under a non-terminal claim. |

## Polling

```kotlin
// Any caller — HTTP handler, scheduler, another service (never inside a workflow body)
suspend inline fun <reified T> Suspendo.pollEvent(
    journal: Journal,
    workflowId: WorkflowId,
    eventName: String,
    codec: StepCodec = JsonStepCodec(),
    after: Instant? = null,
): WorkflowEvent<T>?

// Explicit-serializer overload
suspend fun <T> Suspendo.pollEvent(
    journal: Journal,
    workflowId: WorkflowId,
    eventName: String,
    serializer: KSerializer<T>,
    codec: StepCodec = JsonStepCodec(),
    after: Instant? = null,
): WorkflowEvent<T>?
```

`pollEvent` is a **plain single-read poll**: one journal read (`EventJournal.pollLatestEvent`) answered immediately — no wait, no paced loop, no yield, and no `OrNull`/timeout variant. A poll that finds nothing answers `null` right away; the [D18](design-notes.md#core-bets)/[D19](design-notes.md#core-bets) poll-not-yield posture carried one step further — a single read, not a loop. The journal-level row (`WorkflowEventRecord` — JSON payload plus `publishedAt`) is decoded via the poll's codec into `WorkflowEvent<T>` carrying `workflowId`, `eventName`, `payload`, and `publishedAt`.

- **The `after` bookmark is change detection.** Pass the `WorkflowEvent.publishedAt` you last observed; the poll then answers `null` unless a *later* `publishEvent` to the same name exists. Timestamps are written by the backend clock only (Postgres `now()` / the journal's injected `Clock` — the [D4](design-notes.md#core-bets)/[D5](design-notes.md#core-bets) posture; the application never passes a timestamp for a clock-owned column), so the bookmark only filters reads.
- **`null` honestly means "nothing readable".** A poll cannot distinguish "never published" from "pruned with its run" ([D21](design-notes.md#core-bets) hard part 1) — and this is accepted, not an oversight: an awaited queue item or a polled update provably existed when its handle was issued, so a missing row is a prune and raises `QueueItemPrunedException`/`UpdateReplyPrunedException` at once ("vanished after seen", [retention: what the caller sees](retention.md#what-the-caller-sees)); an event poll carries no prior proof of existence, so there is nothing to raise — `null` covers both, and there is no loop to spin because the poll is a single read.
- **Clock ownership.** The caller owns any pacing *between* polls (a plain `delay` in ordinary code); the journal owns every timestamp *in* the row. Nothing the caller passes ever writes a clock-owned column.
- **Never call `pollEvent` inside a workflow body.** A poll is not journaled, so a crash-replayed workflow would re-poll non-deterministically ([D1](design-notes.md#core-bets)/[D2](design-notes.md#core-bets)) — the same exclusion [updates](updates.md) document for `UpdateHandle.reply` and [queues](queues.md) for `enqueueAndAwait`. There is no workflow-side event read in 0.x; cross-workflow reads compose from two signals or stay outside runs.

Rows **survive the run finishing**: a caller reading a terminal (`COMPLETED`/`FAILED`) header and then polling always sees the last published value, because every `publishEvent` commits in its own transaction before the body returns and the verdict is written in a separate, later transaction. "The computed rate is 4.7" stays readable after completion — until [retention](retention.md) prunes the run.

## Progress reporting, end to end

A document-import workflow publishes "step k of n" under one name while any caller polls with the `after` bookmark:

```kotlin
import dev.suspendo.core.Suspendo
import dev.suspendo.core.WorkflowEvent
import dev.suspendo.core.WorkflowId
import kotlinx.serialization.Serializable

@Serializable
data class ImportProgress(val step: Int, val total: Int, val detail: String)

suspend fun runImport(workflowId: WorkflowId, journal: Journal) {
    Suspendo.workflow(workflowId, journal) {
        val shards = 5
        for (k in 1..shards) {
            // Overwrites the same row — a crash-replayed body refreshes it, never duplicating
            publishEvent("import-progress", ImportProgress(k, shards, "loading shard $k"))
            step("load-shard-$k") { importer.loadShard(k) }
        }
        publishEvent("import-progress", ImportProgress(shards, shards, "done"))
    }
}

// Caller side — an HTTP endpoint, a UI poll route, a test: single reads, caller-owned pacing
var bookmark: java.time.Instant? = null
while (true) {
    val event: WorkflowEvent<ImportProgress>? =
        Suspendo.pollEvent<ImportProgress>(journal, workflowId, "import-progress", after = bookmark)
    if (event != null) {
        event.payload?.let { render(it) } // ImportProgress(step = k, total, detail)
        bookmark = event.publishedAt      // only a *later* publish answers the next poll
    }
    if (runFinished(workflowId)) break   // a terminal header means the last value is final
    kotlinx.coroutines.delay(java.time.Duration.ofSeconds(1)) // pacing lives outside the journal
}
```

Each poll is one read against `suspendo_workflow_events`; the loop above is ordinary application code and may just as well be a single poll per user request. A mid-run crash replays the body from its step journal, re-publishing the deterministic progress values onto the same row — readers see the same story after recovery.

## Backends and migrations

- **Postgres (`suspendo-postgres`)** — apply the additive migration resource `db/V9__workflow_events.sql` (the `PostgresJournal.EVENTS_DDL_RESOURCE` constant) **after** `db/V1__create_step_journal.sql`, before calling `publishEvent` / `pollEvent`. V9 creates one table: `suspendo_workflow_events (workflow_id, event_name, payload jsonb NULL, published_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (workflow_id, event_name))` — the primary key is the upsert target (`INSERT … ON CONFLICT (workflow_id, event_name) DO UPDATE SET payload = EXCLUDED.payload, published_at = now()`), and `workflow_id` prefixing it lets the PK double as the retention-delete index, so there is no V8-style companion index. As always, Suspendo **never** auto-migrates Postgres — see [Postgres journal](postgres-journal.md).
- **SQLite (`suspendo-sqlite`)** — nothing to do. SQLite keeps its no-migration-files contract: the table joins the bundled schema's `CREATE TABLE IF NOT EXISTS` statements and provisions **in place on open** — a pre-existing journal file gains the events table the next time `SqliteJournal` opens it. Payloads are `TEXT`; `published_at` is written by the journal's injected [`Clock`](sqlite-journal.md#clock-contract-divergence-from-postgres). See [SQLite journal](sqlite-journal.md).
- **All three backends implement `EventJournal`** — `PostgresJournal`, `SqliteJournal`, and the testkit `InMemoryJournal` — pinned by the shared `AbstractEventJournalContract` in `suspendo-test` (the same contract pattern as queues and retention), so [testkit](testkit.md) exercises the same publish/poll protocol your database runs.

## Retention

Events are **run history, pruned with the run** ([D20](design-notes.md#core-bets)). `suspendo_workflow_events` is in the prune's children list: the run's event rows are deleted by `workflow_id` (no status filter — an event has no lifecycle to filter on) in the same single-transaction children-then-header delete as steps and timers, and `PruneResult.eventsDeleted` counts what a prune actually removed, honest like every other count. No orphans by construction: when the run's history goes, its events go with it, and a pruned id restarted is a clean first run with no events. See [journal retention](retention.md) for the prune guards, the scheduled-prune opt-ins, and the operator checklist. The trade versus "always retrievable" stores is stated: Suspendo keeps events as long as the run's history is kept — no per-event TTL exists to extend that, and none is promised.

## What this is NOT

- **No subscription, no push, no wake.** Publishing never wakes anyone — no poller involvement, no callback, no subscription. A caller learns of a new value only when it polls (with `after` for change detection). The yield-shaped counterpart — a `watch`/`awaitEvent` that suspends a workflow until the next publish — is deferred past 0.x ([D21](design-notes.md#core-bets)); a workflow-side poll today would be replay-nondeterministic and is excluded.
- **No cross-workflow events.** A workflow cannot poll another workflow's event — that read would keep both runs alive for the round trip and replay non-deterministically. Compose workflow-to-workflow communication from [two signals](signals.md), the same exclusion [updates](updates.md) document.
- **Not a message bus.** One row per `(workflowId, name)`, latest-write-wins: intermediate values are lost by design (provenance lives in the step journal), there is no FIFO ordering, no consumption, no fan-out, no delivery guarantees, no append-only stream.
- **Not a query API.** Events answer "what did the body publish"; "what steps ran and what status" stays with the [run listing](ktor-plugin.md#admin-routes-run-listing-over-http) and the run header. Event TTLs, append-only event streams, and workflow-side event reads are deferred past 0.x ([D21](design-notes.md#core-bets)).
