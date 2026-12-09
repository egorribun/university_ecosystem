"""Targeted branch/line coverage closure tests for the MVP audit."""

from __future__ import annotations

import sys
import time
import uuid
from datetime import UTC, datetime, timedelta
from io import StringIO
from types import SimpleNamespace
from typing import Any, cast
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import Response
from httpx import Response as HttpxResponse
from rich.console import Console
from starlette.requests import Request
from starlette.types import Message, Receive, Scope, Send

from tests.conftest import call_injected


@pytest.mark.asyncio
async def test_etag_cached_endpoint_evicts_expired_entry(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Cover app/api/deps/etag.py:205->206 when cached.stored_at exceeds ttl."""
    from app.api.deps import etag as etag_module
    from app.deps.cache import CacheEntry

    stale_entry = CacheEntry(
        etag="stale-etag",
        payload={"value": "stale"},
        stored_at=time.time() - 3600.0,
        ttl_seconds=60,
    )
    fresh_entry = CacheEntry(
        etag="fresh-etag",
        payload={"value": "fresh"},
        stored_at=time.time(),
        ttl_seconds=60,
    )
    fake_cache = SimpleNamespace(
        enabled=True,
        get=AsyncMock(return_value=stale_entry),
        set=AsyncMock(return_value=fresh_entry),
    )
    version_resolver = SimpleNamespace(get_version=AsyncMock(return_value="v1"))
    monkeypatch.setattr(etag_module, "get_cache", lambda: fake_cache)

    @etag_module.cached_endpoint(
        version_resolver,
        "test:etag:expired",
        max_cache_ttl_seconds=60,
    )
    async def endpoint(request: Request, response: Response) -> dict[str, str]:
        return {"value": "fresh"}

    scope: Scope = {
        "type": "http",
        "method": "GET",
        "path": "/api/v1/demo",
        "headers": [],
        "query_string": b"",
    }
    request = Request(scope)
    response = Response()

    result = await endpoint(request=request, response=response)

    assert isinstance(result, Response)
    assert result.body == b'{"value":"fresh"}'
    assert result.headers["ETag"] == '"fresh-etag"'
    fake_cache.get.assert_awaited_once()
    fake_cache.set.assert_awaited_once()


@pytest.mark.asyncio
async def test_check_schedule_notifications_covers_empty_and_partial_dedupe_branches() -> (
    None
):
    """Cover app/api/notifications.py branches 638, 659, 661, 666, 680, 682."""
    from app.api import notifications as api
    from app.schemas.schemas import NotificationsListOut

    user = SimpleNamespace(id=uuid.uuid4(), group_id=uuid.uuid4())
    request = SimpleNamespace(headers={})
    empty_list = NotificationsListOut(items=[], unread_count=0, has_more=False)

    # 1. No upcoming lessons (638 -> 729).
    db_empty = AsyncMock()
    res_empty = MagicMock()
    res_empty.scalars.return_value.all.return_value = []
    db_empty.execute = AsyncMock(return_value=res_empty)

    with patch.object(
        api, "_collect_notifications", AsyncMock(return_value=empty_list)
    ):
        out = await call_injected(
            api.check_schedule_and_generate,
            provides={"AsyncDatabaseSession": db_empty},
            request=request,
            response=Response(),
            lookahead_minutes=15,
            user=user,
        )
    assert out == empty_list
    db_empty.commit.assert_not_awaited()

    # 2. Lesson with empty title/tag/dedupe_key (659->661, 661->664, 666->685).
    lesson = SimpleNamespace(
        id=uuid.uuid4(),
        subject="Physics",
        start_time=datetime.now(UTC) + timedelta(minutes=5),
    )
    db_blank = AsyncMock()
    res_lessons = MagicMock()
    res_lessons.scalars.return_value.all.return_value = [lesson]
    db_blank.execute = AsyncMock(return_value=res_lessons)

    with (
        patch.object(api, "lock_notification_dedupe", AsyncMock()),
        patch.object(
            api,
            "build_schedule_reminder_message",
            return_value=("", "body", "", {}, {}, {}, ""),
        ),
        patch.object(api, "create_notifications_for_users", AsyncMock()) as create_mock,
        patch.object(api, "_collect_notifications", AsyncMock(return_value=empty_list)),
    ):
        await call_injected(
            api.check_schedule_and_generate,
            provides={"AsyncDatabaseSession": db_blank},
            request=request,
            response=Response(),
            lookahead_minutes=15,
            user=user,
        )
    create_mock.assert_awaited_once()
    db_blank.commit.assert_awaited_once()

    # 3. Existing notification rows with None key and None title (680->682, 682->679).
    db_partial = AsyncMock()
    res_existing = MagicMock()
    res_existing.all.return_value = [
        (None, "Other Title"),
        ("other-dedupe-key", None),
    ]
    db_partial.execute = AsyncMock(side_effect=[res_lessons, res_existing])

    with (
        patch.object(api, "lock_notification_dedupe", AsyncMock()),
        patch.object(
            api,
            "build_schedule_reminder_message",
            return_value=("Physics", "Starts soon", "tag-1", {}, {}, {}, "dedupe-1"),
        ),
        patch.object(
            api, "create_notifications_for_users", AsyncMock()
        ) as create_mock2,
        patch.object(api, "_collect_notifications", AsyncMock(return_value=empty_list)),
    ):
        await call_injected(
            api.check_schedule_and_generate,
            provides={"AsyncDatabaseSession": db_partial},
            request=request,
            response=Response(),
            lookahead_minutes=15,
            user=user,
        )
    create_mock2.assert_awaited_once()
    db_partial.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_spotify_callback_ignores_non_dict_profile_payload() -> None:
    """Cover app/api/spotify.py:567->579 when /v1/me returns non-dict JSON."""
    from app.api import spotify

    user = MagicMock()
    user.id = uuid.uuid4()
    user.spotify = SimpleNamespace(
        access_token="access-tok",
        refresh_token="refresh-tok",
        token_expires_at=None,
        is_connected=True,
        scope="",
        spotify_user_id=None,
        display_name=None,
    )
    request = MagicMock()
    request.headers.get.return_value = "en"
    db = AsyncMock()

    token_resp = HttpxResponse(
        200,
        json={
            "access_token": "new-tok",
            "refresh_token": "new-ref",
            "expires_in": 3600,
        },
    )
    me_resp = HttpxResponse(200, json=["unexpected-list-payload"])

    fake_http = SimpleNamespace(
        post=AsyncMock(return_value=token_resp),
        get=AsyncMock(return_value=me_resp),
    )
    breaker = MagicMock()
    breaker.__aenter__ = AsyncMock(return_value=None)
    breaker.__aexit__ = AsyncMock(return_value=None)
    fake_settings = MagicMock(
        spotify_client_id="cid",
        spotify_redirect_uri="http://localhost/callback",
        frontend_origin="http://frontend/",
    )

    with (
        patch.object(spotify, "settings", fake_settings),
        patch.object(spotify, "_consume_oauth_state", AsyncMock()),
        patch.object(spotify, "_spotify_circuit_breaker", breaker),
        patch.object(spotify, "_spotify_http_client", fake_http),
        patch.object(spotify, "_save_tokens", AsyncMock()),
    ):
        resp = await call_injected(
            spotify.spotify_callback,
            provides={"AsyncDatabaseSession": db},
            request=request,
            code="auth-code",
            state="signed-state",
            user=user,
        )

    assert resp.status_code == 302
    assert user.spotify.spotify_user_id is None
    assert user.spotify.display_name is None
    db.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_presence_pubsub_shutdown_handles_close_variants() -> None:
    """Cover app/api/ws/presence.py branches 176->exit and 178->exit."""
    from app.api.ws.presence import PresencePubSub

    pubsub = PresencePubSub()

    # Client with neither aclose nor close (176->exit).
    pubsub._redis = cast(Any, object())
    pubsub._owns_redis = True
    await pubsub.shutdown()
    assert pubsub._redis is None
    assert pubsub._owns_redis is False

    # Client with synchronous close() returning None (178->exit).
    sync_close = MagicMock(return_value=None)
    pubsub._redis = cast(Any, SimpleNamespace(close=sync_close))
    pubsub._owns_redis = True
    await pubsub.shutdown()
    sync_close.assert_called_once_with()
    assert pubsub._redis is None


@pytest.mark.asyncio
async def test_cli_infra_handles_redis_failure_and_storage_without_exists() -> None:
    """Cover app/cli/infra.py:60-61 and 84->88."""
    from app.cli.infra import check_infra
    from app.deps.cache import RedisCache

    output = StringIO()
    redis_cache = MagicMock(spec=RedisCache)
    redis_cache.get_client = AsyncMock(side_effect=RuntimeError("redis offline"))
    nats = SimpleNamespace(connect=AsyncMock(), close=AsyncMock())

    conn_ctx = MagicMock()
    conn_ctx.__aenter__ = AsyncMock(return_value=SimpleNamespace(execute=AsyncMock()))
    conn_ctx.__aexit__ = AsyncMock(return_value=None)
    fake_engine = SimpleNamespace(connect=MagicMock(return_value=conn_ctx))

    with (
        patch("app.cli.infra.engine", fake_engine),
        patch("app.cli.infra.get_cache", return_value=redis_cache),
        patch("app.cli.infra.get_nats_service", return_value=nats),
        patch("app.cli.infra.settings", SimpleNamespace(storage_backend="s3")),
        patch("app.services.storage.get_storage_backend", return_value=object()),
        patch(
            "app.cli.infra.console",
            Console(file=output, no_color=True, width=120),
        ),
    ):
        await check_infra()

    rendered = output.getvalue()
    assert "redis offline" in rendered
    assert "S3 Storage" in rendered
    assert "Backend: s3" in rendered


def test_init_database_skips_dispose_when_replaced_engine_lacks_sync_engine(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Cover app/core/database.py:654->651."""
    from app.core import database as db_module
    from app.core.config import settings as app_settings

    fake_new_engine = MagicMock()
    fake_new_engine.sync_engine = MagicMock()

    monkeypatch.setattr(db_module, "_engine", object())
    monkeypatch.setattr(db_module, "_read_replica_engine", None)
    monkeypatch.setattr(db_module, "_async_session", None)
    monkeypatch.setattr(db_module, "_read_session_factory", None)
    monkeypatch.setattr(
        db_module,
        "create_session_factory",
        MagicMock(return_value=(fake_new_engine, MagicMock(), None)),
    )
    monkeypatch.setattr(
        db_module, "async_sessionmaker", MagicMock(return_value=MagicMock())
    )
    monkeypatch.setattr("app.core.db.listeners.register_tenant_listeners", MagicMock())

    db_module.init_database(current_settings=app_settings)

    assert db_module._engine is fake_new_engine


def test_split_problem_detail_falls_back_when_message_missing() -> None:
    """Cover app/core/exceptions/handlers.py:159->161."""
    from app.core.exceptions.handlers import _split_problem_detail

    detail_with_code, ext_with_code = _split_problem_detail(
        {"error": "E_CONFLICT", "field": "email"},
        fallback="Default fallback",
    )
    assert detail_with_code == "E_CONFLICT"
    assert ext_with_code == {"field": "email", "code": "E_CONFLICT"}

    detail_without_code, ext_without_code = _split_problem_detail(
        {"field": "name"},
        fallback="Default fallback",
    )
    assert detail_without_code == "Default fallback"
    assert ext_without_code == {"field": "name"}


@pytest.mark.asyncio
async def test_ratelimit_middleware_logs_fallback_rejection_when_circuit_open(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Cover app/core/ratelimit/middleware.py:112->113 (Tier 0)."""
    from app.core.ratelimit import middleware as rl_mw

    async def ok_app(scope: Scope, receive: Receive, send: Send) -> None:
        resp = Response(status_code=200)
        await resp(scope, receive, send)

    mw = rl_mw.RateLimitMiddleware(
        ok_app,
        redis_url="redis://localhost:6379/0",
        limit=2,
        window_seconds=60,
        storage_backend="redis",
    )
    fake_cb = SimpleNamespace(
        state=SimpleNamespace(name="OPEN"),
        admit_request=lambda: SimpleNamespace(allowed=False),
    )
    monkeypatch.setattr(rl_mw, "get_circuit_breaker", lambda: fake_cb)

    async def _send_request() -> int:
        status_codes: list[int] = []

        async def receive() -> Message:
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(message: Message) -> None:
            if message.get("type") == "http.response.start":
                status_codes.append(int(message["status"]))

        scope: Scope = {
            "type": "http",
            "method": "GET",
            "path": "/api/v1/demo",
            "headers": [],
            "query_string": b"",
            "client": ("127.0.0.1", 12345),
        }
        await mw(scope, receive, send)
        return status_codes[0]

    # limit=2 -> fallback_limit=max(2 // 2, 1)=1: 1st passes, 2nd triggers 429 + line 113.
    assert await _send_request() == 200
    assert await _send_request() == 429


@pytest.mark.asyncio
async def test_graphql_events_skips_count_when_total_count_not_selected() -> None:
    """Cover app/graphql/queries.py:275->282."""
    from app.graphql.queries import Query

    session = AsyncMock()
    rows_result = MagicMock()
    rows_result.scalars.return_value.all.return_value = []
    session.execute = AsyncMock(return_value=rows_result)

    selection = SimpleNamespace(
        selections=[SimpleNamespace(name="items", selections=[])]
    )
    info = SimpleNamespace(
        context=SimpleNamespace(session=session),
        selected_fields=[selection],
    )

    connection = await Query().events(
        cast(Any, info),
        limit=10,
        active_only=True,
    )

    assert connection.items == []
    assert connection.page_info.total_count == 0
    assert session.execute.await_count == 1


@pytest.mark.asyncio
async def test_redis_session_update_last_seen_skips_hset_when_key_missing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Cover app/services/auth/redis_session.py:158->exit (Tier 0)."""
    from app.services.auth import redis_session as rs_module

    fake_client = SimpleNamespace(
        exists=AsyncMock(return_value=0),
        hset=AsyncMock(),
    )
    monkeypatch.setattr(
        rs_module, "_get_shared_client", AsyncMock(return_value=fake_client)
    )

    svc = rs_module.RedisSessionService(redis_url="redis://localhost:6379/0")
    await svc.update_last_seen("missing-jti")

    fake_client.exists.assert_awaited_once_with("session:v2:missing-jti")
    fake_client.hset.assert_not_awaited()


@pytest.mark.asyncio
async def test_export_access_logs_stream_terminates_when_max_rows_zero() -> None:
    """Cover app/services/data_access.py:170->exit."""
    from app.services.data_access import export_access_logs_stream

    db = AsyncMock()
    chunks = [chunk async for chunk in export_access_logs_stream(db, max_rows=0)]

    assert len(chunks) == 1
    assert chunks[0].startswith("created_at,actor_user_id,")
    db.execute.assert_not_awaited()


@pytest.mark.asyncio
async def test_set_user_topics_upsert_handles_missing_identity_map() -> None:
    """Cover app/services/push_topics.py:255->260."""
    from app.services.push_topics import upsert_user_topics

    fake_db = SimpleNamespace(
        get_bind=lambda: SimpleNamespace(dialect=SimpleNamespace(name="sqlite")),
        execute=AsyncMock(),
        sync_session=None,
    )

    topics = await upsert_user_topics(
        cast(Any, fake_db),
        user_id=uuid.uuid4(),
        topics=["news"],
    )

    assert topics == ["news.published"]
    fake_db.execute.assert_awaited_once()


def test_detect_mime_type_falls_back_when_libmagic_init_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Cover app/utils/files.py:174-176 without modifying Semgrep companion."""
    from app.utils import files as files_module

    monkeypatch.setattr(
        files_module, "_magic_mime_detector", files_module._MAGIC_NOT_INITIALIZED
    )
    monkeypatch.setattr(files_module, "_magic_module", None)
    monkeypatch.setitem(
        sys.modules,
        "magic",
        SimpleNamespace(Magic=MagicMock(side_effect=OSError("libmagic unavailable"))),
    )

    detected = files_module.detect_mime_type(b"\x89PNG\r\n\x1a\n" + b"\x00" * 16)

    assert detected == "image/png"
    assert files_module._magic_mime_detector is None
