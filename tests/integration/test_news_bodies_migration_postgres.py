"""Exercise the news-body repair revision against real PostgreSQL data."""

from __future__ import annotations

from collections.abc import Iterator
from uuid import UUID, uuid4

import pytest
import sqlalchemy as sa

from app.utils.sanitization import sanitize_rich_text
from tests.integration import test_chat_joined_at_migration_postgres as joined
from tests.integration import test_migration_roundtrip as roundtrip

# Same opt-in as the other owned-PostgreSQL proofs: it needs the local Docker daemon.
pytestmark = roundtrip.pytestmark
PREVIOUS = "202612220004"
HEAD = "202612220005"

default_database_guard = joined.default_database_guard
initialize_database_for_tests = joined.initialize_database_for_tests
prepare_database = joined.prepare_database
clean_database = joined.clean_database
server = joined.server

_TYPED = (
    "Q&A: R&D, fish & chips",
    "> a -> b\n\n2 < 3 and <b>bold</b>",
    "10\u00a0km",
    "&lt;script&gt;alert(1)&lt;/script&gt;",
    "&amp;lt;b&amp;gt; and &amp;amp;",
    "<<b></b>script>",
    '<a href="https://e.example/?a=1&b=2&copy=3" title="x>y">t</a>',
    "&lt;&#xFEFF;img src=x> &lt;&#1;svg>",
    "`a && b`",
    "&amp;#60; &amp;notit &amp;Tab; &amp;zzz &lt",
)


@pytest.fixture
def scratch(server: joined.owned.OwnedPostgres) -> Iterator[joined.Scratch]:
    """A fresh database at the revision before the repair."""
    yield from joined.scratch_at(server, PREVIOUS)


def _legacy(typed: str) -> str:
    """What an earlier release stored."""
    import nh3

    from app.utils import sanitization

    return nh3.clean(
        typed,
        tags=set(sanitization.ALLOWED_RICH_TEXT_TAGS),
        attributes=sanitization._RICH_TEXT_ATTRIBUTES,
        url_schemes=sanitization._SAFE_URL_SCHEMES,
        link_rel="noopener noreferrer",
    )


def _add(database: joined.Scratch, content: str, content_en: str | None) -> UUID:
    identifier = uuid4()
    database.execute(
        "INSERT INTO tenants (id, name, slug) VALUES (:id, :name, :name) "
        "ON CONFLICT DO NOTHING",
        id=identifier,
        name=str(identifier),
    )
    database.execute(
        "INSERT INTO news (id, tenant_id, title, content, content_en) "
        "VALUES (:id, :id, 'A &amp; B', :content, :content_en)",
        id=identifier,
        content=content,
        content_en=content_en,
    )
    return identifier


def _bodies(database: joined.Scratch) -> dict[UUID, tuple[str, str, str | None, str]]:
    return {
        row.id: (row.title, row.content, row.content_en, row.xmin)
        for row in database.rows(
            "SELECT id, title, content, content_en, xmin::text AS xmin FROM news"
        )
    }


def test_upgrade_repairs_every_tenant_exactly_as_the_write_path_reads_it(
    scratch: joined.Scratch,
) -> None:
    rows = {
        _add(scratch, _legacy(typed), _legacy(typed) if index % 2 else None): typed
        for index, typed in enumerate(_TYPED)
    }
    untouched = _add(scratch, "plain text", None)
    # More than one batch.
    scratch.execute(
        "INSERT INTO news (id, tenant_id, title, content) "
        "SELECT gen_random_uuid(), :tenant, 't', 'a &amp; b' "
        "FROM generate_series(1, 1100)",
        tenant=untouched,
    )
    before = _bodies(scratch)

    scratch.upgrade(HEAD)

    after = _bodies(scratch)
    assert scratch.revision() == HEAD
    for identifier, typed in rows.items():
        title, content, content_en, _version = after[identifier]
        expected = sanitize_rich_text(typed)
        assert title == "A &amp; B"
        assert sanitize_rich_text(content) == expected
        # An invisible character an earlier release kept after "<" still guards
        # it; the next save removes the character and keeps the reference.
        assert (content == expected) is not ("&#x" in typed)
        assert content_en == (content if before[identifier][2] is not None else None)
    assert after[untouched] == before[untouched]
    assert scratch.scalar("SELECT count(*) FROM news WHERE content = 'a & b'") == 1100

    # Going back writes no row; running the revision again changes no value.
    scratch.downgrade(PREVIOUS)
    assert scratch.revision() == PREVIOUS
    assert _bodies(scratch) == after
    scratch.upgrade(HEAD)
    assert {key: value[:3] for key, value in _bodies(scratch).items()} == {
        key: value[:3] for key, value in after.items()
    }


def test_upgrade_fails_instead_of_skipping_rows_hidden_by_row_security(
    scratch: joined.Scratch,
) -> None:
    identifier = _add(scratch, "a &amp; b", None)
    role = f"news_owner_{uuid4().hex[:12]}"
    scratch.execute(f"CREATE ROLE {role} NOLOGIN")
    scratch.execute(f"GRANT ALL ON ALL TABLES IN SCHEMA public TO {role}")
    scratch.execute(f"GRANT USAGE ON SCHEMA public TO {role}")
    migration = _migration_sql()

    with (
        pytest.raises(sa.exc.DBAPIError, match="row-level security"),
        scratch.engine.begin() as connection,
    ):
        connection.execute(sa.text(f"SET LOCAL ROLE {role}"))
        connection.execute(sa.text(migration))

    assert scratch.scalar("SELECT content FROM news WHERE id = :id", id=identifier) == (
        "a &amp; b"
    )
    scratch.execute(f"DROP OWNED BY {role}")
    scratch.execute(f"DROP ROLE {role}")


def _migration_sql() -> str:
    from tests.test_news_body_escaping import _migration

    return str(_migration()._REPAIR_ROWS)
