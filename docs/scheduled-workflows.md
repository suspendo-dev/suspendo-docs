# Scheduled workflows

> **Code-declared cron and one-shot schedules persisted in your journal — reconciled at startup, fired once across workers.**

Suspendo's scheduled workflows ([D16](design-notes.md#core-bets)) let you trigger durable workflows on a cron expression or a one-shot instant without an external scheduler service. Because Suspendo embeds inside your Kotlin process and has no reflective workflow registry ([D1](design-notes.md#core-bets)), schedules are **code-declared**: your application declares `ScheduleSpec` values and reconciles them into the journal at startup via `Suspendo.applySchedules`, while the journal persists schedule state (`status`, `nextDueAt`, `lastFiredAt`, `activeWorkflowId`) across restarts and coordinates competing workers with `FOR UPDATE SKIP LOCKED` on Postgres (or `BEGIN IMMEDIATE` on SQLite).

## Core API (`dev.suspendo.core`)

```kotlin
@JvmInline value class ScheduleId(val value: String)

sealed interface ScheduleTrigger {
    data class Cron(val expression: String) : ScheduleTrigger // 5-field cron, validated eagerly via CronExpression
    data class OneShot(val fireAt: Instant) : ScheduleTrigger
}

enum class OverlapPolicy { SKIP, ALLOW }

sealed interface MissedRunPolicy {
    data object SkipMissed : MissedRunPolicy // companion alias: MissedRunPolicy.SKIP_MISSED
    data class FireOnceLatest(val catchupWindow: Duration) : MissedRunPolicy
}

enum class ScheduleStatus { ACTIVE, PAUSED, COMPLETED }

data class ScheduleSpec(
    val id: ScheduleId,
    val trigger: ScheduleTrigger,
    val zone: ZoneId = ZoneOffset.UTC,
    val overlap: OverlapPolicy = OverlapPolicy.SKIP,
    val missedRun: MissedRunPolicy = MissedRunPolicy.SkipMissed,
)

// Startup reconciliation — idempotent across restarts and rolling deploys
suspend fun Suspendo.applySchedules(
    journal: Journal,
    specs: List<ScheduleSpec>,
    clock: Clock = Clock.system,
): List<ScheduleRecord>

// Poller loop — claims due schedules atomically and runs handlers inside Suspendo.workflow
class SchedulePoller(
    journal: Journal,
    clock: Clock = Clock.system,
    scanInterval: Duration = Duration.ofSeconds(1),
    handlers: Map<ScheduleId, suspend WorkflowContext.(Instant) -> Unit>,
) {
    fun start(scope: CoroutineScope): Job
    suspend fun pollOnce(): List<ClaimedSchedule>
}
```

`ScheduleJournal` is an optional backend capability (the same posture as `AdminWriteOps`, `RunListing`, and `SideEffectJournal`): `PostgresJournal`, `SqliteJournal`, and testkit `InMemoryJournal` implement it, while calling `applySchedules` or constructing `SchedulePoller` against a journal without it fails fast with `UnsupportedOperationException`.

## Semantics

### Triggers, timezones, and DST

| Trigger | Behavior |
|---|---|
| `ScheduleTrigger.Cron(expr)` | Standard 5-field cron (`minute hour day-of-month month day-of-week`, wildcards, ranges, steps, lists; `0` and `7` both mean Sunday; Vixie DOM/DOW OR rule). Evaluated via `java.time.ZonedDateTime` in `spec.zone` (defaults to UTC) and stored as UTC `next_due_at` so Postgres scans compare database `now()` only. |
| `ScheduleTrigger.OneShot(fireAt)` | Fires once at `fireAt`, then transitions the schedule row to `ScheduleStatus.COMPLETED` with `nextDueAt = null`. |

DST transitions follow `ZonedDateTime.of` honestly: nonexistent spring-forward wall times advance to the first valid instant after the gap, and ambiguous fall-back wall times fire **once** on the earlier offset — never twice.

### Overlap and missed-run policies

| Policy | Setting | Behavior |
|---|---|---|
| Overlap | `OverlapPolicy.SKIP` (default) | If `activeWorkflowId` is still `RUNNING` in `suspendo_workflows`, skip the tick and advance `nextDueAt` without starting a concurrent run. |
| Overlap | `OverlapPolicy.ALLOW` | Start a new run even if the previous scheduled run is still `RUNNING`. |
| Missed run | `MissedRunPolicy.SkipMissed` (default) | When downtime skips multiple ticks, advance `nextDueAt` to the first tick after `now` — no post-outage thundering herd. |
| Missed run | `MissedRunPolicy.FireOnceLatest(catchupWindow)` | Fire at most **one** run for the latest missed tick if `Duration.between(latestDue, now) <= catchupWindow`, then advance `nextDueAt` past `now`. |

### Startup reconciliation and lifecycle

