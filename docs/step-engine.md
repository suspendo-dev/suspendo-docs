# Step engine

How `suspendo-core` executes durable steps — the M1 heart of
[D2](design-notes.md#core-bets): durability comes from the journal, not from
transforming user code.

```kotlin
Suspendo.workflow(WorkflowId("order-1"), journal) {
    val charge = step("charge") { paymentGateway.charge(order) }
    step("notify") { mailer.send(order.email, "paid: $charge") }
}
```

## Semantics of `step(name) { block }`

Every call looks up `(workflowId, name)` in the [journal](design-notes.md)
(D3):

| Journal state | Engine behavior |
|---|---|
| `Completed` record | Returns the recorded payload — the block is **never run** |
| No record | `markRunning`, then run the block; journal `Completed(payload)` |
| Block throws | Journal `Failed`, propagate the original exception unchanged |
| `Failed` record | Not terminal — the block re-executes (retry policy is a separate issue) |
| Cancelled (`CancellationException`) | Propagates **without** journaling a failure — the step is unfinished, not failed |

Because completed steps short-circuit, replaying the same `WorkflowId` after
a crash resumes from exactly where the run stopped.

## Idempotency — read before writing step bodies

A crash between the block's side effects and the journal write is
indistinguishable from a step that was still *running*: **on replay the block
re-executes with no memory of the interrupted attempt**. Every step body must
be idempotent — or its external effects must be deduplicated with an
idempotency key of `workflowId + step name`. This is the workflow author's
responsibility — the same contract DBOS/Restate give their users.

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

## What is not here yet

`retry`, worker recovery (D5) and the remaining M1 items are separate issues —
see the [roadmap](roadmap.md).
