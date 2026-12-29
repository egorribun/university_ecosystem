"""Tests for deferring event creation notices until an event is active."""

from __future__ import annotations

import secrets
import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock
from zoneinfo import ZoneInfo

import pytest
from fastapi import status
from pydantic import ValidationError
from sqlalchemy import delete, event, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app import models
from app.api.deps.auth import get_permission_checker
from app.auth.rbac import PermissionChecker
from app.auth.security import get_password_hash
from app.core.config import settings
from app.core.events import (
    EventBus,
    EventCreated,
    EventMetadata,
    register_event_listeners,
)
from app.main import app
from app.models.domain_events import StoredEvent
from app.repositories.event_repository import EventRepository
from app.repositories.unit_of_work import uow_from_session
from app.schemas import schemas
from app.services import event_handlers
from app.services.event_service import EventService
from app.services.notifications.news_events import notify_about_event
from app.tasks import notifications as notification_tasks
from app.workers import outbox


def _fresh_login_value() -> str:
    return f"{secrets.token_urlsafe(16)}Aa1!"


async def _login(async_client, email: str, password: str) -> dict[str, str]:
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


def _formatted_local_time(value: datetime) -> str:
    return value.astimezone(ZoneInfo(settings.campus_timezone)).strftime("%H:%M")


async def _created_outbox_rows(
    db_session: AsyncSession, event_id: uuid.UUID
) -> list[StoredEvent]:
    result = await db_session.execute(
        select(StoredEvent)
        .where(
            StoredEvent.aggregate_id == str(event_id),
            StoredEvent.event_type == EventCreated.EVENT_TYPE,
        )
        .order_by(StoredEvent.created_at, StoredEvent.id)
    )
    return list(result.scalars().all())


async def _event_notifications(
    db_session: AsyncSession, event_id: uuid.UUID
) -> list[models.Notification]:
    result = await db_session.execute(
        select(models.Notification).where(
            models.Notification.dedupe_key == f"events.created:{event_id}"
        )
    )
    return list(result.scalars().all())


@pytest.fixture
def delivery(db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch) -> None:
    sessions = async_sessionmaker(db_session.bind, expire_on_commit=False)
    monkeypatch.setattr(event_handlers, "async_session", sessions)
    bus = EventBus()
    monkeypatch.setattr(event_handlers, "event_bus", bus)
    monkeypatch.setattr(outbox, "event_bus", bus)
    event_handlers.configure_event_handlers()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "active_override",
    [{}, {"is_active": True}],
    ids=["default-active", "explicit-active"],
)
async def test_event_without_picture_records_and_delivers_created_notice(
    db_session: AsyncSession,
    user_factory,
    delivery: None,
    active_override: dict[str, bool],
) -> None:
    await register_event_listeners()
    creator = await user_factory(is_active=True)
    recipient_one = await user_factory(is_active=True)
    recipient_two = await user_factory(is_active=True)
    starts_at = datetime(2035, 6, 1, 10, 15, tzinfo=UTC)
    ends_at = starts_at + timedelta(hours=1)
    service = EventService(uow_from_session(db_session))

    created = await service.create_event(
        schemas.EventCreate(
            title="Campus Fair",
            starts_at=starts_at,
            ends_at=ends_at,
            **active_override,
        ),
        creator.id,
        locale="en",
    )

    outbox_rows = await _created_outbox_rows(db_session, created.id)
    assert len(outbox_rows) == 1

    await outbox.OutboxWorker()._dispatch_event(outbox_rows[0])

    notices = await _event_notifications(db_session, created.id)
    expected_recipients = {creator.id, recipient_one.id, recipient_two.id}
    assert len(notices) == len(expected_recipients)
    assert {notice.user_id for notice in notices} == expected_recipients
    expected_time = _formatted_local_time(starts_at)
    for notice in notices:
        assert "Campus Fair" in notice.title
        assert notice.body is not None and expected_time in notice.body


@pytest.mark.asyncio
async def test_hidden_event_creation_emits_no_notice_and_stays_hidden(
    async_client,
    db_session: AsyncSession,
    user_factory,
    delivery: None,
) -> None:
    await register_event_listeners()
    password = _fresh_login_value()
    teacher = await user_factory(
        role="teacher",
        hashed_password=await get_password_hash(password),
        is_active=True,
    )
    await user_factory(is_active=True)
    headers = await _login(async_client, teacher.email, password)
    starts_at = datetime(2035, 6, 2, 11, 0, tzinfo=UTC)
    ends_at = starts_at + timedelta(hours=1)

    response = await async_client.post(
        "/events",
        headers=headers,
        json={
            "title": "Draft Summit",
            "starts_at": starts_at.isoformat(),
            "ends_at": ends_at.isoformat(),
            "is_active": False,
        },
    )

    assert response.status_code == status.HTTP_200_OK
    body = response.json()
    assert body["is_active"] is False
    event_id = uuid.UUID(body["id"])

    assert await _created_outbox_rows(db_session, event_id) == []
    assert await _event_notifications(db_session, event_id) == []
    repo = EventRepository(db_session)
    assert await repo.search_events(is_active=None) == []
    assert await repo.get_event_with_details(event_id, teacher.id) is None


