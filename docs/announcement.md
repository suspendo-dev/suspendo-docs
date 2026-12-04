# Announcement draft (not published)

> Draft only — for owner review before posting to Show HN and r/Kotlin. Excluded from the deployed documentation site via `exclude_docs` in `mkdocs.yml`.

## Draft title

Show HN: Suspendo – Embedded coroutine-native durable execution for Kotlin

## Draft body

Durable execution on the JVM today splits into two camps, and neither is coroutine-native. External orchestrators like Temporal, Restate, and LittleHorse require running a separate cluster or runtime, and Temporal's `temporal-kotlin` module is DSL sugar over the Java SDK with coroutines in workflow code officially unsupported. Embedded JVM libraries like DBOS Transact (Java) and JobRunr avoid an external server, but both are Java-idiomatic: DBOS models workflows as annotated Java methods on dedicated thread pools with no `suspend` support, and JobRunr uses Java lambdas with a Kotlin DSL only for schedules. A [landscape review](https://suspendo-dev.github.io/suspendo-docs/landscape/) (verified 2026-11-28) found no embedded, suspend-first durable execution library for Kotlin; a side-by-side breakdown against DBOS Transact and Temporal is on the [comparison page](https://suspendo-dev.github.io/suspendo-docs/comparison/).

Suspendo is an embedded, coroutine-native durable execution library for Kotlin (MIT, v0.4.0 on Maven Central across 8 modules). Long-running work is split into explicit `suspend` steps via `step(name) { ... }`. Each completed step is journaled with its serialized result (`kotlinx.serialization` JSON by default). After a crash or restart, replaying the workflow with the same `WorkflowId` skips every completed step by returning its journaled payload and resumes where execution stopped. There is no orchestrator cluster, no sidecar, no annotation processor, and no bytecode weaving: Postgres (`suspendo-postgres`) handles lease recovery with `FOR UPDATE SKIP LOCKED` and database `now()`, retries (`RetryPolicy.none` by default, with `Backoff.fixed` and `Backoff.exponential`) and per-step timeouts are opt-in per step, and durable sleeps (`delayUntil`) persist a timer record and unwind with `WorkflowYieldedException` rather than parking a coroutine. Version 0.4.0 adds durable queues — the subject of the first crash story below — plus operator tooling for resolving unknown side-effect outcomes, schedule backfill and trigger-on-demand, and a relicense to MIT.

License: MIT as of 0.4.0 — the sole copyright holder relicensed the codebase from Apache-2.0, and versions 0.1.0–0.3.0 remain Apache-2.0 on Maven Central because published POMs are immutable.

### Durable queues and the crash story

