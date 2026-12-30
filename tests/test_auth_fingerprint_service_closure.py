"""Branch closure tests for AuthFingerprintService orchestration."""

import os
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException, Request

from app.auth.fingerprint import (
    SessionFingerprint,
    SuspiciousActivityDetector,
    _compute_fingerprint_hash,
    extract_fingerprint,
)
from app.core.localization import translate
from app.services.auth.fingerprint_service import AuthFingerprintService


def _context(fingerprint_hash: str):
    request = MagicMock()
    user = SimpleNamespace(id="user-id")
    session = SimpleNamespace(
        id="session-id",
        jti="jti",
        fingerprint_hash=fingerprint_hash,
        user_agent="UA",
        accept_language="en",
        ip_address="127.0.0.1",
        revoked_at=None,
        expires_at=datetime.now(UTC) + timedelta(hours=1),
    )
    db = MagicMock()
    db.commit = AsyncMock()
    db.execute = AsyncMock()
    return AuthFingerprintService(request, "en"), user, session, db


def _fingerprint(value: str, *, user_agent: str = "UA") -> SessionFingerprint:
    return SessionFingerprint(
        user_agent=user_agent,
        accept_language="en",
        ip_address="127.0.0.1",
        fingerprint_hash=value,
    )


@pytest.mark.asyncio
async def test_validate_fingerprint_returns_when_session_has_no_hash():
    service, user, session, db = _context("")

    await service.validate_fingerprint(
        user, session, db, SimpleNamespace(revoke_session=AsyncMock())
    )

    db.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_validate_fingerprint_ignores_matching_hash():
    service, user, session, db = _context("same")
    with (
        patch(
            "app.services.auth.fingerprint_service.extract_fingerprint",
            return_value=_fingerprint("same"),
        ) as extract,
        patch(
            "app.services.auth.fingerprint_service.get_suspicious_activity_detector"
        ) as detector,
    ):
        await service.validate_fingerprint(
            user, session, db, SimpleNamespace(revoke_session=AsyncMock())
        )

    extract.assert_called_once_with(service.request)
    detector.assert_not_called()


@pytest.mark.asyncio
async def test_validate_fingerprint_accepts_matching_hash_without_stored_user_agent():
    service, user, session, db = _context("same")
    session.user_agent = ""
    with (
        patch(
            "app.services.auth.fingerprint_service.extract_fingerprint",
            return_value=_fingerprint("same", user_agent="new-agent"),
        ),
        patch(
            "app.services.auth.fingerprint_service.get_suspicious_activity_detector"
        ) as detector,
    ):
        await service.validate_fingerprint(
            user, session, db, SimpleNamespace(revoke_session=AsyncMock())
        )

    detector.assert_not_called()
    db.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_validate_fingerprint_accepts_legacy_language_variant_hash():
    legacy_hash = _compute_fingerprint_hash("UA", "en-US,en;q=0.9")
    normalized_hash = _compute_fingerprint_hash("UA", "en")
    service, user, session, db = _context(legacy_hash)
    session.accept_language = "en-US,en;q=0.9"
    with (
        patch(
            "app.services.auth.fingerprint_service.extract_fingerprint",
            return_value=_fingerprint(normalized_hash),
        ),
        patch(
            "app.services.auth.fingerprint_service.get_suspicious_activity_detector"
        ) as detector,
    ):
        await service.validate_fingerprint(
            user, session, db, SimpleNamespace(revoke_session=AsyncMock())
        )

    detector.assert_not_called()
    db.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_validate_fingerprint_does_not_revoke_for_language_only_change():
    service, user, session, db = _context(_compute_fingerprint_hash("UA", ""))
    session.accept_language = ""
    current_hash = _compute_fingerprint_hash("UA", "ru")
    with (
        patch(
            "app.services.auth.fingerprint_service.extract_fingerprint",
            return_value=SessionFingerprint(
                user_agent="UA",
                accept_language="ru",
                ip_address="127.0.0.1",
                fingerprint_hash=current_hash,
            ),
        ),
        patch(
            "app.services.auth.fingerprint_service.get_suspicious_activity_detector"
        ) as detector,
    ):
        await service.validate_fingerprint(
            user, session, db, SimpleNamespace(revoke_session=AsyncMock())
        )

    detector.assert_not_called()
    db.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_validate_fingerprint_ignores_mismatch_without_detector_event():
    service, user, session, db = _context("stored")
    detector = MagicMock()
    detector.check_fingerprint_mismatch.return_value = None
    with (
        patch(
            "app.services.auth.fingerprint_service.extract_fingerprint",
            return_value=_fingerprint("current", user_agent="UA2"),
        ),
        patch(
            "app.services.auth.fingerprint_service.get_suspicious_activity_detector",
            return_value=detector,
        ),
    ):
        await service.validate_fingerprint(
            user, session, db, SimpleNamespace(revoke_session=AsyncMock())
        )

    db.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_validate_fingerprint_skips_revocation_in_development():
    service, user, session, db = _context("stored")
    session.accept_language = "en-US"
    event = SimpleNamespace(to_log_record=lambda: {})
    detector = MagicMock()
    detector.check_fingerprint_mismatch.return_value = event
    with (
        patch.dict(os.environ, {"ENVIRONMENT": "development"}),
        patch(
            "app.services.auth.fingerprint_service.extract_fingerprint",
            return_value=_fingerprint("current", user_agent="UA2"),
        ),
        patch(
            "app.services.auth.fingerprint_service.get_suspicious_activity_detector",
            return_value=detector,
        ),
        patch("app.services.auth.fingerprint_service.raise_forbidden") as forbidden,
        patch("app.services.auth.fingerprint_service.logger.warning") as warning,
    ):
        await service.validate_fingerprint(
            user, session, db, SimpleNamespace(revoke_session=AsyncMock())
        )

    db.commit.assert_not_awaited()
    forbidden.assert_not_called()

    warning.assert_called_once_with(
        "Session fingerprint mismatch detected",
        accept_language_changed=True,
        stored_ua_len=2,
        current_ua_len=3,
        extra={},
    )


