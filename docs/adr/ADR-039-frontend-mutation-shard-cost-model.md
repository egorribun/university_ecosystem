# ADR-039: Frontend Mutation Shard Cost Model

## Status

Accepted (execution lane amended by [ADR-047](ADR-047-risk-based-quality-policy.md) stage Q1 — full frontend Stryker moved to nightly/manual lanes outside the MVP release gate; no longer in `ci.yml`)

## Date

2026-09-21

## Context

`frontend/scripts/run-stryker.mjs` partitions the Stryker mutation universe
into a fixed 64 logical shards. A first attempt has no historical timing
model, so the planner falls back to a checked-in table,
`firstAttemptSourceCostWeights`, that assigns each source a "relative
placement cost". A source whose weight exceeds one is treated as *expensive*
and routed into a cost-aware lane; everything else is packed by locality and
mutant count.

That table has been maintained reactively: when a shard reached its deadline,
the sources it carried were given a "timeout guard weight" annotated with the
offending run. Runs 33863748227, 33994803565, 34003977528, 34634679511,
34743194178, 35023906328, 35160102569 and 35327250942 each contributed
entries or tuning constants this way. Despite that, shard 26/64 reached its
in-process deadline in three consecutive runs (35470088045 at 9,900,000 ms,
35517610350 at 13,500,000 ms).

Run 35517610350 is the first run that makes the table measurable. Sixty-three
of its sixty-four shards completed and uploaded `mutation.json`, which records
`static` and `testsCompleted` for every mutant, and the preflight artifact
records the exact plan those shards executed. Replaying the planner offline
against that artifact reproduces the shipped plan byte for byte, so the model
and the outcome can be compared directly.

Correlating each shard's measured wall time against candidate predictors:

| predictor | Pearson r |
|:---|---:|
| planner `estimatedCost` (the checked-in weights) | **-0.03** |
| mutant count | 0.42 |
| measured `testsCompleted` | **0.82** |

The weight table does not predict cost. It is uncorrelated noise, which is why
adding entries to it has not stopped the same shard from timing out. The
symptom is visible directly in the plan: shard 26 ran 225 minutes for 1,418
mutants while shard 62 ran 39 minutes for 1,086, and shard 1 ran 111 minutes
for 127.

Five candidate repairs were replanned offline against that same universe and
scored against the measured cost of the resulting lanes:

| change | worst lane |
|:---|:---|
| as shipped | 1,418 mutants / 61,554 measured cost |
| `firstAttemptRegularMutantsPerShard` 1,024 → 256 | unchanged (inert; `Math.max(1_024, …)` clamps it) |
| shard-26 sources → `firstAttemptStaticHotspotFiles` | 1,447 mutants (worse) |
| `firstAttemptUnitSplitFactor` 16 → 24/32/48 | 4,069 mutants (much worse) |
| shard-26 sources → `firstAttemptDedicatedFiles` (3/5/8/12) | 3,078-17,224 mutants (much worse) |
| weight table replaced with measured tests-per-mutant | 3,978 mutants / 81,766 cost (worse) |

The first-attempt packer is a lane-reservation and locality heuristic, not a
cost balancer; it reads a weight only as a binary "expensive" flag. Feeding it
better numbers does not make it balance, and spending lanes on isolation makes
the remaining lanes denser. The 64-lane budget is saturated.

Supplying the same measured costs through the planner's *other* input does
work. `planMutationShards` already accepts a `historicalCosts` map and, when
present, balances on cost instead of count. Planning run 35517610350's
universe with per-source costs derived from its own reports lowers the
measured cost imbalance from **48.9x to 8.4x** and the largest lane from 1,418
to 1,259 mutants.

The planner, `buildHistoricalCostArtifact`, `historicalCostModelCosts`, and the
`STRYKER_HISTORICAL_COSTS_ARTIFACT` input are implemented in
`frontend/scripts/run-stryker.mjs`. The active `ci.yml` preflight now searches
recent successful runs on the PR branch, downloads a compatible cost/preflight
pair, verifies it offline, and replans the current run's preflight when a
candidate passes. Shard execution remains fresh: historical timings are advice,
not reused mutation results. If no candidate is usable, the baseline planner
remains the fallback. `validatedHistoricalCosts` requires a cost for every
viable source; partial reports must not silently become complete cost evidence.

A shard's measured duration is held to the shard job cap. The planner may split
one source over several shards, and its cost is the sum of those parts, so such
an entry records `shardCount` (two or more, at most the mutant count and 256)
and is bounded by that many caps. An entry without it is bounded by one cap.

