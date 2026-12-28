# Testing and quality guide

University Ecosystem uses one fail-closed quality contract across Python,
TypeScript, Go, Rust, browser tests, infrastructure, and supply-chain checks.
The machine-readable source of truth is
[`quality/quality-contract.json`](quality/quality-contract.json); documentation
must not duplicate its thresholds as a second policy source.

## What 100% means

- Every native metric supported by a component's coverage tool must satisfy
  the component threshold in the quality contract.
- Changed lines and every measured component total stay at 100% (ADR-047 note
  of 2026-12-22: no 90% floor and no separate ratchet is planned); unsupported
  counters retain their current contract representation.
- [ADR-047](docs/adr/ADR-047-risk-based-quality-policy.md) Q1/Q4 migrations are
  integrated. Full mutation runs remain nightly/manual and do not block release;
  global 100% mutation closure is not an MVP task. The Q2 no-regression check
  (`mutation-score-record.yml`, see [the dashboard](docs/testing/dashboard.md))
  stays off until the owner sets `MUTATION_SCORE_RECORD_ENABLED`; required
  PR/main checks and current coverage floors remain blocking.
- Tier 0 code must remain fully covered for every metric its source report can
  represent.
- Unsupported counters are reported as unsupported, never converted to a
  fabricated pass. YAML, Docker, shell, schemas, and generated artifacts are
  verified through lint, render, contract, policy, and smoke tests.

## Install reproducibly

```powershell
uv sync --frozen
npm ci --prefix frontend
go work sync
```

Use the Python, Node, Go, and Rust versions pinned by the repository and CI.
Do not update lockfiles as a side effect of running tests.

## Fast feedback

```powershell
uv run pytest -q <focused-test-files>
uv run ruff check <changed-python-files>
npm run typecheck --prefix frontend
npm run test --prefix frontend -- <focused-test-files>
```

Focused commands are development feedback only. A completion claim requires
the full relevant suites and policy gates.

## Canonical coverage commands

### Python backend

```powershell
New-Item -ItemType Directory -Force artifacts/coverage/python | Out-Null
uv run pytest tests -n 4 --dist loadfile --cov=app --cov=alembic/versions --cov-branch `
  --cov-report=xml:coverage.xml `
  --cov-report=json:artifacts/coverage/python/coverage.json `
  --cov-report=term:skip-covered
```

The command inherits the fail-closed threshold from `pyproject.toml`; do not
override it on the command line. It collects the configured Python source roots
(`app` and `alembic/versions`) for code exercised by this local test run, but it
does not execute the PostgreSQL migration round-trip and is not the release
aggregate. For the MVP baseline upgrade and schema drift check against the test
database, run `make db-validate` (`make alembic-check` is an alias); the baseline
requires PostgreSQL and is irreversible, so there is no SQLite round-trip.
`alembic check` does not see a column length that only the models declare or any
CHECK constraint; `tests/integration/test_schema_agreement_postgres.py` compares
the catalogs of a model-built and a migrated database: column types, nullability
and server defaults, CHECK, primary key, unique and foreign key constraints,
indexes with their options, ordered enum labels and scalar ORM defaults. The
differences that exist today are listed one by one, each with its reason, in
`tests/fixtures/schema_agreement.py`; any other difference, or a listed one that
is gone, fails the test.

The canonical release result is the required `Coverage & Quality Policy Gate`.
It combines all four backend shard coverage artifacts with the `DB Migration
Gate (Postgres)` coverage for upgrade to head, the approved supported downgrade,
and upgrade back to head. The gate normalizes and validates the same-SHA
`artifacts/coverage/quality-manifest.json`, then uploads the
`quality-evidence-<sha>-attempt-<run-attempt>` artifact. Use that complete
artifact and passing gate for current-source aggregate evidence; a local report
does not replace PostgreSQL migration evidence. Current coverage floors,
including Tier 0 100% requirements, remain unchanged.

### Frontend

CI runs four Vitest shards on separate runners and merges their Istanbul
reports. For a local correctness run:

```powershell
npm run test:ci --prefix frontend
```

For exact CI parity, run `--shard=1/4` through `--shard=4/4` into separate
coverage directories and merge them with
`frontend/scripts/merge-vitest-coverage.mjs`. Never merge incomplete shards.

The nightly `nightly-test-order.yml` lane runs the same four shards with a
shuffled file and test order to expose tests that depend on execution order. The
order is fixed by the seed and the shard only for the same commit, so to replay a
failing night locally check out the commit shown in the run summary and run
`npm run test --prefix frontend -- --shard=<n>/4 --sequence.shuffle --sequence.seed=<seed>`
with the seed and shard from that summary. Any rerun of the run replays the same
seed; see the
[CI check catalog runbook](docs/testing/ci-check-catalog-runbook.md#nightly-test-order-check).

### Go services

Run each independent module from its own directory:

```powershell
Push-Location services/gateway
go test -count=1 -race -covermode=atomic -coverprofile=coverage.out ./...
Pop-Location

