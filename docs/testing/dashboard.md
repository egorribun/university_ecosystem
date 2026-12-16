# Quality dashboard

The rendered quality dashboard is not committed to this repository; this file only says where it is
published. The scheduled
**Quality History** workflow (`.github/workflows/quality-history.yml`, protected
`main` only) renders it from the certified CI quality manifests of recent
successful runs. The live dashboard is published in two places:

- the job summary of each Quality History run (Actions, then Quality History,
  then the run, then Summary); and
- the workflow artifact `quality-history-<source-sha>-attempt-<run-attempt>`,
  which contains `dashboard.md` and the `quality-history/` manifests it links
  to. The artifact is retained for 90 days.

The workflow has read-only repository permissions. It does not commit, push or
open pull requests.

A `—` in the rendered dashboard means evidence was not observed. It is never a
passing score. Historical CI-capacity observations are diagnostic context only,
not current release evidence. Release evidence is defined by
[ADR-047](../adr/ADR-047-risk-based-quality-policy.md) and the required checks in
[`quality/release-required-checks.json`](../../quality/release-required-checks.json).

## Mutation score trend (ADR-047 stage Q2)

The renderer (`scripts/quality/generate_dashboard.py`) also publishes the
nightly mutation scores when it is given `--mutation-history-dir`, a directory
of score records written by `scripts/quality/mutation_regression.py build`. A
record holds the exact `killed / viable` counters of one nightly run per file,
and the `total`, `component:<name>` and `tier0` scopes derived from them. A run
with a missing or unverifiable shard produces an incomplete record: it carries
no score, never passes the regression check and is never a baseline.

`mutation_regression.py compare` fails when any scope falls by more than one
percentage point against the previous complete run (ADR-047 decision 3). The
previous run is chosen by `select_mutation_baseline_cli.py` from the artifacts
of earlier runs, or from a local directory with `--baseline-dir`.

The scheduled **Mutation Score Record** workflow
(`.github/workflows/mutation-score-record.yml`) runs these scripts. It reads the
shard evidence of finished Nightly Full Quality Gate runs and never edits the
nightly workflow. Each invocation records the oldest finished nightly run that
has no record yet (a run that is still running waits for the next invocation),
for the frontend (Stryker) and backend (mutmut) lanes separately. The record is
uploaded as `mutation-score-record-<tool>-<nightly run>-<attempt>`; its presence
is the "already recorded" guard. An incomplete nightly is recorded as incomplete
and the job fails. The workflow does nothing until the repository variable
`MUTATION_SCORE_RECORD_ENABLED` is set to `true`; switching it on is the owner's
decision, and the trend stays empty until then.
