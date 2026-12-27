"""Closure tests for websocket route authentication and cleanup paths."""

import asyncio
import json
from collections.abc import Iterator
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from sqlalchemy.exc import SQLAlchemyError
from starlette.websockets import WebSocketDisconnect

from app.api import websocket as websocket_api
from app.api.websocket import _get_websocket_audit_context, websocket_chat
from app.api.ws.connection_manager import ConnectionManager


def _user() -> SimpleNamespace:
    return SimpleNamespace(id=uuid4())


def _manager() -> MagicMock:
    manager = MagicMock()
    manager.connect = AsyncMock(return_value=True)
    manager.disconnect = AsyncMock()
    manager.broadcast_presence = AsyncMock()
    manager.check_rate_limit.return_value = True
    return manager


def test_websocket_audit_context_includes_path_and_client_host():
    websocket = MagicMock()
    websocket.url.path = "/ws/chat"
    websocket.client.host = "127.0.0.1"

    assert _get_websocket_audit_context(websocket) == {
        "ws_path": "/ws/chat",
        "ws_client": "127.0.0.1",
    }


@pytest.mark.asyncio
async def test_websocket_chat_closes_when_authentication_returns_no_user():
    websocket = AsyncMock()

    with patch(
        "app.api.ws.authenticator.authenticator.authenticate_upgrade",
        AsyncMock(return_value=(None, None, None)),
    ):
        await websocket_chat(websocket)

    websocket.close.assert_awaited_once_with(
        code=4001, reason="Authentication required"
    )


@pytest.mark.asyncio
async def test_websocket_chat_returns_when_connection_limit_rejects_user():
    websocket = AsyncMock()
    user = _user()
    manager = _manager()
    manager.connect.return_value = False

    with (
        patch(
            "app.api.ws.authenticator.authenticator.authenticate_upgrade",
            AsyncMock(return_value=(user, "jti", "subprotocol")),
        ),
        patch("app.api.websocket.manager", manager),
        patch(
            "app.api.websocket._resolve_user_from_ids",
            AsyncMock(return_value=(user, "jti")),
        ),
        patch("app.api.websocket.metrics.inc_ws_connections") as inc_connections,
        patch("app.api.websocket.metrics.dec_ws_connections") as dec_connections,
        patch(
            "app.api.websocket._update_last_seen", new=AsyncMock()
        ) as update_last_seen,
    ):
        await websocket_chat(websocket)

    websocket.receive_text.assert_not_awaited()
    manager.disconnect.assert_not_awaited()
    manager.broadcast_presence.assert_not_awaited()
    update_last_seen.assert_not_awaited()
    inc_connections.assert_not_called()
    dec_connections.assert_not_called()


@pytest.mark.asyncio
async def test_websocket_chat_dispatches_messages_and_handles_disconnect():
    websocket = AsyncMock()
    websocket.receive_text = AsyncMock(
        side_effect=["{}", WebSocketDisconnect(code=1000)]
    )
    user = _user()
    manager = _manager()
    last_seen = datetime.now(UTC)

    with (
        patch(
            "app.api.ws.authenticator.authenticator.authenticate_upgrade",
            AsyncMock(return_value=(user, "jti", "subprotocol")),
        ),
        patch("app.api.websocket.manager", manager),
        patch(
            "app.api.websocket._resolve_user_from_ids",
            AsyncMock(return_value=(user, "jti")),
        ),
        patch("app.api.websocket.metrics.inc_ws_connections"),
        patch("app.api.websocket.metrics.dec_ws_connections"),
        patch(
            "app.api.ws.dispatcher.MessageDispatcher",
            return_value=SimpleNamespace(dispatch=AsyncMock()),
        ) as dispatcher,
        patch("app.api.websocket._update_last_seen", AsyncMock(return_value=last_seen)),
    ):
        await websocket_chat(websocket)

    dispatcher.return_value.dispatch.assert_awaited_once_with(
        websocket, user, "jti", {}
    )
    manager.disconnect.assert_awaited_once_with(websocket)