The active workflow bounds the cross-run search to a 30-second deadline, at
most three candidate runs, one 50-run listing page, at most five artifact pages
per candidate, 400 artifacts, and 64 MiB per downloaded archive. It binds the
cost and preflight artifacts to the same successful run, attempt, and tested
SHA, and checks the server-provided artifact digests. The offline selector then
checks compatibility, freshness, complete viable-source coverage, and the
archive contents. The cost archive must contain exactly one regular
`HISTORICAL_COSTS.json`; the materialized candidate directory must contain only
that one unlinked regular file. Any invalid, incomplete, stale, or over-budget
candidate must leave the baseline planner in place.

One O2 bound is not yet satisfied by the active workflow: the credential-bearing
cross-run discovery step measures its 30-second deadline with JavaScript
`Date.now()`, which is a wall clock and can move. The Python selector has a
`time.monotonic()` request budget, but the workflow invokes it only in
`--offline-snapshot` mode after discovery and download. The live discovery path
must use a monotonic deadline, and its contract tests must prove the complete
request/download budget expires fail-closed. Until then, bounded search and
artifact validation are implemented, but O2 is not fully closed. The measured
run above lacked one shard, which prevented bootstrapping from that particular
run.

## Decision

The reactive weight table is closed to new entries. A shard that reaches its
deadline is not to be answered by adding a `timeout guard weight`, because
that mechanism has been measured and does not work.

Until the historical cost model is wired in, the frontend shard envelope is
sized from measurement rather than from re-planning. The shard job cap is 270
minutes and the in-process Stryker deadline is 15,300,000 ms (255 minutes),
keeping the in-process deadline strictly below the job cap so the runner
reports its own overrun and the evidence upload still runs (the property
ADR-era run 35327250942 established). The measured 1,842 shard-minutes at
`max-parallel: 6` imply a roughly 307-minute throughput lower bound, not a
wall-clock upper bound. Queueing, lane imbalance and a long final shard can
extend the critical path. Raising the ceiling improves the opportunity to
produce complete diagnostic evidence; it is not evidence of faster execution
or unchanged wall-clock duration.

This envelope is explicitly a means, not an end: its purpose is to let one
complete 64-shard run exist so the cost model can be bootstrapped.

## Consequences

A frontend mutation shard may now occupy a runner for up to 270 minutes.
Its effect on total matrix duration and runner occupancy must be measured on
comparable completed runs; neither is guaranteed to remain unchanged.

The weight table remains in the source because removing it would reshuffle
every lane, and a reshuffle cannot be validated offline against wall time. It
is frozen, not deleted; its entries retain their provenance comments as
history.

Cross-run historical-cost selection is now wired into the PR preflight, with
compatibility, source-inventory, age, run/attempt, digest, and archive-member
checks. The active network discovery still needs a monotonic end-to-end deadline
before the O2 selector contract is complete. Historical timing is planning
advice, never a substitute for fresh mutation results. The larger envelope is a
temporary completion/diagnostic measure, not certification that timeouts or load
imbalance are resolved.

## References

- `frontend/scripts/run-stryker.mjs` — `planMutationShards`,
  `validatedHistoricalCosts`, `assignFirstAttemptMutationUnits`,
  `firstAttemptSourceCostWeights`
- `.github/workflows/ci.yml` — `stryker-shards`
- `.github/workflows/nightly-full-gate.yml`,
  `.github/workflows/manual-mutation-evidence.yml`
- `quality/ci-check-catalog.json` — expected timeout and duration
- Run 35517610350 — the preflight artifact and 63 shard reports this ADR
  measures

## Amendment 2026-12-17: 96 logical shards for the nightly and manual lanes

Nightly run 49791420658 (source `750b0f7be`; the planner reproduces its
assignments offline from that source) lost shard 27/64 and shard 45/64 to the
255-minute deadline. Shard 27 carried 5,628 mutants, every cost-aware and
static hotspot range at once; shard 45 carried 237 module-level mutants (Stryker
reported 239 static ones in the `src/db/schemas` and `src/data` tables) that
spent 98% of its time reloading the test environment. The cause was the lane reserve, not a missing weight: the
regular lanes asked for `ceil(53,108 / 1,024)` shards, which left one shard of
the 37 remaining after the dedicated ranges for all the expensive ranges.

The v1.1 change keeps the planner's structure and moves three numbers, the last
two of them only for a plan of at least 96 shards (see below):

- the logical shard count is 96 (`STRYKER_SHARD_COUNT`, the matrix and the
  catalog names), with 96 matrix jobs well below GitHub's 256-job matrix limit;
- a regular lane targets 1,280 mutants instead of 1,024, so the regular lanes
  reserve 42 shards instead of 52, which leaves room for the twelve cost-aware
  lanes and eleven static hotspot lanes of their own;
- the module-level sources of shard 45 are weighted and listed as static
  hotspot files, which routes them into those lanes.

