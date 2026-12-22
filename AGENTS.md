# University Ecosystem contributor standards

This file records repository-wide requirements. Follow the more specific instructions in each domain file:

- Backend (`app/`): [app/AGENTS.md](app/AGENTS.md) — Python, FastAPI, SQLAlchemy, DI, security and data-access rules.
- Frontend (`frontend/`): [frontend/AGENTS.md](frontend/AGENTS.md) — React, TypeScript, routing, state, validation, SSR and accessibility.
- Services (`services/`): [services/AGENTS.md](services/AGENTS.md) — Go services, Caddy, testing and host tooling.

The main components are the Python backend, React frontend, Go services, Rust extension (`native/rust_ext/`), database migrations (`alembic/`), deployment charts (`charts/`), Kubernetes manifests (`k8s/`) and quality policies (`quality/`). Domain files and the referenced policies are the source of detailed implementation rules.

## Common commands

Run these commands from the repository root.

```bash
# Python backend
uv run ruff check app/
uv run mypy --config-file pyproject.toml app/
uv run pytest tests --cov=app --cov=alembic/versions --cov-branch --cov-report=term-missing

# Frontend
npm --prefix frontend run typecheck
npm --prefix frontend run lint
npm --prefix frontend run test -- --silent=true
npm --prefix frontend run build

# Go services
(cd services/gateway && go test -v -race ./...)
(cd services/ws-hub && go test -v -race ./...)
(cd services/file-processor && go test -v -race ./...)

# Repository harness
python verify_harness.py
```

Use the pinned tool versions and container guidance in the domain files and CI workflows.

## Git and review

- The active development branch is `egorribun`. Follow the existing pull-request workflow.
- Feature commits use `feat(waveXX):`, `fix(waveXX):` or `refactor(waveXX):`. Quality, security, CI, documentation and test maintenance use a non-wave scope such as `fix(quality):`, `fix(security):`, `test(contracts):` or `docs(quality):`.
- NEVER include `Co-Authored-By` trailers. Testing coverage and roadmaps are not wave work.
- Integrate through pull requests and required checks. Do not force-push or delete `egorribun`; rebase only local commits that have never been pushed. Use the admin bypass only when the owner explicitly authorizes the named pull request. Never run `scripts/merge-as-admin.ps1` to work around a failed or unavailable check; diagnose the gate or wait for recovery. Preserve all other branch-protection rules.
- After `detect-secrets` or pre-commit hooks run, re-stage `.secrets.baseline` with `git add .secrets.baseline`.

## Quality & Zero-Warning Contract

The authoritative coverage policy is [ADR-047](docs/adr/ADR-047-risk-based-quality-policy.md), implemented by [quality/quality-contract.json](quality/quality-contract.json) and [quality/ownership-mapping.json](quality/ownership-mapping.json). Keep existing thresholds and required checks, with no new warnings. A policy change requires the ADR process and explicit owner authorization.

