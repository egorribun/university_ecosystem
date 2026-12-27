from datetime import UTC, date, datetime, timedelta, timezone
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from sqlalchemy.exc import IntegrityError

import app.models as models
from app.core.log_reference import log_reference
from app.schemas import schemas
from app.schemas.dtos.event import (
    EventAttendanceDTO,
    EventDTO,
    EventSearchResultDTO,
)
from app.services.event_service import EventService
from app.services.vector_service import SemanticSearchUnavailableError


@pytest.fixture
def mock_repo():
    repo = AsyncMock()
    # Mock db attribute for commit/refresh
    repo.db = AsyncMock()
    repo.db.commit = AsyncMock()
    repo.db.refresh = AsyncMock()
    repo.db.rollback = AsyncMock()
    repo.count_search_events.return_value = 0
    repo.db.add = MagicMock()
    return repo


@pytest.fixture
def mock_vector_service():
    return AsyncMock()


@pytest.fixture
def mock_uow(mock_repo):
    uow = AsyncMock()
    uow.events = mock_repo
    uow.session = mock_repo.db
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=None)
    uow.commit = AsyncMock()
    uow.flush = AsyncMock()
    uow.rollback = AsyncMock()
    return uow


@pytest.fixture
def event_service(mock_uow, mock_vector_service):
    return EventService(uow=mock_uow, vector_service=mock_vector_service)


def create_mock_event(event_id=None):
    mock_event = MagicMock(spec=models.Event)
    mock_event.id = event_id or uuid4()
    mock_event.title = "RU Title"
    mock_event.title_en = "EN Title"
    mock_event.description = "RU Desc"
    mock_event.description_en = "EN Desc"
    mock_event.location = "Loc RU"
    mock_event.location_en = "Loc EN"
    mock_event.event_type = "Type RU"
    mock_event.event_type_en = "Type EN"
    mock_event.starts_at = datetime.now(UTC)
    mock_event.ends_at = datetime.now(UTC) + timedelta(hours=1)
    mock_event.created_by = str(uuid4())
    mock_event.created_at = datetime.now(UTC)
    mock_event.is_active = True
    mock_event.speaker = "Speaker"
    mock_event.image_url = "http://example.com/img.jpg"
    mock_event.about = "About RU"
    mock_event.about_en = "About EN"
    mock_event.files = []
    mock_event.attendance = []
    return mock_event


@pytest.mark.asyncio
async def test_get_events(event_service, mock_repo, mock_vector_service):
    mock_vector_service.get_embedding.return_value = [0.1, 0.2, 0.3]
    mock_repo.search_events.return_value = []

    await event_service.get_events(search="test")

    mock_vector_service.get_embedding.assert_awaited_once_with("test")
    mock_repo.search_events.assert_awaited_once()
    kwargs = mock_repo.search_events.call_args.kwargs
    assert kwargs["search_query"] == "test"
    assert kwargs["query_embedding"] == [0.1, 0.2, 0.3]


@pytest.mark.asyncio
async def test_get_events_keeps_text_search_when_semantic_search_is_unavailable(
    event_service, mock_repo, mock_vector_service
):
    mock_vector_service.get_embedding.side_effect = SemanticSearchUnavailableError(
        "provider detail must not escape the text-search path"
    )

    await event_service.get_events(search="campus policy")

    kwargs = mock_repo.search_events.await_args.kwargs
    assert kwargs["search_query"] == "campus policy"
    assert kwargs["query_embedding"] is None


@pytest.mark.asyncio
async def test_get_events_issue_token_fails(
    event_service, mock_repo, mock_vector_service
):
    user_id = uuid4()
    mock_event = create_mock_event()
    mock_dto = EventDTO(
        id=mock_event.id,
        title=str(mock_event.title),
        description=str(mock_event.description),
        location=str(mock_event.location),
        event_type=str(mock_event.event_type),
        starts_at=mock_event.starts_at,
        ends_at=mock_event.ends_at,
        created_by=str(mock_event.created_by),
        created_at=mock_event.created_at,
        is_active=True,
        title_en="EN",
        description_en="EN",
        location_en="EN",
        event_type_en="EN",
        about="RU",
        about_en="EN",
        image_url=None,
        speaker=None,
    )
    mock_attendance_dto = EventAttendanceDTO(
        id=uuid4(),
        user_id=user_id,
        event_id=mock_event.id,
        registered_at=datetime.now(UTC),
        qr_secret="sec",
        qr_hmac="hmac",
    )

    mock_repo.search_events.return_value = [
        EventSearchResultDTO(
            event=mock_dto, participant_count=10, user_attendance=mock_attendance_dto
        )
    ]
    mock_repo.count_search_events.return_value = 1

    with patch(
        "app.services.event_service.attendance_tokens.issue_token",
        side_effect=KeyError("token_fail"),
    ):
        res = await event_service.get_events(user_id=user_id)
        assert len(res.items) == 1
        assert res.items[0].my_qr_token is None


@pytest.mark.asyncio
async def test_create_event(event_service, mock_uow, mock_repo):
    user_id = uuid4()
    now = datetime.now(UTC)
    event_data = schemas.EventCreate(
        title="Test Event",
        description="Description",
        starts_at=now,
        ends_at=now + timedelta(hours=2),
        location="Location",
        event_type="test_type",
    )

    mock_event = create_mock_event()
    mock_repo.create.return_value = mock_event

    result = await event_service.create_event(event_data, user_id)

    mock_repo.create.assert_awaited_once()
    mock_uow.commit.assert_awaited_once()
    assert result == mock_event


@pytest.mark.asyncio
async def test_create_event_invalid_time(event_service):
    user_id = uuid4()
    now = datetime.now(UTC)
    event_data = schemas.EventCreate.model_construct(
        title="Test Event",
        starts_at=now,
        ends_at=now - timedelta(hours=1),
    )
    with pytest.raises(ValueError):
        await event_service.create_event(event_data, user_id)


