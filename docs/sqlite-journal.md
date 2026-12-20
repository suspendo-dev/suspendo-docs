# SQLite journal

`dev.suspendo.sqlite.SqliteJournal` — the SQLite implementation of the journal
protocol ([D3](design-notes.md#core-bets)) over plain JDBC (the
`org.xerial:sqlite-jdbc` driver ships with the module). The "try Suspendo
without a server" backend: one dependency, one file, no Docker, no migrations
to run — for dev environments and small single-host deployments.

```kotlin
val journal = SqliteJournal("jdbc:sqlite:/var/lib/app/suspendo.db")
```

The module also implements durable timers ([D4](design-notes.md#core-bets)),
step leases with claim/renew ([D5](design-notes.md#core-bets)), and the optional capabilities — `StepStatusCounts` (issue #20), `SideEffectJournal` + `SideEffectResolutionOps` ([D12](side-effects.md)), `ScheduleJournal` ([D16](scheduled-workflows.md)), `SignalJournal` + `UpdateJournal` ([D17](signals.md), [D19](updates.md)), `QueueJournal` ([D18](queues.md)), `EventJournal` ([D21](events.md)), and `RetentionOps` ([D20](retention.md)) — it is protocol-complete, not a reduced journal. Two optional capabilities stay Postgres-only: `RunListing` (issue #26, see [run listing](ktor-plugin.md#the-runlisting-capability)) and `AdminWriteOps` (admin `kill` / `retry`).

## Schema

Unlike `PostgresJournal`, which ships its DDL and never auto-migrates, the
embedded backend applies its schema (`db/V1__create_sqlite_journal.sql`,
every statement `CREATE ... IF NOT EXISTS`) once at construction — zero setup
is the point of this backend. Ten tables — the one file ships the schema at the final shape the Postgres migration chain reaches after V13 (the Postgres V6, V7, V8, V10, V11, and V12 add columns and indexes, never tables); the Postgres migration that introduced each table is noted in parentheses:

| Table | Key | Notes |
|---|---|---|
| `suspendo_step_journal` (V1) | `(workflow_id, step_name)` | same columns as the Postgres table |
| `suspendo_timer_journal` (V1) | `(workflow_id, timer_name)` | `due_at` + `SCHEDULED`/`FIRED` status |
| `suspendo_side_effect_journal` (V2) | `(workflow_id, step_name)` | write-ahead side-effect intents ([D12](side-effects.md)) |
| `suspendo_workflows` (V1) | `workflow_id` | the workflow run-header |
| `suspendo_schedules` (V3) | `schedule_id` | scheduled workflows ([D16](scheduled-workflows.md)) |
| `suspendo_signals` (V4) | `signal_id` | durable external signals ([D17](signals.md)) |
| `suspendo_signal_waits` (V4) | `(workflow_id, wait_name)` | durable waits and their replies ([D19](updates.md)) |
| `suspendo_queue_items` (V5) | `item_id` | durable queues ([D18](queues.md)) — carries the failure-policy `attempts` column and the D22 queue controls: enqueue-time `priority`, the `claimed_at` dispatch-rate column, and bounded-depth enqueue rejection |
| `suspendo_workflow_events` (V9) | `(workflow_id, event_name)` | outbound events ([D21](events.md)) |
| `suspendo_queue_controls` (V13) | `queue_name` | the [queue pause gate](queues.md#pausing-and-resuming-a-queue) — one row per paused (or once-paused) queue, `paused INTEGER NOT NULL DEFAULT 0`; provisions in place on journal open via `IF NOT EXISTS`, the pattern that carried the schedules, signals, and workflow-events tables |

Journal files created before the admin fence (issue #223 — a killed run stays dead) are upgraded in place on open, the same `PRAGMA table_info` + `ALTER TABLE ADD COLUMN` mechanism that added the D22 queue-controls columns: `suspendo_workflows` gains `fence INTEGER NOT NULL DEFAULT 0`, every existing row lands at 0, and fencing begins at the first admin write after the upgrade (SQLite runs none — no `AdminWriteOps` capability — so the guarded access always compares equal here). Files created before the per-step schema hash ([D10 v2](workflow-versioning.md), issue #267) gain the nullable `suspendo_step_journal.schema_hash TEXT NULL` the same way — pre-upgrade rows keep `NULL`, and a `NULL` hash never mismatches on replay.

Storage differences from Postgres (SQLite has no native types for these):
timestamps are INTEGER epoch milliseconds, booleans are INTEGER 0/1/NULL, and
payloads are verbatim TEXT — no JSON validation (the engine's codec already
emits JSON; Postgres `jsonb` remains the enforcing backend).

## Clock contract (divergence from Postgres)

SQLite is embedded — there is no separate database clock to own time. The
journal takes a `dev.suspendo.core.Clock` (`Clock.system` by default) and
writes and judges every `updated_at`, `lease_until` and timer deadline against
it. Tests inject a virtual clock and simulate lease expiry by moving it — no
real sleeps. In production the injected system clock is the host's clock,
which for a single host is the only time that matters.

## Concurrency model — read before scaling out

SQLite has no `FOR UPDATE SKIP LOCKED`. The strategy is
**`BEGIN IMMEDIATE`-serialized writers**:

- Every write runs in a transaction beginning with `BEGIN IMMEDIATE` — the
  write lock is acquired up front, so `claimNext`'s scan-then-lease pair
  cannot interleave with another writer. Whichever journal instance grabs the
  lock first claims the row; contenders wait on the write lock
  (`busy_timeout`, 5 s) and then read the freshly committed lease. Exactly one
  claim per due row — the analogue of the Postgres backend's `SKIP LOCKED`.
- Reads run outside the write lock; WAL journaling (file databases) keeps
  readers and the single writer from blocking each other.
- One journal instance owns exactly one SQLite connection, and all of its
  operations serialize through a coroutine mutex — a journal is safe to share
  across coroutines; cross-instance ordering is SQLite's file lock.

Supported deployments, honestly:

- **Single JVM process, any number of worker coroutines** — the intended
  model. Claim correctness is identical to the Postgres backend.
- **A few processes on one host sharing one file** — works (WAL + file locks
  + `busy_timeout`), but every writer queues behind every other: the
  throughput ceiling is SQLite's write lock.
- **Multi-host, or the file over NFS/SMB** — not supported (SQLite file
  locking is unreliable on network filesystems). Use the
  [Postgres journal](postgres-journal.md).

Lease semantics match [D5](design-notes.md#core-bets): expiry is judged by the
injected clock, an expired lease is adoptable by any claimant, and crash-safe
replay relies on steps being idempotent. This module ships the journal and
claim/renew primitives — drive `claimNext` from your own polling loop until a
SQLite worker module exists (the `PostgresWorker` pattern).

## Testing your setup

The tests run on plain SQLite — no Docker, no real sleeps: the shared journal
and status-counts contracts run on in-memory databases (one fresh `:memory:`
database per case), claim/lease semantics run file-backed against a virtual
clock, and a concurrency spec races two journal instances on one file to prove
the `BEGIN IMMEDIATE` serialization holds across connections. Everything runs
in a plain `./gradlew build`.
