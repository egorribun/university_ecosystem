"""GraphQL extension runtime-path and failure-mode tests."""

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from graphql import GraphQLError, parse
from redis.exceptions import ConnectionError as RedisConnectionError

import app.graphql.extensions as extensions_module
from app.graphql.extensions import (
    PersistedQueryExtension,
    QueryCostExtension,
    RequestTimeoutExtension,
    _consume_token_bucket,
    _consume_token_bucket_memory,
    _increment_user_cost,
    _load_manifest,
)
from tests.helpers.graphql_context import execution_context
from tests.helpers.log_events import captured_log_events


@pytest.mark.asyncio
async def test_increment_user_cost_eviction(monkeypatch):
    # Force memory limit check
    monkeypatch.setattr(
        "app.deps.cache.get_cache_client",
        AsyncMock(side_effect=ConnectionError),
    )
    extensions_module._user_cost_memory.clear()
    try:
        for i in range(10005):
            extensions_module._user_cost_memory[str(i)] = (1, 123)

        res = await _increment_user_cost("user123", 10, 123)
        assert res == 10
        # Should have cleared and only contains the new user
        assert extensions_module._user_cost_memory == {"user123": (10, 123)}
    finally:
        extensions_module._user_cost_memory.clear()


@pytest.mark.asyncio
async def test_request_timeout_extension_timeout():
    ext = RequestTimeoutExtension()
    ext.execution_context = MagicMock()
    ext.TIMEOUT_SECONDS = 0.001

    # We test the timeout error propagation
    gen = ext.on_execute()
    await gen.__anext__()
    try:
        await gen.athrow(TimeoutError)
    except GraphQLError as exc:
        assert "Request exceeded the maximum execution time" in str(exc)
    except TimeoutError:
        pass


def test_load_manifest_double_lock_and_exists(tmp_path):
    # Set manifest path to a temp file
    temp_manifest = tmp_path / "query-manifest.json"
    temp_manifest.write_text(json.dumps({"hash1": "query1"}))

    with patch("app.graphql.extensions._MANIFEST_PATH", temp_manifest):
        extensions_module._query_allowlist = None
        manifest = _load_manifest()
        assert manifest == {"hash1": "query1"}

        # Test double checked lock return
        manifest2 = _load_manifest()
        assert manifest2 == {"hash1": "query1"}


def test_load_manifest_corrupted_json(tmp_path):
    temp_manifest = tmp_path / "query-manifest.json"
    temp_manifest.write_text("{corrupt")

    with patch("app.graphql.extensions._MANIFEST_PATH", temp_manifest):
        extensions_module._query_allowlist = None
        manifest = _load_manifest()
        assert manifest == {}


def test_load_manifest_not_exists():
    with patch(
        "app.graphql.extensions._MANIFEST_PATH", Path("non-existent-file-123.json")
    ):
        extensions_module._query_allowlist = None
        manifest = _load_manifest()
        assert manifest == {}


@pytest.mark.asyncio
async def test_persisted_query_extension_prod_not_in_manifest():
    ext = PersistedQueryExtension()
    ext.execution_context = execution_context(
        "query { test }", {"persistedQuery": {"sha256Hash": "unknown_hash"}}
    )

    with (
        patch("app.core.config.settings") as mock_settings,
        patch("app.graphql.extensions._query_allowlist", {"known_hash": "query"}),
    ):
        mock_settings.environment = "production"

        gen = ext.on_validate()
        await gen.__anext__()
        with pytest.raises(GraphQLError, match="allowlist"):
            await gen.asend(None)