@pytest.mark.asyncio
async def test_update_event(event_service, mock_uow, mock_repo):
    event_id = uuid4()
    update_data = schemas.EventUpdate(title="Updated Title")

    mock_event = create_mock_event(event_id)
    mock_repo.get_for_edit.return_value = mock_event

    updated_event = create_mock_event(event_id)
    updated_event.title = "Updated Title"
    mock_repo.update.return_value = updated_event

    result = await event_service.update_event(event_id, update_data)

    mock_repo.get_for_edit.assert_awaited_once_with(event_id)
    mock_repo.update.assert_awaited_once()
    mock_uow.commit.assert_awaited_once()
    assert result == updated_event


@pytest.mark.asyncio
async def test_update_event_invalid_time(event_service, mock_repo):
    event_id = uuid4()
    mock_event = create_mock_event(event_id)
    mock_repo.get_for_edit.return_value = mock_event

    update_data = schemas.EventUpdate.model_construct(
        starts_at=mock_event.starts_at,
        ends_at=mock_event.starts_at - timedelta(hours=1),
    )
    with pytest.raises(ValueError):
        await event_service.update_event(event_id, update_data)


@pytest.mark.asyncio
async def test_update_event_not_found(event_service, mock_repo):
    mock_repo.get_for_edit.return_value = None
    update_data = schemas.EventUpdate(title="New")

    from app.core.exceptions.domain import EntityNotFound

    with pytest.raises(EntityNotFound):
        await event_service.update_event(uuid4(), update_data)


@pytest.mark.asyncio
async def test_serialize_event(event_service):
    mock_event = create_mock_event()

    # Test RU locale
    res_ru = event_service.serialize_event(mock_event, locale="ru")
    assert res_ru.title == "RU Title"
    assert res_ru.description == "RU Desc"

    # Test EN locale
    res_en = event_service.serialize_event(mock_event, locale="en")
    assert res_en.title == "EN Title"
    assert res_en.description == "EN Desc"


@pytest.mark.asyncio
async def test_delete_event(event_service, mock_uow, mock_repo):
    event_id = uuid4()
    mock_event = create_mock_event(event_id)
    mock_repo.get.return_value = mock_event

    mock_result = MagicMock()
    mock_result.all.return_value = [("url1",), ("url2",)]
    mock_repo.db.execute.return_value = mock_result

    success = await event_service.delete_event(event_id)
    assert success is True
    mock_repo.get.assert_awaited_once_with(event_id)
    mock_repo.delete.assert_awaited_once_with(event_id)
    mock_uow.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_attendance_registration(event_service, mock_uow, mock_repo):
    data = schemas.EventAttendanceCreate(event_id=uuid4())
    user_id = uuid4()

    mock_repo.get_attendance.return_value = None
    mock_repo.get.return_value = create_mock_event()
    mock_repo.get_for_registration.return_value = create_mock_event()
    mock_attendance = EventAttendanceDTO(
        id=uuid4(), event_id=data.event_id, user_id=user_id, registered_at=None
    )
    mock_repo.create_attendance.return_value = mock_attendance

    with (
        patch(
            "app.services.event_service.attendance_tokens.issue_token",
            return_value="mock_token",
        ),
        patch(
            "app.services.event_service.attendance_tokens.generate_secret",
            return_value="secret",
        ),
        patch(
            "app.services.event_service.attendance_tokens.compute_secret_hmac",
            return_value="hmac",
        ),
    ):
        record = await event_service.register_attendance(data, user_id)
        assert record.user_id == user_id
        assert record.event_id == data.event_id
        mock_repo.create_attendance.assert_called()
        mock_uow.commit.assert_awaited()


@pytest.mark.asyncio
async def test_register_attendance_race_condition(event_service, mock_uow, mock_repo):
    data = schemas.EventAttendanceCreate(event_id=uuid4())
    user_id = uuid4()
    registered_at = datetime.now(UTC)
    raced_attendance = EventAttendanceDTO(
        id=uuid4(),
        event_id=data.event_id,
        user_id=user_id,
        registered_at=registered_at,
    )

    mock_repo.get_for_registration.return_value = create_mock_event(data.event_id)
    mock_repo.get_attendance.side_effect = [None, raced_attendance]
    mock_repo.create_attendance.side_effect = IntegrityError(
        "duplicate key value violates unique constraint", {}, Exception()
    )

    with (
        patch(
            "app.services.event_service.attendance_tokens.issue_token",
            return_value="mock_token",
        ),
        patch(
            "app.services.event_service.attendance_tokens.generate_secret",
            return_value="secret",
        ),
        patch(
            "app.services.event_service.attendance_tokens.compute_secret_hmac",
            return_value="hmac",
        ),
    ):
        record = await event_service.register_attendance(data, user_id)

    assert record.id == raced_attendance.id
    assert record.event_id == data.event_id
    assert record.user_id == user_id
    assert record.registered_at == registered_at
    assert record.qr_token == "mock_token"
    mock_repo.create_attendance.assert_awaited_once()
    assert mock_repo.get_attendance.await_count == 2
    assert all(
        awaited_call.args == (data.event_id, user_id)
        for awaited_call in mock_repo.get_attendance.await_args_list
    )
    mock_uow.rollback.assert_awaited_once()


