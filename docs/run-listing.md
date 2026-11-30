# Run listing

The admin/observability read API (issue #26): list the workflow runs a
journal currently stores, one summary per run — the foundation the admin
endpoints and the metrics page build on.

Journals opt in via the optional `dev.suspendo.core.RunListing` capability
(the same pattern as the `StepStatusCounts` capability behind the
[Micrometer gauges](metrics.md)); it is deliberately not part of the journal
protocol, because its lease and timestamp fields are backend-defined.

```kotlin
val runs: List<RunSummary> = journal.runs()
```

Each `RunSummary` carries:

| Field | Meaning |
|---|---|
| `workflowId` | the listed workflow run |
| `statusCounts` | stored step rows per status (statuses without rows are absent, not zero) |
| `lastActivityAt` | when the run's journal state was last written, in the backend's clock |
| `leasedBy` | worker holding the run's active lease, or `null` |
| `leaseUntil` | when that lease expires, or `null` |

Runs are listed in deterministic `workflowId` order — the stable order admin
tooling renders.

## Backend semantics

- `PostgresJournal` computes the whole listing in one
  `GROUP BY workflow_id` scan over the journal table: pivoted per-status
  counts, `max(updated_at)` as last activity (database time — the
  [clock contract](postgres-journal.md#clock-contract)), and the lease pair
  only while it is unexpired (`lease_until > now()`). A run whose steps are
  all terminal lists with no lease.
- the [testkit](testkit.md) `InMemoryJournal` aggregates its recorded
  outcomes; runs carry no timestamps or leases because nothing of the kind
  exists in-memory (`markRunning` records nothing durable).

Journals without the capability make `runs()` callers fail fast at the call
site — bind the capability explicitly, e.g. `(journal as? RunListing)`.
