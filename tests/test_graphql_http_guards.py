"""Persisted-query hashes and quota outages, seen by a GraphQL client over HTTP.

The backend does not mount the GraphQL router.  The tests mount it on their own
application with the real schema extensions, context and service container.
"""

from __future__ import annotations

import hashlib
import json
import socket
from collections.abc import AsyncIterator
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from redis.asyncio import Redis
from redis.asyncio.retry import Retry
from redis.backoff import NoBackoff
from redis.exceptions import (
    AuthenticationError,
    BusyLoadingError,
    ClusterDownError,
    MaxConnectionsError,
    RedisClusterException,
    RedisError,
    ResponseError,
)
from redis.exceptions import (
    ConnectionError as RedisConnectionError,
)
from redis.exceptions import (
    TimeoutError as RedisTimeoutError,
)

import app.graphql.extensions as extensions
from app.core.config import settings
from app.core.database import get_db
from app.deps.cache import MemoryCache
from tests.conftest import build_dishka_app
from tests.fixtures.auth.auth_fixtures import create_access_token
from tests.helpers.log_events import captured_log_events

_QUERY = "{ __typename }"
_HASH = hashlib.sha256(_QUERY.encode()).hexdigest()
_OTHER_HASH = hashlib.sha256(b"{ other }").hexdigest()
_NOT_ALLOWED = "Query not found in persisted query allowlist"
_NO_QUERY = "No GraphQL query found in the request"
_ANSWER = {"data": {"__typename": "Query"}}
_STORE_ADDRESS = "redis.internal:6379"
# Older manifests are keyed by the query text itself.
_TEXT_KEYED = "{ text: __typename }"
_UNPARSEABLE = "{"


def _persisted(value: Any) -> dict[str, Any]:
    return {"persistedQuery": value}


@pytest.fixture
def environment(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, mock_global_redis
) -> str:
    """Production with a manifest that allows one query."""
    manifest = tmp_path / "persisted_queries.json"
    entries = {
        _HASH: _QUERY,
        _TEXT_KEYED: "text",
        hashlib.sha256(_UNPARSEABLE.encode()).hexdigest(): _UNPARSEABLE,
    }
    manifest.write_text(json.dumps(entries), encoding="utf-8")
    monkeypatch.setattr(extensions, "_MANIFEST_PATH", manifest)
    monkeypatch.setattr(extensions, "_query_allowlist", None)
    monkeypatch.setattr(extensions, "_memory_token_buckets", {})
    monkeypatch.setattr(extensions, "_user_cost_memory", {})
    monkeypatch.setattr(settings, "environment", "production")

    # Session revocation has its own store, so it stays up in these tests.
    async def revocation_store() -> Any:
        return mock_global_redis

    monkeypatch.setattr(
        "app.services.auth.graphql_token_validator.get_revocation_redis_client",
        revocation_store,
    )
    return "production"


@pytest.fixture
async def client(environment, db_session) -> AsyncIterator[httpx.AsyncClient]:
    import strawberry
    from strawberry.fastapi import GraphQLRouter

    from app.graphql.queries import Query
    from app.graphql.schema import _build_schema_extensions, get_context

    schema = strawberry.Schema(query=Query, extensions=_build_schema_extensions())
    test_app = build_dishka_app(
        GraphQLRouter(schema, prefix="/graphql", context_getter=get_context)
    )

    async def use_test_session() -> AsyncIterator[Any]:
        yield db_session

    test_app.dependency_overrides[get_db] = use_test_session
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=test_app), base_url="http://testserver"
    ) as http:
        yield http


async def _post(
    client: httpx.AsyncClient, body: dict[str, Any], **headers: str
) -> httpx.Response:
    return await client.post("/graphql", json=body, headers=headers)


def _error_messages(response: httpx.Response) -> list[str]:
    return [error["message"] for error in response.json().get("errors", [])]