@pytest.mark.asyncio
async def test_register_attendance_full_failure(event_service, mock_uow, mock_repo):
    data = schemas.EventAttendanceCreate(event_id=uuid4())
    user_id = uuid4()

    mock_repo.get_attendance.return_value = None
    mock_repo.get_for_registration.return_value = create_mock_event()
    mock_uow.commit.side_effect = IntegrityError("stmt", "params", "orig")
    mock_repo.get.return_value = None  # Event not found after retry

    with (
        patch(
            "app.services.event_service.attendance_tokens.generate_secret",
            return_value="secret",
        ),
        patch(
            "app.services.event_service.attendance_tokens.compute_secret_hmac",
            return_value="hmac",
        ),
    ):
        from app.core.exceptions.domain import EntityNotFound

        with pytest.raises(EntityNotFound):
            await event_service.register_attendance(data, user_id)


@pytest.mark.asyncio
async def test_unregister_attendance(event_service, mock_uow, mock_repo):
    data = schemas.EventAttendanceCreate(event_id=uuid4())
    user_id = uuid4()

    mock_record = MagicMock(spec=models.EventAttendance)
    mock_repo.get_attendance.return_value = mock_record
    mock_repo.delete_attendance.return_value = True

    res = await event_service.unregister_attendance(data, user_id)
    assert res == {"ok": True}
    mock_repo.delete_attendance.assert_awaited_once_with(data.event_id, user_id)
    mock_uow.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_get_event_detail(event_service, mock_repo):
    event_id = uuid4()
    user_id = uuid4()
    mock_event = create_mock_event(event_id)
    mock_dto = EventDTO(
        **{
            k: getattr(mock_event, k)
            for k in EventDTO.model_fields
            if hasattr(mock_event, k)
        }
    )

    mock_repo.get_event_with_details.return_value = EventSearchResultDTO(
        event=mock_dto, participant_count=5, user_attendance=None
    )

    res = await event_service.get_event_detail(event_id, user_id)
    assert res.id == event_id
    assert res.participant_count == 5
    assert res.is_registered is False


@pytest.mark.asyncio
async def test_get_event_detail_not_found(event_service, mock_repo):
    mock_repo.get_event_with_details.return_value = None

    res = await event_service.get_event_detail(uuid4(), uuid4())
    assert res is None


@pytest.mark.asyncio
async def test_get_my_events_page(event_service, mock_repo):
    user_id = uuid4()
    mock_event = create_mock_event()

    mock_attendance = MagicMock(spec=models.EventAttendance)
    mock_attendance.user_id = user_id
    mock_repo.list_user_attended_events.return_value = [
        (mock_event, mock_attendance, 4)
    ]

    with patch(
        "app.services.event_service.attendance_tokens.issue_token",
        return_value="mock_token",
    ):
        res = await event_service.get_my_events_page(user_id, locale="ru", limit=10)
        assert len(res.items) == 1
        assert res.items[0].title == "RU Title"
        assert res.items[0].is_registered is True
        assert res.items[0].my_qr_token == "mock_token"
        assert res.items[0].participant_count == 4
        assert res.has_more is False
        assert res.next_cursor is None
        mock_repo.list_user_attended_events.assert_awaited_once_with(
            user_id,
            limit=11,
            locale="ru",
            category=None,
            starts_at_from=None,
            starts_at_before=None,
            upcoming_after=None,
            sort="newest",
            cursor_key=None,
        )


@pytest.mark.asyncio
async def test_get_event_detail_with_attendance(event_service, mock_repo):
    event_id = uuid4()
    user_id = uuid4()
    mock_event = create_mock_event(event_id)
    mock_dto = EventDTO.model_validate(mock_event)
    mock_attendance_dto = EventAttendanceDTO(
        id=uuid4(),
        user_id=user_id,
        event_id=event_id,
        registered_at=datetime.now(UTC),
        qr_secret="secret",
        qr_hmac="hmac",
    )

    mock_repo.get_event_with_details.return_value = EventSearchResultDTO(
        event=mock_dto, participant_count=5, user_attendance=mock_attendance_dto
    )

    with (
        patch(
            "app.services.event_service.attendance_tokens.issue_token",
            return_value="mock_token",
        ),
        patch(
            "app.services.event_service.attendance_tokens.ensure_secret_material",
            return_value=False,
        ),
    ):
        res = await event_service.get_event_detail(event_id, user_id)
        assert res.id == event_id
        assert res.is_registered is True
        assert res.my_qr_token == "mock_token"


@pytest.mark.asyncio
async def test_unregister_attendance_not_found(event_service, mock_repo):
    mock_repo.get_attendance.return_value = None
    mock_repo.delete_attendance.return_value = False
    res = await event_service.unregister_attendance(MagicMock(), uuid4())
    assert res == {"ok": False}


# --------------------------------------------------------------------------- #
# delete_event — not-found guard + best-effort file-cleanup on OSError         #
# --------------------------------------------------------------------------- #


@pytest.mark.asyncio
async def test_delete_event_not_found_returns_false(event_service, mock_repo):
    mock_repo.get.return_value = None
    assert await event_service.delete_event(uuid4()) is False


@pytest.mark.asyncio
async def test_delete_event_swallows_file_cleanup_errors(
    event_service, mock_uow, mock_repo, caplog: pytest.LogCaptureFixture
) -> None:
    event_id = uuid4()
    mock_repo.get.return_value = create_mock_event(event_id)  # has image_url
    private_file_urls = [f"/storage/event_files/{uuid4()}.png" for _ in range(2)]
    mock_repo.get_event_file_urls.return_value = private_file_urls

    # Storage deletion failing is non-fatal — the commit already succeeded.
    with (
        patch("app.services.search_indexer.remove_document", new=AsyncMock()),
        patch(
            "app.utils.files.delete_static_file",
            new=AsyncMock(side_effect=OSError("storage down")),
        ) as delete_static_file,
    ):
        assert await event_service.delete_event(event_id) is True

    mock_uow.commit.assert_awaited_once()
    assert delete_static_file.await_count == 2
    assert caplog.text.count("Failed to delete event file") == 2
    for file_url in private_file_urls:
        assert file_url not in caplog.text
        assert log_reference("event-file", file_url) in caplog.text
    assert "OSError" in caplog.text


