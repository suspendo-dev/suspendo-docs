# Signals

> **Durable external events for human-in-the-loop approvals, webhooks, and async callbacks — yield with zero parked coroutines, resume when the signal arrives.**

Suspendo's signals ([D17](design-notes.md#core-bets)) let a running workflow wait indefinitely or up to a deadline for an external event without holding a thread or coroutine. Mirroring durable sleep ([D4](design-notes.md#core-bets)), `awaitSignal` and `awaitSignalOrNull` either consume an already-buffered signal immediately or persist a wait row and unwind the invocation with `WorkflowYieldedException(workflowId, YieldReason.Signal(waitRef, signalName))`. External producers deliver typed payloads through `Suspendo.sendSignal`, and `SignalPoller` wakes waiting runs as soon as a matching signal arrives or a deadline expires.

## Core API (`dev.suspendo.core`)

```kotlin
// Inside Suspendo.workflow(workflowId, journal) { ... }
suspend inline fun <reified T> WorkflowContext.awaitSignal(
    name: String,
    signalName: String = name,
    codec: StepCodec = JsonStepCodec(),
): T

suspend inline fun <reified T> WorkflowContext.awaitSignalOrNull(
    name: String,
    timeout: kotlin.time.Duration,
    signalName: String = name,
    codec: StepCodec = JsonStepCodec(),
): T?

suspend inline fun <reified T> WorkflowContext.awaitSignalOrNull(
    name: String,
    deadline: Instant,
    signalName: String = name,
    codec: StepCodec = JsonStepCodec(),
): T?

// External producer (HTTP endpoint, webhook handler, message consumer)
suspend inline fun <reified T> Suspendo.sendSignal(
    journal: Journal,
    workflowId: WorkflowId,
    signalName: String,
    payload: T?,
    idempotencyKey: String? = null,
    codec: StepCodec = JsonStepCodec(),
): SendSignalResult

sealed interface SendSignalResult {
    data class Accepted(val signalId: Long) : SendSignalResult
    data class Duplicate(val signalId: Long) : SendSignalResult
    data class WorkflowAlreadyTerminal(val workflowId: WorkflowId) : SendSignalResult
}

// Wakeup scan loop — read-only at-least-once delivery mirroring TimerPoller
class SignalPoller(
    journal: Journal,
    clock: Clock = Clock.system,
    scanInterval: Duration = Duration.ofSeconds(1),
    resume: suspend (SignalWaitRecord) -> Unit,
) {
    fun start(scope: CoroutineScope): Job
    suspend fun pollOnce(): List<SignalWaitRecord>
}
```

`SignalJournal` is an optional backend capability implemented by `PostgresJournal`, `SqliteJournal`, and testkit `InMemoryJournal`; calling `awaitSignal`, `awaitSignalOrNull`, `Suspendo.sendSignal`, or constructing `SignalPoller` on a journal without it fails fast with `UnsupportedOperationException`. Wait names (`name`) must be unique per workflow invocation (mirroring step and timer names); registering the same wait name twice throws `DuplicateSignalWaitException` (a subclass of `SuspendoException`).

`WorkflowYieldedException` generalizes its reason to `sealed interface YieldReason` (`YieldReason.Timer(timer)` and `YieldReason.Signal(wait, signalName)`) while staying **outside** `SuspendoException` so error handlers catching `SuspendoException` never swallow a healthy durable wait.

## Semantics

### Delivery, ordering, deduplication, and terminal runs

