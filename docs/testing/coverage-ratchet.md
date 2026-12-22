# Coverage ratchet (ADR-047 stage Q3)

[ADR-047](../adr/ADR-047-risk-based-quality-policy.md) stage Q3 keeps coverage totals
from falling below the last certified `main` run. `coverage_ratchet.py` implements
that rule on the quality manifest that `normalize_coverage_reports.py` writes.
Changed lines stay at 100 %, which CI already enforces with `diff-cover` (owner
decision of 2026-12-22).

**No workflow runs this script yet.** The current 100 % gates stay in force and
blocking until the stage is wired in.

## Component floors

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

## Exit status

`0` passed, `1` below a floor, `2` unusable input. Unusable input covers a missing
or unreadable manifest, a manifest that did not pass or belongs to another commit,
and a baseline that is not a `main` push run.
