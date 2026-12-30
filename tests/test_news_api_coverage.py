import struct
import uuid
import zlib
from collections.abc import Awaitable, Callable
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

import app.models as models
from app.main import app
from app.schemas import schemas
from tests.conftest import install_dishka_override


def _valid_png_bytes() -> bytes:
    """Return a minimal valid 1x1 RGB PNG image."""

    def chunk(chunk_type: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
    idat = zlib.compress(b"\x00\xff\x00\x00")
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", idat)
        + chunk(b"IEND", b"")
    )


@pytest.fixture
def mock_notification_service():
    service = AsyncMock()
    return service


@pytest.fixture
def mock_news_service():
    service = AsyncMock()
    # Mock methods used in endpoints
    service.get_news_item.return_value = MagicMock(
        spec=models.News,
        id=uuid.UUID("019c1468-f495-7980-9ad0-d8f31705df79"),
        title="Test News",
    )
    service.create_comment.return_value = MagicMock(
        spec=models.NewsComment,
        id=uuid.UUID("019c1468-f495-7980-9ad0-d8f31705df7a"),
        content="Test Comment",
        user_id=uuid.UUID("019c1468-f495-7980-9ad0-d8f31705df7b"),
        created_at="2024-01-01",
    )
    service.update_comment.return_value = MagicMock(
        spec=models.NewsComment,
        id=uuid.UUID("019c1468-f495-7980-9ad0-d8f31705df7a"),
        content="Updated Comment",
        user_id=uuid.UUID("019c1468-f495-7980-9ad0-d8f31705df7b"),
        created_at="2024-01-01",
    )
    service.delete_comment.return_value = None

    # Mock serialize_news
    def _serialize(news, locale):
        return schemas.NewsOut(
            id=news.id,
            title="Test News",
            content="Content",
            created_at="2024-01-01T00:00:00Z",  # ISO format string for schema
            image_url=None,
            likes_count=0,
            comments_count=0,
            is_liked=False,
        )

    service.serialize_news = MagicMock(side_effect=_serialize)

    return service


@pytest.mark.asyncio
async def test_news_interactions_endpoint(async_client: AsyncClient, mock_news_service):
    install_dishka_override(app, NewsService=mock_news_service)

    mock_news_service.get_interactions.return_value = {
        "likes_count": 10,
        "is_liked": True,
        "comments": [],
        "comments_count": 0,
    }

    resp = await async_client.get(f"/news/{uuid.UUID(int=1)}/interactions")
    assert resp.status_code == 200
    data = resp.json()
    assert data["likes_count"] == 10
    assert data["is_liked"] is True

    # Cleaned up by conftest
    pass


