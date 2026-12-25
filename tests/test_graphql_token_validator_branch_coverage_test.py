import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.models import ActiveSession, User
from app.services.auth import graphql_token_validator
from app.services.auth.graphql_token_validator import GraphQLTokenValidator
from tests.helpers.log_events import captured_log_events


@pytest.fixture
def validator():
    request = MagicMock()
    session = AsyncMock()
    return GraphQLTokenValidator(request, session)


@pytest.mark.asyncio
@patch(
    "app.services.auth.graphql_token_validator.get_revocation_redis_client",
    new_callable=AsyncMock,
)
async def test_redis_jti_check_connection_error(mock_get_revocation, validator):
    redis_mock = AsyncMock()
    redis_mock.exists.side_effect = ConnectionError("provider-diagnostic-marker")
    mock_get_revocation.return_value = redis_mock

    with pytest.raises(
        RuntimeError, match=r"^Durable session revocation check unavailable$"
    ):
        await validator._redis_jti_check("jti_123")


@pytest.mark.asyncio
@patch(
    "app.services.auth.graphql_token_validator.get_revocation_redis_client",
    new_callable=AsyncMock,
)
async def test_redis_jti_check_rejects_revoked_token(mock_get_revocation, validator):
    redis_mock = AsyncMock()
    redis_mock.exists.return_value = True
    mock_get_revocation.return_value = redis_mock

    assert await validator._redis_jti_check("revoked-jti") is False


@pytest.mark.asyncio
@patch(
    "app.services.auth.graphql_token_validator.get_revocation_redis_client",
    new_callable=AsyncMock,
)
async def test_redis_jti_check_allows_non_revoked_token(mock_get_revocation, validator):
    redis_mock = AsyncMock()
    redis_mock.exists.return_value = False
    mock_get_revocation.return_value = redis_mock

    assert await validator._redis_jti_check("live-jti") is True


@pytest.mark.asyncio
async def test_validate_rejects_redis_revocation_before_db(validator):
    validator._redis_jti_check = AsyncMock(return_value=False)
    validator._load_db_session = AsyncMock()

    assert await validator.validate(str(uuid.uuid4()), "revoked-jti") is None
    validator._load_db_session.assert_not_awaited()


@pytest.mark.asyncio
async def test_validate_rejects_missing_db_session(validator):
    validator._redis_jti_check = AsyncMock(return_value=True)
    validator._load_db_session = AsyncMock(return_value=None)

    assert await validator.validate(str(uuid.uuid4()), "missing-jti") is None


@pytest.mark.asyncio
async def test_load_db_session_connection_error(validator):
    validator._session.execute.side_effect = ConnectionError("DB down")

    with captured_log_events(graphql_token_validator) as events:
        assert await validator._load_db_session("jti_123") is None

    assert events == [
        {
            "event": "GraphQL: DB session load failed; denying request",
            "log_level": "warning",
            "exception_type": "ConnectionError",
        }
    ]


@pytest.mark.asyncio
async def test_load_db_session_returns_active_record(validator):
    active_session = MagicMock(spec=ActiveSession)
    result = MagicMock()
    result.scalar_one_or_none.return_value = active_session
    validator._session.execute.return_value = result

    assert await validator._load_db_session("jti_123") is active_session


@pytest.mark.asyncio
async def test_load_user_value_error(validator):
    # Pass an invalid UUID string that raises ValueError
    result = await validator._load_user("invalid-uuid")
    assert result is None


def test_check_expiry_normalizes_naive_datetime(validator):
    session = SimpleNamespace(
        expires_at=datetime.now(UTC).replace(tzinfo=None) + timedelta(minutes=5)
    )

    assert validator._check_expiry(session) is True


@pytest.mark.asyncio
@patch("app.services.auth.fingerprint_service.AuthFingerprintService")
async def test_check_fingerprint_exception(mock_fp_service, validator):
    session = MagicMock(spec=ActiveSession, fingerprint_hash="hash", jti="jti_123")
    user = MagicMock(spec=User, id=uuid.uuid4())

    instance = mock_fp_service.return_value
    instance.validate_fingerprint = AsyncMock(
        side_effect=Exception("Fingerprint failed")
    )

    # Should return False on exception
    result = await validator._check_fingerprint(user, session)
    assert result is False


@pytest.mark.asyncio
async def test_the_fingerprint_is_compared_with_the_headers_of_the_request():
    agent = "Synthetic browser"
    request = SimpleNamespace(
        headers={"user-agent": agent}, client=SimpleNamespace(host="192.0.2.1")
    )
    session = SimpleNamespace(
        id=uuid.uuid4(),
        fingerprint_hash="stored-before",
        user_agent=agent,
        accept_language="",
        ip_address="192.0.2.1",
    )
    validator = GraphQLTokenValidator(request, AsyncMock())

    assert await validator._check_fingerprint(MagicMock(), session) is True


@pytest.mark.asyncio
async def test_only_the_account_of_the_subject_is_loaded(db_session, user_factory):
    await user_factory()
    wanted = await user_factory()
    await user_factory()
    validator = GraphQLTokenValidator(MagicMock(), db_session)

    assert await validator._load_user(str(wanted.id)) is wanted
    assert await validator._load_user(str(uuid.uuid4())) is None


