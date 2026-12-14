"""Bound text columns and add the CHECK constraints the models declare.

Revision ID: 202612130001
Revises: 202611200001

The baseline created these columns as unbounded ``character varying`` and
omitted four CHECK constraints that the models declare. This revision adds them:

* 51 named ``length(<column>) <= <limit>`` constraints. The columns stay
  ``character varying`` because the migration linter rejects ``varchar(n)`` DDL
  and ``events.search_vector`` is a generated column over four of them, which
  PostgreSQL does not let ``ALTER COLUMN TYPE`` touch.
* ``ck_attachment_url_scheme``, ``ck_schedule_weekday_valid``,
  ``ck_schedule_parity_valid`` and ``ck_stored_events_status_valid``.

Each limit is at least what the request schemas accept and what the writers
produce. The attachment file name is capped at 255 characters (the file-system
limit of the clients, enforced with a 422 on upload) and the Spotify API values
at multiples of their real formats (the writers fit values to the bounds).

Preflight: every bounded column must exist as ``character varying``, and no
existing row may violate a new constraint. A violation raises before any change
and names each column or constraint with the longest length or the row count
found, so nothing is truncated or lost. Existing rows are never rewritten.

All target tables are locked ``ACCESS EXCLUSIVE`` for the first transaction, in
name order, so concurrent writers wait or fail on the 10 second lock timeout
instead of deadlocking; stop writers for the replacement. That transaction runs
the preflight and adds every constraint ``NOT VALID``, so new writes are checked
as soon as it commits. Each constraint is then validated in its own statement
outside that transaction (``autocommit_block``): ``VALIDATE CONSTRAINT`` takes
only ``SHARE UPDATE EXCLUSIVE``, so reads and writes continue, which they could
not if it ran under the locks of the transaction that added the constraint.
Lock waits are limited to 10 seconds and statements to 60 seconds in both
phases.

Existing rows were checked by the preflight under the locks, so validation finds
nothing to refuse. If it is interrupted (a timeout or a lost connection) the
constraints stay ``NOT VALID`` and the revision is not recorded; running the
upgrade again replaces and validates them.

Downgrade drops only the constraints this revision adds and cannot fail on data.
"""

from __future__ import annotations

from alembic import op

revision: str = "202612130001"
down_revision: str = "202611200001"
branch_labels = None
depends_on = None

# (table, column, limit). The constraint name is ck_<table>_<column>_max_length.
_LENGTH_LIMITS: tuple[tuple[str, str, int], ...] = (
    ("active_sessions", "jti", 36),
    ("attachments", "url", 2048),
    ("attachments", "file_type", 255),
    ("attachments", "filename", 255),
    ("email_change_tokens", "token_hash", 255),
    ("event_attendance", "qr_secret", 255),
    ("event_attendance", "qr_hmac", 255),
    ("event_files", "file_url", 2048),
    ("event_files", "description", 2048),
    ("events", "title", 512),
    ("events", "title_en", 512),
    ("events", "location", 512),
    ("events", "location_en", 512),
    ("events", "event_type", 128),
    ("events", "event_type_en", 128),
    ("events", "speaker", 512),
    ("events", "image_url", 2048),
    ("groups", "name", 512),
    ("groups", "faculty", 256),
    ("invite_codes", "code", 20),
    ("messages", "content", 32768),
    ("news", "title", 512),
    ("news", "title_en", 512),
    ("news", "image_url", 2048),
    ("notification_deliveries", "channel", 50),
    ("notification_deliveries", "status", 50),
    ("notifications", "title", 1024),
    ("notifications", "title_en", 1024),
    ("notifications", "type", 128),
    ("notifications", "url", 2048),
    ("password_reset_tokens", "token_hash", 255),
    ("schedule", "subject", 512),
    ("schedule", "teacher", 512),
    ("schedule", "room", 128),
    ("schedule", "lesson_type", 50),
    ("spotify_integrations", "spotify_user_id", 128),
    ("spotify_integrations", "scope", 1024),
    ("spotify_integrations", "display_name", 256),
    ("spotify_integrations", "last_track_id", 64),
    ("spotify_integrations", "last_track_name", 512),
    ("spotify_integrations", "last_artist_name", 512),
    ("spotify_integrations", "last_album_name", 512),
    ("spotify_integrations", "last_track_url", 2048),
    ("spotify_integrations", "last_album_image_url", 2048),
    ("stored_events", "last_error", 4096),
    ("stories", "title", 512),
    ("stories", "title_en", 512),
    ("stories", "cover_url", 2048),
    ("stories", "cta_url", 2048),
    ("users", "hashed_password", 256),
    ("users", "pending_email", 254),
)

# (table, constraint name, condition), as the models declare them.
_DOMAIN_CHECKS: tuple[tuple[str, str, str], ...] = (
    (
        "attachments",
        "ck_attachment_url_scheme",
        "url LIKE 'http://%' OR url LIKE 'https://%'",
    ),
    (
        "schedule",
        "ck_schedule_weekday_valid",
        "weekday IN ('monday','tuesday','wednesday','thursday','friday',"
        "'saturday','sunday')",
    ),
    ("schedule", "ck_schedule_parity_valid", "parity IN ('odd','even','both')"),
    (
        "stored_events",
        "ck_stored_events_status_valid",
        "status IN ('pending','processed','failed')",
    ),
)


