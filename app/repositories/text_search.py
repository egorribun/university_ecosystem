"""Full-text match of news and events in PostgreSQL.

The ``russian`` configuration stems Cyrillic words with the Russian and Latin words
with the English stemmer, so one vector serves both languages. Typos are not
forgiven. ``ё`` is ``е`` and a hyphen separates words ("ИВТ-21" is "ивт 21"):
migration 202612270020 builds the stored vectors with the same rule.

Titles (and places) are also matched as plain text, so a part of a word, a code
or a query of stop words alone does not come back empty.
"""

from __future__ import annotations

import string
import uuid
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from sqlalchemy import case, false, func, literal, literal_column, or_, select
from sqlalchemy.sql.elements import ColumnElement

from app.core.protocols import AsyncDatabaseSession
from app.repositories.base import BaseRepository

#: Around a matched word in ``SearchHit.summary``. Not HTML: the client marks
#: the words itself and shows everything else as text.
MARK_OPEN = "\x00MARK_OPEN\x00"
MARK_CLOSE = "\x00MARK_CLOSE\x00"

_CONFIGURATION: ColumnElement[str] = literal_column("'russian'")
# No stop words: it keeps the prefix that "russian" drops as one of them.
_EVERY_WORD: ColumnElement[str] = literal_column("'simple'")
_SAME_LETTERS = ("ёЁ-", "еЕ ")
_EDGE_PUNCTUATION = string.punctuation + "«»„“”‘’…–—"
# PostgreSQL text holds no NUL, so the database marks with two control characters.
_START, _STOP = "\x02", "\x03"
# ts_headline drops what reads as an HTML tag, the "<A>" of "List<A>" included,
# and reads the "-21" of "ИВТ-21" as a number that was not searched. It gets angle
# brackets and hyphens as other characters, and they are put back. Control
# characters of the text that would read as these or as marks are left out.
_HIDDEN, _STAND_INS = "<>-", "\x04\x05\x06"
_LEFT_OUT = _START + _STOP + _STAND_INS
_HEADLINE_OPTIONS = f"StartSel={_START}, StopSel={_STOP}, MaxWords=25, MinWords=12"
_SUMMARY_LENGTH = 200
# The longest title or place the database accepts.
_PLACE_LENGTH = 512
# ASCII whitespace plus NBSP treated as blank when picking a translation.
_BLANK_CHARS = " \t\n\r\f\v\u00a0"


@dataclass(frozen=True)
class SearchHit:
    """A found row, in the reader's language."""

    id: uuid.UUID
    title: str
    #: The part of the body around the matched words, marked, or else its start.
    summary: str
    score: float


@dataclass(frozen=True)
class TextMatch:
    """The SQL of one typed search."""

    condition: ColumnElement[bool]
    rank: ColumnElement[float]
    query: ColumnElement[Any]


def _prefix(word: str) -> str | None:
    """The tsquery of the words that start like this one, if it can be asked."""
    stem = word.strip(_EDGE_PUNCTUATION)
    # Letters and digits only, so nothing typed is read as a tsquery operator.
    return f"{stem}:*" if len(stem) > 1 and stem.isalnum() else None


def _word_query(word: str, *, unfinished: bool) -> ColumnElement[Any]:
    """One typed word; the last one may still be being typed."""
    prefix = _prefix(word) if unfinished else None
    if prefix is None:
        return func.plainto_tsquery(_CONFIGURATION, word)
    return func.to_tsquery(_CONFIGURATION, prefix)


def _any_of(queries: Sequence[ColumnElement[Any]]) -> ColumnElement[Any]:
    """Join with "||" as a balanced tree: a long search must not nest deeply."""
    if len(queries) == 1:
        return queries[0]
    middle = len(queries) // 2
    return _any_of(queries[:middle]).op("||")(_any_of(queries[middle:]))


def _query(words: Sequence[str], *, any_word: bool) -> ColumnElement[Any]:
    """The tsquery of the words; only the last one may be unfinished."""
    *typed, last = words
    unfinished = _word_query(last, unfinished=True)
    if not typed:
        prefix = _prefix(last)
        if prefix is None:
            return unfinished
        # "про" is a stop word, and also the start of "программирование".
        nothing = func.plainto_tsquery(_CONFIGURATION, "")
        return func.coalesce(
            func.nullif(unfinished, nothing), func.to_tsquery(_EVERY_WORD, prefix)
        )
    if any_word:
        others = [_word_query(word, unfinished=False) for word in typed]
        return _any_of([*others, unfinished])
    # plainto_tsquery needs every word of its text: one parameter for any number.
    every = func.plainto_tsquery(_CONFIGURATION, " ".join(typed))
    return every.op("&&")(unfinished)


