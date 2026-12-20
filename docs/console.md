# Web console

> **The operator surfaces as pages — server-rendered HTML inside your own Ktor application, no JavaScript, guarded by your own middleware.**

`suspendo-console` is the embedded operator console (design notes, [D25](design-notes.md#core-bets) — milestone 18): one more opt-in install on the Ktor application the engine already lives in. No orchestrator, no second server, no SPA bundle — plain HTML answered by Ktor routes, every action a `<form method="post">` answered by a redirect. Its pages read and write the same core capabilities the [admin routes](ktor-plugin.md#admin-routes-run-listing-over-http) read and write, so the operation behind a console form is the operation a script gets from `admin { ... }`. The console is those routes' sibling, never their client: it consumes the journal directly and never calls their HTTP.

!!! note "Status: ships in 0.12.0"
    The console is unreleased — the latest published release is 0.11.0 — and is not on Maven Central yet. Until 0.12.0 ships, build against library `main`: publish it locally and depend on `io.github.suspendo-dev:suspendo-console:0.12.0-SNAPSHOT` from `mavenLocal()` ([bleeding edge](getting-started.md#bleeding-edge-local-development)).

!!! warning "Bring your own auth — console forms mutate journal state"
    The console ships no login, no user store, no token check, and no CSRF tokens. It mounts plain routes into *your* Ktor `Application`, so your own authentication and authorization middleware guards them exactly like your own routes — or your network policy does. Guard every request under `basePath`, the `POST`s included: console forms kill and retry runs, prune journal history, dead-letter and requeue queue items, pause, resume, trigger, and backfill schedules, and resolve side effects.

## Install

```kotlin
dependencies {
    implementation("io.github.suspendo-dev:suspendo-console:0.12.0") // ships in 0.12.0 — see the status note above
}
```

It brings `suspendo-core` and `suspendo-ktor` transitively (the Ktor plugin types included), exposes `kotlinx-serialization-core` on its public surface (`StepResultPeek` carries a `KSerializer`), and adds exactly one dependency of its own: `ktor-server-html-builder` — the kotlinx.html DSL, a pure JVM artifact with no JavaScript — kept internal, so no HTML type leaks into the console's API. The console does not depend on `suspendo-micrometer`.

The console is its own Ktor application plugin, `SuspendoConsole`, installed beside — or without — the [Ktor plugin](ktor-plugin.md):

```kotlin
import dev.suspendo.console.StepResultPeek
import dev.suspendo.console.SuspendoConsole
import dev.suspendo.core.QueueSpec
import io.ktor.server.application.install
import kotlin.time.Duration.Companion.hours

// Inside Application.module(), beside install(Suspendo) { ... }
val invoiceSpec = QueueSpec<InvoiceJob>(name = "invoices", maxConcurrency = 4) { job ->
    val pdfUrl = step("render-pdf") { pdfService.render(job.invoiceId) }
    step("email-invoice") { mailer.sendInvoice(job.customerEmail, pdfUrl!!); "sent" }
}

install(SuspendoConsole) {
    journal = journal                                       // required — the journal the engine runs on
    basePath = "/console"                                   // default
    pageSize = 50                                           // default; the pages cap it at 500
    queueSpecs += invoiceSpec                               // the same spec the queue poller was given
    sideEffectMaxKeyAge = 23.hours                          // optional: the Side effects page's guardrail callout
    stepPeeks += StepResultPeek.of<ChargeReceipt>("charge") // optional: the Run detail page's Result column
    metricsPath = "/actuator/metrics"                       // optional: where the host exposes its metrics endpoint
}
```

The plugin is deliberately independent of `install(Suspendo)`: nothing is read back from the plugin's `admin { ... }`, `queues { ... }`, `schedules { ... }`, or `retention { ... }` blocks, and the admin routes do not need to be enabled. What the console should know, the host declares on `ConsoleConfig` — the journal, the queue specs to list, the side-effect `maxKeyAge` guardrail, the step-result serializers, the metrics endpoint path. The one thing it observes about the plugin is whether the Ktor `retention { ... }` loop registered in the same application (the [Retention](#retention) page's scheduled-prune line).

| Setting | Default | Meaning |
|---|---|---|
| `journal` | — (**required**) | the journal the pages read and write — the same capability casts the admin routes perform. Must implement `dev.suspendo.core.RunListing`; every other capability is optional and degrades page by page |
| `basePath` | `/console` | path prefix the console mounts under; must not be blank. It is the console's own prefix — the admin routes' `basePath` is a separate knob |
| `pageSize` | `50` | rows per page on the Runs listing, and the default `limit` of a queue's items view. Must be positive; the pages cap it at 500 |
| `queueSpecs` | empty | the host's registered `QueueSpec`s — the Queues page's domain, one summary row per declared spec. Not read back from `queues { ... }`: declare here the same specs the queue poller was given |
| `sideEffectMaxKeyAge` | `null` | the oldest intent age the side-effect keys accept — the guardrail the Side effects page marks aged keys against. Must be positive and finite when set ([semantics](#side-effects)) |
| `stepPeeks` | empty | the typed result peek registrations (`StepResultPeek.of<T>(stepName)`) that put a Result column on the Run detail page's steps table. Without a registration the console shows no payload |
| `metricsPath` | `null` | where the host exposes its metrics endpoint (e.g. `/actuator/metrics`, or a Prometheus registry's scrape path). Set it and the Metrics page turns each linked meter into a link to `<metricsPath>/<meter-name>` |

Installing the plugin fails fast at startup, mirroring the `admin { ... }` block, when:

- `journal` is not set, or the journal does not implement `RunListing` — the runs surface is the one capability every console build serves;
- `pageSize` is not positive, or `basePath` is blank;
- `sideEffectMaxKeyAge` is set but not positive and finite (the guardrail's age comparison converts to `java.time`, which cannot carry an infinite span).

## How it behaves

### Server-rendered, no JavaScript

Every page is HTML built on the server with kotlinx.html and answered by a Ktor route; the only styling is an inline stylesheet, so there are no static assets. The pages carry no `<script>`: filtering is a plain GET form, every action is a plain `<form method="post">`, and the whole console works with JavaScript disabled. There are no charts and no client-side interactivity — counts render as numbers, statuses as text.

### Freshness is the reload

A page shows what the journal answered when the request was served, and nothing after that. There is no live update, no polling, no auto-refresh, and no live tail of a running run: **reload to see the next state**. No state is held between requests — the Runs filters, the page number, the selected queue, and the retention input live in the URL, so a bookmark or a refresh keeps them. Every count is read again on every render; the console caches nothing.

### Forms, redirects, and the flash message

Every action form posts to the page's own path and is answered by a `303 See Other` back to that page (post/redirect/get), so a browser reload re-GETs the page instead of re-posting the mutation. The action's outcome — the refusals included, never a silent success — travels on the redirect's URL as a one-shot **flash** message and renders as a banner above the page. The message is stored nowhere: reloading that same URL shows it again, and following any console link drops it. Because it travels in a URL, a long outcome is summarised (a backfill lists at most five claimed ticks).

### Capability-aware pages

Each page declares the journal capability it needs. A page whose capability the bound journal lacks is **hidden from the navigation**; addressed directly — by GET or by a hand-addressed POST — it answers `501` with a notice naming the interface:

> This page needs a journal implementing dev.suspendo.core.RunQuery — the bound journal does not provide it.

The same rule keeps the console from showing a button it cannot back: the Retry run / Kill run forms render only when the journal implements `AdminWriteOps`, and a queue row offers only the actions its status allows. With the [testkit](testkit.md) `InMemoryJournal` the console installs and serves every page, and every form except the Run detail page's Retry run and Kill run — the testkit journal implements the side-effect, retention, queue, and schedule operations, but not `AdminWriteOps`.

| Situation | Answer |
|---|---|
| a page (GET or POST) whose journal capability is missing | `501` + the notice naming the capability |
| Run detail for an id the journal never started | `404` — a *Never started* page |
| a Retry run / Kill run post on a journal without `AdminWriteOps` | `501` |
| an undeclared queue name on the Queues page | `404` |
| an invalid queue `status` or `limit` | `400` |
| an invalid `retention` or `batchSize` on the Retention page | `400` |
| every other form outcome — applied or refused | `303` back to the page + the flash |

## Pages

The navigation lists the pages in this order; the run detail page is the only one absent from it. Paths are shown relative to `basePath`.

### Overview

`{basePath}` — always available.

The console home: the navigation and a heading. It carries no summary of its own — the counts are on [Metrics](#metrics), the actions on their pages.

### Runs

`{basePath}/runs` — needs `RunListing`.

One row per journaled run: the workflow id (a link to the [run detail](#run-detail)), the per-status step counts (`COMPLETED 2 FAILED 1`, or `no step rows`), last activity, and the lease pair (`leased by`, `lease until` — `—` when the backend reports none).

A plain GET form filters the listing. **Workflow id contains** is a case-sensitive substring match on the workflow id; **status** matches a `StepStatus` name. The listing is header-blind — a run carries no status of its own, only its step rows — so a run matches a status when it carries **at least one journaled step row in that status**; a status name outside the enum matches nothing, never everything.

Pagination is `pageSize` rows per page (capped at 500), with Previous / Next links that keep the filters; an out-of-range or malformed `page` clamps into range.

The honest ceiling, stated on the page itself: the whole `RunListing.runs()` listing is materialized on every request and the filters and the pagination apply **in memory**. This is not the admin route's backend-applied `?since=` / `?limit=` listing — a cross-run filtered backend listing stays the deferral [run queries](run-query.md#what-this-is-not) records, and on a journal holding tens of thousands of runs every page view materializes all of them.

### Run detail

`{basePath}/runs/{workflowId}` — needs `RunQuery`. Not in the navigation: follow a Runs row.

The [D24](design-notes.md#core-bets) run snapshot rendered whole ([run queries](run-query.md)):

| Section | Columns |
|---|---|
| Run header | Status, Updated at, Fence — a headerless run shows `no header row (a headerless run)` |
| Steps | Name, Status, Attempt, Retryable, Error, Schema hash, Updated at — plus the optional Result column below |
| Pending timers | Name, Due at, Status — `SCHEDULED` timers only |
| Open waits | Wait, Signal, Deadline — signal and update waits; a wait without a deadline shows `no deadline` |

Step rows are payload-less, like the snapshot itself, and a `schemaHash` renders `pre-guardrail` when the row predates the [D10 v2](workflow-versioning.md) column. An id the journal never started answers `404` with a *Never started* page. The read never touches the run header ([read-only by construction](run-query.md#read-only-by-construction)): viewing a run never moves its retention clock.

**The Result column — a typed peek, opt-in.** With no `stepPeeks` registration the steps table has no Result column. Register a step's result type — `stepPeeks += StepResultPeek.of<ChargeReceipt>("charge")`, the step name exactly as the workflow body declared it — and that step's row answers what it recorded, read through `Suspendo.readStepResult` with the host's own serializer:

| Registered step | Result cell |
|---|---|
| `COMPLETED`, and the payload decodes | the decoded value, as text |
| `COMPLETED` with no payload | `completed without a value` |
| `RUNNING` or `FAILED` | `not completed` |
| the recorded payload no longer decodes under the registered serializer | the `PayloadDecodeException` message — payload drift, made visible |

A step without a registration stays `—`, even when it recorded a payload: the console never reads a recorded payload raw — the [codec rules](run-query.md#the-typed-step-result-read-suspendoreadstepresult), not an HTML page, define what a payload means. The column appears with the first registration.

**Run actions — retry and kill.** When the journal implements `AdminWriteOps`, the page ends with two forms posting to its own path: **Retry run** and **Kill run** — the same operations as the [admin write routes](ktor-plugin.md#admin-routes-run-listing-over-http), with their typed outcomes rendered as the flash:

| Outcome | Flash |
|---|---|
| accepted | `run 'orders-42' retried` / `run 'orders-42' killed` |
| no such run | `no run with workflow id 'orders-42'` |
| a worker holds a live lease | `run 'orders-42' currently holds a live lease` |

On a journal without the capability the forms are not rendered, and a hand-addressed post answers `501` naming `dev.suspendo.core.AdminWriteOps`. The forms are explicit operator writes; the snapshot above them stays read-only.

### Queues

`{basePath}/queues` — needs `QueueJournal`.

The **spec list** renders one row per spec declared on [`queueSpecs`](#install): the queue name (a link), pending depth (the `PENDING` count), and dead count (the `DEAD` count). The domain is the host's declaration, never the journal's distinct queue names; an empty list renders an empty state.

Following a queue opens its **items view** (`{basePath}/queues?queue=<name>`) — a GET form with an exact-status filter and a `limit`: blank means `pageSize`, a positive value is capped at 500, and the resolved limit is applied by the backend query (`listQueueItems`), never by trimming an unbounded result ([#136](https://github.com/suspendo-dev/suspendo/issues/136)). The table shows Item, Status, Attempts, and the row's action — no payload. It is one bounded listing, with no paging.

Per-row forms, each offered only where it can be backed: **Requeue** on `FAILED` and `DEAD` rows, **Dead-letter** on `PENDING` and `RUNNING` rows, nothing on `COMPLETED` rows. Each posts back to the items view with its outcome as the flash:

| Form | Outcome | Flash |
|---|---|---|
| Requeue | requeued | `queue item '7' requeued` |
| Requeue | unknown item | `no queue item '7'` |
| Requeue | not a requeueable terminal state | `queue item '7' is not in a requeueable terminal state (FAILED or DEAD)` |
| Dead-letter | applied | `queue item '7' dead-lettered` |
| Dead-letter | unknown item | `no queue item '7'` |
| Dead-letter | already terminal | `queue item '7' is already DEAD — dead-letter is a no-op` |

A queue name that was not declared answers `404`; an invalid `status` or `limit` answers `400`; a malformed item id on a post redirects back with the refusal. Queue **pause and resume have no console form** — they stay on the [admin surface](queues.md#admin-surface) — and the spec list does not show a queue's `paused` state.

### Schedules

`{basePath}/schedules` — needs `ScheduleJournal`.

The list renders every persisted schedule: Id, Trigger (`cron '0 * * * *'` or `one-shot at <instant>`), Zone, Status, Overlap policy, Next due, Last fired, Active run. An empty journal renders an empty state.

Four forms, each taking a schedule id you type into a field — the rows carry no buttons:

| Form | Fields | Applied | Refused — each rendered as the flash |
|---|---|---|---|
| **Pause** / **Resume** | schedule id | `Schedule 'hourly' paused.` | unknown id: `No schedule with id 'ghost' — nothing was changed.`; wrong status: `Schedule 'hourly' cannot transition via resume from its current status.` |
| **Trigger now** | schedule id | `Schedule 'hourly' triggered — run '<workflowId>' claimed for <scheduledAt>.` | unknown id; not `ACTIVE`: `Schedule 'nightly' cannot be triggered from status PAUSED.`; a running tick under overlap `SKIP`: `Schedule 'hourly' already has active run '<workflowId>' (overlap policy SKIP).`; the tick already exists: `Tick '<workflowId>' for schedule 'hourly' has already been triggered.` |
| **Backfill** | schedule id, `from`, `to` (ISO-8601 instants), optional `maxWindow`, `maxTicks` | `Backfill of 'hourly' claimed 3 tick(s) in [<from>, <to>]: <workflowId> @ <scheduledAt>; …` | see below |

Backfill claims the schedule's historical ticks in the inclusive `[from, to]` window with the `BackfillBounds` guardrails surfaced on the form: at most 31 days and 1 000 ticks by default, overridable with `maxWindow` (an ISO-8601 duration) and `maxTicks` (a positive integer). The window is validated **before the journal is consulted** — `from` after `to`, an unparseable instant, a span over `maxWindow`, or a bad bound answers its flash with zero side effects, not even the lookup read — and the journal's own `maxTicks` check surfaces as the flash's reason instead of an error page. The outcome names each claimed tick's workflow id and `scheduledAt` — the first five, then `…and N more.` — and a retried window dedups: `Backfill of 'hourly' claimed 0 new ticks in [<from>, <to>] — every tick in the window was already claimed.` What a backfill does is on the [scheduled workflows](scheduled-workflows.md#backfill-and-trigger-on-demand) page.

There is **no delete form**: deleting a schedule stays on the [admin route](scheduled-workflows.md#admin-http-routes).

### Side effects

`{basePath}/side-effects` — needs `SideEffectResolutionOps`. The face of the [D12](side-effects.md) evidence queue.

One row per side effect whose intent is durably recorded and whose remote outcome is unknown — workflow, step, idempotency key, and age (an ISO-8601 duration such as `PT1M30S`; a record without a creation time shows `unknown`), oldest first. Resolved records stay off the list.

Three forms per row, each posting the operator's verdict from out-of-band evidence ([resolving an unknown outcome](side-effects.md#quick-usage)) back to the list with its outcome as the flash:

| Form | Field | Applied | Refused |
|---|---|---|---|
| **Complete** | `payload` — blank stores `null` | `side effect 'charge' in workflow 'wf-1' resolved as completed` | unknown: `no side effect 'charge' in workflow 'wf-x'`; already resolved: `side effect 'charge' in workflow 'wf-1' is already resolved`; live lease (below) |
| **Fail** | `message` — blank stores `null` | `side effect 'notify' in workflow 'wf-1' resolved as failed` | the same three refusals |
| **Allow retry** | — | `side effect 'ship' in workflow 'wf-1' cleared for retry — the next replay registers a fresh intent` | the same three refusals |

The live-lease refusal, identical for all three: `workflow 'wf-1' currently holds a live lease — resolution of side effect 'charge' in workflow 'wf-1' is refused while a worker may be running`. The row stays on the list.

**`sideEffectMaxKeyAge` is a callout, not a guard.** The engine's `maxKeyAge` is declared at each [`sideEffect { ... }`](side-effects.md#32-workflowcontextsideeffect-surface) call site and is not persisted on the journal row, so the console cannot read it back. Declare it once on `ConsoleConfig.sideEffectMaxKeyAge` — the oldest intent age your call sites accept — and the list marks the rows past it with ` — past maxKeyAge`, under a line stating the declared guardrail. The rule is the engine's own: the age must **strictly exceed** the guardrail, and a key without a creation time counts as expired too. `null` (the default) renders the ages with no callout. The callout changes nothing by itself — it marks rows; the engine is what refuses to reuse an expired key, and the resolution forms render on a marked row like on any other.

### Retention

`{basePath}/retention` — needs `RetentionOps`.

Three blocks, in page order:

- **Scheduled prune** — rendered from what the console can observe, never guessed. With the Ktor `retention { ... }` loop registered in this application it says a loop is active and that its configured retention and batch size are not visible to the console module (a registered loop that is no longer active is reported as stopping). Otherwise it says no loop is visible from the console module: the block is not enabled here, and a host-hosted pruner — the Spring `SuspendoRetentionPruner` — runs where the console cannot observe it. Manual prunes through the form below work either way.
- **Dry run** — a GET form: type a `retention` (an ISO-8601 duration, e.g. `PT168H`) and **Count** answers `Prunable runs at retention PT168H: 3` over `countPrunable`. Deletes nothing ([dry run first](retention.md#dry-run-first)).
- **Prune one batch** — a POST form with `retention` and an optional `batchSize` (default 100, capped at 1000). One submit executes exactly **one** bounded `RetentionOps.prune` and answers `303` back with the honest per-table counts as the flash: `Pruned 1 runs — steps 1, timers 1, signals 0, signal waits 0, side effects 0, queue items 0, events 1 (one bounded batch — there is no prune-all)`. A malformed `retention` or `batchSize` renders the admin route's `400` wording inline.

**There is no prune-all** — no button deletes everything. Every prune deletes at most one bounded batch; a backlog is drained by repeating the submit, and the drain-aware scheduled loop — the host's `retention { ... }` block — owns automation ([journal retention](retention.md#running-a-prune)). The page cannot start, stop, or reconfigure that loop, cannot delete a live run (pruning is terminal-only), and — the console module has no Micrometer dependency — does not report a prune it started to `suspendo.retention.pruned`.

### Metrics

`{basePath}/metrics` — always renders: no page-level capability, each panel item gated on its own, so one missing capability never blanks the page.

| Panel item | Reads | Through |
|---|---|---|
| Steps by status | stored step rows per status — every status rendered, absent ones `0` | `StepStatusCounts` |
| Unknown side effects | intents awaiting operator resolution — the count the `suspendo.sideeffects.unknown` gauge scrapes | `SideEffectResolutionOps` |
| Queues | pending depth and dead count per declared `queueSpecs` | `QueueJournal` |
| Schedules | persisted schedule rows per status | `ScheduleJournal` |
| Open waits | the total across every listed run | `RunQuery` |

Every number is read from the journal when the page is rendered — the console caches no count and reads no meter. The Unknown side effects item links to the [Side effects](#side-effects) list, where the intents are resolved. The open-waits total is the expensive one: `RunQuery` is per-run, so the count queries each listed run's snapshot — the same whole-listing materialization as the Runs page, stated on the page. A missing capability renders its item's notice in place (`This panel needs a journal implementing dev.suspendo.core.QueueJournal — the bound journal does not provide it.`).

The page's **Event-time meters** block lists `suspendo.retention.pruned`, `suspendo.step.schema.mismatch`, and `suspendo.step.duration` — meters recorded when something happens (a completed prune batch, a replay-time schema mismatch, a first-run step completion), which no journal row can replay. They live in the host's metrics system, which the console module does not depend on, so the page **links** them and renders no number for them: with `metricsPath` set each is a link to `<metricsPath>/<meter-name>` (the Micrometer metrics-endpoint convention — `metricsPath = "/actuator/metrics"` links `/actuator/metrics/suspendo.step.schema.mismatch`); with it unset they render as plain names beside a note pointing at the knob. The meters themselves are on the [Metrics](metrics.md) page. The `suspendo.sideeffects.unknown` gauge is not among them: it is a journal count, so the page renders it as a number (above) instead of a link.

There is **no schema-mismatches page** — a mismatch is journaled nowhere as "mismatched", so there is no list to render. The console's whole mismatch surface is the run detail page's Schema hash column and the Result column's drift message — the observable the [`suspendo.step.schema.mismatch` counter](metrics.md#schema-mismatch-counter) counts at replay time.

## Pages at a glance

| Page | Path (under `basePath`) | Needs | In the navigation | Forms |
|---|---|---|---|---|
| Overview | `{basePath}` | — (always) | yes | — |
| Runs | `{basePath}/runs` | `RunListing` | yes | the filter (GET) |
| Run detail | `{basePath}/runs/{workflowId}` | `RunQuery` — the actions also need `AdminWriteOps` | no — follow a Runs row | Retry run, Kill run |
| Queues | `{basePath}/queues` — the items view is `?queue=<name>` | `QueueJournal` | yes | the filter (GET), Requeue, Dead-letter |
| Schedules | `{basePath}/schedules` | `ScheduleJournal` | yes | Pause, Resume, Trigger now, Backfill |
| Side effects | `{basePath}/side-effects` | `SideEffectResolutionOps` | yes | Complete, Fail, Allow retry |
| Retention | `{basePath}/retention` | `RetentionOps` | yes | Count (dry run, GET), Prune one batch |
| Metrics | `{basePath}/metrics` | — (always; each item gated on its own) | yes | — |

Only the Runs listing is paginated — and only in memory; a queue's items view is bounded by its `limit` instead. The Schedules and Side effects lists render whole.

## Console forms and the admin routes

Which admin operation has a console form, and which does not. The two surfaces have separate `basePath`s (`/admin` and `/console` by default) and are enabled independently.

| Admin route | Console | Form |
|---|---|---|
| `GET {basePath}/runs` | [Runs](#runs) | the filter (GET) — in memory, see the ceiling above |
| `GET {basePath}/runs/{workflowId}` | — no separate page: its fields are the Runs row's | — |
| `GET {basePath}/runs/{workflowId}/snapshot` | [Run detail](#run-detail) | — |
| `POST {basePath}/runs/{workflowId}/retry` and `/kill` | [Run detail](#run-detail) | Retry run, Kill run |
| `GET {basePath}/queues` | [Queues](#queues) | — |
| `GET {basePath}/queues/{queueName}/items` | [Queues](#queues) — the items view | the filter (GET) |
| `POST {basePath}/queues/{queueName}/items/{itemId}/requeue` and `/dead-letter` | [Queues](#queues) — the items view | Requeue, Dead-letter |
| `POST {basePath}/queues/{queueName}/pause` and `/resume` | **no console form** | — |
| `GET {basePath}/schedules` | [Schedules](#schedules) | — |
| `POST {basePath}/schedules/{scheduleId}/pause`, `/resume`, `/trigger`, `/backfill` | [Schedules](#schedules) | Pause, Resume, Trigger now, Backfill |
| `POST {basePath}/schedules/{scheduleId}/delete` | **no console form** | — |
| `GET {basePath}/side-effects/unknown` | [Side effects](#side-effects) | — |
| `POST {basePath}/side-effects/{workflowId}/{stepName}/resolve-complete`, `/resolve-fail`, `/allow-retry` | [Side effects](#side-effects) | Complete, Fail, Allow retry |
| `GET {basePath}/retention/count` | [Retention](#retention) | Count (dry run) |
| `POST {basePath}/retention/prune` | [Retention](#retention) | Prune one batch |

The admin routes' JSON contracts are untouched by the console — a script keeps using them; the console is for the operator in a browser.

## What this is NOT

- **Not authenticated.** No login, no user store, no token check, no CSRF tokens ([D25](design-notes.md#core-bets)): the host's middleware or network policy guards the path, and the forms mutate journal state. 0.x ships no CSRF-token machinery — the posture relies on the host's cookie configuration (modern `SameSite=Lax` defaults refuse cross-site form posts); a host with stricter needs wraps the path.
- **Not live.** Freshness is the reload: no live updates, no polling, no auto-refresh, no live tail of a running run.
- **Not a JavaScript app.** Server-rendered HTML that works with JavaScript disabled; no charts, no client-side state.
- **Not a payload browser.** Step rows are payload-less; a result renders only through a registered typed peek, never as a raw payload string.
- **Not a schema-mismatch console.** There is no mismatches page — the Schema hash column and the peek's drift message are the whole surface.
- **Not a prune-all button.** Every prune is one bounded batch; automation belongs to the host's scheduled loop.
- **Not a workflow client.** No form sends a signal or an update, enqueues a queue item, or starts a run — the data plane is the host's own code and HTTP.
- **Not a replacement for the admin routes.** Queue pause/resume and schedule delete have no console form; the JSON routes are unchanged.
- **Not a second server.** It mounts inside the host's own Ktor `Application` and reads the journal in-process — no orchestrator, no admin-HTTP hop.
