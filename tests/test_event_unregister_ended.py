"""Tests for rejecting event unregistration once an event has ended."""

from __future__ import annotations

import json
import uuid
from datetime import UTC, datetime, timedelta, timezone, tzinfo
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Self
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

import app.models as models
from app.auth.security import get_password_hash
from app.core.localization import translate
from app.schemas import schemas
from app.services.event_service import EventService
from scripts.check_route_dependency_inventory import build_inventory

_SERVICE_MODULE = "app.services.event_service"
_REPO_ROOT = Path(__file__).resolve().parents[1]
_UNREGISTER_ROUTE_ID = "app.api.events:unregister_event:DELETE:/attendance"
_FROZEN_NOW = datetime(2026, 12, 29, 12, 0, 0, tzinfo=UTC)
_PLUS_THREE = timezone(timedelta(hours=3))


def _make_frozen_clock(frozen_now: datetime) -> type[datetime]:
    """Return a datetime subclass whose now() always returns frozen_now."""
    if frozen_now.tzinfo is None:
        raise ValueError("frozen_now must be timezone-aware")

    class _FrozenClock(datetime):
        @classmethod
        def now(cls, tz: tzinfo | None = None) -> Self:
            target = (
                frozen_now.replace(tzinfo=None)
                if tz is None
                else frozen_now.astimezone(tz)
            )
            return cls(
                target.year,
                target.month,
                target.day,
                target.hour,
                target.minute,
                target.second,
                target.microsecond,
                tzinfo=target.tzinfo,
            )

    return _FrozenClock


def _as_utc(value: datetime) -> datetime:
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)


async def _login(async_client: Any, email: str, password: str) -> dict[str, str]:
    response = await async_client.post(
        "/auth/login",
        data={"username": email, "password": password},
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert response.status_code == status.HTTP_200_OK
    token = response.cookies.get("access_token_v2")
    async_client.cookies.delete("access_token_v2")
    csrf_refresh = await async_client.get("/auth/csrf-cookie")
    assert csrf_refresh.status_code == status.HTTP_200_OK
    return {"Authorization": f"Bearer {token}", "X-Query-Budget": "15"}


async def _create_registered_event(
    async_client: Any,
    db_session: AsyncSession,
    user_factory: Any,
    *,
    locale: str = "en",
) -> tuple[models.Event, models.User, dict[str, str]]:
    password = f"AttendPass-{uuid.uuid4().hex[:8]}!"
    student = await user_factory(
        hashed_password=await get_password_hash(password),
        is_active=True,
    )
    admin = await user_factory(role="admin")

    now = datetime.now(UTC)
    event = models.Event(
        title="Unregister boundary event",
        starts_at=now - timedelta(hours=1),
        ends_at=now + timedelta(minutes=10),
        created_by=admin.id,
        is_active=True,
    )
    db_session.add(event)
    await db_session.commit()
    await db_session.refresh(event)

    auth_headers = await _login(async_client, student.email, password)
    headers = {**auth_headers, "Accept-Language": locale}
    response = await async_client.post(
        "/events/attendance",
        headers=headers,
        json={"event_id": str(event.id)},
    )
    assert response.status_code == status.HTTP_200_OK
    return event, student, headers


async def _find_attendance(
    db_session: AsyncSession,
    event_id: uuid.UUID,
    user_id: uuid.UUID,
) -> models.EventAttendance | None:
    db_session.expire_all()
    result = await db_session.execute(
        select(models.EventAttendance).where(
            models.EventAttendance.event_id == event_id,
            models.EventAttendance.user_id == user_id,
        )
    )
    return result.scalar_one_or_none()


@pytest.fixture
def service_harness() -> tuple[EventService, MagicMock, AsyncMock]:
    repo = AsyncMock()
    uow = MagicMock()
    uow.events = repo
    uow.session = MagicMock()
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=False)
    uow.commit = AsyncMock()
    uow.rollback = AsyncMock()
    return EventService(uow), uow, repo


@pytest.fixture
def external_calls():
    with (
        patch(f"{_SERVICE_MODULE}.sync_event_attendee", new=AsyncMock()) as sync,
        patch(
            f"{_SERVICE_MODULE}.stats_cache.invalidate_user_stats_cache",
            new=AsyncMock(),
        ) as invalidate,
        patch(
            f"{_SERVICE_MODULE}.events_cache_version",
            new=MagicMock(increment=AsyncMock()),
        ) as cache_version,
    ):
        yield sync, invalidate, cache_version