@pytest.mark.asyncio
async def test_publishing_hidden_draft_with_image_records_single_notice_with_final_details(
    async_client,
    db_session: AsyncSession,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
    delivery: None,
) -> None:
    await register_event_listeners()
    password = _fresh_login_value()
    teacher = await user_factory(
        role="teacher",
        hashed_password=await get_password_hash(password),
        is_active=True,
    )
    recipient_one = await user_factory(is_active=True)
    recipient_two = await user_factory(is_active=True)
    headers = await _login(async_client, teacher.email, password)
    draft_start = datetime(2035, 6, 3, 10, 0, tzinfo=UTC)
    draft_end = draft_start + timedelta(hours=1)
    final_start = datetime(2035, 6, 3, 15, 30, tzinfo=UTC)
    final_end = final_start + timedelta(hours=1, minutes=30)

    create_response = await async_client.post(
        "/events",
        headers={**headers, "Accept-Language": "ru"},
        json={
            "title": "Draft Title",
            "starts_at": draft_start.isoformat(),
            "ends_at": draft_end.isoformat(),
            "is_active": False,
        },
    )
    assert create_response.status_code == status.HTTP_200_OK
    event_id = uuid.UUID(create_response.json()["id"])
    assert await _created_outbox_rows(db_session, event_id) == []

    checker = AsyncMock(spec=PermissionChecker)
    checker.check_permission.return_value = True
    monkeypatch.setitem(
        app.dependency_overrides, get_permission_checker, lambda: checker
    )
    monkeypatch.setattr("app.api.events.event_image_owned_by", lambda _url, _eid: True)
    monkeypatch.setattr(
        "app.api.events.delete_unreferenced_owned_event_image", AsyncMock()
    )

    image_url = f"/static/tmp/event_images/event_{event_id}_{'a' * 32}.jpg"
    patch_response = await async_client.patch(
        f"/events/{event_id}",
        headers={**headers, "Accept-Language": "en"},
        json={
            "title": "Final Published Event",
            "starts_at": final_start.isoformat(),
            "ends_at": final_end.isoformat(),
            "image_url": image_url,
            "is_active": True,
        },
    )
    assert patch_response.status_code == status.HTTP_200_OK
    assert patch_response.json()["is_active"] is True

    outbox_rows = await _created_outbox_rows(db_session, event_id)
    assert len(outbox_rows) == 1
    assert outbox_rows[0].payload["locale"] == "en"

    await outbox.OutboxWorker()._dispatch_event(outbox_rows[0])

    notices = await _event_notifications(db_session, event_id)
    expected_recipients = {teacher.id, recipient_one.id, recipient_two.id}
    assert len(notices) == len(expected_recipients)
    assert {notice.user_id for notice in notices} == expected_recipients
    final_time = _formatted_local_time(final_start)
    draft_time = _formatted_local_time(draft_start)
    for notice in notices:
        assert "Final Published Event" in notice.title
        assert "Draft Title" not in notice.title
        assert notice.body is not None
        assert final_time in notice.body
        assert draft_time not in notice.body


@pytest.mark.asyncio
async def test_deleting_unpublished_event_leaves_no_notice(
    db_session: AsyncSession,
    user_factory,
    delivery: None,
) -> None:
    await register_event_listeners()
    creator = await user_factory(is_active=True)
    await user_factory(is_active=True)
    starts_at = datetime(2035, 6, 4, 9, 0, tzinfo=UTC)
    service = EventService(uow_from_session(db_session))

    draft = await service.create_event(
        schemas.EventCreate(
            title="Discarded Draft",
            starts_at=starts_at,
            ends_at=starts_at + timedelta(hours=1),
            is_active=False,
        ),
        creator.id,
        locale="en",
    )
    assert await service.delete_event(draft.id) is True

    assert await _created_outbox_rows(db_session, draft.id) == []
    assert await _event_notifications(db_session, draft.id) == []


