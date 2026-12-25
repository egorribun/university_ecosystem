import uuid
from datetime import UTC, datetime
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.models import ActiveSession, User
from app.services.auth import graphql_token_validator as validator_module
from app.services.auth.graphql_token_validator import GraphQLTokenValidator
from tests.helpers.log_events import captured_log_events


@pytest.mark.asyncio
async def test_session_load_failure_keeps_only_safe_diagnostics(
    caplog: pytest.LogCaptureFixture,
) -> None:
    detail = "private-database-diagnostic"
    database = AsyncMock()
    database.execute.side_effect = ConnectionError(detail)
    validator = GraphQLTokenValidator(MagicMock(), database)

    assert await validator._load_db_session("demo-session-marker") is None
    assert detail not in caplog.text
    assert "GraphQL: DB session load failed; denying request" in caplog.text
    assert "ConnectionError" in caplog.text


@pytest.mark.asyncio
async def test_fingerprint_failure_logs_no_session_or_user_identifier(
    caplog: pytest.LogCaptureFixture,
) -> None:
    detail = "private-fingerprint-diagnostic"
    session = MagicMock(
        spec=ActiveSession, fingerprint_hash="hash", jti="demo-session-marker"
    )
    user = MagicMock(spec=User, id=uuid.uuid4())
    validator = GraphQLTokenValidator(MagicMock(), AsyncMock())

    with patch(
        "app.services.auth.fingerprint_service.AuthFingerprintService"
    ) as service:
        service.return_value.validate_fingerprint = AsyncMock(
            side_effect=RuntimeError(detail)
        )
        assert await validator._check_fingerprint(user, session) is False

    assert str(user.id) not in caplog.text
    assert session.jti not in caplog.text
    assert detail not in caplog.text
    assert "GraphQL: fingerprint validation failed; denying request" in caplog.text
    assert "RuntimeError" in caplog.text


class _FrozenClock(datetime):
    @classmethod
    def now(cls, tz=None):
        return datetime(2026, 1, 1, 12, 0, tzinfo=UTC)


def test_a_session_expiring_this_instant_is_refused_and_reported() -> None:
    validator = GraphQLTokenValidator(MagicMock(), AsyncMock())
    session = MagicMock(expires_at=datetime(2026, 1, 1, 12, 0, tzinfo=UTC))

    with (
        patch("datetime.datetime", _FrozenClock),
        captured_log_events(validator_module) as events,
    ):
        assert validator._check_expiry(session) is False

    assert events == [{"event": "GraphQL: session expired", "log_level": "debug"}]


@pytest.mark.asyncio
async def test_a_revoked_token_is_reported() -> None:
    redis = AsyncMock()
    redis.exists.return_value = 1
    validator = GraphQLTokenValidator(MagicMock(), AsyncMock())

    with (
        patch.object(
            validator_module,
            "get_revocation_redis_client",
            AsyncMock(return_value=redis),
        ),
        captured_log_events(validator_module) as events,
    ):
        assert await validator._redis_jti_check("revoked-jti") is False

    redis.exists.assert_awaited_once_with("revoked:jti:revoked-jti")
    assert events == [
        {"event": "GraphQL: session revoked in Redis", "log_level": "debug"}
    ]


@pytest.mark.asyncio
async def test_an_unreachable_revocation_store_is_reported() -> None:
    validator = GraphQLTokenValidator(MagicMock(), AsyncMock())

    with (
        patch.object(
            validator_module,
            "get_revocation_redis_client",
            AsyncMock(side_effect=OSError("down")),
        ),
        captured_log_events(validator_module) as events,
        pytest.raises(RuntimeError),
    ):
        await validator._redis_jti_check("any-jti")

    assert events == [
        {
            "event": "GraphQL session revocation verification unavailable",
            "log_level": "warning",
        }
    ]


@pytest.mark.asyncio
async def test_a_refused_fingerprint_is_reported_with_the_failure_type() -> None:
    session = MagicMock(spec=ActiveSession, fingerprint_hash="hash")
    validator = GraphQLTokenValidator(MagicMock(), AsyncMock())

    with (
        patch(
            "app.services.auth.fingerprint_service.AuthFingerprintService"
        ) as service,
        captured_log_events(validator_module) as events,
    ):
        service.return_value.validate_fingerprint = AsyncMock(
            side_effect=RuntimeError("diagnostic")
        )
        assert await validator._check_fingerprint(MagicMock(), session) is False

    assert events == [
        {
            "event": "GraphQL: fingerprint validation failed; denying request",
            "log_level": "warning",
            "exception_type": "RuntimeError",
        }
    ]


@pytest.mark.asyncio
async def test_a_subject_that_is_no_account_id_is_reported() -> None:
    validator = GraphQLTokenValidator(MagicMock(), AsyncMock())

    with captured_log_events(validator_module) as events:
        assert await validator._load_user("not-an-id") is None

    (event,) = events
    assert event["event"] == "GraphQL: invalid subject claim: %s"
    assert event["log_level"] == "debug"
    (cause,) = event["positional_args"]
    assert isinstance(cause, ValueError)
