# Metrics

The `suspendo-micrometer` module (lives in the repository — not published to Maven Central yet) binds Suspendo's journals to [Micrometer](https://micrometer.io). One working binding first, more as the module matures.

## Journal status gauges

```kotlin
SuspendoMetrics.journalStatusCounts(journal, meterRegistry)
```

Registers one gauge per step status under the name `suspendo.journal.steps`
with a `status` tag (`RUNNING` / `COMPLETED` / `FAILED`). The gauges are
pull-based: every scrape reads the counts from the journal, so a completed or
failed step shows up on the next scrape without any push wiring.

The journal must implement the optional `dev.suspendo.core.StepStatusCounts`
capability — the counts are backend-defined:

- `PostgresJournal` counts real journal table rows in one
  `COUNT ... GROUP BY status` scan (including `RUNNING` attempts and leases);
- the [testkit](testkit.md) `InMemoryJournal` mirrors its recorded outcomes
  and never reports `RUNNING` (nothing durable is recorded in-memory).

A journal without the capability makes `journalStatusCounts` fail fast at the
call site instead of registering gauges that would silently report zeros.

!!! note "Status"
    Module skeleton — the gauge set will grow (worker/lease metrics) as M2
    progresses.