- **Idempotent upsert:** `Suspendo.applySchedules` inserts missing specs as `ACTIVE`, leaves unchanged specs untouched (preserving `status`, `nextDueAt`, `lastFiredAt`, `activeWorkflowId`), and updates modified specs in place (recomputing `nextDueAt` only when `trigger` or `zone` changed; a `PAUSED` schedule stays `PAUSED`).
- **Safe rolling deploys:** `applySchedules` never deletes schedules absent from `specs` so one replica cannot drop another replica's schedules during a rollout. Remove obsolete rows explicitly with `ScheduleJournal.deleteSchedule(id)` (or the `POST {basePath}/schedules/{scheduleId}/delete` admin route).
- **Deterministic workflow IDs:** Every claimed tick runs under `scheduleWorkflowId(scheduleId, scheduledAt)` — `schedule:<id>:<epochSecond>` — with a Postgres `ON CONFLICT DO NOTHING` guard on `suspendo_workflows`, ensuring competing workers never mint two runs for the same firing.
- **Pause/delete never kill live runs:** Pausing (`PAUSED`) or deleting a schedule stops **future** ticks only; already-started workflow runs continue to completion ([D9](design-notes.md#core-bets)).

### Backfill and trigger-on-demand

- **Backfill:** `Suspendo.backfillSchedule(journal, scheduleId, from, to)` fires the deterministic workflow ids for every tick in the inclusive `[from, to]` window (also available as `ScheduleJournal.backfillSchedule`, `SchedulePoller.backfill`, and the `POST {basePath}/schedules/{scheduleId}/backfill` admin route). Already-started/completed ticks are skipped by the same workflow-id guard the poller uses, so re-running a backfill is safe and racing workers cannot mint duplicates. Windows are bounded by `BackfillBounds` (default: 31 days, 1000 ticks — larger windows fail fast with `IllegalArgumentException` instead of silently looping). If a handler fails, `SchedulePoller.backfill` still executes every remaining claimed tick in the window and then rethrows the first failure with the later ones attached as suppressed exceptions; a `CancellationException` still aborts the remaining ticks immediately.
- **Trigger-on-demand:** `SchedulePoller.triggerNow(scheduleId)` (and the `POST {basePath}/schedules/{scheduleId}/trigger` admin route) claims and starts the next due tick immediately, respecting the schedule's overlap policy: under overlap `SKIP` a running tick yields `TriggerScheduleResult.OverlapSkipped` (`409 Conflict` over HTTP) and `nextDueAt` is untouched; a `PAUSED` or completed schedule yields `NotActive` (`409`), and an already-existing tick id yields `AlreadyTriggered` (`409`).

## Storage migrations

- **Postgres (`suspendo-postgres`):** Apply the additive migration resource `db/V3__create_schedules.sql` (`PostgresJournal.SCHEDULES_DDL_RESOURCE`) after `db/V1__create_step_journal.sql`. Suspendo never auto-migrates Postgres.
- **SQLite (`suspendo-sqlite`):** `suspendo_schedules` is auto-provisioned in `SqliteJournal`'s bundled schema; no manual DDL step is needed.

## Wiring into Ktor

Enable the opt-in `schedules { ... }` block on the [Ktor plugin](ktor-plugin.md). The plugin validates `ScheduleJournal` capability and handler coverage at install time, reconciles `specs` via `Suspendo.applySchedules` on `ApplicationStarted`, hosts `SchedulePoller` on a dedicated supervised scope (isolating failing ticks from future scans), cancels the poller on `ApplicationStopping` **before** workers drain, and tears down the scope on `ApplicationStopped`:

```kotlin
import dev.suspendo.core.OverlapPolicy
import dev.suspendo.core.ScheduleId
import dev.suspendo.core.ScheduleSpec
import dev.suspendo.core.ScheduleTrigger
import dev.suspendo.ktor.Suspendo
import java.time.ZoneId
import kotlin.time.Duration.Companion.seconds

install(Suspendo) {
    journal = PostgresJournal(dataSource)
    schedules {
        scanInterval = 5.seconds // default: 5 s
        schedule(
            ScheduleSpec(
                id = ScheduleId("daily-digest"),
                trigger = ScheduleTrigger.Cron("0 9 * * *"),
                zone = ZoneId.of("Europe/Berlin"),
                overlap = OverlapPolicy.SKIP,
            ),
        ) { scheduledAt ->
            val rows = step("query-metrics") { metricsRepo.summarizeFor(scheduledAt) }
            step("send-digest") { mailer.sendDigest(rows) }
        }
    }
    admin { basePath = "/admin" } // optional: exposes the schedule operator routes (list / pause / resume / trigger / delete / backfill)
}
```

You can also populate `specs += ...` and `handlers[id] = ...` directly inside `schedules { ... }` if specs and handlers live in separate modules. The running scan job is exposed at `application.attributes[SuspendoSchedulePollerJobKey]`.

### Admin HTTP routes

When `admin { ... }` is enabled alongside a `ScheduleJournal`-capable backend, Suspendo mounts six minimal operational routes under `{basePath}` (schedules remain code-declared — there is no create-over-HTTP endpoint):

| Route | `200` / `202` | `404` | `409` | `501` | Console form |
|---|---|---|---|---|---|
| `GET {basePath}/schedules` | `200` JSON array of schedule records | — | — | lacks `ScheduleJournal` | the list |
| `POST {basePath}/schedules/{scheduleId}/pause` | `202` transitioned to `PAUSED` | unknown id | not `ACTIVE` | lacks `ScheduleJournal` | Pause |
| `POST {basePath}/schedules/{scheduleId}/resume` | `202` transitioned to `ACTIVE` | unknown id | not `PAUSED` | lacks `ScheduleJournal` | Resume |
| `POST {basePath}/schedules/{scheduleId}/trigger` | `202` next due tick claimed and its handler launched (returns `workflowId` + `scheduledAt`) | unknown id | overlap `SKIP` with a running tick, schedule not `ACTIVE`, or the tick's workflow id already exists (e.g. pre-backfilled) | lacks `ScheduleJournal` | Trigger now |
| `POST {basePath}/schedules/{scheduleId}/delete` | `202` schedule row deleted (legal from both `ACTIVE` and `PAUSED`; future ticks stop, already-started runs continue) | unknown id | — (no conflict arm) | lacks `ScheduleJournal` | none — this route only |
| `POST {basePath}/schedules/{scheduleId}/backfill?from=&to=[&maxWindow=&maxTicks=]` | `200` JSON array of claimed ticks (`scheduleId` + `workflowId` + `scheduledAt` per tick; a retried request dedups to an empty list) | unknown id | — | lacks `ScheduleJournal` | Backfill |

The backfill route additionally answers `400` for a missing or unparsable `from`/`to` (ISO-8601 instants), an invalid `maxWindow` (an ISO-8601 duration overriding 31 days) or `maxTicks` (a positive integer overriding 1000), or a window that violates the bounds (`from` after `to`, or a span over `maxWindow`) — refused before the journal is consulted, and the journal re-checks the whole window before its first insert, so a refused request writes **zero** workflow headers and a retried request stays safe.

The last column is the opt-in [web console](console.md#schedules) (ships in 0.12.0), whose Schedules page mirrors five of the six routes as plain forms over the same `ScheduleJournal` capability — on its own `basePath`, without `admin { ... }`. A form's outcome arrives as a redirect carrying a message instead of a status code: every refusal above (and every `TriggerScheduleResult` arm) renders as that message, the backfill form surfaces the same `BackfillBounds` guardrails and validates the window before the journal is consulted, and each form takes a schedule id you type into a field. Delete has no console form.

## Wiring into Spring Boot

In [Spring Boot](spring-integration.md), schedules stay declared in application code: expose a `SuspendoScheduleHandlers` bean and call `Suspendo.applySchedules` during startup (for example in an `ApplicationRunner`). The starter autoconfigures a `SchedulePoller` bean and hosts it inside `SuspendoLifecycle` (`SmartLifecycle`), stopping the poller before workers drain:

```kotlin
@Configuration(proxyBeanMethods = false)
class SchedulesConfig {

    private val digestSpec = ScheduleSpec(
        id = ScheduleId("daily-digest"),
        trigger = ScheduleTrigger.Cron("0 9 * * *"),
    )

    @Bean
    fun scheduleHandlers(): SuspendoScheduleHandlers = SuspendoScheduleHandlers(
        mapOf(
            digestSpec.id to { scheduledAt ->
                step("send-digest") { digestService.sendFor(scheduledAt) }
            },
        ),
    )

    @Bean
    fun reconcileSchedules(journal: Journal): ApplicationRunner = ApplicationRunner {
        runBlocking { Suspendo.applySchedules(journal, listOf(digestSpec)) }
    }
}
```

Tune the scan interval with one optional property (defaults to `5000` ms; absent `SuspendoScheduleHandlers`, no `SchedulePoller` bean is created):

```yaml
suspendo:
  schedules:
    scan-interval-millis: 5000
```

Declaring your own `SchedulePoller` `@Bean` overrides the autoconfigured bean (`@ConditionalOnMissingBean`) while still being started and stopped by `SuspendoLifecycle`.

## Crash story: a schedule survives restarts

Suppose `daily-digest` (`0 9 * * *` UTC, `OverlapPolicy.SKIP`) fires at `09:00:00Z`. Worker A atomically claims the row in Postgres, records `active_workflow_id = "schedule:daily-digest:1735722000"` and advances `next_due_at` to tomorrow's `09:00:00Z`, then runs `step("query-metrics")` and crashes with `SIGKILL` before `step("send-digest")`. When the pod restarts (or while sibling Worker B is running), `Suspendo.applySchedules` sees the unchanged spec and preserves `next_due_at`, `last_fired_at`, and `active_workflow_id` — tomorrow's schedule is intact and today's tick is never double-fired. Meanwhile, normal lease recovery ([D5](design-notes.md#core-bets)) adopts `schedule:daily-digest:1735722000`, skips the already-completed `query-metrics` step, runs `send-digest`, and completes the run; if the schedule had been paused via `POST /admin/schedules/daily-digest/pause` before the crash, `PAUSED` survives the restart too.
