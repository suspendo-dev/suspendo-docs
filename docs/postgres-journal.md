# Postgres journal

`dev.suspendo.postgres.PostgresJournal` — the Postgres implementation of the
journal protocol ([D3](design-notes.md#core-bets)) over plain JDBC, no ORM.
Add the `suspendo-postgres` dependency and pass a pooled `DataSource`:

```kotlin
val journal = PostgresJournal(dataSource) // e.g. a HikariDataSource
```

The module ships the JDBC driver (`org.postgresql:postgresql`) but no
connection pool — use HikariCP or whatever pool your host environment
provides. Journal calls are `suspend` functions; every JDBC call runs inside
`withContext(Dispatchers.IO)` and each operation commits one database
transaction at the default READ COMMITTED level.

## Schema

Apply `db/V1__create_step_journal.sql` (classpath resource of the module)
to your database before use — the library never auto-migrates:

| Column | Type | Notes |
|---|---|---|
| `workflow_id` | text NOT NULL | key part |
| `step_name` | text NOT NULL | key part |
| `status` | text NOT NULL | `RUNNING` / `COMPLETED` / `FAILED` |
| `payload` | jsonb NULL | serialized result of a COMPLETED step |
| `error_message` | text NULL | detail of a FAILED step |
| `retryable` | boolean NULL | retryability of a FAILED step |
| `attempt` | int NOT NULL | counted by `markRunning` replays |
| `updated_at` | timestamptz NOT NULL | written by `now()` |
| `leased_by` | text NULL | worker id holding the active lease |
| `lease_until` | timestamptz NULL | lease expiry written by `now() + interval` |

`PRIMARY KEY (workflow_id, step_name)` is the uniqueness guarantee behind
"a step completes exactly once". A partial index `suspendo_step_journal_due`
on `(lease_until ASC NULLS FIRST, updated_at ASC) WHERE status <> 'COMPLETED'`
keeps adoption scans narrow (`COMPLETED` rows are terminal and never leased).

`error_message` and `retryable` extend the M1 draft schema: failure messages
are not JSON, so a failure's detail lives in its own columns instead of the
jsonb payload. `leased_by` and `lease_until` extend V1 in place (pre-release
M1, no shipped schema to migrate from).

## Clock contract

The journal never touches the application clock: every `updated_at` and
`lease_until` is written by Postgres via `now()`. Lease adoption and durable
timers ([D5](design-notes.md#core-bets), [D4](design-notes.md#core-bets))
compare database time only — no wall-clock skew between workers can affect
recovery.

## Completion semantics

`complete` runs one transaction:

1. `INSERT ... ON CONFLICT (workflow_id, step_name) DO UPDATE ... WHERE
   status <> 'COMPLETED'` — an absent, RUNNING, or FAILED row transitions to
   COMPLETED with the payload; an already-COMPLETED row is left untouched
   (a completed record is terminal — a duplicate completion never overwrites
   the recorded result);
2. a read-back of the committed row in the same transaction.

So two workers racing on the same step can never record different results:
the unique index serializes them, the loser's update branch is filtered out,
and both read back the same recorded payload. A FAILED record is *not*
terminal: the next attempt's completion supersedes it (failed steps
re-execute on replay, design note D2).

`fail` upserts unconditionally: a failure replaces whatever was recorded,
stores `error_message`, `retryable`, and `attempt` (which `lookup` reads back
on `StepOutcome.Failed`), and clears any result payload. `markRunning` records
the attempt now in flight: attempt 1 on insert, +1 per replay of a RUNNING
step, and a FAILED row returns to RUNNING (failure cleared) when its
re-execution begins — only a COMPLETED row is left untouched.

Payloads are `jsonb`: they must be valid JSON, and Postgres normalizes their
formatting — content is preserved, byte-exact layout is not.

## Lease-based recovery

Orphaned workflows are recovered without a coordinator process
([D5](design-notes.md#core-bets)):

- `markRunning` leases the row to the journal's `WorkerId` until
  `now() + leaseDuration`; `complete` and `fail` clear `leased_by` and
  `lease_until`.
- `claimNext` atomically claims one non-`COMPLETED` row whose lease is `NULL`
  or `<= now()` using `FOR UPDATE SKIP LOCKED`, assigning it to the claimant
  with a fresh DB-time deadline.
- `renewLease` / `renewWorkflowLease` extend active, unexpired leases still
  owned by the claimant (`leased_by = claimant AND lease_until > now()`).
- `PostgresWorker` polls for adoptable runs (`adoptOnce` / `run`), replays
  each claimed workflow via `Suspendo.workflow` (completed steps are skipped;
  `RUNNING`/`FAILED` steps re-execute), and maintains a bounded coroutine
  heartbeat on `LeasePolicy.heartbeatInterval` while the run is executing.

```kotlin
val journal = PostgresJournal(dataSource, workerId = WorkerId("worker-1"))
val worker = PostgresWorker(journal, LeasePolicy()) {
    val charge = step("charge") { /* idempotent work */ }
    step("notify") { /* idempotent work */ }
}
worker.run() // runs until the enclosing coroutine is cancelled
```

## Testing your setup

The module's integration tests run against a real Postgres 18 via
Testcontainers (a Docker daemon is required; without one the tests are
skipped and the build stays green). Protocol contract, row semantics,
multi-worker completion races, crash recovery, `SKIP LOCKED` claim
concurrency, and lease renewal heartbeats are covered there.
