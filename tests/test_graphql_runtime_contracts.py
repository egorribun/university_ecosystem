"""GraphQL schema, extension, and resolver runtime contracts."""

from __future__ import annotations

import uuid
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from graphql import parse

import app.graphql.extensions as extensions
from app.graphql.extensions import QueryCostExtension
from app.graphql.queries import Query


@pytest.mark.asyncio
async def test_token_bucket_uses_memory_for_malformed_redis_response() -> None:
    redis = MagicMock()
    redis.eval = AsyncMock(return_value={"unexpected": "shape"})
    memory = AsyncMock(return_value=(False, 2))
    with (
        patch("app.deps.cache.get_cache_client", new=AsyncMock(return_value=redis)),
        patch.object(extensions, "_consume_token_bucket_memory", new=memory),
    ):
        assert await extensions._consume_token_bucket("key", 3) == (False, 2)
    memory.assert_awaited_once()


@pytest.mark.asyncio
async def test_query_cost_anonymous_request_without_usable_ip_uses_loopback() -> None:
    extension = QueryCostExtension()
    context = MagicMock()
    context.current_user = None
    context.request.client = MagicMock(host=None)
    context.request.headers = {}
    execution_context = MagicMock()
    execution_context.pre_execution_errors = []
    execution_context.graphql_document = parse("{ me { id } }")
    execution_context.context = context
    extension.execution_context = execution_context

    consume = AsyncMock(return_value=(True, 99))
    with patch.object(extensions, "_consume_token_bucket", new=consume):
        async for _ in extension.on_validate():
            pass

    assert consume.await_args.kwargs["key"] == "gql:token_bucket:ip:127.0.0.1"


def test_manifest_loader_rejects_non_mapping_json(tmp_path: Path) -> None:
    manifest_path = tmp_path / "persisted_queries.json"
    manifest_path.write_text("[]", encoding="utf-8")
    with (
        patch.object(extensions, "_query_allowlist", None),
        patch.object(extensions, "_MANIFEST_PATH", manifest_path),
    ):
        assert extensions._load_manifest() == {}


@pytest.mark.asyncio
@pytest.mark.parametrize("checker_result", [False, OSError("spicedb unavailable")])
async def test_group_schedule_fails_closed_for_denial_and_checker_error(
    checker_result: bool | Exception,
) -> None:
    checker = MagicMock()
    if isinstance(checker_result, Exception):
        checker.check_permission = AsyncMock(side_effect=checker_result)
    else:
        checker.check_permission = AsyncMock(return_value=checker_result)
    context = MagicMock()
    context.checker = checker
    context.current_user = MagicMock(id=uuid.uuid4())
    context.session = AsyncMock()
    info = MagicMock(context=context)

    result = await Query().schedule(info, str(uuid.uuid4()))

    assert result == []
    context.session.execute.assert_not_awaited()