@pytest.mark.asyncio
async def test_websocket_chat_allows_message_limit_with_json_overhead():
    """The content limit must not count the enclosing JSON frame."""
    websocket = AsyncMock()
    frame = json.dumps(
        {"type": "message", "payload": {"content": "x" * 32_768}},
        separators=(",", ":"),
    )
    assert len(frame) > 32_768
    websocket.receive_text = AsyncMock(
        side_effect=[frame, WebSocketDisconnect(code=1000)]
    )
    user = _user()
    manager = _manager()
    last_seen = datetime.now(UTC)

    with (
        patch(
            "app.api.ws.authenticator.authenticator.authenticate_upgrade",
            AsyncMock(return_value=(user, "jti", "subprotocol")),
        ),
        patch("app.api.websocket.manager", manager),
        patch(
            "app.api.websocket._resolve_user_from_ids",
            AsyncMock(return_value=(user, "jti")),
        ),
        patch("app.api.websocket.metrics.inc_ws_connections"),
        patch("app.api.websocket.metrics.dec_ws_connections"),
        patch(
            "app.api.ws.dispatcher.MessageDispatcher",
            return_value=SimpleNamespace(dispatch=AsyncMock()),
        ) as dispatcher,
        patch("app.api.websocket._update_last_seen", AsyncMock(return_value=last_seen)),
    ):
        await websocket_chat(websocket)

    dispatcher.return_value.dispatch.assert_awaited_once_with(
        websocket, user, "jti", json.loads(frame)
    )
    websocket.close.assert_not_awaited()


@pytest.mark.asyncio
async def test_websocket_chat_closes_when_message_content_exceeds_limit():
    websocket = AsyncMock()
    frame = json.dumps(
        {"type": "message", "payload": {"content": "x" * 32_769}},
        separators=(",", ":"),
    )
    websocket.receive_text = AsyncMock(side_effect=[frame])
    user = _user()
    manager = _manager()
    last_seen = datetime.now(UTC)

    with (
        patch(
            "app.api.ws.authenticator.authenticator.authenticate_upgrade",
            AsyncMock(return_value=(user, "jti", "subprotocol")),
        ),
        patch("app.api.websocket.manager", manager),
        patch(
            "app.api.websocket._resolve_user_from_ids",
            AsyncMock(return_value=(user, "jti")),
        ),
        patch("app.api.websocket.metrics.inc_ws_connections"),
        patch("app.api.websocket.metrics.dec_ws_connections"),
        patch(
            "app.api.ws.dispatcher.MessageDispatcher",
            return_value=SimpleNamespace(dispatch=AsyncMock()),
        ) as dispatcher,
        patch("app.api.websocket._update_last_seen", AsyncMock(return_value=last_seen)),
    ):
        await websocket_chat(websocket)

    websocket.close.assert_awaited_once_with(code=1009, reason="Payload too large")
    dispatcher.return_value.dispatch.assert_not_awaited()


@pytest.mark.asyncio
async def test_websocket_chat_rejects_non_object_json_without_dispatching():
    websocket = AsyncMock()
    websocket.receive_text = AsyncMock(
        side_effect=["[]", WebSocketDisconnect(code=1000)]
    )
    user = _user()
    manager = _manager()
    last_seen = datetime.now(UTC)

    with (
        patch(
            "app.api.ws.authenticator.authenticator.authenticate_upgrade",
            AsyncMock(return_value=(user, "jti", "subprotocol")),
        ),
        patch("app.api.websocket.manager", manager),
        patch(
            "app.api.websocket._resolve_user_from_ids",
            AsyncMock(return_value=(user, "jti")),
        ),
        patch("app.api.websocket.metrics.inc_ws_connections"),
        patch("app.api.websocket.metrics.dec_ws_connections"),
        patch(
            "app.api.ws.dispatcher.MessageDispatcher",
            return_value=SimpleNamespace(dispatch=AsyncMock()),
        ) as dispatcher,
        patch("app.api.websocket._update_last_seen", AsyncMock(return_value=last_seen)),
    ):
        await websocket_chat(websocket)

    websocket.send_json.assert_awaited_once_with(
        {"type": "error", "message": "Invalid JSON"}
    )
    dispatcher.return_value.dispatch.assert_not_awaited()


