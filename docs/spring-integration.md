# Spring integration

> **Worker lifecycle for plain Spring — refresh starts, close drains.**

The `suspendo-spring` module wires Suspendo's worker coroutines into the Spring application lifecycle (design notes, [D6](design-notes.md)): they start at context refresh and drain cleanly on context close — the same drain-aware semantics as the [Ktor plugin](ktor-plugin.md), in SmartLifecycle shape. The lifecycle starts no adoption loop today: the workers poll a stub that always reports "no work", so nothing is pulled from the journal and no orphaned run is adopted by the lifecycle itself (see [Workers today: no adoption loop](#workers-today-no-adoption-loop)).

!!! note "Released"
    Both modules — plain Spring wiring (`suspendo-spring`) and the Spring Boot autoconfiguration starter (`suspendo-spring-boot-starter`, Boot 3.x) — are published to Maven Central as `io.github.suspendo-dev:suspendo-spring(-boot-starter):0.9.0`. To build against unreleased library `main` instead, publish it with `./gradlew publishToMavenLocal` and see [Getting started: bleeding edge](getting-started.md#bleeding-edge-local-development).

## Plain Spring (no Boot)

```kotlin
// your application configuration — no Spring Boot required
@Configuration(proxyBeanMethods = false)
class AppConfig {
    @Bean fun journal() = PostgresJournal(dataSource)
    @Bean fun suspendoSettings() = SuspendoSettings(workers = 4, drainTimeoutMillis = 30_000)
}

val context = AnnotationConfigApplicationContext(AppConfig::class.java, SuspendoSpringConfig::class.java)
```

- `journal` — a `dev.suspendo.core.Journal` bean, e.g. the
  [PostgresJournal](postgres-journal.md). Required; refresh fails fast
  without it.
- `suspendoSettings` — a `SuspendoSettings` bean: `workers` (placeholder
  worker coroutines — they pull nothing today; no adoption loop is wired,
  see [Workers today: no adoption loop](#workers-today-no-adoption-loop))
  and `drainTimeoutMillis` (upper bound for the shutdown drain).
- `SuspendoSpringConfig` — provided by the module; registers the
  `SuspendoLifecycle` bean.

## Spring Boot

Add the starter dependency — it pulls `suspendo-spring` (and
`suspendo-core`) transitively:

```kotlin
dependencies {
    implementation("io.github.suspendo-dev:suspendo-spring-boot-starter:0.9.0")
}
```

The autoconfiguration is registered via Boot 3's
`AutoConfiguration.imports` mechanism and activates **only when the
application defines a `Journal` bean** — absence of one means "this
application does not use suspendo", so the condition backs off silently
(no fail-fast). With a `Journal` bean present, it installs the
`SuspendoLifecycle` `SmartLifecycle` and a `SuspendoSettings` bound from
properties — no explicit settings bean needed:

```kotlin
@Configuration(proxyBeanMethods = false)
class AppConfig {
    @Bean fun journal() = PostgresJournal(dataSource)
}
```

```yaml
suspendo:
  workers: 4
  drain-timeout-millis: 30000
```

Both properties have defaults (`workers: 4`, `drain-timeout-millis: 30000`)
and ship configuration metadata, so IDE autocomplete works. Explicit
`SuspendoSettings` or `SuspendoLifecycle` beans (e.g. the plain-Spring wiring
above) always win over the autoconfigured ones.

## Settings and properties

`SuspendoSettings` is a plain bean. When Spring instantiates it (component
scan or `registerBean(SuspendoSettings::class.java)` without a supplier), its
`@Value` placeholders resolve from the environment:

| Property | Default | Meaning |
|---|---|---|
| `suspendo.workers` | `4` | placeholder worker coroutines; they pull nothing today (no adoption loop) |
| `suspendo.drain-timeout-millis` | `30000` | shutdown drain bound, ms |

Under Spring Boot the starter's `@ConfigurationProperties("suspendo")`
(`SuspendoProperties`) binds the same properties (relaxed binding, plain
millisecond values) without any settings bean. Two more property groups live
with their features below: the [retention prune](#retention-scheduled-prune)
loop and the [admin endpoints](#admin-endpoints).

## Workers today: no adoption loop

Neither `suspendo-spring` nor the Boot starter starts an adoption loop: the `workers` coroutines poll a stub that always reports "no work", so context refresh starts and context close drains coroutines that process nothing, and no orphaned run is ever adopted by the lifecycle itself. `workers` (default: 4) currently sizes only these placeholder coroutines and the shutdown drain. A host that wants crash recovery starts the real adoption loop itself — a [PostgresWorker](postgres-journal.md#lease-based-recovery) over a `PostgresJournal` on a scope it owns (start at refresh, cancel at close), the loop the [ktor-postgres example](https://github.com/suspendo-dev/examples/tree/main/ktor-postgres) runs:

```kotlin
val worker = PostgresWorker(journal) {   // the workflow body: suspend WorkflowContext.() -> Unit
    step("charge") { /* idempotent work */ }
    step("notify") { /* idempotent work */ }
}
scope.launch { worker.run() }            // claims due or lease-expired runs (D5), replays with a lease heartbeat
```

## Health

!!! note "Released in 0.2.0"
    The health indicators ship in the released `0.2.0` starter — `SuspendoHealthIndicator` registers out of the box, no bootstrap needed. To build against unreleased library `main` instead, see [Getting started: bleeding edge](getting-started.md#bleeding-edge-local-development).

Suspendo ships a health check ([#50](https://github.com/suspendo-dev/suspendo/issues/50)): **UP** when the worker coroutines are running *and* the journal answers a lightweight read; **DOWN** with details (`workers: stopped`, `journal: unreachable: …`) otherwise. "Running" means the coroutines exist and have not been stopped — they process nothing today (no adoption loop is wired), so a green check asserts liveness, not processing.

A failing poller scan is neither part of this check nor fatal to the poller: each scan loop hosted by `SuspendoLifecycle` delivers a non-cancellation failure of one scan to the poller scope's `CoroutineExceptionHandler` (logged) and keeps scanning on its interval (issue [#174](https://github.com/suspendo-dev/suspendo/issues/174)) — one failed item or schedule tick cannot silently disable queue or schedule processing for the life of the process.

The check lives in `SuspendoHealth` (`suspendo-spring`, no Boot dependency).
Its liveness read reuses the journals' existing `StepStatusCounts` capability
(the [metrics](metrics.md) one) instead of a new protocol method — every
shipped journal implements it, and the answer doubles as a detail:
`stepCounts` shows the journal's step rows per status.

Under Spring Boot the starter additionally registers a
`SuspendoHealthIndicator` bean, served by the actuator health endpoint
(`/actuator/health`) — actuator must be on the classpath
(`spring-boot-starter-actuator`); without it the indicator bean backs off and
the starter does not force the jar:

```kotlin
dependencies {
    implementation("io.github.suspendo-dev:suspendo-spring-boot-starter:0.9.0")
    implementation("org.springframework.boot:spring-boot-starter-actuator")
}
```

Plain Spring users adapt the state themselves — call `suspendoHealth.check()`
on your own cadence (endpoint, scheduler) and serialize
`SuspendoHealth.State` (`up: Boolean`, `details: Map<String, String>`) as you
like.

## Retention: scheduled prune

Suspendo never deletes journal history on its own (design notes, [D20](design-notes.md)) — the scheduled prune is the explicit opt-in that hosts the `SuspendoRetentionPruner` loop in `SuspendoPollers` / `SuspendoLifecycle`, exactly like the pollers (issue [#120](https://github.com/suspendo-dev/suspendo/issues/120)). It is disabled by default; with the properties absent nothing is scheduled.

Under Spring Boot, set `suspendo.retention.enabled: true` plus the cutoff:

```yaml
suspendo:
  retention:
    enabled: true
    retention-millis: 2592000000  # required when enabled — D20 fixes no default retention (30 days here)
    batch-size: 100               # optional — default: 100 runs per prune call (DEFAULT_PRUNE_BATCH_SIZE)
    prune-interval-millis: 300000 # optional — default: 300000 ms (5 minutes, matching the Ktor block)
```

| Property | Default | Meaning |
|---|---|---|
| `suspendo.retention.enabled` | `false` | enables the scheduled prune loop; absent or `false` → nothing is scheduled |
| `suspendo.retention.retention-millis` | — (required when enabled) | the cutoff: a run whose header has been terminal (`COMPLETED` / `FAILED`) for longer than this is prunable, judged by the backend clock (D20) |
| `suspendo.retention.batch-size` | `100` | upper bound on runs deleted per one `RetentionOps.prune` call; must be positive |
| `suspendo.retention.prune-interval-millis` | `300000` | how often the loop scans for prunable runs; must be positive |

Each tick repeats bounded prune calls while a batch pruned exactly `batch-size` runs — a backlog drains in bounded batches — capped at 100 batches per tick so one tick cannot loop forever on a giant backlog; the remainder waits for the next tick. A failing prune is logged and isolated — it never kills the loop and is retried on the next tick.

Starting the context with the loop enabled but `retention-millis` absent or non-positive, a non-positive `batch-size` or `prune-interval-millis`, or a `Journal` bean that does not implement `dev.suspendo.core.RetentionOps` fails fast at startup with a clear message; [PostgresJournal](postgres-journal.md), [SqliteJournal](sqlite-journal.md), and the testkit `InMemoryJournal` implement it.

The pruner starts with the context and its job is cancelled **before** the worker drain — the same safe shutdown order as the [Ktor `retention { ... }` block](ktor-plugin.md#retention-scheduled-prune): no prune ever runs against a draining context.

Caveat, accepted explicitly by enabling the pruner: until run start is serialized with prune (issue [#140](https://github.com/suspendo-dev/suspendo/issues/140)), a terminal workflow id re-invoked directly — the queue requeue path, or user code re-running a failed id — can race a prune with a stale step snapshot and recreate a live run whose earlier steps are gone. Enable the scheduled prune only on deployments that never re-invoke a pruned workflow id, or accept that limitation deliberately; the manual `Suspendo.prune` carries the same caveat without the unattended timer.

Plain Spring (no Boot) opts in by declaring the pruner bean itself — the
`suspendoPollers` collection picks it up like any poller:

```kotlin
@Bean
fun suspendoRetentionPruner(journal: Journal) =
    SuspendoRetentionPruner(journal, retention = 30.days)
```

Every completed prune batch is reported to `SuspendoPruneListener` beans — the [Micrometer](metrics.md#retention-meters) `suspendo.retention.pruned` counter wires in there.

## Admin endpoints

!!! note "Ships on the 0.12.0 train — not on Maven Central yet"
    The admin endpoints are on library `main` (issues [#293](https://github.com/suspendo-dev/suspendo/issues/293) and [#294](https://github.com/suspendo-dev/suspendo/issues/294)); the latest published release is `0.11.0`. To use them today, publish `main` with `./gradlew publishToMavenLocal` and see [Getting started: bleeding edge](getting-started.md#bleeding-edge-local-development).

The starter serves the Spring Boot counterpart of the [Ktor plugin's admin routes](ktor-plugin.md#admin-routes-run-listing-over-http) as one functional Spring MVC `RouterFunction` bean, mounted under `suspendo.admin.base-path`. It is disabled by default — the same security-first opt-in as the Ktor `admin { ... }` block: with `suspendo.admin.enabled` absent or `false`, no admin router is registered.

```yaml
suspendo:
  admin:
    enabled: true
    base-path: /admin   # default
```

| Property | Default | Meaning |
|---|---|---|
| `suspendo.admin.enabled` | `false` | registers the admin router; absent or `false` → no admin router is registered |
| `suspendo.admin.base-path` | `/admin` | path prefix the endpoints mount under (the Ktor `admin { ... }` block's default base path) |

The router is registered only when all three conditions hold: a `Journal` bean exists (the same posture as the rest of the autoconfiguration), Spring MVC's `RouterFunction` is on the classpath, and `suspendo.admin.enabled` is `true`. The starter declares `spring-webmvc` as `compileOnly` and ships no JSON library: the endpoints are served by the application's own Spring MVC dispatcher and rendered by its own Jackson message converters, so the application brings its web stack (for example `spring-boot-starter-web`). Without it the autoconfiguration backs off silently — no router bean, no startup failure.

One gate covers both halves: the read endpoints (run listing, run snapshot, queue views, retention count) and the write endpoints (run retry / kill, queue requeue / dead-letter, bounded retention prune) live in the same router, so `suspendo.admin.enabled` turns them on and off together.

### Routes

`{basePath}` below is `suspendo.admin.base-path`. Every answer, success or error, is `application/json`; each error is a body with one field, `{"error": "<reason>"}`.

| Route | 200 / 202 | 404 | 409 | 501 |
|---|---|---|---|---|
| `GET {basePath}/runs` | `200` JSON array | — | — | lacks `RunListing` |
| `GET {basePath}/runs/{workflowId}` | `200` run summary | unknown id | — | lacks `RunListing` |
| `GET {basePath}/runs/{workflowId}/snapshot` | `200` run snapshot (header, steps, timers, open waits) | never-started id | — | lacks `RunQuery` |
| `POST {basePath}/runs/{workflowId}/retry` | `202` accepted | unknown id | live lease held | lacks `AdminWriteOps` |
| `POST {basePath}/runs/{workflowId}/kill` | `202` accepted | unknown id | live lease held | lacks `AdminWriteOps` |
| `GET {basePath}/queues` | `200` JSON array of registered queues with `depth` and `dead` counts | — | — | lacks `QueueJournal` |
| `GET {basePath}/queues/{queueName}/items?status=&limit=` | `200` JSON array (`limit` default 50, capped 500) | unknown queue | — | lacks `QueueJournal` |
| `POST {basePath}/queues/{queueName}/items/{itemId}/requeue` | `202` requeued | unknown item | not a requeueable terminal state (`FAILED`/`DEAD` only) | lacks `QueueJournal` |
| `POST {basePath}/queues/{queueName}/items/{itemId}/dead-letter` | `202` dead-lettered | unknown item | item already terminal (`COMPLETED` / `FAILED` / `DEAD`) — `deadLetterItem` would be a no-op | lacks `QueueJournal` |
| `GET {basePath}/retention/count?retention=` | `200` prunable-run count (dry run — deletes nothing) | — | — | lacks `RetentionOps` |
| `POST {basePath}/retention/prune?retention=&batchSize=` | `200` per-table `PruneResult` counts (one bounded prune) | — | — | lacks `RetentionOps` |

The queue item routes answer `400` for an invalid `itemId` path segment or an invalid `status` / `limit` query value. The retention routes answer `400` for a missing, unparsable, or negative `retention` (an ISO-8601 duration, parsed with `java.time.Duration.parse`) or an invalid `batchSize` (a positive integer, defaulting to 100 and capped at 1000) — the same rules and message texts as the Ktor routes.

Each route family binds to an optional journal capability — `dev.suspendo.core.RunListing` for the listing and the single-run lookup, `RunQuery` for the snapshot, `AdminWriteOps` for retry / kill, `QueueJournal` for the queue routes, and `RetentionOps` for the retention routes. An absent capability never fails startup: its routes answer `501` with a reason naming the missing interface (`journal does not implement the dev.suspendo.core.RunListing capability — run listing is unavailable`) while the other routes serve. `PostgresJournal` implements all five; `SqliteJournal` and the testkit `InMemoryJournal` implement all but `AdminWriteOps`, so there `retry` and `kill` answer `501` while every other route serves.

The queue routes cover the queues declared through `SuspendoQueueSpecs` beans ([Wiring into Spring Boot](queues.md#wiring-into-spring-boot)); `retry` / `kill` carry the same semantics as their [Ktor twins](ktor-plugin.md#admin-routes-run-listing-over-http), and the snapshot is [`Suspendo.queryRun`'s answer](run-query.md).

### What the Boot surface does not carry

The JSON bodies are the Ktor wire shapes under the same DTO names, so a dashboard reading the Ktor routes reads the Boot endpoints unchanged — except for the differences stated here. The Boot surface is smaller than the Ktor `admin { ... }` surface:

- no schedule routes — `GET {basePath}/schedules` and pause / resume / trigger / delete / backfill exist on Ktor only ([scheduled workflows](scheduled-workflows.md#admin-http-routes));
- no side-effect resolution routes — `GET {basePath}/side-effects/unknown` and resolve-complete / resolve-fail / allow-retry exist on Ktor only ([side effects](side-effects.md));
- no queue pause / resume — `POST {basePath}/queues/{queueName}/pause` and `/resume` exist on Ktor only ([queues](queues.md#admin-surface)), and the `GET {basePath}/queues` summaries carry no `paused` field;
- no listing filters — `GET {basePath}/runs` takes no query parameters and always answers the unfiltered listing, where the Ktor route takes the `since` / `limit` keyset filters ([The RunListing capability](ktor-plugin.md#the-runlisting-capability)).

Both prune bodies render `PruneResult` whole, `eventsDeleted` included — the Ktor DTO dropped that count from 0.7.0 until [suspendo#333](https://github.com/suspendo-dev/suspendo/issues/333) fixed it on the 0.12.0 train. And where Ktor refuses to install `admin { ... }` on a journal without `RunListing`, the Boot router registers regardless and answers `501` route by route.

### Protect the prefix

Protect `{basePath}` in production (your Spring Security filter chain or network policy) — the endpoints expose journal state to anyone who can reach them, and because the write routes share the same `suspendo.admin.enabled` gate, that caller can also retry, kill, requeue, dead-letter, and prune. The starter ships no authentication of its own.

## Shutdown: what happens, in order

`SuspendoLifecycle` is a `SmartLifecycle` with
`phase = SmartLifecycle.DEFAULT_PHASE` (`Integer.MAX_VALUE`). Spring stops
`SmartLifecycle` beans in descending phase order, and the web-server
lifecycles an application typically runs below it sit at
`DEFAULT_PHASE - 1024` (graceful shutdown) and `DEFAULT_PHASE - 2048`
(server stop) in Spring Boot. The workers therefore drain **before** the web
layer begins shutting down: stop pulling new work → wait for in-flight steps
up to `drainTimeoutMillis` → release workers (always, even after a timeout —
no worker coroutine outlives the context).

The trade-off of draining first: HTTP requests arriving during the drain may
enqueue steps whose workers are already winding down — safe by the journal
protocol (unfinished steps replay on the next start), only wasteful. Size
`drainTimeoutMillis` to fit your termination budget; a drain cancelled
mid-way aborts in-flight steps at the point they reached.
