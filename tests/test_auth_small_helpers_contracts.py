"""Small helpers of sign-in sessions, revocation, passwords and cache versions."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from redis.exceptions import ConnectionError as RedisConnectionError

import app.auth.mfa.session_end as session_end
import app.auth.redis_session as redis_session
import app.auth.relationships as relationships
import app.auth.revocation as revocation
import app.auth.security as security
import app.core.cache_versioning as cache_versioning
from app.api.ws.serializers import _serialize_sender
from app.auth.fingerprint import SessionFingerprint
from app.deps.cache import TieredCache
from tests.helpers.log_events import captured_log_events
from tests.helpers.synthetic_credentials import make_test_password

pytestmark = pytest.mark.anyio


@pytest.mark.parametrize("with_profile", [True, False], ids=["profile", "dto"])
def test_message_sender_takes_the_name_from_the_profile(with_profile) -> None:
    identity = uuid.uuid4()
    sender = SimpleNamespace(
        id=identity,
        full_name="Row Name",
        avatar_url="row.png",
        is_active=True,
        profile=SimpleNamespace(full_name="Profile Name", avatar_url="face.png")
        if with_profile
        else None,
    )

    result = _serialize_sender(sender)

    expected = ("Profile Name", "face.png") if with_profile else ("Row Name", "row.png")
    assert result is not None
    assert (result["id"], result["is_active"]) == (identity, True)
    assert (result["full_name"], result["avatar_url"]) == expected
    assert _serialize_sender(None) is None


def test_fingerprint_is_stored_under_fixed_names() -> None:
    fingerprint = SessionFingerprint(
        user_agent="agent",
        accept_language="ru",
        ip_address="192.0.2.7",
        fingerprint_hash="digest",
    )

    assert fingerprint.to_dict() == {
        "user_agent": "agent",
        "accept_language": "ru",
        "ip_address": "192.0.2.7",
        "fingerprint_hash": "digest",
    }


NOW = datetime(2030, 1, 1, 12, tzinfo=UTC)


@pytest.mark.parametrize(
    ("expires_at", "over"),
    [
        (NOW - timedelta(seconds=1), True),
        (NOW, True),
        (NOW + timedelta(seconds=1), False),
        ((NOW + timedelta(seconds=1)).replace(tzinfo=None), False),
        ((NOW - timedelta(seconds=1)).replace(tzinfo=None), True),
        (NOW.astimezone(timezone(timedelta(hours=3))) - timedelta(seconds=1), True),
    ],
    ids=["past", "instant", "future", "naive-future", "naive-past", "other-zone"],
)
def test_session_is_over_from_its_expiry_instant(
    monkeypatch: pytest.MonkeyPatch, expires_at, over
) -> None:
    class _Frozen(datetime):
        @classmethod
        def now(cls, tz=None):
            return NOW

    monkeypatch.setattr(session_end, "datetime", _Frozen)
    session = SimpleNamespace(revoked_at=None, expires_at=expires_at)

    assert session_end._session_is_over(session) is over


@pytest.mark.parametrize(
    ("revoked", "stored", "valid"),
    [(False, "{}", True), (False, None, False), (True, "{}", False)],
    ids=["cached", "missing", "revoked"],
)
async def test_cached_session_is_valid_only_without_a_tombstone(
    revoked, stored, valid
) -> None:
    client = AsyncMock()
    client.exists.return_value = int(revoked)
    client.get.side_effect = lambda key: stored if key == "session:abc" else None
    backend = redis_session.RedisSessionBackend(client)

    assert await backend.is_session_valid("abc") is valid
    client.exists.assert_awaited_once_with("revoked:jti:abc")


async def test_revocation_is_announced_on_the_session_channel(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(redis_session, "revoke_with_tombstone", AsyncMock())
    client = AsyncMock()

    await redis_session.RedisSessionBackend(client).revoke_session("abc")

    client.publish.assert_awaited_once_with("session:revocations", "abc")


async def test_disabled_session_cache_warns_once_and_still_checks_revocation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = AsyncMock()
    client.exists.side_effect = lambda key: int(key == "revoked:jti:gone")
    monkeypatch.setattr(
        redis_session,
        "get_revocation_redis_client",
        AsyncMock(return_value=client),
    )
    monkeypatch.setattr(redis_session.NullSessionBackend, "_warned", False)
    backend = redis_session.NullSessionBackend()

    with captured_log_events(redis_session) as events:
        assert await backend.is_session_valid("live") is True
        assert await backend.is_session_valid("gone") is False

    assert events == [
        {
            "event": "Session caching disabled; validating durable Redis "
            "revocations. Database session validation remains required.",
            "log_level": "warning",
        }
    ]


async def test_cache_delete_failure_after_a_tombstone_is_reported() -> None:
    security_store, cache = AsyncMock(), AsyncMock()
    cache.delete.side_effect = RedisConnectionError("down")

    with captured_log_events(revocation) as events:
        await revocation.revoke_with_tombstone(
            cache,
            session_key="session:abc",
            jti="abc",
            expires_at=None,
            revocation_redis_client=security_store,
        )

    assert events == [
        {
            "event": "Failed to delete cached session after revocation",
            "log_level": "warning",
            "error_type": "ConnectionError",
        }
    ]
    security_store.set.assert_awaited_once()


def test_event_relationship_update_names_the_user() -> None:
    event_id, user_id = uuid.uuid4(), uuid.uuid4()

    update = relationships._update("touch", "creator", event_id, user_id)

    assert update.relationship.subject.object.object_id == str(user_id)
    assert update.relationship.resource.object_id == str(event_id)


async def test_password_check_answers_for_the_given_password() -> None:
    password = make_test_password()
    stored = security.get_password_hash(password)
    if not isinstance(stored, str):
        stored = await stored

    accepted, _ = await security.verify_and_update_password(password, stored)
    refused = await security.verify_and_update_password(password + "x", stored)

    assert accepted is True
    assert refused == (False, None)


@pytest.mark.parametrize("replaced", [True, False], ids=["replaced", "default"])
async def test_version_cache_client_source(
    monkeypatch: pytest.MonkeyPatch, replaced
) -> None:
    cache = SimpleNamespace(get_client=AsyncMock(return_value="own"))
    if replaced:
        monkeypatch.setattr(
            cache_versioning, "get_cache_client", AsyncMock(return_value="shared")
        )

    result = await cache_versioning._resolve_redis_client(cache)

    assert result == ("shared" if replaced else "own")


@pytest.mark.parametrize("enabled", [True, False], ids=["shared-on", "shared-off"])
def test_versions_live_in_the_shared_cache_level_when_it_is_on(enabled) -> None:
    local = SimpleNamespace(enabled=True)
    shared = SimpleNamespace(enabled=enabled)
    tiered = MagicMock(spec=TieredCache)
    tiered.l1, tiered.l2 = local, shared

    assert cache_versioning._shared_version_cache(tiered) is (
        shared if enabled else local
    )
