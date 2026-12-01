# Spring integration

> **Worker lifecycle for plain Spring — refresh starts, close drains.**

The `suspendo-spring` module wires Suspendo's workers into the Spring
application lifecycle (design notes, [D6](design-notes.md)): workers start at
context refresh and drain cleanly on context close — the same drain-aware
semantics as the [Ktor plugin](ktor-plugin.md), in SmartLifecycle shape.

!!! note "Released in 0.1.0"
    Both modules — plain Spring wiring (`suspendo-spring`) and the Spring Boot autoconfiguration starter (`suspendo-spring-boot-starter`, Boot 3.x) — are published to Maven Central as `io.github.suspendo-dev:suspendo-spring(-boot-starter):0.1.0`. To build against unreleased library `main` instead, publish it with `./gradlew publishToMavenLocal` and see [Getting started: bleeding edge](getting-started.md#bleeding-edge-local-development).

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
- `suspendoSettings` — a `SuspendoSettings` bean: `workers` (worker
  coroutines pulling work) and `drainTimeoutMillis` (upper bound for the
  shutdown drain).
- `SuspendoSpringConfig` — provided by the module; registers the
  `SuspendoLifecycle` bean.

## Spring Boot

Add the starter dependency — it pulls `suspendo-spring` (and
`suspendo-core`) transitively:

```kotlin
dependencies {
    implementation("io.github.suspendo-dev:suspendo-spring-boot-starter:0.1.0")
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
| `suspendo.workers` | `4` | worker coroutines pulling work |
| `suspendo.drain-timeout-millis` | `30000` | shutdown drain bound, ms |

Under Spring Boot the starter's `@ConfigurationProperties("suspendo")`
(`SuspendoProperties`) binds the same properties (relaxed binding, plain
millisecond values) without any settings bean.

## Health

!!! note "Not part of the 0.1.0 release"
    The health indicators land after 0.1.0 — the released `0.1.0` starter does not register `SuspendoHealthIndicator` yet. To use them today, publish the library's `main` branch into your local Maven repository (`./gradlew publishToMavenLocal` in a [suspendo](https://github.com/suspendo-dev/suspendo) checkout); the `0.2.0-SNAPSHOT` coordinates below resolve from there.

Suspendo ships a health check ([#50](https://github.com/suspendo-dev/suspendo/issues/50)):
**UP** when the workers are running *and* the journal answers a lightweight
read; **DOWN** with details (`workers: stopped`, `journal: unreachable: …`)
otherwise.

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
    implementation("io.github.suspendo-dev:suspendo-spring-boot-starter:0.2.0-SNAPSHOT")
    implementation("org.springframework.boot:spring-boot-starter-actuator")
}
```

Plain Spring users adapt the state themselves — call `suspendoHealth.check()`
on your own cadence (endpoint, scheduler) and serialize
`SuspendoHealth.State` (`up: Boolean`, `details: Map<String, String>`) as you
like.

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

Slice 3+: the real engine claim protocol wired into the workers.
