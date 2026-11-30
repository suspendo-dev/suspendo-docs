# Benchmarks

Journal throughput per step, measured by the `suspendo-bench` module
([issue #38](https://github.com/suspendo-dev/suspendo/issues/38)) — JMH
benchmarks over the journal protocol only, no engine internals.

> **Directional only.** These numbers come from one developer machine, not a
> controlled lab environment, and are not marketing figures. Use them to
> compare backends and operation shapes, not as absolute capacity claims for
> your hardware. Run `:suspendo-bench:jmhRun` on your own machine for numbers
> that mean something to you.

## Results

One dev box: AMD Ryzen 7 7700 (8 cores), 31 GiB RAM, Windows 11 (build
26300), JDK 21.0.5 (LTS), Postgres 18 in a Testcontainers container (Docker
Desktop). JMH 1.37, throughput mode, 3 forks × (3 warmup + 3 measurement)
iterations × 5s, error is the JMH 99.9% confidence interval.

### completeStep — one journaled step completion (`markRunning` + `complete`)

| Backend | payload ≈ 64 chars | payload ≈ 1024 chars |
|---|---|---|
| in-memory (testkit baseline) | 5,021,416 ± 483,827 ops/s | 5,032,562 ± 371,452 ops/s |
| SQLite (file-backed) | 912 ± 7 ops/s | 900 ± 9 ops/s |
| Postgres | 431 ± 9 ops/s | 417 ± 14 ops/s |

`completeStep` performs **two** journal writes (the running mark and the
completion), so at database speeds it is the full per-step durability cost:
~2.3 ms per journaled step on Postgres, ~1.1 ms on SQLite in this setup.

### scheduleTimer — one durable timer scheduled

| Backend | timer due 50 ms out |
|---|---|
| in-memory (testkit baseline) | 4,407,327 ± 292,171 ops/s |
| SQLite (file-backed) | 1,827 ± 84 ops/s |
| Postgres | 1,033 ± 10 ops/s |

`scheduleTimer` is **one** journal write, which is why it runs roughly twice
`completeStep`'s rate on the database backends — the ratios, not the absolute
numbers, are the durable part of this table.

### pollScan — one `pollDueTimers` scan over K due timers

| Backend | K = 10 | K = 1000 |
|---|---|---|
| in-memory (testkit baseline) | 4,423,028 ± 388,066 scans/s | 9,153 ± 482 scans/s |
| SQLite (file-backed) | 29,601 ± 939 scans/s | 1,320 ± 56 scans/s |
| Postgres | 2,084 ± 47 scans/s | 1,140 ± 40 scans/s |

The Postgres scan degrades the least with K — the delivery decision is an
indexed read and the row transfer dominates. The scans never mutate (delivery
is at-least-once by contract), so each measured op is a pure read.

## What is measured (and what is not)

- `sqlite` and `postgres` write numbers are **fresh-step costs**: every
  measured op lands on a step/timer ref written for the first time, like real
  work. The in-memory journal retains every record and would collapse under
  GC on a per-invocation-fresh workload (measured: 2.5M ops/s in warmup
  decaying to 50K ops/s by the third iteration), so its workload cycles a
  bounded pool of 1M refs and burns through it during warmup: its numbers are
  the steady-state ceiling, where `completeStep` hits the terminal-record
  guard (a completed outcome is never overwritten) instead of a first write.
- Payloads are JSON (Postgres stores `jsonb`) — a short pad string inside a
  `{"pad":"…"}` object, ≈64 or ≈1024 characters.
- SQLite is one file-backed database per fork (fresh temp dir); Postgres is
  one Testcontainers container per trial behind a small Hikari pool, initialized
  with the journal DDL from the suspendo-postgres jar.
- Every op runs through `runBlocking` — the coroutine bridge is measured for
  all backends alike; only the in-memory baseline sits anywhere near the
  bridge's own ceiling. Timer schedules use 50 ms due times and the seeded
  scan timers are already due: nothing in the suite ever sleeps.

## Reproduce

```bash
./gradlew :suspendo-bench:jmhRun                                  # whole suite (committed defaults: 3 forks x 3 x 5s)
./gradlew :suspendo-bench:jmhRun -PjmhArgs="-p backend=postgres"  # one backend
./gradlew :suspendo-bench:jmhRun -PjmhArgs='pollScan.*'           # one scenario (JMH regex)
```

The Postgres scenario needs a local Docker daemon. Machine-variance honesty:
JMH forks multiple JVMs on purpose — do not shrink the fork count for
prettier error bars.