The initial test run deadline (`dryRunTimeoutMinutes`) is 60 minutes instead
of 30. The shard deadline (255 minutes) and the 100% threshold, the inventory
check and the aggregate are unchanged.

The workflow, catalog and contract-test wiring of the 96-shard count (the pinned
nightly workflow, the manual workflow, the recorder's expected shard count and
`tests/test_quality_workflow_contract.py`, which is companion evidence of a
Semgrep disposition row) is a separate change. Until it lands the lanes still
request 64 shards from this planner.

That is why the 1,280-mutant lane and the extra static hotspot files (five when this
amendment was written, nine since the amendment of 2026-12-20) apply only
when the requested shard count is at least 96 (`firstAttemptTuningFor` in
`run-stryker.mjs`). At 64 shards the 31 dedicated ranges leave 33 shards, the
regular reserve clamps to 32 and one expensive lane remains; the extra hotspot files
would be routed into that lane, which is the lane that held 5,628 mutants. A
plan for fewer than 96 shards, or without an explicit shard count, keeps the
1,024-mutant lane and the hotspot list it had before v1.1 and is identical to the
plan of that planner. `run-stryker-planning.test.mjs` pins it with the digests
of the plans that planner produced for a nightly-sized inventory at 64 and 95
shards and without a count, and pins the 96-shard plan separately.

On 2026-12-19 the owner also raised the nightly's `max-parallel` from 8 to 16,
which runs the 96 shards in six waves of sixteen instead of twelve waves of
eight; the manual lane keeps 20. The planner's own tests now plan 96 shards
(`run-stryker-planning.test.mjs`). The wiring above, with `max-parallel: 16`
and the rebinding of the workflow digests it moves in the reusable-workflow
baseline fixture, is prepared as a patch for the owner and is not applied by
this change.

## Amendment 2026-12-20: static lanes are filled by reloads

Nightly run 50587831615 was the first with 96 frontend shards (sixteen at a time).
Lane 48/96 reached the 255-minute shard deadline at 190 of its 192 mutants and wrote
no report. It held the 41 static mutants of `db/schemas/schedule.ts` and the ranges
of `db/index.ts`, which reload the whole suite, beside `hydration.ts`, `SEO.tsx` and
`Snackbar.tsx`. The planner filled the static lanes by mutant count, so a lane with 52
static mutants, 45 of them reloading the whole suite, looked the same as one with 52
cheap ones. Lane 87/96 held the 41 static mutants of `i18n/config.ts` among about 1,100
ordinary mutants and was still running after three hours.

A static mutant cannot be tied to a test: Stryker reloads the test environment and
runs every test that vitest relates to the mutated source until one fails. The 91
lanes of that run that had finished fit a model of about ten minutes per lane, 0.08
minute per ordinary mutant, 3.7 minutes per static mutant of a source whose related
graph is the whole suite, 1.1 to 1.3 minutes for a graph of 1,000 to 10,999 tests and
next to nothing below that (R squared 0.86, against 0.65 for a plain count of static
mutants). A whole-suite reload took between 2.4 and 5.3 minutes in the three lanes that
isolated them, so the budget assumes about five.

The v1.1 tuning (96 shards or more; fewer shards keep the planner they had) now
carries a table of the static mutants and related tests of each source that matters.
A source counts one reload per static mutant when its graph is the whole suite, 0.3
for a graph of 1,000 tests or more, and none below that. When the static lanes are
fewer than the lanes that the static hotspot sources need to hold their mutants under
the static unit budget (`staticLaneRequirement` in `run-stryker.mjs`), which is the
nightly case, the units are placed largest first into the lane with the fewest
reloads; a small term for the mutants keeps lanes of similar reloads from drifting
apart in size. `i18n/config.ts`, `stores/sessionEpoch.ts`, `app/queryClient.ts` and
`utils/accountLocalData.ts` join the static hotspot sources, which makes nine. The table is a snapshot of main
0f5aa45e5: the static flags come from a Stryker dry run of 192 sources (those that the
reports of nightly run 49376869753 did not cover or that had changed since) and from
those reports for the rest. A source that is not listed counts no reload, and a stale
entry costs balance only; every mutant stays in exactly one range.

Replaying the preflight universe of main 0f5aa45e5 (62,619 mutants) at 96 shards, the
lanes with the most whole-suite static mutants went from 46, 45, 42 and 30 (lanes 44,
48, 87 and 50) to 46, 41, 33 and 22 (lanes 44, 45, 46 and 48), and the slowest lane
by the fitted model from 287 to 197 minutes; no lane is above 200 minutes, where four
were. The shard count, `max-parallel`, the shard deadline and every threshold are
unchanged.

