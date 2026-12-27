"""Exercise the revision that adds the searched words over existing PostgreSQL rows."""

from __future__ import annotations

from collections.abc import Iterator
from uuid import UUID, uuid4

import pytest
import sqlalchemy as sa

from tests.integration import test_chat_joined_at_migration_postgres as joined
from tests.integration import test_migration_roundtrip as roundtrip

# Same opt-in as the other owned-PostgreSQL proofs: it needs the local Docker daemon.
pytestmark = roundtrip.pytestmark
PREVIOUS = "202612260001"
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
    expression = (
        "SELECT pg_get_expr(d.adbin, d.adrelid) FROM pg_attrdef d "
        "JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum "
        "WHERE d.adrelid = 'public.events'::regclass AND a.attname = 'search_vector'"
    )
    expression_before = scratch.scalar(expression)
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

    scratch.downgrade(PREVIOUS)
    assert scratch.revision() == PREVIOUS
    assert scratch.scalar(expression) == expression_before
    as_typed = _FOUND_EVENTS.replace("'russian'", "'simple'")
    assert scratch.scalar(as_typed, typed="лекция") == 0
    assert scratch.scalar(as_typed, typed="Лекции") == 1
    assert not scratch.scalar(
        "SELECT EXISTS (SELECT 1 FROM information_schema.columns "
        "WHERE table_name = 'news' AND column_name = 'search_vector')"
    )
    assert not scratch.scalar(
        "SELECT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'ue_news_search_vector')"
    )
    scratch.upgrade(HEAD)
    assert scratch.scalar(_FOUND_NEWS, typed="лекция") == 1


def test_the_fill_fails_instead_of_skipping_rows_hidden_by_row_security(
    scratch: joined.Scratch,
) -> None:
    _add_news(scratch, "Открытые лекции")
    scratch.upgrade(HEAD)
    scratch.execute("UPDATE news SET search_vector = NULL")
    role = f"news_owner_{uuid4().hex[:12]}"
    scratch.execute(f"CREATE ROLE {role} NOLOGIN")
    scratch.execute(f"GRANT ALL ON ALL TABLES IN SCHEMA public TO {role}")
    scratch.execute(f"GRANT USAGE ON SCHEMA public TO {role}")

    with (
        pytest.raises(sa.exc.DBAPIError, match="row-level security"),
        scratch.engine.begin() as connection,
    ):
        connection.execute(sa.text(f"SET LOCAL ROLE {role}"))
        connection.exec_driver_sql(_fill_sql())

    assert scratch.scalar("SELECT count(*) FROM news WHERE search_vector IS NULL") == 1
    scratch.execute(f"DROP OWNED BY {role}")
    scratch.execute(f"DROP ROLE {role}")


def _fill_sql() -> str:
    import importlib.util

    path = joined.ROOT / "alembic" / "versions"
    spec = importlib.util.spec_from_file_location(
        "search_words", path / f"{HEAD}_search_news_and_events_in_postgresql.py"
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return str(module._FILL_NEWS)
