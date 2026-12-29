"""Behavioral and PostgreSQL-expression tests for ``app.repositories.text_search``."""

from __future__ import annotations

import re
import string
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any, cast

import pytest
from sqlalchemy.dialects import postgresql
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql import operators
from sqlalchemy.sql.elements import (
    BinaryExpression,
    BindParameter,
    BooleanClauseList,
    Case,
    ColumnClause,
    Grouping,
    Null,
)
from sqlalchemy.sql.functions import FunctionElement

from app.models import Event
from app.repositories.text_search import (
    MARK_CLOSE,
    MARK_OPEN,
    SearchHit,
    best_hits,
    match_text,
)
from tests.helpers.fulltext_sqlite import fulltext_stand_ins

_EXTRA_EDGE_PUNCTUATION = "«»„“”‘’…–—"
_NOW = datetime(2026, 10, 17, 12, tzinfo=UTC)


def _expr_tree(node: Any) -> Any:
    if isinstance(node, Grouping):
        return _expr_tree(node.element)
    if isinstance(node, BindParameter):
        return ("bind", type(node.value).__name__, node.value)
    if isinstance(node, FunctionElement):
        return ("func", node.name, tuple(_expr_tree(arg) for arg in node.clauses))
    if isinstance(node, BinaryExpression):
        op_name = getattr(node.operator, "opstring", None) or getattr(
            node.operator, "__name__", str(node.operator)
        )
        return ("op", op_name, _expr_tree(node.left), _expr_tree(node.right))
    if isinstance(node, ColumnClause):
        if node.is_literal:
            return ("lit", str(node.compile(dialect=postgresql.dialect())))
        table_name = node.table.name if node.table is not None else None
        return ("col", f"{table_name}.{node.name}" if table_name else node.name)
    if isinstance(node, Case):
        return (
            "case",
            tuple((_expr_tree(when), _expr_tree(then)) for when, then in node.whens),
            _expr_tree(node.else_) if node.else_ is not None else None,
        )
    if isinstance(node, Null):
        return ("null",)
    raise AssertionError(f"Unexpected SQL node: {type(node).__name__}: {node!r}")


class _FakeResult:
    def __init__(self, rows: list[tuple[Any, ...]]) -> None:
        self._rows = rows

    def all(self) -> list[tuple[Any, ...]]:
        return self._rows


class _FakeDb:
    def __init__(self, rows: list[tuple[Any, ...]]) -> None:
        self.rows = rows
        self.statements: list[Any] = []

    async def execute(self, statement: Any, *_args: Any, **_kwargs: Any) -> _FakeResult:
        self.statements.append(statement)
        return _FakeResult(self.rows)


def _pg_sql(expr: Any) -> str:
    return str(expr.compile(dialect=postgresql.dialect()))


def _event(number: int, **fields: Any) -> Event:
    return Event(
        id=uuid.UUID(int=(0x5E << 120) + number),
        starts_at=_NOW,
        ends_at=_NOW + timedelta(hours=1),
        is_active=True,
        **fields,
    )


@pytest.mark.parametrize("typed", ["-", "---", " - \t "])
def test_separator_only_search_builds_false_zero_rank_and_empty_query(
    typed: str,
) -> None:
    found = match_text(Event.search_vector, (Event.title,), typed, any_word=False)

    assert _pg_sql(found.condition) == "false"
    assert _expr_tree(found.rank) == ("bind", "float", 0.0)
    assert _expr_tree(found.query) == (
        "func",
        "plainto_tsquery",
        (("lit", "'russian'"), ("bind", "str", "")),
    )


@pytest.mark.parametrize("any_word", [False, True])
def test_single_word_prefix_falls_back_from_russian_to_simple(any_word: bool) -> None:
    found = match_text(Event.search_vector, (), "«про»", any_word=any_word)

    expected_query = (
        "func",
        "coalesce",
        (
            (
                "func",
                "nullif",
                (
                    (
                        "func",
                        "to_tsquery",
                        (("lit", "'russian'"), ("bind", "str", "про:*")),
                    ),
                    (
                        "func",
                        "plainto_tsquery",
                        (("lit", "'russian'"), ("bind", "str", "")),
                    ),
                ),
            ),
            ("func", "to_tsquery", (("lit", "'simple'"), ("bind", "str", "про:*"))),
        ),
    )
    assert _expr_tree(found.query) == expected_query
    assert _expr_tree(found.condition) == (
        "op",
        "@@",
        ("col", "events.search_vector"),
        expected_query,
    )


