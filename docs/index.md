# Suspendo

> **Durable execution for Kotlin — suspend a step, survive a crash.**

Suspendo is an embedded, coroutine-native durable execution library: your
long-running work is split into `suspend` steps, every completed step is
journaled, and after a crash the workflow resumes from exactly where it
stopped — completed steps are skipped, not re-run.

!!! note "Status: 0.10.0 on Maven Central"
    Suspendo 0.10.0 is published under `io.github.suspendo-dev` (MIT license). Start with the [getting-started guide](getting-started.md) to run a durable workflow, the [market landscape](comparison.md#market-landscape) for why this project exists, the [comparison page](comparison.md) for how it stacks up against DBOS Transact and Temporal, the [design notes](design-notes.md) for how it works, and the [roadmap](roadmap.md) for what ships next.

## The pitch

```kotlin
import kotlin.time.Duration.Companion.hours

val journal = PostgresJournal(dataSource) // state lives in your own database

Suspendo.workflow(WorkflowId("order-fulfillment"), journal) {
    val order  = step<Order>("fetch")  { Order(email = "ada@example.com", total = 49.9) } // typed step results — journaled as JSON, decoded into T on replay
    val charge = step<Charge>("charge", retry = Backoff.exponential()) { Charge(authorized = true, amount = 49.9) } // a retried step must be idempotent
    delayUntil("remind", 24.hours)
    step("notify") {
        mailer.send(order.email, "paid: ${charge.amount}")
        null // raw payloads are String? — this step records nothing
    }
}
// crash anywhere → restart the process → completed steps are skipped,
// execution resumes at the failed one
```

*(Illustrative sketch — the runnable walk-through is the [getting-started guide](getting-started.md); the [design notes](design-notes.md) explain how it works.)*

## Why

| Want | Suspendo's answer |
|---|---|
| Coroutine-native | Steps are `suspend` functions — no thread pools, no annotation processors |
| Embedded | State lives in your own database — Postgres in production, SQLite for tests — no orchestrator cluster |
| Ktor-first | Worker lifecycle plugs into app startup/shutdown (drain-aware) |
| Kotlin-native | The only durable execution library designed for coroutines from day one |

Every JVM competitor today (Temporal, DBOS, JobRunr, Restate) is Java-idiomatic: annotations, blocking lambdas, dedicated thread pools — details in the [market landscape](comparison.md#market-landscape). For the feature-by-feature decision table, see the [comparison page](comparison.md).

## What ships

- **Durable steps, retries, and timers** — completed steps are skipped on replay, and a durable sleep survives a restart ([getting started](getting-started.md)).
- **Scheduled workflows** — code-declared cron and one-shot schedules, reconciled at startup ([scheduled workflows](scheduled-workflows.md)).
- **Signals** — crash-safe waits for external events and human approvals ([signals](signals.md)).
- **Updates** — ask a running workflow a question and await its durable reply ([updates](updates.md)).
- **Outbound events** — a workflow publishes durable, latest-write-wins state that any caller reads with a single poll ([outbound events](events.md)).
- **Durable queues** — enqueue from one service, consume durably in another, with a per-queue failure policy ([queues](queues.md)).
- **Exactly-once side effects** — a write-ahead idempotency primitive for calls that must not run twice ([side effects](side-effects.md)).
- **Operability** — admin routes in [Ktor](ktor-plugin.md#admin-routes-run-listing-over-http) and in the [Spring Boot starter](spring-integration.md#admin-endpoints) (the Boot ones ship in 0.12.0), an opt-in [web console](console.md) (ships in 0.12.0), [Micrometer gauges](metrics.md), opt-in [journal retention](retention.md) for terminal-run history, a Spring health indicator, and a [testkit](testkit.md) with virtual time and crash injection.

Runnable apps for each of these stories live in the [examples](https://github.com/suspendo-dev/examples) repository.

## Modules

| Module | Purpose |
|---|---|
| `suspendo-core` | workflow/step model, journal protocol, engine, recovery, schedules, signals, updates, side effects, queues |
| `suspendo-postgres` | journal & lease storage on Postgres |
| `suspendo-sqlite` | journal backend for tests and small deployments |
| `suspendo-ktor` | Ktor plugin: worker lifecycle, drain-aware shutdown, admin routes |
| `suspendo-spring` / `suspendo-spring-boot-starter` | Spring worker host, Boot autoconfiguration, health indicator, opt-in admin endpoints (0.12.0 train) |
| `suspendo-micrometer` | Micrometer gauges and the step-duration timer |
| `suspendo-detekt` | detekt rule set: flags non-deterministic, blocking, and stdout-writing calls in workflow bodies |
| `suspendo-test` | testkit with virtual time and fault injection |

## Community

- Code: [github.com/suspendo-dev/suspendo](https://github.com/suspendo-dev/suspendo)
- Examples: [github.com/suspendo-dev/examples](https://github.com/suspendo-dev/examples)
- License: [MIT](https://github.com/suspendo-dev/suspendo/blob/main/LICENSE) — versions 0.1.0–0.3.0 were published under Apache-2.0
