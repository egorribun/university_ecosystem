"""Branch closure test for logout when token session is already absent."""

from datetime import UTC, datetime
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException
from redis.exceptions import ConnectionError as RedisConnectionError
from starlette.responses import Response

from app.auth.handlers.logout import logout
from tests.conftest import call_injected


@pytest.mark.asyncio
async def test_logout_revokes_redis_when_database_session_is_missing():
    request = MagicMock()
    request.cookies = {"access_token_v2": "token"}
    request.headers = {}
    db = AsyncMock()
    result = MagicMock()
    result.scalars.return_value.first.return_value = None
    db.execute.return_value = result
    redis = MagicMock()
    redis.revoke_session = AsyncMock()

    with (
        patch(
            "app.auth.handlers.logout.decode_token", return_value={"jti": "missing-jti"}
        ),
        patch(
            "app.services.auth.redis_session.RedisSessionService", return_value=redis
        ),
    ):
        payload = await call_injected(
            logout,
            response=Response(),
            request=request,
            provides={"AsyncDatabaseSession": db, "AuditService": MagicMock()},
        )

    assert payload["message"] == "Logged out successfully"
    redis.revoke_session.assert_awaited_once_with("missing-jti", expires_at=None)
    db.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_logout_revokes_database_session_from_bearer_token_and_audits():
    request = MagicMock()
    request.cookies = {}
    request.headers = {"Authorization": "Bearer bearer-token"}
    db = AsyncMock()
    result = MagicMock()
    expires_at = datetime(2026, 1, 2, tzinfo=UTC)
    session = MagicMock(
        user_id="user-1",
        revoked_at=None,
        signing_key="old-key",
        expires_at=expires_at,
    )
    result.scalars.return_value.first.return_value = session
    db.execute.return_value = result
    order: list[str] = []

    async def _commit() -> None:
        order.append("database")

    async def _revoke(*_args, **_kwargs) -> None:
        order.append("redis")

    db.commit.side_effect = _commit
    redis = MagicMock()
    redis.revoke_session = AsyncMock(side_effect=_revoke)
    audit = MagicMock()

    with (
        patch(
            "app.auth.handlers.logout.decode_token", return_value={"jti": "bearer-jti"}
        ),
        patch(
            "app.services.auth.redis_session.RedisSessionService", return_value=redis
        ),
        patch("app.auth.handlers.logout.secrets.token_urlsafe", return_value="new-key"),
    ):
        response = Response()
        payload = await call_injected(
            logout,
            response=response,
            request=request,
            provides={"AsyncDatabaseSession": db, "AuditService": audit},
        )

    assert payload["message"] == "Logged out successfully"
    assert session.revoked_at is not None
    assert session.signing_key == "new-key"
    db.commit.assert_awaited_once()
    redis.revoke_session.assert_awaited_once_with("bearer-jti", expires_at=expires_at)
    assert order == ["redis", "database"]
    audit.log.assert_called_once_with(
        "auth.logout.revoked",
        request,
        user_id="user-1",
        reason="user_initiated",
    )
    assert response.headers["Clear-Site-Data"] == '"cache", "storage"'


@pytest.mark.asyncio
async def test_logout_redis_failure_rolls_back_database_revocation():
    request = MagicMock()
    request.cookies = {"access_token_v2": "token"}
    request.headers = {}
    db = AsyncMock()
    result = MagicMock()
    session = MagicMock(
        user_id="user-1",
        revoked_at=None,
        signing_key="old-key",
        expires_at=datetime(2026, 1, 2, tzinfo=UTC),
    )
    result.scalars.return_value.first.return_value = session
    db.execute.return_value = result
    redis = MagicMock()
    redis.revoke_session = AsyncMock(side_effect=ConnectionError("offline"))
    audit = MagicMock()

    with (
        patch("app.auth.handlers.logout.decode_token", return_value={"jti": "jti"}),
        patch(
            "app.services.auth.redis_session.RedisSessionService", return_value=redis
        ),
    ):
        with pytest.raises(HTTPException) as exc_info:
            await call_injected(
                logout,
                response=Response(),
                request=request,
                provides={"AsyncDatabaseSession": db, "AuditService": audit},
            )

    assert exc_info.value.status_code == 503
    assert exc_info.value.__suppress_context__ is True
    db.commit.assert_not_awaited()
    db.rollback.assert_awaited_once()
    audit.log.assert_not_called()


