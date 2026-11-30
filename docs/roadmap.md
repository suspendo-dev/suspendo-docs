# Roadmap

Code: [suspendo-dev/suspendo](https://github.com/suspendo-dev/suspendo) ·
Examples: [suspendo-dev/examples](https://github.com/suspendo-dev/examples) ·
Per-release changes: [CHANGELOG.md](https://github.com/suspendo-dev/suspendo/blob/main/CHANGELOG.md)

## M0 — research & design (done)

- [x] Niche selection and landscape review ([landscape.md](landscape.md), verified 2026-11-28)
- [x] Naming: **Suspendo** — collision-checked on GitHub + Maven Central
- [x] Core design bets ([design-notes.md](design-notes.md))

## M1 — minimal durable core (done, released in 0.1.0)

- [x] Gradle multi-module skeleton (`suspendo-core`, `suspendo-postgres`, `suspendo-ktor`, `suspendo-test`)
- [x] Core types: `WorkflowId`, `StepStatus`, journal protocol interface
- [x] Step engine: completed-step lookup → skip / execute → journal (D2)
- [x] Postgres journal: schema + transactional step completion (D3)
- [x] Recovery: lease-based adoption of orphaned runs (D5)
- [x] Retries with backoff per step
- [x] Durable sleep (`delayUntil`) with timer poller (D4)
- [x] Ktor plugin: start/stop workers, drain-aware shutdown (D6)
- [x] Testkit: virtual time, crash injection (kill a worker mid-workflow in tests)
- [x] Example app: order workflow with a real Postgres (docker-compose) — [examples/ktor-postgres](https://github.com/suspendo-dev/examples/tree/main/ktor-postgres)

## M2 — operability (done, released in 0.1.0)

- [x] Micrometer gauges (active / in-flight / failed workflows)
- [x] Admin endpoints: list runs, retry/kill a workflow
  - [x] read-only run listing over HTTP — ktor plugin `admin { }` block (issue #28)
  - [x] retry/kill a workflow — admin write ops over lease primitives (#32)
- [x] Documentation site + getting-started guide
- [x] Benchmark: journal throughput per step ([results](benchmarks.md), [#38](https://github.com/suspendo-dev/suspendo/issues/38) — JMH module landed via [#39](https://github.com/suspendo-dev/suspendo/pull/39))
- [x] SQLite journal for tests and small deployments ([#25](https://github.com/suspendo-dev/suspendo/issues/25))

## M3 — robustness & reach (in progress)

Mirrors the [M3 milestone](https://github.com/suspendo-dev/suspendo/milestone/3)'s issues.

Core robustness:

- [ ] Cancellation semantics — D9 decision on design-notes open question 2 ([#45](https://github.com/suspendo-dev/suspendo/issues/45))
- [ ] Per-step execution timeout — overruns fail the step retryably ([#46](https://github.com/suspendo-dev/suspendo/issues/46))
- [ ] Timer contract extraction + payload contract decision, #34 follow-up ([#47](https://github.com/suspendo-dev/suspendo/issues/47))

Design docs (differentiation bets):

- [ ] Exactly-once side effects — design doc ([#48](https://github.com/suspendo-dev/suspendo/issues/48))
- [ ] Workflow versioning strategy — design doc ([#49](https://github.com/suspendo-dev/suspendo/issues/49))

Reach:

- [ ] Spring health indicator — Boot `HealthIndicator` + plain-Spring bean ([#50](https://github.com/suspendo-dev/suspendo/issues/50))
- [ ] spring-postgres example ([#51](https://github.com/suspendo-dev/suspendo/issues/51))
- [ ] sqlite-quickstart example — try it in 3 minutes ([#52](https://github.com/suspendo-dev/suspendo/issues/52))
- [ ] README polish on the main repo — badges, benchmark table, positioning ([#53](https://github.com/suspendo-dev/suspendo/issues/53))
- [ ] Announcement post draft — Show HN / r/Kotlin (draft only) ([#54](https://github.com/suspendo-dev/suspendo/issues/54))

Infra & docs:

- [ ] Version → 0.2.0-SNAPSHOT + CHANGELOG `Unreleased` template ([#41](https://github.com/suspendo-dev/suspendo/issues/41))
- [ ] GitHub Release for v0.1.0 — notes from the CHANGELOG ([#42](https://github.com/suspendo-dev/suspendo/issues/42))
- [ ] Examples repo CI — smoke build on PR/push ([#43](https://github.com/suspendo-dev/suspendo/issues/43))
- [ ] Dokka API reference in docs deploy ([#55](https://github.com/suspendo-dev/suspendo/issues/55))
- [ ] JaCoCo floor 0.70 → 0.75–0.80 ([#56](https://github.com/suspendo-dev/suspendo/issues/56))

## Beyond M3 (not scheduled)

Evaluation tracks dropped from the milestone slicing — no issues filed yet:

- Strict mode / deterministic replay investigation (codegen or compiler plugin)
- KMP evaluation (native workers)