def test_build_schema_extensions_production_adds_introspection_rule():
    """Line 183: verify the AddValidationRules lambda is appended in production.

    _build_schema_extensions() is normally called at import time with the
    testing environment, so the production branch (lines 180-189) is never
    reached during ordinary test runs.  We call the function directly after
    patching settings so that _is_prod evaluates to True, then confirm that
    one of the returned extension factories instantiates AddValidationRules
    with NoSchemaIntrospectionCustomRule.
    """
    from graphql.validation import NoSchemaIntrospectionCustomRule
    from strawberry.extensions import AddValidationRules

    from app.graphql.schema import _build_schema_extensions

    with patch("app.graphql.schema.settings") as mock_settings:
        # Any value outside {"development", "testing", "local"} triggers prod branch.
        mock_settings.environment = "production"

        result = _build_schema_extensions()

    # Collect all extension instances produced by the factory callables.
    instantiated = [ext() if callable(ext) else ext for ext in result]

    # QueryDepthLimiter is a subclass of AddValidationRules in this Strawberry version,
    # so use an exact type check to isolate only the introspection-rule extension.
    introspection_rules = [
        inst for inst in instantiated if type(inst) is AddValidationRules
    ]
    assert introspection_rules, (
        "Expected at least one AddValidationRules extension in production mode "
        "(line 183 of schema.py must be covered)"
    )

    # Confirm the rule set contains NoSchemaIntrospectionCustomRule (not just any rule).
    rule_ext = introspection_rules[0]
    assert any(
        rule is NoSchemaIntrospectionCustomRule for rule in rule_ext.validation_rules
    ), "AddValidationRules must include NoSchemaIntrospectionCustomRule"


@pytest.mark.asyncio
async def test_persisted_query_extension_prod_no_query():
    ext = PersistedQueryExtension()
    ext.execution_context = execution_context(None)

    with (
        patch("app.core.config.settings") as mock_settings,
        patch("app.graphql.extensions._query_allowlist", {"known_hash": "query"}),
    ):
        mock_settings.environment = "production"

        gen = ext.on_validate()
        await gen.__anext__()
        with pytest.raises(GraphQLError, match="allowlist"):
            await gen.asend(None)


@pytest.mark.asyncio
async def test_increment_user_cost_uses_atomic_redis_pipeline_and_returns_total(
    monkeypatch,
):
    calls: list[tuple[object, ...]] = []

    class Pipeline:
        def incrby(self, key, amount):
            calls.append(("incrby", key, amount))
            return self

        def expire(self, key, seconds):
            calls.append(("expire", key, seconds))
            return self

        async def execute(self):
            calls.append(("execute",))
            return [17, True]

    class Redis:
        def pipeline(self, *, transaction):
            calls.append(("pipeline", transaction))
            return Pipeline()

    monkeypatch.setattr(
        "app.deps.cache.get_cache_client",
        AsyncMock(return_value=Redis()),
    )

    total = await _increment_user_cost("user-7", 5, 1234)

    assert total == 17
    assert calls == [
        ("pipeline", True),
        ("incrby", "gql:cost:user-7:1234", 5),
        ("expire", "gql:cost:user-7:1234", 120),
        ("execute",),
    ]


@pytest.fixture
def empty_buckets(monkeypatch):
    monkeypatch.setattr(extensions_module, "_memory_token_buckets", {})
    monkeypatch.setattr(extensions_module, "_user_cost_memory", {})
    monkeypatch.setattr(extensions_module.time, "time", lambda: 1_800_000_030.0)


def _server_with_reply(monkeypatch, reply) -> AsyncMock:
    server = AsyncMock()
    server.eval.return_value = reply
    monkeypatch.setattr(
        "app.deps.cache.get_cache_client", AsyncMock(return_value=server)
    )
    return server


@pytest.mark.parametrize(
    ("reply", "answer"), [([0, 7], (False, 7)), ([1, 0], (True, 0))]
)
@pytest.mark.asyncio
async def test_the_shared_bucket_is_charged_in_one_script_call(
    reply, answer, monkeypatch, empty_buckets
):
    server = _server_with_reply(monkeypatch, reply)

    assert await _consume_token_bucket("bucket", 4, 10, 2.0, 30) == answer

    server.eval.assert_awaited_once_with(
        extensions_module._BUCKET_LUA_SCRIPT,
        1,
        "bucket",
        4,
        10,
        2.0,
        1_800_000_030.0,
        30,
    )
    assert extensions_module._memory_token_buckets == {}


@pytest.mark.parametrize("reply", ["OK", [1]], ids=["no-list", "too-short"])
@pytest.mark.asyncio
async def test_an_unreadable_reply_is_charged_locally(
    reply, monkeypatch, empty_buckets
):
    _server_with_reply(monkeypatch, reply)

    assert await _consume_token_bucket("bucket", 4, 10, 2.0) == (True, 6)
    assert extensions_module._memory_token_buckets == {"bucket": (6.0, 1_800_000_030.0)}