@pytest.mark.parametrize(
    "word",
    ["a", "(a)", "!!!", "a&b", "10:30", "O'Brien", "c++"],
)
def test_single_word_without_valid_prefix_uses_plain_query(word: str) -> None:
    found = match_text(Event.search_vector, (), word, any_word=True)

    assert _expr_tree(found.query) == (
        "func",
        "plainto_tsquery",
        (("lit", "'russian'"), ("bind", "str", word)),
    )


def test_prefix_accepts_digits_and_strips_all_edge_punctuation() -> None:
    for word in ("12", "ab12"):
        found = match_text(Event.search_vector, (), word, any_word=True)
        assert _expr_tree(found.query)[2][0][2][0] == (
            "func",
            "to_tsquery",
            (("lit", "'russian'"), ("bind", "str", f"{word}:*")),
        )

    reachable = string.punctuation.replace("-", "") + _EXTRA_EDGE_PUNCTUATION
    for ch in reachable:
        for typed in (f"{ch}ab", f"ab{ch}"):
            found = match_text(Event.search_vector, (), typed, any_word=True)
            assert _expr_tree(found.query)[2][0][2][0] == (
                "func",
                "to_tsquery",
                (("lit", "'russian'"), ("bind", "str", "ab:*")),
            ), f"Failed to strip edge punctuation {ch!r} from {typed!r}"


def test_any_word_joins_multiple_terms_as_a_balanced_tree() -> None:
    found_four = match_text(
        Event.search_vector, (), "«one» two&three four five!", any_word=True
    )
    assert _expr_tree(found_four.query) == (
        "op",
        "||",
        (
            "op",
            "||",
            (
                "func",
                "plainto_tsquery",
                (("lit", "'russian'"), ("bind", "str", "«one»")),
            ),
            (
                "func",
                "plainto_tsquery",
                (("lit", "'russian'"), ("bind", "str", "two&three")),
            ),
        ),
        (
            "op",
            "||",
            (
                "func",
                "plainto_tsquery",
                (("lit", "'russian'"), ("bind", "str", "four")),
            ),
            (
                "func",
                "to_tsquery",
                (("lit", "'russian'"), ("bind", "str", "five:*")),
            ),
        ),
    )

    found_three = match_text(Event.search_vector, (), "one two three!", any_word=True)
    assert _expr_tree(found_three.query) == (
        "op",
        "||",
        ("func", "plainto_tsquery", (("lit", "'russian'"), ("bind", "str", "one"))),
        (
            "op",
            "||",
            ("func", "plainto_tsquery", (("lit", "'russian'"), ("bind", "str", "two"))),
            (
                "func",
                "to_tsquery",
                (("lit", "'russian'"), ("bind", "str", "three:*")),
            ),
        ),
    )


def test_all_words_normalizes_typed_prefix_and_keeps_last_word_unfinished() -> None:
    found = match_text(Event.search_vector, (), "ёлка-ЁЖ  three!", any_word=False)
    assert _expr_tree(found.query) == (
        "op",
        "&&",
        (
            "func",
            "plainto_tsquery",
            (("lit", "'russian'"), ("bind", "str", "елка ЕЖ")),
        ),
        ("func", "to_tsquery", (("lit", "'russian'"), ("bind", "str", "three:*"))),
    )

    plain_last = match_text(Event.search_vector, (), "one two a&b", any_word=False)
    assert _expr_tree(plain_last.query) == (
        "op",
        "&&",
        ("func", "plainto_tsquery", (("lit", "'russian'"), ("bind", "str", "one two"))),
        ("func", "plainto_tsquery", (("lit", "'russian'"), ("bind", "str", "a&b"))),
    )


