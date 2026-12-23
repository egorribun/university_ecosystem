"""News bodies are stored as typed, without losing the sanitizer's protection."""

from __future__ import annotations

import html
import importlib.util
import json
import re
from html.entities import html5
from pathlib import Path
from types import ModuleType

import nh3
import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from app.schemas.news import NewsCreate, NewsUpdate
from app.services.notification_templates import _clean_text as template_clean_text
from app.services.notifications.core import _plain_text as core_plain_text
from app.utils import sanitization
from app.utils.sanitization import sanitize_rich_text
from tests.test_bound_text_columns_migration import _statements

ROOT = Path(__file__).resolve().parents[1]
MIGRATION_PATH = (
    ROOT / "alembic" / "versions" / "202612220005_store_news_bodies_unescaped.py"
)
# The frontend suite renders these exact stored values through the news renderer.
CORPUS = json.loads(
    (ROOT / "frontend/src/components/news/__tests__/storedNewsBodies.json").read_text(
        encoding="utf-8"
    )
)


def _nh3_once(source: str) -> str:
    """The write path of earlier releases: the serialized nh3 output."""
    return nh3.clean(
        source,
        tags=set(sanitization.ALLOWED_RICH_TEXT_TAGS),
        attributes=sanitization._RICH_TEXT_ATTRIBUTES,
        url_schemes=sanitization._SAFE_URL_SCHEMES,
        strip_comments=True,
        link_rel="noopener noreferrer",
    )


def _document(value: str) -> str:
    """The canonical serialization of the document ``value`` parses to."""
    for _ in range(sanitization._MAX_CLEAN_PASSES):
        value = sanitization._clean_rich_text(value)
    return value


