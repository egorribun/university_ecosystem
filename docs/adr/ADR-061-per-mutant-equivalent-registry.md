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
   verdicts, error texts and fingerprints.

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
   JSON document (sorted keys, no whitespace, no ASCII escaping).
   Frontend: the path, mutator, replacement, both positions and the full source lines
   the mutated node spans (CRLF read as LF). Backend: the path, mutant name, mutmut
   version and the exact source of the containing top-level function or method,
   decorators included. A moved mutant keeps its fingerprint only while its own lines
   are unchanged; an edit of those lines, or any change of the mutant's identity,
   invalidates the record. Edits elsewhere in the file do not. Frontend mutants of a
   moved node get new coordinates, so the record no longer matches and must be
   reapproved.

4. **Limits.** At most 500 records. `approved_on` must not be in the future and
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
     evidence, so evidence stays reproducible after a record expires.
   - Backend: `scripts/merge_mutmut_cicd_stats.py` always reads the registry and
     matches each backend record with its mutant in the complete merged run. It
     writes `equivalent_survived`, `equivalent_no_tests` and the sorted
     `equivalent_mutants` into the merged statistics, and `check_mutation_score.py`
     leaves exactly those mutants out of the score. An expired, unmatched,
     fingerprint-mismatched or stale record, or one whose mutant timed out, makes
     the merge fail.
   - `scripts/quality/validate_quality_contract.py` keeps `--mutation-registry` and
     validates the file on every pull request with the same shared validator.

6. **Approval.** A record is added only for a mutant proven equivalent, with the
   proof in `evidence`. The orchestrator approves strictly proven cases; a doubtful
   case goes to the owner and stays a surviving mutant until then. The file remains a
   policy path of the security audit's policy-integrity check. Raising the cap or the
   90-day limit needs an amendment to this ADR.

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
- `check_mutation_score.py` trusts the equivalent counts of the merged statistics
  file, which only the merge step of the same job writes.
- Open limits: the manual incremental flow (`scripts/mutmut_ci_gate.py` on counts
  exported by `export_mutmut_shard_stats.py`) and the nightly mutation-score records
  (`scripts/quality/mutation_regression.py`) do not carry per-mutant identities, so
  they do not consult the registry; a registered equivalent still counts as a
  survivor there. The first affects local runs only, the second is a relative
  comparison between nights. Frontend line splitting follows `\n` after CRLF
  normalization; a source file with a lone carriage return or U+2028 would need the
  fingerprint context rebuilt the way Stryker counts lines.
