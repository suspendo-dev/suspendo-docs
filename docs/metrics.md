# Metrics

The `suspendo-micrometer` module binds Suspendo's journals to [Micrometer](https://micrometer.io) using the `suspendo.*` meter naming convention.

!!! note "On Maven Central"
    `suspendo-micrometer` has been a published Maven Central artifact (`io.github.suspendo-dev:suspendo-micrometer`) since `0.2.0`. Building against unreleased library `main` instead? See [Getting started: bleeding edge](getting-started.md#bleeding-edge-local-development).

## Dependency

```kotlin
dependencies {
    implementation("io.github.suspendo-dev:suspendo-micrometer:0.9.0")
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
| `suspendo.retention.prunable` | Gauge | `runs` | Number of terminal runs currently prunable — the `RetentionOps.countPrunable` dry run with the retention configured at bind time (D20) | plus any caller-supplied tags |
| `suspendo.retention.pruned` | Counter | — | Rows deleted by retention pruning, incremented per completed prune batch from the honest `PruneResult` | `table` (`runs`, `steps`, `timers`, `signals`, `signal_waits`, `side_effects`, `queue_items`, `events`), plus any caller-supplied tags |
| `suspendo.step.schema.mismatch` | Counter | — | Replayed steps whose journaled schema hash differs from the hash the current code computes — incremented only under `SchemaMismatchPolicy.WARN_AND_CONTINUE` (D10 v2) | plus any caller-supplied tags |
| `suspendo.step.duration` | Timer | — | Duration of first-run step executions — one sample per first-run step completion, measured on the engine's injected clock from the start of the first attempt to the journaled completion (every retry backoff wait included); replays and failures never record (0.12.0 train) | none by default, plus any caller-supplied tags |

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

## Retention meters

`suspendo.retention.prunable` and `suspendo.retention.pruned` (issue [#120](https://github.com/suspendo-dev/suspendo/issues/120), design notes [D20](design-notes.md)) expose journal retention: the gauge is the operational dry run — `RetentionOps.countPrunable` polled with the retention configured at bind time on every scrape — and the counter accumulates what prune loops actually deleted, one series per journal table.

The `table` tag domain is exactly the `PruneResult` counts: `runs` (terminal runs fully deleted), `steps`, `timers`, `signals`, `signal_waits`, `side_effects` (never counting `INTENT_RECORDED` intents, D12 — they are evidence awaiting resolution), `queue_items`, and `events`. All eight series are created at bind time at zero, so the tag domain is fully visible before the first prune; the counts are honest by construction — a `PruneResult` reports rows actually deleted, not candidates selected.

The binder is `SuspendoRetentionMetrics(journal, retention)`; the retention has to be configured at bind time (there is no default retention, D20). The host's prune loop feeds the counter through `incrementPruned(result)` — the [Spring pruner](spring-integration.md#retention-scheduled-prune) wires this via a `SuspendoPruneListener` bean. The Ktor `retention { ... }` loop does not report to the counter yet; bind the binder yourself and call `incrementPruned` if you need the series there. A journal without the `RetentionOps` capability fails fast with `UnsupportedOperationException` at construction/binding time instead of registering meters that would silently report zeros, matching the queue gauges.

## Step duration timer

`suspendo.step.duration` (issue [#288](https://github.com/suspendo-dev/suspendo/issues/288)) is the first duration histogram — a Micrometer `Timer` that takes one sample per **first-run** step completion. It ships on the 0.12.0 train: the binder is on library `main` and reaches Maven Central with that release. The engine carries no metrics dependency — it fires `Suspendo.workflow`'s `onStepCompleted` hook once the `Completed` outcome is journaled, carrying a `StepCompletedEvent` (workflow id, step name, duration, completing attempt), and the binder records the event's duration. The duration is measured on the engine's injected `Clock` from the start of the step's first attempt to the journaled completion, so a step that completed after retries carries every backoff wait in its sample. Two things are never recorded: replays — a completed record short-circuits the step before the execution loop, so re-invoking the same id adds no sample — and failures — a failed step journals a `Failed` outcome and throws, and no event fires.

Like the schema-mismatch counter below, the binder (`SuspendoStepDurationMetrics(tags)`) is event-fed — there is no journal capability to probe. By default it is a single untagged histogram (the binder configures no percentile histogram): step names are user-defined, so a `step` tag would grow meter cardinality without bound. A host that wants per-step series owns that decision — the event carries the step name, so wrap the handler and record onto your own tagged timers. The timer is created at bind time at zero, so the series exists before the first completion; recording before `bindTo` fails fast with `IllegalStateException` instead of dropping the sample silently. Bind the binder, then pass its handler at the workflow call sites:

```kotlin
val stepMetrics = SuspendoStepDurationMetrics(Tags.of("env", "prod")) // tags optional — static, never per-step
stepMetrics.bindTo(meterRegistry)
Suspendo.workflow(id, journal, onStepCompleted = stepMetrics::onStepCompleted) { ... }
```

Neither host wires the hook for you. The Ktor `metrics { ... }` block binds only the journal and queue gauges — bind this binder yourself and thread the handler through the Ktor plugin's `workflow { onStepCompleted = ... }` block, which the host reads back at its own call sites. Under Spring Boot, `suspendo.metrics.enabled: true` registers and binds the binder bean; inject it and pass `onStepCompleted = stepMetrics::onStepCompleted` where you invoke a workflow (see below).

## Schema mismatch counter

`suspendo.step.schema.mismatch` (issue [#269](https://github.com/suspendo-dev/suspendo/issues/269), design notes [D10 v2](workflow-versioning.md)) is the replay-time guardrail counter: the engine detects a replayed `COMPLETED` step whose journaled schema hash differs from the hash the current code computes, exposes it through `Suspendo.workflow`'s `onSchemaMismatch` hook, and the binder counts it. Unlike the journal-backed binders above, the counter is event-fed — there is no journal capability to probe and nothing to poll on a scrape.

The increment policy is stated honestly: **only `WARN_AND_CONTINUE` events increment** — under `FAIL_FAST` the typed `StepSchemaMismatchException` is the loud signal, and `IGNORE` is the operator's requested silence. The hook itself fires once per detected mismatch under every policy and the `SchemaMismatchEvent` carries the observed `policy`, so a host wanting a count there can wire its own filter.

The binder is `SuspendoSchemaMismatchMetrics(tags)`; bind it, then pass its handler at the host's workflow call sites — the engine carries no metrics dependency, the same host-fed posture as `incrementPruned`:

```kotlin
val mismatchMetrics = SuspendoSchemaMismatchMetrics(Tags.of("env", "prod"))
mismatchMetrics.bindTo(meterRegistry)
Suspendo.workflow(id, journal, onSchemaMismatch = mismatchMetrics::onSchemaMismatch) { ... }
```

Incrementing before `bindTo` fails fast with `IllegalStateException` instead of dropping counts silently (the `incrementPruned` rule), and the single series is created at bind time at zero, so it exists before the first mismatch; optional extra `Iterable<Tag>` entries distinguish hosts in one process. What a schema hash is, the NULL rule, and the three policies are on the [workflow versioning](workflow-versioning.md) page; the step-engine page documents the [replay check](step-engine.md#schema-identity-version-and-schemamismatchpolicy).

## The web console's Metrics page

The opt-in [web console](console.md#metrics) (ships in 0.12.0) has a Metrics page that reads the same journal capabilities these gauges poll — steps by status through `StepStatusCounts`, queue depth and dead through `QueueJournal` over the declared specs — plus unknown side effects (the count the `suspendo.sideeffects.unknown` gauge scrapes), schedule rows by status, and the open-waits total across every listed run. It depends on nothing in `suspendo-micrometer` and registers no meter: a number renders only when an operator loads the page, so it is a page for a human, not a monitoring feed. The meters the page does not read — `suspendo.retention.pruned`, `suspendo.step.schema.mismatch`, `suspendo.step.duration` — it links to instead, and only when the host sets the console's `metricsPath`; those live here, in your metrics system.

## Journal capability semantics

The journal must implement the optional `dev.suspendo.core.StepStatusCounts` capability. Semantics follow each backend's durable storage model:

- [PostgresJournal](postgres-journal.md) counts real journal table rows in one `COUNT ... GROUP BY status` scan (including `RUNNING` attempts and leases);
- [SqliteJournal](sqlite-journal.md) counts real SQLite journal rows in one `COUNT ... GROUP BY status` scan (including `RUNNING` attempts and leases);
- the [testkit](testkit.md) `InMemoryJournal` mirrors its recorded outcomes and never reports `RUNNING` (nothing durable is recorded in-memory).

A journal without `StepStatusCounts` fails fast with `UnsupportedOperationException` at construction/binding time instead of registering gauges that would silently report zeros.

## Standalone and MeterBinder usage

```kotlin
// Direct binding (optional extra tags)
SuspendoMetrics.journalStatusCounts(journal, meterRegistry)
SuspendoMetrics.journalStatusCounts(journal, meterRegistry, Tags.of("journal", "orders"))

// Queue gauges — one depth and one dead gauge per registered QueueSpec (issue #123)
SuspendoMetrics.queueGauges(journal, queues, meterRegistry)

// Retention meters — prunable gauge + table-tagged pruned counter (issue #120)
SuspendoMetrics.retentionMetrics(journal, 30.days, meterRegistry)

// Standard Micrometer MeterBinder
val binder = SuspendoJournalMetrics(journal, Tags.of("journal", "orders"))
binder.bindTo(meterRegistry)
val queueBinder = SuspendoQueueMetrics(journal, queues, Tags.of("env", "prod"))
queueBinder.bindTo(meterRegistry)
val retentionBinder = SuspendoRetentionMetrics(journal, 30.days)
retentionBinder.bindTo(meterRegistry)
retentionBinder.incrementPruned(pruneResult) // per completed prune batch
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
    implementation("io.github.suspendo-dev:suspendo-spring-boot-starter:0.9.0")
    implementation("io.github.suspendo-dev:suspendo-micrometer:0.9.0")
    implementation("org.springframework.boot:spring-boot-starter-actuator")
}
```

```yaml
suspendo:
  metrics:
    enabled: true