@pytest.mark.asyncio
async def test_replacing_image_or_reactivating_published_event_sends_no_second_notice(
    db_session: AsyncSession,
    user_factory,
    delivery: None,
) -> None:
    await register_event_listeners()
    creator = await user_factory(is_active=True)
    recipient = await user_factory(is_active=True)
    starts_at = datetime(2035, 6, 5, 12, 0, tzinfo=UTC)
    service = EventService(uow_from_session(db_session))

    published = await service.create_event(
        schemas.EventCreate(
            title="Published Seminar",
            starts_at=starts_at,
            ends_at=starts_at + timedelta(hours=1),
            is_active=True,
        ),
        creator.id,
        locale="en",
    )
    initial_rows = await _created_outbox_rows(db_session, published.id)
    assert len(initial_rows) == 1
    await outbox.OutboxWorker()._dispatch_event(initial_rows[0])
    initial_recipients = {creator.id, recipient.id}
    assert {
        notice.user_id
        for notice in await _event_notifications(db_session, published.id)
    } == initial_recipients

    await service.update_event(
        published.id,
        schemas.EventUpdate(
            image_url=f"/static/tmp/event_images/event_{published.id}_{'b' * 32}.jpg"
        ),
    )
    assert len(await _created_outbox_rows(db_session, published.id)) == 1

    await service.update_event(
        published.id,
        schemas.EventUpdate(
            image_url=f"/static/tmp/event_images/event_{published.id}_{'c' * 32}.jpg",
            is_active=True,
        ),
    )
    assert len(await _created_outbox_rows(db_session, published.id)) == 1

    await service.update_event(published.id, schemas.EventUpdate(is_active=False))
    late_user = await user_factory(is_active=True)
    await service.update_event(published.id, schemas.EventUpdate(is_active=True))

    assert len(await _created_outbox_rows(db_session, published.id)) == 1
    final_notices = await _event_notifications(db_session, published.id)
    assert len(final_notices) == len(initial_recipients)
    assert {notice.user_id for notice in final_notices} == initial_recipients
    assert late_user.id not in {notice.user_id for notice in final_notices}