@pytest.mark.asyncio
async def test_websocket_chat_uses_fallback_timestamp_when_last_seen_update_fails():
    websocket = AsyncMock()
    websocket.receive_text = AsyncMock(side_effect=WebSocketDisconnect(code=1001))
    user = _user()
    manager = _manager()
    manager.is_online.return_value = False
    first_seen = datetime.now(UTC)
    update_last_seen = AsyncMock(side_effect=[first_seen, OSError("db offline")])
    started = datetime.now(UTC)

    with (
        patch(
            "app.api.ws.authenticator.authenticator.authenticate_upgrade",
            AsyncMock(return_value=(user, "jti", None)),
        ),
        patch("app.api.websocket.manager", manager),
        patch("app.api.websocket.metrics.inc_ws_connections") as inc_connections,
        patch("app.api.websocket.metrics.dec_ws_connections") as dec_connections,
        patch("app.api.websocket._update_last_seen", update_last_seen),
    ):
        await websocket_chat(websocket)

    completed = datetime.now(UTC)
    assert update_last_seen.await_count == 2
    assert manager.broadcast_presence.await_count == 2
    offline_presence = manager.broadcast_presence.await_args_list[-1]
    assert offline_presence.args[0] == user.id
    assert offline_presence.args[1] is False
    assert offline_presence.kwargs == {"source": "disconnect", "force": True}
    fallback_timestamp = offline_presence.args[2]
    assert isinstance(fallback_timestamp, datetime)
    assert fallback_timestamp.tzinfo is UTC
    assert started <= fallback_timestamp <= completed
    manager.disconnect.assert_awaited_once_with(websocket)
    inc_connections.assert_called_once_with(path="/ws/chat")
    dec_connections.assert_called_once_with(path="/ws/chat")


@pytest.fixture
def websocket_lifecycle() -> Iterator[SimpleNamespace]:
    """Keep registration real while isolating external lifecycle dependencies."""
    websocket = AsyncMock()
    websocket.app = SimpleNamespace(state=SimpleNamespace())
    websocket.receive_text = AsyncMock(side_effect=WebSocketDisconnect(code=1000))
    user = _user()
    manager = ConnectionManager()
    presence = AsyncMock(return_value=0)
    last_seen = datetime(2026, 10, 1, tzinfo=UTC)
    update_last_seen = AsyncMock(return_value=last_seen)

    with (
        patch(
            "app.api.ws.authenticator.authenticator.authenticate_upgrade",
            new=AsyncMock(return_value=(user, "session", None)),
        ),
        patch("app.api.websocket.manager", manager),
        patch.object(manager, "broadcast_presence", new=presence),
        patch("app.api.websocket._update_last_seen", new=update_last_seen),
        patch(
            "app.api.ws.dispatcher.MessageDispatcher",
            return_value=SimpleNamespace(dispatch=AsyncMock()),
        ),
        patch("app.api.websocket.metrics.inc_ws_connections") as inc_connections,
        patch("app.api.websocket.metrics.dec_ws_connections") as dec_connections,
    ):
        yield SimpleNamespace(
            websocket=websocket,
            user=user,
            manager=manager,
            presence=presence,
            last_seen=last_seen,
            update_last_seen=update_last_seen,
            inc_connections=inc_connections,
            dec_connections=dec_connections,
        )


def _assert_websocket_released(lifecycle: SimpleNamespace) -> None:
    assert not lifecycle.manager.is_online(lifecycle.user.id)
    assert not lifecycle.manager.active_connections
    assert not lifecycle.manager.connection_users
    assert not lifecycle.manager.rate_limiters
    lifecycle.inc_connections.assert_called_once_with(path="/ws/chat")
    lifecycle.dec_connections.assert_called_once_with(path="/ws/chat")


@pytest.mark.asyncio
async def test_websocket_chat_cleans_up_when_initial_last_seen_update_fails(
    websocket_lifecycle: SimpleNamespace,
) -> None:
    lifecycle = websocket_lifecycle
    failure = SQLAlchemyError("last-seen storage unavailable")
    lifecycle.update_last_seen.side_effect = [failure, lifecycle.last_seen]

    with pytest.raises(SQLAlchemyError) as raised:
        await websocket_chat(lifecycle.websocket)

    assert raised.value is failure
    _assert_websocket_released(lifecycle)
    lifecycle.websocket.receive_text.assert_not_awaited()
    lifecycle.presence.assert_awaited_once_with(
        lifecycle.user.id,
        False,
        lifecycle.last_seen,
        source="disconnect",
        force=True,
    )


