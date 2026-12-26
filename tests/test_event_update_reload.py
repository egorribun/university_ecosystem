"""Tests for reloading event state after the update permission check."""

from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException, Request
from sqlalchemy import delete, select, update
from sqlalchemy import event as sqlalchemy_event
from sqlalchemy.dialects import postgresql

from app.api import events as events_api
from app.core.config import settings
from app.core.database import async_session
from app.core.events import register_event_listeners
from app.models import Event
from app.models.domain_events import StoredEvent
from app.repositories.unit_of_work import uow_from_session
from app.schemas import schemas
from app.services.event_service import EventService
from tests.conftest import call_injected


def _make_request(event_id: UUID) -> Request:
    return Request(
        {
            "type": "http",
            "method": "PATCH",
            "path": f"/api/v1/events/{event_id}",
            "headers": [],
            "query_string": b"",
        }
    )


async def test_update_event_reloads_concurrent_commit_before_mutating(
    tmp_path, monkeypatch, db_session, user_factory
):
    await register_event_listeners()
    organizer = await user_factory(role="teacher")
    now = datetime.now(UTC)
    event = Event(
        title="Original",
        is_active=True,
        starts_at=now,
        ends_at=now + timedelta(hours=1),
        created_by=organizer.id,
    )
    db_session.add(event)
    await db_session.flush()
    event_id = event.id

    img0_name = f"event_{event_id}_{'a' * 32}.png"
    img1_name = f"event_{event_id}_{'b' * 32}.png"
    img2_name = f"event_{event_id}_{'c' * 32}.png"
    images_dir = tmp_path / "tmp" / "event_images"
    images_dir.mkdir(parents=True, exist_ok=True)
    img0_path = images_dir / img0_name
    img1_path = images_dir / img1_name
    img0_path.write_bytes(b"old0")
    img1_path.write_bytes(b"old1")
    img0 = f"/static/tmp/event_images/{img0_name}"
    img1 = f"/static/tmp/event_images/{img1_name}"
    img2 = f"/static/tmp/event_images/{img2_name}"

    event.image_url = img0
    await db_session.commit()
    monkeypatch.setattr(settings, "static_dir", str(tmp_path))
    monkeypatch.setattr(events_api, "_increment_events_list_version", AsyncMock())

    async def commit_concurrent_update(**_kwargs: object) -> bool:
        async with async_session() as other:
            await other.execute(
                update(Event)
                .where(Event.id == event_id)
                .values(title="Concurrent Fresh", is_active=False, image_url=img1)
            )
            await other.commit()
        return True

    checker = SimpleNamespace(
        check_permission=AsyncMock(side_effect=commit_concurrent_update)
    )
    service = EventService(uow_from_session(db_session), AsyncMock())
    result = await call_injected(
        events_api.update_event,
        event_id=event_id,
        data=schemas.EventUpdate(is_active=True, image_url=img2),
        request=_make_request(event_id),
        user=organizer,
        checker=checker,
        provides={"AsyncDatabaseSession": db_session, "EventService": service},
    )

    assert result.title == "Concurrent Fresh"
    assert result.is_active is True
    assert result.image_url == img2

    async with async_session() as observer:
        persisted = await observer.get(Event, event_id)
        assert persisted is not None
        assert persisted.is_active is True
        assert persisted.title == "Concurrent Fresh"
        assert persisted.image_url == img2

        stored_events = (
            (
                await observer.execute(
                    select(StoredEvent)
                    .where(
                        StoredEvent.aggregate_id == str(event_id),
                        StoredEvent.event_type == "event.updated",
                    )
                    .order_by(StoredEvent.created_at, StoredEvent.id)
                )
            )
            .scalars()
            .all()
        )
        assert stored_events
        assert stored_events[-1].payload["title"] == "Concurrent Fresh"

    assert not img1_path.exists()
    assert img0_path.exists()


async def test_update_event_reload_uses_for_update_and_populate_existing(
    db_session, user_factory
):
    organizer = await user_factory(role="teacher")
    now = datetime.now(UTC)
    event = Event(
        title="Original",
        is_active=True,
        starts_at=now,
        ends_at=now + timedelta(hours=1),
        created_by=organizer.id,
    )
    db_session.add(event)
    await db_session.commit()
    event_id = event.id
    db_session.expunge(event)

    checker = SimpleNamespace(check_permission=AsyncMock(return_value=True))
    service = EventService(uow_from_session(db_session), AsyncMock())
    captured = []

    def collect(execute_state) -> None:
        if execute_state.is_select and any(
            mapper.class_ is Event for mapper in execute_state.all_mappers
        ):
            load_options = execute_state.execution_options.get("_sa_orm_load_options")
            populate_existing = bool(
                execute_state.execution_options.get("populate_existing", False)
                or (load_options is not None and load_options._populate_existing)
            )
            captured.append((execute_state.statement, populate_existing))

    sqlalchemy_event.listen(db_session.sync_session, "do_orm_execute", collect)
    try:
        with patch.object(
            events_api, "_increment_events_list_version", new=AsyncMock()
        ):
            await call_injected(
                events_api.update_event,
                event_id=event_id,
                data=schemas.EventUpdate(title="Updated"),
                request=_make_request(event_id),
                user=organizer,
                checker=checker,
                provides={
                    "AsyncDatabaseSession": db_session,
                    "EventService": service,
                },
            )
    finally:
        sqlalchemy_event.remove(db_session.sync_session, "do_orm_execute", collect)

    assert len(captured) >= 2
    first_stmt, first_populate = captured[0]
    first_sql = str(first_stmt.compile(dialect=postgresql.dialect()))
    assert "FOR UPDATE" not in first_sql
    assert first_populate is False

    second_stmt, second_populate = captured[1]
    second_sql = str(second_stmt.compile(dialect=postgresql.dialect()))
    assert second_sql.endswith(" FOR UPDATE")
    assert "NOWAIT" not in second_sql
    assert "SKIP LOCKED" not in second_sql
    assert "FOR SHARE" not in second_sql
    assert second_populate is True


