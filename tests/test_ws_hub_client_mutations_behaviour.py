"""Mutation-hardening behaviour tests for presence publishing in ws_hub_client."""

from __future__ import annotations

import hashlib
import hmac
import json
import uuid
from datetime import UTC, datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.core import config as app_config
from app.core import nats_broker as app_nats_broker
from app.core.nats_broker import NatsTaskBroker
from app.services import ws_hub_client
from app.services.ws_hub_client import WsHubClient, publish_ws_hub_presence

_FIXTURE_SIGNING_KEY = "unit-test-presence-Key"
_USER_ID = uuid.UUID("00000000-0000-4000-8000-000000000001")
_VIEWER_LOW = uuid.UUID("00000000-0000-4000-8000-000000000002")
_VIEWER_HIGH = uuid.UUID("00000000-0000-4000-8000-000000000009")
_LAST_SEEN_UTC = datetime(2026, 12, 27, 18, 4, 5, 123456, tzinfo=UTC)
_LAST_SEEN_OFFSET = datetime(
    2026,
    12,
    27,
    20,
    4,
    5,
    654321,
    tzinfo=timezone(timedelta(hours=2, minutes=30)),
)


class _CounterStub:
    def __init__(self) -> None:
        self.count = 0

    def inc(self) -> None:
        self.count += 1


class _RecordingBroker:
    def __init__(self, *, fail_core: bool = False) -> None:
        self.fail_core = fail_core
        self.publish_calls: list[tuple[str, dict[str, object], dict[str, object]]] = []
        self.core_calls: list[tuple[str, dict[str, object], dict[str, object]]] = []

    async def publish(
        self,
        subject: str,
        payload: dict[str, object],
        **kwargs: object,
    ) -> None:
        self.publish_calls.append((subject, payload, kwargs))

    async def publish_core(
        self,
        subject: str,
        payload: dict[str, object],
        **kwargs: object,
    ) -> None:
        self.core_calls.append((subject, payload, kwargs))
        if self.fail_core:
            raise ConnectionError("core broker unavailable")


def _install_env(
    monkeypatch: pytest.MonkeyPatch,
    broker: object,
) -> tuple[WsHubClient, list[float | None], _CounterStub]:
    sleep_delays: list[float | None] = []
    counter = _CounterStub()

    async def _record_sleep(delay: float | None) -> None:
        sleep_delays.append(delay)

    monkeypatch.setattr(ws_hub_client, "_client", None)
    monkeypatch.setattr(
        app_config,
        "settings",
        SimpleNamespace(ws_hub_internal_secret=_FIXTURE_SIGNING_KEY),
    )
    monkeypatch.setattr(app_nats_broker, "broker", broker)
    monkeypatch.setattr(ws_hub_client, "_INVALIDATION_FAILURES", counter)
    monkeypatch.setattr(ws_hub_client, "asyncio", SimpleNamespace(sleep=_record_sleep))
    return WsHubClient(), sleep_delays, counter


def _signed_envelope(wire: bytes) -> dict[str, object]:
    """Build the envelope and HMAC over compact, key-sorted JSON bytes."""
    return {
        "data": json.loads(wire),
        "signature": hmac.new(
            _FIXTURE_SIGNING_KEY.encode(), wire, hashlib.sha256
        ).hexdigest(),
    }


