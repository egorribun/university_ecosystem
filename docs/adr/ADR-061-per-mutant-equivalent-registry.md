# ADR-061: Per-mutant equivalent registry

## Status

Accepted (owner decision, 2026-12-20). It amends decision 4 of
[ADR-047](ADR-047-risk-based-quality-policy.md) and the list of accepted mutant
statuses of [ADR-040](ADR-040-frontend-mutation-presentation-ignorer.md). It adds no
threshold and weakens none: both mutation lanes still require 100 % of the viable
mutants.

## Date

2026-12-20

## Context

The owner decided on 2026-12-16 that the mutation target is 100 % of the killable
mutants in both lanes, frontend Stryker and backend mutmut, and on 2026-12-20 that
mutants proven equivalent are recorded one by one, never by file or by pattern.

A mutant that no test can kill, because the mutated code behaves like the original,
has to be handled somewhere. Until now there was no honest place:

- `quality/mutation-exclusions.json` held a path-level register
  (`{"version": 1, "exclusions": []}`, thirty-day expiry). No gate read it. A record
  per file would hide every future mutant of that file, which is exactly what ADR-047
  forbids.
- `buildMutationInventory` in `frontend/scripts/validate-stryker-inventory.mjs`
  accepts `Killed`, `CompileError` with checker provenance, and the four governed
  `Ignored` reasons of ADR-040. Any other status throws.
- `scripts/check_mutation_score.py` divides accepted kills by accepted kills plus all
  survivors, and treats `no tests` as incomplete evidence.

The only ways to reach 100 % were to hide survivors, to reclassify them as killed or
to quarantine them. All three stay forbidden.

## Decision

1. **One record per mutant, in `quality/mutation-exclusions.json`.** The file keeps
   its name and is rewritten as version 2:
   `{"version": 2, "equivalent_mutants": [...]}`. It ships with no record. The
   structural JSON Schema is `quality/mutation-exclusions.schema.json`; the full
   contract is enforced by one validator with two mirrored implementations,
   `scripts/quality/mutation_equivalents.py` and
   `frontend/scripts/stryker-equivalent-registry.mjs`. A shared set of conformance
   cases (`tests/fixtures/mutation_equivalents/cases.json`) holds both to the same
   verdicts, error texts and fingerprints. Both also read the file text the same way:
   a duplicate key in any object, a number written with a fraction or an exponent
   (`2.0`, `1e2`) and an integer beyond JavaScript's safe range (±9007199254740991)
   are invalid, which `JSON.parse` alone would not reject (it keeps the last
   duplicate, reads `2.0` as `2` and rounds a huge integer). The JavaScript side has
   its own small strict parser for this, and text-level vectors in the shared cases
   hold it to the Python loader. Dates and versions are matched with ASCII digits
   only.

2. **Identity.** A record names exactly one mutant of one lane.

   | Field | Frontend | Backend |
   | --- | --- | --- |
   | `lane` | `frontend` | `backend` |
   | `path` | exact file `frontend/…` | exact file `app/…py` |
   | `status` | `Survived` or `NoCoverage` | `survived` or `no tests` |
   | mutant | `mutator`, `replacement`, `start` and `end` (`line`, `column`) | `mutant`: the exact mutmut name, which must belong to `path` |
   | `mutmut_version` | – | the mutmut version that numbered the mutants; must equal the installed one |

   Frontend coordinates are the zero-based line and column of the canonical Stryker
   inventory (`mutantSignature`), not the one-based coordinates of the report.
   Wildcards, directories, glob or brace patterns and `..` segments are invalid.
   `Timeout`, `RuntimeError` and every other non-terminal or non-equivalent status
   (backend: `timeout`, `suspicious`, `segfault`, `skipped`, interrupted) can never
   be registered: they say a test run failed, not that the mutant is equivalent.

3. **Fingerprint.** Each record carries the SHA-256 of a domain tag and a canonical
   JSON document (sorted keys, no whitespace, no ASCII escaping). Frontend: the path,
   mutator, replacement, both positions and the full source lines the mutated node
   spans. Lines are counted the way Stryker's parser (Babel) counts them: a line ends
   at CR LF, a lone CR, LF, U+2028 or U+2029 and at nothing else (a vertical tab, a
   form feed or U+0085 do not end one). Inside the lines only CR LF is read as LF, so
   a checkout with Windows line endings keeps its fingerprint, while a lone CR, U+2028
   or U+2029 stays and changes it, because it is a different character in a template
   or string literal. Both validators read sources as bytes decoded as UTF-8, never
   through a newline-translating reader, and
   `tests/fixtures/mutation_equivalents/cases.json` pins the line model with shared
   vectors; a JavaScript test instruments sources with every terminator through
   Stryker's own instrumenter and checks that each mutant is found on the line the
   model reports. Backend: the path, mutant name, mutmut version and the exact source
   of the containing top-level function or method, decorators included, split into
   lines as Python's tokenizer counts them (CR LF, a lone CR and LF). A moved mutant
   keeps its fingerprint only while its own lines are unchanged; an edit of those
   lines, or any change of the mutant's identity, invalidates the record. Edits
   elsewhere in the file do not. Frontend mutants of a moved node get new coordinates,
   so the record no longer matches and must be reapproved.

