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
and the `total`, `component:<name>` and `tier0` scopes derived from them. An
incomplete record carries no score, never passes the regression check and is
never a baseline.

`mutation_regression.py compare` fails when any scope (overall or across files
whose mutant set is byte-identical in both runs) falls by more than one
percentage point against the last passing complete run (ADR-047 decision 3). The
baseline is chosen by `select_mutation_baseline_cli.py` from the artifacts of
earlier runs, or passed directly from a local directory via
`mutation_regression.py compare --baseline-dir`.

The scheduled **Mutation Score Record** workflow
(`.github/workflows/mutation-score-record.yml`) runs these scripts. It reads the
shard evidence of finished Nightly Full Quality Gate runs and never edits the
nightly workflow. Each invocation records the oldest finished nightly run that
has no record yet (a run that is still running waits for the next invocation),
for the frontend (Stryker) and backend (mutmut) lanes separately. The record is
uploaded as `mutation-score-record-<tool>-<nightly run>-<attempt>`; its presence
is the "already recorded" guard. Only nightly runs of the last 7 days are
considered. The workflow does nothing until the repository variable
`MUTATION_SCORE_RECORD_ENABLED` is set to `true`; switching it on is the owner's
decision, and the trend stays empty until then. Switch it on 7 or more days after
this recorder has reached `main`: earlier backend runs carry no provenance, and
each of them would end in a red job.

**Frontend.** An incomplete nightly is recorded as incomplete: the job fails and
the trend shows a row that says why. A later attempt of the run is recorded
again.

**Backend.** Each shard comes from its newest verified attempt, so "Re-run failed
jobs" on the nightly run completes it. If a shard is missing, or does not belong
to that run, commit and plan, nothing is recorded:

- the `mutmut` recorder job is red and the trend gets no row;
- the reason is the error annotation of that job. It is also in the refusal note,
  the artifact `mutation-score-refusal-mutmut-<nightly run>-<attempt>` of the
  recorder run, kept for 7 days;
- that attempt is not chosen again. A new attempt of the nightly run is picked up
  by itself. To retry the same attempt, delete the note; its evidence does not
  change, so this helps only if the recorder was at fault.

A backend run is recorded once. That includes a first record that is incomplete
(for example because of a stale equivalent-mutant entry): no later attempt is
recorded until that record artifact is deleted.
