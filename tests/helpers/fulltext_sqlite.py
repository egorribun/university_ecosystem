"""SQLite stand-ins for the PostgreSQL functions that search uses.

On PostgreSQL nothing is installed: the database has the real functions.

A document is its lowercased words. A query is a list of alternatives, each a
list of ``(word, is_prefix)`` terms that all have to be in the document. The rank
counts the matched words. Stemming, ranking and excerpts are PostgreSQL's own:
tests/integration/test_content_search_postgres.py proves those.
"""

from __future__ import annotations

import json
import re
import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

from sqlalchemy import event
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.ext.compiler import compiles, deregister
from sqlalchemy.sql.elements import BinaryExpression

from app.core import database
from app.core.tenant import set_current_tenant, tenant_id_ctx
from app.models.tenant import Tenant

_WORD = re.compile(r"\w+")


def _words(text: str | None) -> list[str]:
    return _WORD.findall((text or "").casefold())


def _plain(_configuration: str, text: str) -> str:
    words = [[word, False] for word in _words(text)]
    return json.dumps([words] if words else [])


def _prefix(configuration: str, text: str) -> str:
    # What PostgreSQL would refuse, or not read as a prefix, fails here too.
    stem = text.removesuffix(":*")
    if configuration not in ("russian", "simple") or stem == text:
        raise ValueError("not a prefix search of a known configuration")
    if not stem.isalnum():
        raise ValueError("syntax error in tsquery")
    return json.dumps([[[stem.casefold(), True]]])


def _either(left: str, right: str) -> str:
    return json.dumps(json.loads(left) + json.loads(right))


def _both(left: str, right: str) -> str:
    first, second = json.loads(left), json.loads(right)
    if not first or not second:
        return json.dumps(first or second)
    return json.dumps([one + other for one in first for other in second])


def _is(word: str, term: list[Any]) -> bool:
    text, prefix = term
    return word.startswith(text) if prefix else word == text


def _match(document: str | None, query: str) -> int:
    words = _words(document)
    return int(
        any(
            all(any(_is(word, term) for word in words) for term in terms)
            for terms in json.loads(query)
        )
    )


def _rank(document: str | None, query: str) -> float | None:
    if document is None:
        return None
    terms = [term for terms in json.loads(query) for term in terms]
    return float(sum(any(_is(w, term) for term in terms) for w in _words(document)))


def _headline(_configuration: str, document: str, query: str, options: str) -> str:
    found = re.match(r"StartSel=(.), StopSel=(.),", options)
    assert found is not None
    start, stop = found.groups()
    terms = [term for terms in json.loads(query) for term in terms]

    def mark(word: re.Match[str]) -> str:
        if any(_is(word[0].casefold(), term) for term in terms):
            return f"{start}{word[0]}{stop}"
        return word[0]

    return _WORD.sub(mark, document)


def _translate(text: str | None, old: str, new: str) -> str | None:
    # Like PostgreSQL: characters without a counterpart are removed.
    table = str.maketrans(old[: len(new)], new, old[len(new) :])
    return None if text is None else text.translate(table)


_FUNCTIONS = (
    ("plainto_tsquery", 2, _plain),
    ("to_tsquery", 2, _prefix),
    ("tsquery_or", 2, _either),
    ("tsquery_and", 2, _both),
    ("fts_match", 2, _match),
    ("ts_rank", 2, _rank),
    ("ts_headline", 4, _headline),
    ("translate", 3, _translate),
)
_OPERATORS = {"@@": "fts_match", "||": "tsquery_or", "&&": "tsquery_and"}


def _compile_binary(element: Any, compiler: Any, **kwargs: Any) -> str:
    name = _OPERATORS.get(getattr(element.operator, "opstring", ""))
    if name is None:
        return compiler.visit_binary(element, **kwargs)
    left = compiler.process(element.left, **kwargs)
    right = compiler.process(element.right, **kwargs)
    return f"{name}({left}, {right})"


def stored_words(*texts: str | None) -> dict[str, str]:
    """The ``search_vector`` to write with a new row, if the test has to.

    PostgreSQL writes its own: a trigger for news, a generated column for
    events, which refuses a written value.
    """
    if database.engine.dialect.name == "postgresql":
        return {}
    return {"search_vector": " ".join(text or "" for text in texts)}


@asynccontextmanager
async def request_tenant(session: AsyncSession) -> AsyncIterator[None]:
    """On PostgreSQL search as a request does: in the tenant of its rows."""
    if session.bind.dialect.name != "postgresql":
        yield
        return
    tenant = uuid.uuid4()
    token = set_current_tenant(tenant)
    try:
        session.add(Tenant(id=tenant, name="search", slug=f"search-{tenant.hex}"))
        await session.flush()
        yield
    finally:
        tenant_id_ctx.reset(token)


@asynccontextmanager
async def fulltext_stand_ins(session: AsyncSession) -> AsyncIterator[AsyncSession]:
    """Let ``session`` run the search SQL until the block ends."""
    if session.bind.dialect.name == "postgresql":
        yield session
        return

    def install(driver: Any, *_pool: Any) -> None:
        for name, arguments, function in _FUNCTIONS:
            driver.create_function(name, arguments, function)

    compiles(BinaryExpression, "sqlite")(_compile_binary)
    connection = await session.connection()
    await connection.run_sync(lambda conn: install(conn.connection.dbapi_connection))
    engine = session.bind.sync_engine
    # On checkout: a connection that was pooled before is served too.
    event.listen(engine, "checkout", install)
    try:
        yield session
    finally:
        event.remove(engine, "checkout", install)
        deregister(BinaryExpression)