@pytest.mark.asyncio
async def test_create_comment(
    async_client: AsyncClient,
    mock_news_service,
    mock_notification_service,
    user_factory,
):
    # Need to be authenticated

    from app.api.deps import get_current_user

    mock_user = MagicMock(spec=models.User)
    mock_user.id = uuid.UUID(int=1)
    mock_user.role = "user"
    mock_user.email = "test@example.com"
    mock_profile = MagicMock()
    mock_profile.full_name = "Test User"
    mock_user.profile = mock_profile

    install_dishka_override(app, NewsService=mock_news_service)
    app.dependency_overrides[get_current_user] = lambda: mock_user
    install_dishka_override(app, NotificationService=mock_notification_service)

    resp = await async_client.post(
        f"/news/{uuid.UUID(int=1)}/comment", json={"content": "Test Comment"}
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["content"] == "Test Comment"

    # Clean up
    del app.dependency_overrides[get_current_user]


@pytest.mark.asyncio
async def test_update_comment(async_client: AsyncClient, mock_news_service):
    mock_user = MagicMock(spec=models.User)
    mock_user.id = uuid.UUID(int=1)
    mock_user.email = "test@example.com"
    mock_profile = MagicMock()
    mock_profile.full_name = "Test User"
    mock_user.profile = mock_profile

    from app.api.deps import get_current_user

    install_dishka_override(app, NewsService=mock_news_service)
    app.dependency_overrides[get_current_user] = lambda: mock_user

    resp = await async_client.patch(
        f"/news/comments/{uuid.UUID(int=1)}", json={"content": "Updated Comment"}
    )
    assert resp.status_code == 200
    assert resp.json()["content"] == "Updated Comment"

    # Test failure case
    mock_news_service.update_comment.side_effect = LookupError("Not found")
    resp = await async_client.patch(
        f"/news/comments/{uuid.UUID(int=99)}", json={"content": "Fail"}
    )
    assert resp.status_code == 404

    # Test permission error
    mock_news_service.update_comment.side_effect = PermissionError("Forbidden")
    resp = await async_client.patch(
        f"/news/comments/{uuid.UUID(int=1)}", json={"content": "Forbidden"}
    )
    assert resp.status_code == 403  # raise_forbidden returns 403

    # Cleaned up by conftest
    pass


@pytest.mark.asyncio
async def test_delete_comment(async_client: AsyncClient, mock_news_service):
    mock_user = MagicMock(spec=models.User)
    mock_user.id = 1
    mock_user.role = "user"

    from app.api.deps import get_current_user

    install_dishka_override(app, NewsService=mock_news_service)
    app.dependency_overrides[get_current_user] = lambda: mock_user

    # Success
    resp = await async_client.delete(f"/news/comments/{uuid.UUID(int=1)}")
    assert resp.status_code == 200
    assert resp.json() == {"ok": True}

    # Not found
    mock_news_service.delete_comment.side_effect = LookupError()
    resp = await async_client.delete(f"/news/comments/{uuid.UUID(int=99)}")
    assert resp.status_code == 404

    # Forbidden
    mock_news_service.delete_comment.side_effect = PermissionError()
    resp = await async_client.delete(f"/news/comments/{uuid.UUID(int=1)}")
    assert resp.status_code == 403

    # Cleaned up by conftest
    pass


# Missing: upload_news_image. Requires mocking save_upload in app.api.news
@pytest.mark.asyncio
async def test_upload_news_image(async_client: AsyncClient):
    from unittest.mock import patch

    from app.api.deps import get_current_user
    from app.services.news_service import NewsService

    mock_user = MagicMock(spec=models.User)
    mock_user.id = 1
    mock_user.role = "admin"  # Require admin

    app.dependency_overrides[get_current_user] = lambda: mock_user

    with (
        patch("app.api.news.save_upload", new_callable=AsyncMock) as mock_save,
        patch.object(
            NewsService, "register_uploaded_image", new_callable=AsyncMock
        ) as register,
    ):
        mock_save.return_value = (
            "/static/news_images/news_0123456789abcdef0123456789abcdef.jpg"
        )

        files = {"file": ("test.png", _valid_png_bytes(), "image/png")}
        resp = await async_client.post("/news/upload_image", files=files)

        assert resp.status_code == 200
        assert resp.json()["url"] == mock_save.return_value
        mock_save.assert_awaited()
        register.assert_awaited_once()

    # Test non-admin
    mock_user.role = "user"
    resp = await async_client.post("/news/upload_image", files=files)
    assert resp.status_code == 403

    # Cleaned up by conftest
    pass


async def _create_news_with_like_and_comment(
    async_client: AsyncClient,
    db_session: AsyncSession,
    caller: models.User,
) -> tuple[uuid.UUID, str]:
    create_resp = await async_client.post(
        "/news",
        json={"title": "Original Title", "content": "Original content"},
    )
    assert create_resp.status_code == 200
    created: dict[str, Any] = create_resp.json()
    news_id = uuid.UUID(created["id"])
    version = str(created["version"])

    db_session.add(models.NewsLike(news_id=news_id, user_id=caller.id))
    db_session.add(
        models.NewsComment(
            news_id=news_id,
            user_id=caller.id,
            content="First comment",
        )
    )
    await db_session.commit()
    return news_id, version


@pytest.mark.asyncio
async def test_update_news_returns_interaction_counts_and_like_status(
    async_client: AsyncClient,
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[models.User]],
) -> None:
    from app.api.deps import get_current_user

    admin_user = await user_factory(role="admin")
    app.dependency_overrides[get_current_user] = lambda: admin_user
    try:
        news_id, initial_version = await _create_news_with_like_and_comment(
            async_client, db_session, admin_user
        )
        resp = await async_client.patch(
            f"/news/{news_id}",
            json={"title": "Updated Title"},
            headers={"If-Match": f'"{initial_version}"'},
        )
    finally:
        app.dependency_overrides.pop(get_current_user, None)

    assert resp.status_code == 200
    body = resp.json()
    assert body["title"] == "Updated Title"
    assert body["version"] != initial_version
    assert body["likes_count"] == 1
    assert body["comments_count"] == 1
    assert body["is_liked"] is True


@pytest.mark.asyncio
async def test_update_news_idempotent_retry_returns_interaction_counts_and_like_status(
    async_client: AsyncClient,
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[models.User]],
) -> None:
    """Replaying a PATCH with the pre-update If-Match hits the no-op branch."""
    from app.api.deps import get_current_user

    admin_user = await user_factory(role="admin")
    app.dependency_overrides[get_current_user] = lambda: admin_user
    try:
        news_id, initial_version = await _create_news_with_like_and_comment(
            async_client, db_session, admin_user
        )
        first = await async_client.patch(
            f"/news/{news_id}",
            json={"title": "Updated Title"},
            headers={"If-Match": f'"{initial_version}"'},
        )
        assert first.status_code == 200
        first_body = first.json()
        assert first_body["title"] == "Updated Title"
        assert first_body["version"] != initial_version

        retry = await async_client.patch(
            f"/news/{news_id}",
            json={"title": "Updated Title"},
            headers={"If-Match": f'"{initial_version}"'},
        )
    finally:
        app.dependency_overrides.pop(get_current_user, None)

    assert retry.status_code == 200
    retry_body = retry.json()
    assert retry_body["title"] == "Updated Title"
    assert retry_body["version"] == first_body["version"]
    assert retry_body["likes_count"] == 1
    assert retry_body["comments_count"] == 1
    assert retry_body["is_liked"] is True