4. **Limits.** At most 1000 records. The cap exists so that the registry stays a list
   a reviewer can read, not a way to hide a universe, and it is sized with headroom
   over what is expected: about 570 strong frontend candidates before tests kill some
   of them, plus a smaller number in the backend lane, and every killed candidate
   leaves the file. 500 would have been used up by the frontend candidates alone;
   1000 is 1.75 times that estimate and 2.3 % of the 43,200 mutants of the
   2026-10-08 frontend inventory (ADR-047), so a file at the cap is still a small
   fraction of the universe. Size is not a concern: a registry of 1000 records with
   every text field at its maximum length is 4.6 MB and both validators check it in
   about 0.03 s. The cap stays a hard limit; raising it needs an amendment to this
   ADR. `approved_on` must not be in the future and
   `expires_on` must lie after the validation day and at most 90 days after
   `approved_on`, counted in calendar days. Each record has a non-empty `reason`,
   `evidence` and `approved_by`. Records are sorted by lane, path and position
   (frontend) or mutant name (backend), and unique by mutant and by fingerprint, so a
   diff shows every addition and a duplicate cannot hide.

5. **Gates read the registry.**
   - Frontend: `buildMutationInventory` accepts a `Survived` or `NoCoverage` mutant
     only through an unexpired record that matches its exact identity, status and
     recomputed fingerprint. Accepted mutants are counted as `equivalentMutants` in
     the inventory summary and leave the viable denominator, so the score is still
     required to be exactly 100. A record that no mutant of the run uses is stale
     and fails the gate; so does a record whose mutant is now `Killed`,
     `CompileError` or governed `Ignored`. A record outside the source denominator is
     stale too, except in a local focused run. The aggregate step of the nightly run
     (`run-stryker.mjs`) and the evidence verifier (`verify-stryker-evidence.mjs`)
     both go through this function; the verifier judges expiry on the UTC day of the
     evidence, so evidence stays reproducible after a record expires. That day is the
     UTC day of the aggregate inventory's `generatedAt`, a value only as trustworthy
     as the aggregate job that wrote it (the inventory is hash-bound to the marker,
     not signed). The verifier therefore checks its plausibility: the timestamp must
     be canonical (`YYYY-MM-DDTHH:MM:SS.mmmZ`, round-tripping through `Date`), must
     not lie more than five minutes in the verifier's future, and must not precede the
     `generatedAt` of any shard's producer evidence by more than five minutes (every
     one canonical and not in the future as well). Back-dating the day to revive an
     expired record would need every shard's evidence to be forged too; forging the
     inventory's own contents is outside what this gate can detect.
   - Backend: `scripts/merge_mutmut_cicd_stats.py` always reads the registry and
     matches each backend record with its mutant in the complete merged run. It
     writes `equivalent_survived`, `equivalent_no_tests` and the sorted
     `equivalent_mutants` into the merged statistics, and `check_mutation_score.py`
     leaves exactly those mutants out of the score. The checker accepts equivalent
     counts only together with the names: a statistics file that counts equivalents
     without `equivalent_mutants`, repeats a name, names a mutant that is not a
     backend record of the (validated, unexpired) registry, or counts the names
     differently from the recorded statuses of those records is rejected. An expired, unmatched,
     fingerprint-mismatched or stale record, or one whose mutant timed out, makes
     the merge fail.
   - Manual incremental flow: `scripts/mutmut_ci_gate.py` calls
     `check_mutation_score.py`, which reads the registry on every run. Statistics that
     the merge step already matched (they carry `equivalent_mutants`) are used once
     the names have been checked against the registry as above. The statistics of one exact shard, and the text fallback of a local run, are
     matched there as a partial run against the mutants that run selected (from the
     exact evidence next to the statistics, or the `mutmut results --all` stream): a
     record whose mutant the run did not select is left alone, every other record is
     judged exactly as in the complete merge (expired, fingerprint-mismatched, killed,
     timed out, wrong status or wrong mutmut version fails). A malformed or expired
     registry fails the check even when it holds no record for this run.
   - Nightly score records: `scripts/quality/mutation_regression.py build` reads the
     registry and the sources of the commit the nightly run tested (`--source-root`).
     The record workflow is privileged (it holds a token and uploads artifacts), so it
     never checks that commit out: the tree of a commit that the nightly tested could
     carry anything a later step might run. It first requires the SHA to be a full
     lowercase SHA and, through the compare API, an ancestor of `main` (or `main`
     itself); the run was already chosen only if it belongs to this repository's
     nightly workflow on `main`. Then it reads `quality/mutation-exclusions.json`,
     `uv.lock` and exactly the source files that the registry's records name
     (`mutation_equivalents.py record-paths` lists them, accepting only exact
     repository paths) through the contents API as plain text into `nightly-source`.
     Nothing there is executed, no cache or artifact is restored for it, a file that
     does not exist at that commit is left for the record to report, and any other API
     failure stops the step instead of becoming a record. A frontend record is matched
     mutant by mutant by the same rules as the inventory; for mutmut the merge of the
     exact shards does the matching with the mutmut version `uv.lock` pins at that
     commit. A matched mutant is tallied as `ignored`, outside the viable denominator,
     so it is never a survivor in a record; the mutants stay in the universe digest.
     An expired, fingerprint-mismatched, killed, timed-out or unmatched (stale) record
     makes the night's record incomplete, which fails the recorder like any incomplete
     record. The empty version 1 register of commits before this ADR reads as an empty
     registry; a version 1 register with entries is invalid.
   - `scripts/quality/validate_quality_contract.py` keeps `--mutation-registry` and
     validates the file on every pull request with the same shared loader and
     validator, on the UTC day like every other gate.

