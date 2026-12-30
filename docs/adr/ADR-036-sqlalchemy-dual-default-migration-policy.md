# ADR-036: SQLAlchemy Dual-Defaults Migration Policy

## Status

Accepted

## Date

2026-09-10

## Context

The backend convention requires a model default and a PostgreSQL server
default to agree for values that may be created by either the ORM or a direct
SQL/microservice writer. An independent platform audit reported 92 columns
without this dual declaration. That number was taken from an older snapshot and
cannot be reproduced on the current source; changing dozens of model fields
without inspecting the deployed PostgreSQL catalog could overwrite business
semantics, create migration locks or introduce unsafe defaults for secrets and
identifiers.

The purpose of this decision is to replace the stale count with a measured
inventory and to define a safe, owner-scoped migration boundary. It does not
pretend that source metadata alone proves the DDL of every deployed database.

## Inventory

The historical SQLAlchemy metadata baseline (measured 2026-09-20 after phase two)
contains 45 tables and 134 effective defaulted columns (computed expressions
and `default=None` excluded):

- 53 declarations have both an ORM and server default;
- 81 effective declarations are Python-only;
- 0 declarations are server-only.

The source-level AST inventory contains 108 `mapped_column` calls with a
`default` or `server_default` keyword: 53 both, 55 Python-only and 0
server-only. The effective/source difference includes UUIDv7 primary-key
defaults inherited from the mixin and explicit `default=None` declarations;
the candidate list must therefore be generated from both metadata and the
PostgreSQL catalog rather than inferred by subtracting totals. These figures
supersede the external audit's stale 92-column number; they are not the latest
inventory. After phases three and four, the effective inventory is 94 both /
40 Python-only / 0 server-only across the same 134 columns. The source
inventory is 94 both / 14 Python-only / 0 server-only. All forty effective
Python-only columns are named exceptions: thirty-seven inherited UUIDv7
identifiers, one signing key and two JSON topic collections. The checked-in
policy and generated inventory remain the executable source of truth; a
deployed PostgreSQL catalog has not yet been certified.

## Decision

We will converge applicable model fields to dual defaults in small, reviewed
phases. No blanket rewrite or guessed SQL expression is permitted. Every
phase starts with a PostgreSQL catalog preflight and ends with upgrade,
downgrade, ORM and direct-write evidence.

## MVP Release Rollback Boundary (Owner Decision, 2026-10-12)

For MVP release databases, Alembic downgrades must not cross the irreversible
boundary at revisions 202608250001 and 202608250002. Both revisions declare
an irreversible downgrade and raise before changing schema.

The current migration graph also contains irreversible revision 202610120001.
Its parent, 202610010001, retains the unused tables and their data on both upgrade
and downgrade. Revision 202610200001 retains its quarantine-ledger boundary,
whose parent is 202610120002.

The newest irreversible revision is 202610250001, whose parent is 202610200001.
The existing migration_downgrade_policy.py planner selects 202610250001 as the
safe target. The only revision above that target is 202610310001, the
auth-token scrub, whose downgrade is an explicit no-op; the safe-range downgrade
is therefore a no-op; the separate boundary probe must reject crossing to
202610200001 with the
declared chat-receipt reason: "Dropping chat send receipts can discard committed
idempotency history and permit duplicate messages". The reusable backend gate
checks that the applied revision is unchanged after the refusal, before upgrading
to head again. A verified refusal is not a successful rollback across the boundary.

The chat-receipt boundary is a new design constraint for chat send receipts, not an
extension of the eight historical owner-approved dispositions below. The original
owner decision does not make later data-loss barriers reversible.

If recovery requires a schema below an irreversible boundary, restore a
consistent backup/restore set rather than invoking older Alembic downgrade
functions. This is the required recovery path across the irreversible boundary;
release acceptance still requires a verified, paired database and S3 restore.

The audit's owner decision names the following eight findings. Their scope is
recorded here without claiming that their historical downgrade implementations
were repaired. This scope record alone does not add findings to the accepted
audit ledger.

