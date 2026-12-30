"""Closure tests for event service pagination, cleanup, and race paths."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app import models
from app.core.exceptions.domain import EntityNotFound
from app.core.localization import translate
from app.core.log_reference import log_reference
from app.repositories.unit_of_work import uow_from_session
from app.schemas import schemas
from app.schemas.dtos.event import (
    EventAttendanceDTO,
    EventDTO,
    EventFileDTO,
    EventSearchResultDTO,
)
from app.services import attendance_tokens, event_service
from app.services.event_service import EventService, MyEventsPaginationRequired
from tests.helpers.issued_token import read_issued_token
from tests.helpers.log_events import captured_log_events
from tests.helpers.token_clock import set_token_clock


def _event(event_id=None, *, image_url=None) -> EventDTO:
    now = datetime.now(UTC)
    return EventDTO(
        id=event_id or uuid4(),
        title="Russian title",
        title_en="English title",
        description="Description",
        description_en="Description EN",
        location="Room",
        location_en="Room EN",
        event_type="Lecture",
        event_type_en="Lecture EN",
        starts_at=now,
        ends_at=now + timedelta(hours=1),
        created_by=uuid4(),
        created_at=now,
        is_active=True,
        speaker="Speaker",
        image_url=image_url,
        about="About",
        about_en="About EN",
    )


@pytest.fixture
def event_service_closure():
    repo = AsyncMock()
    uow = MagicMock()
    uow.events = repo
    uow.session = MagicMock()
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=False)
    uow.commit = AsyncMock()
    uow.rollback = AsyncMock()
    repo.count_search_events.return_value = 0
    return EventService(uow), uow, repo


@pytest.mark.asyncio
async def test_create_event_forwards_locale_to_repository(event_service_closure):
    service, uow, repo = event_service_closure
    now = datetime.now(UTC)
    data = schemas.EventCreate(
        title="Localized event",
        description="Description",
        location="Room",
        event_type="meeting",
        starts_at=now,
        ends_at=now + timedelta(hours=1),
    )
    user_id = uuid4()
    record = _event()
    repo.create.return_value = record

    result = await service.create_event(data, user_id, locale="en")

    assert result is record
    expected = data.model_dump()
    expected["created_by"] = user_id
    repo.create.assert_awaited_once_with(expected, locale="en")
    uow.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_get_event_by_id_delegates_to_repository(event_service_closure):
    service, _, repo = event_service_closure
    expected = _event()
    repo.get.return_value = expected

    assert await service.get_event_by_id(expected.id) is expected
    repo.get.assert_awaited_once_with(expected.id)


def test_serialize_event_validates_raw_file_dto(event_service_closure):
    service, _, _ = event_service_closure
    event = _event()
    file_dto = EventFileDTO(
        id=uuid4(), event_id=event.id, file_url="/files/agenda.pdf", description=None
    )
    existing_file = schemas.EventFileOut.model_validate(file_dto)

    output = service.serialize_event(
        event, "en", files=[existing_file, file_dto.model_dump()]
    )

    assert [item.file_url for item in output.files] == [
        "/files/agenda.pdf",
        "/files/agenda.pdf",
    ]


@pytest.mark.asyncio
async def test_get_events_cursor_page_builds_next_cursor_without_total(
    event_service_closure,
):
    service, _, repo = event_service_closure
    repo.search_events.return_value = [
        EventSearchResultDTO(event=_event(), participant_count=2, user_attendance=None),
        EventSearchResultDTO(event=_event(), participant_count=3, user_attendance=None),
    ]

    cursor = f"1800000000000000:{uuid4()}"
    result = await service.get_events(cursor=cursor, limit=1, locale="en")

    assert result.total is None
    assert result.has_more is True
    assert result.next_cursor is not None
    repo.count_search_events.assert_not_awaited()
    repo.count.assert_not_awaited()


@pytest.mark.asyncio
async def test_get_events_non_active_first_page_uses_total_count(event_service_closure):
    service, _, repo = event_service_closure
    repo.search_events.return_value = []
    repo.count_search_events.return_value = 4

    result = await service.get_events(is_active=False, locale="en")

    assert result.total == 4
    repo.count_search_events.assert_awaited_once()
    kwargs = repo.count_search_events.await_args.kwargs
    assert kwargs["search_query"] == ""
    assert kwargs["event_type"] == ""
    assert kwargs["location"] == ""
    assert kwargs["is_active"] is False
    repo.count.assert_not_awaited()


@pytest.mark.asyncio
async def test_update_event_accepts_valid_time_window(event_service_closure):
    service, uow, repo = event_service_closure
    event = _event()
    updated = _event(event.id)
    repo.get_for_edit.return_value = event
    repo.update.return_value = updated
    data = schemas.EventUpdate.model_construct(
        starts_at=event.starts_at + timedelta(minutes=5),
        ends_at=event.ends_at + timedelta(minutes=5),
    )

    assert await service.update_event(event.id, data) is updated
    uow.commit.assert_awaited_once_with()


@pytest.mark.asyncio
async def test_delete_event_skips_image_cleanup_when_image_is_missing(
    event_service_closure,
):
    service, _, repo = event_service_closure
    event = _event(image_url=None)
    repo.get_for_edit.return_value = event
    repo.delete_event_files.return_value = []

    with patch("app.utils.files.delete_static_file", new=AsyncMock()) as delete_file:
        assert await service.delete_event(event.id) is True

    repo.get.assert_not_awaited()
    delete_file.assert_not_awaited()


@pytest.mark.asyncio
async def test_register_attendance_existing_record_does_not_update(
    event_service_closure,
):
    service, uow, repo = event_service_closure
    event = _event()
    user_id = uuid4()
    attendance = EventAttendanceDTO(
        id=uuid4(), event_id=event.id, user_id=user_id, registered_at=datetime.now(UTC)
    )
    repo.get_for_registration.return_value = event
    repo.get_attendance.return_value = attendance

    with (
        patch(
            "app.services.event_service.attendance_tokens.issue_token",
            return_value="tok",
        ),
        patch(
            "app.services.event_service.events_cache_version",
            new=MagicMock(increment=AsyncMock()),
        ) as cache_version,
    ):
        result = await service.register_attendance(
            schemas.EventAttendanceCreate(event_id=event.id), user_id
        )

    assert result.qr_token == "tok"
    repo.update_attendance.assert_not_awaited()
    uow.commit.assert_awaited_once_with()
    cache_version.increment.assert_not_awaited()


@pytest.mark.asyncio
async def test_register_attendance_race_retry_keeps_existing_when_update_returns_none(
    event_service_closure,
):
    service, uow, repo = event_service_closure
    event = _event()
    user_id = uuid4()
    raced = EventAttendanceDTO(
        id=uuid4(), event_id=event.id, user_id=user_id, registered_at=None
    )
    repo.get_for_registration.return_value = event
    repo.get_attendance.side_effect = [None, raced]
    repo.create_attendance.return_value = raced
    repo.update_attendance.return_value = None
    uow.commit.side_effect = [IntegrityError("duplicate", {}, Exception()), None]

    with (
        patch(
            "app.services.event_service.attendance_tokens.generate_secret",
            return_value="secret",
        ),
        patch(
            "app.services.event_service.attendance_tokens.compute_secret_hmac",
            return_value="hmac",
        ),
        patch(
            "app.services.event_service.attendance_tokens.issue_token",
            return_value="tok",
        ),
        patch(
            "app.services.event_service.stats_cache.invalidate_user_stats_cache",
            new=AsyncMock(),
        ),
    ):
        result = await service.register_attendance(
            schemas.EventAttendanceCreate(event_id=event.id), user_id
        )

    assert result.qr_token == "tok"
    repo.update_attendance.assert_awaited_once()
    uow.rollback.assert_awaited_once_with()


@pytest.mark.asyncio
async def test_delete_event_keeps_committed_deletion_when_image_storage_fails(
    event_service_closure, caplog: pytest.LogCaptureFixture
) -> None:
    service, uow, repo = event_service_closure
    private_image_url = f"/static/tmp/event_images/{uuid4()}.jpg"
    event = _event(image_url=private_image_url)
    repo.get_for_edit.return_value = event
    repo.delete_event_files.return_value = []
    order: list[str] = []

    async def commit():
        order.append("commit")

    async def fail_image_delete(_url, *, event_id, db_session):
        assert db_session is uow.session
        order.append(f"image:{event_id}")
        raise OSError("private storage detail")

    uow.commit.side_effect = commit

    with patch(
        "app.services.event_service.delete_unreferenced_owned_event_image",
        side_effect=fail_image_delete,
    ):
        deleted = await service.delete_event(event.id)

    assert deleted is True
    repo.get.assert_not_awaited()
    assert order == ["commit", f"image:{event.id}"]
    repo.delete.assert_awaited_once_with(event.id)
    assert "Failed to safely clean event image" in caplog.text
    assert private_image_url not in caplog.text
    assert log_reference("event-image", private_image_url) in caplog.text
    assert "OSError" in caplog.text
    assert "private storage detail" not in caplog.text


@pytest.mark.asyncio
async def test_get_attendance_ticket_repairs_attendance_row_for_target_event(
    user_factory: Callable[..., Awaitable[models.User]],
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    signing_material = "campus-event-service-signing-alpha"
    monkeypatch.setattr(
        attendance_tokens.settings,
        "attendance_token_secret",
        signing_material,
    )
    frozen_moment = datetime(2026, 12, 7, 10, 2, 30, tzinfo=UTC)
    set_token_clock(monkeypatch, lambda: frozen_moment)

    admin = await user_factory(role="admin")
    student = await user_factory()
    event = models.Event(
        title="Repair ticket event",
        starts_at=frozen_moment + timedelta(hours=1),
        ends_at=frozen_moment + timedelta(hours=2),
        created_by=admin.id,
        is_active=True,
    )
    db_session.add(event)
    await db_session.commit()
    await db_session.refresh(event)

    badge_material = "legacy-event-badge-material"
    stale_signature = attendance_tokens.compute_secret_hmac("retired-badge-material")
    db_session.add(
        models.EventAttendance(
            event_id=event.id,
            user_id=student.id,
            registered_at=frozen_moment,
            qr_secret=badge_material,
            qr_hmac=stale_signature,
        )
    )
    await db_session.commit()

    service = EventService(uow_from_session(db_session))
    ticket = await service.get_attendance_ticket(event.id, student.id)

    assert ticket is not None
    assert ticket.event_id == event.id

    persisted = (
        await db_session.execute(
            select(models.EventAttendance).where(
                models.EventAttendance.event_id == event.id,
                models.EventAttendance.user_id == student.id,
            )
        )
    ).scalar_one()
    await db_session.refresh(persisted)
    assert persisted.qr_secret == badge_material
    assert persisted.qr_hmac == attendance_tokens.compute_secret_hmac(badge_material)
    payload = read_issued_token(
        ticket.qr_token,
        persisted,
    )
    assert str(payload.event_id) == str(event.id)
    assert str(payload.user_id) == str(student.id)
    assert ticket.short_code == attendance_tokens.issue_short_code(persisted)


_SERVICE = "app.services.event_service"


@pytest.fixture
def collaborators():
    """The calls a registration change makes outside the database."""
    with (
        patch(f"{_SERVICE}.sync_event_attendee", new=AsyncMock()) as sync,
        patch(
            f"{_SERVICE}.stats_cache.invalidate_user_stats_cache", new=AsyncMock()
        ) as invalidate,
        patch(
            f"{_SERVICE}.events_cache_version",
            new=MagicMock(increment=AsyncMock()),
        ),
        patch(
            f"{_SERVICE}.attendance_tokens.issue_token",
            side_effect=lambda attendance: f"proof-{attendance.id}",
        ),
    ):
        yield sync, invalidate


def _attendance(event_id, user_id, registered_at=None) -> EventAttendanceDTO:
    return EventAttendanceDTO(
        id=uuid4(), event_id=event_id, user_id=user_id, registered_at=registered_at
    )


def test_serialized_event_carries_its_english_copy_and_speaker(event_service_closure):
    service, _, _ = event_service_closure

    output = service.serialize_event(_event(), "ru")

    assert (output.title, output.location) == ("Russian title", "Room")
    assert (output.location_en, output.about_en, output.speaker) == (
        "Room EN",
        "About EN",
        "Speaker",
    )
    assert (output.participant_count, output.files) == (0, [])


@pytest.mark.asyncio
async def test_listing_shares_one_snapshot_and_every_filter(event_service_closure):
    service, _, repo = event_service_closure
    repo.search_events.return_value = []

    page = await service.get_events(
        search="seminar",
        type="lecture",
        location="Hall",
        is_active=False,
        order="starts_at_desc",
    )

    listed = repo.search_events.await_args.kwargs
    counted = repo.count_search_events.await_args.kwargs
    moment = listed["now"]
    assert moment.utcoffset() == timedelta(0)
    assert counted == {
        "search_query": "seminar",
        "event_type": "lecture",
        "location": "Hall",
        "is_active": False,
        "now": moment,
    }
    assert listed == {
        **counted,
        "user_id": None,
        "limit": 21,
        "cursor": None,
        "order": "starts_at_desc",
    }
    assert (page.limit, page.total) == (20, 0)


@pytest.mark.asyncio
@pytest.mark.parametrize("signed_in", [True, False])
async def test_listing_gives_a_proof_only_to_the_registered_caller(
    signed_in, event_service_closure, collaborators
):
    service, _, repo = event_service_closure
    event = _event()
    attendance = _attendance(event.id, uuid4())
    repo.search_events.return_value = [
        EventSearchResultDTO(
            event=event, participant_count=7, user_attendance=attendance
        )
    ]

    page = await service.get_events(user_id=attendance.user_id if signed_in else None)

    [item] = page.items
    assert item.participant_count == 7
    assert item.is_registered is (True if signed_in else None)
    assert item.my_qr_token == (f"proof-{attendance.id}" if signed_in else None)


@pytest.mark.asyncio
async def test_listing_reports_a_proof_that_cannot_be_issued(event_service_closure):
    service, _, repo = event_service_closure
    event = _event()
    repo.search_events.return_value = [
        EventSearchResultDTO(
            event=event,
            participant_count=1,
            user_attendance=_attendance(event.id, uuid4()),
        )
    ]

    with (
        patch(
            f"{_SERVICE}.attendance_tokens.issue_token",
            side_effect=KeyError("material"),
        ),
        captured_log_events(event_service) as events,
    ):
        page = await service.get_events(user_id=uuid4())

    assert page.items[0].my_qr_token is None
    assert events == [
        {
            "event": "event.attendance_proof_generation_failed",
            "log_level": "debug",
            "error_type": "KeyError",
        }
    ]


@pytest.mark.asyncio
async def test_legacy_registrations_keep_the_requested_language(
    event_service_closure, collaborators
):
    service, _, repo = event_service_closure
    attendance = _attendance(uuid4(), uuid4())
    repo.list_user_attended_events.return_value = [(_event(), attendance, 3)]

    [item] = await service.get_my_events(attendance.user_id, locale="en")

    assert (item.title, item.location) == ("English title", "Room EN")
    assert item.my_qr_token == f"proof-{attendance.id}"
    assert repo.list_user_attended_events.await_args.kwargs["locale"] == "en"


@pytest.mark.asyncio
async def test_legacy_registrations_over_capacity_require_pages(event_service_closure):
    service, _, repo = event_service_closure
    repo.list_user_attended_events.return_value = [None] * 1001

    with pytest.raises(MyEventsPaginationRequired) as caught:
        await service.get_my_events(uuid4())

    assert str(caught.value) == "My-events pagination is required"


@pytest.mark.asyncio
async def test_updating_a_missing_event_names_it(event_service_closure):
    service, _, repo = event_service_closure
    repo.get_for_edit.return_value = None
    event_id = uuid4()

    with pytest.raises(EntityNotFound) as caught:
        await service.update_event(event_id, schemas.EventUpdate(title="New"))

    assert caught.value.details == {"entity": "Event", "identifier": event_id}


@pytest.mark.asyncio
@pytest.mark.parametrize("field", ["starts_at", "ends_at"])
async def test_moving_one_end_of_an_event_past_the_other_is_refused(
    field, event_service_closure
):
    service, _, repo = event_service_closure
    event = _event()
    repo.get_for_edit.return_value = event
    moved = event.ends_at if field == "starts_at" else event.starts_at

    with pytest.raises(
        ValueError, match=translate("validation.events.end_after_start")
    ):
        await service.update_event(
            event.id, schemas.EventUpdate.model_construct(**{field: moved})
        )

    repo.update.assert_not_awaited()


@pytest.mark.asyncio
async def test_retitling_an_event_does_not_recheck_its_stored_times(
    event_service_closure,
):
    service, _, repo = event_service_closure
    event = _event()
    repo.get_for_edit.return_value = event.model_copy(
        update={"ends_at": event.starts_at}
    )

    await service.update_event(event.id, schemas.EventUpdate(title="New"))

    repo.update.assert_awaited_once_with(event.id, {"title": "New"})


@pytest.mark.asyncio
async def test_deleted_event_loses_its_row_and_reports_leftovers(
    event_service_closure,
):
    service, _, repo = event_service_closure
    event = _event(image_url="/static/event_images/poster.jpg")
    repo.get_for_edit.return_value = event
    repo.delete_event_files.return_value = ["/static/event_files/agenda.pdf"]

    with (
        patch(
            f"{_SERVICE}.delete_unreferenced_owned_event_image",
            side_effect=OSError("disk"),
        ),
        patch("app.utils.files.delete_static_file", side_effect=OSError("disk")),
        captured_log_events(event_service) as events,
    ):
        assert await service.delete_event(event.id) is True

    repo.get.assert_not_awaited()
    repo.delete.assert_awaited_once_with(event.id)
    assert [
        (e["event"], e["log_level"], e["exception_type"], e["object_ref"])
        for e in events
    ] == [
        (
            "Failed to safely clean event image",
            "warning",
            "OSError",
            log_reference("event-image", "/static/event_images/poster.jpg"),
        ),
        (
            "Failed to delete event file",
            "warning",
            "OSError",
            log_reference("event-file", "/static/event_files/agenda.pdf"),
        ),
    ]


@pytest.mark.asyncio
async def test_registering_for_a_missing_event_names_it(event_service_closure):
    service, _, repo = event_service_closure
    repo.get_for_registration.return_value = None
    data = schemas.EventAttendanceCreate(event_id=uuid4())

    with pytest.raises(EntityNotFound) as caught:
        await service.register_attendance(data, uuid4())

    assert caught.value.details == {"entity": "Event", "identifier": data.event_id}


@pytest.mark.asyncio
async def test_existing_registration_is_completed_and_shared(
    event_service_closure, collaborators
):
    service, _, repo = event_service_closure
    sync, _ = collaborators
    event = _event()
    user_id = uuid4()
    stored = _attendance(event.id, user_id)
    repo.get_for_registration.return_value = event
    repo.get_attendance.return_value = stored
    repo.update_attendance.return_value = stored

    await service.register_attendance(
        schemas.EventAttendanceCreate(event_id=event.id), user_id
    )

    [call] = repo.update_attendance.await_args_list
    assert call.args[:2] == (event.id, user_id)
    assert call.args[2]["registered_at"].utcoffset() == timedelta(0)
    sync.assert_awaited_once_with(event.id, user_id, attending=True)


@pytest.mark.asyncio
async def test_new_registration_is_stamped_and_refreshes_both_statistics(
    event_service_closure, collaborators
):
    service, _, repo = event_service_closure
    _, invalidate = collaborators
    event = _event()
    user_id = uuid4()
    repo.get_for_registration.return_value = event
    repo.get_attendance.return_value = None
    repo.create_attendance.return_value = _attendance(event.id, user_id)

    await service.register_attendance(
        schemas.EventAttendanceCreate(event_id=event.id), user_id
    )

    created = repo.create_attendance.await_args.kwargs
    assert created["registered_at"].utcoffset() == timedelta(0)
    invalidate.assert_awaited_once_with(
        user_ids=user_id, kinds=("attendance", "participation")
    )


@pytest.mark.asyncio
async def test_registration_won_by_another_request_is_completed(
    event_service_closure, collaborators
):
    service, uow, repo = event_service_closure
    sync, invalidate = collaborators
    event = _event()
    user_id = uuid4()
    raced = _attendance(event.id, user_id)
    stored = _attendance(event.id, user_id, datetime.now(UTC))
    repo.get_for_registration.return_value = event
    repo.get_attendance.side_effect = [None, raced]
    repo.create_attendance.return_value = raced
    repo.update_attendance.return_value = stored
    uow.commit.side_effect = [IntegrityError("duplicate", {}, Exception()), None]

    result = await service.register_attendance(
        schemas.EventAttendanceCreate(event_id=event.id), user_id
    )

    assert result.qr_token == f"proof-{stored.id}"
    [call] = repo.update_attendance.await_args_list
    assert call.args[:2] == (event.id, user_id)
    assert list(call.args[2]) == ["registered_at"]
    assert call.args[2]["registered_at"].utcoffset() == timedelta(0)
    sync.assert_awaited_once_with(event.id, user_id, attending=True)
    invalidate.assert_awaited_once_with(
        user_ids=user_id, kinds=("attendance", "participation")
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("event_left", [True, False])
async def test_failed_registration_without_a_winner_says_why(
    event_left, event_service_closure, collaborators
):
    service, uow, repo = event_service_closure
    event = _event()
    repo.get_for_registration.return_value = event
    repo.get_attendance.return_value = None
    repo.create_attendance.return_value = _attendance(event.id, uuid4())
    repo.get.return_value = event if event_left else None
    uow.commit.side_effect = IntegrityError("duplicate", {}, Exception())
    data = schemas.EventAttendanceCreate(event_id=event.id)

    with pytest.raises((ValueError, EntityNotFound)) as caught:
        await service.register_attendance(data, uuid4())

    if event_left:
        assert str(caught.value) == translate(
            "errors.events.attendance_registration_failed"
        )
    else:
        assert caught.value.details == {"entity": "Event", "identifier": event.id}


@pytest.mark.asyncio
async def test_cancelled_registration_is_withdrawn_everywhere(
    event_service_closure, collaborators
):
    service, _, repo = event_service_closure
    sync, invalidate = collaborators
    repo.delete_attendance.return_value = True
    data = schemas.EventAttendanceCreate(event_id=uuid4())
    user_id = uuid4()
    repo.get_for_registration.return_value = _event(data.event_id)

    assert await service.unregister_attendance(data, user_id) == {"ok": True}

    sync.assert_awaited_once_with(data.event_id, user_id, attending=False)
    invalidate.assert_awaited_once_with(
        user_ids=user_id, kinds=("attendance", "participation")
    )


@pytest.mark.parametrize(
    "changed",
    [
        pytest.param({"user_id": uuid4()}, id="another-user"),
        pytest.param({"search": "lecture"}, id="another-search"),
        pytest.param({"location": "Library"}, id="another-location"),
        pytest.param({"is_active": False}, id="another-activity"),
    ],
)
@pytest.mark.asyncio
async def test_get_events_refuses_a_cursor_issued_for_another_query(
    event_service_closure, changed
):
    service, _, repo = event_service_closure
    repo.search_events.return_value = [
        EventSearchResultDTO(event=_event(), participant_count=0, user_attendance=None),
        EventSearchResultDTO(event=_event(), participant_count=0, user_attendance=None),
    ]
    query = {
        "user_id": uuid4(),
        "search": "seminar",
        "location": "Hall",
        "is_active": True,
        "limit": 1,
        "order": "starts_at_asc",
    }
    first_page = await service.get_events(**query)
    await service.get_events(**query, cursor=first_page.next_cursor)

    with pytest.raises(event_service.InvalidEventsCursor):
        await service.get_events(**{**query, **changed}, cursor=first_page.next_cursor)


@pytest.mark.asyncio
async def test_create_and_update_event_forward_locale_on_invalid_time_range(
    event_service_closure,
):
    service, _, repo = event_service_closure
    event = _event()
    repo.get_for_edit.return_value = event
    expected = translate("validation.events.end_after_start", locale="en")

    with pytest.raises(ValueError) as create_exc:
        await service.create_event(
            schemas.EventCreate.model_construct(
                starts_at=event.starts_at,
                ends_at=event.starts_at,
            ),
            uuid4(),
            locale="en",
        )
    assert str(create_exc.value) == expected

    with pytest.raises(ValueError) as update_exc:
        await service.update_event(
            event.id,
            schemas.EventUpdate.model_construct(ends_at=event.starts_at),
            locale="en",
        )
    assert str(update_exc.value) == expected

    expected_ru = translate("validation.events.end_after_start", locale="ru")
    with pytest.raises(ValueError) as create_ru_exc:
        await service.create_event(
            schemas.EventCreate.model_construct(
                starts_at=event.starts_at,
                ends_at=event.starts_at,
            ),
            uuid4(),
            locale="ru",
        )
    assert str(create_ru_exc.value) == expected_ru

    with pytest.raises(ValueError) as update_ru_exc:
        await service.update_event(
            event.id,
            schemas.EventUpdate.model_construct(ends_at=event.starts_at),
            locale="ru",
        )
    assert str(update_ru_exc.value) == expected_ru
