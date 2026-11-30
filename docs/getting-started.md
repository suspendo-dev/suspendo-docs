# Getting started

> From zero to a durable workflow running on your machine.

!!! note "Pre-alpha — no Maven Central release yet"
    Until the first release, the library is consumed from your local Maven
    repository: you publish it once from a checkout and add `mavenLocal()`.
    This is the dev bootstrap, not the long-term installation story.
    The upcoming 0.1.0 release will publish to Maven Central under the
    `io.github.suspendo-dev` group (GitHub-based namespace verified through
    the Central Portal); Kotlin packages stay `dev.suspendo.*` — only the
    published GROUP changes.

## 1. Publish the library locally

In a checkout of [suspendo-dev/suspendo](https://github.com/suspendo-dev/suspendo):

```bash
./gradlew publishToMavenLocal
```

Re-publish whenever you pull a new version of the library — your application
builds read the snapshot from `mavenLocal()`.

## 2. Minimal Gradle setup

```kotlin
repositories {
    mavenLocal()
    mavenCentral()
}

dependencies {
    implementation("io.github.suspendo-dev:suspendo-core:0.0.1-SNAPSHOT")
    implementation("io.github.suspendo-dev:suspendo-postgres:0.0.1-SNAPSHOT") // pulls in suspendo-core + the Postgres JDBC driver
    implementation("io.github.suspendo-dev:suspendo-ktor:0.0.1-SNAPSHOT")    // pulls in suspendo-core + ktor-server-core
}
```

Suspendo needs one Postgres table. The `suspendo-postgres` module ships the
DDL as the classpath resource `db/V1__create_step_journal.sql` and **never
auto-migrates** — apply it once against your database:

```bash
psql "$DATABASE_URL" \
  -f /path/to/suspendo/suspendo-postgres/src/main/resources/db/V1__create_step_journal.sql
```

The schema is a single table keyed by `(workflow_id, step_name)` — every
column and the completion semantics are documented on the
[Postgres journal](postgres-journal.md) page.

## 3. Your first durable workflow

The pitch workflow with the real M1 API. Every completed step is journaled;
after a crash, replaying the same `WorkflowId` skips completed steps and
resumes exactly where the run stopped:

```kotlin
import dev.suspendo.core.Backoff
import dev.suspendo.core.Suspendo
import dev.suspendo.core.WorkflowId
import dev.suspendo.postgres.PostgresJournal
import java.time.Duration
import javax.sql.DataSource

// a pooled DataSource — HikariCP or whatever pool your host provides
val journal = PostgresJournal(dataSource)

Suspendo.workflow(WorkflowId("order-42"), journal) {
    val order = step("fetch") { orders.load(orderId) }
    val charge = step("charge", retry = Backoff.exponential()) {
        gateway.charge(order) // must be idempotent — retries re-run the body
    }
    delayUntil("remind", Duration.ofHours(24)) // journaled timer — the run yields here
    step("notify") {
        mailer.send(order.email, "paid: $charge")
        null
    }
}
```

What each piece does:

- `Suspendo.workflow(workflowId, journal) { ... }` runs one invocation.
  Steps already recorded as completed for this `WorkflowId` return their
  journaled payloads without re-running — the execution/retry contract is on
  the [step engine](step-engine.md) page.
- `step(name) { block }` journals the block's `String?` result under
  `(workflowId, name)`. `retry = Backoff.exponential()` opts this step into
  3 attempts with exponential backoff; the default is `RetryPolicy.none` —
  retries are opt-in per step, because a retried step must be idempotent
  ([D8](design-notes.md#core-bets)).
- `delayUntil(name, java.time.Duration)` is a durable sleep
  ([D4](design-notes.md#core-bets)): it journals a timer and **ends the
  invocation** with `WorkflowYieldedException` — nothing is parked, no
  coroutine sleeps. A `TimerPoller` re-invokes the workflow when the timer
  comes due (the mechanics are on the [step engine](step-engine.md) page),
  and runs orphaned by a dead process are adopted by a `PostgresWorker` via
  Postgres leases ([D5](design-notes.md#core-bets)); that worker wiring
  lives in the [Postgres journal](postgres-journal.md) page.

## 4. Wire the workers into Ktor

```kotlin
import dev.suspendo.ktor.Suspendo
import kotlin.time.Duration.Companion.seconds

install(Suspendo) {
    journal = PostgresJournal(dataSource)
    workers = 4                // default: CPU count
    drainTimeout = 30.seconds  // default: 30 s
}
```

The plugin starts the workers when the application starts and drains them on
shutdown — the full lifecycle description, the interplay with
`server.stop(gracePeriod, timeout)`, and the observability hooks are on the
[Ktor plugin](ktor-plugin.md) page.

!!! note "M1 status"
    The plugin ships the lifecycle machinery, this configuration surface and,
    opt-in, the read-only admin routes; the worker engine that produces and
    claims work lands with the engine milestone — until then workers idle
    politely and the journal only needs to be configured, not polled.

## 5. Kubernetes: probes and drain

The canonical pod spec for a Suspendo service:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: order-service
spec:
  template:
    metadata:
      labels:
        app: order-service
    spec:
      containers:
        - name: app
          image: registry.example/order-service:latest
          ports:
            - containerPort: 8080
          readinessProbe:
            httpGet: { path: /readiness, port: 8080 }
          livenessProbe:
            httpGet: { path: /liveness, port: 8080 }
          lifecycle:
            preStop:
              exec: { command: ["sleep", "5"] }
          terminationGracePeriodSeconds: 60 # > Ktor gracePeriod + Suspendo drainTimeout
```

- **Probes on `/readiness` and `/liveness`** — on a rolling update the pod
  leaves the ready endpoints before anything else happens; the Suspendo
  workers keep running until the drain.
- **`preStop: sleep 5`** — a small grace period so in-flight requests finish
  landing while the load balancer catches up with the endpoint removal, before
  `SIGTERM` starts the real shutdown.
- **`terminationGracePeriodSeconds` sized larger than the drain** — the
  wall-clock shutdown is roughly `gracePeriod (+ timeout) + drain`, where the
  Suspendo drain is bounded by `drainTimeout` (30 s above). The full
  shutdown sequence — request drain, then worker drain, then backstop — is
  described in [Ktor plugin: Shutdown](ktor-plugin.md#shutdown-what-happens-in-order);
  the lifecycle decision behind it is [D6](design-notes.md#core-bets) in the
  design notes.

## Where to go next

- [Design notes](design-notes.md) — the D1–D8 decisions behind the API
- [Testkit](testkit.md) — test the workflow above with virtual time and
  simulated crashes, no database and no real sleeps
- [Examples](https://github.com/suspendo-dev/examples) — runnable apps
  (Ktor, Spring, Quarkus; different databases)
- [Roadmap](roadmap.md) — what ships next