Push-Location services/ws-hub
go test -count=1 -race -covermode=atomic -coverprofile=coverage.out ./...
Pop-Location

Push-Location services/file-processor
go test -count=1 -race -covermode=atomic -coverprofile=coverage.out ./...
Pop-Location

Push-Location services/pkg/logging
go test -count=1 -race -covermode=atomic -coverprofile=coverage.out ./...
Pop-Location

Push-Location services/pkg/spiffe
go test -count=1 -race -covermode=atomic -coverprofile=coverage.out ./...
Pop-Location

Push-Location services/pkg/spicedb
go test -count=1 -race -covermode=atomic -coverprofile=coverage.out ./...
Pop-Location
```

The quality manifest reports the three deployable services independently and
merges logging, SPIFFE, and SpiceDB evidence into the `go-shared` component
with `scripts/quality/merge_go_coverprofiles.py`. Generated protobuf bindings
are build-checked but excluded from authored-source coverage.

### Rust and WASM

Run `cargo test` and `cargo clippy --all-targets --all-features -- -D warnings`
for every workspace or crate. The exact `cargo llvm-cov` line, function, and
nightly branch commands are pinned in
[`.github/workflows/ci.yml`](.github/workflows/ci.yml); use that workflow as the
cross-platform report contract.

## Repository gates

```powershell
# Hermetic developer-harness checks (--include-global-config also inspects
# optional per-developer configuration)
python verify_harness.py --repo-only
# Hook runtime regressions: corruption, concurrency, timeouts and Go discovery
python -m pytest tests/test_harness_hook_runtime.py tests/contracts/test_stop_quality_gate_contract.py -q
# Skip, orphan and anti-pattern inventory
uv run python scripts/quality/check_orphans_and_anti_patterns.py
# Relative Markdown links and heading anchors
uv run pytest tests/test_markdown_links.py -q
```

The verifier checks repository configuration, hook JSON protocol and behavior.
State-writing tests use temporary state and targets; mutating CLI tests use
copied hooks, and dispatch tests mock tool processes. The verifier does not
format working files or reset `.agents/hooks/.gate_state.json`.
Real toolchain checks remain in `scripts/fast_preflight.py`, pre-commit and CI;
a green verifier is not coverage, product acceptance or release certification.

The existing `.agents/hooks.json` uses the Antigravity protocol, which runs
commands with `.agents/` as its working directory (`python hooks/runner.py pre-tool`,
`post-tool`, or `stop`), receiving camelCase JSON on stdin. Explicit invocation
from the repository root is available with `python .agents/hooks/runner.py pre-tool`,
`post-tool` or `stop`. It is not automatically discovered by Codex. Native Codex
hooks need their own registration and protocol adapter; see the
[official hook documentation](https://developers.openai.com/codex/hooks/).
Native Antigravity subagent profiles and project runbook skills live in
`.agents/plugins/university-ecosystem/` (`agents/*.md` and `skills/*/SKILL.md`).

One type check runs at a time for one user, across all clones and worktrees, and
starts only while at most 72 % of the memory is used. The hooks above, the
`.husky/pre-push` type check, the mypy commit hook and the type checks of
`scripts/fast_preflight.py` share that slot; all but the hooks above go through
`.agents/hooks/run_in_type_check_slot.py`, which waits up to ten minutes and then
stops with an error, so a check is never left out in silence.
A compiler does not outlive its slot: a killed hook takes it along on Windows,
and on Linux and macOS the slot stays taken until the compiler ends.

After an edit, a check that cannot start is recorded as not passed, and the agent
is told so. The stop gate waits at most 25 seconds for it. A check that did not
run is reported as `NOT CHECKED` once, and the next stop may finish: it is not a
defect to repair, and it is never recorded as passed. A recorded failure is run
again at the stop and cleared only by a run that passes. While type errors of an
earlier run are open, no stop finishes before a check passes. Checks on GitHub
run without the slot.

## Browser tests

```powershell
# Mocked-API Playwright matrix (Chromium, Firefox, WebKit, mobile WebKit)
npm run test:e2e --prefix frontend

