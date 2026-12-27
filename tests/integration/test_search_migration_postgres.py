"""Exercise the revision that adds the searched words over existing PostgreSQL rows."""

from __future__ import annotations

import warnings
from collections.abc import Iterator
from uuid import UUID, uuid4

import pytest
import sqlalchemy as sa

from alembic import command
from tests.integration import test_chat_joined_at_migration_postgres as joined
from tests.integration import test_migration_roundtrip as roundtrip

# Same opt-in as the other owned-PostgreSQL proofs: it needs the local Docker daemon.
pytestmark = roundtrip.pytestmark
PREVIOUS = "202612270001"
HEAD = "202612270020"

default_database_guard = joined.default_database_guard
initialize_database_for_tests = joined.initialize_database_for_tests
prepare_database = joined.prepare_database
clean_database = joined.clean_database
server = joined.server

_FOUND_NEWS = (
    "SELECT count(*) FROM news "
    "WHERE search_vector @@ plainto_tsquery('russian', :typed)"
)
_FOUND_EVENTS = (
    "SELECT count(*) FROM events "
    "WHERE search_vector @@ plainto_tsquery('russian', :typed)"
)
_EVENT_EXPRESSION = (
    "SELECT pg_get_expr(d.adbin, d.adrelid) FROM pg_attrdef d "
    "JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum "
    "WHERE d.adrelid = 'public.events'::regclass AND a.attname = 'search_vector'"
)
_EVENT_INDEX = "SELECT to_regclass('public.ix_events_search_vector')::text"
_NEWS_COLUMN = (
    "SELECT EXISTS (SELECT 1 FROM information_schema.columns "
    "WHERE table_name = 'news' AND column_name = 'search_vector')"
)
_NEWS_FUNCTION = (
    "SELECT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'ue_news_search_vector')"
)


@pytest.fixture
def scratch(server: joined.owned.OwnedPostgres) -> Iterator[joined.Scratch]:
    """A fresh database at the revision before the search words."""
    yield from joined.scratch_at(server, PREVIOUS)


def _add_news(database: joined.Scratch, title: str) -> UUID:
    identifier = uuid4()
    database.execute(
        "INSERT INTO tenants (id, name, slug) VALUES (:id, :name, :name)",
        id=identifier,
        name=str(identifier),
    )
    database.execute(
        "INSERT INTO news (id, tenant_id, title, content) "
        "VALUES (:id, :id, :title, 'Подробности позже.')",
        id=identifier,
        title=title,
    )
    return identifier


def test_upgrade_gives_every_existing_row_its_words_and_downgrade_takes_them(
    scratch: joined.Scratch,
) -> None:
    tenant = _add_news(scratch, "Открытые лекции")
    _add_news(scratch, "Ёлка")
    # More than one batch.
    scratch.execute(
        "INSERT INTO news (id, tenant_id, title, content) "
        "SELECT gen_random_uuid(), :tenant, 't', 'students' "
        "FROM generate_series(1, 1100)",
        tenant=tenant,
    )
    scratch.execute(
        "INSERT INTO events (id, tenant_id, title, location, starts_at, ends_at) "
        "VALUES (gen_random_uuid(), :tenant, 'Лекции', 'ауд. Б-204', now(), "
        "now() + interval '1 hour')",
        tenant=tenant,
    )
    expression_before = scratch.scalar(_EVENT_EXPRESSION)
    assert scratch.scalar(_EVENT_INDEX) == "ix_events_search_vector"
    # The words as typed: no other form of them is found.
    assert scratch.scalar(_FOUND_EVENTS, typed="лекция") == 0

    scratch.upgrade(HEAD)

    assert scratch.revision() == HEAD
    assert scratch.scalar("SELECT count(*) FROM news WHERE search_vector IS NULL") == 0
    assert scratch.scalar(_FOUND_NEWS, typed="лекция") == 1
    assert scratch.scalar(_FOUND_NEWS, typed="елка") == 1
    assert scratch.scalar(_FOUND_NEWS, typed="student") == 1100
    assert scratch.scalar(_FOUND_EVENTS, typed="лекция") == 1
    assert scratch.scalar(_FOUND_EVENTS, typed="б 204") == 1
    # No query can use it under row-level security.
    assert scratch.scalar(_EVENT_INDEX) is None
    # The models write the expression the way PostgreSQL reports it back.
    with warnings.catch_warnings(record=True) as recorded:
        warnings.simplefilter("always")
        command.check(scratch.config)
    assert [w for w in recorded if "cannot be modified" in str(w.message)] == []

    scratch.downgrade(PREVIOUS)
    assert scratch.revision() == PREVIOUS
    assert scratch.scalar(_EVENT_EXPRESSION) == expression_before
    assert scratch.scalar(_EVENT_INDEX) == "ix_events_search_vector"
    as_typed = _FOUND_EVENTS.replace("'russian'", "'simple'")
    assert scratch.scalar(as_typed, typed="лекция") == 0
    assert scratch.scalar(as_typed, typed="Лекции") == 1
    assert not scratch.scalar(_NEWS_COLUMN)
    assert not scratch.scalar(_NEWS_FUNCTION)
    scratch.upgrade(HEAD)
    assert scratch.scalar(_FOUND_NEWS, typed="лекция") == 1


