"""Checks that event mutations refresh cached statistics responses."""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock

import pytest

import app.models as models
from app.auth.security import get_password_hash
from app.core.config import settings
from app.deps.cache import MemoryCache, NullCache, set_cache_backend
from app.repositories.unit_of_work import uow_from_session
from app.schemas import schemas
from app.schemas.dtos.event import EventDTO
from app.services import attendance_tokens
from app.services.event_service import EventService


@pytest.fixture
def memory_cache(monkeypatch: pytest.MonkeyPatch) -> Iterator[MemoryCache]:
    monkeypatch.setattr(settings, "cache_enabled", True)
    cache = MemoryCache(default_ttl=180)
    set_cache_backend(cache)
    try:
        yield cache
    finally:
        set_cache_backend(None)


async def _login(async_client, email: str, password: str) -> None:
    response = await async_client.post(
        "/auth/login",
        data={"username": email, "password": password},
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert response.status_code == 200


async def _seed_attended_event(db_session, user_factory, async_client):
    now = datetime.now(UTC)
    admin = await user_factory(role="admin")
    password = f"StatsEvt!{uuid.uuid4().hex[:8]}"
    student = await user_factory(
        hashed_password=await get_password_hash(password),
        is_active=True,
    )
    starts_at = now - timedelta(days=2)
    event = models.Event(
        title="Original Seminar",
        description="Initial description",
        location="Hall A",
        event_type="lecture",
        starts_at=starts_at,
        ends_at=starts_at + timedelta(hours=2),
        created_by=admin.id,
        is_active=True,
    )
    db_session.add(event)
    await db_session.flush()

    secret = attendance_tokens.generate_secret()
    db_session.add(
        models.EventAttendance(
            user_id=student.id,
            event_id=event.id,
            registered_at=starts_at - timedelta(minutes=30),
            qr_secret=secret,
            qr_hmac=attendance_tokens.compute_secret_hmac(secret),
        )
    )
    await db_session.commit()
    await _login(async_client, student.email, password)
    return admin, event


async def _warm_stats(async_client) -> tuple[dict[str, dict], dict[str, str]]:
    paths = {
        "attendance": "/stats/attendance",
        "participation": "/stats/participation",
        "summary": "/stats/summary",
    }
    payloads: dict[str, dict] = {}
    etags: dict[str, str] = {}
    for name, path in paths.items():
        first = await async_client.get(path)
        assert first.status_code == 200
        etag = first.headers["etag"]
        repeated = await async_client.get(path, headers={"If-None-Match": etag})
        assert repeated.status_code == 304
        payloads[name] = first.json()
        etags[name] = etag
    return payloads, etags


def _make_event_dto(
    event_id: uuid.UUID,
    user_id: uuid.UUID,
    *,
    title: str = "Unit Event",
    location: str = "Room 101",
    starts_at: datetime,
    ends_at: datetime,
    is_active: bool = True,
) -> EventDTO:
    return EventDTO(
        id=event_id,
        title=title,
        title_en=None,
        description="Details",
        description_en=None,
        location=location,
        location_en=None,
        event_type="lecture",
        event_type_en=None,
        starts_at=starts_at,
        ends_at=ends_at,
        created_by=user_id,
        created_at=datetime.now(UTC),
        is_active=is_active,
        speaker=None,
        image_url=None,
        about=None,
        about_en=None,
    )


def _mock_event_service(
    *,
    created: EventDTO | None = None,
    existing: EventDTO | None = None,
    updated: EventDTO | None = None,
) -> EventService:
    repo = AsyncMock()
    repo.create.return_value = created
    repo.get.return_value = existing
    repo.get_for_edit.return_value = existing
    repo.update.return_value = updated
    repo.get_event_file_urls.return_value = []
    repo.delete_event_files.return_value = []
    repo.delete.return_value = True

    uow = AsyncMock()
    uow.events = repo
    uow.session = MagicMock()
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=None)
    uow.commit = AsyncMock()
    return EventService(uow=uow)


@pytest.mark.asyncio
async def test_create_active_past_event_invalidates_attendance_and_summary_stats(
    memory_cache, async_client, db_session, user_factory
) -> None:
    admin, _ = await _seed_attended_event(db_session, user_factory, async_client)
    payloads, etags = await _warm_stats(async_client)
    assert payloads["attendance"]["total"] == 1
    assert payloads["summary"]["attendance"]["total"] == 1

    now = datetime.now(UTC)
    service = EventService(uow_from_session(db_session))
    await service.create_event(
        schemas.EventCreate(
            title="Past Workshop",
            description="Added after warmup",
            location="Hall B",
            event_type="workshop",
            starts_at=now - timedelta(days=1),
            ends_at=now - timedelta(days=1) + timedelta(hours=2),
        ),
        admin.id,
    )

    attendance = await async_client.get(
        "/stats/attendance", headers={"If-None-Match": etags["attendance"]}
    )
    summary = await async_client.get(
        "/stats/summary", headers={"If-None-Match": etags["summary"]}
    )
    assert attendance.status_code == 200
    assert attendance.json()["total"] == 2
    assert summary.status_code == 200
    assert summary.json()["attendance"]["total"] == 2


