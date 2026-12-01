# Metrics

The `suspendo-micrometer` module binds Suspendo's journals to [Micrometer](https://micrometer.io) using the `suspendo.*` meter naming convention.

!!! note "Publishing in 0.2.0"
    `suspendo-micrometer` becomes the 7th published Maven Central artifact in `0.2.0` (`io.github.suspendo-dev:suspendo-micrometer`). Until `0.2.0` is released, publish library `main` into your local Maven repository (`./gradlew publishToMavenLocal` in a [suspendo](https://github.com/suspendo-dev/suspendo) checkout) and depend on `0.2.0-SNAPSHOT` — see [Getting started: bleeding edge](getting-started.md#bleeding-edge-local-development).

## Dependency

```kotlin
dependencies {
    implementation("io.github.suspendo-dev:suspendo-micrometer:0.2.0-SNAPSHOT")
}
```

Both `suspendo-core` and `io.micrometer:micrometer-core` are exposed transitively. Neither `suspendo-ktor` nor `suspendo-spring-boot-starter` forces `suspendo-micrometer` onto consumers — add it only when you want metrics.

## Gauge set and tags

Every meter follows Micrometer's lowercase dot-separated `suspendo.*` naming convention.

| Meter name | Type | Base unit | Description | Tags |
|---|---|---|---|---|
| `suspendo.journal.steps` | Gauge | `steps` | Number of step rows stored in the Suspendo journal, grouped by status | `status` (`RUNNING`, `COMPLETED`, `FAILED`), plus any caller-supplied tags |

The `status` tag carries the exact `dev.suspendo.core.StepStatus` enum values exposed by `StepStatusCounts`:

- `RUNNING` — in-flight / actively leased step rows;
- `COMPLETED` — completed step rows;
- `FAILED` — failed step rows.

All three gauges are registered immediately on bind and report `0.0` for statuses with no stored rows. Gauges are pull-based: each scrape polls `StepStatusCounts.statusCounts()` on the scraper thread (bridged via `runBlocking`), so changes appear on the next scrape without push wiring.

Optional extra `Iterable<Tag>` entries (for example `Tags.of("journal", "orders")`) can be passed when binding to distinguish multiple journals in one process. The `status` tag is always owned by Suspendo and cannot be overwritten by extra tags.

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

// Standard Micrometer MeterBinder
val binder = SuspendoJournalMetrics(journal, Tags.of("journal", "orders"))
binder.bindTo(meterRegistry)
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

Enabling `metrics { ... }` without setting `registry`, or with a journal lacking `StepStatusCounts`, fails fast at startup. If you already use Ktor's `MicrometerMetrics` plugin, you can alternatively pass `SuspendoJournalMetrics(journal)` directly into `install(MicrometerMetrics) { meterBinders = listOf(...) }`.

## Spring Boot and plain Spring opt-in

The [Spring Boot starter](spring-integration.md) keeps `suspendo-micrometer` as an optional (`compileOnly`) dependency and disables metrics auto-binding by default so no database-polling gauges register without operator opt-in.

To enable auto-binding in Spring Boot, add `suspendo-micrometer` alongside a `MeterRegistry` provider (such as `spring-boot-starter-actuator`) and set `suspendo.metrics.enabled: true`:

```kotlin
dependencies {
    implementation("io.github.suspendo-dev:suspendo-spring-boot-starter:0.2.0-SNAPSHOT")
    implementation("io.github.suspendo-dev:suspendo-micrometer:0.2.0-SNAPSHOT")
    implementation("org.springframework.boot:spring-boot-starter-actuator")
}
```

```yaml
suspendo:
  metrics:
    enabled: true
```

When enabled and `suspendo-micrometer`, a `Journal` bean, and a `MeterRegistry` bean are all present, `SuspendoMetricsAutoConfiguration` registers a `SuspendoJournalMetrics` bean (`@ConditionalOnMissingBean`) and binds it to the `MeterRegistry`. Defining your own `SuspendoJournalMetrics` bean (for example, to attach custom tags) overrides the autoconfigured one. When `suspendo.metrics.enabled` is unset or `false`, or when `suspendo-micrometer` or `MeterRegistry` is absent, the autoconfiguration backs off cleanly without error.

Plain Spring users (without Boot) register and bind `SuspendoJournalMetrics` directly in their `@Configuration`:

```kotlin
@Bean
fun suspendoJournalMetrics(journal: Journal, registry: MeterRegistry): SuspendoJournalMetrics =
    SuspendoJournalMetrics(journal).also { it.bindTo(registry) }
```
