"""Search news and events in PostgreSQL.

Revision ID: 202612270020
Revises: 202612270001

``events.search_vector`` held the words as typed (the ``simple`` configuration).
It now holds their Russian and English stems, with ``ё`` as ``е``, a hyphen as a
space and the title weighted above the rest. ``news`` had no such column; it gets
one that a trigger fills.

The news column is added without a default (no rewrite) and filled in batches of
500 rows that commit separately; a generated column would rewrite ``news``. The
event column is generated, so changing its expression rewrites ``events`` under
an exclusive lock. That is the last step, in the transaction that records the
revision: running instances keep their event search until then.

No query can use a full-text index here: the application role reads both tables
under row-level security, whose policy keeps PostgreSQL from using it (``@@`` is
not leakproof), and the query also matches parts of titles and places. So no
index is added for ``news``, and the one on ``events`` is dropped.

News is under forced row-level security and the fill spans every tenant, so a
migration role that the policy filters is refused before anything changes. Only
the last step needs PostgreSQL 17 (``SET EXPRESSION``), after other steps have
committed, so an older server is refused at the start too. Lock waits are
limited to 10 seconds; a second run is safe.

Downgrade restores the earlier event expression and its index and drops the news
column with its trigger. Nothing typed by a person is lost.
"""

from __future__ import annotations

from alembic import op

revision: str = "202612270020"
down_revision: str = "202612270001"
branch_labels = None
depends_on = None

# Static SQL. The rule for letters is the one of app/repositories/text_search.py.
# Written the way PostgreSQL reports it, which is what "alembic check" compares.
_EVENT_WORDS = " || ".join(
    "setweight(to_tsvector('russian'::regconfig, "
    f"translate(coalesce({column}, ''::{stored}){cast}, "
    f"'ёЁ-'::text, 'еЕ '::text)), '{weight}'::\"char\")"
    for weight, stored, cast, columns in (
        ("A", "character varying", "::text", ("title", "title_en")),
        (
            "B",
            "character varying",
            "::text",
            ("location", "location_en", "event_type", "event_type_en"),
        ),
        ("C", "text", "", ("description", "description_en", "about", "about_en")),
    )
    for column in columns
)

# The expression of the MVP baseline.
_EVENT_WORDS_BEFORE = (
    "to_tsvector('simple'::regconfig, "
    "coalesce(title, '') || ' ' || coalesce(description, '') || ' ' || "
    "coalesce(location, '') || ' ' || coalesce(title_en, '') || ' ' || "
    "coalesce(description_en, '') || ' ' || coalesce(location_en, '') || ' ' || "
    "coalesce(about, '') || ' ' || coalesce(about_en, ''))"
)

# One vector holds 1 MB of words and a longer text would fail the save. The API
# accepts 50,000 characters, all of them searched; an older, longer row keeps
# its beginning searchable.
_CREATE_NEWS_WORDS = """CREATE OR REPLACE FUNCTION public.ue_news_search_vector()
RETURNS trigger LANGUAGE plpgsql AS $words$
BEGIN
  NEW.search_vector :=
    setweight(to_tsvector('russian'::regconfig,
      translate(coalesce(NEW.title, ''), 'ёЁ-', 'еЕ ')), 'A') ||
    setweight(to_tsvector('russian'::regconfig,
      translate(coalesce(NEW.title_en, ''), 'ёЁ-', 'еЕ ')), 'A') ||
    setweight(to_tsvector('russian'::regconfig,
      translate(left(coalesce(NEW.content, ''), 50000), 'ёЁ-', 'еЕ ')), 'B') ||
    setweight(to_tsvector('russian'::regconfig,
      translate(left(coalesce(NEW.content_en, ''), 50000), 'ёЁ-', 'еЕ ')), 'B');
  RETURN NEW;
END
$words$"""