# --------------------------------------------------------------------------- #
# register_attendance — not-found + closed (active flag and expired window)    #
# --------------------------------------------------------------------------- #


@pytest.mark.asyncio
async def test_register_attendance_event_not_found(event_service, mock_repo):
    from app.core.exceptions.domain import EntityNotFound

    mock_repo.get_for_registration.return_value = None
    with pytest.raises(EntityNotFound):
        await event_service.register_attendance(
            schemas.EventAttendanceCreate(event_id=uuid4()), uuid4()
        )


@pytest.mark.asyncio
async def test_register_attendance_closed_when_inactive(event_service, mock_repo):
    ev = create_mock_event()
    ev.is_active = False
    mock_repo.get_for_registration.return_value = ev
    with pytest.raises(ValueError, match="registration_closed"):
        await event_service.register_attendance(
            schemas.EventAttendanceCreate(event_id=uuid4()), uuid4()
        )


@pytest.mark.asyncio
async def test_register_attendance_closed_when_window_expired(event_service, mock_repo):
    ev = create_mock_event()
    # Naive past datetime exercises the tz-normalisation branch + the
    # ends_at <= now "registration_closed" guard.
    ev.ends_at = datetime(2020, 1, 1)
    mock_repo.get_for_registration.return_value = ev
    with pytest.raises(ValueError, match="registration_closed"):
        await event_service.register_attendance(
            schemas.EventAttendanceCreate(event_id=uuid4()), uuid4()
        )


@pytest.mark.asyncio
async def test_register_attendance_updates_existing_unregistered(
    event_service, mock_uow, mock_repo
):
    data = schemas.EventAttendanceCreate(event_id=uuid4())
    user_id = uuid4()
    mock_repo.get_for_registration.return_value = create_mock_event()
    existing = EventAttendanceDTO(
        id=uuid4(), event_id=data.event_id, user_id=user_id, registered_at=None
    )
    mock_repo.get_attendance.return_value = existing
    mock_repo.update_attendance.return_value = existing

    with patch(
        "app.services.event_service.attendance_tokens.issue_token",
        return_value="tok",
    ):
        result = await event_service.register_attendance(data, user_id)

    # registered_at was None -> the update branch runs + commits + re-issues a token.
    mock_repo.update_attendance.assert_awaited_once()
    mock_uow.commit.assert_awaited_once()
    assert result.qr_token == "tok"


# --------------------------------------------------------------------------- #
# get_event_detail — ensure_secret_material refresh path                       #
# --------------------------------------------------------------------------- #


@pytest.mark.asyncio
async def test_get_event_detail_refreshes_secret_material(
    event_service, mock_uow, mock_repo
):
    event_id, user_id = uuid4(), uuid4()
    mock_event = create_mock_event(event_id)
    attendance = MagicMock()
    attendance.user_id = user_id
    attendance.qr_secret = "secret"
    attendance.qr_hmac = "hmac"

    result = MagicMock()
    result.event = mock_event
    result.participant_count = 3
    result.user_attendance = attendance
    mock_repo.get_event_with_details.return_value = result

    with (
        patch(
            "app.services.event_service.attendance_tokens.secret_material_updates",
            return_value={"qr_secret": "secret", "qr_hmac": "repaired"},
        ),
        patch(
            "app.services.event_service.attendance_tokens.issue_token",
            return_value="tok",
        ),
    ):
        out = await event_service.get_event_detail(event_id, user_id)

    # Explicit repairs are persisted before token issuance.
    mock_repo.update_attendance.assert_awaited_once_with(
        event_id, user_id, {"qr_secret": "secret", "qr_hmac": "repaired"}
    )
    mock_uow.commit.assert_awaited_once()
    assert out is not None
    assert out.my_qr_token == "tok"
    assert out.is_registered is True


# ---------------------------------------------------------------------------
# IntegrityError race-retry path — covers
# event_service.py:327-363, which the existing race test does not reach
# (it sets mock_repo.commit.side_effect, but register_attendance commits via
# self.uow.commit()). Here uow.commit raises IntegrityError on the FIRST call
# and succeeds on the retry.
# ---------------------------------------------------------------------------


def _registration_event():
    ev = MagicMock()
    ev.is_active = True
    ev.ends_at = datetime.now(UTC) + timedelta(hours=1)
    return ev


@pytest.mark.asyncio
async def test_register_attendance_integrity_retry_updates_registered_at(
    event_service, mock_uow, mock_repo
):
    data = schemas.EventAttendanceCreate(event_id=uuid4())
    user_id = uuid4()

    mock_repo.get_for_registration.return_value = _registration_event()
    # 1st get_attendance (pre-create) None; 2nd (post-race) returns a DTO with
    # registered_at=None → the retry_updates branch fires.
    raced = EventAttendanceDTO(
        id=uuid4(), event_id=data.event_id, user_id=user_id, registered_at=None
    )
    updated = EventAttendanceDTO(
        id=raced.id,
        event_id=data.event_id,
        user_id=user_id,
        registered_at=datetime.now(UTC),
    )
    mock_repo.get_attendance.side_effect = [None, raced]
    mock_repo.create_attendance.return_value = raced
    mock_repo.update_attendance.return_value = updated
    # uow.commit: 1st call (after create) raises, retry commit succeeds.
    mock_uow.commit.side_effect = [
        IntegrityError("dup", {}, Exception()),
        None,
    ]

    with patch(
        "app.services.event_service.attendance_tokens.issue_token",
        return_value="tok",
    ):
        result = await event_service.register_attendance(data, user_id)

    mock_uow.rollback.assert_awaited_once()
    mock_repo.update_attendance.assert_awaited_once()
    assert result.qr_token == "tok"


