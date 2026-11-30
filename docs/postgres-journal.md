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

`PRIMARY KEY (workflow_id, step_name)` is the uniqueness guarantee behind
"a step completes exactly once".

`error_message` and `retryable` extend the M1 draft schema: failure messages
are not JSON, so a failure's detail lives in its own columns instead of the
jsonb payload.

## Clock contract

The journal never touches the application clock: every `updated_at` is
written by Postgres via `now()`. Lease adoption and durable timers
([D5](design-notes.md#core-bets), [D4](design-notes.md#core-bets)) compare
database time only — no wall-clock skew between workers can affect recovery.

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

## Testing your setup

The module's integration tests run against a real Postgres 18 via
Testcontainers (a Docker daemon is required; without one the tests are
skipped and the build stays green). Protocol contract, row semantics and a
multi-worker completion race are covered there.