@pytest.mark.parametrize(
    "sent",
    [
        None,
        {"tracing": True},
        _persisted(None),
        _persisted({"version": 1, "sha256Hash": _HASH}),
    ],
)
async def test_an_allowed_query_is_answered(client, sent) -> None:
    response = await _post(client, {"query": _QUERY, "extensions": sent})

    assert (response.status_code, response.json()) == (200, _ANSWER)


@pytest.mark.parametrize("environment_name", ["production", "development"])
@pytest.mark.parametrize(
    "value",
    [
        {"version": 1, "sha256Hash": _OTHER_HASH},
        {"version": 1, "sha256Hash": _HASH.upper()},
        {"version": 1, "sha256Hash": _HASH[:-1]},
        {"version": 1, "sha256Hash": ""},
        {"version": 1, "sha256Hash": None},
        {"version": 1, "sha256Hash": 5},
        {"version": 1, "sha256Hash": [_HASH]},
        {"version": 1},
        {},
        _HASH,
        [_HASH],
        0,
    ],
)
async def test_a_hash_that_is_not_the_bodys_is_refused(
    client, monkeypatch, environment_name: str, value: Any
) -> None:
    monkeypatch.setattr(settings, "environment", environment_name)

    response = await _post(client, {"query": _QUERY, "extensions": _persisted(value)})

    assert response.status_code == 200
    assert response.json()["data"] is None
    assert _error_messages(response) == [_NOT_ALLOWED]


async def test_the_hash_is_checked_for_a_get_request_too(client) -> None:
    async def get(sha256: str) -> httpx.Response:
        sent = json.dumps(_persisted({"sha256Hash": sha256}))
        return await client.get(
            "/graphql", params={"query": _QUERY, "extensions": sent}
        )

    assert (await get(_HASH)).json() == _ANSWER
    assert _error_messages(await get(_OTHER_HASH)) == [_NOT_ALLOWED]


@pytest.mark.parametrize("environment_name", ["production", "development"])
@pytest.mark.parametrize("sha256", [_HASH, _OTHER_HASH, 7])
async def test_a_hash_without_a_query_is_refused_as_a_bad_request(
    client, monkeypatch, environment_name: str, sha256: Any
) -> None:
    monkeypatch.setattr(settings, "environment", environment_name)

    response = await _post(
        client, {"extensions": _persisted({"version": 1, "sha256Hash": sha256})}
    )

    assert (response.status_code, response.text) == (400, _NO_QUERY)


async def test_production_refuses_a_query_outside_the_manifest(client) -> None:
    other = "{ alias: __typename }"
    sent = _persisted({"sha256Hash": hashlib.sha256(other.encode()).hexdigest()})

    for body in ({"query": other}, {"query": other, "extensions": sent}):
        assert _error_messages(await _post(client, body)) == [_NOT_ALLOWED]


async def test_a_manifest_keyed_by_query_text_still_allows_it(client) -> None:
    for query in (_TEXT_KEYED, f"  {_TEXT_KEYED}\n"):
        response = await _post(client, {"query": query})

        assert response.json() == {"data": {"text": "Query"}}


async def test_a_listed_entry_that_does_not_parse_is_a_syntax_error(client) -> None:
    digest = hashlib.sha256(_UNPARSEABLE.encode()).hexdigest()
    sent = _persisted({"sha256Hash": digest})

    with_query = await _post(client, {"query": _UNPARSEABLE, "extensions": sent})
    hash_only = await _post(client, {"extensions": sent})

    [message] = _error_messages(with_query)
    assert message.startswith("Syntax Error")
    assert (hash_only.status_code, hash_only.text) == (400, _NO_QUERY)


async def test_development_answers_a_query_outside_the_manifest(
    client, monkeypatch
) -> None:
    monkeypatch.setattr(settings, "environment", "development")

    response = await _post(client, {"query": "{ alias: __typename }"})

    assert response.json() == {"data": {"alias": "Query"}}


class _FailingPipeline:
    def __init__(self, error: Exception) -> None:
        self._error = error

    def incrby(self, *_args: Any) -> None:
        return None

    def expire(self, *_args: Any) -> None:
        return None

    async def execute(self) -> list[Any]:
        raise self._error