@pytest.mark.asyncio
async def test_register_attendance_integrity_retry_already_registered(
    event_service, mock_uow, mock_repo
):
    data = schemas.EventAttendanceCreate(event_id=uuid4())
    user_id = uuid4()

    mock_repo.get_for_registration.return_value = _registration_event()
    # Post-race DTO already has registered_at set → retry_updates stays empty,
    # so update_attendance + the retry commit are skipped (347-354 not taken).
    already = EventAttendanceDTO(
        id=uuid4(),
        event_id=data.event_id,
        user_id=user_id,
        registered_at=datetime.now(UTC),
    )
    mock_repo.get_attendance.side_effect = [None, already]
    mock_repo.create_attendance.return_value = already
    mock_uow.commit.side_effect = [IntegrityError("dup", {}, Exception())]

    with patch(
        "app.services.event_service.attendance_tokens.issue_token",
        return_value="tok2",
    ):
        result = await event_service.register_attendance(data, user_id)

    mock_uow.rollback.assert_awaited_once()
    mock_repo.update_attendance.assert_not_awaited()
    assert result.qr_token == "tok2"


@pytest.mark.asyncio
async def test_register_attendance_integrity_not_found_raises_value_error(
    event_service, mock_uow, mock_repo
):
    data = schemas.EventAttendanceCreate(event_id=uuid4())
    user_id = uuid4()

    mock_repo.get_for_registration.return_value = _registration_event()
    # Post-race get_attendance still None → fall to repo.get; a found event →
    # ValueError (registration failed), covering 335-337.
    mock_repo.get_attendance.side_effect = [None, None]
    mock_repo.create_attendance.return_value = EventAttendanceDTO(
        id=uuid4(), event_id=data.event_id, user_id=user_id, registered_at=None
    )
    mock_repo.get.return_value = MagicMock()  # event exists
    mock_uow.commit.side_effect = [IntegrityError("dup", {}, Exception())]

    with pytest.raises(ValueError):
        await event_service.register_attendance(data, user_id)
    mock_uow.rollback.assert_awaited_once()


def _create_event_payload(now: datetime) -> schemas.EventCreate:
    return schemas.EventCreate(
        title="Test Event",
        description="Description",
        starts_at=now,
        ends_at=now + timedelta(hours=2),
        location="Location",
        event_type="test_type",
    )


@pytest.mark.asyncio
async def test_create_event_syncs_creator_after_commit(
    event_service, mock_uow, mock_repo
):
    user_id = uuid4()
    mock_event = create_mock_event()
    mock_repo.create.return_value = mock_event
    order: list[str] = []
    mock_uow.commit.side_effect = lambda: order.append("commit")
    sync = AsyncMock(side_effect=lambda *_args: order.append("sync"))

    with patch("app.services.event_service.sync_event_creator", sync):
        result = await event_service.create_event(
            _create_event_payload(datetime.now(UTC)), user_id
        )

    assert result == mock_event
    sync.assert_awaited_once_with(mock_event.id, user_id)
    assert order == ["commit", "sync"]