@pytest.mark.asyncio
async def test_validate_accepts_live_session_and_active_user(validator):
    """The complete GraphQL auth pipeline returns the validated user."""
    user_id = uuid.uuid4()
    active_session = MagicMock(
        user_id=user_id,
        expires_at=datetime.now(UTC) + timedelta(minutes=5),
        fingerprint_hash=None,
    )
    user = MagicMock(id=user_id, is_active=True)

    validator._redis_jti_check = AsyncMock(return_value=True)
    validator._load_db_session = AsyncMock(return_value=active_session)
    validator._load_user = AsyncMock(return_value=user)

    result = await validator.validate(str(user_id), "live-jti")

    assert result is user
    validator._load_db_session.assert_awaited_once_with("live-jti")
    validator._load_user.assert_awaited_once_with(str(user_id))


@pytest.mark.asyncio
async def test_validate_rejects_expired_session_before_loading_user(validator):
    """An expired active-session record must not trigger a user lookup."""
    active_session = MagicMock(
        expires_at=datetime.now(UTC) - timedelta(seconds=1),
        fingerprint_hash=None,
    )

    validator._redis_jti_check = AsyncMock(return_value=True)
    validator._load_db_session = AsyncMock(return_value=active_session)
    validator._load_user = AsyncMock()

    result = await validator.validate(str(uuid.uuid4()), "expired-jti")

    assert result is None
    validator._load_user.assert_not_awaited()


@pytest.mark.asyncio
async def test_validate_rejects_inactive_user(validator):
    """A live session cannot authenticate a deactivated user."""
    active_session = MagicMock(
        expires_at=datetime.now(UTC) + timedelta(minutes=5),
        fingerprint_hash=None,
    )
    validator._redis_jti_check = AsyncMock(return_value=True)
    validator._load_db_session = AsyncMock(return_value=active_session)
    validator._load_user = AsyncMock(return_value=MagicMock(is_active=False))

    result = await validator.validate(str(uuid.uuid4()), "inactive-jti")

    assert result is None


@pytest.mark.asyncio
async def test_validate_rejects_fingerprint_failure(validator):
    """Fingerprint rejection must fail closed after user validation."""
    user_id = uuid.uuid4()
    active_session = MagicMock(
        user_id=user_id,
        expires_at=datetime.now(UTC) + timedelta(minutes=5),
        fingerprint_hash="hash",
    )
    user = MagicMock(id=user_id, is_active=True)
    validator._redis_jti_check = AsyncMock(return_value=True)
    validator._load_db_session = AsyncMock(return_value=active_session)
    validator._load_user = AsyncMock(return_value=user)
    validator._check_fingerprint = AsyncMock(return_value=False)

    result = await validator.validate(str(user_id), "fingerprint-jti")

    assert result is None
    validator._check_fingerprint.assert_awaited_once_with(user, active_session)


@pytest.mark.asyncio
async def test_load_user_returns_database_user_for_valid_uuid(validator):
    """A valid subject claim is resolved through the database result."""
    user_id = uuid.uuid4()
    user = MagicMock(spec=User)
    result = MagicMock()
    result.scalar_one_or_none.return_value = user
    validator._session.execute.return_value = result

    loaded = await validator._load_user(str(user_id))

    assert loaded is user
    validator._session.execute.assert_awaited_once()


@pytest.mark.asyncio
@patch("app.services.auth.redis_session.RedisSessionService")
@patch("app.services.auth.fingerprint_service.AuthFingerprintService")
async def test_check_fingerprint_accepts_matching_fingerprint(
    mock_fp_service, mock_redis_service, validator
):
    """A successful fingerprint check keeps the session authenticated."""
    session = MagicMock(spec=ActiveSession, fingerprint_hash="hash", jti="jti_123")
    user = MagicMock(spec=User, id=uuid.uuid4())
    mock_fp_service.return_value.validate_fingerprint = AsyncMock()

    result = await validator._check_fingerprint(user, session)

    assert result is True
    mock_fp_service.return_value.validate_fingerprint.assert_awaited_once_with(
        user,
        session,
        validator._session,
        mock_redis_service.return_value,
    )


@pytest.mark.asyncio
async def test_only_the_live_session_of_that_jti_is_loaded(db_session, user_factory):
    user = await user_factory()
    now = datetime.now(UTC)
    revoked, live, other = (
        ActiveSession(
            user_id=user.id,
            jti=str(uuid.uuid4()),
            expires_at=now + timedelta(hours=1),
            revoked_at=revoked_at,
        )
        for revoked_at in (now, None, None)
    )
    db_session.add_all([revoked, live, other])
    await db_session.flush()
    validator = GraphQLTokenValidator(MagicMock(), db_session)

    assert await validator._load_db_session(live.jti) is live
    assert await validator._load_db_session(revoked.jti) is None
    assert await validator._load_db_session(str(uuid.uuid4())) is None


@pytest.mark.asyncio
async def test_validate_refuses_and_reports_a_session_of_another_user(validator):
    user = MagicMock(id=uuid.uuid4(), is_active=True)
    validator._redis_jti_check = AsyncMock(return_value=True)
    validator._load_db_session = AsyncMock(
        return_value=MagicMock(
            user_id=uuid.uuid4(),
            expires_at=datetime.now(UTC) + timedelta(minutes=5),
        )
    )
    validator._load_user = AsyncMock(return_value=user)

    with captured_log_events(graphql_token_validator) as events:
        assert await validator.validate(str(user.id), "live-jti") is None

    assert events == [
        {
            "event": "GraphQL: active session user_id mismatch; denying request",
            "log_level": "warning",
        }
    ]
