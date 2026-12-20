# Durable queues

> **Decoupled durable workflow dispatch with per-queue concurrency lease gates — enqueue from anywhere, consume with FIFO ordering and crash recovery.**

Suspendo's durable queues ([D18](design-notes.md#core-bets)) let HTTP handlers, event listeners, or parent workflows hand off background work durably without unbounded fan-out and without running an external message broker. Producers persist typed items into `suspendo_queue_items` via `Suspendo.enqueue` (always accepting into `PENDING`, never rejecting producers), while workers declare `QueueSpec<T>` consumers on `QueuePoller` that claim items in FIFO order up to each queue's `maxConcurrency` lease gate and execute every item as a full durable `Suspendo.workflow` under a deterministic `queue:<queueName>:<itemId>` workflow ID.

## Core API (`dev.suspendo.core`)

```kotlin
@JvmInline value class QueueItemId(val value: Long)

fun queueWorkflowId(queueName: String, itemId: QueueItemId): WorkflowId =
    WorkflowId("queue:$queueName:${itemId.value}")

enum class QueueItemStatus { PENDING, RUNNING, COMPLETED, FAILED, DEAD }

sealed interface EnqueueResult {
    val itemId: QueueItemId
    val workflowId: WorkflowId
    data class Accepted(override val itemId: QueueItemId, override val workflowId: WorkflowId) : EnqueueResult
    data class Duplicate(override val itemId: QueueItemId, override val workflowId: WorkflowId) : EnqueueResult
}

// Producer — persists a PENDING item without executing the consumer inline
suspend inline fun <reified T> Suspendo.enqueue(
    journal: Journal,
    queueName: String,
    payload: T?,
    deduplicationKey: String? = null,
    codec: StepCodec = JsonStepCodec(),
): EnqueueResult

// Producer-side wait — enqueues with enqueue's dedup semantics, then polls the item
// row until it reaches a terminal state (issue #108)
suspend inline fun <reified P, reified R> Suspendo.enqueueAndAwait(
    journal: Journal,
    queueName: String,
    payload: P?,
    resultStepName: String? = null,   // null → resultless wait (R = Unit)
    deduplicationKey: String? = null,
    codec: StepCodec = JsonStepCodec(),
    pollInterval: Duration = Duration.ofMillis(500),
    clock: Clock = Clock.system,
): R?

// Bounded wait — null only when the clock-gated timeout elapses without a terminal state;
// FAILED / DEAD still surface as QueueItemFailedException
suspend inline fun <reified P, reified R> Suspendo.enqueueAndAwaitOrNull(
    journal: Journal,
    queueName: String,
    payload: P?,
    timeout: Duration,
    resultStepName: String? = null,
    deduplicationKey: String? = null,
    codec: StepCodec = JsonStepCodec(),
    pollInterval: Duration = Duration.ofMillis(500),
    clock: Clock = Clock.system,
): R?

// Consumer spec — code-declared so the host owns the Kotlin handler lambda (D1/D18)
inline fun <reified T> QueueSpec(
    name: String,
    maxConcurrency: Int,
    maxFailures: Int = 0,
    retryDelay: Duration = Duration.ofSeconds(1),
    codec: StepCodec = JsonStepCodec(),
    noinline handler: suspend WorkflowContext.(T) -> Unit,
): QueueSpec<T>

// Poller loop — claims items up to maxConcurrency and runs each inside Suspendo.workflow
class QueuePoller(
    journal: Journal,
    queues: List<QueueSpec<*>>,
    workerId: String = "queue-worker-${UUID.randomUUID()}",
    leaseDuration: Duration = Duration.ofSeconds(30),
    clock: Clock = Clock.system,
    scanInterval: Duration = Duration.ofMillis(200),
) {
    fun start(scope: CoroutineScope): Job
    suspend fun pollOnce(): List<QueueItemRecord>
    suspend fun <T> executeClaimed(spec: QueueSpec<T>, item: QueueItemRecord)
}
```

`QueueJournal` is an optional backend capability (mirroring `AdminWriteOps`, `SideEffectJournal`, `ScheduleJournal`, and `SignalJournal`): `PostgresJournal`, `SqliteJournal`, and testkit `InMemoryJournal` implement it (`enqueue`, `claimNextItem`, `completeItem`, `failItem`, `retryItem`, `deadLetterItem`, `requeueItem`, `getQueueItem`, `listQueueItems`, `queueDepth`, and `countQueueItems`), while calling `Suspendo.enqueue` / `Suspendo.enqueueAndAwait` or constructing `QueuePoller` against a journal without it fails fast with `UnsupportedOperationException`.

