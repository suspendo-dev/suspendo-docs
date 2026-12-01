# Announcement draft (not published)

> Draft only — for owner review before posting to Show HN and r/Kotlin. Excluded from the deployed documentation site via `exclude_docs` in `mkdocs.yml`.

## Draft title

Show HN: Suspendo – Embedded coroutine-native durable execution for Kotlin

## Draft body

Durable execution on the JVM today splits into two camps, and neither is coroutine-native. External orchestrators like Temporal, Restate, and LittleHorse require running a separate cluster or runtime, and Temporal's `temporal-kotlin` module is DSL sugar over the Java SDK with coroutines in workflow code officially unsupported. Embedded JVM libraries like DBOS Transact (Java) and JobRunr avoid an external server, but both are Java-idiomatic: DBOS models workflows as annotated Java methods on dedicated thread pools with no `suspend` support, and JobRunr uses Java lambdas with a Kotlin DSL only for schedules. A landscape review (verified 2026-11-28) found no embedded, suspend-first durable execution library for Kotlin.

Suspendo is an embedded, coroutine-native durable execution library for Kotlin (Apache-2.0, v0.1.0 on Maven Central). Long-running work is split into explicit `suspend` steps via `step(name) { ... }`. Each completed step is journaled with its serialized result (`kotlinx.serialization` JSON by default). After a crash or restart, replaying the workflow with the same `WorkflowId` skips every completed step by returning its journaled payload and resumes where execution stopped.

There is no orchestrator cluster, no sidecar, no annotation processor, and no bytecode weaving. On Postgres (`suspendo-postgres`), steps and leases live in one step journal table (`suspendo_step_journal`, keyed by `(workflow_id, step_name)`, using Postgres `now()` and `FOR UPDATE SKIP LOCKED` for coordinator-free lease recovery), shipped alongside durable-timer storage in a single DDL migration file (`V1__create_step_journal.sql`) that the library never auto-applies. Retries are opt-in per step (`RetryPolicy.none` by default, with `Backoff.fixed` and `Backoff.exponential`) so idempotency stays explicit at the call site. Durable sleeps (`delayUntil`) persist a timer record and end the invocation with `WorkflowYieldedException` rather than parking a coroutine; a `TimerPoller` re-invokes the workflow when the deadline passes.

Suspendo ships a Ktor plugin (`suspendo-ktor`) with drain-aware worker shutdown, optional timer-poller wiring, and opt-in HTTP admin routes (`GET /admin/runs`, `POST .../retry`, `POST .../kill`), plus Spring integration (`suspendo-spring` `SmartLifecycle` host and `suspendo-spring-boot-starter` autoconfiguration for Spring Boot 3.x). For local development, tests, and small single-host deployments without Postgres or Docker, `suspendo-sqlite` provides a file-backed or in-memory SQLite backend covering steps, durable timers, and `BEGIN IMMEDIATE`-serialized claims with automatic schema initialization.

### Example

From the getting-started guide:

```kotlin
import dev.suspendo.core.Backoff
import dev.suspendo.core.Suspendo
import dev.suspendo.core.WorkflowId
import dev.suspendo.postgres.PostgresJournal
import java.time.Duration
import javax.sql.DataSource

// a pooled DataSource — HikariCP or whatever pool your host provides
val journal = PostgresJournal(dataSource)

Suspendo.workflow(WorkflowId("order-42"), journal) {
    val order = step("fetch") { orders.load(orderId) }
    val charge = step("charge", retry = Backoff.exponential()) {
        gateway.charge(order) // must be idempotent — retries re-run the body
    }
    delayUntil("remind", Duration.ofHours(24)) // journaled timer — the run yields here
    step("notify") {
        mailer.send(order.email, "paid: $charge")
        null
    }
}
```

On the first invocation, `fetch` and `charge` run and persist their results, then `delayUntil` records a timer due 24 hours out and yields. When `TimerPoller` re-invokes `WorkflowId("order-42")` after the deadline passes, `fetch` and `charge` return their journaled payloads without re-executing their blocks, the timer transitions to `FIRED`, and `notify` runs. If the process dies mid-workflow, a restart or a surviving `PostgresWorker` adopting the expired lease replays from the last completed step.

### Benchmarks

Journal throughput measured by the `suspendo-bench` JMH module over the journal protocol only (no engine internals, every operation bridged through `runBlocking`).

| Journal operation | in-memory (testkit baseline) | SQLite (file-backed) | Postgres |
|---|---|---|---|
| `completeStep` (2 writes, ≈64-char JSON) | 5,021,416 ± 483,827 ops/s | 912 ± 7 ops/s | 431 ± 9 ops/s |
| `completeStep` (2 writes, ≈1024-char JSON) | 5,032,562 ± 371,452 ops/s | 900 ± 9 ops/s | 417 ± 14 ops/s |
| `scheduleTimer` (1 write, due 50 ms out) | 4,407,327 ± 292,171 ops/s | 1,827 ± 84 ops/s | 1,033 ± 10 ops/s |
| `pollDueTimers` scan, K = 10 (read-only) | 4,423,028 ± 388,066 scans/s | 29,601 ± 939 scans/s | 2,084 ± 47 scans/s |
| `pollDueTimers` scan, K = 1000 (read-only) | 9,153 ± 482 scans/s | 1,320 ± 56 scans/s | 1,140 ± 40 scans/s |