| Finding | Revision or operation | Behavior outside the supported rollback contract |
| --- | --- | --- |
| partition-drop | 202607020001 | Downgrade drops monthly and default partitions, including their rows. |
| message-rls-disable | 202607230001 | Downgrade disables RLS on messages even when the older message RLS migration remains applied. |
| token-decrypt-null | 202503150001 | Downgrade writes decryption results into plaintext columns; an invalid token can become NULL before ciphertext columns are removed. |
| grades-vector-drop | 202607280001 | Downgrade still drops grades and vector_chunks; preserving the parent-owned tenants table does not make those drops data-preserving. |
| failed-login-delete | 202605070001 | Downgrade deletes failed_login_attempts rows whose user_id is NULL before restoring NOT NULL. |
| downgrade-to-base | Downgrade to base | Irreversible MFA, DND and quarantine revisions intentionally prevent crossing their boundaries; reaching base is not a supported recovery path. |
| revision-148-data-drop | 148642dd1207 | Historical downgrade drops existing messages, events, chats and profile columns without retaining their data. |
| relative-merge-walk | Relative downgrade at 7ad848733a4b | The two-parent merge makes an unqualified -1 walk ambiguous; no repair of historical relative-target resolution is claimed. |

The planner derives its target from the repository head, not from every live
database starting revision or arbitrary requested target. Migration-local
barriers protect only paths that execute them. A database already below a
barrier, an explicit offline revision range or a direct historical migration
call is not made safe by a later barrier. In particular, a database still at
202607280001 is not safe to downgrade. Choosing an older explicit target or a
relative target does not authorize an otherwise unsupported operation.

A PostgreSQL regression may exercise 202607280001 to 202607240001
on an isolated database created before the boundary, solely to check
compatibility with the parent-owned tenant schema. It is not evidence for
production rollback support and does not certify retention of grades or
vector_chunks. Any change to the supported rollback range requires a new
owner decision and corresponding backup/restore and PostgreSQL evidence.