@pytest.mark.asyncio
async def test_validate_fingerprint_revokes_in_production_and_forgets_devices():
    service, user, session, db = _context("stored")
    event = SimpleNamespace(to_log_record=lambda: {})
    detector = MagicMock()
    detector.check_fingerprint_mismatch.return_value = event
    with (
        patch.dict(os.environ, {"ENVIRONMENT": "production"}),
        patch(
            "app.services.auth.fingerprint_service.extract_fingerprint",
            return_value=_fingerprint("current", user_agent="UA2"),
        ),
        patch(
            "app.services.auth.fingerprint_service.get_suspicious_activity_detector",
            return_value=detector,
        ),
        patch("app.services.auth.fingerprint_service.raise_forbidden") as forbidden,
    ):
        await service.validate_fingerprint(
            user, session, db, SimpleNamespace(revoke_session=AsyncMock())
        )

    assert session.revoked_at is not None
    # A revoked session retires every known device of the account (ADR-063).
    forgotten = db.execute.await_args.args[0]
    assert forgotten.table.name == "known_login_devices"
    assert list(forgotten.compile().params.values()) == ["user-id"]
    assert session.revoked_at.utcoffset() == timedelta(0)
    db.commit.assert_awaited_once()
    forbidden.assert_called_once()


@pytest.mark.asyncio
async def test_validate_fingerprint_revokes_and_notifies_redis():
    service, user, session, db = _context("stored")
    event = SimpleNamespace(to_log_record=lambda: {})
    detector = MagicMock()
    detector.check_fingerprint_mismatch.return_value = event
    order: list[str] = []

    async def _commit() -> None:
        order.append("database")

    async def _revoke(*_args, **_kwargs) -> None:
        order.append("redis")

    db.commit.side_effect = _commit
    redis = MagicMock()
    redis.revoke_session = AsyncMock(side_effect=_revoke)
    with (
        patch.dict(os.environ, {"ENVIRONMENT": "production"}),
        patch(
            "app.services.auth.fingerprint_service.extract_fingerprint",
            return_value=_fingerprint("current", user_agent="UA2"),
        ),
        patch(
            "app.services.auth.fingerprint_service.get_suspicious_activity_detector",
            return_value=detector,
        ),
        patch("app.services.auth.fingerprint_service.raise_forbidden"),
    ):
        await service.validate_fingerprint(user, session, db, redis)

    redis.revoke_session.assert_awaited_once_with("jti", expires_at=session.expires_at)
    assert order == ["redis", "database"]