def _audience_wire(*, active: bool) -> bytes:
    state = b"true" if active else b"false"
    return (
        b'{"active":'
        + state
        + b',"audience":['
        + b'"00000000-0000-4000-8000-000000000009",'
        + b'"00000000-0000-4000-8000-000000000002"'
        + b'],"last_seen":"2026-12-27T18:04:05.123456+00:00",'
        + b'"user_id":"00000000-0000-4000-8000-000000000001"}'
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("active", [True, False])
async def test_publish_presence_signs_exact_compact_sorted_envelope(
    monkeypatch: pytest.MonkeyPatch,
    active: bool,
) -> None:
    broker = _RecordingBroker()
    client, sleep_delays, counter = _install_env(monkeypatch, broker)

    result = await client.publish_presence(
        _USER_ID, active, _LAST_SEEN_UTC, (_VIEWER_HIGH, _VIEWER_LOW)
    )

    assert result is None
    assert sleep_delays == []
    assert counter.count == 0
    assert broker.publish_calls == []
    assert broker.core_calls == [
        ("ws_hub.presence", _signed_envelope(_audience_wire(active=active)), {})
    ]


@pytest.mark.asyncio
async def test_publish_presence_accepts_empty_audience_and_non_utc_offset(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = _RecordingBroker()
    client, sleep_delays, counter = _install_env(monkeypatch, broker)
    wire = (
        b'{"active":false,"audience":[],'
        b'"last_seen":"2026-12-27T20:04:05.654321+02:30",'
        b'"user_id":"00000000-0000-4000-8000-000000000001"}'
    )

    result = await client.publish_presence(
        user_id=_USER_ID,
        active=False,
        last_seen=_LAST_SEEN_OFFSET,
        audience=(),
    )

    assert result is None
    assert sleep_delays == []
    assert counter.count == 0
    assert broker.publish_calls == []
    assert broker.core_calls == [("ws_hub.presence", _signed_envelope(wire), {})]


@pytest.mark.asyncio
async def test_publish_presence_does_not_retry_or_swallow_broker_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = _RecordingBroker(fail_core=True)
    client, sleep_delays, counter = _install_env(monkeypatch, broker)

    with pytest.raises(ConnectionError, match="core broker unavailable"):
        await client.publish_presence(_USER_ID, True, _LAST_SEEN_UTC, (_VIEWER_LOW,))

    assert len(broker.core_calls) == 1
    assert broker.publish_calls == []
    assert sleep_delays == []
    assert counter.count == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("has_connection", [False, True])
async def test_publish_presence_is_best_effort_on_disconnected_core_broker(
    monkeypatch: pytest.MonkeyPatch,
    has_connection: bool,
) -> None:
    broker = NatsTaskBroker()
    disconnected = SimpleNamespace(is_connected=False, publish=AsyncMock())
    broker._nc = disconnected if has_connection else None
    broker._js = SimpleNamespace(publish=AsyncMock())
    client, sleep_delays, counter = _install_env(monkeypatch, broker)

    result = await client.publish_presence(
        _USER_ID, True, _LAST_SEEN_UTC, (_VIEWER_LOW,)
    )

    assert result is None
    assert sleep_delays == []
    assert counter.count == 0
    disconnected.publish.assert_not_awaited()
    broker._js.publish.assert_not_awaited()


@pytest.mark.asyncio
async def test_publish_presence_sends_signed_json_over_real_core_broker(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = NatsTaskBroker()
    connection = SimpleNamespace(
        is_connected=True,
        publish=AsyncMock(),
        request=AsyncMock(side_effect=AssertionError("presence has no responder")),
    )
    broker._nc = connection
    broker._js = SimpleNamespace(
        publish=AsyncMock(side_effect=AssertionError("presence has no stream"))
    )
    client, _, _ = _install_env(monkeypatch, broker)

    await client.publish_presence(
        _USER_ID, True, _LAST_SEEN_UTC, (_VIEWER_HIGH, _VIEWER_LOW)
    )

    connection.publish.assert_awaited_once()
    call = connection.publish.await_args
    assert call is not None
    assert call.args[0] == "ws_hub.presence"
    assert json.loads(call.args[1]) == _signed_envelope(_audience_wire(active=True))
    assert "reply" not in call.kwargs
    connection.request.assert_not_awaited()
    broker._js.publish.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("active", [True, False])
async def test_publish_ws_hub_presence_forwards_arguments_via_shared_client(
    monkeypatch: pytest.MonkeyPatch,
    active: bool,
) -> None:
    broker = _RecordingBroker()
    _install_env(monkeypatch, broker)

    result = await publish_ws_hub_presence(
        _USER_ID, active, _LAST_SEEN_UTC, (_VIEWER_HIGH, _VIEWER_LOW)
    )

    assert result is None
    assert broker.publish_calls == []
    assert broker.core_calls == [
        ("ws_hub.presence", _signed_envelope(_audience_wire(active=active)), {})
    ]


@pytest.mark.asyncio
async def test_publish_ws_hub_presence_reuses_shared_client(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    first_broker = _RecordingBroker()
    second_broker = _RecordingBroker()
    _install_env(monkeypatch, first_broker)

    await publish_ws_hub_presence(
        _USER_ID, True, _LAST_SEEN_UTC, (_VIEWER_HIGH, _VIEWER_LOW)
    )
    monkeypatch.setattr(app_nats_broker, "broker", second_broker)
    await publish_ws_hub_presence(
        user_id=_USER_ID,
        active=False,
        last_seen=_LAST_SEEN_UTC,
        audience=(_VIEWER_HIGH, _VIEWER_LOW),
    )

    assert first_broker.core_calls == [
        ("ws_hub.presence", _signed_envelope(_audience_wire(active=True)), {}),
        ("ws_hub.presence", _signed_envelope(_audience_wire(active=False)), {}),
    ]
    assert second_broker.core_calls == []
