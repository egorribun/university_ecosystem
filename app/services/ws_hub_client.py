"""Publish ws-hub cache invalidations and control events through NATS.

The ws-hub caches auth checks for 60 seconds.
When a participant is removed from a chat the backend must explicitly invalidate
that entry so the user cannot continue sending WebSocket messages during the
remaining TTL window.

Usage example (in ChatService.remove_participant):
    await invalidate_ws_hub_cache(user_id=str(user_id), room_id=str(chat_id))
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import random
import threading
import time
import uuid
from typing import TYPE_CHECKING

from nats.errors import Error as NatsError
from prometheus_client import Counter

from app.core.logging import get_logger

if TYPE_CHECKING:
    from collections.abc import Sequence
    from datetime import datetime

logger = get_logger(__name__)

# Prometheus counter for failed NATS invalidation
# publishes.  Enables alerting when cache-invalidation failures spike — the
# ws-hub would otherwise silently serve stale auth data for up to 60s.
_INVALIDATION_FAILURES = Counter(
    "ws_hub_invalidation_failures_total",
    "Failed NATS cache invalidation publishes (after retry)",
)

_MAX_PUBLISH_ATTEMPTS = 2
_RETRY_BACKOFF_SECONDS = 0.1

# ws-hub runs exactly one consumer per subject. Pure authorization-cache
# invalidations are live-only; room revocations are replayed to a replica that
# starts within the revoked token's lifetime, so they need their own subject.
_INVALIDATION_SUBJECT = "cache.invalidate"
_REVOCATION_SUBJECT = "cache.revoke"


class WsHubClient:
    """Async client for ws-hub distributed cache invalidation via NATS.

    M-007 (audit 2026-03-10): Replaces the legacy HTTP-based invalidation with
    asynchronous NATS events. Cache and room-revocation events use JetStream;
    live session-control events use Core NATS without delivery acknowledgement
    or replay. Neither path calls the ws-hub internal HTTP API.
    """

    def __init__(self) -> None:
        from app.core.config import settings
        from app.core.nats_broker import broker

        self._broker = broker
        self._secret = settings.ws_hub_internal_secret

    async def invalidate_cache(
        self,
        user_id: str | uuid.UUID,
        room_id: str | uuid.UUID,
        *,
        evict_room: bool = False,
        event_id: str | None = None,
        raise_on_failure: bool = False,
    ) -> None:
        """Publish a signed invalidation event to NATS JetStream.

        Pure invalidations are published to 'cache.invalidate'; room membership
        revocations (evict_room) are published to 'cache.revoke'. The envelope and
        signature are identical on both subjects. The ws-hub verifies the signature
        using the shared InternalSecret. Durable membership-revocation callers may
        request room eviction and propagate a final publish failure back to the
        transactional outbox.

        One retry with 100ms backoff covers transient
        NATS hiccups.  On final failure a Prometheus counter is incremented and
        the error is logged at ERROR level (not WARNING) so it surfaces in
        error-rate dashboards.
        """
        payload_content = {
            "user_id": str(user_id),
            "room_id": str(room_id),
            # Replaced uuid.uuid1.time with
            # time.time_ns().  uuid1 leaks the host MAC address in its node
            # field; time_ns() provides equivalent nanosecond ordering without
            # the privacy risk or the overhead of MAC resolution.
            "timestamp": time.time_ns(),
        }
        if evict_room:
            payload_content["evict_room"] = True
        subject = _REVOCATION_SUBJECT if evict_room else _INVALIDATION_SUBJECT

        # Sign the payload to prevent unauthorized cache flushes.
        # Use deterministic JSON serialization for consistent signing.
        json_payload = json.dumps(
            payload_content, sort_keys=True, separators=(",", ":")
        )
        signature = hmac.new(
            self._secret.encode(),
            json_payload.encode(),
            hashlib.sha256,
        ).hexdigest()

        full_payload = {
            "data": payload_content,
            "signature": signature,
        }

        last_exc: Exception | None = None
        for attempt in range(_MAX_PUBLISH_ATTEMPTS):
            try:
                if event_id:
                    await self._broker.publish(subject, full_payload, msg_id=event_id)
                else:
                    await self._broker.publish(subject, full_payload)
                return
            except (NatsError, ConnectionError, TimeoutError, OSError) as exc:
                # Narrowed — NATS publish retry catches infra errors.
                last_exc = exc
                if attempt < _MAX_PUBLISH_ATTEMPTS - 1:
                    # Exponential backoff with jitter prevents
                    # thundering herd when NATS recovers after outage.
                    backoff = _RETRY_BACKOFF_SECONDS * (2**attempt)
                    jitter = random.uniform(0, backoff * 0.5)  # noqa: S311 — not security-sensitive  # nosec B311
                    await asyncio.sleep(backoff + jitter)

        # All attempts exhausted — record the failure for alerting.
        _INVALIDATION_FAILURES.inc()
        logger.error(
            "ws_hub_invalidation_failed",
            evict_room=evict_room,
            attempts=_MAX_PUBLISH_ATTEMPTS,
            error_type=type(last_exc).__name__,
        )
        if raise_on_failure and last_exc is not None:
            raise last_exc

    async def publish_control_event(
        self,
        user_id: str | uuid.UUID,
        action: str = "disconnect",
        reason: str = "access_revoked",
    ) -> None:
        """Publish a signed live control event to Core NATS subject 'ws_hub.control'.

        The ws-hub listens on 'ws_hub.control', verifies the signature using
        ws_hub_internal_secret, and disconnects all active WebSocket connections for user_id.
        This subject has no JetStream stream or PubAck responder. Success means
        the connected client accepted the publish, not delivery acknowledgement
        or replay durability; this remains a best-effort live disconnect.
        The lifespan owns connection/reconnection. Known transport failures
        are retried once and then counted; there is no application-level replay.
        The NATS client's in-memory buffering is not a durability guarantee.
        """
        payload_content = {
            "user_id": str(user_id),
            "action": action,
            "reason": reason,
            "timestamp": time.time_ns(),
        }

        json_payload = json.dumps(
            payload_content, sort_keys=True, separators=(",", ":")
        )
        signature = hmac.new(
            self._secret.encode(),
            json_payload.encode(),
            hashlib.sha256,
        ).hexdigest()

        full_payload = {
            "data": payload_content,
            "signature": signature,
        }

        last_exc: Exception | None = None
        for attempt in range(_MAX_PUBLISH_ATTEMPTS):
            try:
                await self._broker.publish_core(
                    "ws_hub.control", full_payload, strict=True
                )
                return
            except (NatsError, ConnectionError, TimeoutError, OSError) as exc:
                last_exc = exc
                if attempt < _MAX_PUBLISH_ATTEMPTS - 1:
                    backoff = _RETRY_BACKOFF_SECONDS * (2**attempt)
                    jitter = random.uniform(0, backoff * 0.5)  # noqa: S311 — not security-sensitive  # nosec B311
                    await asyncio.sleep(backoff + jitter)

        _INVALIDATION_FAILURES.inc()
        logger.error(
            "ws_hub_control_publish_failed",
            attempts=_MAX_PUBLISH_ATTEMPTS,
            error_type=type(last_exc).__name__,
        )

    async def publish_presence(
        self,
        user_id: uuid.UUID,
        active: bool,
        last_seen: datetime,
        audience: Sequence[uuid.UUID],
    ) -> None:
        """Publish one signed presence event to Core NATS 'ws_hub.presence'.

        Every ws-hub replica sends it to its connections of the audience. A lost
        event is corrected by the next read of the REST fields, so there is no
        retry; publish_core logs and counts a failure.
        """
        payload_content = {
            "user_id": str(user_id),
            "active": active,
            "last_seen": last_seen.isoformat(),
            "audience": [str(viewer) for viewer in audience],
        }
        json_payload = json.dumps(
            payload_content, sort_keys=True, separators=(",", ":")
        )
        signature = hmac.new(
            self._secret.encode(),
            json_payload.encode(),
            hashlib.sha256,
        ).hexdigest()
        await self._broker.publish_core(
            "ws_hub.presence", {"data": payload_content, "signature": signature}
        )


# Lazy singleton.  The previous code instantiated
# WsHubClient() at module import time, which triggered `settings` and `broker`
# resolution before the application lifespan had completed.  This caused
# AttributeError or stale config in test fixtures and CLI startup paths.
#
# Double-checked locking with threading.Lock.
# Under Python 3.13+ free-threading (PYTHON_GIL=0) the original check-then-set
# was racy — two threads could both see _client is None and construct two
# WsHubClient instances, leaking one NATS connection.  The fast path (no lock)
# avoids contention after initialization.
_client_lock = threading.Lock()
_client: WsHubClient | None = None


def _get_client() -> WsHubClient:
    global _client
    if _client is not None:  # fast path — no lock after init
        return _client
    with _client_lock:  # slow path — double-checked locking
        if _client is None:
            _client = WsHubClient()
        return _client


async def invalidate_ws_hub_cache(
    user_id: str | uuid.UUID,
    room_id: str | uuid.UUID,
    *,
    evict_room: bool = False,
    event_id: str | None = None,
    raise_on_failure: bool = False,
) -> None:
    """Module-level convenience wrapper around the shared WsHubClient."""
    client = _get_client()
    if not evict_room and event_id is None and not raise_on_failure:
        await client.invalidate_cache(user_id=user_id, room_id=room_id)
        return
    await client.invalidate_cache(
        user_id=user_id,
        room_id=room_id,
        evict_room=evict_room,
        event_id=event_id,
        raise_on_failure=raise_on_failure,
    )


async def publish_ws_hub_control(
    user_id: str | uuid.UUID,
    action: str = "disconnect",
    reason: str = "access_revoked",
) -> None:
    """Convenience function to publish a ws-hub control disconnect event."""
    await _get_client().publish_control_event(
        user_id=user_id, action=action, reason=reason
    )


async def publish_ws_hub_presence(
    user_id: uuid.UUID,
    active: bool,
    last_seen: datetime,
    audience: Sequence[uuid.UUID],
) -> None:
    """Convenience function to publish a ws-hub presence event."""
    await _get_client().publish_presence(user_id, active, last_seen, audience)