def test_place_match_normalizes_phrase_and_checks_normalized_length_limit() -> None:
    found = match_text(
        Event.search_vector,
        (Event.title,),
        "  ёЁ-a  b%_\\  ",
        any_word=False,
    )

    assert isinstance(found.condition, BooleanClauseList)
    assert found.condition.operator is operators.or_
    match_clause, plain_clause = found.condition.clauses
    assert _expr_tree(match_clause) == (
        "op",
        "@@",
        ("col", "events.search_vector"),
        _expr_tree(found.query),
    )
    assert isinstance(plain_clause, BinaryExpression)
    assert plain_clause.operator is operators.ilike_op
    assert plain_clause.modifiers is not None
    assert dict(plain_clause.modifiers) == {"escape": "\\"}
    assert _expr_tree(plain_clause.left) == (
        "func",
        "translate",
        (
            ("func", "coalesce", (("col", "events.title"), ("bind", "str", ""))),
            ("lit", "'ёЁ-'"),
            ("lit", "'еЕ '"),
        ),
    )
    assert _expr_tree(plain_clause.right) == ("bind", "str", "%еЕ a b\\%\\_\\\\%")
    assert _expr_tree(found.rank) == (
        "func",
        "coalesce",
        (
            (
                "func",
                "ts_rank",
                (("col", "events.search_vector"), _expr_tree(found.query)),
            ),
            ("bind", "float", 0.0),
        ),
    )

    fits_after_trim = match_text(
        Event.search_vector, (Event.title,), " " + "я" * 512, any_word=False
    )
    assert isinstance(fits_after_trim.condition, BooleanClauseList)
    assert fits_after_trim.condition.operator is operators.or_
    assert any(
        getattr(clause, "operator", None) is operators.ilike_op
        for clause in fits_after_trim.condition.clauses
    )

    fits_after_collapse = match_text(
        Event.search_vector,
        (Event.title,),
        " " + "я" * 255 + " - " + "я" * 256,
        any_word=False,
    )
    assert isinstance(fits_after_collapse.condition, BooleanClauseList)

    too_long = match_text(
        Event.search_vector,
        (Event.title,),
        " " + "я" * 256 + " - " + "я" * 256,
        any_word=False,
    )
    assert isinstance(too_long.condition, BinaryExpression)
    assert too_long.condition.operator.opstring == "@@"


async def test_null_vector_scores_zero_and_upper_yo_hyphen_match_in_sqlite(
    db_session: AsyncSession,
) -> None:
    first = _event(
        1,
        title="ИВТ-21 ЁЛКА",
        title_en=None,
        description=None,
        description_en=None,
        search_vector=None,
    )
    second = _event(
        2,
        title="Plain",
        title_en="",
        description=None,
        description_en="",
        search_vector="plain",
    )
    third = _event(
        3,
        title="ИВТ 21 ЕЛКА",
        title_en=None,
        description=None,
        description_en=None,
        search_vector=None,
    )
    db_session.add_all([first, second, third])
    await db_session.flush()

    async with fulltext_stand_ins(db_session):

        async def search(typed: str, *, english: bool) -> list[SearchHit]:
            return await best_hits(
                db_session,
                key=Event.id,
                title=(Event.title, Event.title_en),
                body=(Event.description, Event.description_en),
                newest=Event.starts_at,
                found=match_text(
                    Event.search_vector,
                    (Event.title, Event.title_en),
                    typed,
                    any_word=True,
                ),
                where=(Event.is_active.is_(True),),
                english=english,
                limit=10,
            )

        for typed in ("ИВТ 21", "ИВТ-21", "ЕЛКА", "ЁЛКА"):
            hits = await search(typed, english=True)
            assert [hit.id for hit in hits] == [third.id, first.id]
            assert all(type(hit.score) is float and hit.score == 0.0 for hit in hits)
            assert all(hit.summary == "" for hit in hits)
            assert [hit.title for hit in hits] == ["ИВТ 21 ЕЛКА", "ИВТ-21 ЁЛКА"]

        (plain_hit,) = await search("plain", english=True)
        assert plain_hit.id == second.id
        assert plain_hit.title == "Plain"
        assert plain_hit.summary == ""

        assert await search("abc", english=False) == []