@pytest.mark.asyncio
async def test_websocket_chat_cleans_up_when_online_presence_broadcast_fails(
    websocket_lifecycle: SimpleNamespace,
) -> None:
    lifecycle = websocket_lifecycle
    failure = RuntimeError("presence transport unavailable")
    lifecycle.presence.side_effect = [failure, 0]

    with pytest.raises(RuntimeError) as raised:
        await websocket_chat(lifecycle.websocket)

    assert raised.value is failure
    _assert_websocket_released(lifecycle)
    lifecycle.websocket.receive_text.assert_not_awaited()
    assert [call.args[1] for call in lifecycle.presence.await_args_list] == [
        True,
        False,
    ]
    assert lifecycle.presence.await_args.args[1] is False
    assert lifecycle.presence.await_args.kwargs == {
        "source": "disconnect",
        "force": True,
    }


@pytest.mark.asyncio
async def test_websocket_chat_uses_fallback_timestamp_when_cleanup_sqlalchemy_error(
    websocket_lifecycle: SimpleNamespace,
) -> None:
    lifecycle = websocket_lifecycle
    lifecycle.update_last_seen.side_effect = [
        lifecycle.last_seen,
        SQLAlchemyError("last-seen storage unavailable"),
    ]
    started = datetime.now(UTC)

    await websocket_chat(lifecycle.websocket)

    completed = datetime.now(UTC)
    _assert_websocket_released(lifecycle)
    assert [call.args[1] for call in lifecycle.presence.await_args_list] == [
        True,
        False,
    ]
    offline_presence = lifecycle.presence.await_args
    assert offline_presence.args[0] == lifecycle.user.id
    assert offline_presence.args[1] is False
    assert offline_presence.kwargs == {"source": "disconnect", "force": True}
    fallback_timestamp = offline_presence.args[2]
    assert isinstance(fallback_timestamp, datetime)
    assert fallback_timestamp.tzinfo is UTC
    assert started <= fallback_timestamp <= completed


@pytest.mark.asyncio
@pytest.mark.parametrize("phase", ["last_seen", "presence"])
async def test_websocket_chat_preserves_cancellation_during_startup(
    websocket_lifecycle: SimpleNamespace,
    phase: str,
) -> None:
    lifecycle = websocket_lifecycle
    cancellation = asyncio.CancelledError()
    if phase == "last_seen":
        lifecycle.update_last_seen.side_effect = [cancellation, lifecycle.last_seen]
        expected_presence_states = [False]
    else:
        lifecycle.presence.side_effect = [cancellation, 0]
        expected_presence_states = [True, False]

    with pytest.raises(asyncio.CancelledError) as raised:
        await websocket_chat(lifecycle.websocket)

    assert raised.value is cancellation
    _assert_websocket_released(lifecycle)
    lifecycle.websocket.receive_text.assert_not_awaited()
    assert [call.args[1] for call in lifecycle.presence.await_args_list] == (
        expected_presence_states
    )
    assert lifecycle.presence.await_args.args[1] is False


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure",
    [
        pytest.param(asyncio.CancelledError(), id="cancelled"),
        pytest.param(RuntimeError("unexpected cleanup failure"), id="unexpected"),
    ],
)
async def test_websocket_chat_balances_gauge_when_cleanup_is_interrupted(
    websocket_lifecycle: SimpleNamespace,
    failure: BaseException,
) -> None:
    lifecycle = websocket_lifecycle
    lifecycle.update_last_seen.side_effect = [lifecycle.last_seen, failure]

    with pytest.raises(type(failure)) as raised:
        await websocket_chat(lifecycle.websocket)

    assert raised.value is failure
    _assert_websocket_released(lifecycle)
    lifecycle.presence.assert_awaited_once_with(
        lifecycle.user.id,
        True,
        lifecycle.last_seen,
        source="connect",
        force=True,
    )


