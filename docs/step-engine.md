# Step engine

How `suspendo-core` executes durable steps — the M1 heart of
[D2](design-notes.md#core-bets): durability comes from the journal, not from
transforming user code.

```kotlin
Suspendo.workflow(WorkflowId("order-1"), journal) {
    val charge = step("charge", retry = Backoff.exponential()) { paymentGateway.charge("order-1") } // step payloads are String?
    step("notify") { mailer.send("alice@example.com", "paid: $charge"); null }
}
```

## Semantics of `step(name, timeout = Duration.INFINITE, retry = RetryPolicy.none) { block }`

Every call looks up `(workflowId, name)` in the [journal](design-notes.md)
(D3):

| Journal state | Engine behavior |
|---|---|
| `Completed` record | Returns the recorded payload — the block is **never run** |
| No record | `markRunning`, then run the block; journal `Completed(payload)` |
| Block throws (attempts left) | Journal `Failed(msg, retryable = true, attempt)`, wait `retry.delayAfter(attempt)`, retry |
| Block throws (exhausted) | Journal `Failed(msg, retryable = false, attempt)`; propagate original exception (`maxAttempts == 1`) or `StepRetriesExhaustedException` (`maxAttempts > 1`) |
| Block exceeds `timeout` | Cancel the block, journal `Failed(timeout msg, retryable, attempt)` — same budget as thrown failures (see [D11](design-notes.md#core-bets)) |
| `Failed` record on replay | Not terminal — the block re-executes; a subsequent `Completed` supersedes `Failed` |
| External cancellation (`CancellationException`) | Propagates **without** journaling a failure and **without** retrying — the step is unfinished, not failed (see [D9](design-notes.md#core-bets)) |

Because completed steps short-circuit, replaying the same `WorkflowId` after
a crash resumes from exactly where the run stopped.

## Typed steps

The raw overload above stores and returns the journal's native currency, an opaque `String?`. The typed overload ([D7](design-notes.md#core-bets), [D23](design-notes.md#core-bets)) wraps the same engine with a `StepCodec` so a step's result travels as a real type — a reified form that derives the serializer from `T` (which must be `@Serializable`), and an explicit-serializer form for callers holding a `KSerializer` directly:

```kotlin
// on WorkflowContext — the receiver of a Suspendo.workflow body
suspend inline fun <reified T> step(
    name: String,
    timeout: kotlin.time.Duration = kotlin.time.Duration.INFINITE,
    retry: RetryPolicy = RetryPolicy.none,
    codec: StepCodec = JsonStepCodec(),
    noinline block: suspend () -> T,
): T

// explicit-serializer form
suspend fun <T> step(
    name: String,
    serializer: KSerializer<T>,
    timeout: kotlin.time.Duration = kotlin.time.Duration.INFINITE,
    retry: RetryPolicy = RetryPolicy.none,
    codec: StepCodec = JsonStepCodec(),
    block: suspend () -> T,
): T
```

```kotlin
@Serializable
data class Order(val id: String, val email: String)

Suspendo.workflow(WorkflowId("order-42"), journal) {
    val order = step<Order>("fetch") { orders.load(orderId) }
    // fetch's journaled payload is the codec's JSON: {"id":"order-42","email":"a@b.c"}
    step("notify") { mailer.send(order.email, "thank you"); null } // raw steps still journal String?
}
```

- **The type argument is explicit — and required.** Omitting `<T>` always binds the raw `String?` overload: `step("fetch") { orders.load(orderId) }` with a block returning `Order` reports a `String?` mismatch rather than inferring `T` (Kotlin overload resolution, probed in [D23](design-notes.md#core-bets)); spell it `step<Order>("fetch") { ... }`.
- **Same engine, same stored JSON ([D2](design-notes.md#core-bets)/[D13](design-notes.md#core-bets)).** The typed step runs through the same step-name registry (`DuplicateStepException`), the same guarded replay lookup, the same retry/timeout path ([D8](design-notes.md#core-bets)/[D11](design-notes.md#core-bets)), and the same admin-fence checks as the raw overload. Encoding runs inside the attempt — an encoding failure is journaled and retried under the step's own `retry` — and the stored payload is the same `Completed` record with [D13](design-notes.md#core-bets) semantic JSON equality. Raw and typed payloads are not interchangeable on one step name: typed `step<String>` stores JSON (`"y"`), the raw overload stores plain text (`y`).
- **Replay short-circuit returns the decoded value.** A `Completed` record short-circuits the step exactly as before — the recorded payload is decoded and returned, and the block is **never run**. Both the first execution and every replay return `codec.decode(...)`, so workflow code only ever sees values that round-tripped through the journal.
- **Nulls round-trip only when the type says so.** A nullable type argument carries a valueless completion — `step<Order?>("find") { orders.find(orderId) }` returns `null` on the first run and on every replay — while a `null` payload read as a non-nullable `T` throws `PayloadDecodeException`.
- **The `step<R>` ↔ `Suspendo.enqueueAndAwait<P, R>` pairing.** A queue consumer that journals its result under an agreed step name — `step<Receipt>("receipt") { receiptService.render(job) }` — pairs with `Suspendo.enqueueAndAwait<InvoiceJob, Receipt>(journal, "invoices", job, resultStepName = "receipt")`: the producer-side wait reads that step's `Completed` payload and decodes it with the same codec convention (see [Durable queues](queues.md#waiting-for-an-items-outcome-enqueueandawait)).

### Schema identity — `version` and `SchemaMismatchPolicy`

Every completion also records the step's schema hash ([D10 v2](workflow-versioning.md), issue [#267](https://github.com/suspendo-dev/suspendo/issues/267)): SHA-256 over `(name, version, canonical SerialDescriptor tree)` for typed steps, over `(name, 1, "raw")` for the raw overload. The typed overloads carry `version: Int = 1` as the intentional-bump knob — bump it when you change a step's logic or result shape under the same name — while the raw overload records version 1. On replay of a `COMPLETED` step the engine compares the recorded hash against the one the current code computes **before** returning or decoding the payload, under `SchemaMismatchPolicy`:

| Policy | On a detected mismatch |
|---|---|
| `WARN_AND_CONTINUE` (default) | One structured warning (`workflowId`, `stepName`, both hashes, the declared `version`), then return/decode the recorded payload as normal |
| `FAIL_FAST` | Throws `StepSchemaMismatchException` before the codec runs — downstream steps never consume drifted data, and the step's retry budget is not spent on it |
| `IGNORE` | Proceed silently — no warning, no failure |

A `NULL` recorded hash (every row written before this guardrail shipped) never mismatches, and the D13 raw wrapper never participates — the hash is of the decoded shape, not the stored bytes. The full contract — what the hash is, the `V12` migration, what the guardrails do not catch — is on the [workflow versioning](workflow-versioning.md) page, and the `onSchemaMismatch` hook with the `suspendo.step.schema.mismatch` counter is on the [metrics](metrics.md#schema-mismatch-counter) page. The policy is set per host: the `schemaMismatchPolicy` knob on `Suspendo.workflow(...)` (inherited by workers replaying through the same entry point), the Ktor plugin's `workflow { schemaMismatchPolicy = ... }` block, or the Spring Boot `suspendo.schema-mismatch-policy` property.

## Retries and backoff (D8)

Retries are configured per step — the default is `RetryPolicy.none` so every
retried step explicitly opts into the idempotency contract below:

- `RetryPolicy.none` / `Backoff.none` — 1 attempt, no retries.
- `RetryPolicy.fixed(delay, maxAttempts = 3)` / `Backoff.fixed(...)` — constant
  delay between attempts.
- `RetryPolicy.exponential(maxAttempts = 3, base = 100.milliseconds, factor = 2.0)` /
  `Backoff.exponential(...)` — delay `base * factor^(failedAttempt - 1)`.

Each failed attempt journals `StepOutcome.Failed(message, retryable, attempt)`
before waiting. To test retries without real sleeps, pass a virtual-time `delay`
functor to `Suspendo.workflow(workflowId, journal, clock = ..., delay = { ... })`
(for example, advancing `VirtualClock` from `suspendo-test`). Cross-restart
retry budgets belong to recovery (D5).

## Cancellation (D9)

External coroutine cancellation of a running workflow — host shutdown after a
drain timeout (D6), caller cancellation of the enclosing scope, or an outer
`withTimeout` wrapping the workflow — propagates unchanged **without**
journaling `Failed` and **without** consuming a retry attempt
([D9](design-notes.md#core-bets)). The step stays unfinished (`RUNNING`, or
absent if cancelled before `markRunning`), its lease expires once the worker
stops renewing it, and a surviving worker re-adopts and replays the run from
the last `COMPLETED` step. Keeping cancellation journaling minimal protects
D8's `retryable` / `attempt` accounting and avoids ambiguity with admin `kill`
(which refuses live-leased runs with `409 Conflict` and marks unleased
non-completed steps `FAILED` non-retryably — see [Ktor plugin](ktor-plugin.md#admin-routes-run-listing-over-http)).
The workflow run-header ([#60](https://github.com/suspendo-dev/suspendo/issues/60), minimal D10 scope) records workflow-level `RUNNING`/`COMPLETED`/`FAILED`, but there is still no workflow-level `CANCELLED` status or durable cancellation audit trail (no shipped decision covers it). This posture is the other half of the structural contract with [Execution timeout (D11)](#execution-timeout-d11) below.

## Execution timeout (D11)

By default a step may run forever. Setting `timeout` bounds **each attempt** —
every retry gets a fresh window:

```kotlin
step("charge", timeout = 30.seconds, retry = Backoff.exponential()) {
    paymentGateway.charge(order)
}
```

A block that exceeds the window is cancelled (standard coroutine semantics —
the block stops at its next suspension point) and the timeout is journaled
exactly like a thrown failure: `StepOutcome.Failed(timeout message,
retryable, attempt)`, sharing the retry budget and attempt counter with thrown
failures. The default is `Duration.INFINITE`, so steps that never set a
`timeout` keep the exact pre-timeout semantics. Zero or negative durations
fail every attempt immediately.

Two interactions matter:

- **External cancellation always wins ([D9](design-notes.md#core-bets) ↔
  [D11](design-notes.md#core-bets)).** If the *workflow itself* is cancelled
  (host shutdown after drain, caller cancellation, or an outer `withTimeout`
  wrapping the whole workflow), the cancellation propagates unchanged — nothing
  is journaled, the step stays unfinished, and a later replay re-executes it
  (see [Cancellation (D9)](#cancellation-d9); admin `kill` is handled
  separately on unleased rows rather than via coroutine cancellation). Only the
  engine's own per-step timeout is converted into a journaled failure, and it
  surfaces as `StepTimedOutException` (`maxAttempts == 1`) or as the last cause
  of `StepRetriesExhaustedException` (`maxAttempts > 1`) — never as a
  `CancellationException`, so callers cannot mistake a durable step failure
  for a shutdown.

- **Timeout does not un-happen anything.** Cancelling the block stops it at
  its next suspension point, but a side effect it already performed (an HTTP
  call sent, a row written) *has happened* — and the retry runs on top of it.
  See the idempotency contract below; a step that sets a `timeout` must be
  idempotent under partial execution.

## Idempotency — read before writing step bodies

A crash between the block's side effects and the journal write is
indistinguishable from a step that was still *running*: **on replay the block
re-executes with no memory of the interrupted attempt**. Every step body must
be idempotent — or its external effects must be deduplicated with an
idempotency key of `workflowId + step name`. This is the workflow author's
responsibility — the same contract DBOS/Restate give their users. The same
holds, with extra force, for a step that sets a `timeout`: the block is
cancelled mid-flight, but its partial effects remain (D11).

## Rules

- **Step names are unique per workflow run.** Registering the same name twice
  in one invocation fails fast with `DuplicateStepException`. Replays are
  exempt: each invocation tracks its own names.
- **The raw payload stays `String?`** — typed results ride the `step<T>` overload (see [Typed steps](#typed-steps)) without changing the raw signature.
- **No blocking calls** — the engine is `suspend` end to end over the
  `Journal` protocol (D1); engine unit tests run against the in-memory journal
  with no IO.

## Durable sleep — `delayUntil(name, duration)`

A sleep is a journaled timer, not a parked coroutine
([D4](design-notes.md#core-bets)):

```kotlin
Suspendo.workflow(WorkflowId("order-1"), journal) {
    step("charge") { paymentGateway.charge(order) }
    delayUntil("remind", 24.hours)
    step("remind-customer") { mailer.remind(order) }
}
```

The first invocation journals a `TimerRecord` due in 24 hours and **ends
there** — it throws `WorkflowYieldedException`, the control-flow signal a
worker (or test) catches at the invocation boundary. A `TimerPoller` scans
the journal on an interval (clock and interval are injectable) and re-invokes
the run when the timer comes due: the replay returns `charge`'s recorded
payload without re-running it, consumes the timer, and continues to
`remind-customer`.

| Timer state at `delayUntil` | Engine behavior |
|---|---|
| No record | Schedule one (`dueAt = clock.now() + duration`), yield |
| `SCHEDULED`, deadline ahead | Yield again — replays never move a deadline |
| `SCHEDULED`, deadline passed | Consume (`FIRED`), continue past the sleep |
| `FIRED` | Already consumed on an earlier resume — continue |

Firing is **at-least-once**: the scan never claims timers, a crash between
wake-up and consumption re-delivers the timer, and scans fire late by up to
one scan interval — all harmless, because passing the sleep is idempotent and
time-based. Timer names are unique per workflow run (`DuplicateTimerException`),
the same rule as step names. The journal backend must implement the timer
operations — backends without them fail fast with
`UnsupportedOperationException` from the `Journal` defaults. A zero duration
continues immediately; a negative duration fails fast.

Running the poller in production — Ktor wiring, shutdown order against the
drain-aware plugin, interval sizing, and the Postgres interim story — is the
[Timer poller wiring](timer-poller-wiring.md) page.

## What is not here yet

Worker recovery (D5) and the remaining M1 items are separate issues — see the
[roadmap](roadmap.md).