def _migration() -> ModuleType:
    spec = importlib.util.spec_from_file_location("news_repair", MIGRATION_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize(
    ("typed", "stored"),
    [
        ("Q&A: fish & chips", "Q&A: fish & chips"),
        ("> quoted", "> quoted"),
        ("a -> b, 2 < 3, I <3 it", "a -> b, 2 < 3, I <3 it"),
        ("trailing <", "trailing <"),
        ("10\u00a0km", "10\u00a0km"),
        ("10&nbsp;km", "10\u00a0km"),
        ("<b>bold</b> & more", "<b>bold</b> & more"),
        ("R&amp;D", "R&D"),
        ("&amp;lt;", "&amp;lt;"),
        ("&amp;#60;", "&amp;#60;"),
        ("&amp;notit", "&amp;notit"),
        ("&lt;script&gt;", "&lt;script>"),
        ("&lt;/p>", "&lt;/p>"),
        ("&lt;!-- &lt;?x", "&lt;!-- &lt;?x"),
        ("<\x00b>x", "<b>x</b>"),
        ("a\ufeffb\x07c\td\ne", "abc\td\ne"),
        ("&lt;&#xFEFF;b", "&lt;b"),
        ("", ""),
    ],
)
def test_text_is_stored_as_typed(typed: str, stored: str) -> None:
    assert sanitize_rich_text(typed) == stored
    assert sanitize_rich_text(stored) == stored


def test_the_schemas_store_both_languages_as_typed() -> None:
    created = NewsCreate(title="A & B", content="> A & B", content_en="C -> D")
    assert (created.content, created.content_en) == ("> A & B", "C -> D")
    updated = NewsUpdate(content="R&D", content_en="x > y")
    assert (updated.content, updated.content_en) == ("R&D", "x > y")


@pytest.mark.parametrize("case", CORPUS, ids=[case["name"] for case in CORPUS])
def test_hostile_and_ordinary_bodies_match_the_rendered_corpus(
    case: dict[str, str],
) -> None:
    stored = sanitize_rich_text(case["typed"])
    assert stored == case["stored"]
    assert sanitize_rich_text(stored) == stored
    assert _document(stored) == _document(_nh3_once(case["typed"].replace("\x00", "")))


_FRAGMENTS = st.sampled_from(
    [
        "&",
        "<",
        ">",
        "/",
        "!",
        "?",
        "#",
        "x",
        "3",
        ";",
        '"',
        "'",
        "=",
        " ",
        "\n",
        "\r",
        "\x00",
        "\x01",
        "\ufeff",
        "\u00a0",
        "amp;",
        "lt;",
        "gt;",
        "copy",
        "nbsp;",
        "#60;",
        "#xFEFF;",
        "script",
        "b",
        "p",
        "pre",
        "a href=",
        "https://e.example/?q=1",
        "javascript:",
        "onerror=",
        "title=",
        "`",
        "*",
        "[",
        "](",
        ")",
    ]
)
_BODIES = st.lists(_FRAGMENTS, max_size=24).map("".join)


@settings(max_examples=600, deadline=None)
@given(_BODIES)
def test_saving_is_stable_and_parses_like_the_sanitizer_output(typed: str) -> None:
    stored = sanitize_rich_text(typed)
    assert sanitize_rich_text(stored) == stored
    # Nothing the parser reads differs from the escaped form, so no tag or
    # attribute appears that the allow-list did not admit.
    assert _document(stored) == _document(_document(typed))


def _repair(value: str) -> str:
    """The migration's four replacements, read from its SQL and run in Python."""
    sql = _migration()._CREATE_REPAIR
    body = sql[sql.index("body,\n") : sql.rindex("$repair$")]
    calls = re.findall(r"((?:\s*'(?:[^'])*')+),\s*('[^']*'|chr\(160\)), 'g'\)", body)
    assert len(calls) == 4
    for quoted, replacement in calls:
        pattern = "".join(re.findall(r"'([^']*)'", quoted))
        character = "\u00a0" if replacement == "chr(160)" else replacement[1:-1]
        value = re.sub(pattern, character, value)
    return value


@settings(max_examples=600, deadline=None)
@given(_BODIES)
def test_repair_of_a_stored_row_is_stable_and_keeps_its_document(typed: str) -> None:
    legacy = _nh3_once(typed)
    repaired = _repair(legacy)
    assert _repair(repaired) == repaired
    assert _document(repaired) == _document(legacy)
    saved = sanitize_rich_text(repaired)
    assert sanitize_rich_text(saved) == saved
    # An earlier release's output that the sanitizer keeps is accepted unchanged.
    if _document(legacy) == legacy:
        assert saved == repaired
    # A row the new write path stored is left alone.
    current = sanitize_rich_text(typed)
    assert _repair(current) == current


def test_repair_knows_every_reference_that_needs_no_semicolon() -> None:
    legacy = {name for name in html5 if not name.endswith(";")}
    sql = _migration()._CREATE_REPAIR
    listed = "".join(
        re.findall(
            r"'([A-Za-z0-9|]+\)*)'", sql[sql.index("|('") : sql.index("))'") + 3]
        )
    )
    assert set(listed.rstrip(")").split("|")) == legacy
    for name in legacy:
        assert html.unescape(f"&{name}x") != f"&{name}x"
        assert _repair(f"&amp;{name}x") == f"&amp;{name}x"
        assert sanitize_rich_text(f"&amp;{name}x") == f"&amp;{name}x"


def test_revision_follows_the_spotify_table_drop() -> None:
    migration = _migration()
    assert migration.revision == "202612220005"
    assert migration.down_revision == "202612220004"


def test_upgrade_repairs_outside_a_transaction_with_a_temporary_function() -> None:
    migration = _migration()
    statements = _statements(migration.upgrade)

    assert statements == [
        "COMMIT",
        "SET lock_timeout = '10s'",
        "SET statement_timeout = '15min'",
        " ".join(migration._CREATE_REPAIR.split()),
        " ".join(migration._REPAIR_ROWS.split()),
        "SET lock_timeout = DEFAULT",
        "SET statement_timeout = DEFAULT",
        "BEGIN",
    ]
    # PostgreSQL removes it with the connection of the migration.
    assert "FUNCTION pg_temp.ue_repair_news_text(" in migration._CREATE_REPAIR
    rows = " ".join(migration._REPAIR_ROWS.split())
    assert "LIMIT 500" in rows and "COMMIT; END LOOP;" in rows
    assert "row_security_active('public.news')" in rows
    assert rows.count("UPDATE") == 1
    assert "SET content = pg_temp.ue_repair_news_text(content)," in rows


def test_downgrade_changes_nothing() -> None:
    assert _statements(_migration().downgrade) == []


@pytest.mark.parametrize("clean", [core_plain_text, template_clean_text])
def test_notification_summaries_keep_comparisons_and_drop_tags(clean) -> None:
    body = 'a < b and c > d, <3 <p>text</p> <a title="x" href="/">link</a>'
    assert clean(body) == "a < b and c > d, <3 text link"


def test_cleaning_stops_after_a_bounded_number_of_passes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    passes: list[str] = []

    def never_settles(source: str) -> str:
        passes.append(source)
        return f"{source}."

    monkeypatch.setattr(sanitization, "_clean_rich_text", never_settles)
    assert sanitize_rich_text("x") == "x" + "." * sanitization._MAX_CLEAN_PASSES
    assert len(passes) == sanitization._MAX_CLEAN_PASSES
