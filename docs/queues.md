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
| Ordering | **FIFO per queue**, ordered by monotonic `item_id ASC`. `claimNextItem` adopts expired-lease `RUNNING` rows before claiming the oldest `PENDING` row using `FOR UPDATE SKIP LOCKED` on Postgres (or `BEGIN IMMEDIATE` on SQLite). |
| Concurrency lease gate | Each `QueueSpec` caps active in-flight work across **all** workers with `maxConcurrency`. `claimNextItem` atomically checks active `RUNNING` slots (`status = 'RUNNING' AND lease_until > now()`, database clock only) against `maxConcurrency` and returns `null` while the queue is saturated. |
| Backpressure at dispatch | `Suspendo.enqueue` **always persists** a new `PENDING` item regardless of current queue depth or active concurrency — backpressure is enforced strictly when `QueuePoller` dispatches, never by rejecting producers. |
| Deduplication | Passing a non-null `deduplicationKey` enforces uniqueness on `(queue_name, deduplication_key)` across all statuses: repeat calls return `EnqueueResult.Duplicate(itemId, workflowId)` carrying the existing item's identifiers without inserting a second row. `null` keys stay non-deduplicated. |
| Deterministic workflow IDs | Every claimed item executes via `Suspendo.workflow` under `queueWorkflowId(queueName, itemId)` — `queue:<queueName>:<itemId>` — inheriting full step replay ([D2](design-notes.md#core-bets)), durable sleeps ([D4](design-notes.md#core-bets)), step retries ([D8](design-notes.md#core-bets)), per-step timeouts ([D11](design-notes.md#core-bets)), side effects ([D12](side-effects.md)), and signals ([D17](signals.md)). |
| Payloads | Serialized via `StepCodec` (`JsonStepCodec` default, `@Serializable`, semantic JSON equality per [D13](design-notes.md#core-bets), Postgres `jsonb` / SQLite `TEXT`). |
| Failed items | Step retries follow [D8](design-notes.md#core-bets) (`RetryPolicy` per step), and mid-run crashes are re-adopted once `leaseDuration` expires. If the consumer workflow exits with an unhandled failure, `QueuePoller` journals the failure-policy outcome and rethrows — with the default `maxFailures = 0` the item is marked `QueueItemStatus.FAILED` immediately (releasing its concurrency slot), and under a positive cap it retries then dead-letters per the [failure policy](#failure-policy-retries-then-dead) below. |

## Failure policy: retries, then `DEAD`

Queue-level retries are opt-in per consumer through two `QueueSpec` parameters: `maxFailures` (default `0`) and `retryDelay` (default `1 s`, a `java.time.Duration` — not `kotlin.time.Duration`; both validated — `maxFailures` may not be negative, `retryDelay` may not be negative). With the default `maxFailures = 0`, a consumer workflow that exits with an unhandled failure has its item marked `QueueItemStatus.FAILED` immediately — unchanged 0.4 behavior; the failure is rethrown so the scan aborts, and failed runs remain inspectable and replayable via `suspendo_workflows` and `AdminWriteOps.retry`.

A positive cap opts the queue into retry-then-`DEAD` semantics: each failed execution increments the item's attempt counter and returns the item to `PENDING` via `QueueJournal.retryItem`, where it becomes claimable again once `retryDelay` has elapsed on the backend's own clock (Postgres gates the re-claim with `lease_until = now() + retryDelay`). The retried item keeps its FIFO position among newer items — it never jumps ahead of items enqueued before its failure — and because `QueuePoller` rethrows every failure, a retried item is re-claimed by a later scan, never hot-looped inside one.

The workflow ID never changes across retries. Attempts live on the item row (`QueueItemRecord.attempts`) — the deterministic `queue:<queueName>:<itemId>` ID never encodes the attempt — so a retried item **resumes its journaled workflow**: completed steps are skipped, not re-run ([D2](design-notes.md#core-bets)).

Once attempts exceed `maxFailures`, `QueuePoller` dead-letters the item via `QueueJournal.deadLetterItem` into the terminal `QueueItemStatus.DEAD` state: the item releases its concurrency slot, is never claimed again, and is excluded from `queueDepth` (which counts `PENDING` items only). `DEAD` items stay inspectable via `listQueueItems(queueName, status = QueueItemStatus.DEAD)` — `DEAD` is the dead-letter equivalent for now; a dead-letter external transport remains deferred past 0.x ([D18](design-notes.md#core-bets)). Both operations are also usable directly: `deadLetterItem` explicitly dead-letters a stuck item, `retryItem` is a no-op unless the item is currently `RUNNING`, and `deadLetterItem` is a no-op once the item is already `COMPLETED`, `FAILED`, or `DEAD`.

```kotlin
QueueSpec<InvoiceJob>(
    name = "invoices",
    maxConcurrency = 4,
    maxFailures = 3,        // failed executions retry up to 3 times, then DEAD
    retryDelay = Duration.ofSeconds(5), // java.time.Duration — each retry becomes claimable 5 s after its failure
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

The deterministic workflow ID `queue:<queueName>:<itemId>` is unchanged, so the next claim re-runs the same journaled workflow: completed steps are skipped, not re-run ([D2](design-notes.md#core-bets)), and the failed step is re-executed. This holds even when the run's workflow-level header in `suspendo_workflows` is `FAILED` (e.g. the run was killed after dead-lettering) — the queue claim path never consults the run-header, and the resumed run's first re-executed step re-opens both the failed step row and the header (`Journal.markRunning`, Postgres); verified end-to-end on real Postgres.

```kotlin
val dead = journal.listQueueItems("invoices", status = QueueItemStatus.DEAD)
journal.requeueItem(dead.single().itemId) // RequeueResult.REQUEUED
journal.countQueueItems("invoices", QueueItemStatus.DEAD) // bounded per-status count
```

For gauges and admin listings that only need a number, `QueueJournal.countQueueItems(queueName, status)` counts the items in one status without materializing the rows `listQueueItems` would load.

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

## Storage migrations

- **Postgres (`suspendo-postgres`):** Apply the additive migration resource `db/V5__create_queue_items.sql` (`PostgresJournal.QUEUES_DDL_RESOURCE`) after `db/V1__create_step_journal.sql` to create `suspendo_queue_items` and its partial indexes, then `db/V6__queue_item_failure_policy.sql` (`PostgresJournal.QUEUE_FAILURE_POLICY_DDL_RESOURCE`) to add the `attempts` column, widen the status check with `DEAD`, and swap the pending-items index to `(queue_name, updated_at ASC, item_id ASC)` — V6 is required before using `maxFailures > 0` or the `retryItem` / `deadLetterItem` operations. Suspendo never auto-migrates Postgres.
- **SQLite (`suspendo-sqlite`):** `suspendo_queue_items` is auto-provisioned in `SqliteJournal`'s bundled schema at the final shape; journals provisioned before the failure policy are rebuilt in place on open (the pre-policy table is renamed, recreated with the `attempts` column and the `DEAD` status arm, copied row by row with `attempts = 0`, and dropped). No manual DDL step is needed.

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

The [admin routes](ktor-plugin.md#admin-routes-run-listing-over-http) expose the queue operator story over HTTP (issue [#124](https://github.com/suspendo-dev/suspendo/issues/124)): with `admin { ... }` enabled, the plugin mounts four routes that map 1:1 onto the `QueueJournal` operations above, under the same `basePath` as the run/schedule/side-effect routes. `GET {basePath}/queues` lists the queues registered on this host — the `QueueSpec`s declared in [`queues { ... }`](#wiring-into-ktor) — with their current `depth` (the `PENDING` count from `countQueueItems`) and `dead` counts, so an operator can see saturation and dead-letter accumulation without hand-writing SQL. `GET {basePath}/queues/{queueName}/items?status=&limit=` lists items via `listQueueItems`, filtered by an exact `QueueItemStatus` name and bounded: `limit` defaults to `50` and is capped at `500`, and the **resolved value is passed down to the journal**, which applies it inside the backend query ([issue #136](https://github.com/suspendo-dev/suspendo/issues/136)) — the route never trims an unbounded result with `take()`; an unknown queue answers `404` and an invalid `status` or `limit` answers `400`.

The two write routes are the operator levers from the sections above: `POST {basePath}/queues/{queueName}/items/{itemId}/requeue` maps [requeueItem](#requeueing-a-dead-item) 1:1 (`202` on `REQUEUED`, `404` on `NOT_FOUND`, `409` on `NOT_TERMINAL` — only `FAILED` and `DEAD` items are requeueable), and `POST {basePath}/queues/{queueName}/items/{itemId}/dead-letter` applies [deadLetterItem](#failure-policy-retries-then-dead) (`202` on a live `PENDING`/`RUNNING` item, `404` on an unknown item, `409` when the item is already terminal — the journal operation is a documented no-op there, and the route refuses with a reason rather than reporting the no-op as accepted). All four routes answer `501` when the journal lacks `QueueJournal`. Protect `{basePath}` in production like the rest of the admin surface.

## Crash story: an item completes exactly once across a kill and restart

Suppose an HTTP request calls `Suspendo.enqueue(journal, "invoices", InvoiceJob("inv-7", "ada@example.com"), deduplicationKey = "inv-7")`, persisting `item_id = 42` as `PENDING` with deterministic workflow ID `queue:invoices:42`. Worker A's `QueuePoller` checks active `RUNNING` slots for `"invoices"`, sees capacity under `maxConcurrency = 4`, claims item `42` with a 30-second lease, runs `step("render-pdf")` (journaled as `COMPLETED` under `queue:invoices:42`), and is killed with `SIGKILL` before `step("email-invoice")` finishes — leaving item `42` in `RUNNING` with a soon-to-expire lease. If the caller retries the HTTP request during the outage with the same `deduplicationKey = "inv-7"`, `Suspendo.enqueue` returns `EnqueueResult.Duplicate(QueueItemId(42), WorkflowId("queue:invoices:42"))` and inserts nothing. Once the 30-second lease expires (checked against database `now()`), the restarted pod (or sibling Worker B) re-adopts item `42` via `claimNextItem`, enters `Suspendo.workflow(WorkflowId("queue:invoices:42"), journal)`, skips the already-completed `render-pdf` step ([D2](design-notes.md#core-bets)), runs `email-invoice` once, and calls `completeItem(QueueItemId(42))` to transition the row to `COMPLETED` and release its concurrency slot.
