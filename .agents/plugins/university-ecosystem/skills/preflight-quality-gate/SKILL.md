---
name: preflight-quality-gate
description: Use when validating local changes in university_ecosystem before committing or opening a PR. Runs fast_preflight.py, verify_harness.py, custom AST linter, Ruff/Mypy/ESLint/tsc, and ADR-047 coverage checks.
---

# Preflight Quality Gate Runbook

Run the narrowest check while iterating, then run the full local preflight before pushing.

## 1. Fast Parallel Preflight (Recommended Default)

```powershell
uv run python scripts/fast_preflight.py
```

Writes an ignored JSON report to `artifacts/fast-preflight/fast-preflight.json` and runs frontend typecheck/lint/format/i18n, message contract, backend typecheck/lint, `verify_harness.py --repo-only`, and focused CI contract tests in parallel.

## 2. Targeted Subsystem Checks

- **Backend (`app/`)**:
  ```powershell
  uv run ruff check app/
  uv run ruff format --check app/
  uv run mypy --config-file pyproject.toml app/
  uv run --frozen python scripts/custom_ast_linter.py
  uv run pytest tests --cov=app --cov=alembic/versions --cov-branch --cov-report=term-missing
  ```
- **Frontend (`frontend/`)**:
  ```powershell
  npm --prefix frontend run typecheck
  npm --prefix frontend run lint:all
  npm --prefix frontend run test -- --silent=true
  npm --prefix frontend run build
  ```
- **Repository Harness & Hook Contracts**:
  ```powershell
  uv run python verify_harness.py --repo-only
  uv run pytest tests/test_harness_hook_runtime.py tests/contracts/test_stop_quality_gate_contract.py tests/contracts/test_hook_input_contract.py -q
  ```
- **Security & Policy Ledgers**:
  ```powershell
  uv run pytest tests/test_quality_contract.py tests/test_verify_secrets_baseline.py tests/test_gitleaks_dispositions_contract.py tests/test_ci_check_catalog.py -q
  ```

## 3. ADR-047 Non-Negotiable Checklist

- Zero new warnings, zero new inline suppressions (`# noqa`, `type: ignore`, `eslint-disable`, `@ts-ignore`, inline Semgrep suppressions, `pytest.mark.skip`).
- Tier 0 files (including all migrations in `alembic/versions/`) require **100%** line, statement, branch, and function coverage.
- Every `errors.*` translation key added in `app/` must exist in `app/core/localization/dictionary.py` (`uv run pytest tests/test_localization_key_coverage.py -q`).
- Never bypass hooks with `--no-verify`; fix the underlying issue.