@pytest.mark.asyncio
async def test_notification_entry_points_ignore_inactive_event(
    db_session: AsyncSession,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    creator = await user_factory(is_active=True)
    await user_factory(is_active=True)
    starts_at = datetime(2035, 6, 6, 14, 0, tzinfo=UTC)
    record = models.Event(
        title="Hidden Event",
        starts_at=starts_at,
        ends_at=starts_at + timedelta(hours=1),
        created_by=creator.id,
        is_active=False,
    )
    db_session.add(record)
    await db_session.commit()
    await db_session.refresh(record)

    sessions = async_sessionmaker(db_session.bind, expire_on_commit=False)
    tenant_id = uuid.uuid4()
    monkeypatch.setattr(event_handlers, "async_session", sessions)
    monkeypatch.setattr(notification_tasks, "async_session", sessions)
    monkeypatch.setattr(settings, "mvp_tenant_id", tenant_id)

    await event_handlers.handle_event_created_notification(
        EventCreated(
            event_id_entity=record.id,
            title=record.title,
            organizer_id=creator.id,
            locale="en",
            metadata=EventMetadata(tenant_id=str(tenant_id)),
        )
    )
    assert await notify_about_event(db_session, record, locale="en") == 0
    await notification_tasks.enqueue_event_notification_task(
        record.id, locale="en", tenant_id=tenant_id
    )

    assert await _event_notifications(db_session, record.id) == []


@pytest.mark.asyncio
async def test_event_create_rejects_null_is_active(async_client, user_factory) -> None:
    starts_at = datetime(2035, 6, 7, 10, 0, tzinfo=UTC)
    ends_at = starts_at + timedelta(hours=1)
    with pytest.raises(ValidationError):
        schemas.EventCreate.model_validate(
            {
                "title": "Null Visibility",
                "starts_at": starts_at,
                "ends_at": ends_at,
                "is_active": None,
            }
        )

    password = _fresh_login_value()
    teacher = await user_factory(
        role="teacher",
        hashed_password=await get_password_hash(password),
        is_active=True,
    )
    headers = await _login(async_client, teacher.email, password)
    response = await async_client.post(
        "/events",
        headers=headers,
        json={
            "title": "Null Visibility",
            "starts_at": starts_at.isoformat(),
            "ends_at": ends_at.isoformat(),
            "is_active": None,
        },
    )
    assert response.status_code == status.HTTP_422_UNPROCESSABLE_CONTENT


@pytest.mark.asyncio
async def test_reactivating_preexisting_or_previously_published_event_after_retention_emits_no_notice(
    db_session: AsyncSession,
    user_factory,
    delivery: None,
) -> None:
    await register_event_listeners()
    creator = await user_factory(is_active=True)
    await user_factory(is_active=True)
    repo = EventRepository(db_session)
    starts_at = datetime(2035, 6, 8, 10, 0, tzinfo=UTC)
    ends_at = starts_at + timedelta(hours=1)

    legacy = models.Event(
        title="Pre-existing hidden",
        starts_at=starts_at,
        ends_at=ends_at,
        created_by=creator.id,
        is_active=False,
        is_published=None,
    )
    db_session.add(legacy)
    await db_session.commit()

    await repo.update(legacy.id, {"is_active": True}, locale="en")
    await db_session.commit()
    assert await _created_outbox_rows(db_session, legacy.id) == []
    assert await _event_notifications(db_session, legacy.id) == []

    published = await repo.create(
        {
            "title": "Previously published",
            "starts_at": starts_at,
            "ends_at": ends_at,
            "created_by": creator.id,
            "is_active": True,
        },
        locale="en",
    )
    await db_session.commit()
    await repo.update(published.id, {"is_active": False})
    await db_session.execute(
        delete(StoredEvent).where(StoredEvent.aggregate_id == str(published.id))
    )
    await db_session.execute(
        delete(models.Notification).where(
            models.Notification.dedupe_key == f"events.created:{published.id}"
        )
    )
    await db_session.commit()

    await repo.update(published.id, {"is_active": True}, locale="en")
    await db_session.commit()

    reloaded = await db_session.get(models.Event, published.id, populate_existing=True)
    assert reloaded is not None
    assert reloaded.is_published is True
    assert await _created_outbox_rows(db_session, published.id) == []
    assert await _event_notifications(db_session, published.id) == []


@pytest.mark.asyncio
async def test_repo_create_with_none_is_active_marks_event_published(
    db_session: AsyncSession,
    user_factory,
) -> None:
    creator = await user_factory(is_active=True)
    repo = EventRepository(db_session)
    starts_at = datetime(2035, 6, 9, 10, 0, tzinfo=UTC)
    ends_at = starts_at + timedelta(hours=1)

    created = await repo.create(
        {
            "title": "Implicitly Active Event",
            "starts_at": starts_at,
            "ends_at": ends_at,
            "created_by": creator.id,
            "is_active": None,
        },
        locale="en",
    )
    await db_session.commit()

    reloaded = await db_session.get(models.Event, created.id, populate_existing=True)
    assert reloaded is not None
    assert reloaded.is_active is True
    assert reloaded.is_published is True


@pytest.mark.asyncio
async def test_publishing_draft_does_not_scan_notifications_and_claims_publish_atomically(
    db_session: AsyncSession,
    user_factory,
    delivery: None,
) -> None:
    await register_event_listeners()
    creator = await user_factory(is_active=True)
    await user_factory(is_active=True)
    repo = EventRepository(db_session)
    starts_at = datetime(2035, 6, 10, 10, 0, tzinfo=UTC)
    ends_at = starts_at + timedelta(hours=1)

    draft = await repo.create(
        {
            "title": "Draft Published Once",
            "starts_at": starts_at,
            "ends_at": ends_at,
            "created_by": creator.id,
            "is_active": False,
        },
        locale="en",
    )
    await db_session.commit()

    bind = db_session.bind
    assert bind is not None
    sync_engine = bind.sync_engine
    statements: list[str] = []

    def _capture(
        _conn: object,
        _cursor: object,
        statement: str,
        _parameters: object,
        _context: object,
        _executemany: object,
    ) -> None:
        statements.append(statement)

    event.listen(sync_engine, "before_cursor_execute", _capture)
    try:
        await repo.update(draft.id, {"is_active": True}, locale="en")
        await db_session.commit()
    finally:
        event.remove(sync_engine, "before_cursor_execute", _capture)

    assert not any("notifications" in stmt.lower() for stmt in statements)
    assert len(await _created_outbox_rows(db_session, draft.id)) == 1

    draft2 = await repo.create(
        {
            "title": "Concurrently Published Draft",
            "starts_at": starts_at + timedelta(hours=2),
            "ends_at": ends_at + timedelta(hours=2),
            "created_by": creator.id,
            "is_active": False,
        },
        locale="en",
    )
    await db_session.commit()

    # Keep the identity-map entry stale (is_published=False) while simulating
    # another transaction marking the database row as already published.
    cached = await db_session.get(models.Event, draft2.id)
    assert cached is not None
    assert cached.is_active is False
    assert cached.is_published is False

    await db_session.execute(
        update(models.Event)
        .where(models.Event.id == draft2.id)
        .values(is_published=True)
        .execution_options(synchronize_session=False)
    )
    await db_session.commit()

    await repo.update(draft2.id, {"is_active": True}, locale="en")
    await db_session.commit()

    assert await _created_outbox_rows(db_session, draft2.id) == []
    assert await _event_notifications(db_session, draft2.id) == []
    reloaded2 = await db_session.get(models.Event, draft2.id, populate_existing=True)
    assert reloaded2 is not None
    assert reloaded2.is_active is True
    assert reloaded2.is_published is True
