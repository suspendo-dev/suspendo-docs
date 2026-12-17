# Choosing a durable execution engine in Kotlin

> Suspendo vs DBOS Transact vs Temporal, on the axes that actually decide the choice for a Kotlin team. DBOS and Temporal rows are re-verified against primary sources (their repositories and documentation) on 2026-12-02; Suspendo rows state what ships in **0.9.0**, not what the [roadmap](roadmap.md) plans.

This page is a decision aid, not a feature census: where a competitor wins, the table says so. For the wider market survey (JobRunr, Restate, db-scheduler, LittleHorse), see the [market landscape](#market-landscape) below; for the reasoning behind each Suspendo mechanism, see the [design notes](design-notes.md#core-bets) (D-numbers below).

## At a glance

| | Suspendo 0.9.0 | DBOS Transact (Java SDK) | Temporal (Java SDK) |
|---|---|---|---|
| Runs as | Embedded library inside your JVM process | Embedded library inside your JVM process | External server cluster + worker processes |
| Infrastructure | Your existing Postgres; SQLite for tests and small deployments | Your Postgres (required — the only backend) | A server cluster with its own persistence database (Cassandra, PostgreSQL, MySQL; SQLite for local dev) |
| Schema footprint | Journal tables in additive DDL files (V1–V7) you apply in order; never auto-migrates | A dedicated DBOS schema with ~14 system tables, auto-migrated by the library at startup | Server-owned internal tables, invisible to your application schema |
| Language model | Plain `suspend` functions; steps are lambdas — no annotations, no base classes ([D1](design-notes.md#core-bets)) | Annotated Java methods (`@Workflow`, `@Step`, `@Transaction`) on registered classes | Workflow interfaces/classes + activity implementations (`@WorkflowMethod`, `@ActivityMethod`) |
| Kotlin story | Native — coroutine-first by design | None: Java SDK only, no suspend support | [`temporal-kotlin`](https://github.com/temporalio/sdk-java/tree/master/temporal-kotlin) is DSL sugar over the Java SDK; coroutines in workflow code are unsupported |
| Determinism requirement | None — name-keyed journal replay, no sandbox; deterministic replay is a recorded no-go ([D14](design-notes.md#core-bets)) | Steps checkpoint; deterministic helpers for time/UUID (`DBOS.now()`, `DBOS.randomUUID()`) | Strict — positional event-history replay; divergent workflow code fails on replay |
| Durable timers | Shipped ([D4](design-notes.md#core-bets)) | Shipped (durable sleep) | Shipped ([timers](https://docs.temporal.io/develop/java/workflows/timers)) |
| Schedules (cron) | Shipped in 0.3.0 ([D16](design-notes.md#core-bets)): code-declared cron + one-shot with IANA zones and DST handling, exactly-once fire via `SKIP LOCKED`, overlap/missed-run policies, bounded backfill, admin pause/resume/trigger | Shipped (`@Scheduled`) | Shipped ([Schedules](https://docs.temporal.io/schedule)) |
| Signals / external events | Shipped in 0.3.0 ([D17](design-notes.md#core-bets)): crash-safe `awaitSignal` waits, `sendSignal` with deduplication keys, FIFO delivery, deadlines. Updates-with-result shipped in 0.5.0 ([D19](updates.md)): `awaitUpdate`/`replyUpdate` workflow-side, `sendUpdate` plus a polled `UpdateHandle.reply` caller-side. Update-with-start and the read-only run query shipped on the 0.12.0 train ([D24](design-notes.md#core-bets)): `sendUpdateWithStart` (start-or-buffer-or-reject in one transaction) and `queryRun`/`readStepResult` (a typed per-run snapshot, Temporal's `@QueryMethod` slot) | Shipped (durable notifications, `DBOS.recv`/`DBOS.send`) | Shipped (`@SignalMethod`, `@UpdateMethod`, `@QueryMethod`) |
| Durable queues | Shipped in 0.4.0 ([D18](design-notes.md#core-bets)): `enqueue` with deduplication keys, per-queue `maxConcurrency` lease gates, FIFO dispatch of deterministic-id consumer workflows. Failure policy (per-queue `maxFailures` retry cap → terminal `DEAD` state, the dead-letter equivalent) and `enqueueAndAwait` (caller-side wait for an item's outcome) shipped in 0.5.0. Queue controls ([D22](design-notes.md#core-bets)) shipped in 0.8.0: enqueue-time `priority`, DB-clock dispatch rate limiting (`maxLaunchesPerSecond`), atomic bounded-depth `enqueue` rejection (`maxDepth`); deferred past 0.x: per-worker concurrency caps, partitioned queues | Shipped (queues with concurrency limits, rate limiting, dedup, priority) | Shipped (task queues are the dispatch core) |
| External side effects | At-least-once steps ([D2](design-notes.md#core-bets)); write-ahead `sideEffect` primitive **shipped in 0.3.0** ([D12](side-effects.md)) — fail-closed on unknown outcome by default, resolution ops shipped in 0.4.0 ([#95](https://github.com/suspendo-dev/suspendo/pull/95)) | At-least-once steps; exactly-once for SQL committed in the same Postgres transaction (`@Transaction`) | At-least-once activities; the default retry policy retries indefinitely |
| Step retries | Opt-in per step with backoff policies; default off ([D8](design-notes.md#core-bets)) | Per-step `maxAttempts`; default 1 | Default `RetryPolicy` has `maximumAttempts = 0` — unlimited retries |
| Workflow versioning | Authoring discipline + the shipped schema-hash guardrails ([D10 v2](workflow-versioning.md), 0.11.0 train): a per-step schema hash on every completion and the replay-time `SchemaMismatchPolicy` check; version routing deferred beyond 0.x; run-header shipped | Patching (`dbos.patch`) + application versions | In-code patching + worker/deployment versioning |
| Observability & ops | Admin HTTP routes (run list + per-run snapshot, retry/kill, schedule pause/resume/trigger, side-effect resolution), Micrometer gauges, Boot health indicator | Admin server; optional Conductor console | Web UI, CLI, SDK metrics clients |
| Languages | Kotlin/JVM only ([D15](design-notes.md#core-bets) — KMP no-go for now) | Java, Python, TypeScript, Go | Go, Java, PHP, TypeScript, Python, Rust, Ruby, .NET |

## Install and operations footprint

**Suspendo** is nine Maven Central artifacts under `io.github.suspendo-dev` (core, postgres, sqlite, ktor, spring, spring-boot-starter, micrometer, detekt, test — [getting started](getting-started.md)). There is no service to deploy: the journal lives in the Postgres you already run, and the [DDL](postgres-journal.md) ships as additive classpath resources that you apply in order (V1 for the core, one or two more per optional feature; the library never auto-migrates). For tests — and small single-host deployments — the [SQLite backend](sqlite-journal.md) applies its schema at construction: one dependency, one file, no Docker. A Ktor or Spring Boot app plus the journal tables is the whole footprint; the [Ktor plugin](ktor-plugin.md) wires worker start/drain into the application lifecycle.

**DBOS Transact (Java)** is also a JVM library with no orchestrator service — its README states there are "no external dependencies except Postgres". The library auto-migrates a dedicated DBOS schema at startup (~14 system tables: `workflow_status`, `operation_outputs`, `notifications`, `workflow_events`, `queues`, `workflow_schedules`, and more), and its `SystemDatabase` refuses any non-Postgres datasource. A Spring Boot starter ships in the same repository, and DBOS offers an optional hosted Conductor console on top.

**Temporal** requires operating a server cluster (the [temporalio/temporal](https://github.com/temporalio/temporal) Go server) with its own persistence database, plus workers running your code — its own [comparison page](https://docs.dbos.dev/explanations/comparing-temporal) (DBOS's, cited for the operational difference both projects agree on) describes the model as "rearchitect your program" around a Temporal client and task queues. That cost buys server-side capabilities no embedded library matches: routing, visibility, and the Web UI.

## Language model

Suspendo takes `suspend` functions as arguments ([D1](design-notes.md#core-bets)): a workflow is a coroutine, a step is a lambda, completed steps return their journaled payloads ([D7](design-notes.md#core-bets) — step result types must be `@Serializable`). No annotation processing, no runtime reflection on user classes, no dedicated executor to size; concurrency is the coroutine machinery you already use. The [testkit](testkit.md) runs workflows with a virtual clock and injected crashes.

DBOS Java is annotation-first: you implement a class whose methods carry `@Workflow`/`@Step`/`@Transaction`, register it with a `DBOS` instance, and invoke through `DBOS` statics (`runStep`, `recv`, `startWorkflow`). There is no Kotlin SDK and no suspend support (verified against the [dbos-transact-java](https://github.com/dbos-inc/dbos-transact-java) repository on 2026-12-02; the [market landscape](#market-landscape) noted the same on 2026-11-28). Workflow code that needs time or randomness goes through deterministic helpers rather than the journal.

Temporal Java SDK workflows implement registered interfaces with `@WorkflowMethod`; external work lives in `@ActivityMethod` implementations. The [`temporal-kotlin`](https://github.com/temporalio/sdk-java/tree/master/temporal-kotlin) module adds Options-class DSL sugar and method-reference support — but workflow code runs on Temporal's own threading model, coroutines are unsupported ([sdk-java#1845](https://github.com/temporalio/sdk-java/issues/1845) tracks it as open work), and code must be deterministic because replay checks each emitted command against the event history positionally.

## Persistence and scaling

Suspendo's core stores three tables in your Postgres — the step journal, the timer journal, and a workflow run-header ([Postgres journal](postgres-journal.md)) — and each optional feature adds its own (side effects, schedules, signals and updates, queues). Recovery is lease-based: workers adopt orphaned runs with `FOR UPDATE SKIP LOCKED`, and lease expiry is judged strictly by the database clock, so wall-clock skew between workers cannot corrupt recovery ([D5](design-notes.md#core-bets)). Timer delivery is at-least-once and gated by the same database clock ([D4](design-notes.md#core-bets)). Scaling means more JVM processes pointing at the same Postgres — the database serializes claims. Journal throughput numbers per step/timer operation are published in the [benchmarks](benchmarks.md) (directional, one machine); a protocol-complete [SQLite backend](sqlite-journal.md) covers tests and single-host deployments but explicitly does not support multi-host.

DBOS checkpoints each step into its Postgres system schema, and queues, notifications, and schedules are all Postgres-backed; scaling likewise means more processes over the same database. The difference is scope, not model: DBOS owns and auto-migrates its schema, and its versioning features (`application_versions`) also live in those tables.

Temporal stores event histories server-side and routes work through task queues; workers are stateless consumers. Scaling is a platform exercise — size the server and its database independently of your applications, in exchange for running the cluster.

## Failure semantics

Suspendo's steps are at-least-once: completed steps are skipped on replay, a running or failed step is re-executed, and the author owns step idempotency ([D2](design-notes.md#core-bets)). Retries are opt-in per step with backoff policies; the default is no automatic retry, because a retried step must be idempotent ([D8](design-notes.md#core-bets)). A per-step timeout is journaled as a retryable failure rather than a coroutine cancellation ([D11](design-notes.md#core-bets)), and external cancellation (deploy, drain) journals nothing ([D9](design-notes.md#core-bets)). For non-idempotent external calls, the write-ahead `sideEffect` primitive [shipped in 0.3.0](side-effects.md) ([D12](side-effects.md)): an intent row with a persisted idempotency key is written before dispatch, and a replay that finds intent-but-no-outcome fails closed with `SideEffectOutcomeUnknownException` carrying the key — no silent double-execution — with an opt-in pinned-retry mode for APIs that deduplicate by key, and operator resolution routes shipped in 0.4.0 ([#95](https://github.com/suspendo-dev/suspendo/pull/95)). Plain `step(...)` keeps the same at-least-once semantics as DBOS steps and Temporal activities — the [side-effects design](side-effects.md) documents that trade, window by window.

DBOS splits the problem in two: `@Transaction` commits your SQL and the checkpoint in the same Postgres transaction, which is genuinely exactly-once for tables in that database; `@Step` calls to external systems record output only after the call finishes — no write-ahead intent — so a crash re-executes them ([analysis with source links](side-effects.md#25-dbos-transaction-datasource-vs-step-runstep)). Notifications between workflows are stored in Postgres with exactly-once semantics per DBOS's documentation.

Temporal activities are at-least-once with a default retry policy of unlimited attempts; the documented remedies are idempotency keys derived from run/activity IDs or `maximumAttempts = 1` plus workflow-level compensation ([Temporal's own guidance, analyzed here](side-effects.md#23-temporal-regular-activities-vs-local-activities)). Deterministic workflow code plus the server's event history give Temporal the strongest replay guarantees of the three — at the price of the strictest authoring constraints.

## Integrations shipped today

Suspendo ships: the [Ktor plugin](ktor-plugin.md) (worker lifecycle, drain-aware shutdown, opt-in admin routes and timer poller), the [Spring integration](spring-integration.md) (plain-Spring lifecycle + Boot starter with autoconfiguration and a health indicator), [Micrometer gauges](metrics.md) (opt-in from Ktor and Spring), the [testkit](testkit.md), and a published Dokka [API reference](https://suspendo-dev.github.io/suspendo-docs/api/). Runnable examples live in the separate [examples](https://github.com/suspendo-dev/examples) repository: the order workflow on Ktor and Spring Boot, a no-server SQLite quickstart, and the crash stories (approval gate, queue worker, update round-trip).

DBOS Java ships a Spring Boot starter, jOOQ/JDBI step factories, an admin server, and the optional Conductor console; Temporal ships Spring Boot starter/autoconfigure modules, `temporal-testing`/`temporal-test-server`, SDK metrics clients, the Web UI and CLI. Both ecosystems are larger than Suspendo's; Suspendo's integrations are narrower but native to the Kotlin server stacks (Ktor, Spring Boot 3) this project targets.

## Where Suspendo trails today

Stated plainly, as of 0.9.0:

- **Journal retention** — [shipped in 0.6.0](retention.md) ([D20](design-notes.md#core-bets), M9): opt-in bounded deletion of terminal-run history — dry run, batch prune, a scheduled prune in Ktor and Spring Boot (off by default), admin routes and meters, the retry-vs-prune and run-start races settled ([#140](design-notes.md#core-bets)'s guarded replay start), typed outcomes for callers polling a pruned row. Still trailing: no archival/export of pruned history, no per-workflow retention policies ([D20](design-notes.md#core-bets)'s deferred list), and nothing prunes until an operator turns it on.
- **Query and update-with-start shapes** — updates-with-result [shipped](updates.md) in 0.5.0 ([D19](design-notes.md#core-bets)), and workflow-published events — the DBOS `set_event`/`get_event` shape — [shipped in 0.7.0](events.md) ([D21](design-notes.md#core-bets)): `publishEvent` journals a latest-value row, any caller reads it with one plain `pollEvent`. The two D19 deferrals [shipped on the 0.12.0 train](run-query.md) ([D24](design-notes.md#core-bets)): the read-only query — one typed per-run snapshot (`Suspendo.queryRun`), a typed step-result read (`Suspendo.readStepResult<T>`), and the admin snapshot route — and Update-with-Start (`Suspendo.sendUpdateWithStart`, four outcomes, no restart of a terminal run). Still missing: workflow-to-workflow updates (deferred past 0.x in [D19](design-notes.md#core-bets)) and cross-run filtered listings / run search (deferred past 0.x in [D24](design-notes.md#core-bets) — the snapshot is per-id, not a query language).
- **Queue polish** — durable queues ship FIFO with concurrency gates, a failure policy (`maxFailures` → terminal `DEAD`), and `enqueueAndAwait`, all since 0.5.0 at the latest, and the three D18 deferrals [shipped in 0.8.0](queues.md#queue-controls-priority-rate-limits-bounded-depth) ([D22](design-notes.md#core-bets)): enqueue-time `priority`, DB-clock dispatch rate limiting (`maxLaunchesPerSecond`), and atomic bounded-depth `enqueue` rejection (`maxDepth`); per-worker concurrency caps and partitioned queues remain deferred past 0.x in [D18](design-notes.md#core-bets).
- **Versioning tooling** — the [D10 v2 guardrails shipped on the 0.11.0 train](workflow-versioning.md): every step completion records a schema hash and the replay-time `SchemaMismatchPolicy` check surfaces payload drift (warn by default); Temporal's patching/worker-versioning and DBOS's patch/application-version machinery still have no Suspendo equivalent — version routing stays deferred beyond 0.x ([D10](workflow-versioning.md)).
- **Deterministic replay and strict mode** — recorded no-go ([D14](design-notes.md#core-bets)); the opt-in [`suspendo-detekt` static rule](detekt.md) shipped in 0.3.0 and is the only deterministic-replay tooling.
- **Languages and UI** — Kotlin/JVM only (KMP is a recorded [no-go for now](design-notes.md#core-bets), D15), and there is no web console: observability is the admin routes, Micrometer, and the journal itself.

## When to choose which

**Choose Suspendo** if you build JVM services in Kotlin — Ktor or Spring Boot — already run Postgres, and want crash-safe long-running work without operating anything new. You get coroutine-native workflow code, schedules, signals, updates, durable queues, write-ahead side effects, tests with virtual time and crash injection, and a failure model you can read in one evening of [design notes](design-notes.md#core-bets). Accept that it is a 0.x library: check the [roadmap](roadmap.md) and the trails-above section before you need retention automation, query tooling, or a console, and treat step idempotency as your job ([D2](design-notes.md#core-bets)).

**Choose DBOS Transact** if your stack is Postgres-centric and you want durable workflows today with an embedded model, especially across a hybrid codebase — its Java, Python, TypeScript, and Go SDKs run durable workflows over a shared Postgres system schema, and `@Transaction` gives real exactly-once for SQL co-located with the workflow. The Java SDK is annotation-first Java: if your team writes Kotlin coroutines, you will be writing Java-idiomatic workflow classes instead.

**Choose Temporal** if you are a polyglot fleet with an ops team: eight official SDKs, server-side schedules/signals/updates/queries, task queues, worker versioning, and a mature Web UI — provided you can run the cluster and accept the determinism constraints on workflow code. For a single Kotlin service, that infrastructure is usually the deciding cost, not a benefit.

## Market landscape

The wider survey behind this page, verified via the GitHub API on 2026-11-28. Conclusion up front: **there is no Kotlin-native durable execution library** — the JVM segment is filling up fast with Java-idiomatic SDKs, and the coroutine-first slot is still empty.

### Embedded libraries (Postgres-backed, no orchestrator)

| Project | ★ | Activity | Durable execution | Kotlin story |
|---|---|---|---|---|
| [DBOS Java](https://github.com/dbos-inc/dbos-transact-java) | 250 | active (pushed 2026-11-27) | workflows as annotated Java methods, steps, queues, durable timers, recovery; Postgres | via Java SDK; **no suspend support**, annotations + own thread pools |
| [JobRunr](https://github.com/jobrunr/jobrunr) | 3114 | active; v8 (2026) added "durable executions" (`runStepOnce`, journaled steps), v9 (2026-09) | journaled steps, exactly-once steps, dashboard; Pro tier is commercial | Java lambdas; Kotlin DSL for schedules only |
| [db-scheduler](https://github.com/kagkarlsson/db-scheduler) | 1687 | active | no (persistent scheduling, not journaled steps) | Java |
| [AWS Durable Execution SDK Java](https://github.com/aws/aws-durable-execution-sdk-java) | 28 | new (created 2025-12) | yes, Lambda-bound | Java |
| [Flaxoos extra-ktor-plugins](https://github.com/Flaxoos/extra-ktor-plugins) | 109 | active | no (task scheduling, circuit breakers for Ktor) | KMP |

### External orchestrators / runtimes

| Project | ★ | Model | Kotlin story |
|---|---|---|---|
| [Temporal](https://github.com/temporalio/sdk-java) (sdk-java) | 447 | dominant enterprise orchestrator; requires a cluster | [`temporal-kotlin`](https://github.com/temporalio/sdk-java/tree/master/temporal-kotlin) module is DSL sugar over the Java SDK; coroutines in workflow code officially unsupported (community workarounds) |
| [Restate](https://github.com/restatedev/restate) | 4751 | Rust runtime, single binary / FaaS-style | Java SDK; no dedicated Kotlin SDK |
| [LittleHorse](https://github.com/littlehorse-enterprises/littlehorse) | 402 | JVM orchestration engine; 2026 push: "Business-as-Code", AI agents | via Java SDK |
| TS/Go world: Inngest, Trigger.dev, Upstash Workflow, Hatchet | — | hot segment, not JVM | — |

### Kotlin-native slot: empty

No suspend-first durable execution library exists (no KMP, no coroutine-aware step semantics anywhere). Coroutine integration in existing tools is workaround-level. The pattern itself is well documented: [InfoQ: durable workflows on Postgres](https://www.infoq.com/articles/durable-workflows-postgres), [Gunnar Morling: durable execution engine on SQLite](https://www.morling.dev/blog/building-durable-execution-engine-with-sqlite), [microsoft/pg_durable](https://github.com/microsoft/pg_durable).

### Risks & window

- DBOS could ship a Kotlin module for its Java SDK (precedent: Temporal's `temporal-kotlin`). Realistic visibility window: ~12–18 months.
- Positioning must be **coroutine-native, embedded, Ktor-first** — not "another job queue" and not competing with Temporal on features.