async def test_update_event_preserves_404_before_403_and_handles_concurrent_delete_and_image_ownership(
    db_session, user_factory
):
    organizer = await user_factory(role="teacher")
    now = datetime.now(UTC)

    with patch.object(events_api, "_increment_events_list_version", new=AsyncMock()):
        missing_id = uuid4()
        missing_checker = SimpleNamespace(
            check_permission=AsyncMock(return_value=False)
        )
        missing_service = SimpleNamespace(update_event=AsyncMock())
        with pytest.raises(HTTPException) as missing_exc:
            await call_injected(
                events_api.update_event,
                event_id=missing_id,
                data=schemas.EventUpdate(title="Updated"),
                request=_make_request(missing_id),
                user=organizer,
                checker=missing_checker,
                provides={
                    "AsyncDatabaseSession": db_session,
                    "EventService": missing_service,
                },
            )
        assert missing_exc.value.status_code == 404
        missing_checker.check_permission.assert_not_awaited()
        missing_service.update_event.assert_not_awaited()

        event_to_delete = Event(
            title="To Be Deleted",
            is_active=True,
            starts_at=now,
            ends_at=now + timedelta(hours=1),
            created_by=organizer.id,
        )
        db_session.add(event_to_delete)
        await db_session.commit()
        deleted_id = event_to_delete.id

        async def delete_during_permission(**_kwargs: object) -> bool:
            async with async_session() as other:
                await other.execute(delete(Event).where(Event.id == deleted_id))
                await other.commit()
            return True

        delete_checker = SimpleNamespace(
            check_permission=AsyncMock(side_effect=delete_during_permission)
        )
        delete_service = SimpleNamespace(
            update_event=AsyncMock(
                return_value=SimpleNamespace(id=deleted_id, image_url=None)
            ),
            serialize_event=MagicMock(),
        )
        with pytest.raises(HTTPException) as deleted_exc:
            await call_injected(
                events_api.update_event,
                event_id=deleted_id,
                data=schemas.EventUpdate(title="Ghost Update"),
                request=_make_request(deleted_id),
                user=organizer,
                checker=delete_checker,
                provides={
                    "AsyncDatabaseSession": db_session,
                    "EventService": delete_service,
                },
            )
        assert deleted_exc.value.status_code == 404
        delete_checker.check_permission.assert_awaited_once()
        delete_service.update_event.assert_not_awaited()

        legacy_image_url = "/static/news_images/legacy.png"
        owned_event = Event(
            title="Legacy Image Event",
            is_active=True,
            starts_at=now,
            ends_at=now + timedelta(hours=1),
            created_by=organizer.id,
            image_url=legacy_image_url,
        )
        db_session.add(owned_event)
        await db_session.commit()
        owned_id = owned_event.id
        fresh_owned_url = f"/static/tmp/event_images/event_{owned_id}_{'d' * 32}.png"

        async def replace_image_during_permission(**_kwargs: object) -> bool:
            async with async_session() as other:
                await other.execute(
                    update(Event)
                    .where(Event.id == owned_id)
                    .values(image_url=fresh_owned_url)
                )
                await other.commit()
            return True

        image_checker = SimpleNamespace(
            check_permission=AsyncMock(side_effect=replace_image_during_permission)
        )
        image_service = EventService(uow_from_session(db_session), AsyncMock())
        with pytest.raises(HTTPException) as image_exc:
            await call_injected(
                events_api.update_event,
                event_id=owned_id,
                data=schemas.EventUpdate(image_url=legacy_image_url),
                request=_make_request(owned_id),
                user=organizer,
                checker=image_checker,
                provides={
                    "AsyncDatabaseSession": db_session,
                    "EventService": image_service,
                },
            )
        assert image_exc.value.status_code == 400

    async with async_session() as observer:
        persisted = await observer.get(Event, owned_id)
        assert persisted is not None
        assert persisted.image_url == fresh_owned_url