@pytest.mark.asyncio
async def test_the_local_bucket_can_be_emptied_and_refills_with_time(empty_buckets):
    async def take(cost, at):
        return await _consume_token_bucket_memory("b", cost, 10, 2.0, at)

    assert await take(10, 100.0) == (True, 0)
    assert await take(1, 100.0) == (False, 0)
    assert await take(4, 102.0) == (True, 0)
    assert await take(2, 103.0) == (True, 0)


def _lose_the_server(monkeypatch) -> None:
    monkeypatch.setattr(
        "app.deps.cache.get_cache_client",
        AsyncMock(side_effect=RedisConnectionError),
    )


@pytest.mark.asyncio
async def test_without_redis_a_new_minute_starts_every_callers_count_again(
    monkeypatch, empty_buckets
):
    _lose_the_server(monkeypatch)

    await _increment_user_cost("a", 3, 5)
    await _increment_user_cost("b", 3, 6)

    assert await _increment_user_cost("a", 4, 6) == 4
    assert await _increment_user_cost("b", 1, 6) == 4
    assert await _increment_user_cost("a", 2, 7) == 2


@pytest.mark.asyncio
async def test_without_redis_an_overfull_cost_table_starts_over(
    monkeypatch, empty_buckets
):
    _lose_the_server(monkeypatch)
    monkeypatch.setattr(extensions_module, "_MAX_MEMORY_ENTRIES", 2)

    assert await _increment_user_cost("a", 3, 5) == 3
    assert await _increment_user_cost("b", 3, 5) == 3
    # A table that is exactly full is kept, a fuller one starts over.
    assert await _increment_user_cost("a", 3, 5) == 6
    assert await _increment_user_cost("c", 3, 5) == 3
    assert await _increment_user_cost("a", 3, 5) == 3


def _cost_check(query: str, *, user=None, request=None) -> QueryCostExtension:
    extension = QueryCostExtension()
    extension.execution_context = SimpleNamespace(
        pre_execution_errors=None,
        graphql_document=parse(query),
        context=SimpleNamespace(current_user=user, request=request),
    )
    return extension


async def _validate(extension) -> None:
    async for _ in extension.on_validate():
        pass


class _QuotaServer:
    """The two things the quota asks of the cache server."""

    def __init__(self, spent: int = 0, bucket: tuple[int, int] = (1, 5)) -> None:
        self.spent = spent
        self.bucket = list(bucket)
        self.counters: dict[str, int] = {}
        self.charged: list[tuple[str, int]] = []

    async def eval(self, script, numkeys, key, cost, *limits):
        self.charged.append((key, cost))
        return self.bucket

    def pipeline(self, *, transaction):
        server, commands = self, []

        class Pipeline:
            def incrby(self, key, amount):
                commands.append((key, amount))

            def expire(self, key, seconds):
                pass

            async def execute(self):
                key, amount = commands[0]
                server.counters[key] = server.counters.get(key, server.spent) + amount
                return [server.counters[key], True]

        return Pipeline()


def _use(monkeypatch, server: _QuotaServer) -> _QuotaServer:
    monkeypatch.setattr(
        "app.deps.cache.get_cache_client", AsyncMock(return_value=server)
    )
    return server


def _fields(count: int) -> str:
    return "{ " + " ".join(f"f{number}: id" for number in range(count)) + " }"


@pytest.mark.asyncio
async def test_a_query_at_both_limits_is_still_served(monkeypatch, empty_buckets):
    cost = extensions_module._MAX_QUERY_COST
    spent = extensions_module._MAX_USER_COST_PER_MINUTE - cost
    server = _use(monkeypatch, _QuotaServer(spent=spent))

    with captured_log_events(extensions_module) as events:
        await _validate(_cost_check(_fields(cost), user=SimpleNamespace(id="u-1")))

    assert server.counters == {
        "gql:cost:u-1:30000000": extensions_module._MAX_USER_COST_PER_MINUTE
    }
    assert server.charged == [("gql:token_bucket:u-1", cost)]
    assert events == [
        {
            "event": "GraphQL query cost=%d (max=%d, remaining=%d)",
            "log_level": "debug",
            "positional_args": (cost, cost, 5),
        }
    ]


