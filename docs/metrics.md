# Metrics

The `suspendo-micrometer` module binds Suspendo's journals to [Micrometer](https://micrometer.io) using the `suspendo.*` meter naming convention.

!!! note "On Maven Central"
    `suspendo-micrometer` has been a published Maven Central artifact (`io.github.suspendo-dev:suspendo-micrometer`) since `0.2.0`. Building against unreleased library `main` instead? See [Getting started: bleeding edge](getting-started.md#bleeding-edge-local-development).

## Dependency

```kotlin
dependencies {
    implementation("io.github.suspendo-dev:suspendo-micrometer:0.5.0")
}
```

Both `suspendo-core` and `io.micrometer:micrometer-core` are exposed transitively. Neither `suspendo-ktor` nor `suspendo-spring-boot-starter` forces `suspendo-micrometer` onto consumers — add it only when you want metrics.

## Gauge set and tags

Every meter follows Micrometer's lowercase dot-separated `suspendo.*` naming convention.

| Meter name | Type | Base unit | Description | Tags |
|---|---|---|---|---|
| `suspendo.journal.steps` | Gauge | `steps` | Number of step rows stored in the Suspendo journal, grouped by status | `status` (`RUNNING`, `COMPLETED`, `FAILED`), plus any caller-supplied tags |
| `suspendo.queue.depth` | Gauge | `items` | Number of `PENDING` queue items waiting in a Suspendo durable queue (what `QueueJournal.queueDepth` returns) | `queue`, plus any caller-supplied tags |
| `suspendo.queue.dead` | Gauge | `items` | Number of `DEAD` (dead-lettered) queue items in a Suspendo durable queue | `queue`, plus any caller-supplied tags |

The `status` tag carries the exact `dev.suspendo.core.StepStatus` enum values exposed by `StepStatusCounts`:

- `RUNNING` — in-flight / actively leased step rows;
- `COMPLETED` — completed step rows;
- `FAILED` — failed step rows.

All three gauges are registered immediately on bind and report `0.0` for statuses with no stored rows. Gauges are pull-based: each scrape polls `StepStatusCounts.statusCounts()` on the scraper thread (bridged via `runBlocking`), so changes appear on the next scrape without push wiring.

Optional extra `Iterable<Tag>` entries (for example `Tags.of("journal", "orders")`) can be passed when binding to distinguish multiple journals in one process. The `status` tag is always owned by Suspendo and cannot be overwritten by extra tags.

## Queue gauges

`suspendo.queue.depth` and `suspendo.queue.dead` (issue [#123](https://github.com/suspendo-dev/suspendo/issues/123)) expose durable-queue health: depth counts `PENDING` items per queue — the value `QueueJournal.queueDepth` returns — and dead counts terminal `DEAD` items per queue (the dead-letter backlog [requeueItem](queues.md#requeueing-a-dead-item) operates on). Both gauges poll `QueueJournal.countQueueItems(queueName, status)` on every scrape (bridged via `runBlocking`, like the journal gauges) and report `0.0` for declared queues with no items.

The `queue` tag domain is deliberately the registered `QueueSpec`s — the queues the host declared (Ktor `queues { ... }` block, Spring `SuspendoQueueSpecs` bean, or the `queues` list passed to `SuspendoMetrics.queueGauges`). Queues present in the journal but never declared are never metered, so meter cardinality stays bounded by the host's declaration instead of growing with every queue name stored in `suspendo_queue_items`.

A journal without the `QueueJournal` capability fails fast with `UnsupportedOperationException` at construction/binding time instead of registering gauges that would silently report zeros.

## Journal capability semantics

The journal must implement the optional `dev.suspendo.core.StepStatusCounts` capability. Semantics follow each backend's durable storage model:

- [PostgresJournal](postgres-journal.md) counts real journal table rows in one `COUNT ... GROUP BY status` scan (including `RUNNING` attempts and leases);
- [SqliteJournal](sqlite-journal.md) counts real SQLite journal rows in one `COUNT ... GROUP BY status` scan (including `RUNNING` attempts and leases);
- the [testkit](testkit.md) `InMemoryJournal` mirrors its recorded outcomes and never reports `RUNNING` (nothing durable is recorded in-memory).

A journal without `StepStatusCounts` fails fast with `IllegalArgumentException` at construction/binding time instead of registering gauges that would silently report zeros.

## Standalone and MeterBinder usage

```kotlin
// Direct binding (optional extra tags)
SuspendoMetrics.journalStatusCounts(journal, meterRegistry)
SuspendoMetrics.journalStatusCounts(journal, meterRegistry, Tags.of("journal", "orders"))

// Queue gauges — one depth and one dead gauge per registered QueueSpec (issue #123)
SuspendoMetrics.queueGauges(journal, queues, meterRegistry)

// Standard Micrometer MeterBinder
val binder = SuspendoJournalMetrics(journal, Tags.of("journal", "orders"))
binder.bindTo(meterRegistry)
val queueBinder = SuspendoQueueMetrics(journal, queues, Tags.of("env", "prod"))
queueBinder.bindTo(meterRegistry)
```

Re-binding the same journal and tags to the same `MeterRegistry` is idempotent.

## Ktor plugin opt-in

The [Ktor plugin](ktor-plugin.md) keeps `suspendo-micrometer` as an optional (`compileOnly`) dependency and disables metrics by default. To opt in, add `suspendo-micrometer` to your build and add the `metrics { ... }` block inside `install(Suspendo)`:

```kotlin
install(Suspendo) {
    journal = PostgresJournal(dataSource)
    metrics {
        registry = appMeterRegistry
        tags = Tags.of("journal", "orders") // optional
    }
}
```

Enabling `metrics { ... }` without setting `registry`, or with a journal lacking `StepStatusCounts`, fails fast at startup. When the `queues { ... }` block declares queue specs, the same `metrics { ... }` block also binds the per-queue gauges (`suspendo.queue.depth` / `suspendo.queue.dead`) for those specs — a journal lacking `QueueJournal` fails fast in that case. If you already use Ktor's `MicrometerMetrics` plugin, you can alternatively pass `SuspendoJournalMetrics(journal)` / `SuspendoQueueMetrics(journal, queues)` directly into `install(MicrometerMetrics) { meterBinders = listOf(...) }`.

## Spring Boot and plain Spring opt-in

The [Spring Boot starter](spring-integration.md) keeps `suspendo-micrometer` as an optional (`compileOnly`) dependency and disables metrics auto-binding by default so no database-polling gauges register without operator opt-in.

To enable auto-binding in Spring Boot, add `suspendo-micrometer` alongside a `MeterRegistry` provider (such as `spring-boot-starter-actuator`) and set `suspendo.metrics.enabled: true`:

```kotlin
dependencies {
    implementation("io.github.suspendo-dev:suspendo-spring-boot-starter:0.5.0")
    implementation("io.github.suspendo-dev:suspendo-micrometer:0.5.0")
    implementation("org.springframework.boot:spring-boot-starter-actuator")
}
```

```yaml
suspendo:
  metrics:
    enabled: true
```

When enabled and `suspendo-micrometer`, a `Journal` bean, and a `MeterRegistry` bean are all present, `SuspendoMetricsAutoConfiguration` registers a `SuspendoJournalMetrics` bean (`@ConditionalOnMissingBean`) and binds it to the `MeterRegistry`. When the application additionally declares a `SuspendoQueueSpecs` bean, a `SuspendoQueueMetrics` bean is registered as well (`@ConditionalOnMissingBean`) and binds the per-queue gauges for the declared specs — a journal lacking `QueueJournal` fails fast at startup in that case. Defining your own `SuspendoJournalMetrics` or `SuspendoQueueMetrics` bean (for example, to attach custom tags) overrides the autoconfigured one. When `suspendo.metrics.enabled` is unset or `false`, or when `suspendo-micrometer` or `MeterRegistry` is absent, the autoconfiguration backs off cleanly without error.

Plain Spring users (without Boot) register and bind `SuspendoJournalMetrics` directly in their `@Configuration`:

```kotlin
@Bean
fun suspendoJournalMetrics(journal: Journal, registry: MeterRegistry): SuspendoJournalMetrics =
    SuspendoJournalMetrics(journal).also { it.bindTo(registry) }
```