def _assert_unregister_succeeded(
    result: dict[str, bool],
    data: schemas.EventAttendanceCreate,
    user_id: uuid.UUID,
    uow: MagicMock,
    repo: AsyncMock,
    sync: AsyncMock,
    invalidate: AsyncMock,
    cache_version: MagicMock,
) -> None:
    assert result == {"ok": True}
    repo.get_for_registration.assert_awaited_once_with(data.event_id)
    repo.delete_attendance.assert_awaited_once_with(data.event_id, user_id)
    uow.commit.assert_awaited_once_with()
    cache_version.increment.assert_awaited_once_with()
    sync.assert_awaited_once_with(data.event_id, user_id, attending=False)
    invalidate.assert_awaited_once_with(
        user_ids=user_id,
        kinds=("attendance", "participation"),
    )


def _assert_unregister_blocked(
    data: schemas.EventAttendanceCreate,
    uow: MagicMock,
    repo: AsyncMock,
    sync: AsyncMock,
    invalidate: AsyncMock,
    cache_version: MagicMock,
) -> None:
    repo.get_for_registration.assert_awaited_once_with(data.event_id)
    repo.delete_attendance.assert_not_awaited()
    uow.commit.assert_not_awaited()
    cache_version.increment.assert_not_awaited()
    sync.assert_not_awaited()
    invalidate.assert_not_awaited()


@pytest.mark.asyncio
async def test_unregister_one_microsecond_before_end_succeeds(
    service_harness: tuple[EventService, MagicMock, AsyncMock],
    external_calls: tuple[AsyncMock, AsyncMock, MagicMock],
) -> None:
    service, uow, repo = service_harness
    sync, invalidate, cache_version = external_calls
    repo.get_for_registration.return_value = SimpleNamespace(
        is_active=True,
        ends_at=_FROZEN_NOW + timedelta(microseconds=1),
    )
    repo.delete_attendance.return_value = True
    data = schemas.EventAttendanceCreate(event_id=uuid.uuid4())
    user_id = uuid.uuid4()

    with patch(f"{_SERVICE_MODULE}.datetime", _make_frozen_clock(_FROZEN_NOW)):
        result = await service.unregister_attendance(data, user_id)

    _assert_unregister_succeeded(
        result, data, user_id, uow, repo, sync, invalidate, cache_version
    )


@pytest.mark.asyncio
async def test_unregister_at_exact_end_raises_closed(
    service_harness: tuple[EventService, MagicMock, AsyncMock],
    external_calls: tuple[AsyncMock, AsyncMock, MagicMock],
) -> None:
    service, uow, repo = service_harness
    sync, invalidate, cache_version = external_calls
    repo.get_for_registration.return_value = SimpleNamespace(
        is_active=True,
        ends_at=_FROZEN_NOW,
    )
    repo.delete_attendance.return_value = True
    data = schemas.EventAttendanceCreate(event_id=uuid.uuid4())
    user_id = uuid.uuid4()

    with (
        patch(f"{_SERVICE_MODULE}.datetime", _make_frozen_clock(_FROZEN_NOW)),
        pytest.raises(ValueError, match=r"^unregister_closed$"),
    ):
        await service.unregister_attendance(data, user_id)

    _assert_unregister_blocked(data, uow, repo, sync, invalidate, cache_version)


@pytest.mark.asyncio
async def test_unregister_after_end_raises_closed(
    service_harness: tuple[EventService, MagicMock, AsyncMock],
    external_calls: tuple[AsyncMock, AsyncMock, MagicMock],
) -> None:
    service, uow, repo = service_harness
    sync, invalidate, cache_version = external_calls
    repo.get_for_registration.return_value = SimpleNamespace(
        is_active=True,
        ends_at=_FROZEN_NOW - timedelta(seconds=1),
    )
    repo.delete_attendance.return_value = True
    data = schemas.EventAttendanceCreate(event_id=uuid.uuid4())
    user_id = uuid.uuid4()

    with (
        patch(f"{_SERVICE_MODULE}.datetime", _make_frozen_clock(_FROZEN_NOW)),
        pytest.raises(ValueError, match=r"^unregister_closed$"),
    ):
        await service.unregister_attendance(data, user_id)

    _assert_unregister_blocked(data, uow, repo, sync, invalidate, cache_version)


