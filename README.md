# suspendo-docs

The documentation site for [Suspendo](https://github.com/suspendo-dev/suspendo) —
embedded, coroutine-native durable execution for Kotlin ("suspend a step,
survive a crash"). Published to GitHub Pages at
[suspendo-dev.github.io/suspendo-docs](https://suspendo-dev.github.io/suspendo-docs/)
via the `deploy.yml` workflow on every push to `main`.

Built with [mkdocs-material](https://squidfunk.github.io/mkdocs-material/); the API
reference (Dokka for the eight published modules) is generated from the library
repository during deploy and served under
[/api/](https://suspendo-dev.github.io/suspendo-docs/api/).

## What's in `docs/`

| Section | Pages |
|---|---|
| Start here | `index.md`, `getting-started.md`, `comparison.md` (Suspendo vs DBOS vs Temporal) |
| Core engine | `step-engine.md`, `postgres-journal.md`, `sqlite-journal.md`, `testkit.md`, `benchmarks.md` |
| Expressiveness | `scheduled-workflows.md`, `signals.md`, `side-effects.md` (D12), `workflow-versioning.md` (D10) |
| Integrations | `ktor-plugin.md`, `spring-integration.md`, `metrics.md`, `run-listing.md`, `timer-poller-wiring.md` |
| Design | `design-notes.md` (decisions D1–D18), `landscape.md`, `roadmap.md` |

The project's operating decisions (D1–D18) live in
[design-notes.md](docs/design-notes.md) — each feature page links back to the
decision that produced it.

## Build locally

```bash
uv run --with mkdocs-material mkdocs build --strict
```

(`uv` is the only tool dependency; Python is provisioned automatically. CI
runs the same `mkdocs build --strict` gate — warnings fail the build.)

## Repo conventions

- **Single-line paragraphs** — no hard wraps inside paragraphs; mkdocs renders
  them identically and diffs stay meaningful.
- **`announcement.md` is a draft** — the Show HN / r/Kotlin post the owner
  reviews and publishes. It is excluded from the build via `exclude_docs` and
  must never appear in the sitemap, search index, or nav.
- **Worktree protocol** — edits happen on a branch via a git worktree, never by
  checking out branches in the main clone (see the operating manual in the
  library repository's `AGENTS.md`).
- **Docs-sync mandate** — pages must match the shipped library behavior; when
  a library PR changes user-facing behavior, the docs change lands with it.

## Related repositories

- [suspendo-dev/suspendo](https://github.com/suspendo-dev/suspendo) — the library (operating manual: `AGENTS.md`)
- [suspendo-dev/examples](https://github.com/suspendo-dev/examples) — `ktor-postgres`, `spring-postgres`, `sqlite-quickstart`, `approval-gate`

## License

[MIT](LICENSE), like the library.