@pytest.mark.parametrize(
    "context",
    [
        None,
        SimpleNamespace(),
        SimpleNamespace(current_user=None, request=None),
        SimpleNamespace(current_user=SimpleNamespace(), request=None),
        SimpleNamespace(current_user=SimpleNamespace(id=None), request=None),
    ],
    ids=["none", "bare", "anonymous", "no-id", "empty-id"],
)
@pytest.mark.asyncio
async def test_a_caller_without_identity_or_peer_shares_the_local_bucket(
    context, monkeypatch, empty_buckets
):
    server = _use(monkeypatch, _QuotaServer())
    extension = QueryCostExtension()
    extension.execution_context = SimpleNamespace(
        pre_execution_errors=None, graphql_document=parse("{ id }"), context=context
    )

    await _validate(extension)

    assert server.charged == [("gql:token_bucket:ip:127.0.0.1", 1)]
    assert server.counters == {}


@pytest.mark.asyncio
async def test_refused_queries_are_reported_with_their_numbers(
    monkeypatch, empty_buckets
):
    budget = extensions_module._MAX_USER_COST_PER_MINUTE
    _use(monkeypatch, _QuotaServer(spent=budget, bucket=(0, 2)))
    limit = extensions_module._MAX_QUERY_COST

    with captured_log_events(extensions_module) as events:
        for extension in (
            _cost_check(_fields(limit + 1)),
            _cost_check("{ id }"),
        ):
            with pytest.raises(GraphQLError):
                await _validate(extension)
        with pytest.raises(GraphQLError) as refused:
            await _validate(_cost_check("{ id }", user=SimpleNamespace(id="u-1")))

    assert str(refused.value) == (
        "GraphQL rate limit exceeded. Budget: 1000 cost/min. "
        "Reduce query frequency or complexity and try again."
    )
    assert [(event["event"], event["positional_args"]) for event in events] == [
        ("GraphQL query rejected: cost=%d exceeds max=%d", (limit + 1, limit)),
        (
            "GraphQL quota exceeded: query_cost=%d remaining_balance=%d max_capacity=%d",
            (1, 2, 1000),
        ),
        (
            "GraphQL per-user rate limit hit: cost=%d total_this_minute=%d",
            (1, budget + 1),
        ),
    ]


@pytest.mark.asyncio
async def test_a_request_past_its_deadline_is_cancelled_and_reported():
    extension = RequestTimeoutExtension()
    extension.execution_context = SimpleNamespace()
    extension.TIMEOUT_SECONDS = 0
    execution = extension.on_execute()

    with captured_log_events(extensions_module) as events:
        await execution.__anext__()
        cancelled = None
        try:
            async with asyncio.timeout(5):
                await asyncio.get_running_loop().create_future()
        except asyncio.CancelledError as error:
            cancelled = error
        with pytest.raises(GraphQLError) as refused:
            await execution.athrow(cancelled)

    assert str(refused.value) == (
        "Request exceeded the maximum execution time of 0 seconds."
    )
    assert events == [
        {
            "event": "graphql_request_timeout",
            "log_level": "warning",
            "extra": {"timeout_seconds": 0},
        }
    ]


def test_loading_a_manifest_says_how_many_queries_it_holds(tmp_path, monkeypatch):
    manifest = tmp_path / "manifest.json"
    manifest.write_text('{"a": "{ id }", "b": "{ name }"}', encoding="utf-8")
    broken = tmp_path / "broken.json"
    broken.write_text("{", encoding="utf-8")

    with captured_log_events(extensions_module) as events:
        for path in (manifest, broken):
            monkeypatch.setattr(extensions_module, "_MANIFEST_PATH", path)
            monkeypatch.setattr(extensions_module, "_query_allowlist", None)
            _load_manifest()

    assert events == [
        {
            "event": "Loaded %d persisted queries from %s",
            "log_level": "info",
            "positional_args": (2, manifest),
        },
        {
            "event": "Failed to load query manifest — persisted queries disabled",
            "log_level": "warning",
        },
    ]


@pytest.mark.asyncio
async def test_a_full_local_table_drops_its_oldest_caller(monkeypatch, empty_buckets):
    monkeypatch.setattr(extensions_module, "_MAX_MEMORY_ENTRIES", 2)

    for caller in ("a", "b", "c"):
        await _consume_token_bucket_memory(caller, 1, 10, 2.0, 100.0)

    assert list(extensions_module._memory_token_buckets) == ["b", "c"]