@pytest.mark.asyncio
async def test_unregister_inactive_event_before_end_succeeds(
    service_harness: tuple[EventService, MagicMock, AsyncMock],
    external_calls: tuple[AsyncMock, AsyncMock, MagicMock],
) -> None:
    service, uow, repo = service_harness
    sync, invalidate, cache_version = external_calls
    repo.get_for_registration.return_value = SimpleNamespace(
        is_active=False,
        ends_at=_FROZEN_NOW + timedelta(minutes=5),
    )
    repo.delete_attendance.return_value = True
    data = schemas.EventAttendanceCreate(event_id=uuid.uuid4())
    user_id = uuid.uuid4()

    with patch(f"{_SERVICE_MODULE}.datetime", _make_frozen_clock(_FROZEN_NOW)):
        result = await service.unregister_attendance(data, user_id)

    _assert_unregister_succeeded(
        result, data, user_id, uow, repo, sync, invalidate, cache_version
    )


@pytest.mark.asyncio
async def test_unregister_inactive_event_at_end_raises_closed(
    service_harness: tuple[EventService, MagicMock, AsyncMock],
    external_calls: tuple[AsyncMock, AsyncMock, MagicMock],
) -> None:
    service, uow, repo = service_harness
    sync, invalidate, cache_version = external_calls
    repo.get_for_registration.return_value = SimpleNamespace(
        is_active=False,
        ends_at=_FROZEN_NOW,
    )
    repo.delete_attendance.return_value = True
    data = schemas.EventAttendanceCreate(event_id=uuid.uuid4())
    user_id = uuid.uuid4()

    with (
        patch(f"{_SERVICE_MODULE}.datetime", _make_frozen_clock(_FROZEN_NOW)),
        pytest.raises(ValueError, match=r"^unregister_closed$"),
    ):
        await service.unregister_attendance(data, user_id)

    _assert_unregister_blocked(data, uow, repo, sync, invalidate, cache_version)


@pytest.mark.asyncio
async def test_unregister_naive_utc_before_end_succeeds(
    service_harness: tuple[EventService, MagicMock, AsyncMock],
    external_calls: tuple[AsyncMock, AsyncMock, MagicMock],
) -> None:
    service, uow, repo = service_harness
    sync, invalidate, cache_version = external_calls
    repo.get_for_registration.return_value = SimpleNamespace(
        is_active=True,
        ends_at=(_FROZEN_NOW + timedelta(microseconds=1)).replace(tzinfo=None),
    )
    repo.delete_attendance.return_value = True
    data = schemas.EventAttendanceCreate(event_id=uuid.uuid4())
    user_id = uuid.uuid4()

    with patch(f"{_SERVICE_MODULE}.datetime", _make_frozen_clock(_FROZEN_NOW)):
        result = await service.unregister_attendance(data, user_id)

    _assert_unregister_succeeded(
        result, data, user_id, uow, repo, sync, invalidate, cache_version
    )


@pytest.mark.asyncio
async def test_unregister_naive_utc_at_end_raises_closed(
    service_harness: tuple[EventService, MagicMock, AsyncMock],
    external_calls: tuple[AsyncMock, AsyncMock, MagicMock],
) -> None:
    service, uow, repo = service_harness
    sync, invalidate, cache_version = external_calls
    repo.get_for_registration.return_value = SimpleNamespace(
        is_active=True,
        ends_at=_FROZEN_NOW.replace(tzinfo=None),
    )
    repo.delete_attendance.return_value = True
    data = schemas.EventAttendanceCreate(event_id=uuid.uuid4())
    user_id = uuid.uuid4()

    with (
        patch(f"{_SERVICE_MODULE}.datetime", _make_frozen_clock(_FROZEN_NOW)),
        pytest.raises(ValueError, match=r"^unregister_closed$"),
    ):
        await service.unregister_attendance(data, user_id)

    _assert_unregister_blocked(data, uow, repo, sync, invalidate, cache_version)


@pytest.mark.asyncio
async def test_unregister_non_utc_offset_at_end_raises_closed(
    service_harness: tuple[EventService, MagicMock, AsyncMock],
    external_calls: tuple[AsyncMock, AsyncMock, MagicMock],
) -> None:
    service, uow, repo = service_harness
    sync, invalidate, cache_version = external_calls
    repo.get_for_registration.return_value = SimpleNamespace(
        is_active=True,
        ends_at=_FROZEN_NOW.astimezone(_PLUS_THREE),
    )
    repo.delete_attendance.return_value = True
    data = schemas.EventAttendanceCreate(event_id=uuid.uuid4())
    user_id = uuid.uuid4()

    with (
        patch(f"{_SERVICE_MODULE}.datetime", _make_frozen_clock(_FROZEN_NOW)),
        pytest.raises(ValueError, match=r"^unregister_closed$"),
    ):
        await service.unregister_attendance(data, user_id)

    _assert_unregister_blocked(data, uow, repo, sync, invalidate, cache_version)


