# University Ecosystem Dev Kit (Antigravity Plugin)

Native workspace plugin providing domain-tuned subagents and repository runbook skills for `university_ecosystem`.

## Included Subagents (`agents/`)

- **`lead-architect`** — System architecture, ADR governance, cross-service contracts (read-only).
- **`tdd-developer`** — RED-GREEN-REFACTOR implementation across Python, TypeScript/React, Go, and Rust.
- **`qa-e2e-tester`** — Playwright E2E, WCAG 2.2 AA accessibility, SSR hydration checks.
- **`security-auditor`** — Argon2id/RS256/SpiceDB/CSRF/path-traversal/baseline security audits (offline).
- **`perf-optimizer`** — Frontend 500 KiB bundle budget, SQL `EXPLAIN (ANALYZE, BUFFERS)`, cache/XFetch, profiling.

## Included Runbook Skills (`skills/`)

- `preflight-quality-gate` — Fast local preflight, harness verification, custom AST linter, ADR-047 coverage checks.
- `pr-and-merge-workflow` — Branch `egorribun` commit rules, `.secrets.baseline`, `STATUS.md <= 150` lines, safe `gh pr merge`.
- `alembic-db-migrations` — SQLAlchemy 2.0 `lazy="noload"`, ADR-036 dual defaults, Tier 0 100% migration coverage.
- `go-and-docker-stack` — Dockerized Go `-race` / `golangci-lint` on Windows, Compose files, Caddyfile lockstep.
- `k8s-helm-safe-deploy` — `scripts/apply_raw_k8s.sh`, Helm linting, Kyverno Policy 9 digest/semver enforcement.
- `frontend-wasm-and-contracts` — Valibot exclusivity, WASM sanitizer provenance, OpenAPI/MSW generation, 500 KiB budget.