def _constraints() -> list[tuple[str, str, str]]:
    """Return every (table, name, condition) this revision adds."""
    bounds = [
        (table, f"ck_{table}_{column}_max_length", f"length({column}) <= {limit}")
        for table, column, limit in _LENGTH_LIMITS
    ]
    return bounds + list(_DOMAIN_CHECKS)


def _set_timeouts() -> None:
    op.execute("SET LOCAL lock_timeout = '10s'")
    op.execute("SET LOCAL statement_timeout = '60s'")


def _literal(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


# Static template: the module constants above are the only data substituted in.
_PREFLIGHT_TEMPLATE = """DO $$
DECLARE
  problems text;
  spec record;
  observed bigint;
BEGIN
  SELECT string_agg(target.table_name || '.' || target.column_name, ', ')
  INTO problems
  FROM (VALUES __LENGTH_ROWS__) AS target(table_name, column_name, max_length)
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute AS attribute
    WHERE attribute.attrelid = pg_catalog.to_regclass(
        format('public.%I', target.table_name))
      AND attribute.attname = target.column_name
      AND attribute.attnum > 0 AND NOT attribute.attisdropped
      AND attribute.atttypid = 'pg_catalog.varchar'::pg_catalog.regtype
  );
  IF problems IS NOT NULL THEN
    RAISE EXCEPTION 'text bound preflight: not character varying: %', problems;
  END IF;
  problems := '';
  FOR spec IN
    SELECT * FROM (VALUES __LENGTH_ROWS__)
      AS target(table_name, column_name, max_length)
  LOOP
    EXECUTE format('SELECT max(length(%I)) FROM public.%I',
                   spec.column_name, spec.table_name) INTO observed;
    IF observed > spec.max_length THEN
      problems := problems || format('%s.%s holds %s characters, limit %s; ',
        spec.table_name, spec.column_name, observed, spec.max_length);
    END IF;
  END LOOP;
  FOR spec IN
    SELECT * FROM (VALUES __CHECK_ROWS__)
      AS target(table_name, constraint_name, condition)
  LOOP
    EXECUTE format('SELECT count(*) FROM public.%I WHERE NOT (%s)',
                   spec.table_name, spec.condition) INTO observed;
    IF observed > 0 THEN
      problems := problems || format('%s has %s rows that violate %s; ',
        spec.table_name, observed, spec.constraint_name);
    END IF;
  END LOOP;
  IF problems <> '' THEN
    RAISE EXCEPTION 'text bound preflight: existing rows violate: %', problems;
  END IF;
END $$"""


def _preflight_sql() -> str:
    length_rows = ", ".join(
        f"({_literal(table)}, {_literal(column)}, {limit})"
        for table, column, limit in _LENGTH_LIMITS
    )
    check_rows = ", ".join(
        f"({_literal(table)}, {_literal(name)}, {_literal(condition)})"
        for table, name, condition in _DOMAIN_CHECKS
    )
    return _PREFLIGHT_TEMPLATE.replace("__LENGTH_ROWS__", length_rows).replace(
        "__CHECK_ROWS__", check_rows
    )


def _validate(constraints: list[tuple[str, str, str]]) -> None:
    """Validate every constraint, one statement each, outside any transaction.

    Session-level settings stand in for ``SET LOCAL`` here, because a statement in
    autocommit mode has no transaction to scope them to; they are put back after.
    """
    op.execute("SET lock_timeout = '10s'")
    op.execute("SET statement_timeout = '60s'")
    try:
        for table, name, _ in constraints:
            op.execute(f"ALTER TABLE public.{table} VALIDATE CONSTRAINT {name}")
    finally:
        op.execute("SET lock_timeout = DEFAULT")
        op.execute("SET statement_timeout = DEFAULT")


def upgrade() -> None:
    _set_timeouts()
    constraints = _constraints()
    for table in sorted({table for table, _, _ in constraints}):
        op.execute(f"LOCK TABLE public.{table} IN ACCESS EXCLUSIVE MODE")
    op.execute(_preflight_sql())
    for table, name, condition in constraints:
        op.execute(f"ALTER TABLE public.{table} DROP CONSTRAINT IF EXISTS {name}")
        op.execute(
            f"ALTER TABLE public.{table} ADD CONSTRAINT {name} "
            f"CHECK ({condition}) NOT VALID"
        )
    # The transaction above commits here and releases its ACCESS EXCLUSIVE locks.
    # Validating inside it would hold them for every scan (Squawk reports that as
    # constraint-missing-not-valid).
    with op.get_context().autocommit_block():
        _validate(constraints)


def downgrade() -> None:
    _set_timeouts()
    for table, name, _ in reversed(_constraints()):
        op.execute(f"ALTER TABLE public.{table} DROP CONSTRAINT IF EXISTS {name}")
