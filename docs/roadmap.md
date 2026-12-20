# Roadmap

Code: [suspendo-dev/suspendo](https://github.com/suspendo-dev/suspendo) ·
Examples: [suspendo-dev/examples](https://github.com/suspendo-dev/examples) ·
Per-release changes: [CHANGELOG.md](https://github.com/suspendo-dev/suspendo/blob/main/CHANGELOG.md)

## M0 — research & design (done)

- [x] Niche selection and landscape review ([comparison.md](comparison.md#market-landscape), verified 2026-11-28)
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
  - [x] web console over the same capabilities — decided as [D25](design-notes.md#core-bets) and **ships on the 0.12.0 train** ([milestone #18](https://github.com/suspendo-dev/suspendo/milestone/18)): the opt-in `suspendo-console` Ktor plugin — server-rendered HTML, no JavaScript, bring-your-own-auth — landed in slices [#297](https://github.com/suspendo-dev/suspendo/issues/297) skeleton (PR [#315](https://github.com/suspendo-dev/suspendo/pull/315)), [#298](https://github.com/suspendo-dev/suspendo/issues/298) runs list + run detail (PR [#318](https://github.com/suspendo-dev/suspendo/pull/318)), [#299](https://github.com/suspendo-dev/suspendo/issues/299) run actions + typed peek (PR [#320](https://github.com/suspendo-dev/suspendo/pull/320)), [#300](https://github.com/suspendo-dev/suspendo/issues/300) queues (PR [#316](https://github.com/suspendo-dev/suspendo/pull/316)), [#301](https://github.com/suspendo-dev/suspendo/issues/301) schedules (PR [#317](https://github.com/suspendo-dev/suspendo/pull/317)), [#302](https://github.com/suspendo-dev/suspendo/issues/302) side effects (PR [#319](https://github.com/suspendo-dev/suspendo/pull/319)), and [#303](https://github.com/suspendo-dev/suspendo/issues/303) retention + metrics (PR [#321](https://github.com/suspendo-dev/suspendo/pull/321)); the docs sweep is [#304](https://github.com/suspendo-dev/suspendo/issues/304) ([web console](console.md))
- [x] Documentation site + getting-started guide
- [x] Benchmark: journal throughput per step ([results](benchmarks.md), [#38](https://github.com/suspendo-dev/suspendo/issues/38) — JMH module landed via [#39](https://github.com/suspendo-dev/suspendo/pull/39))
- [x] SQLite journal for tests and small deployments ([#25](https://github.com/suspendo-dev/suspendo/issues/25))

## M3 — robustness & reach (done, released in 0.2.0)

Mirrors the [M3 milestone](https://github.com/suspendo-dev/suspendo/milestone/3)'s issues.

Core robustness:

- [x] Cancellation semantics — D9 decision on design-notes open question 2 ([#45](https://github.com/suspendo-dev/suspendo/issues/45), [design notes](design-notes.md))
- [x] Per-step execution timeout — overruns fail the step retryably ([#46](https://github.com/suspendo-dev/suspendo/issues/46), PR [#61](https://github.com/suspendo-dev/suspendo/pull/61), [design notes](design-notes.md))
- [x] Deleted step + in-flight run → infinite re-claim loop — minimal workflow run-header pulled forward ([#60](https://github.com/suspendo-dev/suspendo/issues/60), PR [#62](https://github.com/suspendo-dev/suspendo/pull/62))
- [x] Timer contract extraction + payload contract decision, #34 follow-up ([#47](https://github.com/suspendo-dev/suspendo/issues/47), PR [#71](https://github.com/suspendo-dev/suspendo/pull/71), [D13](design-notes.md) — shared `AbstractTimerJournalContract` + semantic JSON equality; jsonb byte-format is backend-defined)

Design docs (differentiation bets):

- [x] Exactly-once side effects — design proposal (D12) ([#48](https://github.com/suspendo-dev/suspendo/issues/48), [D12](side-effects.md))
- [x] Workflow versioning strategy — design proposal (D10) ([#49](https://github.com/suspendo-dev/suspendo/issues/49), [versioning](workflow-versioning.md) — decided as D10 v2 and **shipped on the 0.11.0 train** ([milestone #16](https://github.com/suspendo-dev/suspendo/milestone/16), issues [#267](https://github.com/suspendo-dev/suspendo/issues/267)/[#268](https://github.com/suspendo-dev/suspendo/issues/268)/[#269](https://github.com/suspendo-dev/suspendo/issues/269)/[#270](https://github.com/suspendo-dev/suspendo/issues/270)): the per-step schema hash recorded on every completion, the replay-time `SchemaMismatchPolicy` check (`WARN_AND_CONTINUE` default / `FAIL_FAST` / `IGNORE`), the `version` knob on the typed step overloads, the `suspendo.step.schema.mismatch` counter, and the V12 migration; version routing stays deferred beyond 0.x)

Reach:

- [x] Spring health indicator — Boot `HealthIndicator` + plain-Spring bean ([#50](https://github.com/suspendo-dev/suspendo/issues/50), PR [#63](https://github.com/suspendo-dev/suspendo/pull/63))
- [x] spring-postgres example ([#51](https://github.com/suspendo-dev/suspendo/issues/51), examples PR [#8](https://github.com/suspendo-dev/examples/pull/8) — [spring-postgres](https://github.com/suspendo-dev/examples/tree/main/spring-postgres))
- [x] sqlite-quickstart example — try it in 3 minutes ([#52](https://github.com/suspendo-dev/suspendo/issues/52), examples PR [#7](https://github.com/suspendo-dev/examples/pull/7))
- [x] README polish on the main repo — badges, benchmark table, positioning ([#53](https://github.com/suspendo-dev/suspendo/issues/53), PR [#57](https://github.com/suspendo-dev/suspendo/pull/57))
- [x] Announcement post draft — Show HN / r/Kotlin (draft only, excluded from the site build; owner reviews and publishes) ([#54](https://github.com/suspendo-dev/suspendo/issues/54), [announcement.md](announcement.md))

Infra & docs:

- [x] Version → 0.2.0-SNAPSHOT + CHANGELOG `Unreleased` template ([#41](https://github.com/suspendo-dev/suspendo/issues/41), PR [#58](https://github.com/suspendo-dev/suspendo/pull/58))
- [x] GitHub Release for v0.1.0 — notes from the CHANGELOG ([#42](https://github.com/suspendo-dev/suspendo/issues/42))
- [x] Examples repo CI — smoke build on PR/push ([#43](https://github.com/suspendo-dev/suspendo/issues/43), examples PR [#6](https://github.com/suspendo-dev/examples/pull/6))
- [x] JaCoCo floor 0.70 → 0.80 ([#56](https://github.com/suspendo-dev/suspendo/issues/56), PR [#59](https://github.com/suspendo-dev/suspendo/pull/59))
- [x] Dokka API reference in docs deploy ([#55](https://github.com/suspendo-dev/suspendo/issues/55), PRs [#64](https://github.com/suspendo-dev/suspendo/pull/64) + docs [#32](https://github.com/suspendo-dev/suspendo-docs/pull/32) — live at /api/)
- [x] suspendo-micrometer stabilized + published as the 7th artifact ([#66](https://github.com/suspendo-dev/suspendo/issues/66), PR [#72](https://github.com/suspendo-dev/suspendo/pull/72))
- [x] 0.2.0 release train — CHANGELOG flip, tag `v0.2.0`, repo1 verified (all 7 artifacts), [GitHub Release](https://github.com/suspendo-dev/suspendo/releases/tag/v0.2.0) ([#69](https://github.com/suspendo-dev/suspendo/issues/69))

## M4 — expressiveness & control (done, released in 0.3.0)

Mirrors the [M4 milestone](https://github.com/suspendo-dev/suspendo/milestone/4)'s issues.

- [x] Scheduled workflows design — D16 decision ([#75](https://github.com/suspendo-dev/suspendo/issues/75), [design notes](design-notes.md) — code-declared schedules reconciled at startup, SKIP overlap, SKIP_MISSED default)
- [x] Signals / external events design — D17 decision ([#76](https://github.com/suspendo-dev/suspendo/issues/76), [design notes](design-notes.md) — yield-model `awaitSignal`, producer `sendSignal`, FIFO-per-workflow)
- [x] Exactly-once side effects implementation per D12 ([#77](https://github.com/suspendo-dev/suspendo/issues/77), PR [#85](https://github.com/suspendo-dev/suspendo/pull/85) — `WorkflowContext.sideEffect` with write-ahead intent, fail-closed `SideEffectOutcomeUnknownException` default, opt-in `IDEMPOTENT_RETRY`, `SideEffectJournal` in Postgres (V2)/SQLite/testkit)
- [x] suspendo-detekt Tier-1 rule — flag non-deterministic calls in workflow bodies ([#78](https://github.com/suspendo-dev/suspendo/issues/78), PR [#84](https://github.com/suspendo-dev/suspendo/pull/84) — 8th published artifact, rule set `suspendo`, `NonDeterministicCallInWorkflow`)
- [x] Comparison page — Suspendo vs DBOS vs Temporal for Kotlin developers ([#79](https://github.com/suspendo-dev/suspendo/issues/79), [comparison](comparison.md))
- [x] Scheduled workflows engine slice per D16 ([#80](https://github.com/suspendo-dev/suspendo/issues/80), PR [#86](https://github.com/suspendo-dev/suspendo/pull/86) — `ScheduleJournal` + `applySchedules` startup reconcile, V3 migration, `FOR UPDATE SKIP LOCKED` exactly-once fire, SKIP/ALLOW overlap, SkipMissed/FireOnceLatest)
- [x] Signals engine slice per D17 ([#81](https://github.com/suspendo-dev/suspendo/issues/81), PR [#87](https://github.com/suspendo-dev/suspendo/pull/87) — sealed `YieldReason`, `awaitSignal`/`awaitSignalOrNull` yield model, `sendSignal` with `SendSignalResult`, V4 migration, FIFO-per-(workflow, signal), idempotency dedup, PENDING early signals, journaled TIMED_OUT)
- [x] Ktor/Spring/admin wiring + docs pages for schedules and signals ([#82](https://github.com/suspendo-dev/suspendo/issues/82), PR [#88](https://github.com/suspendo-dev/suspendo/pull/88) — Ktor `schedules { }`/`signals { }` blocks, Spring poller autoconfiguration with scan-interval properties, admin schedule list/pause/resume, [scheduled-workflows](scheduled-workflows.md) + [signals](signals.md) guides)
- [x] Approval-gate example — human-in-the-loop via signals ([#83](https://github.com/suspendo-dev/suspendo/issues/83), examples PR [#11](https://github.com/suspendo-dev/examples/pull/11) — [approval-gate](https://github.com/suspendo-dev/examples/tree/main/approval-gate): kill mid-await → restart → still WAITING → approve → COMPLETED, live-verified)
- [x] 0.3.0 release train — CHANGELOG flip, tag `v0.3.0`, repo1 verified (all 8 artifacts incl. `suspendo-detekt`), [GitHub Release](https://github.com/suspendo-dev/suspendo/releases/tag/v0.3.0)

## M5 — durable queues & resolution ops (done, released in 0.4.0)

Mirrors the [M5 milestone](https://github.com/suspendo-dev/suspendo/milestone/5)'s issues.

- [x] Durable queues design — D18 decision ([#91](https://github.com/suspendo-dev/suspendo/issues/91), [design notes](design-notes.md) — `QueueJournal` + `enqueue`/`QueueSpec` consumer workflows, per-queue `maxConcurrency` lease gate, FIFO SKIP LOCKED, backpressure at dispatch)
- [x] D12 follow-up — side-effect resolution ops (admin + gauge + `maxKeyAge`) ([#92](https://github.com/suspendo-dev/suspendo/issues/92), PR [#95](https://github.com/suspendo-dev/suspendo/pull/95) — `SideEffectResolutionOps` (resolve-complete/fail/allow-retry with lease guards), admin unknown-outcome list + resolve routes, `suspendo.sideeffects.unknown` gauge, `maxKeyAge` fail-fast guardrail)
- [x] D16 follow-up — schedule backfill + admin trigger-on-demand ([#93](https://github.com/suspendo-dev/suspendo/issues/93), PR [#96](https://github.com/suspendo-dev/suspendo/pull/96) — bounded `backfillSchedule` windows, admin `POST .../schedules/{scheduleId}/trigger`)
- [x] Announcement draft refresh — 0.3.0 features (draft only, owner publishes) ([#94](https://github.com/suspendo-dev/suspendo/issues/94), [announcement.md](announcement.md))

## M6 — durable queues (done, released in 0.4.0)

Mirrors the [M6 milestone](https://github.com/suspendo-dev/suspendo/milestone/6)'s issues.

- [x] Queues engine slice per D18 ([#97](https://github.com/suspendo-dev/suspendo/issues/97), PR [#99](https://github.com/suspendo-dev/suspendo/pull/99) — `QueueJournal` + V5 migration, `Suspendo.enqueue` with dedup, `QueueSpec` consumers on `QueuePoller`, deterministic `queue:<queueName>:<itemId>` workflow ids, per-queue `maxConcurrency` lease gate, FIFO SKIP LOCKED)
- [x] Ktor/Spring wiring + docs page for queues ([#100](https://github.com/suspendo-dev/suspendo/issues/100), PR [#102](https://github.com/suspendo-dev/suspendo/pull/102) — Ktor `queues { }` block (fail-fast, drain-aware), Spring `SuspendoQueueSpecs` autoconfiguration with scan/lease properties, admin surface unchanged, [queues](queues.md) guide)
- [x] Queue-worker example — enqueue from one service, consume durably in another ([#101](https://github.com/suspendo-dev/suspendo/issues/101), examples PR [#14](https://github.com/suspendo-dev/examples/pull/14) — [queue-worker](https://github.com/suspendo-dev/examples/tree/main/queue-worker): kill mid-job → restart → exactly-once completion + FIFO drain, dedup re-enqueue, live-verified)
- [x] 0.4.0 release train — CHANGELOG flip, tag `v0.4.0`, repo1 verified (all 8 artifacts), [GitHub Release](https://github.com/suspendo-dev/suspendo/releases/tag/v0.4.0); first MIT-licensed release

## M7 — updates & queue polish (done, released in 0.5.0)

Mirrors the [M7 milestone](https://github.com/suspendo-dev/suspendo/milestone/7)'s issues.

- [x] Updates-with-result design — D19 decision ([#105](https://github.com/suspendo-dev/suspendo/issues/105), [design notes](design-notes.md) — GO on a first-class update primitive over D17: `awaitUpdate`/`replyUpdate` + `sendUpdate` with a polled durable reply, V7 migration on the signal tables (V6 went to the queue failure policy); caller-side yield rejected; the two items deferred past 0.x — update-with-start and the read-only query API — decided as [D24](design-notes.md#core-bets) and **shipped on the 0.12.0 train** ([milestone #17](https://github.com/suspendo-dev/suspendo/milestone/17), issues [#277](https://github.com/suspendo-dev/suspendo/issues/277)/[#278](https://github.com/suspendo-dev/suspendo/issues/278)/[#279](https://github.com/suspendo-dev/suspendo/issues/279)): the read-only `RunQuery` capability — one typed per-run snapshot (`Suspendo.queryRun`: header, payload-less step rows, pending timers, open waits) plus a typed step-result read (`Suspendo.readStepResult<T>`), never touching the run header so dashboard polls cannot reset the retention clock — with the `GET {basePath}/runs/{workflowId}/snapshot` admin route, and `Suspendo.sendUpdateWithStart` with its four-outcome `SendUpdateWithStartResult` (`Started`/`Buffered`/`Duplicate`/`WorkflowAlreadyTerminal` — an update never restarts a finished run; reopen stays `AdminWriteOps.retry`); no new journal table, no migration)
- [x] Queue failure policy + `enqueueAndAwait` ([#106](https://github.com/suspendo-dev/suspendo/issues/106), PR [#110](https://github.com/suspendo-dev/suspendo/pull/110) — per-queue `maxFailures` retry cap → terminal DEAD state (attempt counter on the item row, workflow id unchanged so retries resume the journaled workflow), V6 migration; `enqueueAndAwait` split to [#108](https://github.com/suspendo-dev/suspendo/issues/108) and shipped via PR [#111](https://github.com/suspendo-dev/suspendo/pull/111) — caller polls item state, typed `QueueItemFailedException`/timeout outcomes)
- [x] Announcement draft refresh — 0.4.0 queues + MIT (draft only, owner publishes) ([#107](https://github.com/suspendo-dev/suspendo/issues/107), [announcement.md](announcement.md))

## M8 — updates-with-result (done, released in 0.5.0)

Mirrors the [M8 milestone](https://github.com/suspendo-dev/suspendo/milestone/8)'s issues.

- [x] Updates engine slice per D19 ([#112](https://github.com/suspendo-dev/suspendo/issues/112), PR [#113](https://github.com/suspendo-dev/suspendo/pull/113) — `UpdateJournal` + V7 migration (reply columns on `suspendo_signal_waits`, `expires_at` on `suspendo_signals`), `awaitUpdate`/`replyUpdate` workflow-side, `sendUpdate` + `UpdateHandle.reply` polling producer-side, all five D19 hard parts tested with a real-Postgres e2e)
- [x] Updates docs page + Ktor/Spring wiring notes ([#114](https://github.com/suspendo-dev/suspendo/issues/114), [updates](updates.md) — no new poller wiring needed: `SignalPoller` already wakes update waits)
- [x] Update round-trip example — sendUpdate from HTTP, awaitUpdate in the workflow ([#115](https://github.com/suspendo-dev/suspendo/issues/115), examples PR [#16](https://github.com/suspendo-dev/examples/pull/16) — [update-roundtrip](https://github.com/suspendo-dev/examples/tree/main/update-roundtrip): question → pause → answer → both caller handle and workflow complete, kill mid-await → restart → still waiting, deadline → reject, live-verified)
- [x] 0.5.0 release train — CHANGELOG flip, tag `v0.5.0`, repo1 verified (all 8 artifacts), [GitHub Release](https://github.com/suspendo-dev/suspendo/releases/tag/v0.5.0); carries the queue failure policy, `enqueueAndAwait`, and updates-with-result (two additive migrations, V6 + V7)

## M9 — retention, queue ops & reach (done, released in 0.6.0)

Mirrors the [M9 milestone](https://github.com/suspendo-dev/suspendo/milestone/9)'s issues.

Retention — the library never deleted anything before M9; D20 settled the design, the engine runs on all three backends, the operator surface is wired, and the run-start hardening shipped:

- [x] D20 — journal retention & pruning design decision ([#118](https://github.com/suspendo-dev/suspendo/issues/118), [design notes](design-notes.md) — GO on an opt-in `RetentionOps` capability: terminal runs past a backend-clock cutoff pruned children-first in bounded per-run transactions (retry-vs-prune race settled by the in-transaction terminal re-check; pollers get typed pruned-row outcomes; V8 adds two indexes); never live runs, unknown-outcome side-effect intents, or schedules)
- [x] Retention engine slice per D20 ([#119](https://github.com/suspendo-dev/suspendo/issues/119), PR [#137](https://github.com/suspendo-dev/suspendo/pull/137) — `RetentionOps` with a dry-run count and a bounded prune, `Suspendo.prune` / `Suspendo.countPrunable`, V8 migration, Postgres and testkit implementations pinned by the shared contract incl. a real-Postgres retry-vs-prune race test; `QueueItemPrunedException` for a producer awaiting a pruned item. Split under the sizing rule into [#138](https://github.com/suspendo-dev/suspendo/issues/138) and [#139](https://github.com/suspendo-dev/suspendo/issues/139))
- [x] Retention wiring ([#120](https://github.com/suspendo-dev/suspendo/issues/120), PRs [#147](https://github.com/suspendo-dev/suspendo/pull/147) + [#148](https://github.com/suspendo-dev/suspendo/pull/148) — Ktor `retention { }` block with a drain-aware scheduled prune loop (bounded batches per tick, failing prune isolated, cancelled before worker drain), `GET /retention/count` (dry run) and `POST /retention/prune` admin routes, the Spring `SuspendoRetentionPruner` with `suspendo.retention.*` properties (default off), and the `suspendo.retention.prunable` gauge + table-tagged `suspendo.retention.pruned` counter; split under the sizing rule)
- [x] Retention guide ([#121](https://github.com/suspendo-dev/suspendo/issues/121), [retention.md](retention.md), docs PR [#78](https://github.com/suspendo-dev/suspendo-docs/pull/78) — what is pruned and what never is, the backend-clock cutoff, dry run + batch loop + scheduled prunes (Ktor / Spring Boot) + admin routes + retention meters, typed outcomes for callers polling a pruned row, the guarded replay start, the operator checklist, V8 migration notes; written after #140's fix landed so it documents the final semantics)
- [x] `RetentionOps` on SQLite + the contract on a third backend ([#138](https://github.com/suspendo-dev/suspendo/issues/138), PR [#146](https://github.com/suspendo-dev/suspendo/pull/146) — the same per-run transaction order and re-check guard as Postgres, cutoff judged by the journal's injected clock, the two D20 indexes added in place on open; the shared retention contract now runs on all three backends)
- [x] Update-side poller contract ([#139](https://github.com/suspendo-dev/suspendo/issues/139), PR [#144](https://github.com/suspendo-dev/suspendo/pull/144) — `lookupUpdateReply` widened to sealed `UpdateReplyLookup` (`Awaiting` / `Replied` / `Missing`); `UpdateHandle.reply` raises `UpdateReplyPrunedException` on `Missing` instead of spinning to its timeout; `null` stays timeout-only)
- [x] Serialize run start with prune ([#140](https://github.com/suspendo-dev/suspendo/issues/140), PRs [#143](https://github.com/suspendo-dev/suspendo/pull/143) reproduction + [#150](https://github.com/suspendo-dev/suspendo/pull/150) fix — the reproduction proved a replay of a terminal id parked between its lock-free reads and its first write loses its history to a prune, and the next replay re-executed completed steps; per the D20 decision (**guarded replay start**) every journaled access before the run's first write is preceded by `Journal.touchWorkflowHeader`, a pruned-mid-replay invocation aborts with `WorkflowHistoryPrunedException` before writing, host-side finalization goes through the same guard (`WorkflowContext.finalizeRun`), and `markRunning` upserts the `RUNNING` header on every backend; pinned by the run-start-vs-prune contract and the flipped reproduction — the SQLite wiring shipped inside [#150](https://github.com/suspendo-dev/suspendo/pull/150) itself, closing [#149](https://github.com/suspendo-dev/suspendo/issues/149))

Queue operator story — a `DEAD` item had no way back, and queues had no metrics or admin surface:

- [x] Queue operator ops — requeue `DEAD` / `FAILED` items + bounded item counts ([#122](https://github.com/suspendo-dev/suspendo/issues/122), PR [#130](https://github.com/suspendo-dev/suspendo/pull/130) — `QueueJournal.requeueItem` (`REQUEUED` / `NOT_FOUND` / `NOT_TERMINAL`) puts a terminal item back to `PENDING` at the FIFO tail with a fresh failure budget under the unchanged deterministic id, so the next claim resumes its journaled workflow; `countQueueItems` for bounded counts; pinned by the queue contract on all backends and three real-Postgres end-to-end tests)
- [x] Queue gauges — depth and dead-letter count per queue ([#123](https://github.com/suspendo-dev/suspendo/issues/123), PR [#134](https://github.com/suspendo-dev/suspendo/pull/134) — `suspendo.queue.depth` / `suspendo.queue.dead` tagged by the registered `QueueSpec`s only, bound through the existing Ktor `metrics { }` and Spring Boot `suspendo.metrics.enabled` opt-ins)
- [x] Queue admin routes — list queues and items, requeue, dead-letter ([#124](https://github.com/suspendo-dev/suspendo/issues/124), PR [#135](https://github.com/suspendo-dev/suspendo/pull/135) — `GET {basePath}/queues`, `GET …/queues/{queueName}/items`, `POST …/requeue`, `POST …/dead-letter` under the `admin { }` block)
- [x] Bound item listings in the database ([#136](https://github.com/suspendo-dev/suspendo/issues/136), PR [#145](https://github.com/suspendo-dev/suspendo/pull/145) — found in review of #135: the items route limited the response but not the query; `listQueueItems` gains an optional backend-applied `limit` (default `null` = unchanged; non-positive fails fast), the route passes its resolved limit down instead of `take()`; `ORDER BY item_id ASC` stated in every listing statement, contract-pinned on all backends, EXPLAIN-captured on 200k rows)

Reach:

- [x] Publish `suspendo-test` as the 9th Maven Central artifact ([#125](https://github.com/suspendo-dev/suspendo/issues/125), PR [#132](https://github.com/suspendo-dev/suspendo/pull/132) — the testkit joins `publishedModules` with compile-scope Kotest bases and runtime-only internals, proven with a throwaway consumer; it reaches Maven Central with the 0.6.0 release)
- [x] Announcement draft refresh — 0.5.0 ([#126](https://github.com/suspendo-dev/suspendo/issues/126), [announcement.md](announcement.md) — draft only, owner publishes; leads with the queue-worker crash story plus the update round-trip)
- [x] 0.6.0 release train — release PR [#153](https://github.com/suspendo-dev/suspendo/pull/153) (CHANGELOG flip + version + README), tag `v0.6.0` on 397195b, release run green on the first attempt, repo1 verified (**9 artifacts** with jars and signatures — `suspendo-test` joins, MIT POMs), [GitHub Release](https://github.com/suspendo-dev/suspendo/releases/tag/v0.6.0), the next-cycle PR, the examples pin flip, and the docs sweep; the first release carrying retention (with the guarded replay start), the queue operator surface, and the testkit

## M10 — outbound workflow events (done, released in 0.7.0)

Mirrors the [M10 milestone](https://github.com/suspendo-dev/suspendo/milestone/10)'s issues.

- [x] D21 — outbound workflow events design decision ([#156](https://github.com/suspendo-dev/suspendo/issues/156), docs PR [#82](https://github.com/suspendo-dev/suspendo-docs/pull/82), [design notes](design-notes.md#core-bets) — GO on an additive opt-in `EventJournal` capability: `WorkflowContext.publishEvent` journaled as a latest-write-wins upsert per `(workflowId, eventName)` (replay-safe by the PK upsert; guarded replay start applies), one additive `suspendo_workflow_events` table (V9; SQLite in place, testkit included), caller-side `Suspendo.pollEvent` as a plain poll with an `after` change-detection bookmark; events are run history — pruned with the run via D20's children list — and a publish always commits before finalization, so a caller reading a terminal header sees the last value)
- [x] Events engine slice ([#157](https://github.com/suspendo-dev/suspendo/issues/157), PR [#158](https://github.com/suspendo-dev/suspendo/pull/158) — `EventJournal` on Postgres + testkit, `publishEvent` admitted through the guarded replay start, `pollEvent` + the `after` bookmark, V9 migration, `WorkflowHistoryPrunedException` interplay, `PruneResult.eventsDeleted`; SQLite split to [#159](https://github.com/suspendo-dev/suspendo/issues/159))
- [x] `EventJournal` on SQLite ([#159](https://github.com/suspendo-dev/suspendo/issues/159), PR [#160](https://github.com/suspendo-dev/suspendo/pull/160) — LWW upsert + `after` poll on the journal's injected clock, in-place provisioning, the real `eventsDeleted` in the SQLite prune, the shared contract as the third backend; pre-existing journal files gain the table on open)
- [x] Outbound events guide ([#161](https://github.com/suspendo-dev/suspendo/issues/161), [events.md](events.md), docs PR [#84](https://github.com/suspendo-dev/suspendo-docs/pull/84) — the three outbound stories compared against `enqueueAndAwait` and `UpdateHandle.reply`, `publishEvent`/`pollEvent` semantics (latest-write-wins, `after` bookmark, the honest `null`), a progress-reporting example, V9 on Postgres and SQLite in-place provisioning, retention, and the not-a-message-bus exclusions)
- [x] Events example ([#162](https://github.com/suspendo-dev/suspendo/issues/162), examples PR [#19](https://github.com/suspendo-dev/examples/pull/19) — [events-pipeline](https://github.com/suspendo-dev/examples/tree/main/events-pipeline): a document workflow publishing `progress` per stage plus a `result-url` event, HTTP progress/result polls, live-verified kill-mid-run → restart → resumed run re-publishes under the same id; pinned to `0.7.0-SNAPSHOT` Maven-Local coordinates — the events API landed after the v0.6.0 tag — with the pin flip at this release)
- [x] 0.7.0 release train — release PR [#163](https://github.com/suspendo-dev/suspendo/pull/163) (CHANGELOG + version + README), tag `v0.7.0` on c8b974b, release run green on the first attempt, repo1 verified (9 artifacts), the [GitHub Release](https://github.com/suspendo-dev/suspendo/releases/tag/v0.7.0), the next-cycle PR, and the `events-pipeline` pin flip (`0.7.0-SNAPSHOT` → released coordinates, examples PR [#20](https://github.com/suspendo-dev/examples/pull/20))

## M11 — queue controls (done, released in 0.8.0)

Mirrors the [M11 milestone](https://github.com/suspendo-dev/suspendo/milestone/11)'s issues.

- [x] D22 — queue controls design decision ([#166](https://github.com/suspendo-dev/suspendo/issues/166), docs PR [#88](https://github.com/suspendo-dev/suspendo-docs/pull/88), [design notes](design-notes.md) — GO on all three D18 deferrals as opt-in knobs judged by the backend clock: producer-side `priority` (higher wins; all-`0` rows keep the exact #136 claim order; survives retry and requeue) and `maxDepth` (`PENDING`-only count, advisory-locked atomic check-then-insert, typed `EnqueueResult.Refused`) on the enqueue calls, dispatch-side `maxLaunchesPerSecond` on `QueueSpec` (DB-clock trailing-window count on `claimed_at`, global across workers on one journal, survives restarts), V10 columns + index swap on `suspendo_queue_items`; strict priority starvation and window-edge bursts documented, weighted lanes deferred)
- [x] Queue controls engine slice per D22 ([#167](https://github.com/suspendo-dev/suspendo/issues/167), PR [#168](https://github.com/suspendo-dev/suspendo/pull/168) — V10 migration (the two columns + the claim-index swap), `QueueItemRefusedException` for `enqueueAndAwait`, priority surviving retry and requeue, an 8-thread `maxDepth` boundary race test (1 `Accepted`, 7 honest `Refused`), all existing D18 contracts green unchanged; 801 tests green across the repo)
- [x] Queue controls wiring & admin surface — resolved by design: the hosts stay code-declared on `QueueSpec` (which now carries `maxLaunchesPerSecond`), so there is nothing new to wire; admin mutation of live-queue controls is deferred past 0.x (D22)
- [x] Queue controls guide update ([queues.md](queues.md), docs PR [#89](https://github.com/suspendo-dev/suspendo-docs/pull/89) — the "Queue controls" section with D22's honesty notes: strict-priority starvation, window-edge bursts, single-journal-database rate scope)
- [x] Queue controls example ([#169](https://github.com/suspendo-dev/suspendo/issues/169), examples PR [#21](https://github.com/suspendo-dev/examples/pull/21) — the queue-worker demo live-verified: a priority jump (enqueued last, claimed between two FIFO items), a bounded-depth refusal (`202` ×4 then `429` with `Refused(queueName=jobs, maxDepth=3, currentDepth=3)`), and a rate throttle (~1.2s spacing under a 1/s cap); crash story intact)
- [x] 0.8.0 release train — release PR [#170](https://github.com/suspendo-dev/suspendo/pull/170) (CHANGELOG with the whole milestone + the stated source break, version, README), tag `v0.8.0` on 1d0fcef, release run green on the first attempt, repo1 verified (9/9 artifacts), the [GitHub Release](https://github.com/suspendo-dev/suspendo/releases/tag/v0.8.0), the docs sweep docs PR [#91](https://github.com/suspendo-dev/suspendo-docs/pull/91) (coordinates, V10 added to the getting-started migration list, the M11 header → released), the examples pin flip examples PR [#22](https://github.com/suspendo-dev/examples/pull/22) (`queue-worker` from Maven-Local `0.8.0-SNAPSHOT` to released coordinates, `events-pipeline` 0.7.0 → 0.8.0), and the next-cycle PR [#171](https://github.com/suspendo-dev/suspendo/pull/171) (`0.9.0-SNAPSHOT` + fresh `Unreleased`)

## M12 — 0.8.1 correctness fixes (done, released in 0.8.1)

Mirrors the [M12 milestone](https://github.com/suspendo-dev/suspendo/milestone/12)'s issues.

Ten defects reproduced in the 2026-12-06 quality audit, each fixed with a failing-first regression test on every backend it touches — every fix carried its docs in the same change:

- [x] Payload round-trip on every Postgres payload column — the lossless raw wrapper + transaction-level retry, a D13 amendment ([#173](https://github.com/suspendo-dev/suspendo/issues/173)/[#191](https://github.com/suspendo-dev/suspendo/issues/191), PRs [#189](https://github.com/suspendo-dev/suspendo/pull/189)/[#194](https://github.com/suspendo-dev/suspendo/pull/194))
- [x] Poll-loop scan isolation — the shared `launchScanLoop` ([#174](https://github.com/suspendo-dev/suspendo/issues/174), PR [#190](https://github.com/suspendo-dev/suspendo/pull/190))
- [x] SQLite lease expiry ([#175](https://github.com/suspendo-dev/suspendo/issues/175), PR [#192](https://github.com/suspendo-dev/suspendo/pull/192))
- [x] SQLite terminal-run claim anti-join — the #60 twin ([#176](https://github.com/suspendo-dev/suspendo/issues/176), PR [#195](https://github.com/suspendo-dev/suspendo/pull/195))
- [x] `fail` never overwriting COMPLETED ([#177](https://github.com/suspendo-dev/suspendo/issues/177), PR [#193](https://github.com/suspendo-dev/suspendo/pull/193))
- [x] Backfill executing every claimed tick ([#178](https://github.com/suspendo-dev/suspendo/issues/178), PR [#197](https://github.com/suspendo-dev/suspendo/pull/197))
- [x] The heartbeat surviving a failed renewal ([#179](https://github.com/suspendo-dev/suspendo/issues/179), PR [#200](https://github.com/suspendo-dev/suspendo/pull/200))
- [x] A yielded adoption being a sleeping run ([#180](https://github.com/suspendo-dev/suspendo/issues/180), PR [#211](https://github.com/suspendo-dev/suspendo/pull/211))
- [x] The `workers` docs truth ([#181](https://github.com/suspendo-dev/suspendo/issues/181), PR [#198](https://github.com/suspendo-dev/suspendo/pull/198))
- [x] The retention events series ([#222](https://github.com/suspendo-dev/suspendo/issues/222), PR [#229](https://github.com/suspendo-dev/suspendo/pull/229))
- [x] 0.8.1 release train — release PR [#232](https://github.com/suspendo-dev/suspendo/pull/232) (CHANGELOG — the correctness release, version, README), tag `v0.8.1` on fd27857, the gated release run green (the heavy gate proved all floors honestly pass before the tag was cut), repo1 verified (9/9 artifacts), the [GitHub Release](https://github.com/suspendo-dev/suspendo/releases/tag/v0.8.1), the docs sweep docs PR [#104](https://github.com/suspendo-dev/suspendo-docs/pull/104) (coordinates across five pages; historical shipped-in mentions kept), the examples pin flip examples PR [#32](https://github.com/suspendo-dev/examples/pull/32) (`events-pipeline` + `queue-worker` → 0.8.1), and the next-cycle PR [#234](https://github.com/suspendo-dev/suspendo/pull/234) (`0.9.0-SNAPSHOT` + fresh `Unreleased`)

## M13 — honest pipeline & test strength (done)

Mirrors the [M13 milestone](https://github.com/suspendo-dev/suspendo/milestone/13)'s issues.

Docs pipeline:

- [x] PR build gate + nightly + per-ref concurrency + the API reference generated from the latest release tag (docs PRs [#92](https://github.com/suspendo-dev/suspendo-docs/pull/92)/[#96](https://github.com/suspendo-dev/suspendo-docs/pull/96)/[#100](https://github.com/suspendo-dev/suspendo-docs/pull/100)); the `build` check is required on docs main

Library:

- [x] Heavy checks nightly + as a release gate — JDK/OS matrix, per-module PIT timeouts and floors, flake repeater, action-pin audit; the gate blocks `publish` ([#196](https://github.com/suspendo-dev/suspendo/issues/196))
- [x] Mutation floors measured and re-measured with recorded reasoning — starter 62 ([#207](https://github.com/suspendo-dev/suspendo/issues/207)/[#208](https://github.com/suspendo-dev/suspendo/issues/208) — 6 real gaps killed, equivalents argued), postgres 63 → 65 ([#225](https://github.com/suspendo-dev/suspendo/issues/225)/[#228](https://github.com/suspendo-dev/suspendo/issues/228)/[#233](https://github.com/suspendo-dev/suspendo/issues/233) — the broken 5 s timeout fixed, ~315 survivors classified: 20 robust kills, the rest argued)
- [x] Coverage floor skips skeleton runs ([#213](https://github.com/suspendo-dev/suspendo/issues/213), PR [#224](https://github.com/suspendo-dev/suspendo/pull/224))
- [x] The Docker-less Postgres build demands Docker in CI ([#187](https://github.com/suspendo-dev/suspendo/issues/187)/[#206](https://github.com/suspendo-dev/suspendo/issues/206), PR [#212](https://github.com/suspendo-dev/suspendo/pull/212))
- [x] `Suspendo.VERSION` generated from the build ([#209](https://github.com/suspendo-dev/suspendo/issues/209), PR [#221](https://github.com/suspendo-dev/suspendo/pull/221))
- [x] Worker journal subclasses honoured ([#205](https://github.com/suspendo-dev/suspendo/issues/205), PR [#220](https://github.com/suspendo-dev/suspendo/pull/220))
- [x] JDK 25 entry excludes detekt — the in-process invoker cannot leave the daemon JVM (PR [#231](https://github.com/suspendo-dev/suspendo/pull/231))
- [x] detektTest wired for postgres (PR [#226](https://github.com/suspendo-dev/suspendo/pull/226))

Examples:

- [x] CI builds every example against its pin AND against library main — it caught two real drifts on day one — with a required `ci-ok` and a nightly (examples [#23](https://github.com/suspendo-dev/examples/issues/23))

Dependabot:

- [x] Patch-only for the library's Gradle dependencies; actions bumped by hand from release tags (Dependabot's first SHA-pin proposal was an untagged commit — docs PR [#95](https://github.com/suspendo-dev/suspendo-docs/pull/95) closed; the audit script `.github/scripts/action-pins.mjs` runs nightly)

## M14 — queue lifecycle & durable-wait ergonomics (done, released in 0.9.0)

Mirrors the [M14 milestone](https://github.com/suspendo-dev/suspendo/milestone/14)'s issues.

- [x] The queue terminal contract — the poller owns the run verdict at its invocation boundary (`markWorkflowCompleted`/`markWorkflowFailed` outside any journaled access, so every finished queue run is retention-prunable), a yielded handler parks its item via `QueueJournal.parkItem` on the separate `QueueSpec.yieldRetryDelay` cadence (slot freed, no attempt increment, no `maxFailures`), and admin `retry` requeues the derived originating item ([#216](https://github.com/suspendo-dev/suspendo/issues/216), PR [#240](https://github.com/suspendo-dev/suspendo/pull/240))
- [x] Stale-writer fencing — a monotone `fence` on the run header (V11 migration, SQLite in place) bumped by every admin write, anchored at an invocation's first touch, re-checked on every journaled step write, typed `WorkflowFenceChangedException`; `touchWorkflowHeader` widened to `WorkflowHeaderTouch?` — a Journal-interface source break called out in the release notes ([#223](https://github.com/suspendo-dev/suspendo/issues/223), PR [#241](https://github.com/suspendo-dev/suspendo/pull/241))
- [x] The fresh-path claim hole — the expired-lease adoption arm anti-joins terminal headers; the pending arm deliberately unguarded (a capped-retry item is PENDING under a FAILED header legitimately) ([#242](https://github.com/suspendo-dev/suspendo/issues/242), PR [#244](https://github.com/suspendo-dev/suspendo/pull/244))
- [x] The kill-park residual — the kill dead-letters the derived parked item inside its transaction; `retry` re-admits the DEAD item ([#245](https://github.com/suspendo-dev/suspendo/issues/245), PR [#248](https://github.com/suspendo-dev/suspendo/pull/248))
- [x] The six surviving medium findings from the 2026-12-06 audit — queue verdict guards, schedule verdict classification, SQLite provisioning atomicity, inner-`withTimeout` classification with the audit's direction corrected by probe evidence, `enqueueAndAwait` validation order, rerunnable V6/V7/V10 ([#243](https://github.com/suspendo-dev/suspendo/issues/243), PR [#246](https://github.com/suspendo-dev/suspendo/pull/246); two findings closed as no-longer-reproducing with EXPLAIN/migration evidence)
- [x] The docs-truth trio — the SQLite README's table list ([#230](https://github.com/suspendo-dev/suspendo/issues/230)), the Postgres README's apply instructions ([#238](https://github.com/suspendo-dev/suspendo/issues/238)), and the retention events series counter (PR [#229](https://github.com/suspendo-dev/suspendo/pull/229))
- [x] 0.9.0 release train — release PR [#251](https://github.com/suspendo-dev/suspendo/pull/251) merged (CHANGELOG — the queue-lifecycle release, with the `touchWorkflowHeader` source break called out, version, README), tag `v0.9.0` on 1cb5e54 cut, the gated release run green 17/17 ([run 49139890272](https://github.com/suspendo-dev/suspendo/actions/runs/49139890272)), the [GitHub Release](https://github.com/suspendo-dev/suspendo/releases/tag/v0.9.0) published

## Beyond M3 (not scheduled)

Recorded design bets — evaluated, not scheduled for implementation:

- Public API consistency — duration types and typed step results ([#131](https://github.com/suspendo-dev/suspendo/issues/131)): **shipped in 0.10.0** — [D23](design-notes.md) settled the design (compiler-probe-verified) and milestone #15 implemented it: every `java.time.Duration` parameter gained an additive `kotlin.time.Duration` twin (functions, capability members, constructors), `step<T>()` added typed results over the unchanged D7 codec, and the two outlier Micrometer binders aligned to `UnsupportedOperationException` (#252–#255)
- Strict mode / deterministic replay — [D14](design-notes.md#core-bets) ([#67](https://github.com/suspendo-dev/suspendo/issues/67)): **no-go** on KSP/IR compiler plugins; the Tier-1 `suspendo-detekt` static rule already shipped in 0.3.0 ([detekt.md](detekt.md)), and no stricter enforcement is scheduled
- KMP evaluation (native workers) — [D15](design-notes.md#core-bets) ([#68](https://github.com/suspendo-dev/suspendo/issues/68)): **no-go for now** (JVM-first through 0.x; minimal `kotlin.time` + native SQLite slice documented if revisited)