@pytest.mark.asyncio
async def test_unregister_non_utc_offset_before_end_succeeds(
    service_harness: tuple[EventService, MagicMock, AsyncMock],
    external_calls: tuple[AsyncMock, AsyncMock, MagicMock],
) -> None:
    service, uow, repo = service_harness
    sync, invalidate, cache_version = external_calls
    repo.get_for_registration.return_value = SimpleNamespace(
        is_active=True,
        ends_at=(_FROZEN_NOW + timedelta(seconds=1)).astimezone(_PLUS_THREE),
    )
    repo.delete_attendance.return_value = True
    data = schemas.EventAttendanceCreate(event_id=uuid.uuid4())
    user_id = uuid.uuid4()

    with patch(f"{_SERVICE_MODULE}.datetime", _make_frozen_clock(_FROZEN_NOW)):
        result = await service.unregister_attendance(data, user_id)

    _assert_unregister_succeeded(
        result, data, user_id, uow, repo, sync, invalidate, cache_version
    )


@pytest.mark.asyncio
async def test_unregister_missing_event_returns_false(
    service_harness: tuple[EventService, MagicMock, AsyncMock],
    external_calls: tuple[AsyncMock, AsyncMock, MagicMock],
) -> None:
    service, uow, repo = service_harness
    sync, invalidate, cache_version = external_calls
    repo.get_for_registration.return_value = None
    repo.delete_attendance.return_value = False
    data = schemas.EventAttendanceCreate(event_id=uuid.uuid4())
    user_id = uuid.uuid4()

    with patch(f"{_SERVICE_MODULE}.datetime", _make_frozen_clock(_FROZEN_NOW)):
        result = await service.unregister_attendance(data, user_id)

    assert result == {"ok": False}
    repo.get_for_registration.assert_awaited_once_with(data.event_id)
    repo.delete_attendance.assert_awaited_once_with(data.event_id, user_id)
    uow.commit.assert_not_awaited()
    cache_version.increment.assert_not_awaited()
    sync.assert_not_awaited()
    invalidate.assert_not_awaited()


@pytest.mark.asyncio
async def test_unregister_event_without_end_time_succeeds(
    service_harness: tuple[EventService, MagicMock, AsyncMock],
    external_calls: tuple[AsyncMock, AsyncMock, MagicMock],
) -> None:
    service, uow, repo = service_harness
    sync, invalidate, cache_version = external_calls
    repo.get_for_registration.return_value = SimpleNamespace(
        is_active=True,
        ends_at=None,
    )
    repo.delete_attendance.return_value = True
    data = schemas.EventAttendanceCreate(event_id=uuid.uuid4())
    user_id = uuid.uuid4()

    with patch(f"{_SERVICE_MODULE}.datetime", _make_frozen_clock(_FROZEN_NOW)):
        result = await service.unregister_attendance(data, user_id)

    _assert_unregister_succeeded(
        result, data, user_id, uow, repo, sync, invalidate, cache_version
    )