| Dimension | Rule |
|---|---|
| Ordering | **FIFO per `(workflowId, signalName)`**, ordered by monotonic `signal_id ASC`. Multiple distinct wait names (`"approval-1"`, `"approval-2"`) listening to the same `signalName` consume queued signals in arrival order. |
| Early signals (`PENDING`) | Signals arriving before the workflow reaches `awaitSignal` persist as `SignalStatus.PENDING` (headerless and `RUNNING` workflow IDs are both signalable so webhook-before-start races work). When the run reaches `awaitSignal`, it consumes the earliest `PENDING` row atomically without yielding. |
| Deduplication | Passing a non-null `idempotencyKey` enforces uniqueness on `(workflowId, signalName, idempotencyKey)` across **both** `PENDING` and `CONSUMED` rows: retries return `SendSignalResult.Duplicate(originalSignalId)` without inserting a second signal. `null` keys stay at-least-once. |
| Terminal workflows | Sending a signal to a workflow whose run-header in `suspendo_workflows` is `COMPLETED` or `FAILED` is rejected with `SendSignalResult.WorkflowAlreadyTerminal(workflowId)` — no orphaned `PENDING` row is inserted. |
| Payloads | Serialized via `StepCodec` (`JsonStepCodec` default, `@Serializable`, semantic JSON equality per [D13](design-notes.md#core-bets), Postgres `jsonb` / SQLite `TEXT`). The payload contract is any `String?` ([#191](https://github.com/suspendo-dev/suspendo/issues/191)): a plain-text payload, or one containing U+0000, is stored losslessly — Postgres keeps it under the reserved wrapper key and every read returns the exact string sent. Schema drift throws `PayloadDecodeException`. |

### Wait state machine (`suspendo_signal_waits`)

| Wait status | Meaning and replay behavior |
|---|---|
| `SignalWaitStatus.WAITING` | Registered on first `awaitSignal` / `awaitSignalOrNull` when no matching `PENDING` signal exists. Any relative `timeout` is pinned once as `deadline = clock.now() + timeout` and never shifted on replay. Invocation throws `WorkflowYieldedException(YieldReason.Signal)`. |
| `SignalWaitStatus.RESOLVED` | Atomic claim transitioned the earliest `PENDING` signal to `CONSUMED` (`consumed_by_wait = waitName`) and stored `resolved_payload` on the wait row. Every future replay returns `resolved_payload` directly without touching `suspendo_signals` ([D2](design-notes.md#core-bets)). |
| `SignalWaitStatus.TIMED_OUT` | No `PENDING` signal existed once `deadline` passed (gated by database `now()` on Postgres). Terminal: `awaitSignalOrNull` returns `null` on this and every future replay; calling unbounded `awaitSignal` against a timed-out wait fails with `IllegalStateException`. |

## Storage migrations

- **Postgres (`suspendo-postgres`):** Apply the additive migration resource `db/V4__create_signals.sql` (`PostgresJournal.SIGNALS_DDL_RESOURCE`) after `db/V1__create_step_journal.sql` to create `suspendo_signals` and `suspendo_signal_waits`. Suspendo never auto-migrates Postgres.
- **SQLite (`suspendo-sqlite`):** Both signal tables are auto-provisioned in `SqliteJournal`'s bundled schema; no manual DDL step is needed.

## Wiring into Ktor

Enable the opt-in `signals { ... }` block on the [Ktor plugin](ktor-plugin.md) to host `SignalPoller` alongside your workers (started on `ApplicationStarted`, cancelled on `ApplicationStopping` **before** worker drain, scope cancelled on `ApplicationStopped`; each resumption runs in its own supervised coroutine so one failing run never kills the scan loop):

```kotlin
import dev.suspendo.core.SendSignalResult
import dev.suspendo.core.WorkflowId
import dev.suspendo.ktor.Suspendo
import io.ktor.http.HttpStatusCode
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.post
import io.ktor.server.routing.routing
import kotlinx.serialization.Serializable
import kotlin.time.Duration.Companion.days
import kotlin.time.Duration.Companion.seconds
import dev.suspendo.core.Suspendo as CoreSuspendo

@Serializable
data class ApprovalDecision(val approved: Boolean, val reviewer: String)

suspend fun runExpenseApproval(journal: Journal, workflowId: WorkflowId) {
    CoreSuspendo.workflow(workflowId, journal) {
        step("notify-reviewer") { mailer.sendApprovalLink(workflowId.value); "sent" }
        val decision = awaitSignalOrNull<ApprovalDecision>("manager-approval", timeout = 7.days)
        if (decision?.approved == true) {
            step("disburse") { payoutService.disburse(workflowId.value) }
        } else {
            step("escalate") { notifier.escalate(workflowId.value); "escalated" }
        }
    }
}

// Inside Application.module()
install(Suspendo) {
    this.journal = journal
    signals {
        scanInterval = 5.seconds // default: 5 s
        resume = { wait -> runExpenseApproval(journal, wait.ref.workflowId) }
    }
}

routing {
    post("/approvals/{id}") {
        val workflowId = WorkflowId(call.parameters["id"]!!)
        val decision = call.receive<ApprovalDecision>()
        val result = CoreSuspendo.sendSignal(
            journal = journal,
            workflowId = workflowId,
            signalName = "manager-approval",
            payload = decision,
            idempotencyKey = call.request.headers["Idempotency-Key"],
        )
        when (result) {
            is SendSignalResult.Accepted, is SendSignalResult.Duplicate -> call.respond(HttpStatusCode.Accepted)
            is SendSignalResult.WorkflowAlreadyTerminal -> call.respond(HttpStatusCode.Conflict)
        }
    }
}
```

The running scan job is exposed at `application.attributes[SuspendoSignalPollerJobKey]`.

## Wiring into Spring Boot

In [Spring Boot](spring-integration.md), expose a `SuspendoSignalResumer` bean to opt into Spring-managed signal wakeups. The starter autoconfigures a `SignalPoller` bean (isolating per-wait resumption errors so the loop keeps running) and hosts it inside `SuspendoLifecycle` (`SmartLifecycle`), stopping the scan loop before workers drain:

```kotlin
@Configuration(proxyBeanMethods = false)
class SignalsConfig {

    @Bean
    fun signalResumer(workflowRunner: ExpenseWorkflowRunner): SuspendoSignalResumer =
        SuspendoSignalResumer { wait -> workflowRunner.run(wait.ref.workflowId) }
}
```

External Spring controllers send signals directly through `Suspendo.sendSignal(journal, workflowId, signalName, payload, idempotencyKey)`. Tune the scan interval with one optional property (defaults to `5000` ms; absent `SuspendoSignalResumer`, no `SignalPoller` bean is created):

```yaml
suspendo:
  signals:
    scan-interval-millis: 5000
```

Declaring your own `SignalPoller` `@Bean` overrides the autoconfigured bean (`@ConditionalOnMissingBean`) while still being started and stopped by `SuspendoLifecycle`.

## Crash story: a waiting workflow survives restarts

Suppose `order-42` runs `step("notify-reviewer")`, reaches `awaitSignalOrNull<ApprovalDecision>("manager-approval", timeout = 7.days)`, writes a `WAITING` row to `suspendo_signal_waits` with `deadline = now + 7 days`, and yields — zero coroutines remain in memory. Two hours later the service restarts for a deploy (or crashes); while the pod is down, a webhook worker (or another replica) calls `Suspendo.sendSignal(journal, WorkflowId("order-42"), "manager-approval", ApprovalDecision(true, "alice"), idempotencyKey = "req-99")`, persisting a `PENDING` row in `suspendo_signals`. When the pod comes back up, `SignalPoller` scans `suspendo_signal_waits`, sees the `WAITING` row paired with a `PENDING` signal, and invokes `resume`. Replay skips `notify-reviewer` ([D2](design-notes.md#core-bets)), atomically claims the `PENDING` signal into `CONSUMED` and marks the wait `RESOLVED` with Alice's payload, and executes `step("disburse")` — even if two replicas raced to wake the same wait, the `FOR UPDATE SKIP LOCKED` claim resolves the wait once and the second replay reads the exact same `RESOLVED` payload.
