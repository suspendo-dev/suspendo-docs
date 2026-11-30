# Spring integration (preview)

> **Worker lifecycle for plain Spring — refresh starts, close drains.**

The `suspendo-spring` module wires Suspendo's workers into the Spring
application lifecycle (design notes, [D6](design-notes.md)): workers start at
context refresh and drain cleanly on context close — the same drain-aware
semantics as the [Ktor plugin](ktor-plugin.md), in SmartLifecycle shape.

!!! note "Preview status"
    Slice 1 of the Spring integration. Plain `spring-context` only — no
    Spring Boot autoconfiguration yet, and workers idle politely until the
    engine claim protocol lands (same as the Ktor plugin today). The module
    is not published to Maven Central during M2; use
    `./gradlew publishToMavenLocal` for the `dev.suspendo:suspendo-spring`
    artifact.

## Install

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
- `suspendoSettings` — a `SuspendoSettings` bean: `workers` (worker
  coroutines pulling work) and `drainTimeoutMillis` (upper bound for the
  shutdown drain).
- `SuspendoSpringConfig` — provided by the module; registers the
  `SuspendoLifecycle` bean.

## Settings and properties

`SuspendoSettings` is a plain bean. When Spring instantiates it (component
scan or `registerBean(SuspendoSettings::class.java)` without a supplier), its
`@Value` placeholders resolve from the environment:

| Property | Default | Meaning |
|---|---|---|
| `suspendo.workers` | `4` | worker coroutines pulling work |
| `suspendo.drain-timeout-millis` | `30000` | shutdown drain bound, ms |

Spring Boot `@ConfigurationProperties("suspendo")` binding (duration styles
included) arrives with the Boot autoconfiguration slice.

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

## What comes later

Slice 2+: Spring Boot autoconfiguration
(`suspendo-spring-boot-starter`), `@ConfigurationProperties("suspendo")`
binding, and the real engine claim protocol wired into the workers.
