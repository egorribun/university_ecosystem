# ADR-059: Kill Every Non-Equivalent Mutant, Outside the Release Gates

<!-- cspell:ignore mutmut -->

## Status

Proposed. It supersedes the mutation target in decision 3 of
[ADR-047](ADR-047-risk-based-quality-policy.md) if it is accepted. Nothing in
this record takes effect until the owner accepts it; until then ADR-047 stays in
force exactly as written.

## Date

2026-12-16

## Context

Decision 3 of ADR-047 took mutation testing out of the release gate and set a
"working target" of 80 % for domain logic and 100 % for Tier 0 files. Decision 4
says that a mutant proven equivalent is recorded in
`quality/mutation-exclusions.json` with an owner, a reason, evidence and an
expiry at most 90 days ahead, and that nobody chases equivalents.

The owner now wants every killable mutant in the repository killed, with the
tests written by a second AI agent working in a separate clone and checked by
the Claude reviewer on our side. The release is not involved: v1.0.0 ships
before this work starts and mutation stays outside every release gate.

Measured baseline (nightly run 49376869753 on `af33be6a5`, 60 of 64 frontend
shards reported; shards 27, 45, 61 and 62 failed and produced no report):

| Measure | Value |
|---|---|
| Frontend viable mutants measured | 37,142 in 432 files |
| Not killed | 5,409 survived, 10 without coverage |
| Detected by Stryker as timeout or runtime error | 103 and 17 |
| Score, Stryker's definition (timeouts count as detected) | 31,723 / 37,142 = 85.41 % |
| Score, the repository inventory definition (only `Killed`) | 31,620 / 37,142 = 85.13 % |
| Files at 100 % | 130 of 432 |
| Tier 0 files by the repository matcher (`tier0_rules`, case-sensitive) | 23 files, 2,799 / 3,084 = 90.76 % |
| Not measured | the files of shards 27, 45, 61 and 62, about 10,500 planned mutants, including Tier 0 files such as `src/ssrAuth.ts` |

There is no current backend figure: `mutmut` needs `fork`, so the full backend
run exists only as a hosted workflow. Go has an advisory diagnostic only
([ADR-038](ADR-038-go-mutation-diagnostic-boundary.md)); Rust and WASM have no
mutation tool. A target of "100 % everywhere" is therefore a measured target for
the frontend and an unmeasured aim for the other components.

The repository's own inventory gate (`validate-stryker-inventory.mjs`) accepts
only `Killed`, governed presentation ignores
([ADR-040](ADR-040-frontend-mutation-presentation-ignorer.md)) and provenance-bound
TypeScript compile errors. A `Timeout` or `RuntimeError` mutant is detected by
Stryker but rejected by that gate. This ADR does not change the gate.

## Decision

1. **The target.** Every mutant that can be killed is killed. "Killable" means a
   viable mutant (not a compile error, not a governed ignore under ADR-040) that
   is not recorded as equivalent under decision 4 of ADR-047. The target applies
   to the frontend now and to the backend, Go services and Rust crates once each
   has a first measurement and a tool that can be run to completion. Until a
   component has a measurement its target is an aim, not a figure.
2. **Mutation stays outside the release gates.** `ci-success` and the release
   workflows do not depend on any mutation job. Decision 3 of ADR-047 keeps its
   first sentence, and the nightly regression check planned for stage Q2 is not
   affected. Reaching or missing the target never blocks a release.
3. **Who writes and who checks.** A second agent (Gemini, in a separate local
   clone, with its push URL disabled) writes tests only. Every batch is one
   commit and is checked by the Claude reviewer with a mechanical script and by
   reading the diff. The script confirms that only test paths changed, that no
   suppression, skip, snapshot or type escape was added, that no existing test
   or assertion was removed or loosened, that the tests pass repeatedly and in
   random order, that type checking and linting are clean and that Stryker
   really kills the claimed mutants. A claim that is not confirmed counts
   against the batch.
4. **Equivalent mutants.** The writing agent never edits
   `quality/mutation-exclusions.json`. It records a proof in a proposals file;
   the Claude reviewer decides, and approves the entry on the owner's delegation
   of 2026-12-16. The owner is not asked per mutant. Each entry keeps the fields
   and the expiry rule of decision 4: owner, reason, evidence, at most 90 days.
   Quarantine and manual reclassification as `Killed` stay forbidden.