@pytest.mark.asyncio
async def test_websocket_chat_keeps_other_socket_online_after_cleanup_db_failure(
    websocket_lifecycle: SimpleNamespace,
) -> None:
    lifecycle = websocket_lifecycle
    other_socket = AsyncMock()
    assert await lifecycle.manager.connect(
        other_socket, lifecycle.user.id, session_jti="other-session"
    )
    lifecycle.update_last_seen.side_effect = [
        lifecycle.last_seen,
        SQLAlchemyError("last-seen storage unavailable"),
    ]

    try:
        await websocket_chat(lifecycle.websocket)

        assert lifecycle.manager.is_online(lifecycle.user.id)
        assert lifecycle.manager.active_connections == {
            lifecycle.user.id: {other_socket},
        }
        assert lifecycle.manager.connection_users == {
            other_socket: lifecycle.user.id,
        }
        assert set(lifecycle.manager.rate_limiters) == {other_socket}
        lifecycle.inc_connections.assert_called_once_with(path="/ws/chat")
        lifecycle.dec_connections.assert_called_once_with(path="/ws/chat")
        lifecycle.presence.assert_awaited_once_with(
            lifecycle.user.id,
            True,
            lifecycle.last_seen,
            source="connect",
            force=True,
        )
    finally:
        await lifecycle.manager.disconnect(other_socket)