async def test_best_hits_sql_configures_headline_where_limit_and_order() -> None:
    row_id = uuid.UUID(int=42)
    db = _FakeDb([(row_id, "Title", "Body", "Body", 2)])
    found = match_text(Event.search_vector, (Event.title,), "rust", any_word=True)

    hits = await best_hits(
        cast(Any, db),
        key=Event.id,
        title=(Event.title, Event.title_en),
        body=(Event.description, Event.description_en),
        newest=Event.starts_at,
        found=found,
        where=(Event.is_active.is_(True), Event.location.is_not(None)),
        english=True,
        limit=7,
    )

    assert hits == [SearchHit(id=row_id, title="Title", summary="Body", score=2.0)]
    assert type(hits[0].score) is float

    statement = db.statements[0]
    cols = list(statement.selected_columns)

    def expected_shown(stored_col: str, translated_col: str) -> Any:
        return (
            "func",
            "coalesce",
            (
                (
                    "case",
                    (
                        (
                            (
                                "op",
                                "is_not",
                                (
                                    "func",
                                    "nullif",
                                    (
                                        (
                                            "func",
                                            "translate",
                                            (
                                                ("col", translated_col),
                                                ("bind", "str", " \t\n\r\f\v\u00a0"),
                                                ("bind", "str", ""),
                                            ),
                                        ),
                                        ("bind", "str", ""),
                                    ),
                                ),
                                ("null",),
                            ),
                            ("col", translated_col),
                        ),
                    ),
                    None,
                ),
                ("col", stored_col),
                ("bind", "str", ""),
            ),
        )

    expected_title = expected_shown("events.title", "events.title_en")
    expected_body = expected_shown("events.description", "events.description_en")
    assert _expr_tree(cols[1]) == expected_title
    assert _expr_tree(cols[2]) == expected_body
    assert _expr_tree(cols[3]) == (
        "func",
        "ts_headline",
        (
            ("lit", "'russian'"),
            (
                "func",
                "translate",
                (
                    expected_body,
                    ("bind", "str", "<>-\x02\x03\x04\x05\x06"),
                    ("bind", "str", "\x04\x05\x06"),
                ),
            ),
            _expr_tree(found.query),
            ("bind", "str", "StartSel=\x02, StopSel=\x03, MaxWords=25, MinWords=12"),
        ),
    )

    compiled = statement.compile(dialect=postgresql.dialect())
    sql = str(compiled)
    assert "events.is_active IS true" in sql
    assert "events.location IS NOT NULL" in sql
    inner_order = re.search(
        r"ORDER BY score DESC, newest DESC, id DESC\s+LIMIT %\((\w+)\)s", sql
    )
    assert inner_order is not None
    assert compiled.params[inner_order.group(1)] == 7
    assert (
        re.search(r"ORDER BY (\w+)\.score DESC, \1\.newest DESC, \1\.id DESC$", sql)
        is not None
    )


@pytest.mark.parametrize(
    ("headline", "expected"),
    [
        # Stop mark right before the 200-character limit keeps the start at index 0.
        (
            "a" * 50 + " " + "b" * 143 + "\x02rust\x03",
            "a" * 50 + " " + "b" * 143 + f"{MARK_OPEN}rust{MARK_CLOSE}",
        ),
        # Stop mark at index 200 moves the start to the space before first - 100.
        (
            "a" * 20 + " " + "d" * 29 + " " + "b" * 144 + "\x02rust\x03",
            "b" * 144 + f"{MARK_OPEN}rust{MARK_CLOSE}",
        ),
        # Chooses the last space strictly before index first - 100 (80).
        (
            "a" * 40 + " " + "b" * 38 + "  " + "c" * 99 + "\x02" + "w" * 25 + "\x03",
            " " + "c" * 99 + MARK_OPEN + "w" * 25 + MARK_CLOSE,
        ),
        # First match below 100 clamps rfind end to 0 instead of indexing from right.
        (
            "a" * 10 + " " + "b" * 39 + "\x02" + "w" * 160 + "\x03",
            "a" * 10 + " " + "b" * 39 + MARK_OPEN + "w" * 149 + MARK_CLOSE,
        ),
        # Distance 150 stays at start 0; distance 151 jumps to first - 100 (51).
        (
            "a" * 150 + "\x02" + "w" * 49 + "\x03",
            "a" * 150 + MARK_OPEN + "w" * 49 + MARK_CLOSE,
        ),
        (
            "a" * 151 + "\x02" + "w" * 48 + "\x03",
            "a" * 100 + MARK_OPEN + "w" * 48 + MARK_CLOSE,
        ),
        # Stop mark before the first open mark is ignored when finding the closing mark.
        (
            "\x03" + "a" * 50 + " " + "b" * 143 + "\x02rust\x03",
            "b" * 143 + f"{MARK_OPEN}rust{MARK_CLOSE}",
        ),
        # Opening mark at the final character of the window is removed.
        (
            "\x02go\x03" + "a" * 195 + "\x02rust\x03",
            f"{MARK_OPEN}go{MARK_CLOSE}" + "a" * 195,
        ),
        (
            "a" * 196 + " \x02go\x03" + "b" * 95 + "\x02rust\x03",
            "a" * 99 + f" {MARK_OPEN}go{MARK_CLOSE}" + "b" * 95,
        ),
        # Stand-ins restore angle brackets and hyphens.
        (
            "\x02List\x03\x04A\x05 \x0621",
            f"{MARK_OPEN}List{MARK_CLOSE}<A> -21",
        ),
        # A second open mark cut mid-word is closed even after an earlier closed mark.
        (
            "\x02go\x03" + "a" * 194 + "\x02rust\x03",
            f"{MARK_OPEN}go{MARK_CLOSE}" + "a" * 194 + f"{MARK_OPEN}r{MARK_CLOSE}",
        ),
    ],
)
async def test_summary_boundaries_and_stand_in_restoration(
    headline: str, expected: str
) -> None:
    row_id = uuid.UUID(int=9)
    db = _FakeDb([(row_id, "Title", "fallback body", headline, 1.0)])
    found = match_text(Event.search_vector, (), "rust", any_word=True)

    (hit,) = await best_hits(
        cast(Any, db),
        key=Event.id,
        title=(Event.title, Event.title_en),
        body=(Event.description, Event.description_en),
        newest=Event.starts_at,
        found=found,
        english=False,
        limit=5,
    )

    assert hit.summary == expected


