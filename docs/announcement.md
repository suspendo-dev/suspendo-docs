# Announcement draft (not published)

> Draft only — for owner review before posting to Show HN and r/Kotlin. Excluded from the deployed documentation site via `exclude_docs` in `mkdocs.yml`.

## Draft title

Show HN: Suspendo – Embedded coroutine-native durable execution for Kotlin

## Draft body

Durable execution on the JVM today splits into two camps, and neither is coroutine-native. External orchestrators like Temporal, Restate, and LittleHorse require running a separate cluster or runtime, and Temporal's `temporal-kotlin` module is DSL sugar over the Java SDK with coroutines in workflow code officially unsupported. Embedded JVM libraries like DBOS Transact (Java) and JobRunr avoid an external server, but both are Java-idiomatic: DBOS models workflows as annotated Java methods on dedicated thread pools with no `suspend` support, and JobRunr uses Java lambdas with a Kotlin DSL only for schedules. A [landscape review](https://suspendo-dev.github.io/suspendo-docs/landscape/) (verified 2026-11-28) found no embedded, suspend-first durable execution library for Kotlin; a side-by-side breakdown against DBOS Transact and Temporal is on the [comparison page](https://suspendo-dev.github.io/suspendo-docs/comparison/).

Suspendo is an embedded, coroutine-native durable execution library for Kotlin (Apache-2.0, v0.3.0 on Maven Central across 8 modules). Long-running work is split into explicit `suspend` steps via `step(name) { ... }`. Each completed step is journaled with its serialized result (`kotlinx.serialization` JSON by default). After a crash or restart, replaying the workflow with the same `WorkflowId` skips every completed step by returning its journaled payload and resumes where execution stopped. There is no orchestrator cluster, no sidecar, no annotation processor, and no bytecode weaving: Postgres (`suspendo-postgres`) handles lease recovery with `FOR UPDATE SKIP LOCKED` and database `now()`, retries (`RetryPolicy.none` by default, with `Backoff.fixed` and `Backoff.exponential`) and per-step timeouts are opt-in per step, and durable sleeps (`delayUntil`) persist a timer record and unwind with `WorkflowYieldedException` rather than parking a coroutine.

### Signals and the crash story