5. **Timeouts and runtime errors.** They are reported on their own line. A test
   that makes such a mutant fail promptly turns it into `Killed`. Where no such
   test exists, the case is recorded as a proposal with the hang or crash
   explained. Whether a detected-but-not-`Killed` mutant counts toward the score
   is an open question for the owner (see below); the inventory gate is not
   changed here.
6. **Presentation stays out.** The ADR-040 ignorer is unchanged. No test may pin
   a class string, a spacing or a colour to kill a mutant.

## Consequences

### Costs we accept, stated plainly

- **ADR-047's objection still holds.** A uniform 100 % cannot be reached by tests
  alone: equivalent mutants cannot be killed, and killing presentation mutants
  pins styling. This decision answers it with the register (decision 4) and the
  ignorer (decision 6), not by denying it. The remaining risk is tests that kill
  a mutant without checking anything useful. The reviewer reads every batch for
  that, which is a continuing cost of about one review per 50 to 100 mutants,
  roughly 65 batches for the 5,430 measured survivors and timeouts.
- **ADR-040's objection still holds.** Behavioural survivors that sit next to a
  class or style choice still need a test of the condition. The agent is told to
  assert behaviour through the public interface and the reviewer rejects
  implementation-shaped tests.
- **The register must be renewed every 90 days.** Each equivalent entry expires
  at most 90 days after creation. Every entry needs a fresh look before then, and
  an expired entry becomes an open mutant again. If a few percent of 5,400
  survivors are equivalent, that is hundreds of entries to re-validate on a
  rolling schedule. The share of equivalents is unknown until batches are done;
  it is to be recorded after the first ten.
- **Runner hours.** The last full nightly frontend run used 64 shard jobs and
  about 95 runner hours, with the longest shard at 256 minutes. Four shards still
  failed. A complete re-measurement costs about that much each time, so the work
  uses focused local runs and asks for a hosted full run only at milestones. The
  backend, Go and Rust runs have no figure yet and may cost more.
- **Test suite growth.** Thousands of added tests lengthen every pull request's
  frontend test run and the per-test dry run of each Stryker shard (ADR-039). The
  size is not measured; it is to be recorded after the first ten batches and
  reviewed then.
- **Local versus hosted differences.** Local Windows runs and the hosted Linux
  runs can disagree on a few mutants. A mutant that is open in the hosted run is
  open, whatever the local result says.
- **Unmeasured shards.** About 10,500 mutants, among them Tier 0 files, have no
  nightly figure and must be measured first.

### Benefits

- Tests that describe behaviour that is currently unprotected, starting with the
  Tier 0 authentication, session and MFA code.
- A measured list of what is equivalent, with proofs, instead of a count.
- No change to the release, to required checks or to any threshold.

### Open questions for the owner

1. Does a `Timeout` or `RuntimeError` mutant count as killed for the target?
   Stryker says yes; `validate-stryker-inventory.mjs` says no.
2. May the reviewer-approved exclusions be renewed in bulk when evidence is
   unchanged, or must each be re-read? ADR-047 decision 4 does not say.
3. When to schedule the first hosted full re-measurement.

## Verification

- A batch is accepted only when the reviewer's script ends with every check
  passed and the diff has been read. Partial runs are not a pass.
- The score is re-measured on the hosted nightly, not only locally.
- This record becomes Accepted only by an owner decision. The change to
  ADR-047 is then a pointer from its decision 3 to this record.

## Related decisions

- [ADR-038: Go Mutation Diagnostic Boundary](ADR-038-go-mutation-diagnostic-boundary.md)
- [ADR-039: Frontend Mutation Shard Cost Model](ADR-039-frontend-mutation-shard-cost-model.md)
- [ADR-040: Frontend Mutation Presentation Ignorer](ADR-040-frontend-mutation-presentation-ignorer.md)
- [ADR-045: Mutation Hang Diagnostics Without a Kill Watchdog](ADR-045-mutation-hang-diagnostics-without-a-kill-watchdog.md)
- [ADR-047: Risk-Based Quality Policy for the MVP Release](ADR-047-risk-based-quality-policy.md)