@pytest.mark.asyncio
async def test_get_online_users_for_user_returns_online_chat_peer(
    db_session,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Online users reflect peers sharing a chat with the requesting user."""
    from collections.abc import AsyncIterator
    from contextlib import asynccontextmanager

    from app.api.websocket import _get_online_users_for_user
    from app.api.ws import presence
    from app.repositories.chat_repository import ChatRepository

    owner = await user_factory()
    peer = await user_factory()
    repo = ChatRepository(db_session)
    await repo.create_group(owner, "online-peer-check", [peer])
    await db_session.commit()

    @asynccontextmanager
    async def open_session() -> AsyncIterator[object]:
        yield db_session

    monkeypatch.setattr(presence, "async_session", open_session)
    manager = ConnectionManager()
    peer_socket = AsyncMock()
    assert await manager.connect(peer_socket, peer.id, session_jti="peer-session")
    monkeypatch.setattr("app.api.websocket.manager", manager)
    try:
        online = await _get_online_users_for_user(owner.id)
        assert online == [peer.id]
    finally:
        await manager.disconnect(peer_socket)


@pytest.mark.asyncio
async def test_receive_closes_revoked_session_at_exact_deadline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A revoked session reaching its exact deadline closes even on dropped frames."""
    from app.api.websocket import _receive_with_session_revalidation

    clock = {"now": 90.0}
    monkeypatch.setattr(asyncio.get_running_loop(), "time", lambda: clock["now"])
    websocket = AsyncMock()

    async def receive_text() -> str:
        clock["now"] = 100.0
        return "{}"

    websocket.receive_text = AsyncMock(side_effect=receive_text)
    manager = _manager()
    manager.check_rate_limit.return_value = False
    monkeypatch.setattr("app.api.websocket.manager", manager)
    monkeypatch.setattr(
        "app.api.websocket._resolve_user_from_ids",
        AsyncMock(return_value=(None, None)),
    )

    result = await _receive_with_session_revalidation(
        websocket, uuid4(), "revoked-session", 100.0
    )

    assert result is None
    websocket.close.assert_awaited_once_with(
        code=4001, reason="Session expired or revoked"
    )


@pytest.mark.asyncio
async def test_receive_advances_deadline_after_check_on_rate_limited_frame(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A deadline check refreshes the next check forward even when a frame is dropped."""
    from app.api.websocket import _receive_with_session_revalidation

    clock = {"now": 90.0}
    monkeypatch.setattr(asyncio.get_running_loop(), "time", lambda: clock["now"])
    user = _user()
    websocket = AsyncMock()

    async def receive_text() -> str:
        clock["now"] = 100.0
        return "{}"

    websocket.receive_text = AsyncMock(side_effect=receive_text)
    manager = _manager()
    manager.check_rate_limit.return_value = False
    monkeypatch.setattr("app.api.websocket.manager", manager)
    monkeypatch.setattr(
        "app.api.websocket._resolve_user_from_ids",
        AsyncMock(return_value=(user, "active-session")),
    )

    result = await _receive_with_session_revalidation(
        websocket, user.id, "active-session", 100.0
    )

    assert result == ("{}", None, 130.0)
    websocket.close.assert_not_awaited()


@pytest.mark.asyncio
async def test_receive_advances_deadline_on_admitted_frame(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An admitted frame schedules the next periodic check forward in time."""
    from app.api.websocket import _receive_with_session_revalidation

    clock = {"now": 95.0}
    monkeypatch.setattr(asyncio.get_running_loop(), "time", lambda: clock["now"])
    user = _user()
    websocket = AsyncMock()

    async def receive_text() -> str:
        clock["now"] = 100.0
        return "{}"

    websocket.receive_text = AsyncMock(side_effect=receive_text)
    manager = _manager()
    monkeypatch.setattr("app.api.websocket.manager", manager)
    monkeypatch.setattr(
        "app.api.websocket._resolve_user_from_ids",
        AsyncMock(return_value=(user, "active-session")),
    )

    result = await _receive_with_session_revalidation(
        websocket, user.id, "active-session", 200.0
    )

    assert result == ("{}", user, 130.0)
    websocket.close.assert_not_awaited()


@pytest.mark.asyncio
async def test_receive_idle_revalidation_uses_connection_session_jti(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Idle deadline checks look up the connection's own session identifier."""
    from collections.abc import AsyncIterator
    from contextlib import asynccontextmanager
    from datetime import timedelta

    from app.api.websocket import _receive_with_session_revalidation
    from app.api.ws import auth

    user = SimpleNamespace(id=uuid4(), is_active=True, mfa_epoch=0)
    session_jti = "active-idle-jti"
    stored_session = SimpleNamespace(
        user_id=user.id,
        revoked_at=None,
        expires_at=datetime.now(UTC) + timedelta(hours=1),
        mfa_epoch=0,
    )
    release = asyncio.Event()

    async def get_by_jti(jti: str | None) -> SimpleNamespace | None:
        if jti == session_jti:
            release.set()
            return stored_session
        return None

    @asynccontextmanager
    async def open_session() -> AsyncIterator[object]:
        yield object()

    monkeypatch.setattr(auth, "async_session", open_session)
    monkeypatch.setattr(
        auth,
        "get_revocation_redis_client",
        AsyncMock(return_value=SimpleNamespace(exists=AsyncMock(return_value=0))),
    )
    monkeypatch.setattr(
        auth,
        "UserRepository",
        lambda _session: SimpleNamespace(get=AsyncMock(return_value=user)),
    )
    monkeypatch.setattr(
        auth,
        "SessionRepository",
        lambda _session: SimpleNamespace(get_by_jti=get_by_jti),
    )
    manager = _manager()
    monkeypatch.setattr("app.api.websocket.manager", manager)

    websocket = AsyncMock()

    async def receive_text() -> str:
        await release.wait()
        return "{}"

    websocket.receive_text = AsyncMock(side_effect=receive_text)
    now = asyncio.get_running_loop().time()

    result = await _receive_with_session_revalidation(
        websocket, user.id, session_jti, now
    )

    assert result is not None
    assert result[0] == "{}"
    assert result[1] is user
    assert result[2] > now
    websocket.close.assert_not_awaited()


@pytest.mark.asyncio
async def test_receive_admits_frame_at_exact_byte_limit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A UTF-8 frame whose byte size matches the transport ceiling is admitted."""
    from app.api.websocket import _receive_with_session_revalidation
    from app.core.config.storage import CHAT_MAX_WEBSOCKET_FRAME_BYTES

    prefix = '{"type":"ping","p":"'
    suffix = '"}'
    pad_len = CHAT_MAX_WEBSOCKET_FRAME_BYTES - len(prefix) - len(suffix)
    frame = prefix + ("a" * pad_len) + suffix
    assert len(frame.encode("utf-8")) == CHAT_MAX_WEBSOCKET_FRAME_BYTES

    user = _user()
    websocket = AsyncMock()
    websocket.receive_text = AsyncMock(return_value=frame)
    manager = _manager()
    monkeypatch.setattr("app.api.websocket.manager", manager)
    monkeypatch.setattr(
        "app.api.websocket._resolve_user_from_ids",
        AsyncMock(return_value=(user, "active-session")),
    )
    now = asyncio.get_running_loop().time()

    result = await _receive_with_session_revalidation(
        websocket, user.id, "active-session", now + 30.0
    )

    assert result is not None
    assert result[0] == frame
    assert result[1] is user
    websocket.close.assert_not_awaited()


@pytest.mark.asyncio
async def test_receive_waits_for_pending_receive_cleanup_on_idle_revocation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Returning on idle revocation waits until the pending receive task finishes cleanup."""
    from app.api.websocket import _receive_with_session_revalidation

    cleaned_up = False
    websocket = AsyncMock()

    async def receive_text() -> str:
        nonlocal cleaned_up
        try:
            await asyncio.Event().wait()
            raise AssertionError("unreachable")
        finally:
            cleaned_up = True

    websocket.receive_text = AsyncMock(side_effect=receive_text)
    monkeypatch.setattr(
        "app.api.websocket._resolve_user_from_ids",
        AsyncMock(return_value=(None, None)),
    )
    now = asyncio.get_running_loop().time()

    result = await _receive_with_session_revalidation(
        websocket, uuid4(), "revoked-session", now
    )

    assert result is None
    assert cleaned_up is True
    websocket.close.assert_awaited_once_with(
        code=4001, reason="Session expired or revoked"
    )


@pytest.mark.asyncio
async def test_notify_new_message_includes_real_sender_presence(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """New-message broadcasts carry sender presence resolved from live state."""
    from collections.abc import AsyncIterator
    from contextlib import asynccontextmanager

    from app.api.websocket import notify_new_message
    from app.api.ws import connection_manager, presence
    from app.models.chat import Message
    from app.repositories import session_repository
    from app.services import presence_service

    sender_id = uuid4()
    chat_id = uuid4()
    excluded_user_id = uuid4()
    seen_at = datetime(2026, 12, 23, 10, 0, tzinfo=UTC)
    message = Message(
        id=uuid4(),
        sender_id=sender_id,
        chat_id=chat_id,
        content="presence payload check",
    )

    class _FakeSessionRepository:
        def __init__(self, _session: object) -> None:
            pass

        async def get_last_seen_map(
            self, user_ids: list[object]
        ) -> dict[object, datetime | None]:
            return {uid: seen_at for uid in user_ids if uid == sender_id}

    @asynccontextmanager
    async def open_session() -> AsyncIterator[object]:
        yield object()

    manager = ConnectionManager()
    sender_socket = AsyncMock()
    assert await manager.connect(sender_socket, sender_id, session_jti="sender-session")
    captured: list[tuple[object, dict[str, object], object]] = []

    async def capture_broadcast(
        target_chat_id: object,
        payload: dict[str, object],
        exclude_user_id: object = None,
    ) -> int:
        captured.append((target_chat_id, payload, exclude_user_id))
        return 1

    async def online_users(user_ids: set[object]) -> set[object]:
        return user_ids & {sender_id}

    monkeypatch.setattr(presence_service, "online_users", online_users)
    monkeypatch.setattr(presence, "async_session", open_session)
    monkeypatch.setattr(session_repository, "SessionRepository", _FakeSessionRepository)
    monkeypatch.setattr(connection_manager, "manager", manager)
    monkeypatch.setattr("app.api.websocket.manager", manager)
    monkeypatch.setattr(manager, "broadcast_to_chat", capture_broadcast)
    try:
        sent = await notify_new_message(message, exclude_user_id=excluded_user_id)
        assert sent == 1
        assert len(captured) == 1
        target_chat_id, payload, excluded = captured[0]
        assert target_chat_id == chat_id
        assert excluded == excluded_user_id
        assert payload["type"] == "new_message"
        assert payload["chat_id"] == chat_id
        serialized = payload["message"]
        assert isinstance(serialized, dict)
        assert serialized["id"] == message.id
        assert serialized["sender_presence"] == {
            "active": True,
            "last_seen_at": seen_at.isoformat(),
        }
    finally:
        await manager.disconnect(sender_socket)


@pytest.mark.parametrize(
    "payload",
    [
        {"type": "message", "content": "hi"},
        {"type": "message", "payload": {"content": "hi"}},
        {"type": "message", "payload": {"message": {"content": "hi"}}},
    ],
    ids=["top-level", "envelope", "nested-envelope"],
)
def test_message_content_is_found_in_every_wire_shape(payload) -> None:
    assert websocket_api._message_content_from_payload(payload) == (True, "hi")


async def test_online_users_come_from_the_callers_own_audience() -> None:
    caller, online, away = uuid4(), uuid4(), uuid4()
    with (
        patch(
            "app.api.ws.presence._get_presence_audience",
            AsyncMock(return_value=[online, away]),
        ) as audience,
        patch.object(
            websocket_api.manager, "is_online", side_effect=lambda uid: uid == online
        ),
    ):
        assert await websocket_api._get_online_users_for_user(caller) == [online]

    audience.assert_awaited_once_with(caller)
