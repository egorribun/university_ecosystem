"""Behaviour tests for locale handling in user API routes."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from fastapi import HTTPException, Request
from starlette.datastructures import State
from starlette.types import Scope

from app.api import users as api
from app.models.enums import UserRole
from tests.conftest import call_injected


def _request(headers: dict[str, str] | None = None) -> Request[State]:
    scope: Scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": "/",
        "raw_path": b"/",
        "query_string": b"",
        "root_path": "",
        "headers": [
            (key.lower().encode("latin-1"), value.encode("latin-1"))
            for key, value in (headers or {}).items()
        ],
        "client": ("testclient", 50000),
        "server": ("testserver", 80),
        "state": {"active_session": SimpleNamespace(signing_key="secret")},
    }
    return Request(scope)


def _user(*, role: UserRole = UserRole.STUDENT) -> SimpleNamespace:
    return SimpleNamespace(
        id=uuid4(),
        role=role,
        email="user@example.com",
        is_active=True,
    )


@pytest.mark.asyncio
async def test_upload_avatar_forwards_resolved_request_locale() -> None:
    request = _request({"Accept-Language": "ru"})
    user = _user()
    db = AsyncMock()
    media = MagicMock()
    media.upload_avatar = AsyncMock(return_value=user)
    file = SimpleNamespace(size=10)
    expected = object()
    own_out = AsyncMock(return_value=expected)

    with (
        patch.object(api, "scan_for_malware", AsyncMock()) as scan,
        patch.object(api, "_own_profile_out", own_out),
    ):
        result = await call_injected(
            api.upload_avatar,
            file,
            request=request,
            user=user,
            provides={"UserMediaService": media, "AsyncDatabaseSession": db},
        )

    assert result is expected
    assert scan.await_args.kwargs["locale"] == "ru"
    assert media.upload_avatar.await_args.kwargs["locale"] == "ru"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("locale", "expected_detail"),
    [
        ("ru", "Ошибка создания пользователя"),
        ("en", "Failed to create user"),
    ],
    ids=["russian", "english"],
)
async def test_admin_create_user_value_error_returns_localized_create_failed_400(
    locale: str,
    expected_detail: str,
) -> None:
    request = _request({"Accept-Language": locale})
    admin = _user(role=UserRole.ADMIN)
    service = MagicMock()
    create_helper = AsyncMock(side_effect=ValueError("bad input"))

    with (
        patch.object(api, "create_admin_user", create_helper),
        pytest.raises(HTTPException) as exc_info,
    ):
        await call_injected(
            api.create_user,
            MagicMock(),
            request=request,
            user=admin,
            provides={"UserComplianceService": service},
        )

    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == expected_detail
    create_helper.assert_awaited_once()