def _upgrade_as_new_owner(database: joined.Scratch, *, bypass: bool) -> None:
    """Run the revision as a new role that owns what it changes and is no superuser.

    Row-level security is forced on ``news``: it filters the owner unless the
    owner is a member of ``ue_rls_bypass``.
    """
    role = f"search_owner_{uuid4().hex[:12]}"
    credential = uuid4().hex
    database.execute(f"CREATE ROLE {role} LOGIN PASSWORD '{credential}'")
    if bypass:
        database.execute(f"GRANT ue_rls_bypass TO {role}")
    database.execute(f"GRANT USAGE, CREATE ON SCHEMA public TO {role}")
    database.execute(f"GRANT SELECT ON ALL TABLES IN SCHEMA public TO {role}")
    for table in ("alembic_version", "events", "news"):
        database.execute(f"ALTER TABLE public.{table} OWNER TO {role}")
    url = database.engine.url.set(
        drivername="postgresql+asyncpg", username=role, password=credential, query={}
    )
    with pytest.MonkeyPatch.context() as patch:
        patch.setenv("DATABASE_URL", url.render_as_string(hide_password=False))
        database.upgrade(HEAD)


def test_a_role_under_row_policies_is_refused_before_anything_changes(
    scratch: joined.Scratch,
) -> None:
    _add_news(scratch, "Открытые лекции")
    expression_before = scratch.scalar(_EVENT_EXPRESSION)

    with pytest.raises(sa.exc.DBAPIError, match="row-level security"):
        _upgrade_as_new_owner(scratch, bypass=False)

    assert scratch.revision() == PREVIOUS
    assert scratch.scalar(_EVENT_EXPRESSION) == expression_before
    assert scratch.scalar(_EVENT_INDEX) == "ix_events_search_vector"
    assert not scratch.scalar(_NEWS_COLUMN)
    assert not scratch.scalar(_NEWS_FUNCTION)


def test_an_owner_that_row_security_lets_through_upgrades_without_superuser(
    scratch: joined.Scratch,
) -> None:
    _add_news(scratch, "Открытые лекции")

    _upgrade_as_new_owner(scratch, bypass=True)

    assert scratch.revision() == HEAD
    assert scratch.scalar(_FOUND_NEWS, typed="лекция") == 1
    assert scratch.scalar(_EVENT_INDEX) is None


def test_a_failed_fill_keeps_the_event_search_and_a_second_run_completes(
    scratch: joined.Scratch,
) -> None:
    _add_news(scratch, "Открытые лекции")
    scratch.execute(
        "CREATE FUNCTION refuse_update() RETURNS trigger LANGUAGE plpgsql "
        "AS $$ BEGIN RAISE EXCEPTION 'stopped by the test'; END $$"
    )
    scratch.execute(
        "CREATE TRIGGER zz_refuse BEFORE UPDATE ON news "
        "FOR EACH ROW EXECUTE FUNCTION refuse_update()"
    )
    expression_before = scratch.scalar(_EVENT_EXPRESSION)

    with pytest.raises(sa.exc.DBAPIError, match="stopped by the test"):
        scratch.upgrade(HEAD)

    # Running instances still search events with the words they know.
    assert scratch.revision() == PREVIOUS
    assert scratch.scalar(_EVENT_EXPRESSION) == expression_before

    scratch.execute("DROP TRIGGER zz_refuse ON news")
    scratch.upgrade(HEAD)

    assert scratch.revision() == HEAD
    assert scratch.scalar(_FOUND_NEWS, typed="лекция") == 1
