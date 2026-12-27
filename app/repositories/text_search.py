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

from sqlalchemy import false, func, literal, literal_column, or_, select
from sqlalchemy.sql.elements import ColumnElement

from app.core.protocols import AsyncDatabaseSession
from app.repositories.base import BaseRepository

#: Around a matched word in ``SearchHit.summary``. Not HTML: the client marks
#: the words itself and shows everything else as text.
MARK_OPEN = "\x00MARK_OPEN\x00"
MARK_CLOSE = "\x00MARK_CLOSE\x00"

_CONFIGURATION: ColumnElement[str] = literal_column("'russian'")
_SAME_LETTERS = ("ёЁ-", "еЕ ")
_EDGE_PUNCTUATION = string.punctuation + "«»„“”‘’…–—"
# PostgreSQL text holds no NUL, so the database marks with two control characters.
_START, _STOP = "\x02", "\x03"
# ts_headline drops what reads as an HTML tag, the "<A>" of "List<A>" included:
# it gets the angle brackets as other characters, and they are put back.
_ANGLES, _ANGLES_HIDDEN = "<>", "\x04\x05"
_HEADLINE_OPTIONS = f"StartSel={_START}, StopSel={_STOP}, MaxWords=25, MinWords=12"
_SUMMARY_LENGTH = 200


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


def _word_query(word: str, *, unfinished: bool) -> ColumnElement[Any]:
    """One typed word; the last one may still be being typed."""
    stem = word.strip(_EDGE_PUNCTUATION)
    # Letters and digits only, so nothing typed is read as a tsquery operator.
    if unfinished and len(stem) > 1 and stem.isalnum():
        return func.to_tsquery(_CONFIGURATION, f"{stem}:*")
    return func.plainto_tsquery(_CONFIGURATION, word)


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
        return unfinished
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
    pattern = f"%{BaseRepository._escape_like(' '.join(words))}%"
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
    if _START not in headline:
        return body[:_SUMMARY_LENGTH]
    cut = headline[:_SUMMARY_LENGTH].translate(str.maketrans(_ANGLES_HIDDEN, _ANGLES))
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
            return func.coalesce(func.nullif(translated, ""), stored, "")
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
                func.translate(text_of_body, _ANGLES, _ANGLES_HIDDEN),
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
