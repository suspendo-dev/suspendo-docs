# Ktor plugin

> **Worker lifecycle for Ktor — start with the app, drain on shutdown.**

The `suspendo-ktor` module wires Suspendo's workers into the Ktor
application lifecycle (design notes, [D6](design-notes.md)): workers start
when the application starts and drain cleanly on shutdown, so a restart never
interrupts mid-flight steps unnecessarily — the same shape as the Kubernetes
readiness/drain model.

## Install

```kotlin
install(Suspendo) {
    journal = PostgresJournal(dataSource)
    workers = 4                      // default: CPU count
    drainTimeout = 30.seconds        // default: 30 s
}
```

- `journal` — the journal (a `dev.suspendo.core.Journal`) every worker polls
  and appends to. Required; installing without one fails at startup.
- `workers` — number of worker coroutines pulling work.
- `drainTimeout` — upper bound for the shutdown drain.

!!! note "M1 status"
    The plugin ships the lifecycle machinery and the configuration surface.
    The worker engine that produces and claims work lands with the engine
    milestone; until then workers idle politely and the journal only needs to
    be configured, not polled.

## Shutdown: what happens, in order

When the server stops (`server.stop(gracePeriod, timeout)`), the sequence is:

1. **Ktor drains requests** — the engine stops the connectors and waits for
   in-flight *requests* up to `gracePeriod` (force-cancelling at `timeout`).
2. **Suspendo drains work** — Ktor then raises `ApplicationStopping`, and the
   plugin runs the worker drain inside that handler: stop pulling new work →
   wait for in-flight steps up to `drainTimeout` → release workers. The
   handler blocks the stopping thread, so `stop(...)` does not return while
   workers are alive.
3. **Backstop** — on `ApplicationStopped` the plugin closes the worker host
   again, so no worker coroutine can outlive the application.

The drain bound is enforced by the plugin, not by `stop(...)`'s own timeout:
a drain that overruns makes the process outlive the `stop(...)` limits.
Size `drainTimeout` to fit your termination budget — including the
orchestrator's (e.g. Kubernetes `terminationGracePeriodSeconds`); a drain
cancelled mid-way aborts in-flight steps at the point they reached (safe by
the journal protocol, but wasteful).

An embedded server's wall-clock shutdown is therefore roughly
`gracePeriod (+ timeout) + drain`.

## Observability

The plugin exposes its worker host and the shutdown outcome as application
attributes:

```kotlin
val host: WorkerHost?   = application.attributes.getOrNull(SuspendoWorkerHostKey)
val drain: DrainResult? = application.attributes.getOrNull(SuspendoDrainResultKey)
// DrainResult.Drained — in-flight work finished, no new work pulled after
//                       draining began
// DrainResult.TimedOut — the drainTimeout elapsed with work still in flight;
//                        remaining workers were cancelled
```

## WorkerHost

`WorkerHost` is the lifecycle contract behind the plugin:
`start()`, `drain(timeout)`, `close()` — all idempotent. It is deliberately
small so the M1 polling stub can be swapped for the real engine without
touching the plugin DSL.
