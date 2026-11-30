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
- `admin { ... }` — optional; enables the read-only admin routes
  (see [Admin routes](#admin-routes-run-listing-over-http)).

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

## Admin routes: run listing over HTTP

Read-only observability routes over the journal's `RunListing` capability
(issue #28), **disabled by default** — an operator opts in explicitly:

```kotlin
install(Suspendo) {
    journal = PostgresJournal(dataSource)
    admin {
        basePath = "/admin"   // default
    }
}
```

- `GET {basePath}/runs` — JSON array of run summaries: workflow id,
  per-status step counts, last activity, lease pair (each field present
  only where the backend reports it honestly).
- `GET {basePath}/runs/{workflowId}` — one run summary.

Status codes: `200`, `404` (unknown workflow id), `501` (the journal lacks
the `RunListing` capability). Enabling admin with a journal that does not
implement `RunListing` fails fast at startup with a clear message; the `501`
is the routes' own defensive answer to an absent capability — through the
plugin it is unreachable, since the startup check rejects that combination
first.

Responses go through Ktor's standard JSON content negotiation; the plugin
installs kotlinx-serialization JSON when admin is enabled. If you configure
your own `ContentNegotiation`, install it **after** `install(Suspendo)` so
your configuration wins.

Two deliberate scope choices (issue #28):

- **Single-run lookup reuses `runs()`** and filters by workflow id, rather
  than extending the `RunListing` capability with a new member. The smaller
  blast radius wins: no core/contract/backend changes for a lookup admin
  tooling calls, not a hot path.
- **No write operations.** Retry/kill arrive separately after the lease
  primitives settle — this surface stays read-only.

Protect `{basePath}` in production (auth middleware or network policy) —
the routes expose journal state to anyone who can reach them.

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
