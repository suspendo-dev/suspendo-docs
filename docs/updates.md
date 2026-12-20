# Updates

> **Ask a running workflow a question and await its durable reply — `sendUpdate` in, `replyUpdate` out, the caller polls, and no coroutine parks anywhere.**

Signals ([D17](design-notes.md#core-bets)) are fire-and-forget: `Suspendo.sendSignal` delivers an event into a workflow but returns nothing the sender can wait on, so a caller cannot *ask a running workflow a question* and read its answer. Updates ([D19](design-notes.md#core-bets)) are the question channel — workflow-side `awaitUpdate` / `awaitUpdateOrNull` consume a typed update exactly like `awaitSignal` consumes a signal, `replyUpdate` journals the answer onto the wait row, and producer-side `Suspendo.sendUpdate` returns an `UpdateHandle` whose `reply(timeout)` polls the durable reply column (the DBOS `get_event` pattern). Under the hood an update row **is** a signal row — same `PENDING`/`CONSUMED` lifecycle, same FIFO-per-name claim, same dedup index — so the yield machinery stays byte-for-byte untouched and `SignalPoller` wakes update waits exactly like signal waits.

**Shipped in milestone 17 (M17):** the two items [D19](design-notes.md#core-bets) deferred are settled as [D24](design-notes.md#core-bets) and shipped. Update-with-start is `Suspendo.sendUpdateWithStart(...)`, a start-or-update entry over the same `UpdateJournal` rows and terminal-header checks — it starts the workflow (the body carried at the call site, D1's no-registry rule) when the id has no header, buffers into a running one, and still rejects a terminal one; the shipped contract is in [Update-with-start](#update-with-start) below. The read-only query half is the `RunQuery` capability — `Suspendo.queryRun(...)`, `Suspendo.readStepResult<T>(...)`, and the `GET {basePath}/runs/{workflowId}/snapshot` admin route — so a caller can see a run's step progress, pending timers, and open waits without hand-deriving them from `pollEvent`; it is documented on [run queries](run-query.md).

## Core API (`dev.suspendo.core`)

```kotlin
// Inside Suspendo.workflow(workflowId, journal) { ... }
suspend inline fun <reified T> WorkflowContext.awaitUpdate(
    name: String,
    updateName: String = name,
    codec: StepCodec = JsonStepCodec(),
): T

suspend inline fun <reified T> WorkflowContext.awaitUpdateOrNull(
    name: String,
    timeout: kotlin.time.Duration,
    updateName: String = name,
    codec: StepCodec = JsonStepCodec(),
): T?

// Journals the answer onto the wait row — exactly where an earlier awaitUpdate consumed
suspend inline fun <reified T> WorkflowContext.replyUpdate(name: String, reply: T?)

// External producer (HTTP endpoint, webhook handler, message consumer)
suspend inline fun <reified T> Suspendo.sendUpdate(
    journal: Journal,
    workflowId: WorkflowId,
    updateName: String,
    payload: T?,
    idempotencyKey: String? = null,
    codec: StepCodec = JsonStepCodec(),
    expiresAt: Instant? = null,
): SendUpdateResult

sealed interface SendUpdateResult {
    data class Accepted(val updateId: Long, val handle: UpdateHandle) : SendUpdateResult
    data class Duplicate(val updateId: Long, val handle: UpdateHandle) : SendUpdateResult
    data class WorkflowAlreadyTerminal(val workflowId: WorkflowId) : SendUpdateResult
}

// Update-with-start (M17, D24): the sendUpdate parameter list plus the workflow body —
// the body runs only on the start arm, in the caller's process
suspend inline fun <reified T> Suspendo.sendUpdateWithStart(
    journal: Journal,
    workflowId: WorkflowId,
    updateName: String,
    payload: T?,
    idempotencyKey: String? = null,
    codec: StepCodec = JsonStepCodec(),
    expiresAt: Instant? = null,
    block: suspend WorkflowContext.() -> Unit,
): SendUpdateWithStartResult

sealed interface SendUpdateWithStartResult {
    data class Started(val updateId: Long, val handle: UpdateHandle) : SendUpdateWithStartResult
    data class Buffered(val updateId: Long, val handle: UpdateHandle) : SendUpdateWithStartResult
    data class Duplicate(val updateId: Long, val handle: UpdateHandle) : SendUpdateWithStartResult
    data class WorkflowAlreadyTerminal(val workflowId: WorkflowId) : SendUpdateWithStartResult
}

// Caller-side handle: polls the durable reply row — plain polling, never a caller-side yield
class UpdateHandle(val updateId: Long) {
    suspend fun <R> reply(
        timeout: java.time.Duration,
        pollInterval: java.time.Duration = Duration.ofMillis(500),
        clock: Clock = Clock.system,
        codec: StepCodec = JsonStepCodec(),
    ): R?
}
```

`UpdateJournal` is an optional backend capability extending `SignalJournal`, implemented by `PostgresJournal`, `SqliteJournal`, and testkit `InMemoryJournal`; calling `awaitUpdate`, `awaitUpdateOrNull`, `replyUpdate`, `Suspendo.sendUpdate`, or `Suspendo.sendUpdateWithStart` on a journal without it fails fast with `UnsupportedOperationException`. Wait names (`name`) are unique per workflow invocation and shared with the `awaitSignal` registry — both wait kinds key the same D17 wait table, so registering the same name twice throws `DuplicateSignalWaitException`. Note the duration types: workflow-side waits take `kotlin.time.Duration`; the producer-side `reply` poll bound takes either — the `java.time.Duration` signature above, or a `kotlin.time.Duration` twin that converts and delegates to it ([#252](https://github.com/suspendo-dev/suspendo/issues/252), [D23](design-notes.md#core-bets)). The twin — `handle.reply<String>(timeout = 30.seconds)`, in the explicit-serializer form too — keeps the 500 ms `pollInterval` default and refuses `Duration.INFINITE` (or its negation) with `IllegalArgumentException`.

## Update-with-start

[Temporal's Update-with-Start](https://docs.temporal.io/develop/java/workflows/message-passing) — "start a Workflow Execution and execute an Update in the same operation" — is the answer to the webhook-before-start race `sendUpdate` cannot cover: an update sent to an id that has not started yet has nothing to buffer into and nothing to reject. `Suspendo.sendUpdateWithStart` ([D24](design-notes.md#core-bets), issue [#279](https://github.com/suspendo-dev/suspendo/issues/279)) ships that reach: the same parameter list as `sendUpdate` plus the workflow **body** carried at the call site, deciding all four outcomes in **one journal transaction** from the target's header state:

| Header state at the send | Outcome | What happens |
|---|---|---|
| No header (never started, or pruned — a pruned id starting again is a first run per [D20](design-notes.md#core-bets)) | `Started` | one transaction claims the `RUNNING` header by insert (`ON CONFLICT DO NOTHING` — the D16 exactly-once role) and inserts the `PENDING` update row, then **the caller's process runs the carried body** as the run's first worker — because the just-inserted row is the earliest `PENDING` candidate at that name, the body's first `awaitUpdate` consumes it synchronously in-process, with no poller round trip |
| Header `RUNNING` | `Buffered` | byte-for-byte `sendUpdate` semantics: the update buffers `PENDING` and the local body never runs — `SignalPoller` wakes the run at its next await point; a racing second start sees the claimed header in its own transaction and reduces to this arm, so two racing starts cannot double-run the body |
| Duplicate `(workflowId, updateName, idempotencyKey)` | `Duplicate` | the [D19](design-notes.md#core-bets) dedup spans `PENDING` and consumed rows unchanged: a retried start-or-update gets a handle onto the **original** update, so a retry after a crash cannot double-start — the header claim is the second exactly-once guard beside the dedup |
| Header terminal (`COMPLETED` / `FAILED`) | `WorkflowAlreadyTerminal` | the [D17](design-notes.md#core-bets) terminal check verbatim: the send is rejected without inserting an orphaned row — **an update never restarts a finished run**, because restarting would silently replay its journaled body; deliberate reopen stays an operator act (`AdminWriteOps.retry`) |

Why the body travels at the call site: there is no reflective workflow registry ([D1](design-notes.md#core-bets) — the host owns the Kotlin lambda), so the start arm must carry the code. Only the transaction that claimed the header sees `Started`, and the body runs as a plain `Suspendo.workflow` call — a body that reaches an unresolved wait ends the call with a `WorkflowYieldedException` like every worker invocation, leaving nothing parked in the caller's process. The result is returned after the start arm's body finishes or yields; the `Started.handle` polls the durable reply (`UpdateHandle.reply`) that the body — or a later wake — writes via `replyUpdate`.

The prune boundary ([D20](design-notes.md#core-bets)) is the transaction order itself: a claimed `RUNNING` header is invisible to a prune (its selection is terminal-only, so a start cannot be pruned out from under the running body), and a `WorkflowAlreadyTerminal` observed a tick before a prune committed is followed by a clean first start on retry.

`sendUpdateWithStart` is a new entry with a new sealed result type — deliberately not a widening of `SendUpdateResult`, so no existing exhaustive `when` recompiles. Like every caller-side update entry it never belongs inside a workflow body: the carried body is a workflow invocation and the entry re-enters the journal outside any run ([D1](design-notes.md#core-bets)/[D2](design-notes.md#core-bets)) — the same structural exclusion `UpdateHandle.reply` documents above.

## A complete round trip

A payment workflow pauses at a fraud review; a human analyst (or fraud service) posts the verdict to an HTTP endpoint, and the endpoint awaits the workflow's confirmation before responding:

```kotlin
import dev.suspendo.core.SendUpdateResult
import dev.suspendo.core.WorkflowId
import dev.suspendo.ktor.Suspendo
import io.ktor.http.HttpStatusCode
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.routing.post
import io.ktor.server.routing.routing
import kotlinx.serialization.Serializable
import java.time.Duration
import java.time.Instant
import kotlin.time.Duration.Companion.days
import kotlin.time.Duration.Companion.seconds
import dev.suspendo.core.Suspendo as CoreSuspendo

@Serializable
data class FraudVerdict(val approved: Boolean, val reviewer: String)

@Serializable
data class FraudAck(val captured: Boolean)

suspend fun runPayment(journal: Journal, workflowId: WorkflowId) {
    CoreSuspendo.workflow(workflowId, journal) {
        step("hold-funds") { payments.hold(workflowId.value); "held" }
        val verdict = awaitUpdateOrNull<FraudVerdict>("fraud-verdict", timeout = 1.days)
        if (verdict == null) {
            step("auto-decline") { payments.decline(workflowId.value); "declined" }
        } else {
            val ack = if (verdict.approved) {
                FraudAck(captured = step("capture") { payments.capture(workflowId.value); true })
            } else {
                FraudAck(captured = false)
            }
            replyUpdate("fraud-verdict", ack)
        }
    }
}

// Inside Application.module()
install(Suspendo) {
    this.journal = journal
    signals {
        scanInterval = 5.seconds // wakes the update wait exactly like a signal wait
        resume = { wait -> runPayment(journal, wait.ref.workflowId) }
    }
}

routing {
    post("/payments/{id}/fraud-verdict") {
        val workflowId = WorkflowId(call.parameters["id"]!!)
        val verdict = call.receive<FraudVerdict>()
        val result = CoreSuspendo.sendUpdate(
            journal = journal,
            workflowId = workflowId,
            updateName = "fraud-verdict",
            payload = verdict,
            idempotencyKey = call.request.headers["Idempotency-Key"],
            expiresAt = Instant.now().plus(Duration.ofMinutes(5)),
        )
        when (result) {
            is SendUpdateResult.WorkflowAlreadyTerminal ->
                call.respond(HttpStatusCode.Conflict, "payment already finished")
            else -> {
                // Accepted and Duplicate both carry a handle onto the same update row
                val ack = result.handle.reply<FraudAck>(timeout = 10.seconds)
                if (ack != null) call.respond(HttpStatusCode.OK, ack)
                else call.respond(HttpStatusCode.RequestTimeout, "workflow did not reply in time")
            }
        }
    }
}
```

The reply polling needs no journal of its own: the endpoint is ordinary application code, so `reply` is a plain poll loop over the durable reply column every 500 ms until the answer lands or the 10 s bound passes.

A reply row deleted under the operator's journal is not a timeout: if [D20](design-notes.md#core-bets) retention prunes the run while a caller is still polling `reply`, the poll's widened `UpdateJournal.lookupUpdateReply` answers `UpdateReplyLookup.Missing` — "vanished after seen", since the polled update provably existed when the handle was issued — and `reply` raises `UpdateReplyPrunedException(updateId)` immediately instead of spinning to its bound; a `null` return still means **timeout only** (the `enqueueAndAwaitOrNull` convention), while an update row that exists without a reply yet — `PENDING`, consumed-but-unanswered, or expired-unconsumed — keeps the poll waiting on `UpdateReplyLookup.Awaiting`.

## Semantics

### Delivery, deduplication, deadlines, and busy workflows

| Dimension | Rule |
|---|---|
| Update = signal row | An update is stored in the same `suspendo_signals` table with the same `PENDING`/`CONSUMED` lifecycle, FIFO per `(workflowId, updateName)` ordered by monotonic `update_id ASC`, and is consumed by the same wait state machine; only the reply columns on `suspendo_signal_waits` and `expires_at` on `suspendo_signals` are new ([D19](design-notes.md#core-bets)). |
| Early updates (`PENDING`) | Updates arriving before the workflow reaches `awaitUpdate` persist as `PENDING` — never dropped, never executed at a random later point. `expiresAt` bounds how long an update may sit unconsumed: once the backend clock passes it the row is **terminal** — never consumed by a later wait and excluded from wakeup scans; `null` leaves it open-ended like a D17 signal. |
| Deduplication | Passing a non-null `idempotencyKey` enforces uniqueness on `(workflowId, updateName, idempotencyKey)` across **both** `PENDING` and consumed rows: retries return `SendUpdateResult.Duplicate(originalUpdateId)` with a handle onto the **original** update — both callers read the same journaled reply. `null` keys stay at-least-once. |
| Busy workflows (no busy rejection) | There is no Temporal-style pre-accept validator or busy rejection: an update sent while the run is mid-step **buffers** as `PENDING` until the run's next await point. The honest price is latency — an answer arrives when the run next awaits, never mid-step. Rejection happens only against terminal run headers (`SendUpdateResult.WorkflowAlreadyTerminal` for a `COMPLETED`/`FAILED` run — no orphaned row). |
| Deadlines come in pairs | The caller-side `reply(timeout)` is a poll bound and returns `null` **only** on timeout; the workflow-side `awaitUpdateOrNull` pins `deadline = clock.now() + timeout` once and never shifts it on replay, journaling `TIMED_OUT` when it passes. Either half expiring does not move the other: a timed-out caller still lets the workflow consume and reply, and a timed-out workflow still lets a later caller poll the (never-written) reply. After `TIMED_OUT` no replyable wait exists at the name — a `replyUpdate` there fails fast with `IllegalStateException`. |
| Payloads and replies | Serialized via `StepCodec` (`JsonStepCodec` default, `@Serializable`, semantic JSON equality per [D13](design-notes.md#core-bets), Postgres `jsonb` / SQLite `TEXT`). The reply is journaled on the wait row (`reply_payload` / `replied_at`) — **first reply wins**, and every replay of `replyUpdate` returns `ALREADY_REPLIED` and observes the same reply per [D2](design-notes.md#core-bets). A null reply decodes only into a nullable type; otherwise `PayloadDecodeException`. |

### Two structural exclusions

1. **Never call `UpdateHandle.reply` inside a workflow body.** A poll is not journaled, so a crash-replayed workflow would re-poll non-deterministically ([D1](design-notes.md#core-bets)/[D2](design-notes.md#core-bets)). Inside workflow code the result channel is `replyUpdate` writing the reply; the caller side is `reply` from outside the run.
2. **Workflow-to-workflow request/response composes from two signals** (a request signal + a reply signal, [D17](design-notes.md#core-bets)) — not from a workflow polling another workflow's reply, which would keep both runs alive for the whole round trip. The same exclusion Temporal documents for updates.

## Storage migrations

- **Postgres (`suspendo-postgres`):** Apply the additive migration resource `db/V7__update_replies.sql` (`PostgresJournal.UPDATE_REPLIES_DDL_RESOURCE`) after the earlier migrations (`V1`–`V6`; it only touches the V4 signal tables). It adds `reply_payload` / `replied_at` to `suspendo_signal_waits` and `expires_at` to `suspendo_signals` — signals written by `sendSignal` keep `expires_at NULL` and are unaffected. Suspendo never auto-migrates Postgres.
- **SQLite (`suspendo-sqlite`):** The reply and expiry columns are auto-provisioned in `SqliteJournal`'s bundled schema; no manual DDL step is needed.

## Wiring into Ktor

Updates need **no new poller wiring**: an update wait is a signal wait, so the opt-in `signals { ... }` block on the [Ktor plugin](ktor-plugin.md) — the `SignalPoller` scan loop started on `ApplicationStarted` and stopped before worker drain — already wakes runs waiting on `awaitUpdate` (see the `signals { ... }` block in the round-trip above; the running job is exposed at `application.attributes[SuspendoSignalPollerJobKey]`). The producer side is just `Suspendo.sendUpdate` from a route, as shown above. An operator gets the read-only half without wiring: the opt-in [web console](console.md#run-detail) (ships in 0.12.0) lists a run's open waits — update waits included, with the update name, the signal name, and the pinned deadline — on its Run detail page, straight from the [run snapshot](run-query.md). The console has no form that sends an update; the producer side stays your code.

## Wiring into Spring Boot

The same holds in [Spring Boot](spring-integration.md): the autoconfigured `SignalPoller` (opted in with a `SuspendoSignalResumer` bean, hosted in `SuspendoLifecycle`) wakes update waits like signal waits — no new bean, no new property. External controllers send updates directly through `Suspendo.sendUpdate(journal, workflowId, updateName, payload, idempotencyKey)` and poll `UpdateHandle.reply`:

```kotlin
@RestController
class FraudVerdictController(private val journal: Journal) {

    @PostMapping("/payments/{id}/fraud-verdict")
    suspend fun postVerdict(
        @PathVariable id: String,
        @RequestBody verdict: FraudVerdict,
        @RequestHeader("Idempotency-Key") idempotencyKey: String?,
    ): ResponseEntity<Any> {
        val result = CoreSuspendo.sendUpdate(
            journal = journal,
            workflowId = WorkflowId(id),
            updateName = "fraud-verdict",
            payload = verdict,
            idempotencyKey = idempotencyKey,
            expiresAt = Instant.now().plus(Duration.ofMinutes(5)),
        )
        return when (result) {
            is SendUpdateResult.WorkflowAlreadyTerminal -> ResponseEntity.status(409).build()
            else -> {
                val ack = result.handle.reply<FraudAck>(timeout = 10.seconds)
                if (ack != null) ResponseEntity.ok(ack)
                else ResponseEntity.status(408).build()
            }
        }
    }
}
```