# Live acceptance lane: real backend, database, seeded roles and Mailpit
$liveStateParent = Join-Path (python -c "import tempfile; print(tempfile.gettempdir())") 'ue-live-acceptance'
$liveStateDir = Join-Path $liveStateParent ('run-' + [guid]::NewGuid().ToString('N'))
python -m scripts.live_stand up --in-place --state-dir $liveStateDir --ref HEAD --stack core
python -m scripts.live_stand seed --in-place --state-dir $liveStateDir --demo
python -m scripts.live_stand e2e --in-place --state-dir $liveStateDir --mode full
python -m scripts.live_stand stop --in-place --state-dir $liveStateDir
```

Run the example in one clean checkout. With `--in-place`, `--ref` must match
that checkout's `HEAD`. The live Playwright setup verifies the endpoints with
`uv run --frozen --no-sync` in that checkout. In a fresh worktree, run
`uv sync --frozen` before `e2e`; otherwise setup fails before any test runs.
For the shared Stage 4 and 5 stand, check out the exact
`main` commit selected in the [MVP release plan](docs/superpowers/plans/MVP_MASTER_PLAN.md#4-критический-путь)
before starting Core. A developer run on `egorribun` does not replace acceptance
and restore evidence collected on that `main` commit.

Keep the generated configuration in an owned temporary run directory. The CLI
assigns a separate Compose project and checks resource ownership; `stop`
preserves demo data, while explicit `teardown` deletes only the validated run
resources. Product acceptance uses Core; the frozen-release full smoke
explicitly uses `--stack full`. Coordinate any source edits until the live run
ends. A missing optional service is an explicit environment skip, never a pass.

Supply the same `--state-dir` with every `--in-place` command. The directory
must be a direct `run-*` child under Python's temporary `ue-live-acceptance`
root. The `e2e` wrapper validates owned endpoints and supplies ephemeral
credentials; use it for acceptance rather than invoking the npm script without
the stand's environment. `status` reads existing state without creating a run.

## Normalize and validate evidence

Raw coverage output is not the final gate. CI normalizes all reports into
`artifacts/coverage/quality-manifest.json`, verifies report freshness and the
commit SHA, and then runs:

```powershell
uv run python scripts/quality/validate_quality_contract.py `
  --manifest artifacts/coverage/quality-manifest.json
```

Coverage reports, test XML, browser traces, and benchmark output are generated
artifacts. Do not commit them unless a fixture test explicitly owns the file.

## Reliability rules

- Synchronize on observable events or state; do not use arbitrary sleeps as a
  correctness assertion.
- Do not make a flaky test pass by raising a timeout, adding retries, or
  weakening an assertion without proving the root cause.
- Use deterministic clocks, random seeds, ports, and disposable external
  services.
- A skipped test is acceptable only when its explicit, expiring policy entry
  or environment contract makes the skip intentional.
- Preserve the first failure and diagnostics; reruns are supporting evidence,
  not a replacement for the original result.

See the [flaky-test audit runbook](docs/testing/flaky-test-audit-runbook.md),
[performance baseline policy](docs/testing/performance-regression-baseline.md),
and [quality dashboard](docs/testing/dashboard.md) for operational evidence.