@pytest.mark.asyncio
async def test_delete_attendance_active_event_one_second_before_end_succeeds(
    async_client: Any,
    db_session: AsyncSession,
    user_factory: Any,
) -> None:
    event, student, headers = await _create_registered_event(
        async_client, db_session, user_factory, locale="en"
    )
    frozen_now = _as_utc(event.ends_at) - timedelta(seconds=1)

    with patch(f"{_SERVICE_MODULE}.datetime", _make_frozen_clock(frozen_now)):
        response = await async_client.request(
            "DELETE",
            "/events/attendance",
            json={"event_id": str(event.id)},
            headers=headers,
        )

    assert response.status_code == status.HTTP_200_OK
    assert response.json() == {"ok": True}
    assert await _find_attendance(db_session, event.id, student.id) is None


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "ru"])
async def test_delete_attendance_active_event_at_exact_end_returns_conflict(
    async_client: Any,
    db_session: AsyncSession,
    user_factory: Any,
    locale: str,
) -> None:
    event, student, headers = await _create_registered_event(
        async_client, db_session, user_factory, locale=locale
    )
    frozen_now = _as_utc(event.ends_at)

    with patch(f"{_SERVICE_MODULE}.datetime", _make_frozen_clock(frozen_now)):
        response = await async_client.request(
            "DELETE",
            "/events/attendance",
            json={"event_id": str(event.id)},
            headers=headers,
        )

    assert response.status_code == status.HTTP_409_CONFLICT
    assert response.json()["detail"] == translate(
        "errors.events.unregister_closed", locale=locale
    )
    assert await _find_attendance(db_session, event.id, student.id) is not None


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "ru"])
async def test_delete_attendance_active_event_after_end_returns_conflict(
    async_client: Any,
    db_session: AsyncSession,
    user_factory: Any,
    locale: str,
) -> None:
    event, student, headers = await _create_registered_event(
        async_client, db_session, user_factory, locale=locale
    )
    now = datetime.now(UTC)
    event.starts_at = now - timedelta(hours=2)
    event.ends_at = now - timedelta(seconds=1)
    await db_session.commit()
    await db_session.refresh(event)
    frozen_now = _as_utc(event.ends_at) + timedelta(seconds=1)

    with patch(f"{_SERVICE_MODULE}.datetime", _make_frozen_clock(frozen_now)):
        response = await async_client.request(
            "DELETE",
            "/events/attendance",
            json={"event_id": str(event.id)},
            headers=headers,
        )

    assert response.status_code == status.HTTP_409_CONFLICT
    assert response.json()["detail"] == translate(
        "errors.events.unregister_closed", locale=locale
    )
    assert await _find_attendance(db_session, event.id, student.id) is not None


@pytest.mark.asyncio
async def test_delete_attendance_inactive_event_before_end_succeeds(
    async_client: Any,
    db_session: AsyncSession,
    user_factory: Any,
) -> None:
    event, student, headers = await _create_registered_event(
        async_client, db_session, user_factory, locale="en"
    )
    event.is_active = False
    await db_session.commit()
    await db_session.refresh(event)
    frozen_now = _as_utc(event.ends_at) - timedelta(minutes=5)

    with patch(f"{_SERVICE_MODULE}.datetime", _make_frozen_clock(frozen_now)):
        response = await async_client.request(
            "DELETE",
            "/events/attendance",
            json={"event_id": str(event.id)},
            headers=headers,
        )

    assert response.status_code == status.HTTP_200_OK
    assert response.json() == {"ok": True}
    assert await _find_attendance(db_session, event.id, student.id) is None


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "ru"])
async def test_delete_attendance_inactive_ended_event_returns_conflict(
    async_client: Any,
    db_session: AsyncSession,
    user_factory: Any,
    locale: str,
) -> None:
    event, student, headers = await _create_registered_event(
        async_client, db_session, user_factory, locale=locale
    )
    now = datetime.now(UTC)
    event.is_active = False
    event.starts_at = now - timedelta(hours=2)
    event.ends_at = now - timedelta(seconds=1)
    await db_session.commit()
    await db_session.refresh(event)
    frozen_now = _as_utc(event.ends_at)

    with patch(f"{_SERVICE_MODULE}.datetime", _make_frozen_clock(frozen_now)):
        response = await async_client.request(
            "DELETE",
            "/events/attendance",
            json={"event_id": str(event.id)},
            headers=headers,
        )

    assert response.status_code == status.HTTP_409_CONFLICT
    assert response.json()["detail"] == translate(
        "errors.events.unregister_closed", locale=locale
    )
    assert await _find_attendance(db_session, event.id, student.id) is not None


def test_unregister_route_dependency_inventory_has_no_drift() -> None:
    current_inventory = build_inventory(_REPO_ROOT / "app")
    ledger_path = _REPO_ROOT / "quality" / "route-dependency-inventory.json"
    ledger = json.loads(ledger_path.read_text(encoding="utf-8"))

    current_by_id = {route["id"]: route for route in current_inventory["routes"]}
    ledger_by_id = {route["id"]: route for route in ledger["routes"]}

    assert _UNREGISTER_ROUTE_ID in current_by_id
    assert _UNREGISTER_ROUTE_ID in ledger_by_id
    assert current_by_id[_UNREGISTER_ROUTE_ID] == ledger_by_id[_UNREGISTER_ROUTE_ID]