@pytest.mark.asyncio
async def test_update_event_title_invalidates_affected_stats(
    memory_cache, async_client, db_session, user_factory
) -> None:
    _, event = await _seed_attended_event(db_session, user_factory, async_client)
    _, etags = await _warm_stats(async_client)

    service = EventService(uow_from_session(db_session))
    await service.update_event(event.id, schemas.EventUpdate(title="Renamed Seminar"))

    attendance = await async_client.get(
        "/stats/attendance", headers={"If-None-Match": etags["attendance"]}
    )
    participation = await async_client.get(
        "/stats/participation", headers={"If-None-Match": etags["participation"]}
    )
    summary = await async_client.get(
        "/stats/summary", headers={"If-None-Match": etags["summary"]}
    )
    assert attendance.status_code == 200
    assert attendance.json()["recent"][0]["course"] == "Renamed Seminar"
    assert participation.status_code == 200
    assert participation.json()["recent"][0]["title"] == "Renamed Seminar"
    assert summary.status_code == 200
    assert summary.json()["attendance"]["recent"][0]["course"] == "Renamed Seminar"
    assert summary.json()["participation"]["recent"][0]["title"] == "Renamed Seminar"


@pytest.mark.asyncio
async def test_update_event_is_active_invalidates_affected_stats(
    memory_cache, async_client, db_session, user_factory
) -> None:
    _, event = await _seed_attended_event(db_session, user_factory, async_client)
    _, etags = await _warm_stats(async_client)

    service = EventService(uow_from_session(db_session))
    await service.update_event(event.id, schemas.EventUpdate(is_active=False))

    attendance = await async_client.get(
        "/stats/attendance", headers={"If-None-Match": etags["attendance"]}
    )
    participation = await async_client.get(
        "/stats/participation", headers={"If-None-Match": etags["participation"]}
    )
    summary = await async_client.get(
        "/stats/summary", headers={"If-None-Match": etags["summary"]}
    )
    assert attendance.status_code == 200
    assert attendance.json()["total"] == 0
    assert attendance.json()["present"] == 0
    assert participation.status_code == 200
    assert participation.json()["events"] == 0
    assert summary.status_code == 200
    assert summary.json()["attendance"]["total"] == 0
    assert summary.json()["participation"]["events"] == 0


@pytest.mark.asyncio
async def test_update_event_ends_at_invalidates_participation_and_summary_stats(
    memory_cache, async_client, db_session, user_factory
) -> None:
    _, event = await _seed_attended_event(db_session, user_factory, async_client)
    payloads, etags = await _warm_stats(async_client)
    assert payloads["participation"]["hours"] == pytest.approx(2.0)

    service = EventService(uow_from_session(db_session))
    await service.update_event(
        event.id,
        schemas.EventUpdate(
            starts_at=event.starts_at,
            ends_at=event.ends_at + timedelta(hours=2),
        ),
    )

    participation = await async_client.get(
        "/stats/participation", headers={"If-None-Match": etags["participation"]}
    )
    summary = await async_client.get(
        "/stats/summary", headers={"If-None-Match": etags["summary"]}
    )
    assert participation.status_code == 200
    assert participation.json()["hours"] == pytest.approx(4.0)
    assert summary.status_code == 200
    assert summary.json()["participation"]["hours"] == pytest.approx(4.0)


@pytest.mark.asyncio
async def test_update_event_type_invalidates_participation_and_summary_stats(
    memory_cache, async_client, db_session, user_factory
) -> None:
    _, event = await _seed_attended_event(db_session, user_factory, async_client)
    _, etags = await _warm_stats(async_client)

    service = EventService(uow_from_session(db_session))
    await service.update_event(event.id, schemas.EventUpdate(event_type="workshop"))

    participation = await async_client.get(
        "/stats/participation", headers={"If-None-Match": etags["participation"]}
    )
    summary = await async_client.get(
        "/stats/summary", headers={"If-None-Match": etags["summary"]}
    )
    assert participation.status_code == 200
    assert participation.json()["recent"][0]["role"] == "workshop"
    assert summary.status_code == 200
    assert summary.json()["participation"]["recent"][0]["role"] == "workshop"


