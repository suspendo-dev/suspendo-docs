# Static analysis with detekt

Suspendo replays a workflow body from the top after a crash, skipping completed `step { ... }` blocks and returning their journaled payloads ([D2](design-notes.md#core-bets)). A wall-clock read, a random value, a real-time sleep, or unjournaled I/O executed outside `step { ... }` can therefore return a different value on replay and silently diverge the workflow's control flow. The `suspendo-detekt` module is an opt-in [detekt](https://detekt.dev) plugin that catches the common offenders at build time — design decision [D14](design-notes.md#core-bets) Tier 1: static analysis instead of the rejected KSP/IR compiler plugins and runtime sandboxing, so workflows stay plain `suspend` functions.

!!! note "On Maven Central"
    `suspendo-detekt` has been a published Maven Central artifact (`io.github.suspendo-dev:suspendo-detekt`) since `0.3.0` — the 8th of the nine published modules. Building against unreleased library `main` instead? See [Getting started: bleeding edge](getting-started.md#bleeding-edge-local-development).

## The rule

The plugin ships one rule set:

| | |
|---|---|
| Rule set | `suspendo` |
| Rule | `NonDeterministicCallInWorkflow` (active by default) |
| detekt compatibility | `1.23.x` |

Inside any lambda passed to `workflow` (for example `Suspendo.workflow(id, journal) { ... }`), the rule flags calls **outside** a nested `step { ... }` block in these categories:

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

Each finding's message names the remedy for its category. In order of preference:

- **Move the work into `step("name") { ... }`** — the step executes once and its journaled result is returned on every replay, so time, randomness, and I/O are all safe inside ([D2](design-notes.md#core-bets)).
- **Use the durable APIs** — `WorkflowContext.clock` gives replay-stable time, and `WorkflowContext.delayUntil` is the durable sleep that survives crashes ([D4](design-notes.md#core-bets)).
- **Suppress deliberately** — `@Suppress("NonDeterministicCallInWorkflow")` works at call, function, or file scope when you can argue the call is replay-safe.
- **Allowlist a specific call** — the `ignoredCalls` option below, for calls your team has reviewed as a standing exception.

## Configuration

The rule runs out of the box with no YAML. To tune it, set it under the `suspendo` rule set in your `detekt.yml`:

```yaml
suspendo:
  active: true
  NonDeterministicCallInWorkflow:
    active: true
    ignoredCalls:
      - System.currentTimeMillis
      - kotlinx.coroutines.delay
```

Each `ignoredCalls` entry matches either the full call identifier or a dot-delimited suffix of it (`delay`, `System.currentTimeMillis`).

## What static analysis cannot see

The analysis is purely syntactic — it runs on the Kotlin PSI without a compiler plugin, so it is a guardrail, not a verifier:

- It cannot see through helper functions: a non-deterministic call hidden inside a helper the workflow body invokes is not flagged.
- It matches known call shapes: a call it does not know (your own `readConfigFromVault()` wrapper) is not flagged.

Pair the rule with the [testkit](testkit.md): detekt catches the known offenders on every build, and the testkit's virtual clock and crash injection prove the replay behavior of everything that remains.

One boundary worth naming: the rule guards determinism, not schema identity — since the 0.11.0 train that is engine-guarded ([D10 v2](workflow-versioning.md)): every step completion records a schema hash and the replay-time `SchemaMismatchPolicy` check surfaces payload drift, so no detekt rule ships for schemas (any schema-shaped lint is Tier-2 material deferred with [D14](design-notes.md#core-bets)).

## Reference

- Rule source and rationale: the [`suspendo-detekt` module](https://github.com/suspendo-dev/suspendo/tree/main/suspendo-detekt)
- Shipped in 0.3.0 ([roadmap](roadmap.md)) — issue [#78](https://github.com/suspendo-dev/suspendo/issues/78), PR [#84](https://github.com/suspendo-dev/suspendo/pull/84)
- Design decision [D14](design-notes.md#core-bets) in the [design notes](design-notes.md)
