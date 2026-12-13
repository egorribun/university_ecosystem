"""Registration reports an unavailable dependency as 503, not as a user error."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException, status
from redis.exceptions import ConnectionError as RedisConnectionError
from sqlalchemy.exc import DataError, IntegrityError, OperationalError

from app.api.auth import login as login_api
from app.core.exceptions.domain import BusinessRuleViolation
from app.core.localization import translate


def _register():
    return login_api.register.__dishka_orig_func__


def _payload() -> SimpleNamespace:
    return SimpleNamespace(email="student@example.com", group_id=None)


def _wrapped(cause: BaseException) -> BusinessRuleViolation:
    error = BusinessRuleViolation("errors.users.create_failed")
    error.__cause__ = cause
    return error


async def _call(error: BaseException, *, locale: str = "en") -> HTTPException:
    compliance = MagicMock()
    compliance.register_user = AsyncMock(side_effect=error)
    db = AsyncMock()
    with (
        patch.object(login_api, "resolve_locale", return_value=locale),
        pytest.raises(HTTPException) as caught,
    ):
        await _register()(_payload(), MagicMock(), compliance, MagicMock(), db)
    db.rollback.assert_awaited_once()
    return caught.value


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error",
    [
        OperationalError("SELECT 1", {}, ConnectionResetError("db down")),
        ConnectionRefusedError("db down"),
        TimeoutError("tenant lookup"),
        RedisConnectionError("redis down"),
    ],
    ids=["database", "socket", "timeout", "redis"],
)
async def test_infrastructure_failure_is_a_503(error: BaseException) -> None:
    caught = await _call(error)

    assert caught.status_code == status.HTTP_503_SERVICE_UNAVAILABLE
    assert caught.detail == translate("errors.common.service_unavailable", locale="en")
    assert caught.__cause__ is error


@pytest.mark.asyncio
async def test_infrastructure_failure_wrapped_by_the_service_is_a_503() -> None:
    cause = OperationalError("INSERT", {}, ConnectionResetError("db down"))

    caught = await _call(_wrapped(cause))

    assert caught.status_code == status.HTTP_503_SERVICE_UNAVAILABLE
    assert caught.__cause__ is cause


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["ru", "en"])
async def test_503_detail_follows_the_request_locale(locale: str) -> None:
    caught = await _call(ConnectionRefusedError("db down"), locale=locale)

    assert caught.detail == translate(
        "errors.common.service_unavailable", locale=locale
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "cause",
    [
        IntegrityError("INSERT", {}, ValueError("fk")),
        DataError("INSERT", {}, ValueError("too long")),
        None,
    ],
    ids=["integrity", "data", "no-cause"],
)
async def test_user_errors_wrapped_by_the_service_stay_a_400(
    cause: BaseException | None,
) -> None:
    error = BusinessRuleViolation("errors.users.create_failed")
    error.__cause__ = cause

    caught = await _call(error)

    assert caught.status_code == status.HTTP_400_BAD_REQUEST


@pytest.mark.asyncio
async def test_http_exception_from_the_tenant_lookup_keeps_its_status() -> None:
    original = HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "Tenant unavailable")

    caught = await _call(original)

    assert caught is original


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error",
    [
        IntegrityError("INSERT", {}, ValueError("fk")),
        DataError("INSERT", {}, ValueError("too long")),
    ],
    ids=["integrity", "data"],
)
async def test_an_unwrapped_row_rejection_is_not_reported_as_an_outage(
    error: BaseException,
) -> None:
    compliance = MagicMock()
    compliance.register_user = AsyncMock(side_effect=error)
    db = AsyncMock()

    with pytest.raises(type(error)):
        await _register()(_payload(), MagicMock(), compliance, MagicMock(), db)

    db.rollback.assert_awaited_once()


@pytest.mark.asyncio
async def test_an_unclassified_failure_is_not_reported_as_a_user_error() -> None:
    compliance = MagicMock()
    compliance.register_user = AsyncMock(side_effect=RuntimeError("bug"))
    db = AsyncMock()

    with pytest.raises(RuntimeError, match="bug"):
        await _register()(_payload(), MagicMock(), compliance, MagicMock(), db)

    db.rollback.assert_awaited_once()