Caveats from the benchmark page:

- **Directional only:** Measured on one developer machine — AMD Ryzen 7 7700 (8 cores), 31 GiB RAM, Windows 11 (build 26300), JDK 21.0.5 (LTS), Postgres 18 in a Testcontainers container (Docker Desktop). JMH 1.37, throughput mode, 3 forks × (3 warmup + 3 measurement) iterations × 5 s, error is the JMH 99.9% confidence interval. These are not lab numbers or capacity claims; run `./gradlew :suspendo-bench:jmhRun` on your own hardware for numbers that apply to your environment.
- **Write shape:** `completeStep` performs two journal writes (`markRunning` + `complete` — about 2.3 ms per journaled step on Postgres and 1.1 ms on SQLite in this setup); `scheduleTimer` performs one write.
- **In-memory baseline caveat:** The SQLite and Postgres write numbers are fresh-step costs (every operation lands on a new ref). Because the in-memory journal retains every record and degrades under GC on an unbounded fresh workload, its benchmark cycles a bounded pool of 1M refs burned through during warmup, so its numbers represent the steady-state ceiling hitting the terminal-record guard.
- **Read-only timer scans:** `pollDueTimers` never mutates rows because timer delivery is at-least-once by contract.

### Honest limitations

- **At-least-once steps (idempotency required):** A crash between a step's external side effect and the journal write leaves the row `RUNNING`, so replay re-executes the block with no memory of the interrupted attempt. Every step body must be idempotent or deduplicate external calls using `workflowId + step name`. Write-ahead intent journaling for external side effects (D12) is a design proposal, not implemented yet.
- **At-least-once timers:** `TimerPoller` scans do not claim timers; a row stays `SCHEDULED` until the resumed run consumes it (`markTimerFired`). A crash between wake-up and consumption re-delivers the timer, and scans can fire late by up to one scan interval. On Postgres, delivery is gated by both the scan's `now` and Postgres `now()`, so a host clock ahead of the database never fires early (only late).
- **Backend-defined payload byte-format:** `PostgresJournal` stores payloads in a `jsonb` column, which enforces valid JSON and normalizes formatting (for example `{"amount":42}` round-trips as `{"amount": 42}` — semantic JSON content is preserved, byte-exact layout is not). `SqliteJournal` stores payloads as verbatim `TEXT` without JSON validation.
- **JVM-only, no KMP:** Although core engine logic is platform-free, the JDBC backends, `java.time.Duration` timer API, and framework modules target the JVM. Kotlin Multiplatform targets are deliberately deferred (see *Deferred (deliberately)* in the design notes).
- **No strict deterministic replay:** Suspendo does not rewrite bytecode, intercept non-deterministic calls, or enforce a positional event history like Temporal or Restate. Durability applies only at explicit `step(...)` and `delayUntil(...)` boundaries; an optional strict deterministic replay mode via codegen or a compiler plugin is deliberately deferred (see *Deferred (deliberately)* in the design notes).
- **SQLite concurrency scope and early-stage gaps:** `SqliteJournal` serializes writers via `BEGIN IMMEDIATE` (WAL + coroutine mutex + file lock) and is meant for a single JVM or a few local processes on one host — multi-host deployments and network filesystems (NFS/SMB) are not supported. Workflow version routing (D10 v2) and a durable workflow-level `CANCELLED` audit status (D9) are not implemented yet. In `0.1.0`, the Ktor plugin and Spring host wire worker lifecycle/drain, admin routes, and timers while orphaned-run adoption is driven via `PostgresWorker` directly; `suspendo-test` and `suspendo-micrometer` live in the repository and remain unpublished until their APIs stabilize.

### Links

- **Repository (Apache-2.0):** https://github.com/suspendo-dev/suspendo
- **Documentation site:** https://suspendo-dev.github.io/suspendo-docs/ ([getting started](https://suspendo-dev.github.io/suspendo-docs/getting-started/), [landscape](https://suspendo-dev.github.io/suspendo-docs/landscape/), [benchmarks](https://suspendo-dev.github.io/suspendo-docs/benchmarks/), [design notes](https://suspendo-dev.github.io/suspendo-docs/design-notes/))
- **Examples:** https://github.com/suspendo-dev/examples — [`ktor-postgres`](https://github.com/suspendo-dev/examples/tree/main/ktor-postgres) (Ktor 3 + PostgreSQL order workflow via Docker Compose) and [`sqlite-quickstart`](https://github.com/suspendo-dev/examples/tree/main/sqlite-quickstart) (plain Kotlin `main` + SQLite, JDK 21 only, no server or Docker)
- **Maven Central:** `io.github.suspendo-dev:*:0.1.0` ([Central Portal](https://central.sonatype.com/artifact/io.github.suspendo-dev/suspendo-core)) — published modules: `suspendo-core`, `suspendo-postgres`, `suspendo-sqlite`, `suspendo-ktor`, `suspendo-spring`, `suspendo-spring-boot-starter` (Kotlin packages: `dev.suspendo.*`)

Feedback on the journal contract, coroutine ergonomics, and what you would need before running an embedded durable execution library in production is welcome.