The clearest way to see the model is the [`approval-gate`](https://github.com/suspendo-dev/examples/tree/main/approval-gate) example: an order workflow runs `fetch` and `charge`, calls `awaitSignalOrNull<Boolean>("approved", deadline)`, persists a `WAITING` row in `suspendo_signal_waits`, and yields with `WorkflowYieldedException(YieldReason.Signal)` — zero coroutines remain parked in memory. While the order waits for a human reviewer, you can kill the app container with `SIGKILL` (`docker kill`) and start it back up; the restarted worker sees the `WAITING` row still intact in Postgres and does not re-run `fetch` or `charge`. When an operator approves the order via `curl -X POST -H "Idempotency-Key: approve-demo-1" http://localhost:8080/orders/demo-1/approve`, the endpoint calls `Suspendo.sendSignal`, `SignalPoller` wakes the waiting run, replay skips `fetch` and `charge` from the journal, and `notify` completes the order.

Signals (`dev.suspendo.core`, [D17](https://suspendo-dev.github.io/suspendo-docs/signals/)) support both unbounded `awaitSignal<T>` and bounded `awaitSignalOrNull<T>` (relative timeout pinned once on first registration, or explicit `Instant` deadline, journaling `TIMED_OUT` so future replays deterministically return `null`). Delivery is FIFO per `(workflowId, signalName)`, early signals arriving before a workflow reaches its wait persist as `PENDING`, optional `idempotencyKey` deduplicates retries across both `PENDING` and `CONSUMED` rows, and `Suspendo.sendSignal` returns a typed `SendSignalResult` (`Accepted`, `Duplicate`, or `WorkflowAlreadyTerminal` for closed runs without inserting orphaned rows).

### Scheduled workflows

For recurring and deferred triggers without an external scheduler service, [scheduled workflows](https://suspendo-dev.github.io/suspendo-docs/scheduled-workflows/) (D16) reconcile code-declared `ScheduleSpec` values (`ScheduleTrigger.Cron` 5-field cron or `ScheduleTrigger.OneShot`) into Postgres at startup via `Suspendo.applySchedules(journal, specs)` — idempotent across restarts and safe during rolling deploys because unlisted schedules are never auto-deleted. Competing workers fire each tick once using `FOR UPDATE SKIP LOCKED` plus a deterministic `schedule:<id>:<epochSecond>` workflow ID guarded by `ON CONFLICT DO NOTHING` on `suspendo_workflows`.

Timezone and DST handling stays explicit: each schedule carries an IANA `ZoneId` (default UTC), next-tick arithmetic runs on the JVM via `java.time.ZonedDateTime`, and the resolved UTC instant is stored in `next_due_at` so Postgres scans compare database `now()` only. Nonexistent spring-forward wall times advance to the first valid instant after the gap, and ambiguous fall-back wall times fire once on the earlier offset — never twice. Overlap defaults to `OverlapPolicy.SKIP` (`ALLOW` opt-in), missed runs default to `MissedRunPolicy.SkipMissed` (bounded `FireOnceLatest(catchupWindow)` opt-in), and pausing or deleting a schedule stops future ticks only without killing in-flight runs.

### Write-ahead side effects (and an honest W2–W4 framing)

True end-to-end exactly-once external side effects are impossible across two independent systems without remote cooperation — there is no atomic commit shared by Postgres and a payment gateway or SMTP server. Plain `step(...)` in Suspendo, like Temporal activities, Restate's `runBlock`, and DBOS's `runStep`, is at-least-once: a crash between an external call and journaling completion leaves the engine unable to distinguish whether the remote request committed, so replay silently re-runs the block.

In 0.3.0, `WorkflowContext.sideEffect(name, idempotencyKey) { persistedKey -> ... }` ([D12](https://suspendo-dev.github.io/suspendo-docs/side-effects/)) commits a write-ahead `INTENT_RECORDED` row with the canonical `idempotencyKey` before dispatch and `COMPLETED` afterward. It does not erase the unknown-outcome crash window — crashing after intent commit before bytes leave the JVM (W2), timing out or crashing in flight (W3), and crashing after the remote system committed before writing completion (W4) remain locally indistinguishable. The differentiator is the fail-closed default (`SideEffectRecoveryPolicy.FAIL_WITH_MANUAL_RESOLUTION`): on replay or timeout with an intent but no recorded outcome, Suspendo refuses to re-run the block and throws `SideEffectOutcomeUnknownException` carrying the persisted key — trading a recoverable false-positive pause in W2 for zero silent double-charges in W3 and W4. When the remote API genuinely deduplicates by key within its retention window, callers can explicitly opt into `SideEffectRecoveryPolicy.IDEMPOTENT_RETRY`, which re-executes pinned to that exact persisted key rather than minting a new one.

### Example (0.3.0)

An order workflow combining durable steps, a bounded human-in-the-loop signal wait, and a fail-closed external side effect:

```kotlin
import dev.suspendo.core.Backoff
import dev.suspendo.core.Suspendo
import dev.suspendo.core.WorkflowId
import dev.suspendo.postgres.PostgresJournal
import kotlin.time.Duration.Companion.hours
import kotlin.time.Duration.Companion.seconds

val journal = PostgresJournal(dataSource)

Suspendo.workflow(WorkflowId("order-42"), journal) {
    val order = step("fetch") { orders.loadJson(orderId) }
    val approved = awaitSignalOrNull<Boolean>("approved", timeout = 24.hours)
    if (approved == true) {
        val receipt = sideEffect(
            name = "charge",
            idempotencyKey = "order-42:charge",
            timeout = 30.seconds,
            // default: SideEffectRecoveryPolicy.FAIL_WITH_MANUAL_RESOLUTION
        ) { persistedKey ->
            gateway.charge(order, referenceId = persistedKey)
        }
        step("notify", retry = Backoff.exponential()) {
            mailer.send(order, "paid: $receipt")
            null
        }
    } else {
        step("notify-rejected") { mailer.send(order, "rejected or expired"); null }
    }
}

// Elsewhere, from an HTTP endpoint or webhook handler:
val result = Suspendo.sendSignal(
    journal = journal,
    workflowId = WorkflowId("order-42"),
    signalName = "approved",
    payload = true,
    idempotencyKey = "approve-order-42",
)
```

On the first run, `fetch` persists its JSON payload and `awaitSignalOrNull` records a `WAITING` row with a 24-hour deadline and yields. If the process crashes or deploys while waiting, the wait survives in Postgres. Once `sendSignal` delivers `true` (or the deadline passes), `SignalPoller` wakes `order-42`, replay skips `fetch`, and `charge` commits its write-ahead intent before calling the gateway; if the JVM dies after the gateway commits but before `COMPLETED` is written, replay refuses to double-charge and surfaces `SideEffectOutcomeUnknownException("order-42", "charge", "order-42:charge")`.

### Integrations, detekt, coordinates, and migrations

Suspendo ships a Ktor plugin (`suspendo-ktor`) with drain-aware worker shutdown, opt-in `timers { }`, `schedules { }`, and `signals { }` poller wiring, and HTTP admin routes (`GET /admin/runs`, `POST .../retry`, `POST .../kill`, plus schedule list/pause/resume); Spring integration (`suspendo-spring` `SmartLifecycle` host and `suspendo-spring-boot-starter` autoconfiguration for Spring Boot 3.x including health indicator and poller beans); Micrometer gauges (`suspendo-micrometer`); a file-backed or in-memory SQLite backend (`suspendo-sqlite`) for local dev, tests, and single-host deployments; and `suspendo-detekt`, an opt-in Detekt plugin (`NonDeterministicCallInWorkflow`) that statically flags wall clocks, randomness, `kotlinx.coroutines.delay`, and direct file/network I/O inside `workflow { }` bodies outside `step { }`.

All 8 modules are published on Maven Central at `0.3.0` under `io.github.suspendo-dev`: `suspendo-core`, `suspendo-postgres`, `suspendo-sqlite`, `suspendo-ktor`, `suspendo-spring`, `suspendo-spring-boot-starter`, `suspendo-micrometer`, and `suspendo-detekt` (Kotlin packages: `dev.suspendo.*`). Upgrading Postgres requires applying the four additive classpath migration resources shipped in `suspendo-postgres` in order — `db/V1__create_step_journal.sql` (steps, timers, workflow run-header), `db/V2__create_side_effect_journal.sql` (side effects), `db/V3__create_schedules.sql` (schedules), and `db/V4__create_signals.sql` (signals and waits) — because Postgres journals never auto-migrate. `SqliteJournal` auto-provisions all tables idempotently at construction.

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

- **No durable queues yet:** Workflows are invoked in-process or triggered by schedules, signals, and timers; there is no durable enqueue API with concurrency limits or rate limiting yet (tracked on the [roadmap](https://suspendo-dev.github.io/suspendo-docs/roadmap/)).
- **No strict deterministic replay (D14):** Recorded no-go on KSP/IR compiler plugins and bytecode sandboxing. Durability applies only at explicit `step`, `sideEffect`, `delayUntil`, and `awaitSignal` boundaries; `suspendo-detekt` catches common non-deterministic calls statically inside workflow lambdas, but it is heuristic and cannot see through arbitrary helper functions.
- **JVM-only, no KMP (D15):** Recorded no-go for now — the JDBC backends, `java.time` APIs, and Ktor/Spring modules target the JVM through 0.x.
- **Plain `step` is at-least-once; `sideEffect` ops follow-ups remain open:** Plain `step(...)` still requires idempotent bodies. `sideEffect(...)` stops silent double-execution across W2–W4, but resolving an `INTENT_RECORDED` row still requires checking external truth and calling `SideEffectJournal.completeSideEffect` / `failSideEffect`; lease-guarded `SideEffectResolutionOps`, side-effect admin HTTP routes, a remote key-TTL guard (`maxKeyAge`), and DBOS-style co-located SQL `@Transaction` steps are deferred follow-ups.
- **At-least-once timers and signal wakeups:** `TimerPoller` and `SignalPoller` scans are read-only and may re-deliver until consumption commits; scans can fire late by up to one scan interval and are gated by Postgres `now()` so a host clock ahead of the database never fires early.
- **Backend-defined payload byte-format (D13):** `PostgresJournal` stores payloads in `jsonb` (normalizing whitespace and key order; semantic JSON content is preserved), whereas `SqliteJournal` stores payloads verbatim as `TEXT` without JSON validation.
- **SQLite concurrency scope and remaining 0.x gaps:** `SqliteJournal` (`BEGIN IMMEDIATE` + WAL + coroutine mutex + file lock) targets a single host only — multi-host deployments and network filesystems (NFS/SMB) are not supported. Workflow version routing (D10 v2), a durable workflow-level `CANCELLED` audit status (D9), and a web console do not exist yet; `suspendo-test` lives in the repository and remains unpublished while its testkit API stabilizes.

### Links

- **Repository (Apache-2.0):** https://github.com/suspendo-dev/suspendo ([v0.3.0 release notes](https://github.com/suspendo-dev/suspendo/releases/tag/v0.3.0))
- **Documentation site:** https://suspendo-dev.github.io/suspendo-docs/ ([comparison](https://suspendo-dev.github.io/suspendo-docs/comparison/), [getting started](https://suspendo-dev.github.io/suspendo-docs/getting-started/), [signals](https://suspendo-dev.github.io/suspendo-docs/signals/), [scheduled workflows](https://suspendo-dev.github.io/suspendo-docs/scheduled-workflows/), [side effects](https://suspendo-dev.github.io/suspendo-docs/side-effects/), [benchmarks](https://suspendo-dev.github.io/suspendo-docs/benchmarks/), [design notes](https://suspendo-dev.github.io/suspendo-docs/design-notes/), [roadmap](https://suspendo-dev.github.io/suspendo-docs/roadmap/), [API reference](https://suspendo-dev.github.io/suspendo-docs/api/))
- **Examples:** https://github.com/suspendo-dev/examples — [`approval-gate`](https://github.com/suspendo-dev/examples/tree/main/approval-gate) (Ktor 3 + Postgres human-in-the-loop signal crash demo), [`ktor-postgres`](https://github.com/suspendo-dev/examples/tree/main/ktor-postgres), [`spring-postgres`](https://github.com/suspendo-dev/examples/tree/main/spring-postgres), and [`sqlite-quickstart`](https://github.com/suspendo-dev/examples/tree/main/sqlite-quickstart)
- **Maven Central:** `io.github.suspendo-dev:suspendo-*:0.3.0` ([Central Portal](https://central.sonatype.com/artifact/io.github.suspendo-dev/suspendo-core)) — 8 published modules: `suspendo-core`, `suspendo-postgres`, `suspendo-sqlite`, `suspendo-ktor`, `suspendo-spring`, `suspendo-spring-boot-starter`, `suspendo-micrometer`, `suspendo-detekt` (Kotlin packages: `dev.suspendo.*`)

Feedback on the journal contract, coroutine ergonomics, write-ahead side-effect trade-offs, and what you would need before running an embedded durable execution library in production is welcome.
