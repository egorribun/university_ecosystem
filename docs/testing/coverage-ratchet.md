# Coverage ratchet and patch coverage (ADR-047 stage Q3)

[ADR-047](../adr/ADR-047-risk-based-quality-policy.md) stage Q3 replaces the 100 %
floors outside Tier 0 with two rules. Two scripts implement them on the quality
manifest that `normalize_coverage_reports.py` writes.

**No workflow runs these scripts yet.** The current 100 % gates stay in force and
blocking until the stage is wired in.

## Component ratchet

```bash
python scripts/quality/coverage_ratchet.py \
  --current artifacts/coverage/quality-manifest.json \
  --baseline <main run>/artifacts/coverage/quality-manifest.json \
  --expected-commit-sha <tested commit> \
  --expected-baseline-sha <main commit>
```

- The floor of each component metric is the `main` value rounded down to one decimal.
  A measured value may not fall below it.
- A metric that `main` does not measure keeps a floor of 100 %.
- A metric or component that `main` measures may not disappear.
- The baseline must come from a `push` run of `ci.yml` on `main` of the same
  repository.

## Patch coverage

```bash
python scripts/quality/patch_coverage_floor.py \
  --manifest artifacts/coverage/quality-manifest.json \
  --expected-commit-sha <tested commit> \
  --base-sha <base commit of the pull request>
```

- Each component needs at least 90 % of the executable lines that
  `<base>...HEAD` adds or changes in its measured sources.
- Line hits come from the coverage.py JSON, LCOV and Go coverprofile files that the
  manifest names, after their SHA-256 matches.
- Tier 0 files are not counted here: the manifest requires them at 100 % as whole
  files. Every Rust source is Tier 0, so there is no Rust line reader; a Rust change
  outside Tier 0 fails as unusable input.
- A renamed file counts only its new or changed lines.
- Partially covered branches count as covered lines, as they do in `diff-cover`.

## Exit status

`0` passed, `1` below a floor, `2` unusable input. Unusable input covers a missing,
empty or altered report, a manifest that did not pass or belongs to another commit,
a changed source that its report does not list, and an unknown base commit.