@pytest.mark.asyncio
async def test_validate_fingerprint_propagates_redis_failure():
    service, user, session, db = _context("stored")
    event = SimpleNamespace(to_log_record=lambda: {})
    detector = MagicMock()
    detector.check_fingerprint_mismatch.return_value = event
    redis = MagicMock()
    redis.revoke_session = AsyncMock(side_effect=ConnectionError("offline"))
    db.rollback = AsyncMock()
    with (
        patch.dict(os.environ, {"ENVIRONMENT": "production"}),
        patch(
            "app.services.auth.fingerprint_service.extract_fingerprint",
            return_value=_fingerprint("current", user_agent="UA2"),
        ),
        patch(
            "app.services.auth.fingerprint_service.get_suspicious_activity_detector",
            return_value=detector,
        ),
        patch("app.services.auth.fingerprint_service.raise_forbidden"),
    ):
        with pytest.raises(ConnectionError, match="offline"):
            await service.validate_fingerprint(user, session, db, redis)

    db.commit.assert_not_awaited()
    db.rollback.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("stored_agent", "current_agent"),
    [
        (b"Browser/1 (caf\xe9)", b"Browser/1 (caf\xe9)"),
        (b"Browser/1 (caf\xe9)", b"Browser/1 (caf\xe8)"),
        (b"Browser/1 (caf\xe9)", b"Browser/1 (cafe)"),
        (b"Browser/1 (cafe)", b"Browser/1 (caf\xe9)"),
    ],
)
async def test_validate_fingerprint_handles_non_ascii_header_bytes(
    stored_agent, current_agent, monkeypatch
):
    def request(agent, language):
        return Request(
            {
                "type": "http",
                "headers": [
                    (b"user-agent", agent),
                    (b"accept-language", language),
                ],
                "client": ("127.0.0.1", 1234),
            }
        )

    stored = extract_fingerprint(request(stored_agent, b"en"))
    service, user, session, db = _context(stored.fingerprint_hash)
    session.user_agent = stored.user_agent
    service.request = request(current_agent, b"ru")
    current = extract_fingerprint(service.request)
    assert stored.user_agent == stored_agent.decode("latin-1")
    assert current.user_agent == current_agent.decode("latin-1")
    detector, recorded = _recording_detector()
    monkeypatch.setattr(
        "app.services.auth.fingerprint_service.get_suspicious_activity_detector",
        lambda: detector,
    )
    monkeypatch.setenv("ENVIRONMENT", "production")
    redis = SimpleNamespace(revoke_session=AsyncMock())

    if stored_agent == current_agent:
        await service.validate_fingerprint(user, session, db, redis)
        assert session.revoked_at is None
        db.commit.assert_not_awaited()
        redis.revoke_session.assert_not_awaited()
        assert recorded == []
    else:
        with pytest.raises(HTTPException) as caught:
            await service.validate_fingerprint(user, session, db, redis)
        assert caught.value.status_code == 403
        assert session.revoked_at is not None
        redis.revoke_session.assert_awaited_once_with(
            session.jti, expires_at=session.expires_at
        )
        db.commit.assert_awaited_once()
        events = recorded
        assert len(events) == 1
        assert "user_agent" in events[0].details["mismatched_fields"]


def _recording_detector() -> tuple[SuspiciousActivityDetector, list]:
    """A real detector that also keeps the events it returns."""
    detector = SuspiciousActivityDetector()
    recorded: list = []
    check = detector.check_fingerprint_mismatch

    def record(*args, **kwargs):
        event = check(*args, **kwargs)
        if event is not None:
            recorded.append(event)
        return event

    detector.check_fingerprint_mismatch = record
    return detector, recorded


def _request(headers: dict[str, str]) -> Request:
    return Request(
        {
            "type": "http",
            "headers": [(k.encode(), v.encode()) for k, v in headers.items()],
            "client": ("127.0.0.1", 1234),
        }
    )


def _changed_agent_context(monkeypatch, *, headers, locale="en"):
    """A session bound to agent "UA" and a request from another agent."""
    service, user, session, db = _context("stored")
    service = AuthFingerprintService(_request(headers), locale)
    detector, recorded = _recording_detector()
    monkeypatch.setattr(
        "app.services.auth.fingerprint_service.get_suspicious_activity_detector",
        lambda: detector,
    )
    redis = SimpleNamespace(revoke_session=AsyncMock())
    return service, user, session, db, redis, recorded


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("stored_language", "headers", "mismatched"),
    [
        ("en", {"user-agent": "UA2", "accept-language": "en"}, ["user_agent"]),
        (None, {"user-agent": "UA2"}, ["user_agent"]),
        (
            "en",
            {"user-agent": "UA2", "accept-language": "ru"},
            ["user_agent", "accept_language"],
        ),
    ],
)
async def test_mismatch_event_names_only_the_changed_characteristics(
    stored_language, headers, mismatched, monkeypatch
):
    service, user, session, db, redis, recorded = _changed_agent_context(
        monkeypatch, headers=headers
    )
    session.accept_language = stored_language
    monkeypatch.setenv("ENVIRONMENT", "development")

    await service.validate_fingerprint(user, session, db, redis)

    [event] = recorded
    assert (event.user_id, event.session_id) == ("user-id", "session-id")
    assert event.details["mismatched_fields"] == mismatched