- Tier 0 files, including `alembic/versions/202611020000_mvp_baseline.py` and all other migrations, require 100% line, statement, branch and function coverage. The owner retired the obsolete 131-file migration exception on 2026-11-02; no migration coverage exception is active. Immutable historical fixtures retain its negative controls without restoring the retired policy.
- Other components keep their current contract floors until ADR-047 stage Q3. The current 100% patch-coverage requirement remains until ADR-047 stage Q3; the planned Q3 no-decrease ratchet and 90% changed-line floor are not active early.
- ADR-047 stage Q1 keeps full Python `mutmut` and frontend Stryker in nightly/manual lanes outside the MVP release gate. The Q1/Q4 source migration is integrated; every new source SHA still needs its own required-check evidence. The nightly no-regression check is planned for stage Q2; it is not implemented by adopting this policy. Verify the remaining required checks for the current MVP source. Do not move them into the release gate or spend MVP effort raising the global mutation score. Equivalent mutants are registered one record per mutant in `quality/mutation-exclusions.json` (ADR-061), each with an approver, evidence, a fingerprint of the mutated code and an expiry at most 90 days ahead, never by file or pattern; quarantine and manual `Killed` reclassification are forbidden.
- The detect-secrets baseline contains 242 identities. The disposition policy contains 524 finite approved path/type/digest identities. The cap is 525: the 525th slot is reserved for one frozen-release-candidate commit identity at `quality/frozen-rc.json`, which the freeze change appends and which these counts exclude (ADR-047). The latest published 510-record pre-ZAP state includes the approved Go image identity, benchmark-helper provenance rebinds and existing row13 companion rebind; ZAP appends one exact public image checksum identity in `.zap/image.txt` and preserves all 510 records unchanged. The owner-approved Calico v3.30.3 manifest checksum identity at `scripts/k8s/networkpolicy_runtime_proof.sh:34` appends the 512th record and preserves the prior 511. The Go, ZAP and Calico additions expire 2027-01-10. At the earlier WASM CLI checkpoint, three `public_integrity_digest` identities were appended after 506 records, binding the official wasm-bindgen CLI checksum in the Dockerfile, reusable producer workflow and parity test, with expiry 2027-01-10. At the earlier zlib restoration checkpoint, eight previously approved APK integrity identities followed the 497-record prefix at indexes 497–504. Those historical checkpoints do not imply that identity bytes remained unchanged across subsequent authorized one-to-one rebinds; existing approval scope and expiry values remain in force. Gitleaks has a separate set of exactly 27 immutable historical commit/path/rule/line fingerprints in [.gitleaksignore](.gitleaksignore), and the Semgrep disposition ledger remains at 15 rows. This count is inventory only, not evidence of a passing scan or required checks. Every new source SHA requires its own validation; these inventories do not authorize new or changed findings.
- Matching is exact and fail-closed: changed or unmatched findings block; expired dispositions do not match. Do not add baseline entries, inline pragmas, automatic approvals, broad exclusions, wildcards, reclassifications, expiry extensions or scanner bypasses. Keep each finding in its existing category.
- Preserve all 78 required CI context/app pairs, blocking CodeQL `code_scanning` and the existing hooks. Do not remove, rename or weaken a required context or hook without the explicit owner authorization recorded in ADR-047.
- Keep final-source validation and required checks for every new source SHA. Policy records alone do not establish a passing scan, test or hosted check.
- On 2026-12-06 the owner approved renewing the dated exceptions that lapse on 2027-01-09 or 2027-01-10 once, for one 90-day cycle, to review day 2026-12-15 and expiry 2027-03-15 ([ADR-047](docs/adr/ADR-047-risk-based-quality-policy.md#expiry-renewal-disposition-ledger-verifier-and-dated-scanner-exceptions-owner-approved-2026-12-06)): all 524 disposition records, the 15 Semgrep rows, the Trivy, Dependency Review and TruffleHog exceptions (not GHSA-6mp9-8xrw-74r4, added on 2026-12-11), the ZAP decisions for rules 40026, 10106, 10202, 20012 and 10055-6 (not the other ZAP rows), the actionlint pin and the ADR-048 review. Earlier expiry dates in this file are the original approvals. The next renewal or removal must be on `main` by 2027-03-12.
- On 2026-12-22 the owner approved moving GHSA-6mp9-8xrw-74r4 and ZAP rules 10015, 10017, 10027, 10054, 10063, 40012, 40014 and 90022 from 2027-01-10 to 2027-03-15 ([ADR-047](docs/adr/ADR-047-risk-based-quality-policy.md#expiry-extension-of-ghsa-6mp9-8xrw-74r4-and-eight-zap-rules-owner-approved-2026-12-22)).

The principal source-bound checks are [tests/test_quality_contract.py](tests/test_quality_contract.py), [tests/test_verify_secrets_baseline.py](tests/test_verify_secrets_baseline.py), [tests/test_gitleaks_dispositions_contract.py](tests/test_gitleaks_dispositions_contract.py) and [tests/test_ci_check_catalog.py](tests/test_ci_check_catalog.py). Current implementation and audit state is recorded in [STATUS.md](docs/superpowers/plans/STATUS.md); audit references are indexed in [docs/audits/INDEX.md](docs/audits/INDEX.md).

## Infrastructure and cross-service security

- Preserve the Python 3.14 slim Bookworm, Node 24 Alpine, Go 1.27 Alpine, and distroless static Debian 12 image families. The current digest-pinned Dockerfile tags are `python:3.14.8-slim-bookworm`, `node:24.21.0-alpine`, `golang:1.27.5-alpine3.24`, and `gcr.io/distroless/static-debian12`; use those exact tags when documenting current image references. These tags identify families/versions; the Dockerfiles also pin immutable digests. The file processor also ships `grpc_health_probe`. Kyverno Policy 9 rejects empty and `:latest` tags; image references must use semantic versions or immutable digests.
- Preserve health checks: backend `/health/ready`; file processor `grpc_health_probe -addr=:50051`; Prometheus `/-/healthy`; Grafana `/api/health`; imgproxy `imgproxy health`; Tempo and Loki HTTP health endpoints. Temporal runs with `BIND_ON_IP=0.0.0.0` on the Compose bridge network.
- Process Kubernetes `${...}` variables through `scripts/apply_raw_k8s.sh` before `kubectl apply`. The wrapper allowlists manifests, requires variables, validates the registry and accepts `IMAGE_TAG` only as a 40-character commit SHA or semantic version. Direct `envsubst | kubectl apply` is forbidden.
- Keep `charts/university-ecosystem/values.yaml` parameterized for frontend, backend, ingress TLS, resources and HPA.
- Preserve ADR-013 dual-key JWT rotation: the old key verifies during transition and the new key signs; ExternalSecrets refresh every minute. Preserve centralized logging redaction for email and phone data (ADR-012).
- Retain path-traversal checks in backend storage, frontend SSR and the Go file processor. The gateway signs verified internal identity with HMAC-SHA256; receiving services verify `X-Internal-Signature`.

## Documentation and private material

Use [docs/README.md](docs/README.md), [docs/audits/INDEX.md](docs/audits/INDEX.md), ADR-047 and `STATUS.md` for current policy and audit detail rather than copying approval history here. Preserve Git history. Keep credential-shaped rescue material private and isolated; do not commit session logs or superseded snapshots.
