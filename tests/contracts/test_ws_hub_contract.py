"""Produce real signed wire messages for the Go hub test.

The shared artifacts contain the bytes passed to NATS by the backend's actual
WsHubClient and NatsTaskBroker. The Go contract job feeds those bytes to its
production cache-invalidation and presence handlers, including a tampered-message
control. The presence artifact also names what the hub's report has to match.
The transport itself is captured in memory; this is not a live NATS test.
"""

from __future__ import annotations

import asyncio
import json
import os
import secrets
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

USER_ID = "11111111-1111-1111-1111-111111111111"
ROOM_ID = "22222222-2222-2222-2222-222222222222"
VIEWER_ID = "33333333-3333-3333-3333-333333333333"
FIXTURE_NAME = "ws-hub-cache-invalidation.json"
PRESENCE_FIXTURE_NAME = "ws-hub-presence.json"


class CapturedCoreNats:
    is_connected = True

    def __init__(self) -> None:
        self.events: list[dict[str, str]] = []

    async def publish(
        self, subject: str, data: bytes, *, headers: dict[str, str]
    ) -> None:
        self.events.append({"subject": subject, "wire": data.decode("utf-8")})


class CapturedJetStream:
    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []

    async def publish(
        self, subject: str, data: bytes, *, headers: dict[str, str]
    ) -> None:
        self.events.append(
            {"subject": subject, "wire": data.decode("utf-8"), "headers": headers}
        )


def test_cache_invalidation_producer_writes_wire_fixture(pact_output_dir: Path) -> None:
    """Capture the production publisher and broker, not a hand-built message."""
    from app.core.nats_broker import NatsTaskBroker
    from app.services.ws_hub_client import WsHubClient

    # Per-run test-only key; it is shared only with this generated fixture and
    # never used by a running service or printed in test output.
    test_hmac_key = secrets.token_urlsafe(32)

    async def produce() -> list[dict[str, Any]]:
        jetstream = CapturedJetStream()
        broker = NatsTaskBroker()
        broker._js = jetstream
        client = WsHubClient.__new__(WsHubClient)
        client._broker = broker
        client._secret = test_hmac_key
        await client.invalidate_cache(USER_ID, ROOM_ID, event_id="contract-room")
        await client.invalidate_cache(USER_ID, "", event_id="contract-user-wide")
        await client.invalidate_cache(
            USER_ID, ROOM_ID, evict_room=True, event_id="contract-eviction"
        )
        return jetstream.events

    events = asyncio.run(produce())
    assert len(events) == 3
    # Room revocations (evict_room) travel on their own subject; the ws-hub
    # consumer for cache.invalidate never sees them.
    assert [event["subject"] for event in events] == [
        "cache.invalidate",
        "cache.invalidate",
        "cache.revoke",
    ]
    assert [event["headers"]["Nats-Msg-Id"] for event in events] == [
        "contract-room",
        "contract-user-wide",
        "contract-eviction",
    ]
    _write_private(
        pact_output_dir / FIXTURE_NAME,
        {"test_hmac_key": test_hmac_key, "events": events},
    )


def _write_private(destination: Path, content: dict[str, Any]) -> None:
    fd = os.open(destination, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as output:
        json.dump(content, output, indent=2)
        output.write("\n")
    if os.name == "posix":
        assert destination.stat().st_mode & 0o077 == 0


def test_presence_producer_writes_wire_fixture(pact_output_dir: Path) -> None:
    """The signed presence event, and the names both sides have to agree on."""
    from app.core.internal_access import PRESENCE_CALLBACK_PATH
    from app.core.nats_broker import NatsTaskBroker
    from app.schemas.presence import HubPresenceChange, HubPresenceReport
    from app.services.presence_service import PRESENCE_USER_KEY_PREFIX
    from app.services.ws_hub_client import WsHubClient

    test_hmac_key = secrets.token_urlsafe(32)

    async def produce() -> list[dict[str, str]]:
        connection = CapturedCoreNats()
        broker = NatsTaskBroker()
        broker._nc = connection
        client = WsHubClient.__new__(WsHubClient)
        client._broker = broker
        client._secret = test_hmac_key
        await client.publish_presence(
            uuid.UUID(USER_ID),
            True,
            datetime(2026, 12, 27, 18, 0, tzinfo=UTC),
            [uuid.UUID(VIEWER_ID)],
        )
        return connection.events

    events = asyncio.run(produce())
    assert [event["subject"] for event in events] == ["ws_hub.presence"]
    _write_private(
        pact_output_dir / PRESENCE_FIXTURE_NAME,
        {
            "test_hmac_key": test_hmac_key,
            "events": events,
            "report_path": PRESENCE_CALLBACK_PATH,
            "report_fields": sorted(HubPresenceReport.model_fields),
            "change_fields": sorted(HubPresenceChange.model_fields),
            "user_key_prefix": PRESENCE_USER_KEY_PREFIX,
        },
    )
