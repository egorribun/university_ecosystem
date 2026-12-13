"""Event routes must reject non-UUID ids before touching the database."""

from __future__ import annotations

import secrets
import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import HTTPException, status
from sqlalchemy.exc import DBAPIError

from app.api import events as api
from app.auth.security import get_password_hash
from tests.conftest import call_injected


async def _headers(async_client, user_factory) -> dict[str, str]:
    password = secrets.token_urlsafe(24) + "Aa1!"
    user = await user_factory(
        role="admin", hashed_password=await get_password_hash(password), is_active=True
    )
    response = await async_client.post(
        "/auth/login",
        data={"username": user.email, "password": password},
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert response.status_code == status.HTTP_200_OK
    token = response.cookies.get("access_token_v2")
    assert token
    return {"Authorization": f"Bearer {token}", "Accept-Language": "en"}


@pytest.mark.asyncio
@pytest.mark.parametrize("bad_id", ["5", "not-a-uuid", "99999999999999999999"])
@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("GET", "/events/{id}"),
        ("PATCH", "/events/{id}"),
        ("DELETE", "/events/{id}"),
        ("GET", "/events/{id}/files"),
        ("GET", "/events/{id}/files/report.pdf"),
        ("POST", "/events/{id}/upload_file"),
        ("DELETE", "/events/file/{id}"),
    ],
)
async def test_event_routes_reject_non_uuid_ids(
    async_client, user_factory, method: str, path: str, bad_id: str
) -> None:
    headers = await _headers(async_client, user_factory)
    kwargs: dict = {"headers": headers}
    if method == "PATCH":
        kwargs["json"] = {"title": "Renamed"}
    if path.endswith("upload_file"):
        kwargs["files"] = {"file": ("a.txt", b"hello", "text/plain")}

    response = await async_client.request(method, path.format(id=bad_id), **kwargs)

    assert response.status_code == status.HTTP_422_UNPROCESSABLE_CONTENT, response.text


@pytest.mark.asyncio
@pytest.mark.parametrize("bad_id", ["5", "not-a-uuid"])
async def test_event_image_upload_rejects_non_uuid_event_id(
    async_client, user_factory, bad_id: str
) -> None:
    headers = await _headers(async_client, user_factory)

    response = await async_client.post(
        "/events/upload_image",
        headers=headers,
        data={"event_id": bad_id},
        files={"file": ("a.png", b"\x89PNG\r\n\x1a\n", "image/png")},
    )

    assert response.status_code == status.HTTP_422_UNPROCESSABLE_CONTENT, response.text


@pytest.mark.asyncio
async def test_integer_event_id_never_reaches_the_uuid_column_bind() -> None:
    """PostgreSQL rejects an int bound to a UUID column; that must not become a 500."""
    db = AsyncMock()
    db.get.side_effect = DBAPIError(
        "SELECT events", {"pk_1": 5}, Exception("invalid input for query argument")
    )

    with pytest.raises(HTTPException) as exc:
        await call_injected(
            api.get_event_files,
            event_id=5,
            request=SimpleNamespace(query_params={}, headers={}, cookies={}),
            user=SimpleNamespace(id=uuid.uuid4(), role="student"),
            checker=MagicMock(),
            provides={"AsyncDatabaseSession": db},
        )

    assert exc.value.status_code == status.HTTP_422_UNPROCESSABLE_CONTENT
    db.get.assert_not_awaited()
