# Workflow versioning (D10 — design proposal)

> **Status:** Design proposal for [#49](https://github.com/suspendo-dev/suspendo/issues/49), **decided as [D10 v2](design-notes.md#core-bets) on 2026-12-16 for [milestone 16](https://github.com/suspendo-dev/suspendo/milestone/16)**. Part of the proposal already shipped: the `suspendo_workflows` run-header table (workflow-level `RUNNING`/`COMPLETED`/`FAILED` that stops `claimNext` once a run finishes) was pulled forward into 0.2.0 ([#60](https://github.com/suspendo-dev/suspendo/issues/60)), and since 0.9.0 it carries the monotone `fence` column (`V11__run_fence.sql`, the D20 stale-writer amendment, [#223](https://github.com/suspendo-dev/suspendo/issues/223)). Append-only workflow discipline — never rename or delete in-flight steps, only append new ones — remains the 0.x guidance. **Now decided (D10 v2):** the Option (b)-lite guardrails are GO and default-on for new runs — a nullable per-step `schema_hash` on `suspendo_step_journal` recorded with every `COMPLETED` completion (additive rerunnable `V12` migration; hashed from the decoded `SerialDescriptor` shape — or the `raw` token — so D13-wrapped payloads are unaffected), compared on replay of a `COMPLETED` step before decode under `SchemaMismatchPolicy` (`WARN_AND_CONTINUE` default with structured warning + `suspendo.step.schema.mismatch` counter; `FAIL_FAST` throwing `StepSchemaMismatchException`; `IGNORE` as the escape hatch), `version: Int = 1` on `step(...)` as the intentional-bump knob; annotations, a new detekt rule, compatibility registries, and automatic upcasting are no-go. **Still deferred:** version routing — Option (c)'s pinned-version remainder (`workflow_type`/`workflow_version` run-header columns, the single-JAR `versionedWorkflow` router, blue-green pinning) — explicitly rejected for 0.x, revisited only when multi-week workflows demand structural rewrites. This page frames the problem, weighs the alternatives, and documents the reasoning behind the decision; sections 4–6 describe the decided v1 slice ahead of its implementation in milestone 16.

**The question:** *I changed workflow or step code between deploys — what
happens to runs that are already in flight?*

## Why this hits Suspendo differently

Every durable execution engine replays workflow code from the top after a crash
or timer wake-up and short-circuits work already recorded in storage. In
Suspendo, four architectural choices ([D2–D5](design-notes.md#core-bets),
[D7](design-notes.md#core-bets)) shape exactly what breaks when a new JAR
deploys over live journal rows:

1. **Name-keyed journal, not sequence-indexed.** `suspendo_step_journal` is
   keyed by `PRIMARY KEY (workflow_id, step_name)` and
   `suspendo_timer_journal` by `PRIMARY KEY (workflow_id, timer_name)`
   ([Postgres journal](postgres-journal.md), [SQLite journal](sqlite-journal.md)).
   Suspendo stores no step sequence number (`function_id`) and no workflow
   definition version; the only run-level metadata is the `suspendo_workflows`
   run-header (shipped 0.2.0, [#60](https://github.com/suspendo-dev/suspendo/issues/60);
   carries the monotone `fence` column since 0.9.0 — see the status banner
   above), which records workflow-level status, not step-code identity.
2. **Terminal `COMPLETED` payloads.** Once `(workflow_id, step_name)` reaches
   `COMPLETED`, the row is never overwritten; replay reads back its serialized
   payload (`jsonb` on Postgres, `TEXT` on SQLite) and never re-runs the step
   block. `JsonStepCodec` defaults to `Json { encodeDefaults = true }` with
   strict unknown-key rejection (`ignoreUnknownKeys = false`).
3. **No external orchestrator or version router.** `PostgresWorker` adopts any
   due/expired non-`COMPLETED` row via `FOR UPDATE SKIP LOCKED` and re-invokes
   the workflow lambda compiled into the *currently running* JAR. `TimerPoller`
   likewise hands due timers to the current host's `resume` callback.
4. **Mixed-version rolling deploys.** During a standard Kubernetes rollout,
   pods running JAR `v1` and pods running JAR `v2` share the same Postgres
   database and can both claim runs or consume timers for the same workflow.

Temporal, Restate, and DBOS all record a **strictly ordered sequence** of
operations/events and fail fast if replay emits a different command at index
`k`. Suspendo's name-keyed lookup flips the failure profile:

- **More forgiving by accident** for a few edits: appending a new step at the
  tail of a workflow, or refactoring non-step Kotlin logic without altering step
  names or payload shapes, works without any patching ceremony.
- **More dangerous by silence** for structural and semantic edits: because there
  is no sequence check and no recorded schema fingerprint, breaking changes
  rarely fail fast at the replay boundary — they silently re-execute side
  effects, decode stale payloads, or strand rows in recovery loops.

---

## 1. Problem taxonomy

Assume an order workflow is parked mid-flight (for example, `fetch` and `charge`
are `COMPLETED`, and the run yielded at `delayUntil("remind", 24h)` or crashed
before `notify`). A new JAR deploys and resumes the run. Five distinct failure
modes exist:

### 1.1 Renamed step (`"charge"` → `"charge-card"`)

- **Journal effect:** The old row `(wf, "charge", COMPLETED)` is **orphaned** — nothing in `v2` queries `"charge"` again, though it remains in the table and in [run listings](ktor-plugin.md#admin-routes-run-listing-over-http).
- **Replay effect:** `step("charge-card")` looks up `(wf, "charge-card")`, gets
  `null`, and **executes the block a second time**. For any step with external
  effects, this violates [D2](design-notes.md#core-bets) ("completed steps are
  skipped, not re-run") and double-executes the effect.
- **Timers too:** Renaming `delayUntil("remind", 24h)` to
  `delayUntil("send-reminder", 24h)` orphans the fired/scheduled `"remind"` row
  and schedules a fresh 24-hour sleep from `clock.now()`.

### 1.2 Changed signature / payload shape

Changing a step's `@Serializable` return type `T` — renaming a field, changing a
field type (`amountCents: Long` → `amount: Money`), adding a required field
without a default, or removing a field when `v1` used `JsonStepCodec`'s default
`encodeDefaults = true` and `v2` keeps `ignoreUnknownKeys = false`:

- **Replay effect:** `journal.lookup` returns the `v1` `COMPLETED` JSON
  payload. Decoding it with `v2`'s serializer fails with
  `PayloadDecodeException` — halting recovery until code is rolled back or
  fixed.
- **Subtle silent variant:** If `v2` sets `ignoreUnknownKeys = true` and
  replaces a field with a defaulted field of a different name, decoding
  *succeeds* with the new default value instead of the value `v1` recorded.

### 1.3 Changed logic with the same name and signature (replay divergence)

Editing the body of `step("compute-price")` while keeping both the step name
`"compute-price"` and return type `PriceQuote` identical (for instance, `v1`
returned pre-tax `amount` while `v2` returns tax-inclusive `amount` and
downstream `v2` steps stop adding tax):

- **Replay effect:** Runs that already completed `"compute-price"` on `v1`
  receive the cached `v1` pre-tax `PriceQuote` and feed it into `v2` downstream
  steps that expect tax-inclusive numbers. Runs that reach `"compute-price"`
  after deploy get the `v2` value.
- **Detection:** Neither step names nor payload schemas changed — no serializer
  check can detect this automatically without an explicit version bump or
  workflow-level pinning.

### 1.4 Deleted step

Removing `step("reserve-stock")` from the workflow body:

- **If the step was `COMPLETED`:** The row `(wf, "reserve-stock")` is orphaned.
  Unlike Temporal, Restate, or DBOS (which reject the replay immediately),
  Suspendo skips right past it. That is benign if the step was pure, or a
  resource leak if `v2` also removed the matching compensation/release step.
- **If the step was `RUNNING` or `FAILED` (Suspendo-specific hazard):**
  `PostgresJournal.claimNext` selects rows `WHERE status <> 'COMPLETED'`
  (excluding admin-killed rows). If `v1` crashed inside `"reserve-stock"` and
  `v2` deleted that step, `PostgresWorker` will claim `(wf, "reserve-stock")`,
  run `v2`'s workflow body to completion without ever completing
  `"reserve-stock"`, wait for the lease to expire, and **re-claim that orphaned
  row indefinitely** until an operator runs admin `kill` on the run.

### 1.5 New step inserted mid-run (insertion point ambiguity)

Inserting `step("fraud-check")` *before* `step("charge")` (or between two
already-completed steps):

- **Replay effect:** When a run that already completed `"charge"` on `v1`
  replays on `v2`, `"fraud-check"` has no journal row, so it **executes now** —
  chronologically *after* `"charge"` already ran in real time — and then
  `"charge"` returns its cached `v1` result. If `"fraud-check"` rejects the
  order, `"charge"` has already committed externally.
- **Rolling-deploy race:** If a `v2` pod runs `"fraud-check"` and yields at a
  timer, a still-alive `v1` pod can resume the timer and run to completion
  without ever knowing `"fraud-check"` existed.

### Failure-mode summary

| Code change | Suspendo today (v0.1) | Sequence-indexed engines (Temporal / Restate / DBOS) |
|---|---|---|
| Rename step | **Silent double-execution** + orphaned row | Fails fast on replay mismatch |
| Change payload shape | `PayloadDecodeException` (or silent default drift under relaxed JSON) | Decode error on replay / activity result deserialization |
| Change logic, same name + type | **Silent replay divergence** | Silent for already-completed activity/step results unless versioned |
| Delete step | Orphaned row; **infinite re-claim loop** if row was `RUNNING`/`FAILED` | Fails fast on replay mismatch |
| Insert step mid-run | **Silent out-of-order execution** before cached later steps | Fails fast on replay mismatch |
| Append step at tail | **Works** (executes after prior cached steps) | Requires patch or version pin if any run could have already completed past the point |

---

## 2. Prior art: how other engines handle versioning

### Temporal: Patching + Worker Versioning

Temporal requires Workflow Definitions to be strictly deterministic: replay
matches emitted Commands positionally against the server's Event History, and
any added, removed, or reordered command throws a non-determinism error
([Workflow Definition — Determinism](https://docs.temporal.io/workflow-definition)).
Temporal offers two mechanisms:

1. **In-code Patching** (`Workflow.getVersion(changeId, minSupported, maxSupported)`
   in the Java SDK; `patched()` in Python/.NET/Ruby —
   [Patching](https://docs.temporal.io/patching),
   [Java SDK Versioning](https://docs.temporal.io/develop/java/versioning)).
   A call records a marker event in the history so existing runs follow the old
   branch and new runs follow the new branch. Temporal's own documentation
   highlights why patching is operationally brittle:
   - If a patch ID is absent during replay, `patched()` returns `false` **even
     after replay catches up to live execution**, to avoid mixing unpatched
     earlier steps with patched later steps.
   - Newest patches must always appear at the top of `if / else if` chains.
   - Removing a patch is a multi-deploy lifecycle: pin `minSupported = 1,
     maxSupported = 1` (or deprecate), wait until every pre-patch execution has
     exited retention, then remove the call — backed by Replay Testing against
     exported production histories.
2. **Worker Versioning** (now Temporal's recommended approach; the legacy pre-2025
   experimental Build ID API was scheduled for removal in March 2026 in favor of
   Worker Deployment Versions —
   [Worker Versioning](https://docs.temporal.io/worker-versioning)). Workers
   register a `(deploymentName, buildId)` with Temporal Server. **Pinned**
   workflows stay on the Deployment Version that started them while the server
   tracks each version through `Inactive → Active → Draining → Drained`;
   **Auto-Upgrade** workflows still require manual patching.

**Takeaway for Suspendo:** Temporal's Worker Versioning solves code branching
cleanly only because Temporal Server owns task-queue routing across parallel
versioned worker pools. Patching works only because Event History is
positionally indexed. Suspendo has neither a routing server nor a positional
event log.

### Restate: Immutable deployments

Restate also replays a strictly positional journal and raises journal mismatch
error `RT0016` on any reordered, added, removed, or input-changed SDK operation
([Error RT0016](https://docs.restate.dev/references/errors#rt0016)). Rather than
adding in-code patching, Restate pushes versioning entirely to the deployment
layer via **immutable deployments**
([Restate Versioning](https://docs.restate.dev/services/versioning)):

- Each code release is deployed to a distinct HTTP endpoint (or immutable AWS
  Lambda ARN / Kubernetes `RestateDeployment` managed by the Restate Kubernetes
  Operator) and registered with the Restate server.
- New invocations route to the latest deployment; retries and resumes of
  in-flight invocations always route back to the deployment ID where they
  started. Handler code needs zero version branches.

Restate explicitly documents three real-world constraints of this model:

- **Long-lived handlers hurt draining:** Restate advises avoiding handlers that
  stay open for days or months because old deployments must stay running until
  every invocation drains.
- **Persistent state still evolves:** Virtual Object state outlives any single
  invocation and still requires backward-compatible schema evolution.
- **Fixing stuck invocations still requires replay compatibility:** Moving a
  bugged in-flight invocation to a patched deployment (`restate invocations
  resume --deployment <new>`) still fails with `RT0016` if the fix diverges from
  recorded journal entries.

**Takeaway for Suspendo:** Immutable deployment routing is the cleanest DX when
a proxy/runtime sits in front of handlers, but an embedded library talking
directly to Postgres cannot transparently route HTTP invocations to older
container revisions without adding a control plane or Kubernetes operator.

### DBOS: Positional patching + Application Versioning (and a JVM bytecode lesson)

DBOS is Suspendo's closest architectural peer — an embedded Postgres-backed
library with no required orchestrator in open-source mode
([DBOS Architecture](https://docs.dbos.dev/architecture)). In `dbos-transact-java`,
`operation_outputs` is keyed by `(workflow_uuid, function_id)` (a 0-based
sequential counter) and stores `function_name`; on replay, a name mismatch at
`function_id` throws `DBOSUnexpectedStepException`
([`StepsDAO.java`](https://github.com/dbos-inc/dbos-transact-java/blob/main/transact/src/main/java/dev/dbos/transact/database/dao/StepsDAO.java)).

DBOS Java supports **both** strategies
([DBOS Java — Upgrading Workflow Code](https://docs.dbos.dev/java/tutorials/upgrading-workflows)):

1. **Patching** (`dbos.patch("id")` + `dbos.deprecatePatch("id")`, opt-in via
   `withEnablePatching()`): writes a patch marker row at the current
   `function_id`; if a non-patch checkpoint already exists at or after that
   position, returns `false`. Still requires the 3-stage deploy cycle
   (`patch` → drain → `deprecatePatch` → drain → delete).
2. **Application Versioning** (`withAppVersion("1.0.0")`): tags every workflow
   row with its `application_version`, and recovery only adopts workflows
   matching the running process's version. Safe upgrades require blue-green
   deployments keeping old processes alive until old workflows drain (or DBOS
   Conductor + KEDA to autoscale per-version deployments).

**Critical JVM finding from DBOS Java:** When a user omits `withAppVersion`,
DBOS Java computes a fallback version by hashing the DBOS SDK version, app name,
and the name, signature, and **bytecode** of each registered workflow method.
DBOS's own documentation explicitly warns that this fallback **fails in both
directions**: it *misses* changes inside steps or helper code that workflows
call (false negative), and *changes spuriously* whenever you upgrade the DBOS
SDK or rename the application even though workflow code did not change (false
positive). Automatic JVM bytecode hashing is therefore a documented dead end for
Suspendo.

### Kotlin & `kotlinx.serialization` building blocks

Kotlin gives Suspendo one advantage Java libraries lack without reflection:

- **`SerialDescriptor` is compile-time generated metadata**
  ([`SerialDescriptor` API](https://kotlinlang.org/api/kotlinx.serialization/kotlinx-serialization-core/kotlinx.serialization.descriptors/-serial-descriptor/)).
  Every `@Serializable` type exposes `serializer.descriptor` with `serialName`,
  `kind`, `isNullable`, element names, child descriptors, and
  `isElementOptional(i)` — zero runtime reflection (consistent with
  [D1](design-notes.md#core-bets)).
- **Sealed polymorphism and JSON evolution**
  ([Kotlin Polymorphism](https://kotlinlang.org/docs/serialization-polymorphism.html),
  [JSON Configuration](https://kotlinlang.org/docs/serialization-configure-json-serialization.html)).
  `@Serializable sealed interface` + `@SerialName` produces tagged JSON unions
  with compiler-checked exhaustive `when` branches, and
  `JsonContentPolymorphicSerializer` can classify legacy untagged JSON payloads
  by inspecting keys.
- **What Kotlin cannot do cheaply:** Hash the semantics of a `suspend () -> T`
  lambda body without a Kotlin compiler plugin (explicitly deferred beyond M3
  in [Design notes](design-notes.md#deferred-deliberately)). Synthetic JVM
  lambda class names (`OrderWorkflowKt$run$1$2`) depend on source order and
  change whenever an unrelated lambda is added earlier in the file.

---

## 3. Option analysis

### Option (a): Convention + documentation only ("steps are append-only")

Make no engine or schema changes. Publish strict authoring rules: never rename
or delete steps while runs are in flight; only add nullable/defaulted fields to
step DTOs (with `ignoreUnknownKeys = true`); only append new steps at the tail;
drain or kill runs before breaking deploys.

- **Cost to the user:** Zero API ceremony, zero schema migration, zero runtime
  overhead. Full operational burden rests on code review discipline during every
  PR and rollout.
- **Cost to implementation:** Documentation only (~0 LOC).
- **Failure modes:** Every mistake is **completely silent** until production
  data is already affected — renamed steps double-fire side effects, DTO drift
  surfaces late as `PayloadDecodeException` during a crash recovery, and deleted
  in-flight steps trigger the `PostgresWorker.claimNext` infinite-claim loop.

### Option (b): Step-schema hash journaling + configurable policy (`WarnAndContinue` / `FailFast`)

Record a deterministic structural fingerprint (`schema_hash`) on each
`COMPLETED` step row at write time, computed from:

```text
SHA-256(stepName, stepVersion, canonicalSerialDescriptorTree)
```

(with a fixed `"raw"` token for untyped `String?` steps, and an optional
caller-supplied `version: Int = 1` that authors can bump intentionally when
changing step logic under the same return type). On replay of a `COMPLETED`
step, compare the recorded `schema_hash` against the current step's hash
**before** decoding or returning the payload, governed by `SchemaMismatchPolicy`:

- `WarnAndContinue` — log a structured warning (`workflowId`, `stepName`,
  recorded vs expected hash), increment a metric counter, and continue to
  decode/return.
- `FailFast` (`PanicOnMismatch`) — throw a typed `StepSchemaMismatchException`
  (subclass of `SuspendoException`), halting the run before downstream steps
  consume stale or incompatible data.
- `Ignore` — opt out of hash comparison (escape hatch during intentional
  additive migrations).

- **Cost to the user:** Near zero for typed `@Serializable` steps (hash is
  derived automatically from `KSerializer.descriptor`). Authors must pin
  `@SerialName("...")` on step result types if they plan to move classes
  between packages, bump `version = 2` when intentionally changing logic under
  the same return shape, and choose a policy per environment.
- **Cost to implementation:** Small — one nullable `schema_hash` column in an
  additive DDL migration (`V2`), nullable `schemaHash` on
  `StepOutcome.Completed`, a ~60-line cycle-safe canonical `SerialDescriptor`
  hasher in `suspendo-core` (no reflection, no new dependencies — `suspendo-core`
  already depends on `kotlinx-serialization-json`), policy enum + typed
  exception + contract tests.
- **Failure modes:**
  - *What it catches:* Payload shape drift (field added/removed/renamed/retyped,
    nullability or `serialName` changed) before silent default coercion or
    cryptic decode failures, plus intentional logic changes when `version` is
    bumped.
  - *What it does NOT catch:* Renamed steps (key lookup misses completely),
    deleted steps, mid-run inserted steps, or unversioned logic edits that leave
    name and `SerialDescriptor` unchanged.
  - *False positives:* Refactoring a DTO's package without `@SerialName` changes
    `descriptor.serialName` and triggers a hash mismatch even though wire JSON
    is identical. Harmless additive DTO changes (adding a nullable field with a
    default) also change the descriptor hash — which is why `WarnAndContinue`
    (not `FailFast`) must be the default policy.

### Option (c): Explicit workflow versions with pinned execution

Assign every workflow run a `workflow_version` (e.g., `"v1"`, `"v2"`) persisted
at run start, and guarantee that a run always replays under the version that
started it. Two deployment shapes exist:

1. **Multi-deployment blue-green pinning** (DBOS / Restate style): workers pass
   their build version to `claimNext` and `pollDueTimers` (`WHERE workflow_version
   = ?`). Old pods stay running until all `v1` runs finish.
2. **Single-JAR multi-version router**: one deployed artifact registers
   `version("v1") { ... }` and `version("v2") { ... }` and dispatches each
   replayed run to its recorded version without running parallel pod fleets.

- **Cost to the user:**
  - *Blue-green pinning:* High operational complexity — teams must run parallel
    Kubernetes Deployments for every active version (potentially for weeks if
    workflows use long `delayUntil` sleeps) with no built-in control plane.
  - *Single-JAR router:* Standard rolling deploys, but every breaking change
    duplicates workflow wiring until `v1` drains to zero and can be deleted.
- **Cost to implementation:** Medium-high. The `suspendo_workflows` run-header
  table already exists (shipped 0.2.0, issue
  [#60](https://github.com/suspendo-dev/suspendo/issues/60)), but it records no
  version, and runs otherwise exist only as step and timer rows. Implementing
  Option (c) still requires atomic workflow-start version registration,
  version-filtered `claimNext` / `pollDueTimers` / `RunListing`, and admin
  tooling to inspect open runs per version.
- **Failure modes:**
  - *Version stranding (blue-green):* Scaling down `v1` pods while a 30-day
    `v1` timer is still `SCHEDULED` leaves the workflow unclaimed forever with
    no error unless monitored.
  - *Bug-fix trap:* Pinning `v1` prevents breaking `v1` runs, but if `v1`
    itself has a bug blocking completion, you still have to modify `v1` safely
    or provide a migration/kill path.
  - *Code sprawl (single-JAR):* Old workflow branches accumulate if nobody
    tracks drained versions and deletes dead handlers.

### Option (d): Payload-schema evolution via `kotlinx.serialization` polymorphism

Model evolving step results as `@Serializable sealed interface` hierarchies with
explicit `@SerialName` discriminators (or `JsonContentPolymorphicSerializer` for
legacy untagged rows), combined with `Json { encodeDefaults = true;
ignoreUnknownKeys = true }`. Downstream steps use Kotlin's exhaustive `when` to
handle both `v1` and `v2` payloads explicitly.

- **Cost to the user:** Idiomatic, compiler-checked Kotlin for DTO evolution —
  but adds boilerplate if applied upfront to every step, and retrofitting a
  sealed hierarchy *after* `v1` already wrote plain data-class JSON requires a
  custom `JsonContentPolymorphicSerializer` (because `v1` rows lack the `"type"`
  discriminator field).
- **Cost to implementation:** Zero core changes (`JsonStepCodec` already accepts
  a custom `Json` configuration).
- **Failure modes:** Solves **only** taxonomy item 1.2 (payload shape drift).
  Provides zero protection against renamed steps, deleted steps, mid-run
  inserted steps, or logic divergence under the same payload type.

### Comparison matrix

| Criterion | (a) Docs only | (b) Schema-hash + policy | (c) Explicit pinned versions | (d) `kotlinx.serialization` polymorphism |
|---|---|---|---|---|
| Rename step | Rule only | Not detected | **Prevented** | Not addressed |
| Payload shape change | Rule only | **Detected before decode** | **Prevented** | **Handled cleanly in code** |
| Logic change, same signature | Rule only | **Detected if `version` bumped** | **Prevented** | Not addressed |
| Delete step (incl. claim loop) | Rule only | Not detected | **Prevented** (minimal run-header table landed, issue [#60](https://github.com/suspendo-dev/suspendo/issues/60)) | Not addressed |
| Mid-run step insert | Rule only | Not detected | **Prevented** | Not addressed |
| User ceremony | Lowest | Low | Medium (in-JAR) / High (blue-green) | Medium (per evolving DTO) |
| Implementation size | 0 LOC | Small (~250 LOC) | Medium-high (new table + queries) | 0 LOC |
| Operational burden | Human vigilance | Low (logs + metrics) | High for blue-green; low for in-JAR | Low |
| Biggest risk | Silent corruption | False positives on DTO refactor; misses structural edits | Version stranding; schema/table scope | Only covers payloads; retrofit friction |

---

## 4. Recommendation

### v1 (proposed D10): Option (a) discipline + Option (b)-lite guardrails + Option (d) payload pattern

Adopt a layered v1 strategy that matches Suspendo's embedded, zero-orchestrator
architecture:

1. **Make the name-keyed versioning contract explicit (Option (a)).**
   Document four non-negotiable rules for in-flight safety:
   - Treat `step(name)` and `delayUntil(name, ...)` names as durable public
     identifiers — never rename a step while runs using it may still be in
     flight (rename the Kotlin function called inside the block instead).
   - Never delete a step while runs may have it in `RUNNING` or `FAILED` state
     (otherwise `PostgresWorker.claimNext` re-claims the orphaned row until the
     run is killed); drain or admin-kill first.
   - Only append new steps after the furthest point any in-flight run could
     have reached — never insert a step ahead of an already-completed step if
     its result gates that step.
   - Pin `@SerialName("...")` on `@Serializable` step result types so package
     or class refactors do not alter the wire identity.
2. **Ship step-schema hash journaling + configurable policy (Option (b)-lite).**
   - Record a deterministic SHA-256 `schema_hash` on `StepOutcome.Completed` in
     a nullable `schema_hash` column (additive migration `V2`).
   - Compute the hash from `(stepName, stepVersion, canonicalSerialDescriptor)`
     for typed `StepCodec` steps, or `(stepName, stepVersion, "raw")` for
     untyped `String?` steps. Authors bump `version = 2` on `step(...)` when
     changing step logic under the same return type.
   - On `COMPLETED` lookup during replay, compare recorded vs expected
     `schema_hash` whenever both are non-null (`NULL` recorded hashes from
     0.1.0 journals are treated as pre-hashing legacy rows and never fail).
   - Default policy: **`SchemaMismatchPolicy.WARN_AND_CONTINUE`** (structured
     warning + Micrometer counter `suspendo.step.schema.mismatch`, then decode
     as normal) — safe for rolling deploys and intentional additive DTO changes.
     Offer **`SchemaMismatchPolicy.FAIL_FAST`** (throws
     `StepSchemaMismatchException : SuspendoException` before returning the
     payload) for CI, staging, and teams that prefer hard stops over degraded
     replay.
   - **No automatic migration, no bytecode hashing.** Automatic upcasting adds
     subtle coupling for marginal gain, and DBOS Java's experience confirms JVM
     bytecode hashing produces both false positives and false negatives.
3. **Document Option (d) (`kotlinx.serialization` sealed unions + tolerant JSON)
   as the standard recipe for breaking payload changes** when `v1` and `v2`
   must coexist during a rollout.

**Why this is the right v1 bet:** It costs one nullable column and ~250 lines
of pure Kotlin, adds zero infrastructure or operational processes, gives
immediate observability into payload drift and versioned logic changes, and
leaves the journal schema cleanly extensible for v2. It also avoids forcing
Temporal's 3-deploy patching ceremony onto teams whose workflows run for
minutes or hours and rarely undergo structural rewrites.

### Future v2 (post-M3, when multi-week workflows demand structural changes)

When users run workflows lasting days or weeks that need arbitrary renames,
deletions, and mid-run insertions without draining:

1. **Extend the `suspendo_workflows` run-header into a version router
   (Option (c), in-JAR first).** The minimal run-header already exists — it
   was pulled forward to M3 in issue
   [#60](https://github.com/suspendo-dev/suspendo/issues/60): a
   `(workflow_id, status, updated_at)` table that `markRunning` keeps
   `RUNNING`, `PostgresWorker` finalizes `COMPLETED` when a replayed body
   returns normally, admin `kill`/`retry` finalize/reopen, and
   `claimNext` skips rows of terminal-header runs — which is exactly what
   eliminated the deleted-step infinite-claim hazard ahead of full v2.
   v2 adds `(workflow_type, workflow_version)` columns recorded once when a
   run starts, and a typed `Suspendo.versionedWorkflow(...)` DSL
   (`version("v1") { ... }; version("v2") { ... }`). This solves all five
   taxonomy failures **without** requiring parallel Kubernetes Deployments,
   lets `RunListing` report active counts per version so teams know exactly
   when `v1` is safe to delete. Optional worker-level `supportedVersions`
   filtering for blue-green deployments then becomes a small SQL predicate on
   top of the same table.
2. **Add completion-time orphan diagnostics.** When a workflow body finishes,
   optionally compare the set of `declaredStepNames` visited against the
   journal rows for `workflowId` and warn on unvisited rows (surfacing
   accidental renames or deletes in logs and metrics) — the header already
   stops the re-claim loop; this surfaces the drift itself.
3. **Avoid positional `patched()` unless clearly needed.** Positional patching
   depends on a sequence cursor (`function_id`) that Suspendo deliberately does
   not maintain; a single-JAR version router fits Suspendo's name-keyed model
   far more naturally and avoids Temporal/DBOS's multi-deploy patch-deprecation
   ceremony.

---

## 5. Worked examples under the v1 recommendation

All three scenarios start from the same in-flight run (`WorkflowId("order-42")`)
started on `v1`, which has completed `"fetch"` and `"charge"` and yielded at
`delayUntil("remind", 24.hours)`:

```kotlin
// v1 workflow
@Serializable
@SerialName("ChargeReceipt")
data class ChargeReceipt(val txId: String, val amountCents: Long)

Suspendo.workflow(WorkflowId("order-42"), journal) {
    val order = step<Order>("fetch") { orders.load("order-42") }
    val receipt = step<ChargeReceipt>("charge", retry = Backoff.exponential()) {
        gateway.charge(order)
    }
    delayUntil("remind", 24.hours)
    step("notify") { mailer.send(order.email, "paid: ${receipt.txId}"); null }
}
```

**Journal state mid-flight (before deploy of `v2`):**

| `workflow_id` | `step_name` | `status` | `payload` | `schema_hash` |
|---|---|---|---|---|
| `order-42` | `fetch` | `COMPLETED` | `{"id":"order-42","email":"a@b.c"}` | `sha256:aaa...` |
| `order-42` | `charge` | `COMPLETED` | `{"txId":"tx_9","amountCents":4200}` | `sha256:bbb...` |

Timer table: `("order-42", "remind", due_at = T+24h, SCHEDULED)`.

### Scenario 1: Rename a step (`"charge"` → `"charge-card"`)

**What happens if done naively in `v2`:**

```kotlin
// UNSAFE: renames the journal key while order-42 is mid-flight
val receipt = step<ChargeReceipt>("charge-card", retry = Backoff.exponential()) {
    gateway.chargeCard(order)
}
```

1. At `T+24h`, `TimerPoller` wakes `order-42` on a `v2` pod.
2. `step("fetch")` hits `(order-42, "fetch")`, `schema_hash` matches `sha256:aaa...`, returns cached `order`.
3. `step("charge-card")` queries `(order-42, "charge-card")` → **`null`**.
4. **`schema_hash` does not fire** because no row was found under the new name.
   `gateway.chargeCard(order)` **executes a second time**, charging the customer
   again and writing a new row `(order-42, "charge-card", COMPLETED)` while
   `(order-42, "charge", COMPLETED)` stays orphaned in Postgres forever.

**Safe move under v1:** Keep the journal step name `"charge"` and rename only
the Kotlin function called inside the block:

```kotlin
// SAFE under v1: journal key stays "charge"; only code identifier changes
val receipt = step<ChargeReceipt>("charge", retry = Backoff.exponential()) {
    gateway.chargeCard(order)
}
```

`order-42` hits `(order-42, "charge")`, hashes match, skips the block, consumes `"remind"`, and runs `"notify"`. If the step name itself *must* change, wait until admin [run listing](ktor-plugin.md#admin-routes-run-listing-over-http) shows zero active runs (or defer the rename to v2 version routing).

### Scenario 2: Add a step

Two placements behave completely differently:

**Case 2a — Append at the tail (safe under v1):** Adding `step("archive")`
*after* `step("notify")`:

1. At `T+24h`, `v2` skips `"fetch"` and `"charge"` (hashes match), consumes
   `"remind"`, executes `"notify"`, then finds no row for `"archive"`, executes
   `"archive"`, and journals `(order-42, "archive", COMPLETED, ..., sha256:ddd...)`.
2. Even during a rolling deploy, a `v1` pod finishing `"notify"` simply ends
   without `"archive"` (if `"archive"` is mandatory for every run, wait for the
   rollout to finish before relying on it).

**Case 2b — Insert mid-run before `"charge"` (unsafe under v1):**

```kotlin
// UNSAFE for mid-flight runs: inserted ahead of already-completed "charge"
val order = step<Order>("fetch") { orders.load("order-42") }
val risk = step<RiskDecision>("fraud-check") { fraud.evaluate(order) }
if (!risk.approved) return@workflow
val receipt = step<ChargeReceipt>("charge", retry = Backoff.exponential()) {
    gateway.charge(order)
}
```

1. At `T+24h`, `v2` replays `order-42`: `"fetch"` is cached, then
   `"fraud-check"` has **no journal row** and **runs now — 24 hours after
   `"charge"` already took money**.
2. **`schema_hash` does not fire** because `"fraud-check"` is a new key.
3. If `fraud.evaluate(order)` returns `approved = false`, the workflow returns
   early, leaving a settled charge with no notification and no refund. If it
   returns `approved = true`, `"charge"` returns its cached `v1` payload and
   continues — meaning `"fraud-check"` ran out of causal order.

**Safe move under v1:** Only append new steps after the furthest checkpoint any
in-flight run can be parked at. If a pre-charge gate must be added without
draining, wait for v2's `versionedWorkflow` router (where `order-42` stays on
`v1` and new orders start on `v2`).

### Scenario 3: Change a payload shape

Suppose `ChargeReceipt` changes `amountCents: Long` to a structured `Money`
object:

```kotlin
@Serializable
@SerialName("ChargeReceipt")
data class ChargeReceipt(val txId: String, val amount: Money) // was amountCents: Long
```

`v2`'s canonical `SerialDescriptor` for `ChargeReceipt` now hashes to
`sha256:ccc...` instead of `v1`'s `sha256:bbb...`.

**What happens on replay of `order-42` at `T+24h`:**

1. `step("fetch")` matches `sha256:aaa...` and returns cached `order`.
2. `step<ChargeReceipt>("charge")` looks up `(order-42, "charge")`, finds
   `COMPLETED` with recorded hash `sha256:bbb...` ≠ expected `sha256:ccc...`.
   - **Under `SchemaMismatchPolicy.FAIL_FAST`:** The engine throws
     `StepSchemaMismatchException(workflowId = "order-42", stepName = "charge",
     recordedHash = "sha256:bbb...", expectedHash = "sha256:ccc...")` **before**
     invoking the codec. `"notify"` never executes; logs and metrics pinpoint
     the exact drifted step immediately.
   - **Under `SchemaMismatchPolicy.WARN_AND_CONTINUE` (default):** The engine
     logs a structured warning and increments `suspendo.step.schema.mismatch`,
     then hands `{"txId":"tx_9","amountCents":4200}` to `JsonStepCodec.decode`,
     which fails with `PayloadDecodeException` because `amount` is missing.
     (Had the edit instead *removed* a field under `ignoreUnknownKeys = true`,
     decoding would succeed while the warning + metric still alert operators to
     the schema drift.)

**Safe evolution under v1 (Option (d) recipe):** Keep the old field optional
with a default (or use a `@Serializable sealed interface` with
`JsonContentPolymorphicSerializer` if upgrading an existing non-polymorphic
DTO) and configure `JsonStepCodec(Json { encodeDefaults = true;
ignoreUnknownKeys = true })`:

```kotlin
@Serializable
@SerialName("ChargeReceipt")
data class ChargeReceipt(
    val txId: String,
    val amountCents: Long? = null, // kept for v1 replay compatibility
    val amount: Money? = null,     // populated by v2
)
```

Under `WARN_AND_CONTINUE`, `order-42` logs one schema-evolution warning on
replay, decodes `v1`'s `{"txId":"tx_9","amountCents":4200}` cleanly (`amount =
null`), consumes `"remind"`, and completes `"notify"`. Once all `v1` runs
finish, `amountCents` can be dropped in a follow-up deploy.

---

## 6. Minimal M-scope (v1 implementation slice)

Target: **one small code PR (≤ ~300 LOC)** plus a follow-up wiring PR if needed
for metrics/framework config.

### Note on current engine surface

Today `WorkflowContext.step(name, retry, block: suspend () -> String?)` returns
`String?` directly, while `StepCodec` / `JsonStepCodec` ([D7](design-notes.md#core-bets))
exist as standalone types in `suspendo-core`. The minimal slice works cleanly on
both surfaces: untyped `step(...)` hashes `(stepName, version, "raw")`, and
typed `step<T>(name, codec, ...)` (either landed alongside or right before)
hashes `(stepName, version, canonicalSerialDescriptor(serializer.descriptor))`.

### Included in v1

1. **Core model (`suspendo-core`):**
   - Add `val schemaHash: String? = null` to `StepOutcome.Completed`
     (default `null` preserves source compatibility).
   - Add `SchemaMismatchPolicy` (`WARN_AND_CONTINUE`, `FAIL_FAST`, `IGNORE`)
     and `StepSchemaMismatchException : SuspendoException`.
   - Add `SerialDescriptorHasher` — pure, cycle-safe canonical walk over
     `SerialDescriptor` (`serialName`, `kind`, `isNullable`, sorted/indexed
     element names + optionality + child descriptors) hashed via standard JDK
     SHA-256 (`java.security.MessageDigest`), zero reflection, zero new
     dependencies.
   - Wire `onSchemaMismatch: SchemaMismatchPolicy = SchemaMismatchPolicy.WARN_AND_CONTINUE`
     (plus an optional `onSchemaMismatchEvent` callback hook for logging/metrics)
     on `Suspendo.workflow(...)` and optional `version: Int = 1` on
     `WorkflowContext.step(...)`.
   - Check recorded vs expected `schemaHash` on `COMPLETED` lookup when both
     are non-null (`null` recorded hash = pre-v1 row, never mismatches).
2. **Journal backends (`suspendo-postgres`, `suspendo-sqlite`, `InMemoryJournal`):**
   - Postgres: ship additive `db/V2__add_step_schema_hash.sql`
     (`ALTER TABLE suspendo_step_journal ADD COLUMN IF NOT EXISTS schema_hash text NULL;`)
     — consistent with `PostgresJournal`'s never-auto-migrate rule.
   - SQLite: add `schema_hash TEXT NULL` to the schema resource (and idempotent
     column check for existing local files).
   - Persist `schema_hash` on `complete(...)` and return it on `lookup(...)`.
3. **Tests (`suspendo-test`, `suspendo-core`):**
   - Extend `AbstractJournalContract` with `schemaHash` round-trip and `null`
     legacy-row cases.
   - Kotest specs covering `SerialDescriptorHasher` determinism (including
     self-referential/recursive types and `@SerialName` stability),
     `WARN_AND_CONTINUE`, `FAIL_FAST`, `IGNORE`, and `version` bumps.
4. **Optional tiny follow-up (or same milestone):** expose
   `suspendo.step.schema.mismatch` counter in `suspendo-micrometer` and
   `onSchemaMismatch` in `suspendo-ktor` / `suspendo-spring` configuration.

### Explicitly deferred (not in v1)

- **Pinned version routing on the `suspendo_workflows` run-header**
  (Option (c)'s remaining half — `workflow_type`/`workflow_version` columns +
  `versionedWorkflow` DSL — v2, once multi-week workflows justify it). The
  minimal run-header itself was pulled forward to M3 (issue
  [#60](https://github.com/suspendo-dev/suspendo/issues/60)): workflow-level
  status that stops `claimNext` once a workflow finishes.
- **Automatic payload migration / upcasters** (users handle breaking DTO
  transitions explicitly via Option (d) sealed unions or optional fields).
- **Orphaned-step detection / diagnostics** (v2, paired with the run-header:
  the deleted-step re-claim hazard is already eliminated by the header;
  what remains is *surfacing* the drift — warning on rows a finished replay
  never visited).
- **Positional replay, `patched()` markers, or compiler-plugin determinism
  checks** (deferred beyond M3 per [Design notes](design-notes.md#deferred-deliberately)).
- **JVM bytecode or lambda hashing** (rejected; proven unreliable by DBOS Java's
  fallback-hash limitations).

---

## References

- Temporal — [Workflow Definition & Determinism](https://docs.temporal.io/workflow-definition)
- Temporal — [Patching](https://docs.temporal.io/patching)
- Temporal — [Java SDK Workflow Versioning](https://docs.temporal.io/develop/java/versioning)
- Temporal — [Worker Versioning](https://docs.temporal.io/worker-versioning)
- Restate — [Service Versioning & Immutable Deployments](https://docs.restate.dev/services/versioning)
- Restate — [Error Reference (`RT0016` journal mismatch)](https://docs.restate.dev/references/errors#rt0016)
- DBOS — [Upgrading Workflow Code (Java)](https://docs.dbos.dev/java/tutorials/upgrading-workflows)
- DBOS — [Architecture](https://docs.dbos.dev/architecture)
- DBOS Java source — [`StepsDAO.java`](https://github.com/dbos-inc/dbos-transact-java/blob/main/transact/src/main/java/dev/dbos/transact/database/dao/StepsDAO.java)
- Kotlin — [Serialize Polymorphic Classes (`kotlinx.serialization`)](https://kotlinlang.org/docs/serialization-polymorphism.html)
- Kotlin — [Configure JSON Serialization (`kotlinx.serialization`)](https://kotlinlang.org/docs/serialization-configure-json-serialization.html)
- Kotlin API — [`SerialDescriptor`](https://kotlinlang.org/api/kotlinx.serialization/kotlinx-serialization-core/kotlinx.serialization.descriptors/-serial-descriptor/)
