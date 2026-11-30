# Roadmap

## M0 — research & design (done)

- [x] Niche selection and landscape review ([landscape.md](landscape.md), verified 2026-11-28)
- [x] Naming: **Suspendo** — collision-checked on GitHub + Maven Central
- [x] Core design bets ([design-notes.md](design-notes.md))

## M1 — minimal durable core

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

## M2 — operability

- [x] Micrometer gauges (active / in-flight / failed workflows)
- [ ] Admin endpoints: list runs, retry/kill a workflow
  - [x] read-only run listing over HTTP — ktor plugin `admin { }` block (issue #28)
  - [x] retry/kill a workflow — admin write ops over lease primitives (#32)
- [x] Documentation site + getting-started guide
- [ ] Benchmark: journal throughput per step ([results](benchmarks.md), [#38](https://github.com/suspendo-dev/suspendo/issues/38))

## M3 — reach

- [ ] Strict mode / deterministic replay investigation (codegen or compiler plugin)
- [x] SQLite journal for tests and small deployments (landed in M2 via issue [#25](https://github.com/suspendo-dev/suspendo/issues/25))
- [ ] KMP evaluation (native workers)
