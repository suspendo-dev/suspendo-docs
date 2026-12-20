# suspendo-docs

The documentation site for [Suspendo](https://github.com/suspendo-dev/suspendo) —
embedded, coroutine-native durable execution for Kotlin ("suspend a step,
survive a crash"). Published to GitHub Pages at
[suspendo-dev.github.io/suspendo-docs](https://suspendo-dev.github.io/suspendo-docs/)
via the `deploy.yml` workflow on every push to `main` and on a nightly
rebuild (the API reference follows the library's latest release). Every pull
request builds the site with the same `mkdocs build --strict` and link checks.

Built with [mkdocs-material](https://squidfunk.github.io/mkdocs-material/); the API
reference (Dokka for the nine published modules) is generated from the library
repository's latest release tag during deploy and served under
[/api/](https://suspendo-dev.github.io/suspendo-docs/api/).

## What's in `docs/`

| Section | Pages |
|---|---|
| Start here | `index.md`, `getting-started.md`, `comparison.md` (Suspendo vs DBOS vs Temporal) |
| Core engine | `step-engine.md`, `postgres-journal.md`, `sqlite-journal.md`, `retention.md`, `testkit.md`, `benchmarks.md` |
| Expressiveness | `scheduled-workflows.md`, `signals.md`, `updates.md`, `events.md`, `queues.md`, `side-effects.md` (D12), `workflow-versioning.md` (D10) |
| Integrations | `ktor-plugin.md` (incl. run listing), `console.md` (the opt-in web console), `spring-integration.md`, `metrics.md`, `detekt.md`, `timer-poller-wiring.md` |
| Design | `design-notes.md` (decisions D1–D25), `comparison.md` (incl. market landscape), `roadmap.md` |

The project's operating decisions (D1–D25) live in
[design-notes.md](docs/design-notes.md) — each feature page links back to the
decision that produced it.

## Build locally

```bash
uv run --with-requirements requirements.txt mkdocs build --strict
node .github/scripts/link-check.mjs docs            # internal links: pages and anchors
node .github/scripts/link-check.mjs docs --external # plus external links (advisory)
```

(`uv` is the only tool dependency; Python is provisioned automatically. `requirements.txt` pins the docs toolchain. CI runs the same `mkdocs build --strict` gate and the internal link check on every pull request — warnings and broken internal links fail the build; the external link check runs on the nightly rebuild only.)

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
- [suspendo-dev/examples](https://github.com/suspendo-dev/examples) — `ktor-postgres`, `spring-postgres`, `sqlite-quickstart`, `approval-gate`, `queue-worker`, `update-roundtrip`, `events-pipeline`

## License

[MIT](LICENSE), like the library.