Item listings are bounded **in the backend query**, never by materializing the full result and trimming it in memory (issue [#136](https://github.com/suspendo-dev/suspendo/issues/136)):

```kotlin
// Listing — ordered by itemId ascending (FIFO enqueue order; ORDER BY item_id ASC in every backend)
suspend fun listQueueItems(
    queueName: String,
    status: QueueItemStatus? = null, // absent → all statuses
    limit: Int? = null,              // null → all rows (unchanged); non-positive → IllegalArgumentException
): List<QueueItemRecord>             // at most the first `limit` rows of the documented order

// Per-status count without listing rows
suspend fun countQueueItems(queueName: String, status: QueueItemStatus): Long
```

The listing order is **`itemId` ascending** — the monotonic insert order, i.e. FIFO enqueue order — stated explicitly as `ORDER BY item_id ASC` in every backend's SQL. When `limit` is non-null it is applied **inside the backend query** (`LIMIT ?` on Postgres and SQLite; the testkit stops its scan early): the listing returns at most the first `limit` rows **of that same order**, so `listQueueItems(name, PENDING, 50)` on a million-item queue reads a handful of index pages instead of the whole table, and a limit larger than the row count simply returns all rows. The claim order is `(updated_at, item_id)` — retries and requeues bump `updated_at` to re-enter at the FIFO tail — while the listing order stays `itemId` ascending, stable across such transitions. A non-positive `limit` fails fast with `IllegalArgumentException` naming the parameter and the value, and callers that pass no `limit` keep the unchanged unbounded listing.

## Semantics

| Dimension | Rule |
|---|---|
| Ordering | **FIFO per queue inside each priority band**, ordered by the [D22](design-notes.md#core-bets) claim order `priority DESC, updated_at ASC, fresh-before-retried, item_id ASC` — all-zero priorities degenerate to the exact pre-controls `item_id ASC` FIFO. `claimNextItem` adopts expired-lease `RUNNING` rows before claiming the next `PENDING` row using `FOR UPDATE SKIP LOCKED` on Postgres (or `BEGIN IMMEDIATE` on SQLite). |
| Concurrency lease gate | Each `QueueSpec` caps active in-flight work across **all** workers with `maxConcurrency`. `claimNextItem` atomically checks active `RUNNING` slots (`status = 'RUNNING' AND lease_until > now()`, database clock only) against `maxConcurrency` and returns `null` while the queue is saturated. |
| Dispatch rate gate | Opt-in `maxLaunchesPerSecond` on `QueueSpec`: `claimNextItem` returns `null` while launches in the trailing one-second window (the `claimed_at` column, written on every launch) reach the cap — judged inside the claim transaction on the backend's clock, global across workers on one journal database, restart-proof. See [queue controls](#queue-controls-priority-rate-limits-bounded-depth). |
| Backpressure at dispatch | `Suspendo.enqueue` **always persists** a new `PENDING` item regardless of current queue depth or active concurrency — backpressure is enforced strictly when `QueuePoller` dispatches, never by rejecting producers. Opt-in `maxDepth` bounds the `PENDING` count at the enqueue transaction and refuses past it with `EnqueueResult.Refused`. |
| Deduplication | Passing a non-null `deduplicationKey` enforces uniqueness on `(queue_name, deduplication_key)` across all statuses: repeat calls return `EnqueueResult.Duplicate(itemId, workflowId)` carrying the existing item's identifiers without inserting a second row. `null` keys stay non-deduplicated. |
| Deterministic workflow IDs | Every claimed item executes via `Suspendo.workflow` under `queueWorkflowId(queueName, itemId)` — `queue:<queueName>:<itemId>` — inheriting full step replay ([D2](design-notes.md#core-bets)), durable sleeps ([D4](design-notes.md#core-bets)), step retries ([D8](design-notes.md#core-bets)), per-step timeouts ([D11](design-notes.md#core-bets)), side effects ([D12](side-effects.md)), and signals ([D17](signals.md)). |
| Payloads | Serialized via `StepCodec` (`JsonStepCodec` default, `@Serializable`, semantic JSON equality per [D13](design-notes.md#core-bets), Postgres `jsonb` / SQLite `TEXT`). The payload contract is any `String?` ([#191](https://github.com/suspendo-dev/suspendo/issues/191)): a plain-text payload, or one containing U+0000, is stored losslessly — Postgres keeps it under the reserved wrapper key and every claim, list, and get returns the exact string enqueued. |
| Failed items | Step retries follow [D8](design-notes.md#core-bets) (`RetryPolicy` per step), and mid-run crashes are re-adopted once `leaseDuration` expires. If the consumer workflow exits with an unhandled failure, `QueuePoller` journals the failure-policy outcome and rethrows — with the default `maxFailures = 0` the item is marked `QueueItemStatus.FAILED` immediately (releasing its concurrency slot), and under a positive cap it retries then dead-letters per the [failure policy](#failure-policy-retries-then-dead) below. |
| Terminal contract | The poller's invocation boundary finalizes the run header after the item verdict (COMPLETED on success, FAILED on failure, never on a yield), and a handler that ends in a durable wait parks its item PENDING instead of holding a slot — see [the terminal contract](#the-terminal-contract-run-headers-parked-yields-and-retention) ([#216](https://github.com/suspendo-dev/suspendo/issues/216)). |

## Failure policy: retries, then `DEAD`

Queue-level retries are opt-in per consumer through two `QueueSpec` parameters: `maxFailures` (default `0`) and `retryDelay` (default `1 s`; since the [#252](https://github.com/suspendo-dev/suspendo/issues/252) twins, both duration spellings compile — `retryDelay = 5.seconds` and `retryDelay = Duration.ofSeconds(5)` alike; both validated — `maxFailures` may not be negative, `retryDelay` may not be negative). With the default `maxFailures = 0`, a consumer workflow that exits with an unhandled failure has its item marked `QueueItemStatus.FAILED` immediately — unchanged 0.4 behavior; the failure is rethrown so the scan aborts, and failed runs remain inspectable and replayable via `suspendo_workflows` and `AdminWriteOps.retry`.

A positive cap opts the queue into retry-then-`DEAD` semantics: each failed execution increments the item's attempt counter and returns the item to `PENDING` via `QueueJournal.retryItem`, where it becomes claimable again once `retryDelay` has elapsed on the backend's own clock (Postgres gates the re-claim with `lease_until = now() + retryDelay`). The retried item keeps its FIFO position among newer items — it never jumps ahead of items enqueued before its failure — and because `QueuePoller` rethrows every failure, a retried item is re-claimed by a later scan, never hot-looped inside one.

The workflow ID never changes across retries. Attempts live on the item row (`QueueItemRecord.attempts`) — the deterministic `queue:<queueName>:<itemId>` ID never encodes the attempt — so a retried item **resumes its journaled workflow**: completed steps are skipped, not re-run ([D2](design-notes.md#core-bets)).

Once attempts exceed `maxFailures`, `QueuePoller` dead-letters the item via `QueueJournal.deadLetterItem` into the terminal `QueueItemStatus.DEAD` state: the item releases its concurrency slot, is never claimed again, and is excluded from `queueDepth` (which counts `PENDING` items only). `DEAD` items stay inspectable via `listQueueItems(queueName, status = QueueItemStatus.DEAD)` — `DEAD` is the dead-letter equivalent for now; a dead-letter external transport remains deferred past 0.x ([D18](design-notes.md#core-bets)). Both operations are also usable directly: `deadLetterItem` explicitly dead-letters a stuck item, `retryItem` is a no-op unless the item is currently `RUNNING`, and `deadLetterItem` is a no-op once the item is already `COMPLETED`, `FAILED`, or `DEAD`.

```kotlin
QueueSpec<InvoiceJob>(
    name = "invoices",
    maxConcurrency = 4,
    maxFailures = 3,        // failed executions retry up to 3 times, then DEAD
    retryDelay = 5.seconds, // each retry becomes claimable 5 s after its failure
) { job ->
    step("render-pdf") { pdfService.render(job.invoiceId) }
    step("email-invoice") { mailer.sendInvoice(job.customerEmail, pdfUrl!!); "sent" }
}

val dead = journal.listQueueItems("invoices", status = QueueItemStatus.DEAD)
val depth = journal.queueDepth("invoices") // PENDING only — DEAD items excluded
```

## Requeueing a dead item

`QueueJournal.requeueItem(itemId)` (issue [#122](https://github.com/suspendo-dev/suspendo/issues/122)) is the operator lever for what the [failure policy](#failure-policy-retries-then-dead) terminates: it puts a dead item back on its queue so it **resumes its journaled workflow**, instead of the only pre-0.5 escape — enqueuing a new item, which mints a new id, a new workflow, and loses what the failed run already completed. The call returns a typed `RequeueResult` (`REQUEUED` / `NOT_FOUND` / `NOT_TERMINAL`, the enum-constant style of `SideEffectResolutionResult`).

Requeueing applies **only to terminal states**: a `FAILED` item (the default `maxFailures = 0` outcome) or a `DEAD` item; `PENDING`, `RUNNING`, and `COMPLETED` items are refused with `NOT_TERMINAL` and left unchanged. On the row itself: `status` returns to `PENDING`, the attempt counter resets to `0` (a fresh `maxFailures` budget for the next consumer execution), the lease columns are cleared, and `updated_at` is set by the backend's clock (the database clock on Postgres) — so the item re-enters at the **tail of the FIFO claim order** `(updated_at, item_id)` and never jumps ahead of items enqueued while it was dead. The payload and `deduplicationKey` are unchanged, so a duplicate `Suspendo.enqueue` with the same key still returns `Duplicate` while the item is live again.

The deterministic workflow ID `queue:<queueName>:<itemId>` is unchanged, so the next claim re-runs the same journaled workflow: completed steps are skipped, not re-run ([D2](design-notes.md#core-bets)), and the failed step is re-executed. This holds even when the run's workflow-level header in `suspendo_workflows` is `FAILED` (e.g. the run was killed after dead-lettering) — the claim's **next-pending** half never consults the run-header, and the resumed run's first re-executed step re-opens both the failed step row and the header (`Journal.markRunning`, Postgres); verified end-to-end on real Postgres. A PENDING item under a `FAILED` header is a legitimate claimable state: the failure policy's capped branch produces exactly it (item requeued PENDING, header finalized FAILED at the invocation boundary), and so does this requeue.

The claim's **expired-lease adoption** half is the deliberate exception (issue [#242](https://github.com/suspendo-dev/suspendo/issues/242)): a `RUNNING` item whose lease has expired is adopted only while its run-header is non-terminal — the same terminal-header anti-join the stepped claim has carried since issue [#60](https://github.com/suspendo-dev/suspendo/issues/60). A killed run's item stays `RUNNING` (a `RUNNING` item is never the kill's item-verdict target), so without the check a fresh invocation would adopt it once the lease expired, re-execute the handler, and undo the kill at the invocation boundary. The anti-join keeps a killed queue run's item unclaimable until the operator's `AdminWriteOps.retry` reopens the header and with it the item (Postgres — the backend that carries the admin surface); a killed run's replay then resumes its journaled workflow under the unchanged deterministic id. Items whose workflow id has no header row are headerless and stay claimable — the pre-#60 first-run semantics. The deliberately unguarded **next-pending** half has one kill-side counterpart (issue [#245](https://github.com/suspendo-dev/suspendo/issues/245)): a run killed while its item is **parked** — the handler ended in a durable wait, the item sits `PENDING` under the still-`RUNNING` header — would re-claim the moment its park cadence expired, replay, yield again, and re-park, a zombie park loop on a killed run. `AdminWriteOps.kill` therefore derives the originating item from the documented workflow-id format (the same end-parsed id `retry`'s requeue uses) and — best-effort, only when the item exists and is currently `PENDING` — dead-letters it (`DEAD`) in the kill's own transaction, the same guarded write as the header verdict: neither claim half ever returns a `DEAD` item, the item stays inspectable via `listQueueItems(DEAD)`, and `retry` remains the undo — its `FAILED`/`DEAD` requeue arm re-admits the dead item and the replay completes item and header together. No schema change, no new status, no fence change; the capped-retry `PENDING`-under-`FAILED` state is untouched, because the verdict only ever moves a parked item.

```kotlin
val dead = journal.listQueueItems("invoices", status = QueueItemStatus.DEAD)
journal.requeueItem(dead.single().itemId) // RequeueResult.REQUEUED
journal.countQueueItems("invoices", QueueItemStatus.DEAD) // bounded per-status count
```

For gauges and admin listings that only need a number, `QueueJournal.countQueueItems(queueName, status)` counts the items in one status without materializing the rows `listQueueItems` would load.

## The terminal contract: run headers, parked yields, and retention

`QueuePoller.executeClaimed` owns the run-header verdict at its invocation boundary (issue [#216](https://github.com/suspendo-dev/suspendo/issues/216)): after the item verdict, outside any journaled access, a successful handler finalizes the header COMPLETED (`QueueJournal.markWorkflowCompleted`) and every failure-policy branch finalizes it FAILED (`QueueJournal.markWorkflowFailed`) — **never on a yield**, because a parked run is not terminal. The verdict write is an unconditional upsert (the issue [#60](https://github.com/suspendo-dev/suspendo/issues/60) semantics), so a queue run whose handler used no steps — which previously created no header at all — gets one too, and **every finished queue run becomes terminal and therefore retention-prunable**: before [#216](https://github.com/suspendo-dev/suspendo/issues/216) a stepped queue run's header stayed RUNNING forever, so its step journal, timers, signals, and events accumulated outside the [D20](design-notes.md#core-bets) pruner's reach without bound.

A handler that ends in a durable wait (`delayUntil`, `awaitSignal`) parks its item PENDING via `QueueJournal.parkItem` — **no attempt increment, no `maxFailures` consultation, no new status** (a durable wait is not a failure; the [failure policy](#failure-policy-retries-then-dead) counts only real failures) — releasing its `maxConcurrency` slot immediately: with `maxConcurrency = 1` and several durable waits open, other items keep processing instead of starving in lease-expiry re-execution cycles. The parked item re-claims on `QueueSpec.yieldRetryDelay` (default 1 s, `DEFAULT_YIELD_RETRY_DELAY` — deliberately separate from the failure-retry `retryDelay`), and the contract, verbatim: **a queued handler that ends in a durable wait parks its item and replays on the retry cadence until the wait resolves** — journaled progress replays for free (completed steps skip per [D2](design-notes.md#core-bets); a not-yet-due timer parks again), and the replay that finally runs past the wait completes item and header together. The replay-per-interval cost is stated, not hidden: it is bounded by the cadence, and shorter cadences resolve waits sooner at a higher replay cost.

Admin `retry` of a queue-started run derives the originating item from the documented workflow-id format (`queue:<queueName>:<itemId>`, parsed from the end — queue names may contain colons) and requeues it PENDING in the retry's own transaction (best-effort, NOT_FOUND-tolerant — a non-queue id or an item that is already live or completed is simply left alone), so the reopened steps actually get a worker: without the requeue, an admin retry would resurrect steps no queue worker will ever claim. `kill` deliberately does not requeue — a kill means stop.

No migration is required for existing journals: rows written before this change are healed on first touch — a RUNNING header of a past queue run is finalized by its next successful replay (or stays as-is if the item never runs again), and a RUNNING yielded item re-enters the park cadence on its next claim.

## Queue controls: priority, rate limits, bounded depth

Three opt-in knobs — deferred by [D18](design-notes.md#core-bets) and decided by [D22](design-notes.md#core-bets) (issue [#167](https://github.com/suspendo-dev/suspendo/issues/167)) — let a producer jump important work to the front, cap how fast items launch, and stop accepting work when a queue is full. All three **default to the exact pre-controls behavior**: every knob unset means the same claim order, the same unlimited dispatch, and the same unbounded enqueue as before.

### Priority (`priority: Int = 0` on the producer call)

`Suspendo.enqueue` / `enqueueAndAwait` (and their explicit-serializer overloads) take `priority` — any `Int`, stored once on the item row as `priority int NOT NULL DEFAULT 0` and **never modified afterwards**: retries and requeues keep it. The claim order becomes `priority DESC, updated_at ASC, fresh-before-retried, item_id ASC`; equal priorities fall back to the unchanged FIFO order, so an all-zero queue keeps the exact pre-D22 claim contract. Higher wins — a deliberate departure from the DBOS/Temporal low-wins convention, so the default `0` sits at the neutral end and the operator verb is *raise the important one*, not *lower everything else*. `listQueueItems` keeps its `itemId`-ascending listing order regardless: admin listings stay insert-ordered even when dispatch is not.

> **Honesty note — strict priority starves.** A steady stream of high-priority items keeps priority-`0` work waiting indefinitely (Temporal documents the same strictness and offers fairness keys as a separate feature). Weighted lanes / fairness keys are deferred, not smuggled in. If a lane must not starve, give it its own queue with its own `QueueSpec`.

```kotlin
// bulk import runs at 0; the paying tenant's job jumps the line
Suspendo.enqueue(journal, "exports", bulkPayload)
Suspendo.enqueue(journal, "exports", tenantPayload, priority = 5)
```

### Dispatch rate limiting (`maxLaunchesPerSecond` on `QueueSpec`)

A consumer-side cap on **launches, not admissions**: enqueue stays unbounded, but `claimNextItem` refuses to claim while the count of items launched in the trailing one-second window has reached `maxLaunchesPerSecond` — the `QueuePoller` scan simply waits and tries again next scan. The window is judged **inside the claim transaction on the backend's own clock** (Postgres `now()`, the testkit/SQLite injected `Clock`), counting the new `claimed_at` column that the lease update writes on **every** launch — fresh claims, retry re-claims, and expired-lease adoptions alike (retries are rate-limited too). Because all workers take the same per-queue lock and count the same rows, the budget is global across workers on one journal database and survives restarts: the window is the rows themselves, not process memory.

> **Honesty notes.** (1) *Window edges burst*: a trailing one-second window can admit up to roughly twice the limit around a window boundary — the same honesty DBOS documents for period limiters. (2) *One journal database is the scope*: workers on separate journal databases, or separate logical queues with colliding names, are gated independently — no cross-database global limiter exists here and none is claimed.

```kotlin
val spec = QueueSpec<String>(
    name = "webhooks",
    maxConcurrency = 4,
    maxLaunchesPerSecond = 10, // the external API accepts ~10 launches/s
) { payload -> webhookClient.post(payload) }
```

### Bounded depth (`maxDepth: Long? = null` on the enqueue call)

By default enqueue is unbounded — [backpressure is enforced at dispatch](#semantics). When `maxDepth` is set, the enqueue **counts `PENDING` items and inserts only under the cap** (exactly what `queueDepth` reports: `RUNNING` items hold a dispatch slot, terminal `DEAD` items are inspectable history — neither counts). The count-then-insert is atomic: on Postgres it runs inside the same per-queue advisory lock the claim uses, on SQLite inside the single-writer transaction, so racing producers cannot overshoot the boundary. Past the cap the call returns the typed `EnqueueResult.Refused(queueName, maxDepth, currentDepth)` — no row is inserted, and `currentDepth` is the honest count read under the lock.

A keyed `deduplicationKey` composes: work that **already sits in the queue** is returned as `Duplicate` even at a full queue — the depth gate refuses *new* work only. `enqueueAndAwait` / `enqueueAndAwaitOrNull` raise the typed `QueueItemRefusedException` (carrying `queueName` / `maxDepth` / `currentDepth`) on a refusal; `null` stays reserved for the timeout, and a `Duplicate` still awaits the existing item.

> **Source break (D22):** `EnqueueResult.Refused` has no item, so `itemId` / `workflowId` moved from the `EnqueueResult` interface onto `Accepted` / `Duplicate`. Callers that ignore the result still compile; exhaustive `when`s gain a required `Refused` branch, and direct `result.itemId` reads must match `Accepted` / `Duplicate` first — compile-time, never silent.

```kotlin
when (val result = Suspendo.enqueue(journal, "exports", payload, maxDepth = 1_000)) {
    is EnqueueResult.Accepted -> respond(result.workflowId)
    is EnqueueResult.Duplicate -> respond(result.workflowId) // already queued
    is EnqueueResult.Refused -> respond(429, "queue full: ${result.currentDepth}/${result.maxDepth}")
}
```

### Storage

- **Postgres:** apply `db/V10__queue_controls.sql` (`PostgresJournal.QUEUE_CONTROLS_DDL_RESOURCE`) after V5/V6 — it adds `priority int NOT NULL DEFAULT 0` and `claimed_at timestamptz NULL` (existing rows land at the defaults), swaps the pending-items index to `(queue_name, priority DESC, updated_at ASC, item_id ASC) WHERE status = 'PENDING'` (degenerating to the pre-D22 order for all-zero rows), and adds the trailing-window index `(queue_name, claimed_at DESC) WHERE claimed_at IS NOT NULL`. No queue migration before V10 ever added a new table.
- **SQLite:** both columns provision in place on journal open (`priority`'s constant `DEFAULT 0` is a legal `ALTER TABLE ADD COLUMN`, the `PRAGMA table_info`-guarded pattern) and the pending index is dropped and recreated at the prioritized shape — no manual step, matching the SQLite no-migration-files contract.

## Pausing and resuming a queue

The operator dispatch gate (issue [#291](https://github.com/suspendo-dev/suspendo/issues/291)) pauses a live queue's **claiming** and resumes it: `QueueJournal.pauseQueue(queueName)` and `resumeQueue(queueName)` flip a persisted per-queue flag (`false` = unknown queue — the journal holds no item row in any status and no control row), and `isQueuePaused(queueName)` reads it back. The gate lives inside `claimNextItem` — judged under the backend's existing claim serialization (the Postgres per-queue advisory lock, the SQLite single-writer transaction) — so **`QueuePoller` needs no change** and a paused queue simply claims nothing.

What pausing does and does not touch — dispatch only:

- **In-flight work drains normally.** An already-`RUNNING` item keeps its lease and finishes: the verdict writes (`completeItem` / `failItem` / `retryItem` / `parkItem`) are never gated, so "pause" means *drain in-flight, claim nothing new*, not *freeze the queue*.
- **Enqueue stays unbounded.** Producers keep persisting items while paused; the only refusal path remains [`maxDepth`](#bounded-depth-maxdepth-long-null-on-the-enqueue-call), exactly as before. A paused queue accumulates `PENDING` depth honestly.
- **Parked items wait unclaimed.** A [parked yield](#the-terminal-contract-run-headers-parked-yields-and-retention) re-claims on `yieldRetryDelay`; while paused the gate outlasts that cadence, so parked items wait — their journaled progress replays for free after resume, unchanged.
- **Resume preserves the claim order.** Neither edge of the gate touches queue position, leases, or attempt budgets, so resume re-claims in the unchanged [claim order](#queue-controls-priority-rate-limits-bounded-depth).
- **Pause and resume are idempotent.** Pausing an already-paused queue and resuming a not-paused queue both answer `true`; only an unknown queue answers `false`.

The flag is persisted in `suspendo_queue_controls` — deliberately **not** the item table, so it outlives item churn (a queue whose items completed, failed, or were retention-pruned keeps its flag) and exists for empty queues. It survives restarts: reopen the journal over the same store (a new SQLite file open, a new `PostgresJournal` instance) and the gate holds. Both operations run under the claim path's own serialization, so a racing claim either read the flag before the write committed or reads it after — no claim slips between.

Storage: **Postgres** — apply `db/V13__queue_pause.sql` (`PostgresJournal.QUEUE_PAUSE_DDL_RESOURCE`) after V12 before upgrading past 0.11.x: one additive table, `suspendo_queue_controls(queue_name text PRIMARY KEY, paused boolean NOT NULL DEFAULT false)`, rerunnable like V6/V7/V10/V11/V12; Suspendo never auto-migrates Postgres. **SQLite** — the same table provisions in place on journal open via the rerunnable resource DDL (`IF NOT EXISTS`), the pattern that carried the schedules, signals, and workflow-events tables; no manual step.

The Ktor admin surface exposes the gate over HTTP — see the [admin routes](#admin-surface).

## Waiting for an item's outcome: `enqueueAndAwait`

`Suspendo.enqueueAndAwait` (issue [#108](https://github.com/suspendo-dev/suspendo/issues/108)) is the producer-side wait D18 deferred past 0.4: it enqueues with exactly [`Suspendo.enqueue`'s](#core-api-devsuspendocore) semantics — including `deduplicationKey`, where a `Duplicate` result **awaits the existing item** — and then suspends the caller until that item reaches a terminal state. Consumers that want to expose a result journal it via a durable step (`step(resultStepName) { ... }`) and pass `resultStepName`; the wait reads that step's `Completed` payload and decodes it with the D7 codec. Resultless waits use `R = Unit` and no `resultStepName`.

The mechanism is deliberately **caller-side polling, not the signal/yield machinery** ([D17](signals.md)): `awaitSignal` suspends a *workflow invocation* — it ends the run and resumes by journal replay — while an `enqueueAndAwait` caller is ordinary application code (an HTTP handler, a test, a parent process) with no journal to replay. The wait re-reads `QueueJournal.getQueueItem(itemId)` every `pollInterval` (default `500 ms`) and measures its deadline on the injected `Clock` (never wall time), so a testkit `VirtualClock` drives timeouts without real sleeps. Because a poll is not journaled, **never call `enqueueAndAwait` inside a workflow body** — a crash-replayed workflow would re-poll non-deterministically ([D1](design-notes.md#core-bets)/[D2](design-notes.md#core-bets)); workflows compose with queues by enqueuing and moving on.

Terminal outcomes surface in three shapes:

| Outcome | `enqueueAndAwait` | `enqueueAndAwaitOrNull` |
|---|---|---|
| `COMPLETED` | returns the decoded result step payload (`null` when the step completed without a payload) | same |
| `FAILED` (consumer failed with `maxFailures = 0`) or `DEAD` (past the cap) | throws `QueueItemFailedException` (`status`, `attempts`, `itemId`, `workflowId` on the exception) | still throws — `null` is reserved for timeouts |
| timeout elapsed without a terminal state | — (unbounded wait) | returns `null` |

The consumer's own exception does not cross the process boundary — the item row records only the status and the attempt counter — so a producer that needs the cause inspects the consumer workflow (`workflowId` on the exception) or the worker logs. A consumer crash under a failure policy is **not** a producer outcome: the item returns to `PENDING` and the wait keeps polling until the item eventually completes or dead-letters per the [failure policy](#failure-policy-retries-then-dead).

**Both waits also take `kotlin.time.Duration`** ([#252](https://github.com/suspendo-dev/suspendo/issues/252), [D23](design-notes.md#core-bets)): `enqueueAndAwaitOrNull(journal, "invoices", job, timeout = 30.seconds)`. Each twin converts and delegates to the `java.time.Duration` original above and refuses a non-finite duration (`Duration.INFINITE` or its negation) with `IllegalArgumentException`. On the `enqueueAndAwait` twin `pollInterval` is required, so it is passed by name (`pollInterval = 500.milliseconds`): with a default, a call that omits it would be ambiguous between the two overloads. `enqueueAndAwaitOrNull` keeps the default — its required `timeout` already selects the twin. `QueueJournal.retryItem` and `parkItem` accept `kotlin.time.Duration` the same way, as default methods every backend inherits.

```kotlin
// Producer side (e.g. an HTTP handler)
val receipt: Receipt? = Suspendo.enqueueAndAwait<InvoiceJob, Receipt>(
    journal,
    "invoices",
    InvoiceJob(invoiceId = 42),
    resultStepName = "receipt",
    deduplicationKey = "invoice-42", // concurrent producers all await one item
)

// Consumer side — the handler journals the result under the agreed step name
QueueSpec<InvoiceJob>(
    name = "invoices",
    maxConcurrency = 4,
) { job ->
    step("receipt") { codec.encode(receiptService.render(job), serializer<Receipt>()) }
}
```

## Observability

Two Micrometer gauges expose per-queue health when `suspendo-micrometer` is on the classpath and the host's [metrics opt-in](metrics.md) is enabled: `suspendo.queue.depth` counts `PENDING` items per queue — the value `queueDepth` returns, items waiting for a claim — and `suspendo.queue.dead` counts terminal `DEAD` items per queue (the dead-letter backlog [requeueItem](#requeueing-a-dead-item) operates on). Both carry a `queue` tag, use base unit `items`, and are poll-based: each scrape reads `QueueJournal.countQueueItems(queueName, status)`, so dead-lettering and requeueing move the values without push wiring.

The tag domain is deliberately the registered `QueueSpec`s — the queues the host declared — never a `SELECT DISTINCT queue_name` over `suspendo_queue_items`, which would grow meter cardinality without bound. Queues with items in the journal but no declared spec are never metered, and a journal without the `QueueJournal` capability fails fast at binding instead of registering gauges that silently report zeros.

- **Ktor:** enable both opt-ins on `install(Suspendo)` — `queues { ... }` declares the specs, `metrics { ... }` (with a `registry`) binds the journal gauges and, for the declared specs, the queue gauges.
- **Spring Boot:** declare the `SuspendoQueueSpecs` bean and set `suspendo.metrics.enabled: true` — `SuspendoMetricsAutoConfiguration` registers a `SuspendoQueueMetrics` binder next to the journal gauges.
- **Standalone:** call `SuspendoMetrics.queueGauges(journal, queues, meterRegistry)` or bind the `SuspendoQueueMetrics` `MeterBinder` yourself — see [Metrics: queue gauges](metrics.md#queue-gauges).
- **Without Micrometer:** the opt-in [web console](console.md#queues) (ships in 0.12.0) renders the same two counts per declared spec as a table on its Queues page — the same `countQueueItems` pulls over the specs declared on `ConsoleConfig.queueSpecs`, read when the page is loaded and with no meter registered.

## Storage migrations

- **Postgres (`suspendo-postgres`):** Apply the additive migration resource `db/V5__create_queue_items.sql` (`PostgresJournal.QUEUES_DDL_RESOURCE`) after `db/V1__create_step_journal.sql` to create `suspendo_queue_items` and its partial indexes, then `db/V6__queue_item_failure_policy.sql` (`PostgresJournal.QUEUE_FAILURE_POLICY_DDL_RESOURCE`) to add the `attempts` column, widen the status check with `DEAD`, and swap the pending-items index to `(queue_name, updated_at ASC, item_id ASC)` — V6 is required before using `maxFailures > 0` or the `retryItem` / `deadLetterItem` operations — then `db/V10__queue_controls.sql` (`PostgresJournal.QUEUE_CONTROLS_DDL_RESOURCE`) to add the [queue controls](#queue-controls-priority-rate-limits-bounded-depth) columns (`priority`, `claimed_at`) and their indexes, then `db/V13__queue_pause.sql` (`PostgresJournal.QUEUE_PAUSE_DDL_RESOURCE`) to create the [pause gate](#pausing-and-resuming-a-queue)'s `suspendo_queue_controls` table. Suspendo never auto-migrates Postgres.
- **SQLite (`suspendo-sqlite`):** `suspendo_queue_items` is auto-provisioned in `SqliteJournal`'s bundled schema at the final shape; journals provisioned before the failure policy are rebuilt in place on open (the pre-policy table is renamed, recreated with the `attempts` column and the `DEAD` status arm, copied row by row with `attempts = 0`, and dropped); journals provisioned before the [queue controls](#queue-controls-priority-rate-limits-bounded-depth) get both new columns added in place with the pending index recreated at the prioritized shape; journals provisioned before the [pause gate](#pausing-and-resuming-a-queue) gain its `suspendo_queue_controls` table on open (`CREATE TABLE IF NOT EXISTS` in the bundled schema). No manual DDL step is needed.

## Wiring into Ktor

Enable the opt-in `queues { ... }` block on the [Ktor plugin](ktor-plugin.md). The plugin validates `QueueJournal` capability, positive durations, and unique queue names at install time, hosts `QueuePoller` on a dedicated supervised scope (isolating failing items so subsequent scans continue), starts polling on `ApplicationStarted`, cancels the poller on `ApplicationStopping` **before** workers drain, and cancels the scope on `ApplicationStopped`:

```kotlin
import dev.suspendo.core.EnqueueResult
import dev.suspendo.core.QueueSpec
import dev.suspendo.ktor.Suspendo
import io.ktor.http.HttpStatusCode
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.post
import io.ktor.server.routing.routing
import kotlinx.serialization.Serializable
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds
import dev.suspendo.core.Suspendo as CoreSuspendo

@Serializable
data class InvoiceJob(val invoiceId: String, val customerEmail: String)

// Inside Application.module()
install(Suspendo) {
    this.journal = journal
    queues {
        scanInterval = 200.milliseconds // default: 200 ms
        leaseDuration = 30.seconds      // default: 30 s
        specs += QueueSpec<InvoiceJob>(name = "invoices", maxConcurrency = 4) { job ->
            val pdfUrl = step("render-pdf") { pdfService.render(job.invoiceId) }
            step("email-invoice") { mailer.sendInvoice(job.customerEmail, pdfUrl!!); "sent" }
        }
    }
}

routing {
    post("/invoices/{id}/send") {
        val job = call.receive<InvoiceJob>()
        val result = CoreSuspendo.enqueue(
            journal = journal,
            queueName = "invoices",
            payload = job,
            deduplicationKey = call.request.headers["Idempotency-Key"],
        )
        when (result) {
            is EnqueueResult.Accepted, is EnqueueResult.Duplicate ->
                call.respond(HttpStatusCode.Accepted, mapOf("workflowId" to result.workflowId.value))
        }
    }
}
```

The running scan job is exposed at `application.attributes[SuspendoQueuePollerJobKey]`.

## Wiring into Spring Boot

In [Spring Boot](spring-integration.md), expose a `SuspendoQueueSpecs` bean listing your code-declared `QueueSpec` consumers. The starter autoconfigures a `QueuePoller` bean and hosts it inside `SuspendoLifecycle` (`SmartLifecycle`), cancelling the poller before workers drain:

```kotlin
@Configuration(proxyBeanMethods = false)
class QueuesConfig {

    @Bean
    fun queueSpecs(pdfService: PdfService, mailer: Mailer): SuspendoQueueSpecs = SuspendoQueueSpecs(
        listOf(
            QueueSpec<InvoiceJob>(name = "invoices", maxConcurrency = 4) { job ->
                val pdfUrl = step("render-pdf") { pdfService.render(job.invoiceId) }
                step("email-invoice") { mailer.sendInvoice(job.customerEmail, pdfUrl!!); "sent" }
            },
        ),
    )
}
```

Producers in Spring services or controllers enqueue directly through `Suspendo.enqueue(journal, "invoices", job, deduplicationKey = idempotencyKey)`. Tune the scan interval and lease duration with two optional properties (defaults match `QueuePoller`: `200` ms and `30000` ms; absent `SuspendoQueueSpecs`, no `QueuePoller` bean is created):

```yaml
suspendo:
  queues:
    scan-interval-millis: 200
    lease-duration-millis: 30000
```

Declaring your own `QueuePoller` `@Bean` overrides the autoconfigured bean (`@ConditionalOnMissingBean`) while still being started and stopped by `SuspendoLifecycle`.

## Admin surface

The [admin routes](ktor-plugin.md#admin-routes-run-listing-over-http) expose the queue operator story over HTTP (issue [#124](https://github.com/suspendo-dev/suspendo/issues/124)): with `admin { ... }` enabled, the plugin mounts six routes that map 1:1 onto the `QueueJournal` operations above, under the same `basePath` as the run/schedule/side-effect routes. `GET {basePath}/queues` lists the queues registered on this host — the `QueueSpec`s declared in [`queues { ... }`](#wiring-into-ktor) — with their current `depth` (the `PENDING` count from `countQueueItems`), `dead` counts, and `paused` (the [pause gate](#pausing-and-resuming-a-queue)'s `isQueuePaused` answer), so an operator can see saturation, dead-letter accumulation, and which queues are gated without hand-writing SQL. `GET {basePath}/queues/{queueName}/items?status=&limit=` lists items via `listQueueItems`, filtered by an exact `QueueItemStatus` name and bounded: `limit` defaults to `50` and is capped at `500`, and the **resolved value is passed down to the journal**, which applies it inside the backend query ([issue #136](https://github.com/suspendo-dev/suspendo/issues/136)) — the route never trims an unbounded result with `take()`; an unknown queue answers `404` and an invalid `status` or `limit` answers `400`.

The write routes are the operator levers from the sections above: `POST {basePath}/queues/{queueName}/items/{itemId}/requeue` maps [requeueItem](#requeueing-a-dead-item) 1:1 (`202` on `REQUEUED`, `404` on `NOT_FOUND`, `409` on `NOT_TERMINAL` — only `FAILED` and `DEAD` items are requeueable), `POST {basePath}/queues/{queueName}/items/{itemId}/dead-letter` applies [deadLetterItem](#failure-policy-retries-then-dead) (`202` on a live `PENDING`/`RUNNING` item, `404` on an unknown item, `409` when the item is already terminal — the journal operation is a documented no-op there, and the route refuses with a reason rather than reporting the no-op as accepted), and `POST {basePath}/queues/{queueName}/pause` / `POST {basePath}/queues/{queueName}/resume` drive the [pause gate](#pausing-and-resuming-a-queue) (`202` with `{queueName, action, status}`; `404` for a queue not registered on this host — the same rule the item listing applies — and again when the journal itself holds no trace of the queue; no conflict arm, because pause and resume are idempotent). All six routes answer `501` when the journal lacks `QueueJournal`. Protect `{basePath}` in production like the rest of the admin surface.

The opt-in [web console](console.md#queues) (ships in 0.12.0) offers four of the six as plain forms over the same `QueueJournal` operations, on its own `basePath` and without `admin { ... }`: the queue list with depth and dead counts, the items view with its status filter and `limit` (blank means the console's `pageSize`, capped at 500), and the per-row **Requeue** / **Dead-letter** buttons — each outcome, the refusals included, rendered as a message instead of a status code. Pause and resume have no console form, and the console's queue list does not show the `paused` state; which admin operation has a console form is tabulated in [console forms and the admin routes](console.md#console-forms-and-the-admin-routes).

## Crash story: an item completes exactly once across a kill and restart

Suppose an HTTP request calls `Suspendo.enqueue(journal, "invoices", InvoiceJob("inv-7", "ada@example.com"), deduplicationKey = "inv-7")`, persisting `item_id = 42` as `PENDING` with deterministic workflow ID `queue:invoices:42`. Worker A's `QueuePoller` checks active `RUNNING` slots for `"invoices"`, sees capacity under `maxConcurrency = 4`, claims item `42` with a 30-second lease, runs `step("render-pdf")` (journaled as `COMPLETED` under `queue:invoices:42`), and is killed with `SIGKILL` before `step("email-invoice")` finishes — leaving item `42` in `RUNNING` with a soon-to-expire lease. If the caller retries the HTTP request during the outage with the same `deduplicationKey = "inv-7"`, `Suspendo.enqueue` returns `EnqueueResult.Duplicate(QueueItemId(42), WorkflowId("queue:invoices:42"))` and inserts nothing. Once the 30-second lease expires (checked against database `now()`), the restarted pod (or sibling Worker B) re-adopts item `42` via `claimNextItem`, enters `Suspendo.workflow(WorkflowId("queue:invoices:42"), journal)`, skips the already-completed `render-pdf` step ([D2](design-notes.md#core-bets)), runs `email-invoice` once, and calls `completeItem(QueueItemId(42))` to transition the row to `COMPLETED` and release its concurrency slot.
