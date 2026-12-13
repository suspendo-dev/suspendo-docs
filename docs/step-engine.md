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
The workflow run-header ([#60](https://github.com/suspendo-dev/suspendo/issues/60),
minimal D10 scope) records workflow-level `RUNNING`/`COMPLETED`/`FAILED`, but
there is still no workflow-level `CANCELLED` status or durable cancellation
audit trail (that remains D10 v2 scope). This
posture is the other half of the structural contract with
[Execution timeout (D11)](#execution-timeout-d11) below.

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
- **Payloads are `String?` in M1** — a payload codec (open question 1, being
  resolved in D7) slots in as an overload without changing this signature.
- **No blocking calls** — the engine is `suspend` end to end over the
  `Journal` protocol (D1); engine unit tests run against the in-memory journal
  with no IO.

## Durable sleep — `delayUntil(name, duration)`

A sleep is a journaled timer, not a parked coroutine
([D4](design-notes.md#core-bets)):

```kotlin
Suspendo.workflow(WorkflowId("order-1"), journal) {
    step("charge") { paymentGateway.charge(order) }
    delayUntil("remind", Duration.ofHours(24))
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