6. **Approval.** A record is added only for a mutant proven equivalent, with the
   proof in `evidence`. The orchestrator approves strictly proven cases; a doubtful
   case goes to the owner and stays a surviving mutant until then. The file remains a
   policy path of the security audit's policy-integrity check. Raising the cap or the
   90-day limit needs an amendment to this ADR.

## Backend verdicts (note of 2026-12-22)

mutmut records a worker's exit code as the verdict on its mutant, so the backend
score is only as honest as that code. The runner before this note rebound a forked
worker to its own SQLite file in the application settings but not in the
environment; the test harness refused to reset that database, every database test
failed during setup and mutmut counted the mutant as killed. The rules now are, in
`scripts/run_mutmut_with_stats.py` and `scripts/mutmut_controlled_runner.py`:

- Before the first mutant of a distinct test subset starts, a worker runs the same
  subset on unmutated code with the same fork, database setup, command line and
  parallel load. If it does not pass, the shard ends without a score.
- A kill needs a failed test call. Setup, teardown, collection and usage errors are
  `suspicious`, which the score gate rejects.
- A setup or teardown error under a passing control is repeated once, because such an
  error can be the mutant's own effect. The mutant runs again alone, after the other
  workers; it counts as killed only if the control passes alone and the mutant raises
  the same errors again (compared without addresses and numbers). Otherwise it stays
  `suspicious`. This is an automatic rule on observed evidence, not the manual
  reclassification that decision 4 of ADR-047 forbids.
- A survivor of the first pass, which uses the reduced test map, counts only after a
  second run against the full map. One run per shard does that inside a 40-minute
  box, in rounds. Every survivor first runs up to 10 seconds of its most specific
  mapped tests (tests of the module's own files, then tests that reach fewer
  functions, then faster tests). Those still alive run the next part of their map,
  twice as long each round, cheapest remaining map first. A round that would not
  end inside the box is shortened to the tests that do. No test runs twice for a
  mutant, and `confirmation.json` lists the estimated test time of every survivor.
- A mutant whose whole map ran has a full verdict. A mutant whose map ran in part
  counts as `survived` and satisfies no registered equivalent; one none of whose
  tests ran stays not checked, so the shard is incomplete. A cut can therefore add
  survivors, never kills or accepted states. `confirmation.json` is rewritten after
  every round. The aggregate takes it with the shard evidence, and the merge
  refuses a shard that has survivors but no such report. The run summary counts
  and names every cut mutant with the
  seconds that ran, so that the missing direct test can be written. The shard plan
  balances the shards by the full-map time.
- Simulated on run 51531195484 with this worker pool, a run costing 4 seconds plus
  1.5 times its measured test seconds and no mutant ending early: of 44,042
  first-pass survivors in the 128 planned shards, 38,954 run their whole map,
  5,088 a part of it and none stays not checked (the run itself left 12,915 mutants
  without a verdict). At least 25,894 of the 26,831 kills its full map found run
  their whole map again; which test kills the rest is not recorded.

## Consequences

- The registry starts empty. Nothing is accepted that was not accepted yesterday;
  the first record needs an actual equivalent mutant.
- A record cannot outlive its code: any change to the mutated lines, any change of
  the mutant numbering (a new mutmut version, or an edit that shifts mutmut's
  numbering inside the function) and any run that no longer produces the mutant fails
  the gate and asks for the record to be removed or reapproved. Reapproval is bounded
  to 90 days, so an equivalent mutant is re-examined at least once a quarter.
- Statuses that were never acceptable stay unacceptable. The accepted statuses are
  now `Killed`, `CompileError` (with provenance), the four governed `Ignored` reasons
  and a `Survived` or `NoCoverage` mutant with a matching record; for the backend
  the accepted kills, and a `survived` or `no tests` mutant with a matching record.
- `check_mutation_score.py` trusts the equivalent counts of a merged statistics file,
  which only the merge step of the same job writes; it matches everything else
  itself.
- No path that computes or reports mutation survivors ignores the registry: the
  frontend aggregate and the evidence verifier, the backend merge, the manual
  incremental gate, the local text fallback and both nightly record builders honour
  an unexpired, fingerprint-matching record identically and fail on a stale or
  expired one. Producer shards and progress reporters only display statuses.
- The nightly records carry matched equivalents in their `ignored` counter, so older
  records stay comparable; the registry, not the record, says which mutants they are.