The clearest new demo is the [`queue-worker`](https://github.com/suspendo-dev/examples/tree/main/queue-worker) example: a Ktor endpoint `POST /jobs/{id}` enqueues five jobs (`job-1` through `job-5`) via `Suspendo.enqueue`, each call persisting a `PENDING` row in `suspendo_queue_items` with the job id as the `deduplicationKey` and returning `202 Accepted` immediately — the producer never executes work inline and never blocks on queue depth. A `QueueSpec("jobs", maxConcurrency = 2)` registered on a `QueuePoller` claims items in FIFO order and runs each claimed item as a full durable workflow under the deterministic id `queue:jobs:<itemId>`. While `job-2` is inside its `work` step, kill the app container with `docker kill` — no graceful shutdown — and bring it back up while Postgres stays running: `job-1` stays `COMPLETED` and is never claimed again, `job-2` stays `RUNNING` on a lease the killed process will never release, and nothing re-runs until that lease expires (judged strictly by database `now()`). The restarted poller then re-adopts the expired-lease item, replay re-executes the interrupted `work` step once (no completed step is re-run — there were none), `report` finishes, and the item transitions to `COMPLETED` exactly once, after which `job-3` through `job-5` drain in enqueue order. A producer that re-POSTs `job-2` during the outage with the same deduplication key gets `EnqueueResult.Duplicate` carrying the existing item's ids — no second row, no second workflow.

Durable queues ([D18](https://suspendo-dev.github.io/suspendo-docs/queues/)) are an additive opt-in `QueueJournal` capability on the existing backends. Producers call `Suspendo.enqueue<T>(journal, queueName, payload, deduplicationKey)` and receive a typed `EnqueueResult.Accepted` or `EnqueueResult.Duplicate`; consumers declare `QueueSpec<T>(name, maxConcurrency) { item -> ... }` handlers — plain `suspend` lambdas on `WorkflowContext`, so the host owns the Kotlin code — and register them on a `QueuePoller`, or use the Ktor plugin's opt-in `queues { }` block or the Spring Boot autoconfiguration (`SuspendoQueueSpecs` bean plus `suspendo.queues.*` properties). Ordering is FIFO per queue by monotonic item id; `enqueue` always persists a new `PENDING` item regardless of depth — backpressure lives at dispatch, where `claimNextItem` atomically checks active `RUNNING` slots (lease valid under database `now()`) against the queue's `maxConcurrency` across all workers and returns nothing while the queue is saturated. A non-null `deduplicationKey` enforces uniqueness on `(queue_name, deduplication_key)` across all statuses. Failed consumer workflows are retryable per queue: opt-in `maxFailures` re-queues an item with an attempt counter and a `retryDelay` re-claim gate, and a terminal `DEAD` state after the cap is the dead-letter equivalent — failed runs stay inspectable and replayable through `suspendo_workflows` and the admin retry route.

### Signals and the approval-gate story

The other crash story, from 0.3.0, is the [`approval-gate`](https://github.com/suspendo-dev/examples/tree/main/approval-gate) example: an order workflow runs `fetch` and `charge`, calls `awaitSignalOrNull<Boolean>("approved", deadline)`, persists a `WAITING` row in `suspendo_signal_waits`, and yields with `WorkflowYieldedException(YieldReason.Signal)` — zero coroutines remain parked in memory. Kill the app container while the order waits for a human reviewer and start it back up: the restarted worker sees the `WAITING` row intact in Postgres and does not re-run `fetch` or `charge`. When an operator approves via `Suspendo.sendSignal`, `SignalPoller` wakes the waiting run, replay skips the completed steps from the journal, and the workflow completes.

Signals ([D17](https://suspendo-dev.github.io/suspendo-docs/signals/)) support both unbounded `awaitSignal<T>` and bounded `awaitSignalOrNull<T>` (relative timeout pinned once on first registration, or explicit `Instant` deadline, journaling `TIMED_OUT` so future replays deterministically return `null`). Delivery is FIFO per `(workflowId, signalName)`, early signals arriving before a workflow reaches its wait persist as `PENDING`, optional `idempotencyKey` deduplicates retries across both `PENDING` and `CONSUMED` rows, and `Suspendo.sendSignal` returns a typed `SendSignalResult` (`Accepted`, `Duplicate`, or `WorkflowAlreadyTerminal` for closed runs without inserting orphaned rows).

### Scheduled workflows

For recurring and deferred triggers without an external scheduler service, [scheduled workflows](https://suspendo-dev.github.io/suspendo-docs/scheduled-workflows/) (D16) reconcile code-declared `ScheduleSpec` values (`ScheduleTrigger.Cron` 5-field cron or `ScheduleTrigger.OneShot`) into Postgres at startup via `Suspendo.applySchedules(journal, specs)` — idempotent across restarts and safe during rolling deploys because unlisted schedules are never auto-deleted. Competing workers fire each tick once using `FOR UPDATE SKIP LOCKED` plus a deterministic `schedule:<id>:<epochSecond>` workflow ID guarded by `ON CONFLICT DO NOTHING` on `suspendo_workflows`.

Timezone and DST handling stays explicit: each schedule carries an IANA `ZoneId` (default UTC), next-tick arithmetic runs on the JVM via `java.time.ZonedDateTime`, and the resolved UTC instant is stored in `next_due_at` so Postgres scans compare database `now()` only. Nonexistent spring-forward wall times advance to the first valid instant after the gap, and ambiguous fall-back wall times fire once on the earlier offset — never twice. Overlap defaults to `OverlapPolicy.SKIP` (`ALLOW` opt-in), missed runs default to `MissedRunPolicy.SkipMissed` (bounded `FireOnceLatest(catchupWindow)` opt-in), and pausing or deleting a schedule stops future ticks only without killing in-flight runs.

Version 0.4.0 adds operator control over missed ticks: bounded `backfillSchedule(scheduleId, from, to)` (default bounds 31 days and 1000 ticks) re-fires missed ticks with deterministic-id dedup, and `POST {basePath}/schedules/{scheduleId}/trigger` claims the next tick immediately, overlap-policy aware.

### Write-ahead side effects (and an honest W2–W4 framing)

True end-to-end exactly-once external side effects are impossible across two independent systems without remote cooperation — there is no atomic commit shared by Postgres and a payment gateway or SMTP server. Plain `step(...)` in Suspendo, like Temporal activities, Restate's `runBlock`, and DBOS's `runStep`, is at-least-once: a crash between an external call and journaling completion leaves the engine unable to distinguish whether the remote request committed, so replay silently re-runs the block.

`WorkflowContext.sideEffect(name, idempotencyKey) { persistedKey -> ... }` ([D12](https://suspendo-dev.github.io/suspendo-docs/side-effects/)) commits a write-ahead `INTENT_RECORDED` row with the canonical `idempotencyKey` before dispatch and `COMPLETED` afterward. It does not erase the unknown-outcome crash window — crashing after intent commit before bytes leave the JVM (W2), timing out or crashing in flight (W3), and crashing after the remote system committed before writing completion (W4) remain locally indistinguishable. The differentiator is the fail-closed default (`SideEffectRecoveryPolicy.FAIL_WITH_MANUAL_RESOLUTION`): on replay or timeout with an intent but no recorded outcome, Suspendo refuses to re-run the block and throws `SideEffectOutcomeUnknownException` carrying the persisted key — trading a recoverable false-positive pause in W2 for zero silent double-charges in W3 and W4. When the remote API genuinely deduplicates by key within its retention window, callers can explicitly opt into `SideEffectRecoveryPolicy.IDEMPOTENT_RETRY`, which re-executes pinned to that exact persisted key rather than minting a new one.

Resolving an unknown outcome used to mean hand-writing SQL against `suspendo_side_effects`; 0.4.0 ships `SideEffectResolutionOps` — lease-guarded `resolveCompleted`, `resolveFailed`, and `allowRetry` over persisted unknown-outcome intents, plus `listUnknownSideEffects` and `countUnknownSideEffects` — exposed as admin routes (`GET {basePath}/side-effects/unknown` plus resolve-complete / resolve-fail / allow-retry), a `suspendo.sideeffects.unknown` Micrometer gauge, and an opt-in `maxKeyAge` guardrail that fails fast on intents older than the threshold. Checking external truth is still the operator's job; the tooling only stops the resolution itself from racing a live run.

### Example (0.4.0)

A producer enqueuing deduplicated invoice jobs, and a consumer draining them with journaled steps and a fail-closed external side effect:

```kotlin
import dev.suspendo.core.EnqueueResult
import dev.suspendo.core.QueuePoller
import dev.suspendo.core.QueueSpec
import dev.suspendo.core.Suspendo
import dev.suspendo.postgres.PostgresJournal
import kotlinx.serialization.Serializable
import kotlin.time.Duration.Companion.seconds

@Serializable
data class InvoiceJob(val invoiceId: String, val customerEmail: String)

val journal = PostgresJournal(dataSource)

// Producer — any HTTP handler, event listener, or parent workflow:
val result = Suspendo.enqueue(
    journal = journal,
    queueName = "invoices",
    payload = InvoiceJob("inv-7", "ada@example.com"),
    deduplicationKey = "inv-7", // retries return EnqueueResult.Duplicate — no second row
)
// result: EnqueueResult.Accepted(itemId=42, workflowId=WorkflowId("queue:invoices:42"))

// Consumer — code-declared spec; the Ktor plugin's `queues { }` block or a
// Spring `SuspendoQueueSpecs` bean can host the poller instead:
val poller = QueuePoller(
    journal = journal,
    queues = listOf(
        QueueSpec<InvoiceJob>(name = "invoices", maxConcurrency = 4) { job ->
            val pdfUrl = step("render-pdf") { pdfService.render(job.invoiceId) }
            sideEffect(
                name = "email-invoice",
                idempotencyKey = "invoice:${job.invoiceId}",
                timeout = 30.seconds,
                // default: SideEffectRecoveryPolicy.FAIL_WITH_MANUAL_RESOLUTION
            ) { persistedKey ->
                mailer.sendInvoice(job.customerEmail, pdfUrl!!, referenceId = persistedKey)
            }
        },
    ),
)
poller.start(appScope)
```

On the first run, the item persists as `PENDING` under `queue:invoices:42`; a worker claims it against `maxConcurrency = 4`, `render-pdf` journals its URL, and `email-invoice` commits its write-ahead intent with the persisted key before calling the mailer. If the JVM dies after the mailer commits but before `COMPLETED` is written, replay refuses to re-send and surfaces `SideEffectOutcomeUnknownException("queue:invoices:42", "email-invoice", "invoice:inv-7")` — which an operator resolves through `SideEffectResolutionOps` or the admin routes above. If the container is killed mid-`render-pdf` instead, the item stays `RUNNING` until its lease expires, the restarted poller re-adopts it, the interrupted step re-executes once, and the item completes exactly once while the rest of the queue drains FIFO.

### Integrations, detekt, coordinates, and migrations

Suspendo ships a Ktor plugin (`suspendo-ktor`) with drain-aware worker shutdown, opt-in `timers { }`, `schedules { }`, `signals { }`, and `queues { }` poller wiring, and HTTP admin routes (`GET /admin/runs`, `POST .../retry`, `POST .../kill`, schedule list/pause/resume/trigger, and side-effect unknown-outcome listing with resolve-complete / resolve-fail / allow-retry); Spring integration (`suspendo-spring` `SmartLifecycle` host and `suspendo-spring-boot-starter` autoconfiguration for Spring Boot 3.x including health indicator, poller beans, and `SuspendoQueueSpecs` queue wiring); Micrometer gauges (`suspendo-micrometer`); a file-backed or in-memory SQLite backend (`suspendo-sqlite`) for local dev, tests, and single-host deployments; and `suspendo-detekt`, an opt-in Detekt plugin (`NonDeterministicCallInWorkflow`) that statically flags wall clocks, randomness, `kotlinx.coroutines.delay`, and direct file/network I/O inside `workflow { }` bodies outside `step { }`.

All 8 modules are published on Maven Central at `0.4.0` under `io.github.suspendo-dev`: `suspendo-core`, `suspendo-postgres`, `suspendo-sqlite`, `suspendo-ktor`, `suspendo-spring`, `suspendo-spring-boot-starter`, `suspendo-micrometer`, and `suspendo-detekt` (Kotlin packages: `dev.suspendo.*`). Upgrading Postgres requires applying the five additive classpath migration resources shipped in `suspendo-postgres` in order — `db/V1__create_step_journal.sql` (steps, timers, workflow run-header), `db/V2__create_side_effect_journal.sql` (side effects), `db/V3__create_schedules.sql` (schedules), `db/V4__create_signals.sql` (signals and waits), and `db/V5__create_queue_items.sql` (queue items) — because Postgres journals never auto-migrate. `SqliteJournal` auto-provisions all tables idempotently at construction.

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

- **No synchronous updates-with-result:** `sendSignal` is fire-and-forget; a caller cannot await a workflow's reply (Temporal's `@UpdateMethod`, DBOS's `recv`/event pattern). A first-class update primitive is designed ([D19](https://suspendo-dev.github.io/suspendo-docs/design-notes/)) and recorded as deferred past 0.x, alongside [D17](https://suspendo-dev.github.io/suspendo-docs/design-notes/).
- **Queue polish is partially deferred past 0.x (D18):** Durable queues ship FIFO dispatch with per-queue concurrency gates plus a failure policy (opt-in `maxFailures` retry cap with a terminal `DEAD` state as the dead-letter equivalent); priority queues, rate limiting, bounded-depth enqueue rejection, and `enqueueAndAwait` result handles remain recorded as deferred in [D18](https://suspendo-dev.github.io/suspendo-docs/design-notes/).
- **No strict deterministic replay (D14):** Recorded no-go on KSP/IR compiler plugins and bytecode sandboxing. Durability applies only at explicit `step`, `sideEffect`, `delayUntil`, and `awaitSignal` boundaries; `suspendo-detekt` catches common non-deterministic calls statically inside workflow lambdas, but it is heuristic and cannot see through arbitrary helper functions.
- **JVM-only, no KMP (D15):** Recorded no-go for now — the JDBC backends, `java.time` APIs, and Ktor/Spring modules target the JVM through 0.x.
- **Plain `step` is at-least-once:** Plain `step(...)` still requires idempotent bodies. `sideEffect(...)` stops silent double-execution across W2–W4 and fail-closes on unknown outcomes, but when the fail-closed pause fires, checking external truth and resolving the intent remains a manual operator step — 0.4.0's `SideEffectResolutionOps` and admin routes replace the hand-written SQL, not the judgment call.
- **At-least-once timers and signal wakeups:** `TimerPoller` and `SignalPoller` scans are read-only and may re-deliver until consumption commits; scans can fire late by up to one scan interval and are gated by Postgres `now()` so a host clock ahead of the database never fires early.
- **Backend-defined payload byte-format (D13):** `PostgresJournal` stores payloads in `jsonb` (normalizing whitespace and key order; semantic JSON content is preserved), whereas `SqliteJournal` stores payloads verbatim as `TEXT` without JSON validation.
- **SQLite concurrency scope and remaining 0.x gaps:** `SqliteJournal` (`BEGIN IMMEDIATE` + WAL + coroutine mutex + file lock) targets a single host only — multi-host deployments and network filesystems (NFS/SMB) are not supported. Workflow version routing (D10 v2), a durable workflow-level `CANCELLED` audit status (D9), and a web console do not exist yet — observability is the admin routes, Micrometer gauges, and the journal itself; `suspendo-test` lives in the repository and remains unpublished while its testkit API stabilizes.

### Links

- **Repository (MIT):** https://github.com/suspendo-dev/suspendo ([v0.4.0 release notes](https://github.com/suspendo-dev/suspendo/releases/tag/v0.4.0))
- **Documentation site:** https://suspendo-dev.github.io/suspendo-docs/ ([comparison](https://suspendo-dev.github.io/suspendo-docs/comparison/), [getting started](https://suspendo-dev.github.io/suspendo-docs/getting-started/), [queues](https://suspendo-dev.github.io/suspendo-docs/queues/), [signals](https://suspendo-dev.github.io/suspendo-docs/signals/), [scheduled workflows](https://suspendo-dev.github.io/suspendo-docs/scheduled-workflows/), [side effects](https://suspendo-dev.github.io/suspendo-docs/side-effects/), [benchmarks](https://suspendo-dev.github.io/suspendo-docs/benchmarks/), [design notes](https://suspendo-dev.github.io/suspendo-docs/design-notes/), [roadmap](https://suspendo-dev.github.io/suspendo-docs/roadmap/), [API reference](https://suspendo-dev.github.io/suspendo-docs/api/))
- **Examples:** https://github.com/suspendo-dev/examples — [`queue-worker`](https://github.com/suspendo-dev/examples/tree/main/queue-worker) (Ktor 3 + Postgres durable-queue crash demo), [`approval-gate`](https://github.com/suspendo-dev/examples/tree/main/approval-gate) (human-in-the-loop signal crash demo), [`ktor-postgres`](https://github.com/suspendo-dev/examples/tree/main/ktor-postgres), [`spring-postgres`](https://github.com/suspendo-dev/examples/tree/main/spring-postgres), and [`sqlite-quickstart`](https://github.com/suspendo-dev/examples/tree/main/sqlite-quickstart)
- **Maven Central:** `io.github.suspendo-dev:suspendo-*:0.4.0` ([Central Portal](https://central.sonatype.com/artifact/io.github.suspendo-dev/suspendo-core)) — 8 published modules: `suspendo-core`, `suspendo-postgres`, `suspendo-sqlite`, `suspendo-ktor`, `suspendo-spring`, `suspendo-spring-boot-starter`, `suspendo-micrometer`, `suspendo-detekt` (Kotlin packages: `dev.suspendo.*`)

Feedback on the journal contract, coroutine ergonomics, the queue backpressure and side-effect trade-offs, and what you would need before running an embedded durable execution library in production is welcome.
