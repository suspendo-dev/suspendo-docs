# Timer poller wiring

> **The wake-up side of a durable sleep in production — `TimerPoller` next to
> a Ktor app.**

`TimerPoller` (`dev.suspendo.core.TimerPoller`) is the wake-up half of a
durable sleep ([D4](design-notes.md#core-bets)): a plain scan loop, not a
scheduler framework. Each scan reads `Journal.pollDueTimers(clock.now())` and
hands every due `TimerRecord` to a `resume` callback, which re-invokes the
workflow — the replay skips completed steps, consumes the timer, and continues
past the sleep. Delivery is **at-least-once**: the scan never claims timers (a
record stays `SCHEDULED` until its resumed run consumes it), so a crash
between wake-up and consumption re-delivers, and scans fire late by up to one
`scanInterval`. The engine-side semantics live in the
[step engine](step-engine.md) page; this page is about running the poller
alongside a real application.

There are two ways to run the poller: the
[Ktor plugin](ktor-plugin.md) owns the wiring for you (`timers { ... }` — the
preferred form, below), or you wire a standalone `TimerPoller` yourself (the
[manual alternative](#manual-alternative-standalone-timerpoller)).

## Plugin-owned wiring (Ktor plugin)

Installing the [Suspendo plugin](ktor-plugin.md) gives you the plugin-owned worker lifecycle — and nothing more (the workers pull no work today, see [Workers today: no adoption loop](ktor-plugin.md#workers-today-no-adoption-loop)); adding the opt-in `timers { ... }` block also gives you the poller — no manual subscription, no app-owned scope:

```kotlin
install(Suspendo) {
    journal = journal                      // must implement the timer operations
    workers = 4
    drainTimeout = 10.seconds
    timers {
        scanInterval = 5.seconds           // worst-case lateness, see checklist
        resume = { timer ->
            // re-invoke the workflow the timer belongs to — the host owns the
            // workflow bodies, so resumption stays a callback
            launch { runner.run(timer.ref.workflowId.value) }
        }
    }
}
```

What the plugin does with that block:

- **Capability check at startup.** Every `Journal` implements
  `TimerJournal` statically (it is part of the `Journal` interface), so the
  plugin probes the journal at install time with a read-only `lookupTimer` of
  a synthetic ref: a backend that has not implemented the timer operations
  still throws `UnsupportedOperationException` from its inherited defaults,
  and enabling `timers { ... }` against such a journal **fails fast at
  startup** with a clear error — the same posture as the admin block's
  `RunListing` check. Use a capable backend (the SQLite or Postgres journals)
  or remove the block.
- **Lifecycle is the documented order, automatically.** The scan loop starts
  at `ApplicationStarted` (after all modules, before traffic) on a dedicated
  supervised scope; at `ApplicationStopping` the plugin cancels the poller
  *first* — before its worker drain — and cancels the scope at
  `ApplicationStopped`, after the drain (see the shutdown story below). The
  poller's `Job` is exposed at `application.attributes[SuspendoTimerPollerJobKey]`
  for diagnostics.
- **A failing run cannot kill the loop.** Each due timer is delivered to
  `resume` as its own coroutine on the plugin's scope: a run that throws is
  logged (`Suspendo timer resumption failed`) and isolated — the scan loop
  keeps scanning, exactly like launching on an app-owned scope in the manual
  wiring.
- **A failed scan cannot kill the loop either.** A non-cancellation failure of
  the scan itself (a database blip under `pollDueTimers`) is delivered to the
  plugin scope's `CoroutineExceptionHandler` (logged, `Suspendo timer
  resumption failed`) and the loop keeps scanning on its interval (issue
  [#174](https://github.com/suspendo-dev/suspendo/issues/174)) — one failed
  scan no longer silently disables timer wake-ups until restart.
- **Block absent → no poller.** Without `timers { ... }` the plugin starts no
  scan loop — applications without durable sleeps pay nothing.

The poller itself stays the core `TimerPoller` with `Clock.system`; the plugin
only owns its lifecycle and delivery.

## Shutdown: the poller and the drain-aware plugin

Ktor runs `ApplicationStopping` handlers in subscription order. The
plugin-owned wiring subscribes its handlers so the safe order is automatic:

1. **The poller stops pulling first** — the plugin's handler cancels the scan
   loop, so no new runs are started during the drain. It cancels the *job*,
   not the scope: runs the poller already resumed keep going.
2. **Workers drain** — the plugin's drain handler stops the worker coroutines from polling and waits (bounded by `drainTimeout`); the workers pull no work today, so nothing is in flight from Suspendo's worker side.
3. **The scope cancels last** — at `ApplicationStopped` (after the drain),
   anything still in flight (the runs the poller resumed) is cancelled. Safe by the journal protocol: a
   cancelled step is unfinished, not failed, so its lease expires and the run stays claimable ([D5](design-notes.md#core-bets)) — re-adopted on restart by a host-run `PostgresWorker`, or re-delivered by the timer scan, since the timer was never consumed.

With the [manual alternative](#manual-alternative-standalone-timerpoller) you
produce the same order yourself: *subscription order on
`ApplicationStopping` is the shutdown story* — subscribe the poller cancel,
then `install(Suspendo)` (its drain handler sits wherever the install is),
then the scope cancel.

The reverse order is safe too — a timer that never gets delivered during
shutdown stays `SCHEDULED` and the first scan after restart delivers it — but
stopping the poller before the drain keeps the in-flight set shrinking instead
of growing.

## Manual alternative (standalone `TimerPoller`)

Outside the Ktor plugin — another framework, or finer control — wire the
poller by hand. The production shape, abridged from the
[examples/ktor-postgres](https://github.com/suspendo-dev/examples/tree/main/ktor-postgres)
app:

```kotlin
// One app-owned scope: the poller loop and every run it resumes live here.
val suspendoScope = CoroutineScope(SupervisorJob() + CoroutineName("suspendo"))

fun Application.orderModule(journal: Journal, runner: OrderWorkflowRunner) {
    // Subscription order on ApplicationStopping is the shutdown story:
    // (1) the poller stops scanning, (2) workers drain, (3) the scope cancels.
    lateinit var pollerJob: Job
    monitor.subscribe(ApplicationStopping) { pollerJob.cancel() }

    install(Suspendo) {           // drain-aware worker lifecycle (D6)
        journal = journal
        workers = 4
        drainTimeout = 10.seconds
    }

    monitor.subscribe(ApplicationStopping) { suspendoScope.cancel() }

    monitor.subscribe(ApplicationStarted) {
        pollerJob = TimerPoller(
            journal = journal,
            clock = Clock.system,                       // injectable — see checklist
            scanInterval = 1.seconds.toJavaDuration(),  // injectable — see checklist
            resume = { timer ->
                // Launch, never run inline: each run is then its own coroutine,
                // so a crashing run is logged and isolated — it never takes
                // the poller down.
                suspendoScope.launch { runner.run(timer.ref.workflowId.value) }
            },
        ).start(suspendoScope)
    }

    routing { /* the app's own routes */ }
}
```

Details that matter:

- **Start on `ApplicationStarted`, not `ApplicationStarting`.**
  `ApplicationStarting` fires *before* module loading in Ktor, so a handler
  installed inside a module never sees it. `ApplicationStarted` fires after
  all modules have installed and before the engine accepts traffic — the same
  event the [Ktor plugin](ktor-plugin.md) uses to start its workers (and its
  poller).
- **The `resume` callback launches on a scope.** Launch each resumption as its
  own coroutine, so a crashing run is logged and isolated on the scope — and
  since issue [#174](https://github.com/suspendo-dev/suspendo/issues/174) the
  scan loop itself also survives a failed scan: a non-cancellation failure (a
  failing `resume`, a database blip) is delivered to the scope's
  `CoroutineExceptionHandler` and the loop keeps scanning on its interval
  (restart/backoff policy is worker lifecycle territory,
  [D6](design-notes.md#core-bets)). The plugin-owned wiring does this for you.
- **Clock and interval are constructor arguments.** Production passes
  `Clock.system` and a real interval; tests pass a virtual clock (such as
  `VirtualClock` from `suspendo-test`) and drive `pollOnce()` directly or run
  `start` on a virtual-time scheduler — never a real sleep.

## Shutdown: the poller and the drain-aware plugin

Ktor runs `ApplicationStopping` handlers in subscription order, and the
plugin's drain handler sits wherever `install(Suspendo)` was placed. That
order is the whole shutdown story:

1. **The poller stops pulling first** — `pollerJob.cancel()` stops the scan
   loop, so no new runs are started during the drain. It cancels the *job*,
   not the scope: runs the poller already resumed keep going.
2. **Workers drain** — the plugin's handler (next in subscription order) stops the worker coroutines from polling and waits (bounded by `drainTimeout`); the workers pull no work today, so nothing is in flight from Suspendo's worker side.
3. **The scope cancels last** — anything still in flight is cancelled. Safe
   by the journal protocol: a cancelled step is unfinished, not failed, so
   its lease expires and the run stays claimable
   ([D5](design-notes.md#core-bets)) — re-adopted on restart by a host-run
   `PostgresWorker`, or re-delivered by the timer scan, since the timer was
   never consumed.

The reverse order is safe too — a timer that never gets delivered during
shutdown stays `SCHEDULED` and the first scan after restart delivers it — but
stopping the poller before the drain keeps the in-flight set shrinking instead
of growing. The
[examples app](https://github.com/suspendo-dev/examples/blob/main/ktor-postgres/src/main/kotlin/dev/suspendo/examples/ktorpostgres/Main.kt)
wires a simpler variant (one scope for the poller and the runs, cancelled in a
single handler *after* the drain); the guarantees are the same either way.

## Postgres: native timers

`PostgresJournal` implements the full protocol — steps (D3) **and** durable
timers (D4, [issue #34](https://github.com/suspendo-dev/suspendo/issues/34)).
A `delayUntil` call works against the bare journal and a `TimerPoller` wired
to it delivers on the database's say-so: the scan reads every `SCHEDULED`
timer whose deadline has passed by the scan's `now` **and** by Postgres
`now()`, backed by a partial index on `due_at WHERE status = 'SCHEDULED'` —
see the [Postgres journal page](postgres-journal.md#durable-timers).

Before the native implementation, a bare `PostgresJournal` failed fast on
`delayUntil` with `UnsupportedOperationException` (deliberate
[D4](design-notes.md#core-bets) fail-fast defaults — a backend missing half
the protocol must error loudly, never silently drop a sleep; the plugin's
capability probe above still relies on it when `timers { }` is enabled with
a timer-less journal). The
[examples app](https://github.com/suspendo-dev/examples/tree/main/ktor-postgres)
carried an interim `PostgresDurableJournal` bridge from that era — it has been
deleted; the example wires `PostgresJournal` directly, and new apps never need
such a bridge. The SQLite backend also implements the full protocol —
see [SQLite journal](sqlite-journal.md).

## Wiring checklist

- **Interval sizing.** A timer fires within `[dueAt, dueAt + scanInterval]` —
  the scan interval is the worst-case lateness, so size it to the latency
  budget you actually need (`1s` for second-scale wake-ups, `60s` when minutes
  are fine; the plugin default is `5s`). The cost is one `pollDueTimers`
  query per scan per host; at scale, back it with a partial index (the
  example's `suspendo_timers` table ships without one:
  `CREATE INDEX ... ON suspendo_timers (due_at) WHERE status = 'SCHEDULED'`).
  Restarting is cheap: `start` scans immediately, so everything that came due
  while the host was down is delivered on the first scan.
- **Clock injection.** `dueAt` is computed from the injected clock at schedule
  time and every scan compares against that clock's `now` — hosts that
  disagree on time disagree on when timers are due (a host ahead fires early,
  one behind fires late). On Postgres the dangerous side is closed: delivery
  is additionally gated by Postgres `now()`, so a host ahead of the database
  can never fire a timer early — the worst skew does is fire late. Keep hosts
  NTP-synced and pass `Clock.system` regardless; on backends without a
  database clock (SQLite) inject a DB-backed or shared `Clock` if cross-host
  skew matters. This is the same invariant lease recovery enforces —
  [D5](design-notes.md#core-bets): lease deadlines are owned by Postgres
  `now()`, workers never compare application wall clocks — and the
  [Postgres module's clock contract](postgres-journal.md#clock-contract):
  one authoritative time source, no cross-host skew. (The plugin-owned wiring
  uses `Clock.system`; hosts must be NTP-synced.)
- **Ops: a poller that is down means late, not lost.** Records stay
  `SCHEDULED` until consumed; nothing expires out of the journal. When any
  host's poller comes back, the next scan delivers everything due and the
  resumed runs replay with completed steps skipped. Two consequences: it is
  safe to run the poller on a subset of hosts only (coverage, not
  correctness, decides where it runs), and its failure mode is *silent
  lateness* — make scan liveness observable from the host. The plugin-owned
  wiring logs every failed resumption and every failed scan (both surface
  through the scope's `CoroutineExceptionHandler`) and exposes the poller's
  `Job` at `application.attributes[SuspendoTimerPollerJobKey]`.
- **Multi-host.** Scans never claim, so several hosts polling the same
  journal can wake the same run concurrently; safety is the journal's job
  (unique step completion, idempotent step bodies —
  [step engine](step-engine.md)), not the poller's.
