"""Observable-behaviour mutation tests for ``app.services.ws_hub_client``."""

from __future__ import annotations

import hashlib
import hmac
import json
from types import SimpleNamespace

import pytest

from app.core import config as app_config
from app.core import nats_broker as app_nats_broker
from app.services import ws_hub_client
from app.services.ws_hub_client import (
    WsHubClient,
    invalidate_ws_hub_cache,
    publish_ws_hub_control,
)

_FIXTURE_SIGNING_KEY = "unit-test-hmac-key"
_FIXED_TIME_NS = 1_700_000_000_000_000_000


class _CounterStub:
    def __init__(self) -> None:
        self.count = 0

    def inc(self) -> None:
        self.count += 1


class _RecordingBroker:
    def __init__(self, *, fail_publish: bool = False, fail_core: bool = False) -> None:
        self.fail_publish = fail_publish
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
        if self.fail_publish:
            raise ConnectionError("broker unavailable")

    async def publish_core(
        self,
        subject: str,
        payload: dict[str, object],
        **kwargs: object,
    ) -> None:
        self.core_calls.append((subject, payload, kwargs))
        if self.fail_core:
            raise ConnectionError("core broker unavailable")


def _midpoint_uniform(low: float, high: float) -> float:
    return (low + high) / 2.0


def _install_client_env(
    monkeypatch: pytest.MonkeyPatch,
    broker: _RecordingBroker,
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
    monkeypatch.setattr(
        ws_hub_client,
        "asyncio",
        SimpleNamespace(sleep=_record_sleep),
    )
    monkeypatch.setattr(
        ws_hub_client,
        "random",
        SimpleNamespace(uniform=_midpoint_uniform),
    )
    monkeypatch.setattr(
        ws_hub_client,
        "time",
        SimpleNamespace(time_ns=lambda: _FIXED_TIME_NS),
    )
    return WsHubClient(), sleep_delays, counter


def _expected_signature(data: dict[str, object]) -> str:
    canonical = json.dumps(data, sort_keys=True, separators=(",", ":")).encode()
    return hmac.new(
        _FIXTURE_SIGNING_KEY.encode(),
        canonical,
        hashlib.sha256,
    ).hexdigest()


@pytest.mark.asyncio
async def test_invalidate_cache_retry_sleeps_once_with_bounded_jitter(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = _RecordingBroker(fail_publish=True)
    client, sleep_delays, counter = _install_client_env(monkeypatch, broker)

    await client.invalidate_cache("user-1", "room-1")

    assert len(broker.publish_calls) == 2
    assert len(sleep_delays) == 1
    assert sleep_delays[0] == pytest.approx(0.125)
    assert counter.count == 1


@pytest.mark.asyncio
async def test_publish_control_event_retry_sleeps_once_with_bounded_jitter(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = _RecordingBroker(fail_core=True)
    client, sleep_delays, counter = _install_client_env(monkeypatch, broker)

    await client.publish_control_event("user-1")

    assert len(broker.core_calls) == 2
    assert len(sleep_delays) == 1
    assert sleep_delays[0] == pytest.approx(0.125)
    assert counter.count == 1


@pytest.mark.asyncio
async def test_publish_control_event_includes_exact_timestamp_field(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = _RecordingBroker()
    client, sleep_delays, counter = _install_client_env(monkeypatch, broker)

    await client.publish_control_event("user-7")

    assert sleep_delays == []
    assert counter.count == 0
    assert len(broker.core_calls) == 1
    subject, payload, kwargs = broker.core_calls[0]
    assert subject == "ws_hub.control"
    assert kwargs == {"strict": True}
    expected_data: dict[str, object] = {
        "user_id": "user-7",
        "action": "disconnect",
        "reason": "access_revoked",
        "timestamp": _FIXED_TIME_NS,
    }
    assert payload == {
        "data": expected_data,
        "signature": _expected_signature(expected_data),
    }


@pytest.mark.asyncio
async def test_invalidate_ws_hub_cache_forwards_evict_room_alone(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = _RecordingBroker()
    _install_client_env(monkeypatch, broker)

    await invalidate_ws_hub_cache("user-1", "room-1", evict_room=True)

    assert len(broker.publish_calls) == 1
    subject, payload, kwargs = broker.publish_calls[0]
    assert subject == "cache.revoke"
    assert kwargs == {}
    expected_data: dict[str, object] = {
        "user_id": "user-1",
        "room_id": "room-1",
        "timestamp": _FIXED_TIME_NS,
        "evict_room": True,
    }
    assert payload == {
        "data": expected_data,
        "signature": _expected_signature(expected_data),
    }


@pytest.mark.asyncio
async def test_invalidate_ws_hub_cache_forwards_event_id_alone(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = _RecordingBroker()
    _install_client_env(monkeypatch, broker)

    await invalidate_ws_hub_cache("user-1", "room-1", event_id="evt-1")

    assert len(broker.publish_calls) == 1
    subject, payload, kwargs = broker.publish_calls[0]
    assert subject == "cache.invalidate"
    assert kwargs == {"msg_id": "evt-1"}
    expected_data: dict[str, object] = {
        "user_id": "user-1",
        "room_id": "room-1",
        "timestamp": _FIXED_TIME_NS,
    }
    assert payload == {
        "data": expected_data,
        "signature": _expected_signature(expected_data),
    }


@pytest.mark.asyncio
async def test_publish_ws_hub_control_uses_default_action_and_reason(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broker = _RecordingBroker()
    _install_client_env(monkeypatch, broker)

    await publish_ws_hub_control("user-9")

    assert len(broker.core_calls) == 1
    subject, payload, kwargs = broker.core_calls[0]
    assert subject == "ws_hub.control"
    assert kwargs == {"strict": True}
    expected_data: dict[str, object] = {
        "user_id": "user-9",
        "action": "disconnect",
        "reason": "access_revoked",
        "timestamp": _FIXED_TIME_NS,
    }
    assert payload == {
        "data": expected_data,
        "signature": _expected_signature(expected_data),
    }
