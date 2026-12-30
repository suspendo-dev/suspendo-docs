# Testkit — virtual time and crash injection

`suspendo-test` makes durable workflows testable without real sleeps and
without a database: the workflow runs against an in-memory journal on a
virtual-time scheduler, and a simulated crash rebuilds the engine while the
journal survives — the same replay semantics as a real restart
([D2](design-notes.md#core-bets)).

```kotlin
val engine = TestWorkflowEngine(clock = VirtualClock())

var fetches = 0
var crashes = 0

engine.runWorkflow(WorkflowId("order-1")) {
    val order = step("fetch") { fetches++; "order" }
    if (crashes == 0) {
        crashes++
        simulateCrash() // the process dies here, mid-workflow
    }
    step("charge") { "charged: $order" }
}

fetches shouldBe 1   // completed before the crash — restored, never re-ran
crashes shouldBe 1
```

## Dependency

The testkit ships as a Maven Central artifact since 0.6.0, under the `io.github.suspendo-dev` group:

```kotlin
testImplementation("io.github.suspendo-dev:suspendo-test:0.12.0") // pulls in suspendo-core + the Kotest runner/assertion bases
```

The artifact brings `suspendo-core` and Kotest onto the compile classpath (test code compiles against Kotest spec and assertion types); `kotlinx-coroutines-test` and `kotlinx-serialization-json` are runtime-only internals of the testkit. To build against unreleased library `main` instead, run `./gradlew publishToMavenLocal` in a clone of [suspendo](https://github.com/suspendo-dev/suspendo), add `mavenLocal()` to your repositories, and remove the repository again when you switch back to released versions (see [Getting started: bleeding edge](getting-started.md#bleeding-edge-local-development)).

## What each piece does

| Piece | Purpose |
|---|---|
| `TestWorkflowEngine(journal, clock)` | In-memory engine with the M1 step semantics; defaults: testkit `InMemoryJournal`, `Clock.system` |
| `runWorkflow(WorkflowId) { ... }` | Runs the body on a virtual-time scheduler — `delay()` never sleeps for real — and replays it after each simulated crash (bounded by `maxReplays`) |
| `step(name) { block }` | The engine matrix, see below |
| `simulateCrash()` | Keeps the journal, discards engine/process state; mid-run it aborts the body and triggers the replay, so steps that were in flight re-execute |
| `VirtualClock` | A mutable [Clock](design-notes.md#core-bets) for the engine's time reads (retry backoff, timers, leases — issues #3/#4); `advanceBy` / `advanceTo`, never backwards |
| `AbstractJournalContract` | The canonical journal protocol cases as a Kotest base — storage backends subclass it and run the same cases |

## Step semantics inside `runWorkflow`

Same rules the engine follows ([D2](design-notes.md#core-bets)):

| Journal state | `step` behavior |
|---|---|
| `Completed` record | Returns the recorded payload — the block is **never run** |
| No record | `markRunning`, run the block, journal `Completed(payload)` |
| Block throws | Journal `Failed`, propagate the original exception unchanged |
| `Failed` record | Not terminal — the block re-executes (retry policy is a separate issue) |
| Cancelled (`CancellationException`) | Propagates **without** journaling a failure — the step is unfinished, not failed |

Step results are `String` payloads in M1 — they round-trip through the
journal without a codec, exactly per [D7](design-notes.md#core-bets). Typed
results arrive with the payload codec (issue #2).

## Shared journal contract

Every `Journal` backend must satisfy the same protocol
([D3](design-notes.md#core-bets)). Backends subclass the shared Kotest base
instead of hand-rolling their own spec:

```kotlin
class PostgresJournalContractSpec : AbstractJournalContract({ PostgresJournal(dataSource) })
```

## Two independent time dials

- `delay()` inside workflow code moves the coroutine *scheduler* — virtual,
  never sleeps.
- `VirtualClock.advanceBy(...)` moves the *engine clock* that timers, leases
  and retries read.

They are separate dials on purpose: the first keeps test code fast, the
second lets tests script what the engine believes the wall clock says.