References: [owner decision and original findings](../audits/AUDIT-2026-10.md),
[MVP master plan](../superpowers/plans/MVP_MASTER_PLAN.md),
[202608250001](https://github.com/egorribun/university_ecosystem/blob/3ff5375fba01b6ff6f2bc18aaf2d6b2ba18e19c9/alembic/versions/202608250001_expand_email_otp_mfa.py),
[202608250002](https://github.com/egorribun/university_ecosystem/blob/3ff5375fba01b6ff6f2bc18aaf2d6b2ba18e19c9/alembic/versions/202608250002_contract_retire_webauthn.py),
[202610010001](https://github.com/egorribun/university_ecosystem/blob/3ff5375fba01b6ff6f2bc18aaf2d6b2ba18e19c9/alembic/versions/202610010001_drop_unused_user_stats_and_vector_chunks.py),
[202610120001](https://github.com/egorribun/university_ecosystem/blob/3ff5375fba01b6ff6f2bc18aaf2d6b2ba18e19c9/alembic/versions/202610120001_dnd_wall_clock_time.py),
[202610120002](https://github.com/egorribun/university_ecosystem/blob/3ff5375fba01b6ff6f2bc18aaf2d6b2ba18e19c9/alembic/versions/202610120002_add_news_media_asset_ownership.py),
[202610200001](https://github.com/egorribun/university_ecosystem/blob/3ff5375fba01b6ff6f2bc18aaf2d6b2ba18e19c9/alembic/versions/202610200001_add_quarantine_storage_ledger.py),
[202610250001](https://github.com/egorribun/university_ecosystem/blob/3ff5375fba01b6ff6f2bc18aaf2d6b2ba18e19c9/alembic/versions/202610250001_add_chat_send_receipts.py),
[downgrade policy](../../scripts/quality/migration_downgrade_policy.py),
[CI migration gate](../../.github/workflows/ci.yml),
[PostgreSQL round-trip test](../../tests/integration/test_migration_roundtrip.py).

## Migration Policy

1. **Inventory first.** Compare SQLAlchemy metadata with `pg_get_expr` /
   `column_default`, nullability, existing NULL counts, enum/string values,
   JSON/JSONB type and the current Alembic head for every candidate.
   The checked-in `quality/model-default-policy.json` and the CI-generated
   `model-default-inventory.json` provide the source/metadata baseline and
   bind it to the current commit SHA and migration head; they intentionally
   report the PostgreSQL catalog as not checked.
2. **Backfill before constraints.** For existing rows, use a bounded,
   idempotent backfill, then add `CHECK ... NOT VALID`, validate it, and only
   then set a server default or `NOT NULL` where the domain contract requires
   it. Avoid table rewrites and long blocking locks.
3. **Low-risk scalar phase.** Handle flags, counters and statuses with
   unambiguous values first, reusing already deployed DDL where possible.
4. **Python-side completion phase.** Add ORM defaults to server-only
   timestamps/scalars, including composite-key and partition columns, using
   timezone-aware UTC values. Python wall-clock evaluation and PostgreSQL
   transaction-start evaluation are deliberately not temporally identical.
5. **Timestamp phase.** Verify clock-skew, timezone and serialization behavior
   on PostgreSQL and SQLite test paths before changing `created_at` or
   `updated_at` declarations.
6. **JSON phase.** Add dialect-aware expressions only after confirming the
   column is JSON/JSONB and round-trip semantics are tested; never use a text
   literal as a guessed JSON default.
7. **Operational bounds.** Every migration documents lock/statement timeouts,
   idempotent preflight output, rollback behavior and downgrade policy. A
   migration warning must be eliminated by its construction, not ignored.

### Phase one: authentication and registration boolean flags

Revision `202609150001` covers the following ten non-secret scalar columns:

```text
active_sessions.mfa_required
mfa_totp_enrollments.is_active
password_reset_tokens.used
email_change_tokens.used
recovery_codes.is_used
login_history.is_suspicious
users.is_active
users.mfa_required
invite_codes.is_active
invite_codes.is_used
```

Before changing any column, the revision checks that the live PostgreSQL
catalog reports a boolean type and either no default or the exact reviewed
literal. NULL rows are updated in `ctid` batches of 1,000 under a 60-second
statement timeout. A nullable column receives a `CHECK (column IS NOT NULL)
NOT VALID`, the check is validated, and only then is `SET NOT NULL` issued;
the server default is installed last. Every identifier is validated and
quoted, and an advisory transaction lock serializes concurrent applications.
The downgrade is deliberately contract-preserving: it verifies the same
catalog invariants and retains matching defaults/constraints because Alembic
cannot prove ownership of equivalent objects that pre-date this revision.

### Phase two: Python-side completion for server-only defaults

Every column that carried a PostgreSQL default but no ORM default now declares
one. This is the class the audit's stated impact actually describes: a freshly
instantiated entity left the attribute unpopulated, so `model_validate(
from_attributes=True)` forced a database roundtrip and raised `MissingGreenlet`
on async paths. The seventeen columns are:

```text
data_access_logs.created_at            news_likes.created_at
event_attendance.registered_at         notification_deliveries.attempted_at
events.created_at                      notification_queue_jobs.enqueued_at
invite_codes.created_at                notifications.created_at
news.created_at                        push_subscriptions.created_at
news_comments.created_at               tenants.created_at
tenants.is_active                      user_push_topics.updated_at
user_stats.last_computed_at            users.created_at
vector_chunks.created_at
```

Sixteen are `DateTime(timezone=True)` columns whose server default is `now()`;
they receive `default=lambda: datetime.now(UTC)`, matching the existing
dual-declared timestamps in `app/models/auth.py`, but **not** PostgreSQL's
transaction-start `CURRENT_TIMESTAMP` timing. `tenants.is_active` receives `default=True` to
mirror its `server_default="true"`.

This phase deliberately emits **no DDL and no migration**. A Python-side
`default=` is applied by the ORM before the INSERT and never renders into
`CREATE TABLE`; only `server_default` does. `tests/test_alembic_schema_drift.py`
passes unchanged, which is the evidence that the deployed catalog is untouched
and that no lock, backfill or rewrite was required. The catalog preflight
mandated for DDL phases therefore does not gate this one -- but it still gates
every remaining phase.

`user_push_topics.updated_at` and `user_stats.last_computed_at` keep their
server-side `onupdate=func.now()`. Adding a Python-side `onupdate` would move
UPDATE-time clock authority from PostgreSQL to the application, which is a
separate contract change and is out of scope here.

At the close of phase two the 81 Python-only declarations were still
untouched. They are the low-risk scalar, timestamp and JSON phases, and each
requires its own catalog-backed migration; phase three below takes the first
of them.

### Phase three: literal non-secret scalar defaults

Revision `202609220001` converges the class named in step 3 above: the
Python-only declarations whose default is a literal, non-secret scalar.
Twenty-nine columns qualify -- seven booleans, eleven integers, five floats
and six short enumerated strings -- across the dead-letter, events, chat,
notification, schedule, Spotify, stats and vector domains:

```text
dead_letter_jobs.max_retries           user_stats.attendance_percent
dead_letter_jobs.retry_count           user_stats.attendance_present
dead_letter_jobs.status                user_stats.attendance_total
events.is_active                       user_stats.attendance_trend
failed_outbox_events.retry_count       user_stats.grades_average
grades.assessment_type                 user_stats.grades_trend
messages.read_status                   user_stats.participation_events
notification_deliveries.channel        user_stats.participation_groups
notification_deliveries.status         user_stats.participation_hours
notifications.read                     user_stats.participation_trend
schedule.parity                        vector_chunks.chunk_index
spotify_integrations.is_connected      vector_chunks.is_active
spotify_integrations.is_playing
stored_events.error_count
stored_events.status
stored_events.version
user_preferences.dnd_enabled
```

The structure mirrors phase one exactly: fail-closed catalog preflight,
bounded NULL backfill in `ctid` batches, `CHECK ... NOT VALID` validated
before `SET NOT NULL`, the server default installed last, and a
contract-preserving downgrade. It adds one guard phase one did not need --
each spec declares a type family, and a column whose deployed type falls
outside it aborts the phase rather than receiving a literal PostgreSQL might
coerce differently than the ORM does.

Unlike phase two, this phase changes both halves: the migration writes the
catalog default and the mapped columns now declare the matching
`server_default=`. Declaring only one half is worse than neither, because
autogenerate then proposes dropping the default the migration just installed;
`tests/test_be02_literal_scalar_defaults_migration.py` fails closed on that.
The inventory moves accordingly, from `both: 53 / python_only: 81` to
`both: 82 / python_only: 52`.

Deliberately excluded, each awaiting its own phase: the thirty-seven UUIDv7
primary keys (no PostgreSQL equivalent preserves identity semantics), the
eleven timestamps (`now()` and a Python `datetime.now(UTC)` disagree about
clock authority inside a transaction), `active_sessions.signing_key` (secret
material), the two JSON columns defaulting to `list`, and `users.role`, whose
catalog form `'student'::userrole` is a cast to a named enum type rather than
a literal in any of this phase's four families. Those five groups sum to the
fifty-two Python-only columns that remain, so every one is accounted for.

Verification performed against `pgvector/pgvector:pg16`: the full migration
chain applied from scratch, upgrade installing every default and `NOT NULL`,
downgrade then re-upgrade proving idempotency over existing defaults,
restoration of a column stripped of its default and `NOT NULL`, and a NULL
backfill exercised on a real row. That preflight earned its keep immediately:
PostgreSQL stores a float default as the quoted literal `'0'::double
precision`, which the normalizer had to learn to strip on both sides. A
container built from migrations proves correctness, not safety against
production data -- the **deployed** catalog preflight this ADR mandates still
gates acceptance.

### Phase four: reviewed timestamps and native role fallback

Revision `202609250001` covers eleven timestamp columns and `users.role`:

```text
attachments.created_at              chats.created_at
chats.updated_at                     dead_letter_jobs.created_at
dead_letter_jobs.updated_at          failed_outbox_events.failed_at
grades.created_at                    grades.updated_at
message_reactions.created_at         messages.created_at
stored_events.created_at             users.role
```

Mapped timestamps retain their Python `datetime.now(UTC)` defaults; their new
PostgreSQL `now()` defaults are **fallbacks only when a direct SQL writer omits
the field**. PostgreSQL evaluates `now()` at transaction start, whereas the
Python default is evaluated near the ORM INSERT. A long transaction can
therefore yield earlier DB-fallback timestamps than later ORM-created rows.
Consumers that compare chronology or order by these fields must not assume
the two clock paths are equivalent. A source search found no current direct
SQL writer in `app/`, `services/`, or `scripts/` that inserts into these tables
while omitting the timestamp, but that finding does not establish the behavior
of external writers. `users.role` retains its Python `student` default and
gains a PostgreSQL native-enum cast fallback. The model declaration uses a
dialect-neutral string so SQLite's `create_all` remains valid; the migration
uses the explicit PostgreSQL cast.

The migration serializes its own runs with a transaction advisory lock, sets
local 10-second lock and 60-second statement timeouts, captures the current
schema, then takes deterministic schema-qualified exclusive locks on all
target tables before snapshotting **all** candidate catalog states. Qualified
NULL scans and DDL cannot be diverted to a `pg_temp` shadow table. It requires the
expected column, type, `NOT NULL` state, zero historical NULLs, native
`userrole` enum with a `student` label, and either no default or an exactly
reviewed equivalent. It rejects drift without rewriting historical rows or
fabricating dates. A downgrade validates but retains matching defaults:
preexisting equivalent defaults cannot be distinguished from defaults this
revision added. Offline SQL generation fails closed. Local disposable
PostgreSQL tests exercise direct inserts, long-transaction timing, re-upgrade,
downgrade, conflicting enum defaults and historical NULL rejection; they are
not a deployed-catalog sign-off.

## Exceptions

The following values remain intentionally application-only unless a separate
security/schema decision changes their contract:

- inherited UUIDv7 primary-key defaults: a database fallback could destroy
  the time-ordered UUIDv7 invariant;
- `active_sessions.signing_key`: a PostgreSQL default must never replace the
  CSPRNG secret generator;
- `user_push_topics.topics`: JSON defaults require an explicit dialect/type
  and round-trip decision. `push_subscriptions.topics` is no longer listed
  because its model declares the catalog default (see the 2026-10-31 update).

`Computed` columns and `default=None` declarations are not effective defaults
and are excluded from the dual-default denominator. Each exception must be
named in the migration/quality inventory rather than hidden by a broad
coverage exclusion.

## Required Verification

- PostgreSQL catalog preflight proves the actual default, nullability and NULL
  count before and after each migration.
- Raw SQL inserts that omit defaulted fields and normal ORM flush/serialization
  both pass, including async paths without `MissingGreenlet`.
- Exact enum/string values, UTC timestamps and JSON round trips are covered.
- Alembic upgrade and downgrade are exercised on a PostgreSQL integration
  database; constraints are validated before becoming enforced.
- UUIDv7 ordering and signing-key unpredictability regressions remain green.
- Fresh current-SHA coverage, mutation, schema-drift and security evidence is
  required before a phase is accepted.

## Deployed-Catalog Preflight Command

### 2026-11-02 usage update: historical phase CLI retired

[ADR-051](ADR-051-mvp-migration-baseline-squash.md) replaced the historical
phase revisions with the fresh-only baseline `202611020000`. The phase
commands below are retained as historical documentation, **not current
operating instructions**. The retained `scripts/be02_catalog_preflight.py`
entrypoint now refuses the default phase and `--phase 1`, `--phase 3` and
`--phase 4` with exit code 2 before loading a migration or reading database
configuration. It does not connect to PostgreSQL or certify a catalog.

For current source inventory, use `scripts/quality/audit_model_defaults.py`
and the existing inventory and Alembic schema-drift gates. Source inventory is
**not deployed-catalog proof**. Current-baseline PostgreSQL catalog evidence
remains required and unmet by this retirement; the dual-default finding remains
**OPEN**. The historical phase-based integration tests are retired with their
deleted migration validators. A current-baseline catalog verifier and its PostgreSQL
integration evidence are still required; retained generic read-only helper
contracts are not a substitute.
There is no pre-squash database upgrade path; follow ADR-051 rather than
stamping or replaying retired revisions.

This usage note does not amend the historical rollback-boundary section of
this ADR or resolve the separate policy amendments identified by ADR-051.

### Historical phase command usage

Run the read-only preflight against the target PostgreSQL database before and
after each DDL phase. Set `DATABASE_URL` through the approved secret
environment, then run:

```powershell
uv run --locked python scripts/be02_catalog_preflight.py --phase 1
uv run --locked python scripts/be02_catalog_preflight.py --phase 3
uv run --locked python scripts/be02_catalog_preflight.py --phase 4
```

Phase two emits no DDL and is not a selectable preflight phase. Phase four is
the default for compatibility with existing invocations. The command runs in
a read-only transaction and reports each target as `pending`, `converged`, or
`blocked`; it does not apply migrations, acquire table locks, or accept the
database URL as a command-line argument. A deployed-catalog result remains
required evidence and cannot be replaced by an offline catalog fixture.

## Consequences

### Positive

- The external audit's stale metric is replaced with a reproducible, scoped
  inventory.
- Direct SQL and ORM writers converge safely without weakening UUID or secret
  invariants.
- PostgreSQL lock, backfill and rollback risks are explicit and testable.

### Negative

- The four named exception classes remain application-only; any change to
  that contract needs its own security/schema review. A deployed-catalog
  preflight remains required before rollout.
- Source metadata and deployed DDL may differ until the catalog evidence is
  collected, so local SQLite tests cannot certify completion alone.
- JSON, partition and composite-key fields require additional design review.

## Later change

Revision `202610010001` retires the unused `user_stats` and `vector_chunks`
runtime models while retaining their physical schemas and data during online
upgrade and downgrade. The inventory in `quality/model-default-policy.json`
therefore no longer contains them. Their historical scalar defaults, columns,
constraints and indexes remain explicitly owned by migration-only metadata in
`app/core/db/retained_table_metadata.py` and are still checked by Alembic autogenerate.
Physical removal needs a separate reviewed maintenance plan; it is not part of
this online revision.

Revision `202612260001` (owner decision, 2026-12-26; ADR-064) later drops
`vector_chunks`, so the retained metadata covers `user_stats` only.

Status note (2026-12-29): revision `202612290004` subsequently dropped `user_stats` and removed its definition from `app/core/db/retained_table_metadata.py`.

## 2026-10-20: quarantine storage inventory update

Revision `202610200001` adds `quarantine_storage_scopes` and
`quarantine_reservations`. The scope identifier is supplied by callers; the
reservation identifier inherits the existing UUIDv7 mixin and remains
application-generated. The current source inventory therefore has 46 tables
and 126 effective defaults (85 both, 41 Python-only and 0 server-only), with
102 source-level default declarations. The policy names
`quarantine_reservations.id` under the existing inherited UUIDv7 exception,
owned by `backend-platform`; it creates no new exception category. These are
source/model inventory counts, not deployed PostgreSQL catalog evidence. The
historical phase snapshots above remain unchanged.

## 2026-10-25: durable chat-send receipt inventory update

Revision `202610250001` adds `chat_send_receipts`. Its identifier inherits
the existing UUIDv7 mixin; `completed_at` and `expires_at` are supplied
explicitly by the application and have no Python or server defaults. The
source-derived expected inventory becomes 47 tables and 127 effective defaults
(85 both, 42 Python-only and 0 server-only). The 102 source-level default
declarations and their counts remain unchanged because the UUIDv7 declaration
is inherited rather than duplicated in the new model.

The policy names only `chat_send_receipts.id` under the existing inherited
UUIDv7 classification and existing `backend-platform` reason. This adds no new
exception category or waiver. The historical phase snapshots and the 2026-10-20
inventory evidence above remain unchanged. Current-SHA inventory, schema-drift,
migration, PostgreSQL and required-check evidence must still be collected; these
source expectations are not a passing check or deployed-catalog certification.

## 2026-10-31: DLQ auth-token scrub and push-topic default inventory update

Revision `202610310001` replaces plaintext auth-email tokens in
`dead_letter_jobs`. It adds no model column and changes no effective default.
Its downgrade is a reviewed no-op, so the planner treats it as reversible: it
sits above the 202610250001 boundary without moving the safe target.

Commit `77dc788c4` gives `push_subscriptions.topics` a model `server_default`
(`'[]'::json`) that matches the catalog default installed by revision
`f9d2b1f5e2d0`. The column is therefore dual-declared and its exception is
withdrawn from the policy; `user_push_topics.topics` keeps its exception. The
source-derived expected inventory becomes 47 tables and 127 effective defaults
(86 both, 41 Python-only and 0 server-only), with 102 source-level default
declarations (86 both and 16 Python-only). These are source and model counts,
not deployed PostgreSQL catalog evidence.

## 2026-11-02: fresh-baseline notification claim inventory

The owner approved only `notification_delivery_once.id` under the existing
`inherited_uuid7_primary_key` classification, with owner `backend-platform`
and the existing UUIDv7 reason. The identifier inherits
`UUID7PrimaryKeyMixin.default=generate_uuid7`; no server-side fallback or
new exception category is introduced. Exception records retain exactly
`column`, `kind`, `owner` and `reason`; this inventory has no expiry field.

The fresh-only migration head is `202611020000`. Source comparison adds
one table, one dual-declared `created_at` default and one inherited
Python-only identifier: the expected inventory is 48 tables and 129
effective defaults (87 both, 42 Python-only, 0 server-only), with 103
source-level default declarations (87 both, 16 Python-only). The 13
`default=None` declarations and computed `events.search_vector` are unchanged.
All 41 earlier exception records are preserved, giving exactly 42.

These are source-supported expectations, not a new execution receipt.
The current-SHA inventory and contract tests must verify the exact counts;
no PostgreSQL schema-equivalence, migration, scanner, coverage or release
success follows from this approval. Historical phase snapshots remain dated
evidence, not a requirement to restore the retired migration chain.

## 2026-12-13: text bounds and CHECK constraints

The models declared 54 `String(n)` columns that the baseline created as
unbounded `character varying`, and four CHECK constraints
(`ck_attachment_url_scheme`, `ck_schedule_weekday_valid`,
`ck_schedule_parity_valid`, `ck_stored_events_status_valid`) that no revision
created. The baseline also carried `ck_invite_codes_role_valid`, which the model
lacked. `alembic check` reported none of this: Alembic compares a column length
only when both sides declare one, and it does not compare CHECK constraints.

Revision `202612130001` and the models now agree:

- A bound is a named `length(<column>) <= <limit>` CHECK
  (`ck_<table>_<column>_max_length`) on an unbounded `String()` column. The
  migration linter rejects `varchar(n)` DDL, a type change needs an
  `ACCESS EXCLUSIVE` rewrite, and PostgreSQL does not let `ALTER COLUMN TYPE`
  touch the four `events` columns that the generated `events.search_vector`
  reads. `app/models/constraints.py` builds the constraint for the models; the
  revision repeats the literal limits and a test compares the two.
- 51 columns get a bound at least as large as every request schema and
  server-side writer allows. `notifications.title` and `title_en` get 1024
  because a generated title is a template prefix plus a source title of up to
  512 characters. `schedule.weekday`, `schedule.parity` and
  `invite_codes.role` are bounded by their closed-vocabulary CHECKs.
- The last ten columns were first left unbounded because no schema limited them;
  the owner then approved bounding them as a one-time v1 input-bound exception
  (2026-12-13, recorded in `docs/api_versioning.md`):
  - `attachments.filename` is 255 characters, the file-name limit of NTFS, ext4
    and APFS, so no browser file input can send a longer name. The chat send
    route answers 422 for a longer one before any storage or scan work.
  - The nine `spotify_integrations` columns held text the Spotify Web API
    returned, which could not be rejected as client input, so the integration
    (removed by [ADR-062](ADR-062-remove-spotify-integration.md)) fitted each
    value to its bound: display text was cut, identifiers and URLs were kept
    whole or dropped, an artist list kept whole names, and a token response with
    an oversized scope was refused. Bounds: user ID 128, track ID 64 (22-character
    base-62 in practice), scope 1024 (all 24 documented scopes are 490
    characters), display name 256, track, artist list and album names 512, URLs
    2048.
- A preflight first raises, without changing anything, when a bounded column is
  not `character varying`, a value exceeds its bound or a row violates a domain
  CHECK, and it names each offender. Nothing is truncated. The revision then adds
  each CHECK `NOT VALID` in that first transaction, which holds the
  `ACCESS EXCLUSIVE` locks, and commits. Each constraint is validated afterwards
  by its own statement in `autocommit_block()`: `VALIDATE CONSTRAINT` takes only
  `SHARE UPDATE EXCLUSIVE`, so reads and writes continue during the scans, and
  Squawk's `constraint-missing-not-valid` rule, which rejects both statements in
  one transaction, passes. If validation is interrupted the constraints stay
  `NOT VALID`, the revision is not recorded, and a second upgrade replaces and
  validates them.
- The revision is reversible: its downgrade drops only the 55 constraints and
  cannot fail on data. The planner's safe target stays the baseline, and the
  boundary above does not move. After a downgrade, rows that violate a bound can
  be written, and a later upgrade refuses them until they are corrected.

`tests/integration/test_schema_agreement_postgres.py` builds one database from the
models and one with `alembic upgrade head`, then compares character column types
and CHECK constraints in both catalogs. The only differences it allows are the
`IS NOT NULL` checks that exist solely in the migrations. The same comparison
reports exactly the 54 lengths and five CHECKs on the previous head. (Since
2026-12-22 the comparison also covers more of the catalog; `TESTING.md` says what
it compares.) The revision
was amended before any deployment to cover the ten columns above, so it is still
one revision.
`alembic check` stays lenient because the baseline proof runs it against the
baseline schema with the historical models, which differ in those lengths by
construction.

## 2026-12-14: chat membership join time

When a group owner left, ownership went to the member with the lowest user id
(UUIDv7, so the oldest account), because `chat_participants` stored no join time.
Revision `202612140001` adds `joined_at timestamptz NOT NULL DEFAULT now()` to that
association table. The owner approved the change for v1.0.1 (not part of v1.0.0).

- **Heir rule.** The member who joined first inherits the group; members who
  joined at the same instant go to the lowest user id; the leaving owner is never
  chosen (`ChatRepository.select_group_heir`, read after the owner's row is deleted,
  under the roster lock the snapshot already holds). Everyone present when a group
  is created is stamped with the chat's `created_at`, so they tie and the old rule
  still decides between them. `joined_at` is not exposed by any DTO or route.
- **Defaults.** The association table is now also mapped as `ChatParticipant`,
  because the model-default inventory reads only `mapped_column` declarations and a
  default on a bare Core `Table` column would fail it as undeclared. The column
  declares `default=utc_now` and `server_default=func.now()`. `chat_participants`
  stays the Core handle of the same table, used as the relationship `secondary`
  (still `lazy="noload"`) and by the repositories; nothing instantiates the class
  and no relationship targets it. The inventory moves from `both: 87` to `both: 88`
  for the source and the effective counts, and `source_mapped_column_count` from
  103 to 104.
- **Legacy rows.** Existing memberships take their chat's `created_at`. The column
  is added `NOT NULL DEFAULT '-infinity'`, a constant default that needs no table
  rewrite and no `CHECK`-then-`SET NOT NULL` validation, and `-infinity` marks rows
  whose time is not known yet. A `CHECK ... NOT VALID` first was rejected: it would
  force `SET DEFAULT now()` to run last (instances that predate the column would
  fail on the check meanwhile) or earlier in a transaction that Squawk's
  `prefer-robust-stmts` rule rejects once the revision commits in several steps.
- **Phases.** (1) Preflight, then the column, under a short `ACCESS EXCLUSIVE`
  lock. (2) Backfill in `autocommit_block()`: one `DO` statement loops over batches
  of 1,000 rows, each committed, so no lock is held between batches (15 minute
  statement budget). (3) In the last transaction, with the version stamp, the table
  is locked once more, rows still marked (written meanwhile by an older instance)
  take `now()`, and the default becomes `now()`. An interrupted upgrade resumes:
  the column is added only if missing and the backfill touches only marked rows.
- **Downgrade.** It drops the column. Join times are lost and the heir rule goes
  back to the lowest user id; a later upgrade backfills from `created_at` again.
  The planner's safe target stays the baseline.

`tests/integration/test_chat_joined_at_migration_postgres.py` runs upgrade,
downgrade and upgrade against PostgreSQL with data, a 2,500-row batched backfill,
a row written during the upgrade, an interrupted first phase and both preflight
refusals; the schema-agreement and baseline-equivalence proofs cover the model.

## 2026-12-27: login history removal inventory

The `LoginHistory` model is removed; revision `202612270003` erases the rows and
keeps the empty table in the migration metadata until a later release drops it.
The inventory follows the models: one table, two dual-declared defaults
(`created_at`, `is_suspicious`) and one inherited identifier leave it, so the
expected inventory is 46 tables and 127 effective defaults (86 both, 41
Python-only and 0 server-only), with `login_history.id` withdrawn from the
exception list. `quality/model-default-policy.json` holds the current numbers.

## Related Decisions

- [ADR-003: Background Jobs](ADR-003-background-jobs.md)
- [ADR-011: PgBouncer Transaction Pooling](ADR-011-pgbouncer-transaction-pooling.md)
- [ADR-013: Secret Rotation](ADR-013-secret-rotation.md)
- [ADR-033: Dishka Request-Scoped Database Session Ownership](ADR-033-request-scoped-database-session-ownership.md)

## References

- [`app/AGENTS.md`](../../app/AGENTS.md)
- [`alembic/`](../../alembic/)
- [`quality/model-default-policy.json`](../../quality/model-default-policy.json)
- [`scripts/quality/audit_model_defaults.py`](../../scripts/quality/audit_model_defaults.py)
- [`tests/test_model_default_policy.py`](../../tests/test_model_default_policy.py)
- [Findings ledger](../audits/INDEX.md#findings-ledger) (historical classification; not release evidence).