async def test_english_fallback_replaces_whitespace_only_and_nbsp_in_sqlite(
    db_session: AsyncSession,
) -> None:
    ascii_row = _event(
        10,
        title="Пробел",
        title_en="   ",
        description="Тело пробел",
        description_en="   ",
        search_vector="wsmarker",
    )
    tab_row = _event(
        11,
        title="Таб",
        title_en="\t\n\r",
        description="Тело таб",
        description_en="\n\t",
        search_vector="wsmarker",
    )
    nbsp_row = _event(
        12,
        title="Неразрывный",
        title_en="\u00a0",
        description="Тело неразрывный",
        description_en=" \u00a0\t\n",
        search_vector="wsmarker",
    )
    none_body_row = _event(
        13,
        title="Пустое тело",
        title_en=" \u00a0 ",
        description=None,
        description_en="\u00a0",
        search_vector="wsmarker",
    )
    english_row = _event(
        14,
        title="Есть перевод",
        title_en="English Title",
        description="Есть тело",
        description_en="English Body",
        search_vector="wsmarker",
    )
    db_session.add_all([ascii_row, tab_row, nbsp_row, none_body_row, english_row])
    await db_session.flush()

    async with fulltext_stand_ins(db_session):
        hits = await best_hits(
            db_session,
            key=Event.id,
            title=(Event.title, Event.title_en),
            body=(Event.description, Event.description_en),
            newest=Event.starts_at,
            found=match_text(
                Event.search_vector,
                (Event.title, Event.title_en),
                "wsmarker",
                any_word=True,
            ),
            where=(Event.is_active.is_(True),),
            english=True,
            limit=10,
        )

    by_id = {hit.id: hit for hit in hits}
    assert set(by_id) == {
        ascii_row.id,
        tab_row.id,
        nbsp_row.id,
        none_body_row.id,
        english_row.id,
    }
    assert (by_id[ascii_row.id].title, by_id[ascii_row.id].summary) == (
        "Пробел",
        "Тело пробел",
    )
    assert (by_id[tab_row.id].title, by_id[tab_row.id].summary) == (
        "Таб",
        "Тело таб",
    )
    assert (by_id[nbsp_row.id].title, by_id[nbsp_row.id].summary) == (
        "Неразрывный",
        "Тело неразрывный",
    )
    assert (by_id[none_body_row.id].title, by_id[none_body_row.id].summary) == (
        "Пустое тело",
        "",
    )
    assert (by_id[english_row.id].title, by_id[english_row.id].summary) == (
        "English Title",
        "English Body",
    )


async def test_best_hits_english_sql_guards_against_whitespace_only() -> None:
    row_id = uuid.UUID(int=7)
    db = _FakeDb([(row_id, "Title", "Body", "Body", 1)])
    found = match_text(Event.search_vector, (Event.title,), "rust", any_word=True)

    await best_hits(
        cast(Any, db),
        key=Event.id,
        title=(Event.title, Event.title_en),
        body=(Event.description, Event.description_en),
        newest=Event.starts_at,
        found=found,
        english=True,
        limit=5,
    )

    cols = list(db.statements[0].selected_columns)
    checks = (
        (cols[1], "title_en", "title"),
        (cols[2], "description_en", "description"),
    )
    for expr, translated_col, stored_col in checks:
        compiled = expr.compile(dialect=postgresql.dialect())
        sql = str(compiled)
        assert not re.fullmatch(
            rf"coalesce\(nullif\(events\.{translated_col},\s*%\(\w+\)s\),"
            rf"\s*events\.{stored_col},\s*%\(\w+\)s\)",
            sql,
            flags=re.IGNORECASE,
        )
        param_text = "".join(
            value for value in compiled.params.values() if isinstance(value, str)
        )
        combined = sql + param_text
        assert "\u00a0" in combined or "\\u00a0" in combined.lower()
        assert " " in param_text or "[:space:]" in combined or "\\s" in combined
