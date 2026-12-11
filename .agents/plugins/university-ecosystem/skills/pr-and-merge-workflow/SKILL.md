---
name: pr-and-merge-workflow
description: Use when committing, pushing, updating STATUS.md, or merging pull requests in university_ecosystem. Enforces egorribun branch rules, commit scopes, .secrets.baseline handling, and safe gh pr merge flags.
---

# PR & Merge Workflow Runbook

## 1. Branch & Commit Rules

- Active development branch is **`egorribun`**. Never push directly to `main`, `followups`, or `next-batch`, and never force-push or delete `egorribun`.
- Commit prefix conventions:
  - Business wave features/fixes: `feat(waveXX):`, `fix(waveXX):`, `refactor(waveXX):`
  - Quality, security, CI, harness, docs, tests (NOT wave work): `fix(quality):`, `fix(security):`, `refactor(harness):`, `test(contracts):`, `docs(quality):`
- **NEVER** include a `Co-Authored-By` trailer.
- **NEVER** use `--no-verify`.
- **NEVER** edit byte-pinned files (`frontend/src/main.tsx`, `frontend/scripts/check-bundle-budget.test.mjs`, `frontend/scripts/authenticated-visual-audit.mjs`, `.github/workflows/nightly-full-gate.yml`).

## 2. Pre-Commit & Secrets Baseline

1. Keep LF line endings on all repository files (except `.ps1`, `.bat`, `.cmd`).
2. Keep `docs/superpowers/plans/STATUS.md` at **150 lines or fewer**.
3. If `detect-secrets` or pre-commit touches `.secrets.baseline` unexpectedly, verify with:
   ```powershell
   uv run pytest tests/test_verify_secrets_baseline.py -q
   ```
   Do **not** add new baseline entries, inline pragmas, or wildcards. Re-stage `.secrets.baseline` only when an authorized pre-commit normalization requires it.

## 3. Safe PR Merge

- Never cancel CI runs (`gh run cancel` is forbidden).
- Never run `scripts/merge-as-admin.ps1` to work around a failed or unavailable check.
- Always merge with explicit merge commit and head-SHA pin:
  ```powershell
  gh pr merge <PR_NUMBER> --merge --match-head-commit <FULL_40_CHAR_HEAD_SHA>
  ```
- Never use `--admin`, `--auto`, `--squash`, or `--rebase`.
- Release actions (`git tag`, `git push --tags`, `gh release`, `release.yml`, `docker push`, `cosign`) require explicit owner confirmation.
