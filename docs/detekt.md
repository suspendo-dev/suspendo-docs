# Static analysis with detekt

Suspendo replays a workflow body from the top after a crash, skipping completed `step { ... }` blocks and returning their journaled payloads ([D2](design-notes.md#core-bets)). A wall-clock read, a random value, a real-time sleep, or unjournaled I/O executed outside `step { ... }` can therefore return a different value on replay and silently diverge the workflow's control flow. The `suspendo-detekt` module is an opt-in [detekt](https://detekt.dev) plugin that catches the common offenders at build time — design decision [D14](design-notes.md#core-bets) Tier 1: static analysis instead of the rejected KSP/IR compiler plugins and runtime sandboxing, so workflows stay plain `suspend` functions.

!!! note "On Maven Central"
    `suspendo-detekt` has been a published Maven Central artifact (`io.github.suspendo-dev:suspendo-detekt`) since `0.3.0` — the 8th of the nine published modules. Building against unreleased library `main` instead? See [Getting started: bleeding edge](getting-started.md#bleeding-edge-local-development).

## The rules

The plugin ships one rule set with three rules, each active by default:

| Rule set | Rule | Since | Flags inside `workflow { ... }` outside `step { ... }` |
|---|---|---|---|
| `suspendo` | `NonDeterministicCallInWorkflow` | 0.3.0 | calls that can return a different value on replay and silently diverge the workflow's control flow |
| `suspendo` | `BlockingCallInWorkflow` | 0.12.0 train | calls that park the workflow worker thread and re-execute on crash replay |
| `suspendo` | `PrintlnInWorkflow` | 0.12.0 train | stdout writes that print again on every crash replay |

!!! note "Ships on the 0.12.0 train — not on Maven Central yet"
    `BlockingCallInWorkflow` and `PrintlnInWorkflow` are on library `main`; the latest published release is `0.11.0`, and its `suspendo-detekt` artifact carries `NonDeterministicCallInWorkflow` only. To lint with all three today, publish `main` with `./gradlew publishToMavenLocal` and see [Getting started: bleeding edge](getting-started.md#bleeding-edge-local-development).

The rule set is built against detekt `1.23.x`. All three rules share one scope: inside any lambda passed to `workflow` (for example `Suspendo.workflow(id, journal) { ... }`), a rule flags calls **outside** a nested `step { ... }` block, and all three accept the same escape hatches — move the call into `step { ... }`, `@Suppress` the rule by name, or allowlist the call with `ignoredCalls`.

### `NonDeterministicCallInWorkflow`

Replay determinism — design decision [D14](design-notes.md#core-bets) Tier 1. The categories:

| Category | Flagged calls |
|---|---|
| System and wall clocks | `System.currentTimeMillis()`, `System.nanoTime()`, `Instant.now()`, `LocalDateTime.now()`, `LocalDate.now()`, `LocalTime.now()`, `ZonedDateTime.now()`, `OffsetDateTime.now()`, `OffsetTime.now()`, `Clock.system*()` (`system`, `systemUTC`, `systemDefaultZone`), `Clock.System.now()`, `java.util.Date()` |
| Randomness | `kotlin.random.Random` / `Random.Default` `next*` calls (`nextInt`, `nextLong`, `nextDouble`, `nextFloat`, `nextBoolean`, `nextBytes`, `nextBits`, `nextUInt`, `nextULong`, `nextUBytes`), imported `kotlin.random.next*`, `java.util.Random()`, `SecureRandom()`, `ThreadLocalRandom.current()`, `Math.random()` |
| Random identity | `java.util.UUID.randomUUID()` |
| Real-time sleep | `kotlinx.coroutines.delay(...)` — the finding points to the durable `WorkflowContext.delayUntil` |
| File I/O | `Files.*` read/write/filesystem operations, `FileChannel.open` / `AsynchronousFileChannel.open`, `FileInputStream` / `FileOutputStream` / `FileReader` / `FileWriter` / `RandomAccessFile`, `File` / `Path` read/write helpers (`readText`, `readBytes`, `readLines`, `forEachLine`, `useLines`, `inputStream`, `bufferedReader`, `reader`, `writeText`, `writeBytes`, `appendText`, `appendBytes`, `outputStream`, `bufferedWriter`, `listFiles`) |
| Network I/O | `Socket` / `ServerSocket` / `DatagramSocket`, `SocketChannel.open` / `ServerSocketChannel.open` / `DatagramChannel.open`, `InetAddress.getByName` / `getAllByName` / `getLocalHost`, `URL.openStream` / `openConnection` / `readText` / `readBytes`, `HttpClient.send` / `sendAsync` |

Not flagged: calls inside `step { ... }`, calls outside `workflow { ... }`, calls on lambdas passed to anything other than `workflow`, deterministic calls (`UUID.fromString`, `Clock.fixed`, a seeded `Random(seed)`), and Suspendo's own durable APIs (`WorkflowContext.clock`, `WorkflowContext.delayUntil`).

A finding looks like this:

```text
Non-deterministic call 'kotlinx.coroutines.delay' inside workflow body outside step { } does not survive crashes and can diverge on replay (D14). Move inside step { } or use the durable APIs (WorkflowContext.delayUntil).
```

### `BlockingCallInWorkflow`

Blocking calls (milestone 20, Tier 2 — issue [#295](https://github.com/suspendo-dev/suspendo/issues/295)). A call that parks the workflow worker thread stalls every other workflow sharing the pool, and its effect re-executes on replay. Flagged calls — matched unqualified, fully qualified, through a static import, or through an import alias:

| Flagged call | Matched shapes |
|---|---|
| `kotlinx.coroutines.runBlocking` | `runBlocking { ... }`, `kotlinx.coroutines.runBlocking { ... }`, or an alias such as `import kotlinx.coroutines.runBlocking as blockUntil` |
| `java.lang.Thread.sleep` | `Thread.sleep(...)`, `java.lang.Thread.sleep(...)`, `Thread.currentThread().sleep(...)`, or a static import (alias included) |
| `java.util.concurrent.TimeUnit.sleep` | `TimeUnit.<UNIT>.sleep(...)` for `NANOSECONDS`, `MICROSECONDS`, `MILLISECONDS`, `SECONDS`, `MINUTES`, `HOURS`, and `DAYS` |
| `java.lang.Thread.join` | `join` with up to two arguments on a `Thread`-typed receiver — `Thread`, fully qualified, import alias, or `Thread.currentThread()` — or on any receiver whose last name segment mentions a thread (`workerThread.join(1_000)`) |
| `java.lang.Object.wait` | `wait` with up to two arguments, on any receiver |

Not flagged: the same calls inside `step { ... }`, the same calls outside `workflow { ... }`, and suspend `Job.join()` — it suspends the coroutine instead of parking the worker thread. The receiver checks are textual, not typed — a PSI-only rule has no compiler types — so `join` is recognized by thread-shaped receiver text and `wait` by its zero-to-two-argument shape.

A finding looks like this:

```text
Blocking call 'kotlinx.coroutines.runBlocking' inside workflow body outside step { } blocks the workflow worker thread and can deadlock on crash replay. Use launch/async or move the work into step { }.
Blocking call 'java.lang.Thread.sleep' inside workflow body outside step { } blocks a workflow worker thread and re-executes on crash replay. Move the work into step { }.
```

To fix one, move the work into `step("name") { ... }` or — for `runBlocking` — replace it with `launch` / `async`. To suppress: `@Suppress("BlockingCallInWorkflow")`, an `ignoredCalls` entry (the full identifier `kotlinx.coroutines.runBlocking`, or a dot-delimited suffix such as `runBlocking`), or `active: false`.

### `PrintlnInWorkflow`

Stdout writes (milestone 20, Tier 2 — issue [#296](https://github.com/suspendo-dev/suspendo/issues/296)). A stdout write executed outside `step { ... }` prints again on every replay, duplicating operator-facing output; the identical call inside `step { ... }` runs once per commit and is legitimate. Flagged calls:

| Flagged call | Matched shapes |
|---|---|
| `kotlin.io.println`, `kotlin.io.print` | `println(...)`, `kotlin.io.println(...)`, or an alias such as `import kotlin.io.println as log` |
| `java.lang.System.out.println` / `.print` / `.printf` / `.format` | receiver written `System.out` or `java.lang.System.out` |
| any `java.lang.System.err.*` call | receiver written `System.err` or `java.lang.System.err` |

Not flagged: writes inside `step { ... }`, writes outside `workflow { ... }`, and bare `println` / `print` in a file that declares its own `println` / `print` function or imports a different `println` / `print` — an explicit `kotlin.io.println(...)` there is still flagged.

A finding looks like this:

```text
stdout write 'kotlin.io.println' inside workflow body outside step { } duplicates on every crash replay. Move into step { } or log outside the workflow.
```

To fix one, move the write into `step("name") { ... }` or log outside the workflow. To suppress: `@Suppress("PrintlnInWorkflow")`, an `ignoredCalls` entry (`kotlin.io.println`, or a dot-delimited suffix such as `System.err.println`), or `active: false`.

**The `flagsSystemStreams` knob** (default `true`). Set `flagsSystemStreams: false` to keep `System.out` / `System.err` calls legal in a workflow body; bare `println(...)` stays flagged either way.

## Setup

Add the plugin to the `detektPlugins` configuration in your `build.gradle.kts`. Detekt discovers the rule set automatically via `META-INF/services/io.gitlab.arturbosch.detekt.api.RuleSetProvider` — there is nothing to register. The plugin declares `detekt-api` as `compileOnly`, so it runs against your project's detekt runtime and leaks no conflicting detekt dependency into your build.

```kotlin
plugins {
    id("io.gitlab.arturbosch.detekt") version "1.23.8"
}

detekt {
    buildUponDefaultConfig = true
    config.setFrom(files("config/detekt/detekt.yml"))
}

dependencies {
    detektPlugins("io.github.suspendo-dev:suspendo-detekt:0.9.0")
}
```

`buildUponDefaultConfig = true` merges the rule's bundled defaults, so the rule is active with no extra YAML and your `detekt.yml` only carries overrides.

## Fixing a finding

Each finding's message names the remedy for its rule. In order of preference:

- **Move the work into `step("name") { ... }`** — the step executes once and its journaled result is returned on every replay, so time, randomness, and I/O are all safe inside ([D2](design-notes.md#core-bets)); both Tier-2 rules accept the same move.
- **Use the durable APIs** — `WorkflowContext.clock` gives replay-stable time, and `WorkflowContext.delayUntil` is the durable sleep that survives crashes ([D4](design-notes.md#core-bets)).
- **Remove the blocking or the write** — `BlockingCallInWorkflow` names `launch` / `async` in place of `runBlocking`, and `PrintlnInWorkflow` names logging outside the workflow.
- **Suppress deliberately** — `@Suppress("NonDeterministicCallInWorkflow")` works at call, function, or file scope when you can argue the call is replay-safe; `@Suppress("BlockingCallInWorkflow")` and `@Suppress("PrintlnInWorkflow")` work the same way when the blocking or the write is intended.
- **Allowlist a specific call** — the `ignoredCalls` option below, for calls your team has reviewed as a standing exception.

## Configuration

Every rule runs out of the box with no YAML. To tune them, set them under the `suspendo` rule set in your `detekt.yml`:

```yaml
suspendo:
  active: true
  NonDeterministicCallInWorkflow:
    active: true
    ignoredCalls:
      - System.currentTimeMillis
      - kotlinx.coroutines.delay
  BlockingCallInWorkflow:
    active: true
    ignoredCalls:
      - runBlocking
  PrintlnInWorkflow:
    active: true
    ignoredCalls:
      - kotlin.io.println
    flagsSystemStreams: true
```

The shipped defaults are `active: true` with an empty `ignoredCalls` for every rule, and `flagsSystemStreams: true`; `active: false` turns one rule off. Each `ignoredCalls` entry matches either the full call identifier or a dot-delimited suffix of it (`delay`, `System.currentTimeMillis`, `runBlocking`, `System.err.println`).

## What static analysis cannot see

The analysis is purely syntactic — it runs on the Kotlin PSI without a compiler plugin, so it is a guardrail, not a verifier:

- It cannot see through helper functions: a non-deterministic call hidden inside a helper the workflow body invokes is not flagged.
- It matches known call shapes: a call it does not know (your own `readConfigFromVault()` wrapper) is not flagged.

Pair the rules with the [testkit](testkit.md): detekt catches the known offenders on every build, and the testkit's virtual clock and crash injection prove the replay behavior of everything that remains.

One boundary worth naming: the rule set guards the workflow body (determinism, blocking, stdout writes), not schema identity — since the 0.11.0 train that is engine-guarded ([D10 v2](workflow-versioning.md)): every step completion records a schema hash and the replay-time `SchemaMismatchPolicy` check surfaces payload drift, so no detekt rule ships for schemas (any schema-shaped lint is Tier-2 material deferred with [D14](design-notes.md#core-bets)).

## Reference

- Rule source and rationale: the [`suspendo-detekt` module](https://github.com/suspendo-dev/suspendo/tree/main/suspendo-detekt)
- `NonDeterministicCallInWorkflow` shipped in 0.3.0 ([roadmap](roadmap.md)) — issue [#78](https://github.com/suspendo-dev/suspendo/issues/78), PR [#84](https://github.com/suspendo-dev/suspendo/pull/84)
- `BlockingCallInWorkflow` — issue [#295](https://github.com/suspendo-dev/suspendo/issues/295), PR [#311](https://github.com/suspendo-dev/suspendo/pull/311); `PrintlnInWorkflow` — issue [#296](https://github.com/suspendo-dev/suspendo/issues/296), PR [#313](https://github.com/suspendo-dev/suspendo/pull/313) — both on the 0.12.0 train
- Design decision [D14](design-notes.md#core-bets) in the [design notes](design-notes.md)
