# Suspendo

> **Durable execution for Kotlin — suspend a step, survive a crash.**

Suspendo is an embedded, coroutine-native durable execution library: your
long-running work is split into `suspend` steps, every completed step is
journaled, and after a crash the workflow resumes from exactly where it
stopped — completed steps are skipped, not re-run.

!!! note "Status: 0.2.0 on Maven Central"
    Suspendo 0.2.0 is published under `io.github.suspendo-dev`. Start with the [getting-started guide](getting-started.md) to run a durable workflow, the [landscape review](landscape.md) for why this project exists, the [comparison page](comparison.md) for how it stacks up against DBOS Transact and Temporal, the [design notes](design-notes.md) for how it works, and the [roadmap](roadmap.md) for what ships next.

## The pitch

```kotlin
suspendo.workflow("order-fulfillment") {
    val order  = step("fetch")  { repo.load(orderId) }
    val charge = step("charge", retry = Backoff.exponential()) { stripe.charge(order) }
    delayUntil("remind", 24.hours)
    step("notify") { mailer.send(order.email, "paid: ${charge.amount}") }
}
// crash anywhere → restart the process → completed steps are skipped,
// execution resumes at the failed one
```

*(API sketch — not final; see [design notes](design-notes.md).)*

## Why

| Want | Suspendo's answer |
|---|---|
| Coroutine-native | Steps are `suspend` functions — no thread pools, no annotation processors |
| Embedded | State lives in your existing Postgres — no orchestrator cluster |
| Ktor-first | Worker lifecycle plugs into app startup/shutdown (drain-aware) |
| Kotlin-native | The only durable execution library designed for coroutines from day one |

Every JVM competitor today (Temporal, DBOS, JobRunr, Restate) is
Java-idiomatic: annotations, blocking lambdas, dedicated thread pools —
details in the [landscape review](landscape.md). For the feature-by-feature
decision table, see the [comparison page](comparison.md).

## Modules

| Module | Purpose |
|---|---|
| `suspendo-core` | workflow/step model, journal protocol, engine, recovery |
| `suspendo-postgres` | journal & lease storage on Postgres |
| `suspendo-ktor` | Ktor plugin: worker lifecycle, drain-aware shutdown |
| `suspendo-micrometer` | gauges: active/in-flight/failed workflows |
| `suspendo-test` | testkit with virtual time and fault injection |

## Community

- Code: [github.com/suspendo-dev/suspendo](https://github.com/suspendo-dev/suspendo)
- License: Apache-2.0
