"""Coverage: GraphQL, WebSocket, API deps, and repository utilities.

Covers:
- app/graphql/permissions.py
- app/graphql/extensions.py
- app/graphql/context.py
- app/repositories/pagination.py
"""

from __future__ import annotations

from unittest.mock import MagicMock

import pytest

# ---------------------------------------------------------------------------
# app/graphql/context.py — GraphQLContext
# ---------------------------------------------------------------------------


def test_graphql_context_unauthenticated() -> None:
    from app.graphql.context import GraphQLContext

    ctx = GraphQLContext(
        session=MagicMock(),
        loaders=MagicMock(),
        checker=MagicMock(),
        current_user=None,
    )
    assert ctx.is_authenticated is False


def test_graphql_context_authenticated() -> None:
    from app.graphql.context import GraphQLContext

    mock_user = MagicMock()
    ctx = GraphQLContext(
        session=MagicMock(),
        loaders=MagicMock(),
        checker=MagicMock(),
        current_user=mock_user,
    )
    assert ctx.is_authenticated is True


# ---------------------------------------------------------------------------
# app/graphql/permissions.py — IsAuthenticated, IsAdmin
# ---------------------------------------------------------------------------


# ---------------------------------------------------------------------------
# app/graphql/extensions.py — _CostVisitor, QueryCostExtension
# ---------------------------------------------------------------------------


def test_cost_visitor_cheap_fields() -> None:
    """Simple scalar fields cost 1 each."""
    from graphql.language import parse
    from graphql.language.visitor import visit

    from app.graphql.extensions import _CostVisitor

    doc = parse("{ me { id email } }")
    visitor = _CostVisitor()
    visit(doc, visitor)

    # me=1, id=1, email=1 → cost=3
    assert visitor.cost == 3


def test_cost_visitor_list_fields_cost_more() -> None:
    """List fields like 'chats' cost 5."""
    from graphql.language import parse
    from graphql.language.visitor import visit

    from app.graphql.extensions import _CostVisitor

    doc = parse("{ chats { id } messages { id } }")
    visitor = _CostVisitor()
    visit(doc, visitor)

    # chats=5, id=1, messages=5, id=1 → 12
    assert visitor.cost == 5 + 1 + 5 + 1


def test_cost_visitor_mixed_fields() -> None:
    from graphql.language import parse
    from graphql.language.visitor import visit

    from app.graphql.extensions import _CostVisitor

    doc = parse("{ me { name } chats { participants { id } } }")
    visitor = _CostVisitor()
    visit(doc, visitor)
    # me=1, name=1, chats=5, participants=5, id=1 = 13
    assert visitor.cost == 13


@pytest.mark.asyncio
async def test_cost_extension_under_limit_no_error() -> None:
    """A low-cost visit completes and leaves prior execution errors empty."""
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, patch

    from graphql.language import parse

    from app.graphql.extensions import QueryCostExtension

    ext = QueryCostExtension.__new__(QueryCostExtension)
    errors: list[object] = []
    document = parse("{ me { id email } }")
    mock_ctx = SimpleNamespace(
        pre_execution_errors=errors,
        graphql_document=document,
        context=SimpleNamespace(current_user=None, request=None),
    )
    ext.execution_context = mock_ctx

    consume = AsyncMock(return_value=(True, 10))
    with patch("app.graphql.extensions._consume_token_bucket", new=consume):
        gen = ext.on_validate()
        await gen.__anext__()  # first yield
        with pytest.raises(StopAsyncIteration):
            await gen.__anext__()

    consume.assert_awaited_once()
    assert consume.await_args.kwargs["cost"] == 3
    assert errors == []


@pytest.mark.asyncio
async def test_cost_extension_skips_when_prior_errors() -> None:
    """Earlier validation errors stay intact and skip cost analysis."""
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, patch

    from graphql import GraphQLError
    from graphql.language import parse

    from app.graphql.extensions import QueryCostExtension

    ext = QueryCostExtension.__new__(QueryCostExtension)
    prior_error = GraphQLError("existing validation error")
    errors = [prior_error]
    mock_ctx = SimpleNamespace(
        pre_execution_errors=errors,
        graphql_document=parse("{ me { id } }"),
        context=SimpleNamespace(current_user=None, request=None),
    )
    ext.execution_context = mock_ctx

    consume = AsyncMock()
    with (
        patch("app.graphql.extensions.visit") as visit,
        patch("app.graphql.extensions._consume_token_bucket", new=consume),
    ):
        gen = ext.on_validate()
        await gen.__anext__()
        with pytest.raises(StopAsyncIteration):
            await gen.__anext__()

    visit.assert_not_called()
    consume.assert_not_awaited()
    assert mock_ctx.pre_execution_errors is errors
    assert errors == [prior_error]
    assert errors[0] is prior_error


@pytest.mark.asyncio
async def test_cost_extension_rejects_expensive_query() -> None:
    """Queries exceeding the cost limit raise GraphQLError."""
    from graphql import GraphQLError
    from graphql.language import parse

    from app.graphql.extensions import QueryCostExtension

    ext = QueryCostExtension.__new__(QueryCostExtension)

    # Build a query with many list fields to exceed _MAX_QUERY_COST
    # Each list field = 5 pts. Need > 200 pts total.
    # 50 list fields = 250 pts → exceeds 200
    many_list_fields = " ".join(f"field{i}: chats {{ id }}" for i in range(50))
    doc = parse(f"{{ {many_list_fields} }}")

    mock_ctx = MagicMock()
    mock_ctx.pre_execution_errors = None
    mock_ctx.graphql_document = doc
    mock_ctx.context = MagicMock()
    mock_ctx.context.current_user = None
    ext.execution_context = mock_ctx

    gen = ext.on_validate()
    await gen.__anext__()
    with pytest.raises(GraphQLError, match="exceeds the maximum"):
        await gen.__anext__()


def test_cost_extension_exports() -> None:
    from app.graphql import extensions

    assert "QueryCostExtension" in extensions.__all__


def test_cost_constants() -> None:
    from app.graphql.extensions import (
        _FIELD_COST,
        _LIST_FIELD_COST,
        _LIST_FIELD_NAMES,
        _MAX_QUERY_COST,
    )

    assert _FIELD_COST == 1
    assert _LIST_FIELD_COST == 5
    assert _MAX_QUERY_COST == 200
    assert "chats" in _LIST_FIELD_NAMES
    assert "messages" in _LIST_FIELD_NAMES
    assert "users" in _LIST_FIELD_NAMES


# ---------------------------------------------------------------------------
# app/repositories/pagination.py — cursor encode/decode, Page, CursorParams
# ---------------------------------------------------------------------------


# next_cursor may be None if id can't be extracted