@pytest.mark.asyncio
async def test_logout_redis_failure_without_database_session_skips_rollback():
    request = MagicMock()
    request.cookies = {"access_token_v2": "token"}
    request.headers = {}
    db = AsyncMock()
    result = MagicMock()
    result.scalars.return_value.first.return_value = None
    db.execute.return_value = result
    redis = MagicMock()
    redis.revoke_session = AsyncMock(side_effect=ConnectionError("offline"))

    with (
        patch("app.auth.handlers.logout.decode_token", return_value={"jti": "jti"}),
        patch(
            "app.services.auth.redis_session.RedisSessionService", return_value=redis
        ),
    ):
        with pytest.raises(HTTPException) as exc_info:
            await call_injected(
                logout,
                response=Response(),
                request=request,
                provides={"AsyncDatabaseSession": db, "AuditService": MagicMock()},
            )

    assert exc_info.value.status_code == 503
    db.commit.assert_not_awaited()
    db.rollback.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error",
    [
        RedisConnectionError("revocation store down"),
        RuntimeError("revocation Redis client is unavailable"),
        OSError("network down"),
    ],
    ids=["redis-error", "runtime-error", "os-error"],
)
async def test_logout_revocation_outage_reports_503_and_still_clears_cookies(
    error: Exception,
):
    request = MagicMock()
    request.cookies = {"access_token_v2": "token"}
    request.headers = {}
    request.state = MagicMock()
    db = AsyncMock()
    result = MagicMock()
    result.scalars.return_value.first.return_value = None
    db.execute.return_value = result
    redis = MagicMock()
    redis.revoke_session = AsyncMock(side_effect=error)

    with (
        patch("app.auth.handlers.logout.decode_token", return_value={"jti": "jti"}),
        patch(
            "app.services.auth.redis_session.RedisSessionService", return_value=redis
        ),
        patch("app.auth.handlers.logout.logger") as logger,
    ):
        with pytest.raises(HTTPException) as exc_info:
            await call_injected(
                logout,
                response=Response(),
                request=request,
                provides={"AsyncDatabaseSession": db, "AuditService": MagicMock()},
            )

    exc = exc_info.value
    assert exc.status_code == 503
    assert exc.detail == {
        "error": "session_revocation_unavailable",
        "message": "Session revocation temporarily unavailable",
    }
    assert exc.headers is not None
    # Credentials leave the browser, but the storage wipe that marks a completed
    # sign-out is withheld: the server session was not revoked.
    assert set(exc.headers) == {"set-cookie"}
    assert exc.headers["set-cookie"].startswith('access_token_v2="";')
    assert "Max-Age=0" in exc.headers["set-cookie"]
    assert request.state.rotate_csrf is True
    logger.warning.assert_called_once_with(
        "Logout session revocation unavailable",
        error_type=type(error).__name__,
    )


@pytest.mark.asyncio
async def test_logout_keeps_existing_revocation_and_ignores_non_bearer_or_empty_tokens():
    request = MagicMock()
    request.cookies = {"access_token_v2": "cookie-token"}
    request.headers = {"Authorization": "Basic not-a-bearer"}
    db = AsyncMock()
    result = MagicMock()
    revoked_at = datetime(2026, 1, 1, tzinfo=UTC)
    expires_at = datetime(2026, 1, 2, tzinfo=UTC)
    session = MagicMock(
        user_id="user-2",
        revoked_at=revoked_at,
        signing_key="old-key",
        expires_at=expires_at,
    )
    result.scalars.return_value.first.return_value = session
    db.execute.return_value = result
    redis = MagicMock()
    redis.revoke_session = AsyncMock()
    audit = MagicMock()

    with (
        patch(
            "app.auth.handlers.logout.decode_token", return_value={"jti": "cookie-jti"}
        ),
        patch(
            "app.services.auth.redis_session.RedisSessionService", return_value=redis
        ),
        patch("app.auth.handlers.logout.secrets.token_urlsafe", return_value="rotated"),
    ):
        payload = await call_injected(
            logout,
            response=Response(),
            request=request,
            provides={"AsyncDatabaseSession": db, "AuditService": audit},
        )

    assert payload["message"] == "Logged out successfully"
    assert session.revoked_at == revoked_at
    assert session.signing_key == "rotated"
    db.commit.assert_awaited_once()
    audit.log.assert_called_once()

    empty_request = MagicMock()
    empty_request.cookies = {}
    empty_request.headers = {}
    with patch("app.auth.handlers.logout.decode_token") as decode:
        empty_payload = await call_injected(
            logout,
            response=Response(),
            request=empty_request,
            provides={"AsyncDatabaseSession": AsyncMock(), "AuditService": MagicMock()},
        )

    assert empty_payload["message"] == "Logged out successfully"
    decode.assert_not_called()


def _clear_site_data_directives(response: Response) -> set[str]:
    return {
        directive.strip().strip('"')
        for directive in response.headers["Clear-Site-Data"].split(",")
    }


@pytest.mark.asyncio
async def test_logout_clears_cache_and_storage_but_not_every_cookie():
    request = MagicMock()
    request.cookies = {}
    request.headers = {}
    response = Response()

    await call_injected(
        logout,
        response=response,
        request=request,
        provides={"AsyncDatabaseSession": AsyncMock(), "AuditService": MagicMock()},
    )

    # "cookies" would also delete the HttpOnly trusted_device cookie, ending
    # "trust this device" at every logout. The session cookie is deleted
    # explicitly and the CSRF cookie is replaced through rotation.
    assert _clear_site_data_directives(response) == {"cache", "storage"}
    deleted = response.headers.getlist("set-cookie")
    assert len(deleted) == 1
    assert deleted[0].startswith('access_token_v2="";')
    assert "Max-Age=0" in deleted[0]
    assert request.state.rotate_csrf is True


@pytest.mark.asyncio
async def test_logout_revocation_outage_withholds_the_storage_wipe():
    request = MagicMock()
    request.cookies = {"access_token_v2": "token"}
    request.headers = {}
    db = AsyncMock()
    result = MagicMock()
    result.scalars.return_value.first.return_value = None
    db.execute.return_value = result
    redis = MagicMock()
    redis.revoke_session = AsyncMock(side_effect=RedisConnectionError("down"))

    with (
        patch("app.auth.handlers.logout.decode_token", return_value={"jti": "jti"}),
        patch(
            "app.services.auth.redis_session.RedisSessionService", return_value=redis
        ),
    ):
        with pytest.raises(HTTPException) as exc_info:
            await call_injected(
                logout,
                response=Response(),
                request=request,
                provides={"AsyncDatabaseSession": db, "AuditService": MagicMock()},
            )

    # The client treats a Clear-Site-Data response as a completed sign-out and
    # a failed one as unconfirmed, so a 503 must carry the credential cookie
    # only; one exception header value can hold a single Set-Cookie.
    headers = exc_info.value.headers
    assert headers is not None
    assert {name.lower() for name in headers} == {"set-cookie"}
