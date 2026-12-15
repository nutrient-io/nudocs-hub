# Agent Instructions (`nudocs-hub`)

This repository is collaboratively developed by humans and coding agents. Follow these conventions before starting or shipping work.

## Roadmap Single Source of Truth

- **Structured source (edit this):** [`docs/roadmap.json`](docs/roadmap.json)
- **Rendered interactive graph (generated):** [`docs/ROADMAP-GRAPH.html`](docs/ROADMAP-GRAPH.html)

Never edit `docs/ROADMAP-GRAPH.html` by hand; run `pnpm roadmap:build` and `pnpm roadmap:check` after modifying `docs/roadmap.json`.

## Required Verification Checks

Before opening or merging a PR, verify:

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm roadmap:check
(cd packages/cli && go test ./...)
pnpm test
pnpm test:e2e
```

## Key References

- Architecture & security invariants: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
- Security compliance matrix: [`docs/SECURITY-SIGNOFF.md`](docs/SECURITY-SIGNOFF.md)
- Security disclosure policy: [`SECURITY.md`](SECURITY.md)
