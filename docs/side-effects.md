# Exactly-once side effects (D12 — design proposal)

> **Status:** Design proposal for [#48](https://github.com/suspendo-dev/suspendo/issues/48)
> (differentiation bet #1; proposed [D12](design-notes.md#core-bets)). No engine,
> protocol, or schema changes are merged yet; this page frames the fundamental
> impossibility and crash windows, surveys competitor semantics from primary
> sources, and proposes a minimal, honest design for owner review.

**The question:** *My step charges a credit card, sends an email, or calls a
third-party payment API — how do I prevent crash recovery, timeouts, and retries
from executing that external effect twice?*

**The honest answer up front:** True end-to-end **exactly-once** external side
effects are impossible across two independent systems without remote cooperation
(there is no atomic commit protocol shared by Postgres and an arbitrary HTTP
payment gateway or SMTP server). No durable execution engine can un-happen a
request that has already crossed the wire, nor reliably infer whether a timed-out
call committed on the remote side.

**What a durable engine *can* do — and why this is a real differentiation bet:**
Plain `step(...)` in Suspendo ([D2](design-notes.md#core-bets),
[D8](design-notes.md#core-bets), [D11](design-notes.md#core-bets)) — like
Temporal's default Activities, Restate's `runBlock`, and DBOS's `runStep` — is
**at-least-once**: it cannot tell the difference between *"crashed before the
HTTP call left the JVM"* and *"crashed right after Stripe charged the card"*, so
recovery silently re-runs the block. A write-ahead `sideEffect(name,
idempotencyKey) { ... }` primitive does **not** eliminate the unknown-outcome
window — it **makes the window durable, explicit, and inspectable**, letting the
workflow author choose **fail-closed at-most-once execution safety** by default
(refuse automatic re-execution and hand the operator the persisted idempotency
key) or **key-pinned idempotent retry** when the remote API genuinely
deduplicates by key.

## Why Suspendo's current `step(...)` cannot protect non-idempotent effects

Four facts in the current engine (`WorkflowContext.kt`, `Journal.kt`,
`PostgresJournal.kt`) define the baseline:

1. **`lookup(ref)` returns `null` for `RUNNING` rows.** Today `Journal.lookup`
   returns `StepOutcome?` (`Completed` or `Failed`); a row in `RUNNING` state is
   indistinguishable to the step engine from a step that never started, so
   replay unconditionally re-executes the block ([D2](design-notes.md#core-bets)).
2. **Completion is written only *after* the block returns.** A crash between the
   remote API committing and `journal.complete(ref, ...)` leaves the row
   `RUNNING` — recovery adopts the expired lease ([D5](design-notes.md#core-bets))
   and runs the block again with zero memory of the previous attempt.
3. **Timeout does not un-happen anything ([D11](design-notes.md#core-bets)).**
   Per-step `withTimeout` cancels the coroutine cooperatively and journals
   `Failed(timeout message, retryable, attempt)`. Any HTTP request already
   dispatched keeps executing on the remote server while the retry (or a later
   replay) fires a second request on top of it.
4. **External cancellation journals nothing ([D9](design-notes.md#core-bets)).**
   A host shutdown overrun ([D6](design-notes.md#core-bets)) cancels an
   in-flight step coroutine and leaves its row `RUNNING` for another worker to
   adopt and re-run once the lease expires.

---

## 1. Problem taxonomy

Consider a single external call inside a workflow step: the worker records state
in Suspendo's journal (Postgres or SQLite) and sends a mutating request to an
external service (payment gateway, email provider, webhook endpoint). Five crash
and failure windows partition the timeline:

```text
  [W1]           [W2]                [W3]                 [W4]               [W5]
───┼── write ────┼── send HTTP ──────┼── remote commits ──┼── write ─────────┼──►
       intent        request             & sends reply        outcome
                                                              (COMPLETED)
```

### 1.1 Crash windows

| Window | When the failure happens | Remote state | Local journal state | Plain `step()` on replay |
|---|---|---|---|---|
| **W1 — Before intent / before send** | Crash before any network call or intent write | Not executed | Absent (or `RUNNING` with no intent) | Safe to run |
| **W2 — After intent, before remote receives** | Crash after writing intent, before TCP send or on DNS/connect failure | Not executed | Intent recorded, no outcome | Re-runs (safe only by luck) |
| **W3 — In flight (timeout / reset / crash)** | Socket read timeout, per-step `withTimeout` (D11), drain overrun (D6/D9), or SIGKILL while awaiting response | **UNKNOWN** (committed, still running, or dropped) | Intent recorded, no outcome | **Silent retry / possible double-effect** |
| **W4 — After remote committed, before outcome journaled** | Remote charged the card (even returned `200 OK`); JVM dies or DB write fails before `complete(...)` commits | **Committed** | Intent recorded, no outcome (`RUNNING` in plain `step`) | **Guaranteed silent double-effect** |
| **W5 — After outcome journaled** | Crash after `COMPLETED` commits to Postgres | Committed | `COMPLETED(payload)` | Skips block, returns cached payload (**safe**) |

**W3 is the worst case.** A network timeout, TCP reset, or per-step
`withTimeout` leaves the remote state genuinely **unknown** — neither the
crashed worker nor the journal knows whether the card was charged. And from the
journal's point of view after a crash, **W2, W3, and W4 are locally
indistinguishable**: all three produce the exact same durable evidence
(*"an attempt was authorized to run, and no outcome was recorded"*).

### 1.2 Non-idempotent remote APIs

Many real-world integrations do not accept an idempotency key at all:

- **Email / SMS gateways** (raw SMTP, older notification providers) — every
  accepted `POST` sends another message.
- **Outbound webhooks** — receivers often append events without deduplicating
  delivery IDs.
- **Legacy ERP, SOAP, and banking rails** — mutating endpoints keyed only by
  auto-generated server IDs.

For these APIs, **at-least-once replay is unacceptable**: a silent retry in W3
or W4 sends duplicate emails or initiates duplicate transfers. When the outcome
is unknown, the only honest automated action is to **stop and surface the
uncertainty** (at-most-once execution safety) so an operator or provider-specific
reconciler can check remote state before deciding whether to advance or retry.

### 1.3 Split-brain / expired lease during slow remote calls (D5)

Even without a process crash, Suspendo's lease-based recovery
([D5](design-notes.md#core-bets)) introduces a concurrent-execution window:

1. Worker A leases step `"charge"`, starts an HTTP call to the payment gateway,
   and pauses (long GC pause, network partition to Postgres, or heartbeat
   starvation) past `lease_until`.
2. Worker B calls `PostgresJournal.claimNext`, sees `lease_until <= now()`,
   adopts the workflow, and reaches `"charge"` while Worker A's HTTP request is
   **still in flight** to the gateway.

Under plain `step()`, Worker B fires a **concurrent** second charge. A
write-ahead intent row keyed by `PRIMARY KEY (workflow_id, step_name)` blocks
Worker B from blindly executing under a fail-closed policy (and under an
idempotent-retry policy ensures Worker B reuses Worker A's exact
`idempotency_key`, pushing mutual exclusion onto the remote API's key lock).

### 1.4 Duplicate-detection limits — why idempotency keys are not a silver bullet

Even when a remote API explicitly supports idempotency keys, four operational
limits remain:

1. **Finite remote retention TTL.** Remote servers do not store keys forever.
   Stripe API v1 automatically prunes keys after **24 hours** (API v2 after
   **30 days**) — reusing a key after pruning creates a **brand-new charge**
   ([Stripe — Idempotent requests](https://docs.stripe.com/api/idempotent_requests),
   [Stripe — Low-level HTTP errors](https://docs.stripe.com/error-low-level#idempotency)).
   A workflow delayed across a weekend outage or manual triage past that TTL
   will silently double-charge if retried blindly.
2. **Non-deterministic key generation on replay.** Generating
   `UUID.randomUUID()` *inside* a step block produces a brand-new key on every
   crash recovery or retry, silently defeating remote deduplication. The key
   must be derived deterministically or persisted **before** the first attempt.
3. **Cached errors vs partial execution.** Under Stripe API v1, once endpoint
   execution begins, Stripe caches the response status and body **including
   `500` server errors** — retrying with the same key replays the cached `500`
   indefinitely. Stripe API v2 specifically changed this to retry failed/partial
   work under the same key without repeating committed sub-operations
   ([Stripe — API v2 Overview](https://docs.stripe.com/api-v2-overview#idempotency)).
4. **Payload drift and concurrent-request conflicts.** Stripe validates that a
   retried request carries identical parameters to the original request (re-reading
   mutable DB rows or embedding `Instant.now()` in the body breaks retry), and
   rejects overlapping requests with a concurrent-execution conflict when Worker
   B retries while Worker A's call is still running on the remote server.

---

## 2. Patterns survey (primary sources)

### 2.1 Remote idempotency keys (Stripe-style)

The client attaches an `Idempotency-Key` header (up to 255 characters, no PII)
to mutating `POST` requests. The remote server stores the key alongside its
execution result and returns the stored outcome on duplicate submissions
([Stripe — Idempotent requests](https://docs.stripe.com/api/idempotent_requests)).

- **What the user must provide:** A stable key persisted *before* the first
  send, identical request parameters across retries, an API that actually
  implements idempotency keys, and retry completion within the provider's key
  retention window (24h in Stripe v1, 30d in v2).
- **What failure modes remain:** Non-idempotent APIs (SMTP, legacy endpoints),
  expired TTLs, cached `500` poisoning (Stripe v1), and payload drift between
  attempts.
- **What the engine guarantees vs documents away:** The remote server guarantees
  deduplication within its TTL window; without engine support, the caller must
  independently persist the key before sending so replays never mint a new key.

### 2.2 Journal-intent-then-execute (write-ahead reservation)

Before touching the external system, the engine durably inserts an **intent**
row carrying `(workflow_id, step_name, idempotency_key, INTENT_RECORDED)`. Only
after that write commits does the worker execute the remote call, passing the
persisted `idempotency_key`. On return, the engine transitions the row to
`COMPLETED(payload)` (or `FAILED` when the call is known not to have committed).

- **What the user must provide:** Either an operator/reconciler workflow to
  resolve `INTENT_RECORDED` rows (for non-idempotent APIs) or an explicit
  declaration that the remote API deduplicates by `idempotency_key` (for
  idempotent APIs).
- **What failure modes remain:** W2, W3, and W4 are still locally
  indistinguishable. A crash in **W2** (after intent commit, before HTTP bytes
  leave the worker) produces a **false-positive unknown outcome** under a
  fail-closed policy — the run pauses for verification even though the card was
  never charged. That trade-off is deliberate: a false-positive pause is
  recoverable, whereas a silent double-charge is not.
- **What the engine guarantees vs documents away:** The engine guarantees that
  a crash or timeout in W3/W4 **never silently double-executes** under the
  default policy, and that the exact `idempotency_key` sent on attempt 1 is
  durably preserved for either reconciliation or key-pinned retry. It explicitly
  does *not* claim to resolve unknown remote state automatically.

### 2.3 Temporal: Regular Activities vs Local Activities

Temporal models external work as Activities scheduled from deterministic
Workflows ([Temporal — Activities](https://docs.temporal.io/activities),
[Temporal — Activity Execution](https://docs.temporal.io/activity-execution)):

- **Regular Activities** are durably tracked through the Temporal Service
  (`ScheduleActivityTask` → Activity Task Queue → `ActivityTaskCompleted`).
  Crucially, Temporal's default `RetryPolicy` sets `maximumAttempts = 0`
  (**unlimited retries**)
  ([Temporal — Retry Policies](https://docs.temporal.io/encyclopedia/retry-policies)).
  Activities are explicitly **at-least-once**: Temporal's own error-handling
  guide advises authors to make Activities idempotent by deriving an external
  idempotency key from `Workflow Run ID + Activity ID`
  ([Temporal — Make Activities Idempotent](https://docs.temporal.io/develop/python/best-practices/error-handling#make-activities-idempotent)).
  To enforce at-most-once *dispatch*, the user must explicitly configure
  `maximumAttempts = 1`; if the worker then crashes or exceeds
  `StartToCloseTimeout`, Temporal records `ActivityTaskTimedOut` with an unknown
  outcome and returns control to Workflow code to reconcile or compensate
  ([Temporal — Detecting Activity Failures](https://docs.temporal.io/encyclopedia/detecting-activity-failures)).
- **Local Activities** execute in-process on the Workflow Worker and **only
  become durable when the enclosing Workflow Task finishes and writes a
  `MarkerRecorded` event**
  ([Temporal — Local Activity](https://docs.temporal.io/local-activity)). Until
  that Workflow Task completes, execution exists solely in worker memory — a
  worker crash re-runs even *completed* Local Activities. Temporal explicitly
  warns against using Local Activities for non-idempotent network calls.

- **What the user must provide:** Remote idempotency keys (or explicit
  `maximumAttempts = 1` + manual/Saga reconciliation in Workflow code) and
  careful `StartToCloseTimeout` / heartbeat tuning.
- **What failure modes remain:** Default infinite retries double-execute any
  non-idempotent Activity on W3/W4 crashes or `StartToCloseTimeout`; even with
  `maximumAttempts = 1`, W3/W4 still ends in an unknown-outcome timeout.
- **What the engine guarantees vs documents away:** Temporal guarantees durable
  task dispatch, completion recording, and configurable retry caps, but pushes
  external side-effect idempotency entirely onto Activity authors.

### 2.4 Restate: `Restate.run` / `runBlock` and durable-write markers

In Restate's Java/Kotlin SDK, non-deterministic external calls are wrapped in
`Restate.run` (Java) / `runBlock` (Kotlin) — called `ctx.run` in
TypeScript/Python/Go, and `ctx.sideEffect` in earlier 0.x SDKs (note: JobRunr v8
is the JVM engine that uses the name `runStepOnce`)
([Restate — Durable Steps](https://docs.restate.dev/develop/java/durable-steps),
[Restate — Actions](https://docs.restate.dev/foundations/actions)).

Inspecting Restate's actual service protocol and shared core VM reveals a subtle
and important detail:

- **Two-phase protocol messages with durable-write ordering:** Restate's
  protocol splits a `run` block into two distinct frames —
  `RunCommandMessage` (recording that a `run` block was entered at command index
  `k`) and `ProposeRunCompletionMessage` → `ProposeRunCompletionAckMessage` /
  `RunCompletionNotificationMessage`
  ([`protocol.proto`](https://github.com/restatedev/sdk-shared-core/blob/main/service-protocol/dev/restate/service/protocol.proto)).
  The SDK awaits replication acknowledgment before letting handler code proceed
  past `runBlock`, guaranteeing **durable-write ordering**: a downstream step
  never runs on an unpersisted result.
- **Still unconditionally at-least-once on crash:** Even though
  `RunCommandMessage` is already in the journal on replay, Restate's `SysRun`
  state-machine transition checks whether a matching
  `RunCompletionNotificationMessage` exists; if the completion is absent (W3/W4
  crash or inactivity timeout), it sets `needs_execution = true` and
  **re-executes the closure**
  ([`sdk-shared-core` `src/vm/transitions/journal.rs`](https://github.com/restatedev/sdk-shared-core/blob/main/src/vm/transitions/journal.rs)).
  Moreover, Restate treats all non-`TerminalException` errors as transient and
  retries by default (indefinitely when no server retry policy is configured)
  ([Restate — Error Handling](https://docs.restate.dev/guides/error-handling)).
- **Where Restate genuinely helps:** (1) `Restate.random().nextUUID()` /
  `ctx.rand.uuidv4()` gives handlers a deterministic UUID that stays identical
  across retries for use as a Stripe-style `Idempotency-Key`; (2) calls *between
  two Restate services* route through Restate Server's journal and achieve
  end-to-end idempotency ([Restate — Request Lifecycle](https://docs.restate.dev/guides/request-lifecycle)).

- **What the user must provide:** Generate a deterministic key with
  `Restate.random().nextUUID()` and pass it to an idempotent external API, or
  throw `TerminalException` + compensate via Sagas when retries exhaust.
- **What failure modes remain:** Any external non-idempotent API inside
  `runBlock` will double-execute on a W3/W4 crash or inactivity timeout —
  Restate has no built-in "intent-without-outcome → pause for reconciliation"
  policy.
- **What the engine guarantees vs documents away:** Guarantees durable-write
  ordering, deterministic UUID generation, and Restate-to-Restate idempotency;
  documents away external third-party idempotency onto the user.

### 2.5 DBOS: `@Transaction` (Datasource) vs `@Step` (`runStep`)

DBOS is Suspendo's closest architectural peer (embedded Postgres-backed library,
no required external orchestrator —
[DBOS — Architecture](https://docs.dbos.dev/architecture)). DBOS splits side
effects cleanly into two primitives with fundamentally different guarantees:

1. **Database operations (`Datasource` / `@Transaction`) — genuinely
   exactly-once:** DBOS wraps a PostgreSQL/SQLite datasource and commits the
   user's application SQL together with its own `datasource_outputs` checkpoint
   row inside the **same local ACID transaction**
   ([DBOS Python — Transactions & Datasources](https://docs.dbos.dev/python/tutorials/transaction-tutorial)).
   If the process crashes before commit, neither happened; after commit, both
   happened. This eliminates W2–W4 completely — **strictly for tables inside
   that single database**, never for Stripe or SMTP.
2. **External calls (`@Step` / `runStep`) — strictly at-least-once, with no
   write-ahead intent:** Inspecting `dbos-transact-java`'s
   `DBOSExecutor.runStepInternal` confirms that DBOS calls
   `systemDatabase.checkStepResult(...)`, invokes `step.execute()` **without
   writing any pre-execution intent row**, and records the output/error in
   `operation_outputs` only *after* `step.execute()` finishes (or exhausts
   retries)
   ([`DBOSExecutor.java`](https://github.com/dbos-inc/dbos-transact-java/blob/main/transact/src/main/java/dev/dbos/transact/execution/DBOSExecutor.java),
   [DBOS Java — Steps](https://docs.dbos.dev/java/tutorials/step-tutorial)). A
   crash in W3 or W4 leaves **zero trace** in `operation_outputs`; recovery
   silently re-executes the step.
3. **Workflow IDs (`withWorkflowId`)** deduplicate *caller invocations* of a
   workflow (returning the existing handle), not external side effects inside a
   crashed step ([DBOS Java — Workflows](https://docs.dbos.dev/java/tutorials/workflow-tutorial)).

- **What the user must provide:** Use `@Transaction` / `Datasource` for local
  Postgres mutations; supply remote idempotency keys for all external `@Step`
  calls.
- **What failure modes remain:** Zero write-ahead record for external steps —
  any crash in W3/W4 silently double-executes non-idempotent APIs.
- **What the engine guarantees vs documents away:** Guarantees true exactly-once
  only for co-located SQL transactions; documents away external step
  idempotency as at-least-once.

### 2.6 Survey comparison

| Pattern / Engine | Write-ahead intent before external call? | Default on W3/W4 crash or timeout | Non-idempotent remote API safety | What user must provide |
|---|---|---|---|---|
| **Stripe-style idempotency key (alone)** | No (unless client persists key first) | Caller-dependent | None (requires remote support) | Persisted key, identical payload, retry within TTL (24h v1 / 30d v2) |
| **Temporal Regular Activity** | Schedules task (`ActivityTaskScheduled`); retries unlimited by default | **Re-executes** (at-least-once); `ActivityTaskTimedOut` if `maximumAttempts = 1` | Only via `maximumAttempts = 1` + workflow reconciliation | Idempotency key (`RunId + ActivityId`) or `maximumAttempts = 1` + Saga |
| **Temporal Local Activity** | **No** (`MarkerRecorded` only when Workflow Task ends) | **Re-executes** even already-completed local activities | None (explicitly unsupported) | Must be short and idempotent |
| **Restate `runBlock` / `ctx.run`** | Writes `RunCommandMessage`, awaits `ProposeRunCompletionAckMessage` | **Re-executes** closure if completion notification missing | None for external APIs (safe only for Restate-to-Restate calls) | `Restate.random().nextUUID()` + idempotent remote API, or Saga |
| **DBOS `runStep`** | **No** (writes `operation_outputs` only *after* return) | **Re-executes** silently (no trace in `operation_outputs`) | None (`@Transaction` covers local SQL only) | Remote idempotency key for `@Step`; co-located DB for `@Transaction` |
| **Suspendo proposed `sideEffect` (D12)** | **Yes** (`INTENT_RECORDED` + persisted key committed *before* call) | **`FAIL_WITH_MANUAL_RESOLUTION`** (default) or key-pinned `IDEMPOTENT_RETRY` | **Fail-closed at-most-once execution safety** (no silent double-effect) | Manual/reconciler resolution for unknown outcomes, or declare remote idempotency |

---

## 3. Design proposal for Suspendo (D12)

### Design goals and posture

1. **Keep `step(...)` untouched.** Plain `step(...)` retains its exact
   [D2](design-notes.md#core-bets) / [D8](design-notes.md#core-bets) /
   [D11](design-notes.md#core-bets) at-least-once semantics and zero extra
   database round-trips. Users opt into write-ahead intent journaling *only* on
   the specific steps that mutate external systems (`charge`, `send-email`,
   `create-shipment`).
2. **Optional backend capability — `AdminWriteOps` style.** Follow the same
   protocol split Suspendo already uses for `AdminWriteOps`, `RunListing`, and
   `StepStatusCounts`: define `SideEffectJournal` in `suspendo-core` as an
   optional capability interface rather than forcing every minimal `Journal`
   implementation to support it. Backends that support it (`PostgresJournal`,
   `SqliteJournal`, `InMemoryJournal`) implement `SideEffectJournal`. Calling
   `sideEffect(...)` against a backend that does not implement it fails fast
   with `UnsupportedOperationException` (same fail-fast posture as
   `TimerJournal` — **never** silently downgrade a `sideEffect` into an
   at-least-once `step`).
3. **Fail-closed default, explicit opt-in for retry.** When replay finds an
   intent without a recorded outcome, the default policy is
   `FAIL_WITH_MANUAL_RESOLUTION`: refuse automatic re-execution and surface the
   persisted `idempotencyKey`. Automatic re-execution (`IDEMPOTENT_RETRY`)
   requires an explicit opt-in at the call site where the author attests that
   the remote API honors the persisted key.
4. **Preserve D3 and D9 invariants.** `StepStatus` stays `RUNNING` / `COMPLETED`
   / `FAILED`; side-effect intent state lives in its own additive table
   (`suspendo_side_effect_journal`), updated **in the same database transaction**
   as `suspendo_step_journal` where the backend supports transactions.

### 3.1 Protocol capability (`suspendo-core`)

```kotlin
public enum class SideEffectStatus {
    /** Intent + idempotency key durably recorded before the external call; outcome not yet known. */
    INTENT_RECORDED,

    /** External call succeeded (or was operator-resolved as succeeded); terminal, never overwritten. */
    COMPLETED,

    /** External call was definitively verified/resolved as failed (not committed externally). */
    FAILED,
}

public data class SideEffectRecord(
    public val ref: StepRef,
    public val idempotencyKey: String,
    public val status: SideEffectStatus,
    public val payload: String? = null,
    public val errorMessage: String? = null,
)

/**
 * Optional backend capability for write-ahead side-effect journaling (design notes, D12).
 *
 * Deliberately separate from [Journal] — the same pattern as [AdminWriteOps] and [RunListing].
 * Backends that support transactional intent recording (`PostgresJournal`, `SqliteJournal`,
 * `InMemoryJournal`) implement this interface; backends that do not fail fast with
 * `UnsupportedOperationException` when a workflow invokes [WorkflowContext.sideEffect].
 */
public interface SideEffectJournal {

    /** Returns the recorded side-effect state for [ref], or `null` if no intent was ever written. */
    public suspend fun lookupSideEffect(ref: StepRef): SideEffectRecord?

    /**
     * Atomically inserts an [SideEffectStatus.INTENT_RECORDED] record for [ref] with
     * [idempotencyKey] if no record exists yet, and returns the committed record —
     * transactional with the paired `suspendo_step_journal` RUNNING/lease row where
     * the backend supports it.
     *
     * Return value distinguishes first-writer vs replay/race:
     * - `created = true`: this caller recorded the intent and may dispatch the external call.
     * - `created = false`: an intent (or completed/failed outcome) already existed; the caller
     *   receives the existing canonical [SideEffectRecord] (including its original `idempotencyKey`).
     */
    public suspend fun recordIntent(ref: StepRef, idempotencyKey: String): IntentRegistration

    /**
     * Guarded transition to [SideEffectStatus.COMPLETED] with [payload], transactional
     * with `suspendo_step_journal` completion where supported. Terminal: an existing
     * `COMPLETED` record is never overwritten.
     */
    public suspend fun completeSideEffect(ref: StepRef, payload: String?)

    /**
     * Records a known failure (used when the side effect is paused for manual resolution
     * or explicitly resolved as failed). Leaves an existing `COMPLETED` record untouched.
     */
    public suspend fun failSideEffect(ref: StepRef, message: String?)
}

public data class IntentRegistration(
    public val record: SideEffectRecord,
    public val created: Boolean,
)
```

Returning `IntentRegistration(record, created)` from an atomic
insert-if-absent (`INSERT ... ON CONFLICT (workflow_id, step_name) DO NOTHING` +
read-back in one transaction) solves two problems at once:

1. **Split-brain lease expiry (section 1.3):** If Worker A recorded intent and
   stalled past `lease_until`, Worker B calling `recordIntent` observes
   `created = false` with `status = INTENT_RECORDED` and Worker A's exact
   `idempotencyKey`. Under `FAIL_WITH_MANUAL_RESOLUTION`, Worker B refuses to
   fire a concurrent second charge; under `IDEMPOTENT_RETRY`, Worker B is forced
   to pass Worker A's persisted key rather than minting a new one.
2. **Non-deterministic key protection:** Even if a caller passes a freshly
   generated key (`UUID.randomUUID().toString()`), `recordIntent` pins the
   first committed key forever and hands that canonical `persistedKey` back into
   the block on every subsequent replay.

### 3.2 `WorkflowContext.sideEffect(...)` surface

```kotlin
public enum class SideEffectRecoveryPolicy {
    /**
     * Default (fail-closed, at-most-once execution safety): if an intent exists
     * without a recorded outcome, refuse automatic re-execution and throw
     * [SideEffectOutcomeUnknownException] with the persisted idempotency key.
     */
    FAIL_WITH_MANUAL_RESOLUTION,

    /**
     * Opt-in: the workflow author declares that the remote API deduplicates
     * requests by the persisted idempotency key within the recovery window.
     * Replay and configured retries re-execute the block with the same persisted key.
     */
    IDEMPOTENT_RETRY,
}

public class SideEffectOutcomeUnknownException(
    public val workflowId: WorkflowId,
    public val stepName: String,
    public val idempotencyKey: String,
    cause: Throwable? = null,
) : SuspendoException(
    "Side effect '$stepName' in workflow '$workflowId' has recorded intent " +
        "(idempotencyKey='$idempotencyKey') with unknown outcome; manual or " +
        "reconciler resolution required",
    cause,
)

// Member on WorkflowContext:
public suspend fun sideEffect(
    name: String,
    idempotencyKey: String = "${workflowId.value}:$name",
    onUnknownOutcome: SideEffectRecoveryPolicy = SideEffectRecoveryPolicy.FAIL_WITH_MANUAL_RESOLUTION,
    timeout: KotlinDuration = KotlinDuration.INFINITE,
    retry: RetryPolicy = RetryPolicy.none,
    block: suspend (persistedKey: String) -> String?,
): String?
```

### 3.3 Exact state machine and interaction with D8, D9, and D11

| State / Event | Behavior under `FAIL_WITH_MANUAL_RESOLUTION` (default) | Behavior under `IDEMPOTENT_RETRY` (opt-in) |
|---|---|---|
| **Invalid config (`retry.maxAttempts > 1`)** | Fails fast with `IllegalArgumentException` at call site (cannot both refuse retry and request retries) | Allowed; shares D8 backoff & attempt budget |
| **Duplicate `name` in same invocation** | Throws `DuplicateStepException` (shares `declaredStepNames` with `step`) | Throws `DuplicateStepException` |
| **Backend lacks `SideEffectJournal`** | Fails fast with `UnsupportedOperationException` | Fails fast with `UnsupportedOperationException` |
| **Replay finds `COMPLETED`** | Returns recorded `payload`; `block` never runs | Returns recorded `payload`; `block` never runs |
| **No record yet (`recordIntent` returns `created = true`)** | Persists `INTENT_RECORDED` + `idempotencyKey`, runs `block(persistedKey)` | Persists `INTENT_RECORDED` + `idempotencyKey`, runs `block(persistedKey)` |
| **`block` returns normally** | `completeSideEffect(ref, payload)` → `COMPLETED`; returns `payload` | `completeSideEffect(ref, payload)` → `COMPLETED`; returns `payload` |
| **`block` throws exception** | Record stays **`INTENT_RECORDED`** (transport errors like `SocketTimeoutException` leave remote state unknown); marks paired step row paused/non-adoptable and throws `SideEffectOutcomeUnknownException(..., cause = ex)` | Journals D8 retry attempt, waits `delayFn`, retries `block(persistedKey)` with the **exact same `persistedKey`**; if exhausted, record stays `INTENT_RECORDED` and throws `StepRetriesExhaustedException` (or original error when `maxAttempts == 1`) |
| **Per-step `timeout` fires (D11)** | Record stays **`INTENT_RECORDED`** (timeout does not un-happen the call); marks paired step row paused/non-adoptable and throws `SideEffectOutcomeUnknownException(..., cause = StepTimedOutException)` | Record stays `INTENT_RECORDED`; counts as D8/D11 attempt and retries with **same `persistedKey`** if attempts remain |
| **External coroutine cancellation (D9)** | Propagates `CancellationException` immediately without touching `INTENT_RECORDED` (D9 minimal cancellation journaling) | Propagates `CancellationException` immediately without touching `INTENT_RECORDED` |
| **Replay finds `INTENT_RECORDED` (`created = false`)** | **Never runs `block`**; marks paired step row paused/non-adoptable and throws `SideEffectOutcomeUnknownException` carrying `persistedKey` | Re-runs `block(persistedKey)` using the **persisted** `idempotencyKey` (up to `retry.maxAttempts`) |
| **Replay finds `FAILED` (operator-resolved)** | Throws `SideEffectFailedException` (or re-runs only after explicit `allowRetry`) | Re-runs only after explicit `allowRetry` (or surfaces failure) |

### 3.4 Preventing `PostgresWorker.claimNext` hot-loops + Resolution capability

A crucial operational detail in Suspendo's lease-recovery model
([D5](design-notes.md#core-bets)): if a worker catches
`SideEffectOutcomeUnknownException` on an unresolved `INTENT_RECORDED` row and
leaves the paired `suspendo_step_journal` row `RUNNING` (or `FAILED` with
`retryable = true`), `PostgresJournal.claimNext` would immediately re-claim the
workflow in a tight loop once the lease expires.

To prevent spin-loops cleanly without changing `StepStatus`:

- **Additive table (`suspendo_side_effect_journal`):**

```sql
CREATE TABLE IF NOT EXISTS suspendo_side_effect_journal (
    workflow_id     text        NOT NULL,
    step_name       text        NOT NULL,
    idempotency_key text        NOT NULL,
    status          text        NOT NULL CHECK (status IN ('INTENT_RECORDED', 'COMPLETED', 'FAILED')),
    payload         jsonb       NULL,
    error_message   text        NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workflow_id, step_name)
);

CREATE INDEX IF NOT EXISTS suspendo_side_effect_unknown
    ON suspendo_side_effect_journal (updated_at ASC)
    WHERE status = 'INTENT_RECORDED';
```

- **Transactional pairing on Postgres:** `recordIntent` inserts
  `INTENT_RECORDED` into `suspendo_side_effect_journal` and marks/leases the
  matching `suspendo_step_journal` row `RUNNING` **in one JDBC transaction**.
  `completeSideEffect` marks both tables `COMPLETED` **in one JDBC transaction**.
- **Stopping `claimNext` on unresolved unknown outcomes:** When
  `FAIL_WITH_MANUAL_RESOLUTION` pauses a run on `INTENT_RECORDED`, the paired
  `suspendo_step_journal` row is parked non-adoptably (`status = 'FAILED'`,
  `retryable = false`, `error_message = 'side effect outcome unknown'`, lease
  cleared — excluded from `claimNext` just like admin `kill`'s sentinel, while
  the `suspendo_side_effect_journal` row remains `INTENT_RECORDED` in the
  partial index for operator/reconciler discovery).
- **Resolution capability (`SideEffectResolutionOps`, companion to `AdminWriteOps`):**
  Once an operator or provider-specific reconciliation job queries the remote
  API using `idempotency_key`, it calls one of three lease-guarded operations
  (refusing live-leased runs with `AdminWriteResult.LIVE_LEASE`, matching
  `AdminWriteOps` in [#32](https://github.com/suspendo-dev/suspendo/pull/32)):
  1. `resolveCompleted(ref, payload)` — remote confirmed the effect *did*
     happen; marks `suspendo_side_effect_journal` and `suspendo_step_journal`
     `COMPLETED(payload)` so the next worker adoption resumes at the step *after*
     the side effect.
  2. `resolveFailed(ref, reason)` — remote confirmed the effect did *not* happen
     and should stay aborted; marks `suspendo_side_effect_journal` `FAILED`.
  3. `allowRetry(ref)` — remote confirmed the request never arrived (e.g., W2
     crash before TCP send); deletes/resets the `INTENT_RECORDED` row and makes
     the step adoptable again so the next replay executes cleanly.

### 3.5 What this design explicitly does NOT solve

Be clear about the boundary — this proposal manages the window, it does **not**
eliminate it:

1. **Unknown-outcome timeouts and W3/W4 crashes still require external truth.**
   If the JVM dies mid-HTTP-call to a payment gateway, Suspendo cannot know
   whether the charge settled. Under `FAIL_WITH_MANUAL_RESOLUTION`, a human or a
   provider-specific reconciler must query the remote system using
   `idempotencyKey` and call `resolveCompleted` / `allowRetry`.
2. **It does not make a non-idempotent remote API idempotent.** Passing
   `IDEMPOTENT_RETRY` for an SMTP mailer or an endpoint that ignores
   `persistedKey` will still duplicate the side effect on retry — `IDEMPOTENT_RETRY`
   is an explicit declaration by the workflow author, not a server-side
   guarantee.
3. **It does not defeat expired remote idempotency-key TTLs.** If a run pauses
   or backs off longer than the remote provider's key window (e.g., >24 hours on
   Stripe API v1), retrying with `persistedKey` under `IDEMPOTENT_RETRY` will be
   treated by Stripe as a new request. (A future `maxKeyAge: Duration?` guard
   against `created_at` is noted in Section 5.)
4. **It does not guard against payload drift across replays.** If the workflow
   computes a different charge amount or mutable timestamp inside `block` on
   replay, remote idempotency-key validation (like Stripe's parameter check)
   will reject the retry. Inputs to `sideEffect` should be computed in an
   earlier durable `step(...)`.
5. **It does not provide automated provider-specific reconciliation.** Querying
   Stripe's Charges API vs PayPal vs an internal ledger is provider-specific;
   Suspendo provides the durable `idempotencyKey`, the `suspendo_side_effect_unknown`
   partial index, and the `SideEffectResolutionOps` levers.
6. **It is not a local-database `@Transaction` primitive.** For mutations inside
   the *same* Postgres database as Suspendo's journal, DBOS-style co-located
   ACID transactions (sharing a JDBC `Connection` so application SQL and the
   journal row commit atomically) achieve true exactly-once without an unknown
   window. That is a separate, complementary mechanism tracked outside D12.

---

## 4. Worked example: credit-card charge across every crash window

Consider an order workflow (`WorkflowId("order-42")`) that loads an immutable
order snapshot in a normal step, charges the card in a `sideEffect`, and emails
a receipt afterward:

```kotlin
// Mode A: Legacy / non-idempotent payment gateway (default: FAIL_WITH_MANUAL_RESOLUTION)
Suspendo.workflow(WorkflowId("order-42"), journal) {
    val orderJson = step("load-order") { orders.loadSnapshotJson("order-42") }
    val receiptJson = sideEffect(
        name = "charge-card",
        idempotencyKey = "order-42:charge-card",
        timeout = 30.seconds,
        // onUnknownOutcome defaults to SideEffectRecoveryPolicy.FAIL_WITH_MANUAL_RESOLUTION
    ) { persistedKey ->
        legacyGateway.charge(orderJson, referenceId = persistedKey)
    }
    step("send-receipt", retry = Backoff.exponential()) {
        mailer.sendReceipt(orderJson, receiptJson)
    }
}

// Mode B: Stripe-like gateway honoring Idempotency-Key (opt-in: IDEMPOTENT_RETRY)
Suspendo.workflow(WorkflowId("order-42"), journal) {
    val orderJson = step("load-order") { orders.loadSnapshotJson("order-42") }
    val receiptJson = sideEffect(
        name = "charge-card",
        idempotencyKey = "order-42:charge-card",
        onUnknownOutcome = SideEffectRecoveryPolicy.IDEMPOTENT_RETRY,
        timeout = 30.seconds,
        retry = Backoff.exponential(maxAttempts = 3),
    ) { persistedKey ->
        stripe.createCharge(orderJson, idempotencyKey = persistedKey)
    }
    step("send-receipt", retry = Backoff.exponential()) {
        mailer.sendReceipt(orderJson, receiptJson)
    }
}
```

Here is what happens in every failure window after `"load-order"` is `COMPLETED`:

### W1 — Crash before `recordIntent` commits

- **Journal state:** No row for `("order-42", "charge-card")` in
  `suspendo_side_effect_journal`.
- **Replay (Mode A & Mode B):** `recordIntent` inserts
  `("order-42", "charge-card", "order-42:charge-card", INTENT_RECORDED)` with
  `created = true`, executes the charge once, and writes `COMPLETED(receiptJson)`.
- **Outcome:** Charged **once**. Zero manual work.

### W2 — Crash after `recordIntent` commits, before HTTP bytes leave the worker

- **Journal state:** `("order-42", "charge-card", "order-42:charge-card", INTENT_RECORDED)`.
  Gateway never saw a request.
- **Replay (Mode A — `FAIL_WITH_MANUAL_RESOLUTION`):** `recordIntent` returns
  `created = false`, `status = INTENT_RECORDED`. Engine refuses to run the block
  and throws `SideEffectOutcomeUnknownException("order-42", "charge-card",
  "order-42:charge-card")`. Worker parks the run (no hot-loop). Operator checks
  the gateway for `"order-42:charge-card"`, sees **no charge**, and calls
  `allowRetry(StepRef("order-42", "charge-card"))`. Next worker adoption runs
  the charge cleanly.
  *(False-positive pause — safe, never double-charged.)*
- **Replay (Mode B — `IDEMPOTENT_RETRY`):** `recordIntent` returns
  `created = false` with `persistedKey = "order-42:charge-card"`. Engine runs
  `stripe.createCharge(..., idempotencyKey = "order-42:charge-card")`. Stripe
  has never seen the key, charges once, and engine commits `COMPLETED`.
- **Outcome:** Charged **once** in both modes.

### W3 — In-flight socket timeout or per-step `timeout = 30.seconds` (D11)

- **Journal state:** `("order-42", "charge-card", "order-42:charge-card", INTENT_RECORDED)`.
  The gateway **may or may not** have settled the charge.
- **Mode A (`FAIL_WITH_MANUAL_RESOLUTION`):** `withTimeout(30.seconds)` cancels
  the coroutine; the row stays `INTENT_RECORDED`, the paired step row is parked
  non-adoptably, and the workflow surfaces `SideEffectOutcomeUnknownException`
  with `cause = StepTimedOutException` and `idempotencyKey = "order-42:charge-card"`.
  **No retry fires.** Operator queries the legacy gateway by reference
  `"order-42:charge-card"`:
  - If settled → calls `resolveCompleted(ref, receiptJson)`; workflow resumes
    straight to `"send-receipt"`.
  - If not settled → calls `allowRetry(ref)` (or `resolveFailed(ref, ...)`).
- **Mode B (`IDEMPOTENT_RETRY`):** Attempt 1 times out; engine waits backoff and
  retries with the **exact same `persistedKey = "order-42:charge-card"`**. If
  attempt 1 already settled on Stripe, Stripe returns the original charge
  receipt without charging again; if attempt 1 was dropped in flight, Stripe
  executes it now. If all 3 attempts time out, the row remains `INTENT_RECORDED`
  so an operator can still inspect `"order-42:charge-card"` later.
- **Outcome:** Zero silent double-charges in Mode A; deduplicated by Stripe in
  Mode B (within Stripe's key TTL).

### W4 — Gateway charged the card and returned `200 OK`, JVM dies before `completeSideEffect` commits

- **Journal state:** `("order-42", "charge-card", "order-42:charge-card", INTENT_RECORDED)`.
  Card **is already charged**.
- **Plain `step()` (today's baseline):** Re-executes the block on replay →
  **double-charges the customer**.
- **Mode A (`FAIL_WITH_MANUAL_RESOLUTION`):** Replay sees `INTENT_RECORDED`,
  **refuses to run `legacyGateway.charge` a second time**, and surfaces
  `SideEffectOutcomeUnknownException` with `"order-42:charge-card"`. Operator
  verifies the settled charge and calls `resolveCompleted(ref, receiptJson)`.
  Workflow resumes at `"send-receipt"`.
- **Mode B (`IDEMPOTENT_RETRY`):** Replay re-sends `"order-42:charge-card"` to
  Stripe; Stripe returns the cached receipt from attempt 1 without charging a
  second time, and Suspendo commits `COMPLETED(receiptJson)`.
- **Outcome:** Plain `step()` double-charges; **both Mode A and Mode B prevent
  the duplicate charge**.

### W5 — Crash after `completeSideEffect` commits

- **Journal state:** `("order-42", "charge-card", "order-42:charge-card", COMPLETED, receiptJson)`.
- **Replay (Mode A & Mode B):** `lookupSideEffect` returns `COMPLETED`; engine
  returns `receiptJson` without calling the gateway, and proceeds to
  `"send-receipt"`.
- **Outcome:** Charged **once**.

### Bonus window — Split-brain lease expiry (D5) while Worker A is slow

- Worker A commits `INTENT_RECORDED` with `"order-42:charge-card"` and stalls in
  a GC pause mid-HTTP-call past `lease_until`.
- Worker B adopts `order-42` and hits `sideEffect("charge-card")`:
  - `recordIntent` hits `ON CONFLICT (workflow_id, step_name) DO NOTHING` and
    returns `created = false`, `status = INTENT_RECORDED`,
    `idempotencyKey = "order-42:charge-card"`.
  - **Mode A:** Worker B immediately refuses to fire a concurrent second charge
    and throws `SideEffectOutcomeUnknownException`. (If Worker A wakes up and
    completes, `completeSideEffect` transitions `INTENT_RECORDED → COMPLETED`.)
  - **Mode B:** Worker B uses Worker A's exact `"order-42:charge-card"` key;
    Stripe's concurrent-key lock rejects or serializes the duplicate request
    rather than creating two charges.

---

## 5. Minimal M-scope and phasing

Target sizing follows Suspendo's project rule (one small PR ≤ ~400 LOC per
slice). Code implementation is gated on owner sign-off of D12.

### Slice 1 — Core protocol + engine wiring + contract tests (~250 LOC; candidate for `0.2.0`)

1. **`suspendo-core`:**
   - `SideEffectStatus`, `SideEffectRecord`, `IntentRegistration`,
     `SideEffectJournal` (optional capability interface — `AdminWriteOps` pattern).
   - `SideEffectRecoveryPolicy` (`FAIL_WITH_MANUAL_RESOLUTION`,
     `IDEMPOTENT_RETRY`) and `SideEffectOutcomeUnknownException : SuspendoException`.
   - `WorkflowContext.sideEffect(...)` wiring: fail-fast
     `UnsupportedOperationException` when `journal !is SideEffectJournal`,
     fail-fast `require(...)` rejecting `FAIL_WITH_MANUAL_RESOLUTION` +
     `retry.maxAttempts > 1`, `declaredStepNames` uniqueness check, persisted
     `idempotencyKey` pass-through, D9 external cancellation leaves
     `INTENT_RECORDED`, D11 per-step timeout leaves `INTENT_RECORDED` and applies
     recovery policy.
2. **`suspendo-test` + `suspendo-core` tests:**
   - Implement `SideEffectJournal` on `InMemoryJournal`.
   - Add `AbstractSideEffectJournalContract` in `suspendo-test` pinning atomic
     `recordIntent` (first-writer `created = true`, replay/race `created = false`
     preserving original key), terminal `completeSideEffect` (never overwrites
     `COMPLETED`), and `failSideEffect`.
   - Deterministic Kotest specs walking all five crash windows (W1–W5) plus D9
     external cancellation and D11 timeout via injected crash hooks — zero
     sleeps.

### Slice 2 — Postgres + SQLite backends + resolution ops (~300 LOC; `0.2.0` or `0.2.1`)

1. **`suspendo-postgres` & `suspendo-sqlite`:**
   - Additive DDL migration (`V2__create_side_effect_journal.sql` or `V3` if D10
     lands first) with `suspendo_side_effect_journal` and partial index
     `suspendo_side_effect_unknown`.
   - Transactional `recordIntent` / `completeSideEffect` paired with
     `suspendo_step_journal` in one JDBC transaction; `claimNext` exclusion for
     paused unknown-outcome rows so `PostgresWorker` never hot-loops.
   - `PostgresJournal` and `SqliteJournal` pass `AbstractSideEffectJournalContract`.
2. **`SideEffectResolutionOps` (in `suspendo-core`, implemented by Postgres/SQLite):**
   - `resolveCompleted(ref, payload)`, `resolveFailed(ref, reason)`, and
     `allowRetry(ref)` with `AdminWriteResult.LIVE_LEASE` guard matching
     `AdminWriteOps`.

### Explicitly deferred (post-`0.2.0` / v2)

- **Admin HTTP routes** in `suspendo-ktor` / `suspendo-spring` to list
  `INTENT_RECORDED` rows and invoke `SideEffectResolutionOps`.
- **Micrometer gauge** `suspendo.side_effect.unknown` in `suspendo-micrometer`.
- **Remote key-TTL guard (`maxKeyAge: Duration?`)** — refuse `IDEMPOTENT_RETRY`
  if `clock.now() - record.createdAt > maxKeyAge` (e.g., 23 hours for Stripe API
  v1), escalating instead to `SideEffectOutcomeUnknownException`.
- **Known-failed exception predicate** (`isOutcomeKnownFailed: (Throwable) ->
  Boolean = { false }`) — allowing callers under `FAIL_WITH_MANUAL_RESOLUTION`
  to classify deterministic pre-commit rejections (e.g., HTTP 400 validation or
  402 Card Declined) as `FAILED` rather than `INTENT_RECORDED`.
- **Co-located SQL `@Transaction` steps** (DBOS-style shared JDBC `Connection`
  committing application tables and journal rows in one Postgres transaction) —
  complementary pattern, separate design doc.
- **Automated provider-specific reconciliation loops.**

### Open decisions for owner sign-off

1. **Default policy:** Confirm `FAIL_WITH_MANUAL_RESOLUTION` as the default
   (fail-closed, at-most-once execution safety) with `IDEMPOTENT_RETRY` opt-in.
2. **Release timing:** Land Slice 1 (core capability + `WorkflowContext.sideEffect`
   + `InMemoryJournal` + contract spec) in `0.2.0`, or defer all implementation
   slices to post-`0.2.0` (as tentatively noted in
   [#48](https://github.com/suspendo-dev/suspendo/issues/48)) until D10 settles.
3. **Exception handling under `FAIL_WITH_MANUAL_RESOLUTION` in Slice 1:** Treat
   all thrown exceptions as `INTENT_RECORDED` (simplest, fail-closed) and defer
   `isOutcomeKnownFailed` to a follow-up, or include the optional predicate from
   day one?
4. **Migration numbering with D10:** Whoever merges Postgres DDL first claims
   `V2`; the second takes `V3`.

---

## References

- Stripe — [Idempotent requests (API v1)](https://docs.stripe.com/api/idempotent_requests)
- Stripe — [API v2 Overview — Idempotency](https://docs.stripe.com/api-v2-overview#idempotency)
- Stripe — [Low-level HTTP errors & idempotency](https://docs.stripe.com/error-low-level#idempotency)
- Temporal — [Activities](https://docs.temporal.io/activities)
- Temporal — [Activity Execution](https://docs.temporal.io/activity-execution)
- Temporal — [Local Activity](https://docs.temporal.io/local-activity)
- Temporal — [Retry Policies](https://docs.temporal.io/encyclopedia/retry-policies)
- Temporal — [Detecting Activity Failures](https://docs.temporal.io/encyclopedia/detecting-activity-failures)
- Temporal — [Error Handling: Make Activities Idempotent](https://docs.temporal.io/develop/python/best-practices/error-handling#make-activities-idempotent)
- Restate — [Durable Steps (Java/Kotlin)](https://docs.restate.dev/develop/java/durable-steps)
- Restate — [Actions](https://docs.restate.dev/foundations/actions)
- Restate — [Error Handling](https://docs.restate.dev/guides/error-handling)
- Restate — [Request Lifecycle](https://docs.restate.dev/guides/request-lifecycle)
- Restate source — [`protocol.proto` (`RunCommandMessage` / `ProposeRunCompletionMessage`)](https://github.com/restatedev/sdk-shared-core/blob/main/service-protocol/dev/restate/service/protocol.proto)
- Restate source — [`sdk-shared-core` `SysRun` transition (`src/vm/transitions/journal.rs`)](https://github.com/restatedev/sdk-shared-core/blob/main/src/vm/transitions/journal.rs)
- DBOS — [Architecture](https://docs.dbos.dev/architecture)
- DBOS — [Workflows (Java)](https://docs.dbos.dev/java/tutorials/workflow-tutorial)
- DBOS — [Steps (Java)](https://docs.dbos.dev/java/tutorials/step-tutorial)
- DBOS — [Transactions & Datasources (Python)](https://docs.dbos.dev/python/tutorials/transaction-tutorial)
- DBOS Java source — [`DBOSExecutor.java`](https://github.com/dbos-inc/dbos-transact-java/blob/main/transact/src/main/java/dev/dbos/transact/execution/DBOSExecutor.java)