What the planner guarantees, and what it does not. It balances the static lanes it
has; it does not enforce a reload budget. The 46 mutants of `db/schemas/messages.ts`
and the 41 of `db/schemas/schedule.ts` are each enclosed by one mutant and cannot be
split, so each keeps a lane to itself. At 4.7 minutes a reload, the `schedule.ts` lane
(41 reloads) takes about 215 minutes with the 22-minute initial run (41 x 4.7 + 22),
a margin of about 40 minutes under the 255-minute deadline. The `messages.ts` lane
(46 reloads) took 163 minutes in all in run 50587831615, 2.4 minutes a reload; at
4.7 minutes it would take about 238 minutes (a margin of 17) and at 5.3 minutes about
266, past the deadline. If a mutant there keeps timing out, the planner has no further
lever and the shard deadline is the owner's decision.

Headroom and the cliff. The regular reserve is taken first, so every ordinary mutant
that the inventory gains shrinks the static group. In a replay that adds ordinary
500-mutant files to the 62,619 mutants, the largest lane stays at 46 reloads up to
about 71,000 mutants (14 percent more), then rises to 54 at about 73,000, 61 at 74,000,
78 at 75,000, 113 at 76,600 and 224 at 78,600, when one to three static lanes are left
and the ranges of nine sources pile into them. The figures move with how the reserve
rounds, not smoothly. The assignment that counts mutants instead of reloads has the
same cliff. The planner does not fail on it. The preflight log of the `generate` step
(`describeStaticReloadBudget` in `run-stryker.mjs`) prints the largest estimate per lane,
and a `WARNING` line for every lane above the reference of 40 reloads, naming whether
the lane is one enclosed range that cannot be split or several ranges that show the
static lanes ran short. The reference is a reading aid and not a gate. The owner's
answer to a warning of the second kind is more shards or a new table, not a change to
the planner.

Which lanes carry measured sources. `run-stryker-planning.test.mjs` pins the budget
with `estimateStaticReloads` for a fixture of the nightly shape: no lane plans more
than 40 reloads unless one enclosed range of one source is larger, the `schedule.ts`
and `db/index.ts` ranges share no lane, and no regular lane of the fixture carries a
static hotspot. That holds for the hotspot sources, not for every measured source. In
the replay of main 0f5aa45e5, measured sources that are not hotspot sources do sit in
regular lanes: `utils/campusTimezone.ts` (lane 55, 6.9 reloads), `utils/media.ts`
(lane 56, 7.8), `hooks/auth/useAuthApi.ts` (lane 78, 3.0), `notifications/contract.ts`
(lane 87, 4.5) and `stores/authIdentity.ts` with `stores/logoutNoticeStore.ts`
(lane 94, 16.8, the most of any regular lane). They cost 17 reloads at most, about
80 minutes at 4.7 minutes each, so they do not need a lane of their own.

Refreshing the table. The table (`firstAttemptV11StaticMeasurements`) goes stale as
sources change, and a test (`keeps every source of the v1.1 static model on disk`)
fails when a source in the table, in the hotspot list or in the cost weights no longer
exists under `frontend/src`. A stale count costs balance only, but refresh it before
the nightly shows a lane above the reference:

1. Count static mutants per source. Each mutant of a Stryker report carries a `static`
   flag. Take the merged `mutation.json` of the latest complete nightly and count, per
   file, the mutants with `static: true` whose status is not `Ignored`. For a source
   that the report does not cover or that changed since, run a Stryker dry run on a
   copy of the tree with `stryker.config.mjs`, `STRYKER_MUTATE_JSON` set to those
   sources and a throwaway reporter whose `onMutationTestingPlanReady` handler counts
   the entries of `mutantPlans` with `mutant.static === true` and `plan === "Run"` per
   `mutant.fileName`, then exits. The dry run runs the whole suite and takes about 35
   minutes.
2. Count the related tests per source. With the vitest Node API, create a vitest
   instance, set `config.related` to the source and call
   `getRelevantTestSpecifications`; sum the tests of the returned files from
   `vitest list --json`. The suite has about 11,500 tests, and 11,000 or more count as
   the whole suite.
3. Keep the sources with at least three reloads (static mutants times the weight of
   their related tests: 1 for 11,000 tests or more, 0.3 for 1,000 or more, 0 below) as
   `[source, static mutants, related tests]` rows, largest first, and update the
   snapshot commit in the comment above the table.
4. Replan the preflight of that commit at 96 shards and read the output of
   `describeStaticReloadBudget`. A source that shares a regular lane with more than
   about 20 reloads is added to `firstAttemptV11StaticHotspotFiles` with a weight of 16
   in `firstAttemptV11SourceCostWeights`.
5. Run `node --test scripts/run-stryker.test.mjs`; review the changes to the pinned
   96-shard shape and to the budget test before accepting them.
