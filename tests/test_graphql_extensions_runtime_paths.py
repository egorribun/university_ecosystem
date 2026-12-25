"""GraphQL extension runtime-path and failure-mode tests."""

import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from graphql import GraphQLError, parse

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
    ext.execution_context = MagicMock()
    ext.execution_context.query = "query { test }"
    ext.execution_context.extensions = {
        "persistedQuery": {"sha256Hash": "unknown_hash"}
    }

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
    ext.execution_context = MagicMock()
    ext.execution_context.query = None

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
async def test_a_lost_server_is_reported_and_charged_locally(
    monkeypatch, empty_buckets
):
    monkeypatch.setattr(
        "app.deps.cache.get_cache_client", AsyncMock(side_effect=OSError)
    )

    with captured_log_events(extensions_module) as events:
        assert await _consume_token_bucket("bucket", 4, 10, 2.0) == (True, 6)

    assert events == [
        {
            "event": "GraphQL token bucket falling back to process-local token bucket",
            "log_level": "warning",
            "extra": {"cost": 4},
        }
    ]
    assert extensions_module._memory_token_buckets == {"bucket": (6.0, 1_800_000_030.0)}


@pytest.mark.asyncio
async def test_the_local_bucket_can_be_emptied_and_refills_with_time(empty_buckets):
    async def take(cost, at):
        return await _consume_token_bucket_memory("b", cost, 10, 2.0, at)

    assert await take(10, 100.0) == (True, 0)
    assert await take(1, 100.0) == (False, 0)
    assert await take(4, 102.0) == (True, 0)
    assert await take(2, 103.0) == (True, 0)


@pytest.mark.asyncio
async def test_a_lost_server_is_reported_when_counting_costs(
    monkeypatch, empty_buckets
):
    monkeypatch.setattr(
        "app.deps.cache.get_cache_client", AsyncMock(side_effect=OSError)
    )
    monkeypatch.setattr(extensions_module, "_MAX_MEMORY_ENTRIES", 2)

    with captured_log_events(extensions_module) as events:
        assert await _increment_user_cost("a", 3, 5) == 3
        assert await _increment_user_cost("b", 3, 5) == 3
        # A table that is exactly full is kept, a fuller one starts over.
        assert await _increment_user_cost("a", 3, 5) == 6
        assert await _increment_user_cost("c", 3, 5) == 3
        assert await _increment_user_cost("a", 3, 5) == 3

    assert events[0] == {
        "event": "GraphQL cost tracking falling back to per-process counter",
        "log_level": "warning",
        "extra": {"cost": 3},
    }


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


@pytest.mark.asyncio
async def test_a_query_at_both_limits_is_still_served(monkeypatch, empty_buckets):
    budget = AsyncMock(return_value=extensions_module._MAX_USER_COST_PER_MINUTE)
    consume = AsyncMock(return_value=(True, 5))
    monkeypatch.setattr(extensions_module, "_increment_user_cost", budget)
    monkeypatch.setattr(extensions_module, "_consume_token_bucket", consume)
    cost = extensions_module._MAX_QUERY_COST
    query = "{ " + " ".join(f"f{number}: id" for number in range(cost)) + " }"

    with captured_log_events(extensions_module) as events:
        await _validate(_cost_check(query, user=SimpleNamespace(id="u-1")))

    budget.assert_awaited_once_with("u-1", cost, 30_000_000)
    assert consume.await_args.kwargs["key"] == "gql:token_bucket:u-1"
    assert events == [
        {
            "event": "GraphQL query cost=%d (max=%d, remaining=%d)",
            "log_level": "debug",
            "positional_args": (cost, cost, 5),
        }
    ]


@pytest.mark.parametrize(
    "user", [None, SimpleNamespace(), SimpleNamespace(id=None)], ids=str
)
@pytest.mark.asyncio
async def test_a_caller_without_identity_or_peer_shares_the_local_bucket(
    user, monkeypatch, empty_buckets
):
    consume = AsyncMock(return_value=(True, 5))
    monkeypatch.setattr(extensions_module, "_consume_token_bucket", consume)

    await _validate(_cost_check("{ id }", user=user, request=None))

    assert consume.await_args.kwargs["key"] == "gql:token_bucket:ip:127.0.0.1"


