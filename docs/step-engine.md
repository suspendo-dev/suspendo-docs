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

## What is not here yet

`retry` / `delayUntil`, the Postgres journal, worker lifecycle and recovery
are separate M1 issues — see the [roadmap](roadmap.md).