```

When enabled and `suspendo-micrometer`, a `Journal` bean, and a `MeterRegistry` bean are all present, `SuspendoMetricsAutoConfiguration` registers a `SuspendoJournalMetrics` bean (`@ConditionalOnMissingBean`) and binds it to the `MeterRegistry`. When the application additionally declares a `SuspendoQueueSpecs` bean, a `SuspendoQueueMetrics` bean is registered as well (`@ConditionalOnMissingBean`) and binds the per-queue gauges for the declared specs — a journal lacking `QueueJournal` fails fast at startup in that case. With the [scheduled retention prune](spring-integration.md#retention-scheduled-prune) also enabled (`suspendo.retention.enabled: true`), a `SuspendoRetentionMetrics` bean (`@ConditionalOnMissingBean`) binds the retention meters with the pruner's configured retention, and a `SuspendoPruneListener` bean increments `suspendo.retention.pruned` from every prune batch the loop completes — a journal lacking `RetentionOps` fails fast at startup in that case. A `SuspendoStepDurationMetrics` bean (`@ConditionalOnMissingBean`) binds the [step duration timer](#step-duration-timer) alongside — it needs no journal capability, so its registration never fails fast, but the starter cannot reach your workflow call sites: inject that bean and pass `onStepCompleted = stepMetrics::onStepCompleted` wherever you invoke a `Suspendo.workflow`. Defining your own `SuspendoJournalMetrics`, `SuspendoQueueMetrics`, `SuspendoRetentionMetrics`, or `SuspendoStepDurationMetrics` bean (for example, to attach custom tags) overrides the autoconfigured one. When `suspendo.metrics.enabled` is unset or `false`, or when `suspendo-micrometer` or `MeterRegistry` is absent, the autoconfiguration backs off cleanly without error.

Plain Spring users (without Boot) register and bind `SuspendoJournalMetrics` directly in their `@Configuration`:

```kotlin
@Bean
fun suspendoJournalMetrics(journal: Journal, registry: MeterRegistry): SuspendoJournalMetrics =
    SuspendoJournalMetrics(journal).also { it.bindTo(registry) }
```
