"""Tests for the admin story listing across repository, service, and API layers."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from httpx import AsyncClient, Response
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.security import get_password_hash
from app.models.stories import Story
from app.repositories.story_repository import StoryRepository
from app.schemas.dtos import StoryDTO
from app.services.story_service import StoryService
from scripts.check_route_dependency_inventory import build_inventory


async def _add_story(
    db: AsyncSession,
    *,
    title: str,
    published_at: datetime,
    expires_at: datetime,
    short_text: str = "body",
    is_active: bool = True,
    created_at: datetime | None = None,
    story_id: uuid.UUID | None = None,
) -> Story:
    story = Story(
        id=story_id or uuid.uuid4(),
        title=title,
        short_text=short_text,
        is_active=is_active,
        published_at=published_at,
        expires_at=expires_at,
        created_at=created_at or published_at,
    )
    db.add(story)
    await db.flush()
    return story


def _build_story_dto(
    *,
    title: str,
    short_text: str,
    title_en: str | None = None,
    short_text_en: str | None = None,
    is_active: bool = True,
    published_at: datetime | None = None,
    expires_at: datetime | None = None,
) -> StoryDTO:
    now = datetime.now(UTC)
    effective_published = published_at or now
    effective_expires = expires_at or (effective_published + timedelta(hours=24))
    return StoryDTO(
        id=uuid.uuid4(),
        title=title,
        title_en=title_en,
        short_text=short_text,
        short_text_en=short_text_en,
        cover_url=None,
        cta_url=None,
        published_at=effective_published,
        expires_at=effective_expires,
        is_active=is_active,
        created_by=uuid.uuid4(),
        created_at=effective_published,
    )


async def _login(
    async_client: AsyncClient, email: str, password: str
) -> dict[str, str]:
    response = await async_client.post(
        "/auth/login",
        data={"username": email, "password": password},
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert response.status_code == 200
    token = response.cookies.get("access_token_v2")
    assert token
    async_client.cookies.delete("access_token_v2")
    csrf_refresh = await async_client.get("/auth/csrf-cookie")
    assert csrf_refresh.status_code == 200
    return {"Authorization": f"Bearer {token}", "X-Query-Budget": "15"}


def _assert_private_no_store(response: Response) -> None:
    cache_control = response.headers.get("Cache-Control", "").lower()
    assert "public" not in cache_control
    assert "private" in cache_control
    assert "no-store" in cache_control


@pytest.mark.asyncio
async def test_get_all_for_admin_returns_all_states_newest_first(
    db_session: AsyncSession,
) -> None:
    repo = StoryRepository(db_session)
    now = datetime.now(UTC)
    await _add_story(
        db_session,
        title="ended",
        published_at=now - timedelta(hours=3),
        expires_at=now - timedelta(minutes=5),
        is_active=True,
    )
    await _add_story(
        db_session,
        title="active",
        published_at=now - timedelta(hours=2),
        expires_at=now + timedelta(hours=4),
        is_active=True,
    )
    await _add_story(
        db_session,
        title="scheduled",
        published_at=now + timedelta(hours=2),
        expires_at=now + timedelta(hours=6),
        is_active=True,
    )
    await _add_story(
        db_session,
        title="switched_off",
        published_at=now - timedelta(hours=1),
        expires_at=now + timedelta(hours=4),
        is_active=False,
    )

    stories = await repo.get_all_for_admin()
    assert [story.title for story in stories] == [
        "scheduled",
        "switched_off",
        "active",
        "ended",
    ]


@pytest.mark.asyncio
async def test_get_all_for_admin_tie_breaks_by_created_at_then_id_desc(
    db_session: AsyncSession,
) -> None:
    repo = StoryRepository(db_session)
    shared_published = datetime.now(UTC) - timedelta(hours=1)
    shared_expires = shared_published + timedelta(hours=10)
    id_a, id_b, id_c, id_d = sorted(uuid.uuid4() for _ in range(4))

    # Insert out of expected order; older_created has the largest UUID so only
    # created_at DESC places it last.
    await _add_story(
        db_session,
        story_id=id_b,
        title="tie_low",
        published_at=shared_published,
        expires_at=shared_expires,
        created_at=shared_published - timedelta(hours=3),
    )
    await _add_story(
        db_session,
        story_id=id_d,
        title="older_created",
        published_at=shared_published,
        expires_at=shared_expires,
        created_at=shared_published - timedelta(hours=5),
    )
    await _add_story(
        db_session,
        story_id=id_c,
        title="tie_high",
        published_at=shared_published,
        expires_at=shared_expires,
        created_at=shared_published - timedelta(hours=3),
    )
    await _add_story(
        db_session,
        story_id=id_a,
        title="newer_created",
        published_at=shared_published,
        expires_at=shared_expires,
        created_at=shared_published - timedelta(hours=1),
    )

    stories = await repo.get_all_for_admin()
    assert [story.title for story in stories] == [
        "newer_created",
        "tie_high",
        "tie_low",
        "older_created",
    ]


@pytest.mark.asyncio
async def test_get_all_for_admin_respects_offset_and_limit(
    db_session: AsyncSession,
) -> None:
    repo = StoryRepository(db_session)
    now = datetime.now(UTC)
    for index in reversed(range(5)):
        await _add_story(
            db_session,
            title=f"s{index}",
            published_at=now - timedelta(hours=index),
            expires_at=now + timedelta(hours=12),
            is_active=index % 2 == 0,
        )

    page = await repo.get_all_for_admin(offset=1, limit=2)
    assert [story.title for story in page] == ["s1", "s2"]

    tail = await repo.get_all_for_admin(offset=4, limit=5)
    assert [story.title for story in tail] == ["s4"]

    empty = await repo.get_all_for_admin(offset=10, limit=5)
    assert empty == []


@pytest.mark.asyncio
async def test_get_active_excludes_scheduled_ended_and_inactive_stories(
    db_session: AsyncSession,
) -> None:
    repo = StoryRepository(db_session)
    now = datetime.now(UTC)
    await _add_story(
        db_session,
        title="scheduled",
        published_at=now + timedelta(hours=2),
        expires_at=now + timedelta(hours=6),
        is_active=True,
    )
    await _add_story(
        db_session,
        title="active",
        published_at=now - timedelta(hours=1),
        expires_at=now + timedelta(hours=4),
        is_active=True,
    )
    await _add_story(
        db_session,
        title="ended",
        published_at=now - timedelta(hours=3),
        expires_at=now - timedelta(minutes=5),
        is_active=True,
    )
    await _add_story(
        db_session,
        title="switched_off",
        published_at=now - timedelta(hours=2),
        expires_at=now + timedelta(hours=4),
        is_active=False,
    )

    active = await repo.get_active()
    assert [story.title for story in active] == ["active"]


@pytest.mark.asyncio
async def test_list_all_stories_localizes_en_and_forwards_pagination() -> None:
    mock_uow = AsyncMock()
    mock_uow.stories = AsyncMock()
    now = datetime.now(UTC)
    localized_dto = _build_story_dto(
        title="Русский заголовок",
        title_en="English title",
        short_text="Русский текст",
        short_text_en="English text",
        is_active=True,
        published_at=now + timedelta(hours=1),
        expires_at=now + timedelta(hours=5),
    )
    fallback_dto = _build_story_dto(
        title="Только русский",
        title_en=None,
        short_text="Описание без перевода",
        short_text_en=None,
        is_active=False,
        published_at=now - timedelta(hours=3),
        expires_at=now - timedelta(hours=1),
    )
    mock_uow.stories.get_all_for_admin.return_value = [localized_dto, fallback_dto]

    service = StoryService(mock_uow)
    result = await service.list_all_stories(locale="en", offset=5, limit=25)

    mock_uow.stories.get_all_for_admin.assert_awaited_once_with(offset=5, limit=25)
    mock_uow.stories.get_active.assert_not_awaited()
    assert len(result) == 2
    assert result[0].title == "English title"
    assert result[0].short_text == "English text"
    assert result[1].title == "Только русский"
    assert result[1].short_text == "Описание без перевода"
    assert result[1].is_active is False


@pytest.mark.asyncio
async def test_list_all_stories_localizes_ru_and_forwards_pagination() -> None:
    mock_uow = AsyncMock()
    mock_uow.stories = AsyncMock()
    dto = _build_story_dto(
        title="Русский заголовок",
        title_en="English title",
        short_text="Русский текст",
        short_text_en="English text",
        is_active=False,
    )
    mock_uow.stories.get_all_for_admin.return_value = [dto]

    service = StoryService(mock_uow)
    result = await service.list_all_stories(locale="ru", offset=0, limit=10)

    mock_uow.stories.get_all_for_admin.assert_awaited_once_with(offset=0, limit=10)
    mock_uow.stories.get_active.assert_not_awaited()
    assert len(result) == 1
    assert result[0].title == "Русский заголовок"
    assert result[0].short_text == "Русский текст"


@pytest.mark.asyncio
async def test_stories_all_requires_authentication(async_client: AsyncClient) -> None:
    response = await async_client.get("/stories/all")
    assert response.status_code == 401


@pytest.mark.asyncio
@pytest.mark.parametrize("role", ["student", "teacher"])
async def test_stories_all_forbids_student_and_teacher(
    async_client: AsyncClient, user_factory, role: str
) -> None:
    password = f"RolePass-{uuid.uuid4().hex[:8]}!"
    hashed = await get_password_hash(password)
    user = await user_factory(role=role, hashed_password=hashed)
    headers = await _login(async_client, user.email, password)

    response = await async_client.get("/stories/all", headers=headers)
    assert response.status_code == 403


@pytest.mark.asyncio
async def test_stories_all_admin_returns_all_states_newest_first_private_no_store(
    async_client: AsyncClient, user_factory, story_factory, fake_cache
) -> None:
    _ = fake_cache
    password = f"AdminPass-{uuid.uuid4().hex[:8]}!"
    admin = await user_factory(
        role="admin", hashed_password=await get_password_hash(password)
    )
    headers = await _login(async_client, admin.email, password)

    now = datetime.now(UTC)
    ended = await story_factory(
        title="Ended",
        published_at=now - timedelta(hours=3),
        expires_at=now - timedelta(minutes=5),
        is_active=True,
    )
    active = await story_factory(
        title="Active",
        published_at=now - timedelta(hours=2),
        expires_at=now + timedelta(hours=4),
        is_active=True,
    )
    scheduled = await story_factory(
        title="Scheduled",
        published_at=now + timedelta(hours=2),
        expires_at=now + timedelta(hours=6),
        is_active=True,
    )
    switched_off = await story_factory(
        title="Switched Off",
        published_at=now - timedelta(hours=1),
        expires_at=now + timedelta(hours=4),
        is_active=False,
    )

    response = await async_client.get("/stories/all", headers=headers)
    assert response.status_code == 200
    _assert_private_no_store(response)
    payload = response.json()
    assert [item["id"] for item in payload] == [
        str(scheduled.id),
        str(switched_off.id),
        str(active.id),
        str(ended.id),
    ]


@pytest.mark.asyncio
async def test_stories_all_admin_localizes_by_accept_language(
    async_client: AsyncClient, user_factory, story_factory, fake_cache
) -> None:
    _ = fake_cache
    password = f"AdminPass-{uuid.uuid4().hex[:8]}!"
    admin = await user_factory(
        role="admin", hashed_password=await get_password_hash(password)
    )
    headers = await _login(async_client, admin.email, password)

    now = datetime.now(UTC)
    await story_factory(
        title="Русский заголовок",
        title_en="English title",
        short_text="Русское описание",
        short_text_en="English description",
        published_at=now - timedelta(minutes=5),
        expires_at=now + timedelta(hours=2),
        is_active=False,
    )

    en_response = await async_client.get(
        "/stories/all", headers={**headers, "Accept-Language": "en"}
    )
    assert en_response.status_code == 200
    _assert_private_no_store(en_response)
    en_payload = en_response.json()
    assert len(en_payload) == 1
    assert en_payload[0]["title"] == "English title"
    assert en_payload[0]["short_text"] == "English description"

    ru_response = await async_client.get(
        "/stories/all", headers={**headers, "Accept-Language": "ru"}
    )
    assert ru_response.status_code == 200
    _assert_private_no_store(ru_response)
    ru_payload = ru_response.json()
    assert len(ru_payload) == 1
    assert ru_payload[0]["title"] == "Русский заголовок"
    assert ru_payload[0]["short_text"] == "Русское описание"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "params",
    [
        {"limit": 0},
        {"limit": 201},
        {"offset": -1},
        {"offset": 100001},
    ],
)
async def test_stories_all_rejects_out_of_bounds_pagination(
    async_client: AsyncClient, user_factory, params: dict[str, int]
) -> None:
    password = f"AdminPass-{uuid.uuid4().hex[:8]}!"
    admin = await user_factory(
        role="admin", hashed_password=await get_password_hash(password)
    )
    headers = await _login(async_client, admin.email, password)

    response = await async_client.get("/stories/all", params=params, headers=headers)
    assert response.status_code == 422


@pytest.mark.asyncio
async def test_stories_all_applies_limit_and_offset(
    async_client: AsyncClient, user_factory, story_factory, fake_cache
) -> None:
    _ = fake_cache
    password = f"AdminPass-{uuid.uuid4().hex[:8]}!"
    admin = await user_factory(
        role="admin", hashed_password=await get_password_hash(password)
    )
    headers = await _login(async_client, admin.email, password)

    now = datetime.now(UTC)
    created = []
    for index in reversed(range(4)):
        story = await story_factory(
            title=f"Story {index}",
            published_at=now - timedelta(hours=index),
            expires_at=now + timedelta(hours=10),
            is_active=index % 2 == 0,
        )
        created.append(story)
    # Reverse so ordered matches published_at DESC: index 0, 1, 2, 3.
    ordered = list(reversed(created))

    response = await async_client.get(
        "/stories/all", params={"limit": 2, "offset": 1}, headers=headers
    )
    assert response.status_code == 200
    _assert_private_no_store(response)
    assert [item["id"] for item in response.json()] == [
        str(ordered[1].id),
        str(ordered[2].id),
    ]


@pytest.mark.asyncio
async def test_public_stories_list_keeps_only_active_with_public_cache_control(
    async_client: AsyncClient, story_factory, fake_cache
) -> None:
    _ = fake_cache
    now = datetime.now(UTC)
    await story_factory(
        title="Scheduled",
        published_at=now + timedelta(hours=2),
        expires_at=now + timedelta(hours=6),
        is_active=True,
    )
    active = await story_factory(
        title="Active",
        published_at=now - timedelta(hours=1),
        expires_at=now + timedelta(hours=4),
        is_active=True,
    )
    await story_factory(
        title="Ended",
        published_at=now - timedelta(hours=3),
        expires_at=now - timedelta(minutes=5),
        is_active=True,
    )
    await story_factory(
        title="Switched Off",
        published_at=now - timedelta(hours=2),
        expires_at=now + timedelta(hours=4),
        is_active=False,
    )

    response = await async_client.get("/stories")
    assert response.status_code == 200
    cache_control = response.headers.get("Cache-Control", "").lower()
    assert "public" in cache_control
    assert "max-age=180" in cache_control
    assert [item["id"] for item in response.json()] == [str(active.id)]


def test_stories_all_route_uses_canonical_dishka_admin_dependency() -> None:
    app_root = Path(__file__).resolve().parents[1] / "app"
    inventory = build_inventory(app_root)
    route_id = "app.api.stories:list_all_stories:GET:/all"
    matches = [route for route in inventory["routes"] if route["id"] == route_id]
    assert len(matches) == 1
    route = matches[0]
    assert route["ownership"] == "canonical_dishka"
    assert (
        "app.api.deps.auth.get_current_admin_user_from_dishka"
        in route["dishka_dependencies"]
    )
    assert route["legacy_dependencies"] == []