_CREATE_NEWS_TRIGGER = (
    "CREATE OR REPLACE TRIGGER ue_search_vector "
    "BEFORE INSERT OR UPDATE OF title, title_en, content, content_en "
    "ON public.news FOR EACH ROW EXECUTE FUNCTION public.ue_news_search_vector()"
)

# Said at the start: only the last step would fail, after others have committed.
_REQUIRE_POSTGRESQL_17 = """DO $$
BEGIN
  IF pg_catalog.current_setting('server_version_num')::integer < 170000 THEN
    RAISE EXCEPTION USING MESSAGE =
      'news and event search needs PostgreSQL 17 or newer, this server runs '
      || pg_catalog.current_setting('server_version')
      || '; upgrade the server, then run the migration again';
  END IF;
END $$"""

# The fill reads and writes the rows of every tenant.
_REQUIRE_UNFILTERED_ROLE = """DO $$
BEGIN
  IF pg_catalog.row_security_active('public.news')
     AND NOT pg_catalog.pg_has_role(current_user, 'ue_rls_bypass', 'MEMBER') THEN
    RAISE EXCEPTION 'news search needs a role that row-level security does not filter';
  END IF;
END $$"""

# Writing a title unchanged runs the trigger.
_FILL_NEWS = """DO $$
DECLARE
  batch uuid[];
  last_id uuid;
BEGIN
  LOOP
    SELECT array_agg(pending.id ORDER BY pending.id) INTO batch
    FROM (
      SELECT item.id FROM public.news AS item
      WHERE (last_id IS NULL OR item.id > last_id) AND item.search_vector IS NULL
      ORDER BY item.id
      LIMIT 500
    ) AS pending;
    EXIT WHEN batch IS NULL;
    UPDATE public.news SET title = title WHERE id = ANY (batch);
    last_id := batch[array_upper(batch, 1)];
    COMMIT;
  END LOOP;
END $$"""


def _set_timeouts() -> None:
    op.execute("SET LOCAL lock_timeout = '10s'")
    op.execute("SET LOCAL statement_timeout = '60s'")


def _set_event_words(expression: str) -> None:
    op.execute(
        "ALTER TABLE public.events ALTER COLUMN search_vector "
        f"SET EXPRESSION AS ({expression})"
    )


def upgrade() -> None:
    _set_timeouts()
    # First of all: the fill commits what was done before it.
    op.execute(_REQUIRE_POSTGRESQL_17)
    op.execute(_REQUIRE_UNFILTERED_ROLE)
    op.execute(
        "ALTER TABLE public.news ADD COLUMN IF NOT EXISTS search_vector tsvector"
    )
    op.execute(_CREATE_NEWS_WORDS)
    op.execute(_CREATE_NEWS_TRIGGER)

    with op.get_context().autocommit_block():
        # A statement outside a transaction has none to scope SET LOCAL to.
        op.execute("SET lock_timeout = '10s'")
        op.execute("SET statement_timeout = '15min'")
        try:
            op.execute(_FILL_NEWS)
            # Before the rewrite below, which would rebuild it.
            op.execute(
                "DROP INDEX CONCURRENTLY IF EXISTS public.ix_events_search_vector"
            )
        finally:
            op.execute("SET lock_timeout = DEFAULT")
            op.execute("SET statement_timeout = DEFAULT")

    _set_timeouts()
    _set_event_words(_EVENT_WORDS)


def downgrade() -> None:
    _set_timeouts()
    op.execute("DROP TRIGGER IF EXISTS ue_search_vector ON public.news")
    op.execute("DROP FUNCTION IF EXISTS public.ue_news_search_vector()")
    op.execute("ALTER TABLE public.news DROP COLUMN IF EXISTS search_vector")
    _set_event_words(_EVENT_WORDS_BEFORE)
    op.execute(
        "CREATE INDEX IF NOT EXISTS ix_events_search_vector "
        "ON public.events USING gin (search_vector)"
    )