@pytest.mark.asyncio
async def test_session_without_stored_user_agent_is_judged_by_its_hash(
    monkeypatch,
):
    service, user, session, db, redis, recorded = _changed_agent_context(
        monkeypatch, headers={"accept-language": "ru"}
    )
    session.user_agent = None
    monkeypatch.setenv("ENVIRONMENT", "production")

    with pytest.raises(HTTPException):
        await service.validate_fingerprint(user, session, db, redis)

    [event] = recorded
    assert event.details["mismatched_fields"] == ["accept_language"]


@pytest.mark.asyncio
async def test_missing_stored_and_peer_addresses_are_not_a_mismatch(monkeypatch):
    service, user, session, db, redis, recorded = _changed_agent_context(
        monkeypatch, headers={"user-agent": "UA2", "accept-language": "en"}
    )
    service.request.scope["client"] = ("", 0)
    session.ip_address = None
    monkeypatch.setenv("ENVIRONMENT", "development")

    await service.validate_fingerprint(user, session, db, redis)

    [event] = recorded
    assert event.details["mismatched_fields"] == ["user_agent"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("variable", "configured", "revoked"),
    [
        ("production", {"environment": "development"}, True),
        ("testing", {"environment": "production"}, False),
        (None, {"environment": "production", "ENVIRONMENT": "development"}, True),
        (None, {"environment": "development", "ENVIRONMENT": "production"}, False),
        (None, {}, True),
    ],
)
async def test_only_testing_and_development_deployments_keep_the_session(
    variable, configured, revoked, monkeypatch
):
    service, user, session, db, redis, _ = _changed_agent_context(
        monkeypatch, headers={"user-agent": "UA2"}
    )
    if variable is None:
        monkeypatch.delenv("ENVIRONMENT", raising=False)
    else:
        monkeypatch.setenv("ENVIRONMENT", variable)
    monkeypatch.setattr(
        "app.services.auth.fingerprint_service.settings",
        SimpleNamespace(**configured),
    )

    if revoked:
        with pytest.raises(HTTPException):
            await service.validate_fingerprint(user, session, db, redis)
    else:
        await service.validate_fingerprint(user, session, db, redis)

    assert (session.revoked_at is not None) is revoked
    assert redis.revoke_session.await_count == int(revoked)


@pytest.mark.asyncio
async def test_compromised_session_is_refused_in_the_language_of_the_request(
    monkeypatch,
):
    service, user, session, db, redis, _ = _changed_agent_context(
        monkeypatch, headers={"user-agent": "UA2"}, locale="ru"
    )
    monkeypatch.setenv("ENVIRONMENT", "production")

    with pytest.raises(HTTPException) as caught:
        await service.validate_fingerprint(user, session, db, redis)

    assert caught.value.status_code == 403
    assert caught.value.detail == translate(
        "errors.auth.session_compromised", locale="ru"
    )
    assert caught.value.detail != translate(
        "errors.auth.session_compromised", locale="en"
    )


@pytest.mark.asyncio
async def test_validate_fingerprint_keeps_session_when_long_user_agent_matches_prefix(
    monkeypatch,
) -> None:
    agent = "x" * 510
    service, user, session, db, redis, recorded = _changed_agent_context(
        monkeypatch,
        headers={"user-agent": agent, "accept-language": "ru"},
    )
    session.user_agent = agent
    session.accept_language = "en-US"
    session.fingerprint_hash = _compute_fingerprint_hash(agent[:500], "en-US")
    monkeypatch.setenv("ENVIRONMENT", "production")

    await service.validate_fingerprint(user, session, db, redis)

    assert session.revoked_at is None
    db.commit.assert_not_awaited()
    redis.revoke_session.assert_not_awaited()
    assert recorded == []