def match_text(
    vector: Any,
    places: Sequence[Any],
    typed: str,
    *,
    any_word: bool,
) -> TextMatch:
    """Match ``typed`` against the stored ``vector`` and the plain ``places``.

    With ``any_word`` one of the typed words is enough, otherwise each is needed.
    """
    words = typed.translate(str.maketrans(*_SAME_LETTERS)).split()
    if not words:
        nothing = func.plainto_tsquery(_CONFIGURATION, "")
        return TextMatch(false(), literal(0.0), nothing)

    query = _query(words, any_word=any_word)
    phrase = " ".join(words)
    # A longer search is inside no title or place: do not scan them for it.
    if len(phrase) > _PLACE_LENGTH:
        places = ()
    pattern = f"%{BaseRepository._escape_like(phrase)}%"
    plain = [
        func.translate(
            func.coalesce(place, ""),
            *(literal_column(f"'{letters}'") for letters in _SAME_LETTERS),
        ).ilike(pattern, escape="\\")
        for place in places
    ]
    return TextMatch(
        condition=or_(vector.op("@@")(query), *plain),
        rank=func.coalesce(func.ts_rank(vector, query), 0.0),
        query=query,
    )


def _summary(body: str, headline: str) -> str:
    """Cut to length before the database's marks become the ones of the answer."""
    first = headline.find(_START)
    if first < 0:
        return body[:_SUMMARY_LENGTH]
    start = 0
    if headline.find(_STOP, first) >= _SUMMARY_LENGTH:
        # The first match would be cut off: start at a word some way before it.
        start = headline.rfind(" ", 0, max(0, first - _SUMMARY_LENGTH // 2)) + 1
        # A long run without a space, a link for one, must not push the match out.
        if first - start > _SUMMARY_LENGTH * 3 // 4:
            start = first - _SUMMARY_LENGTH // 2
    # A mark that opens at the very end has nothing to mark.
    cut = headline[start : start + _SUMMARY_LENGTH].removesuffix(_START)
    cut = cut.translate(str.maketrans(_STAND_INS, _HIDDEN))
    if cut.count(_START) > cut.count(_STOP):
        cut += _STOP
    return cut.replace(_START, MARK_OPEN).replace(_STOP, MARK_CLOSE)


async def best_hits(
    db: AsyncDatabaseSession,
    *,
    key: Any,
    title: tuple[Any, Any],
    body: tuple[Any, Any],
    newest: Any,
    found: TextMatch,
    where: Sequence[ColumnElement[bool]] = (),
    english: bool,
    limit: int,
) -> list[SearchHit]:
    """The ``limit`` best matching rows; ``title`` and ``body`` are (ru, en)."""
    order = (found.rank.label("score"), newest.label("newest"), key.label("id"))
    page = (
        select(*order)
        .where(found.condition, *where)
        .order_by(*(column.desc() for column in order))
        .limit(limit)
        .subquery()
    )

    def shown(stored: Any, translated: Any) -> Any:
        if english:
            non_blank = func.nullif(func.translate(translated, _BLANK_CHARS, ""), "")
            return func.coalesce(
                case((non_blank.is_not(None), translated), else_=None),
                stored,
                "",
            )
        return func.coalesce(stored, "")

    text_of_body = shown(*body)
    # The excerpt is cut only for the rows of the page, not for every match.
    statement = (
        select(
            page.c.id,
            shown(*title),
            text_of_body,
            func.ts_headline(
                _CONFIGURATION,
                func.translate(text_of_body, _HIDDEN + _LEFT_OUT, _STAND_INS),
                found.query,
                _HEADLINE_OPTIONS,
            ),
            page.c.score,
        )
        .join_from(page, key.class_, key == page.c.id)
        .order_by(page.c.score.desc(), page.c.newest.desc(), page.c.id.desc())
    )
    result = await db.execute(statement)
    return [
        SearchHit(
            id=row[0],
            title=row[1],
            summary=_summary(row[2], row[3]),
            score=float(row[4]),
        )
        for row in result.all()
    ]


__all__ = [
    "MARK_CLOSE",
    "MARK_OPEN",
    "SearchHit",
    "TextMatch",
    "best_hits",
    "match_text",
]