class _FailingRedis:
    """A client whose server calls fail the way redis-py reports them."""

    def __init__(self, error: Exception) -> None:
        self._error = error

    async def eval(self, *_args: Any) -> Any:
        raise self._error

    def pipeline(self, **_kwargs: Any) -> _FailingPipeline:
        return _FailingPipeline(self._error)


def _use_client(monkeypatch: pytest.MonkeyPatch, redis: Any) -> None:
    async def get_client() -> Any:
        return redis

    monkeypatch.setattr("app.deps.cache.get_cache_client", get_client)


def _small_quota(monkeypatch: pytest.MonkeyPatch, *, per_user: bool) -> None:
    """Allow one query of cost 1; nothing comes back while the test runs."""
    monkeypatch.setattr(extensions, "time", SimpleNamespace(time=lambda: 6000.0))
    monkeypatch.setattr(extensions, "_TOKEN_BUCKET_REFILL_RATE", 0.0)
    if per_user:
        monkeypatch.setattr(extensions, "_MAX_USER_COST_PER_MINUTE", 1)
    else:
        monkeypatch.setattr(extensions, "_TOKEN_BUCKET_CAPACITY", 1)


async def _assert_local_quota(
    client: httpx.AsyncClient, *, per_user: bool, **headers: str
) -> None:
    with captured_log_events(extensions) as events:
        first = await _post(client, {"query": _QUERY}, **headers)
        second = await _post(client, {"query": _QUERY}, **headers)

    assert first.json() == _ANSWER
    assert second.json()["data"] is None
    [message] = _error_messages(second)
    assert message.startswith("GraphQL rate limit exceeded")
    for response in (first, second):
        assert "redis" not in response.text.lower()
        assert "6379" not in response.text
    fallbacks = [e for e in events if "falling back" in e["event"]]
    expected = ["GraphQL token bucket falling back to process-local token bucket"]
    if per_user:
        expected.append("GraphQL cost tracking falling back to per-process counter")
    for event in expected:
        assert {"event": event, "log_level": "warning", "extra": {"cost": 1}} in (
            fallbacks
        )
    assert {e["event"] for e in fallbacks} == set(expected)


async def _bearer(db_session, user) -> str:
    token, _session = await create_access_token(str(user.id), db_session)
    return f"Bearer {token}"


@pytest.mark.parametrize(
    "error_class",
    [
        RedisConnectionError,
        RedisTimeoutError,
        BusyLoadingError,
        MaxConnectionsError,
        AuthenticationError,
        ResponseError,
        ClusterDownError,
        RedisError,
        RedisClusterException,
        OSError,
    ],
)
@pytest.mark.parametrize("signed_in", [False, True])
async def test_the_local_quota_applies_when_redis_fails(
    client, monkeypatch, db_session, test_user, error_class, signed_in: bool
) -> None:
    headers = (
        {"authorization": await _bearer(db_session, test_user)} if signed_in else {}
    )
    _use_client(monkeypatch, _FailingRedis(error_class(_STORE_ADDRESS)))
    _small_quota(monkeypatch, per_user=signed_in)

    await _assert_local_quota(client, per_user=signed_in, **headers)


@pytest.mark.parametrize("signed_in", [False, True])
async def test_the_local_quota_applies_when_nothing_listens(
    client, monkeypatch, db_session, test_user, signed_in: bool
) -> None:
    headers = (
        {"authorization": await _bearer(db_session, test_user)} if signed_in else {}
    )
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    redis = Redis(host="127.0.0.1", port=port, retry=Retry(NoBackoff(), 0))
    _use_client(monkeypatch, redis)
    _small_quota(monkeypatch, per_user=signed_in)
    try:
        await _assert_local_quota(client, per_user=signed_in, **headers)
    finally:
        await redis.aclose()


async def test_the_local_quota_applies_without_a_redis_backend(
    client, monkeypatch
) -> None:
    monkeypatch.setattr("app.deps.cache._cache_backend", MemoryCache())
    _small_quota(monkeypatch, per_user=False)

    await _assert_local_quota(client, per_user=False)