@pytest.mark.asyncio
async def test_delete_event_invalidates_all_affected_stats(
    memory_cache, async_client, db_session, user_factory
) -> None:
    _, event = await _seed_attended_event(db_session, user_factory, async_client)
    _, etags = await _warm_stats(async_client)

    service = EventService(uow_from_session(db_session))
    assert await service.delete_event(event.id) is True

    attendance = await async_client.get(
        "/stats/attendance", headers={"If-None-Match": etags["attendance"]}
    )
    participation = await async_client.get(
        "/stats/participation", headers={"If-None-Match": etags["participation"]}
    )
    summary = await async_client.get(
        "/stats/summary", headers={"If-None-Match": etags["summary"]}
    )
    assert attendance.status_code == 200
    assert attendance.json()["total"] == 0
    assert attendance.json()["present"] == 0
    assert participation.status_code == 200
    assert participation.json()["events"] == 0
    assert summary.status_code == 200
    assert summary.json()["attendance"]["total"] == 0
    assert summary.json()["participation"]["events"] == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["future", "inactive"])
async def test_create_event_leaves_stats_cache_for_future_or_inactive_event(
    memory_cache: MemoryCache, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    now = datetime.now(UTC)
    starts_at = now + timedelta(days=2) if case == "future" else now - timedelta(days=2)
    ends_at = starts_at + timedelta(hours=2)
    user_id = uuid.uuid4()
    created = _make_event_dto(
        uuid.uuid4(),
        user_id,
        starts_at=starts_at,
        ends_at=ends_at,
        is_active=case != "inactive",
    )
    service = _mock_event_service(created=created)
    set_spy = AsyncMock(wraps=memory_cache.set)
    invalidate_spy = AsyncMock(wraps=memory_cache.invalidate)
    monkeypatch.setattr(memory_cache, "set", set_spy)
    monkeypatch.setattr(memory_cache, "invalidate", invalidate_spy)

    await service.create_event(
        schemas.EventCreate(
            title="Unit Event",
            description="Details",
            location="Room 101",
            event_type="lecture",
            starts_at=starts_at,
            ends_at=ends_at,
        ),
        user_id,
    )

    set_spy.assert_not_awaited()
    invalidate_spy.assert_not_awaited()


@pytest.mark.asyncio
async def test_update_event_location_leaves_stats_cache(
    memory_cache: MemoryCache, monkeypatch: pytest.MonkeyPatch
) -> None:
    now = datetime.now(UTC)
    event_id = uuid.uuid4()
    user_id = uuid.uuid4()
    existing = _make_event_dto(
        event_id,
        user_id,
        location="Room 101",
        starts_at=now - timedelta(days=2),
        ends_at=now - timedelta(days=2) + timedelta(hours=2),
    )
    updated = existing.model_copy(update={"location": "Room 404"})
    service = _mock_event_service(existing=existing, updated=updated)
    set_spy = AsyncMock(wraps=memory_cache.set)
    invalidate_spy = AsyncMock(wraps=memory_cache.invalidate)
    monkeypatch.setattr(memory_cache, "set", set_spy)
    monkeypatch.setattr(memory_cache, "invalidate", invalidate_spy)

    result = await service.update_event(
        event_id, schemas.EventUpdate(location="Room 404")
    )

    assert result.location == "Room 404"
    set_spy.assert_not_awaited()
    invalidate_spy.assert_not_awaited()


@pytest.mark.asyncio
async def test_event_mutations_with_null_cache_succeed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    null_cache = NullCache()
    set_spy = AsyncMock(wraps=null_cache.set)
    invalidate_spy = AsyncMock(wraps=null_cache.invalidate)
    monkeypatch.setattr(null_cache, "set", set_spy)
    monkeypatch.setattr(null_cache, "invalidate", invalidate_spy)
    monkeypatch.setattr(settings, "cache_enabled", False)
    set_cache_backend(null_cache)
    try:
        now = datetime.now(UTC)
        event_id = uuid.uuid4()
        user_id = uuid.uuid4()
        existing = _make_event_dto(
            event_id,
            user_id,
            title="Active Event",
            starts_at=now - timedelta(days=2),
            ends_at=now - timedelta(days=2) + timedelta(hours=2),
        )
        updated = existing.model_copy(update={"title": "Renamed Event"})
        service = _mock_event_service(
            created=existing, existing=existing, updated=updated
        )

        created = await service.create_event(
            schemas.EventCreate(
                title="Active Event",
                description="Details",
                location="Room 101",
                event_type="lecture",
                starts_at=existing.starts_at,
                ends_at=existing.ends_at,
            ),
            user_id,
        )
        saved = await service.update_event(
            event_id, schemas.EventUpdate(title="Renamed Event")
        )
        deleted = await service.delete_event(event_id)

        assert created.id == event_id
        assert saved.title == "Renamed Event"
        assert deleted is True
        set_spy.assert_not_awaited()
        invalidate_spy.assert_not_awaited()
    finally:
        set_cache_backend(None)