@pytest.mark.asyncio
async def test_refused_queries_are_reported_with_their_numbers(
    monkeypatch, empty_buckets
):
    monkeypatch.setattr(
        extensions_module,
        "_consume_token_bucket",
        AsyncMock(return_value=(False, 2)),
    )
    monkeypatch.setattr(
        extensions_module,
        "_increment_user_cost",
        AsyncMock(return_value=extensions_module._MAX_USER_COST_PER_MINUTE + 1),
    )
    limit = extensions_module._MAX_QUERY_COST
    too_large = "{ " + " ".join(f"f{number}: id" for number in range(limit + 1)) + " }"

    with captured_log_events(extensions_module) as events:
        for extension in (
            _cost_check(too_large),
            _cost_check("{ id }"),
            _cost_check("{ id }", user=SimpleNamespace(id="u-1")),
        ):
            with pytest.raises(GraphQLError):
                await _validate(extension)

    assert [(event["event"], event["positional_args"]) for event in events] == [
        ("GraphQL query rejected: cost=%d exceeds max=%d", (limit + 1, limit)),
        (
            "GraphQL quota exceeded: query_cost=%d remaining_balance=%d max_capacity=%d",
            (1, 2, 1000),
        ),
        (
            "GraphQL per-user rate limit hit: cost=%d total_this_minute=%d",
            (1, extensions_module._MAX_USER_COST_PER_MINUTE + 1),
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


@pytest.mark.parametrize("reply", ["OK", OSError("down")], ids=["reply", "outage"])
@pytest.mark.asyncio
async def test_the_local_fallback_refills_at_the_configured_rate(
    reply, monkeypatch, empty_buckets
):
    server = _server_with_reply(monkeypatch, "OK")
    if isinstance(reply, OSError):
        server.eval.side_effect = reply

    assert await _consume_token_bucket("bucket", 10, 10, 2.0) == (True, 0)
    monkeypatch.setattr(extensions_module.time, "time", lambda: 1_800_000_032.0)
    assert await _consume_token_bucket("bucket", 3, 10, 2.0) == (True, 1)


@pytest.mark.asyncio
async def test_without_redis_error_types_other_failures_still_surface(
    monkeypatch, empty_buckets
):
    server = _server_with_reply(monkeypatch, None)
    server.eval.side_effect = ValueError("broken")
    monkeypatch.setitem(sys.modules, "redis.exceptions", None)

    with pytest.raises(ValueError, match=r"^broken$"):
        await _consume_token_bucket("bucket", 1, 10, 2.0)


@pytest.mark.asyncio
async def test_a_full_local_table_drops_its_oldest_caller(monkeypatch, empty_buckets):
    monkeypatch.setattr(extensions_module, "_MAX_MEMORY_ENTRIES", 2)

    for caller in ("a", "b", "c"):
        await _consume_token_bucket_memory(caller, 1, 10, 2.0, 100.0)

    assert list(extensions_module._memory_token_buckets) == ["b", "c"]


@pytest.mark.asyncio
async def test_a_new_minute_forgets_only_the_earlier_ones(monkeypatch, empty_buckets):
    monkeypatch.setattr(
        "app.deps.cache.get_cache_client", AsyncMock(side_effect=OSError)
    )

    await _increment_user_cost("a", 3, 5)
    await _increment_user_cost("b", 3, 6)
    assert await _increment_user_cost("a", 4, 6) == 4
    assert await _increment_user_cost("b", 1, 6) == 4
    assert await _increment_user_cost("a", 2, 7) == 2
    assert extensions_module._user_cost_memory == {"a": (2, 7)}


@pytest.mark.parametrize("context", [None, SimpleNamespace()], ids=["none", "bare"])
@pytest.mark.asyncio
async def test_a_request_without_context_details_is_budgeted_by_address(
    context, monkeypatch, empty_buckets
):
    consume = AsyncMock(return_value=(True, 5))
    monkeypatch.setattr(extensions_module, "_consume_token_bucket", consume)
    extension = QueryCostExtension()
    extension.execution_context = SimpleNamespace(
        pre_execution_errors=None, graphql_document=parse("{ id }"), context=context
    )

    await _validate(extension)

    assert consume.await_args.kwargs["key"] == "gql:token_bucket:ip:127.0.0.1"


@pytest.mark.asyncio
async def test_a_spent_minute_budget_is_explained(monkeypatch, empty_buckets):
    monkeypatch.setattr(
        extensions_module,
        "_increment_user_cost",
        AsyncMock(return_value=extensions_module._MAX_USER_COST_PER_MINUTE + 1),
    )

    with pytest.raises(GraphQLError) as refused:
        await _validate(_cost_check("{ id }", user=SimpleNamespace(id="u-1")))

    assert str(refused.value) == (
        "GraphQL rate limit exceeded. Budget: 1000 cost/min. "
        "Reduce query frequency or complexity and try again."
    )


_KNOWN = extensions_module._hash_query("{ known }")
_BROKEN = extensions_module._hash_query("{")
_LEGACY = "{ legacy }"
_PADDED = "  { padded }  "


@pytest.fixture
def production_manifest(tmp_path, monkeypatch):
    path = tmp_path / "manifest.json"
    path.write_text(
        json.dumps(
            {
                _KNOWN: "{ known }",
                _LEGACY: "legacy",
                _PADDED: "padded",
                _BROKEN: "{",
                extensions_module._hash_query("{ id }"): "{ id }",
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr(extensions_module, "_MANIFEST_PATH", path)
    monkeypatch.setattr(extensions_module, "_query_allowlist", None)
    monkeypatch.setattr("app.core.config.settings.environment", "production")


async def _persisted(query, extensions=None, document=None) -> SimpleNamespace:
    extension = PersistedQueryExtension()
    extension.execution_context = SimpleNamespace(
        query=query, extensions=extensions, graphql_document=document
    )
    async for _ in extension.on_validate():
        pass
    return extension.execution_context


def _apq(digest):
    return {"persistedQuery": {"sha256Hash": digest}}


@pytest.mark.parametrize("query", [_LEGACY, f"  {_LEGACY}\n", _PADDED])
@pytest.mark.asyncio
async def test_a_manifest_keyed_by_query_text_still_allows_it(
    query, production_manifest
):
    assert (await _persisted(query)).query == query


@pytest.mark.asyncio
async def test_a_hash_alone_is_resolved_but_never_replaces_a_document(
    production_manifest,
):
    resolved = await _persisted(None, _apq(_KNOWN))
    assert resolved.query == "{ known }"
    assert resolved.graphql_document is not None

    document = parse("{ parsed }")
    kept = await _persisted(None, _apq(_KNOWN), document)
    assert kept.graphql_document is document


@pytest.mark.asyncio
async def test_a_hash_beside_a_query_does_not_swap_the_query(production_manifest):
    extension = PersistedQueryExtension()
    extension.execution_context = SimpleNamespace(
        query="{ other }", extensions=_apq(_KNOWN), graphql_document=None
    )
    validation = extension.on_validate()
    await validation.__anext__()

    assert extension.execution_context.query == "{ other }"
    with pytest.raises(GraphQLError, match=r"^Query not found"):
        await validation.__anext__()


@pytest.mark.parametrize(
    "extensions",
    [["persistedQuery"], {"persistedQuery": "junk"}, _apq(0)],
    ids=["no-mapping", "no-entry", "falsy-hash"],
)
@pytest.mark.asyncio
async def test_junk_extensions_count_as_no_hash(extensions, production_manifest):
    assert (await _persisted("{ id }", extensions)).query == "{ id }"


@pytest.mark.parametrize("digest", [5, ["x"]], ids=["number", "list"])
@pytest.mark.asyncio
async def test_a_hash_of_the_wrong_type_never_authorizes(digest, production_manifest):
    with pytest.raises(GraphQLError, match=r"^Query not found"):
        await _persisted("{ id }", _apq(digest))


@pytest.mark.asyncio
async def test_an_unreadable_manifest_entry_is_noted(production_manifest):
    with captured_log_events(extensions_module) as events:
        context = await _persisted(None, _apq(_BROKEN))

    assert context.graphql_document is None
    (noted,) = [e for e in events if e["event"].startswith("APQ")]
    assert noted["event"] == "APQ query AST parse failed: %s"
    assert noted["log_level"] == "debug"
    assert "Syntax Error" in str(noted["positional_args"][0])