@pytest.mark.asyncio
async def test_create_event_swallows_creator_sync_failure(
    event_service, mock_repo, mock_spicedb_relationship_writes
):
    import grpc.aio

    from app.auth.relationships import CREATOR_SYNC_ATTEMPTS

    mock_event = create_mock_event()
    mock_repo.create.return_value = mock_event
    mock_spicedb_relationship_writes.WriteRelationships.side_effect = (
        grpc.aio.AioRpcError(
            code=grpc.StatusCode.UNAVAILABLE,
            initial_metadata=grpc.aio.Metadata(),
            trailing_metadata=grpc.aio.Metadata(),
            details="spicedb down",
        )
    )

    creator_id = uuid4()
    with (
        patch("app.auth.relationships.CREATOR_RETRY_DELAY_SECONDS", 0),
        patch("app.auth.relationships.logger.warning") as warning,
    ):
        result = await event_service.create_event(
            _create_event_payload(datetime.now(UTC)), creator_id
        )

    # The event is committed, so the request must still succeed.
    assert result == mock_event
    warning.assert_called_once_with(
        "event_creator_relationship_sync_failed",
        operation="touch",
        relationship_ref=log_reference("event-creator", mock_event.id, creator_id),
        attempts=CREATOR_SYNC_ATTEMPTS,
        error_type="RelationshipWriteError",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("already_registered", [False, True])
async def test_existing_attendance_syncs_relationship_after_commit(
    event_service, mock_uow, mock_repo, already_registered
):
    data = schemas.EventAttendanceCreate(event_id=uuid4())
    user_id = uuid4()
    existing = EventAttendanceDTO(
        id=uuid4(),
        event_id=data.event_id,
        user_id=user_id,
        registered_at=datetime.now(UTC) if already_registered else None,
    )
    mock_repo.get_for_registration.return_value = _registration_event()
    mock_repo.get_attendance.return_value = existing
    mock_repo.update_attendance.return_value = existing
    order: list[str] = []
    mock_uow.commit.side_effect = lambda: order.append("commit")
    sync = AsyncMock(side_effect=lambda *_args, **_kwargs: order.append("sync"))

    with (
        patch("app.services.event_service.sync_event_attendee", sync),
        patch(
            "app.services.event_service.attendance_tokens.issue_token",
            return_value="token",
        ),
    ):
        result = await event_service.register_attendance(data, user_id)

    assert result.qr_token == "token"
    sync.assert_awaited_once_with(data.event_id, user_id, attending=True)
    assert order == ["commit", "sync"]


@pytest.mark.asyncio
@pytest.mark.parametrize("already_registered", [False, True])
async def test_existing_attendance_commit_failure_does_not_sync(
    event_service, mock_uow, mock_repo, already_registered
):
    data = schemas.EventAttendanceCreate(event_id=uuid4())
    user_id = uuid4()
    existing = EventAttendanceDTO(
        id=uuid4(),
        event_id=data.event_id,
        user_id=user_id,
        registered_at=datetime.now(UTC) if already_registered else None,
    )
    mock_repo.get_for_registration.return_value = _registration_event()
    mock_repo.get_attendance.return_value = existing
    mock_repo.update_attendance.return_value = existing
    mock_uow.commit.side_effect = RuntimeError("commit failed")
    sync = AsyncMock()

    with (
        patch("app.services.event_service.sync_event_attendee", sync),
        patch(
            "app.services.event_service.attendance_tokens.issue_token",
            return_value="token",
        ),
        pytest.raises(RuntimeError, match="commit failed"),
    ):
        await event_service.register_attendance(data, user_id)

    sync.assert_not_awaited()


@pytest.fixture
def side_effects():
    with (
        patch("app.services.event_service.sync_event_attendee") as attendee,
        patch("app.services.event_service.stats_cache") as stats,
        patch("app.services.event_service.events_cache_version") as version,
        patch("app.services.event_service.attendance_tokens.issue_token") as token,
    ):
        attendee.side_effect = None
        stats.invalidate_user_stats_cache = AsyncMock()
        version.increment = AsyncMock()
        token.return_value = "tok"
        yield MagicMock(attendee=attendee, stats=stats)


def _attendance(event_id, user_id, registered_at=None):
    return EventAttendanceDTO(
        id=uuid4(), event_id=event_id, user_id=user_id, registered_at=registered_at
    )


@pytest.mark.asyncio
async def test_new_registration_is_stored_announced_and_drops_cached_stats(
    event_service, mock_repo, side_effects
):
    data = schemas.EventAttendanceCreate(event_id=uuid4())
    user_id = uuid4()
    mock_repo.get_for_registration.return_value = _registration_event()
    mock_repo.get_attendance.return_value = None
    mock_repo.create_attendance.return_value = _attendance(data.event_id, user_id)

    result = await event_service.register_attendance(data, user_id)

    assert result.qr_token == "tok"
    stored = mock_repo.create_attendance.await_args.kwargs
    assert stored["registered_at"].tzinfo is UTC
    side_effects.attendee.assert_awaited_once_with(
        data.event_id, user_id, attending=True
    )
    side_effects.stats.invalidate_user_stats_cache.assert_awaited_once_with(
        user_ids=user_id, kinds=("attendance", "participation")
    )


@pytest.mark.asyncio
async def test_existing_registration_without_a_time_gets_one(
    event_service, mock_repo, side_effects
):
    data = schemas.EventAttendanceCreate(event_id=uuid4())
    user_id = uuid4()
    existing = _attendance(data.event_id, user_id)
    mock_repo.get_for_registration.return_value = _registration_event()
    mock_repo.get_attendance.return_value = existing
    mock_repo.update_attendance.return_value = existing

    await event_service.register_attendance(data, user_id)

    event_id, attendee_id, updates = mock_repo.update_attendance.await_args.args
    assert (event_id, attendee_id) == (data.event_id, user_id)
    assert list(updates) == ["registered_at"]
    assert updates["registered_at"].tzinfo is UTC


@pytest.mark.asyncio
async def test_concurrent_registration_drops_cached_stats(
    event_service, mock_uow, mock_repo, side_effects
):
    data = schemas.EventAttendanceCreate(event_id=uuid4())
    user_id = uuid4()
    raced = _attendance(data.event_id, user_id, datetime.now(UTC))
    mock_repo.get_for_registration.return_value = _registration_event()
    mock_repo.get_attendance.side_effect = [None, raced]
    mock_repo.create_attendance.side_effect = IntegrityError("dup", {}, Exception())

    await event_service.register_attendance(data, user_id)

    side_effects.attendee.assert_awaited_once_with(
        data.event_id, user_id, attending=True
    )
    side_effects.stats.invalidate_user_stats_cache.assert_awaited_once_with(
        user_ids=user_id, kinds=("attendance", "participation")
    )


@pytest.mark.asyncio
async def test_registration_conflict_for_a_deleted_event_names_that_event(
    event_service, mock_repo, side_effects
):
    from app.core.exceptions.domain import EntityNotFound

    data = schemas.EventAttendanceCreate(event_id=uuid4())
    mock_repo.get_for_registration.return_value = _registration_event()
    mock_repo.get_attendance.return_value = None
    mock_repo.create_attendance.side_effect = IntegrityError("fk", {}, Exception())
    mock_repo.get.return_value = None

    with pytest.raises(EntityNotFound) as exc_info:
        await event_service.register_attendance(data, uuid4())

    assert exc_info.value.details == {"entity": "Event", "identifier": data.event_id}
    mock_repo.get.assert_awaited_once_with(data.event_id)


@pytest.mark.asyncio
async def test_registration_for_a_missing_event_names_that_event(
    event_service, mock_repo
):
    from app.core.exceptions.domain import EntityNotFound

    data = schemas.EventAttendanceCreate(event_id=uuid4())
    mock_repo.get_for_registration.return_value = None

    with pytest.raises(EntityNotFound) as exc_info:
        await event_service.register_attendance(data, uuid4())

    assert exc_info.value.details == {"entity": "Event", "identifier": data.event_id}


@pytest.mark.asyncio
async def test_registration_closes_exactly_when_the_event_ends(
    event_service, mock_repo
):
    ends_at = datetime(2027, 3, 1, 12, 0, tzinfo=UTC)

    class FrozenDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            return ends_at

    ending = MagicMock(is_active=True, ends_at=ends_at)
    mock_repo.get_for_registration.return_value = ending

    with (
        patch("app.services.event_service.datetime", FrozenDateTime),
        pytest.raises(ValueError, match=r"^registration_closed$"),
    ):
        await event_service.register_attendance(
            schemas.EventAttendanceCreate(event_id=uuid4()), uuid4()
        )

    mock_repo.get_attendance.assert_not_awaited()


@pytest.mark.asyncio
async def test_unrepairable_attendance_secret_names_the_registration(
    event_service, mock_uow, mock_repo
):
    from app.core.exceptions.domain import EntityNotFound

    attendance = _attendance(uuid4(), uuid4())
    mock_repo.update_attendance.return_value = None

    with pytest.raises(EntityNotFound) as exc_info:
        await event_service._with_secret_material(attendance.event_id, attendance)

    assert exc_info.value.details == {
        "entity": "EventAttendance",
        "identifier": attendance.id,
    }
    mock_uow.commit.assert_not_awaited()


def test_serialize_event_keeps_the_english_type_beside_the_localized_one(
    event_service,
):
    result = event_service.serialize_event(create_mock_event(), "ru")

    assert result.event_type == "Type RU"
    assert result.event_type_en == "Type EN"


def _scheduled(mock_repo, starts_at, ends_at):
    event = create_mock_event()
    event.starts_at = starts_at
    event.ends_at = ends_at
    mock_repo.get_for_edit.return_value = event
    mock_repo.update.return_value = event
    return event


@pytest.mark.asyncio
async def test_update_of_other_fields_does_not_revalidate_stored_dates(
    event_service, mock_repo
):
    start = datetime(2027, 3, 1, 12, 0, tzinfo=UTC)
    event = _scheduled(mock_repo, start, start - timedelta(hours=1))

    await event_service.update_event(event.id, schemas.EventUpdate(title="New"))

    mock_repo.update.assert_awaited_once_with(event.id, {"title": "New"})


@pytest.mark.asyncio
async def test_update_refuses_an_event_that_would_end_as_it_starts(
    event_service, mock_repo
):
    start = datetime(2027, 3, 1, 12, 0, tzinfo=UTC)
    event = _scheduled(mock_repo, start, start + timedelta(hours=2))
    update = schemas.EventUpdate.model_construct(starts_at=start, ends_at=start)

    with pytest.raises(ValueError):
        await event_service.update_event(event.id, update)

    mock_repo.update.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(("offset", "accepted"), [(1, True), (-1, False)])
async def test_internal_update_of_the_end_is_checked_against_the_stored_start(
    event_service, mock_repo, offset, accepted
):
    start = datetime(2027, 3, 1, 12, 0, tzinfo=UTC)
    event = _scheduled(mock_repo, start, start + timedelta(hours=2))
    update = schemas.EventUpdate.model_construct(
        _fields_set={"ends_at"}, ends_at=start + timedelta(hours=offset)
    )

    if accepted:
        await event_service.update_event(event.id, update)
        mock_repo.update.assert_awaited_once()
    else:
        with pytest.raises(ValueError):
            await event_service.update_event(event.id, update)
        mock_repo.update.assert_not_awaited()


@pytest.mark.asyncio
async def test_update_of_a_missing_event_names_it(event_service, mock_repo):
    from app.core.exceptions.domain import EntityNotFound

    event_id = uuid4()
    mock_repo.get_for_edit.return_value = None

    with pytest.raises(EntityNotFound) as exc_info:
        await event_service.update_event(event_id, schemas.EventUpdate(title="New"))

    assert exc_info.value.details == {"entity": "Event", "identifier": event_id}


@pytest.mark.asyncio
async def test_a_lost_registration_race_completes_the_winning_record(
    event_service, mock_repo, side_effects
):
    data = schemas.EventAttendanceCreate(event_id=uuid4())
    user_id = uuid4()
    raced = _attendance(data.event_id, user_id)
    mock_repo.get_for_registration.return_value = _registration_event()
    mock_repo.get_attendance.side_effect = [None, raced]
    mock_repo.create_attendance.side_effect = IntegrityError("dup", {}, Exception())
    mock_repo.update_attendance.return_value = raced

    await event_service.register_attendance(data, user_id)

    event_id, attendee_id, updates = mock_repo.update_attendance.await_args.args
    assert (event_id, attendee_id) == (data.event_id, user_id)
    assert updates["registered_at"].tzinfo is UTC
    side_effects.attendee.assert_awaited_once_with(
        data.event_id, user_id, attending=True
    )
    side_effects.stats.invalidate_user_stats_cache.assert_awaited_once_with(
        user_ids=user_id, kinds=("attendance", "participation")
    )


@pytest.fixture
def local_zone_ahead_of_utc(monkeypatch):
    """Make a naive time read as local differ from the same time read as UTC."""
    import time

    if hasattr(time, "tzset"):
        monkeypatch.setenv("TZ", "Etc/GMT-3")
        time.tzset()
    yield
    if hasattr(time, "tzset"):
        monkeypatch.undo()
        time.tzset()


def test_cursor_times_are_written_in_utc(local_zone_ahead_of_utc):
    from app.services.event_service import _event_cursor_timestamp

    assert _event_cursor_timestamp(datetime(2030, 1, 1, 12)) == (
        "2030-01-01T12:00:00+00:00"
    )
    assert _event_cursor_timestamp(
        datetime(2030, 1, 1, 12, tzinfo=timezone(timedelta(hours=3)))
    ) == ("2030-01-01T09:00:00+00:00")


def test_a_my_events_cursor_keeps_the_instant_of_a_zoned_start():
    from app.services.event_service import (
        _decode_my_events_cursor,
        _encode_my_events_cursor,
    )

    start = datetime(2030, 1, 1, 12, tzinfo=timezone(timedelta(hours=3)))
    event = MagicMock(starts_at=start, id=uuid4())

    cursor = _encode_my_events_cursor(
        sort="newest", binding="binding", event=event, participant_count=0
    )

    assert _decode_my_events_cursor(cursor, sort="newest", binding="binding") == (
        start,
        event.id,
    )


@pytest.mark.parametrize("value", [True, 1.5])
def test_a_popularity_cursor_needs_a_whole_number(value):
    import base64
    import json

    from app.services.event_service import (
        InvalidMyEventsCursor,
        _decode_my_events_cursor,
    )

    payload = {
        "v": 1,
        "sort": "popular",
        "filter": "binding",
        "key": {"value": value, "id": str(uuid4())},
    }
    cursor = base64.urlsafe_b64encode(json.dumps(payload).encode()).decode()

    with pytest.raises(InvalidMyEventsCursor):
        _decode_my_events_cursor(cursor.rstrip("="), sort="popular", binding="binding")


def test_a_damaged_events_cursor_says_so():
    from app.services.event_service import InvalidEventsCursor, _decode_events_cursor

    with pytest.raises(InvalidEventsCursor, match=r"^Invalid events cursor$"):
        _decode_events_cursor("e2:?", order="starts_at_asc", binding="binding")


@pytest.mark.parametrize(
    ("date_range", "anchor"),
    [("month", date(9999, 12, 15)), ("today", date(1, 1, 1))],
    ids=["after-the-last-day", "before-the-first-instant"],
)
def test_a_date_range_past_the_calendar_says_so(monkeypatch, date_range, anchor):
    from app.services import event_service as event_service_module

    # A campus east of Greenwich has no UTC instant for the very first midnight.
    monkeypatch.setattr(
        event_service_module.settings, "campus_timezone", "Europe/Moscow"
    )
    from app.services.event_service import (
        InvalidMyEventsQuery,
        _my_events_date_bounds,
    )

    with pytest.raises(
        InvalidMyEventsQuery, match=r"^Date range is outside supported bounds$"
    ):
        _my_events_date_bounds(date_range, anchor)


def test_the_events_cursor_is_bound_to_each_named_filter():
    import hashlib

    from app.services.event_service import _events_cursor_binding

    binding = _events_cursor_binding(
        user_id=None,
        locale="en",
        limit=10,
        search="",
        event_type="lecture",
        location="",
        is_active=None,
        order="starts_at_asc",
    )

    assert (
        binding
        == hashlib.sha256(
            b'{"is_active":null,"limit":10,"locale":"en","location":"",'
            b'"order":"starts_at_asc","search":"","type":"lecture","user":null}'
        ).hexdigest()
    )


def test_a_serialized_event_keeps_its_english_type(event_service):
    assert event_service.serialize_event(create_mock_event(), "ru").event_type_en == (
        "Type EN"
    )


@pytest.mark.asyncio
async def test_listed_events_are_filtered_at_the_current_time(event_service, mock_repo):
    mock_repo.search_events.return_value = []
    before = datetime.now(UTC)

    await event_service.get_events()

    assert before <= mock_repo.search_events.await_args.kwargs["now"]
    # One row more than the default page shows whether another page follows.
    assert mock_repo.search_events.await_args.kwargs["limit"] == 21


@pytest.mark.asyncio
async def test_a_listing_survives_a_failed_attendance_proof_and_reports_it(
    event_service, mock_repo
):
    from app.services import event_service as event_service_module
    from tests.helpers.log_events import captured_log_events

    user_id = uuid4()
    listed = create_mock_event()
    attendance = EventAttendanceDTO(
        id=uuid4(),
        user_id=user_id,
        event_id=listed.id,
        registered_at=datetime.now(UTC),
    )
    mock_repo.search_events.return_value = [
        EventSearchResultDTO(
            event=EventDTO.model_validate(listed),
            participant_count=1,
            user_attendance=attendance,
        )
    ]
    mock_repo.count_search_events.return_value = 1

    with (
        patch(
            "app.services.event_service.attendance_tokens.issue_token",
            side_effect=KeyError("no proof"),
        ),
        captured_log_events(event_service_module) as events,
    ):
        page = await event_service.get_events(user_id=user_id)

    assert [item.my_qr_token for item in page.items] == [None]
    assert {
        "event": "event.attendance_proof_generation_failed",
        "log_level": "debug",
        "error_type": "KeyError",
    } in events


@pytest.mark.asyncio
async def test_my_events_are_listed_in_the_requested_language(event_service, mock_repo):
    user_id = uuid4()
    attendance = MagicMock(spec=models.EventAttendance)
    mock_repo.list_user_attended_events.return_value = [
        (create_mock_event(), attendance, 0)
    ]

    with patch(
        "app.services.event_service.attendance_tokens.issue_token",
        return_value="proof",
    ):
        listed = await event_service.get_my_events(user_id, locale="en")

    assert [item.title for item in listed] == ["EN Title"]


def test_a_cursor_of_another_format_is_refused():
    from app.services.event_service import (
        InvalidEventsCursor,
        _decode_events_cursor,
        _encode_events_cursor,
    )

    start, event_id = datetime(2030, 1, 1, tzinfo=UTC), uuid4()
    cursor = _encode_events_cursor(
        order="starts_at_asc", binding="binding", starts_at=start, event_id=event_id
    )

    assert _decode_events_cursor(cursor, order="starts_at_asc", binding="binding") == (
        start,
        event_id,
    )
    with pytest.raises(InvalidEventsCursor):
        _decode_events_cursor(
            "e1:" + cursor[3:], order="starts_at_asc", binding="binding"
        )
