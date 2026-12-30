import datetime
import uuid
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.models import Event, EventFile
from app.repositories.event_repository import EventRepository
from app.utils.uuid_v7 import generate_uuid7


@pytest.mark.asyncio
async def test_event_repository_attendance(db_session, user_factory):
    user = await user_factory()
    repo = EventRepository(db_session)

    starts = datetime.datetime.now(datetime.UTC) + datetime.timedelta(days=1)
    ends = starts + datetime.timedelta(hours=2)

    event = Event(
        id=generate_uuid7(),
        title="Workshop",
        starts_at=starts,
        ends_at=ends,
        created_by=user.id,
    )
    db_session.add(event)
    await db_session.commit()

    # 1. Create attendance
    attendance = await repo.create_attendance(
        id=generate_uuid7(),
        event_id=event.id,
        user_id=user.id,
        qr_secret="sec",  # pragma: allowlist secret
        qr_hmac="hmac",
    )
    assert attendance.event_id == event.id

    # 2. Get attendance
    loaded = await repo.get_attendance(event.id, user.id)
    assert loaded is not None
    assert loaded.qr_secret == "sec"  # pragma: allowlist secret

    # 3. Update attendance
    updated = await repo.update_attendance(
        event.id,
        user.id,
        {"qr_secret": "updated_sec"},  # pragma: allowlist secret
    )
    assert updated is not None
    assert updated.qr_secret == "updated_sec"  # pragma: allowlist secret

    # Update non-existent (passing actual fields, empty updates is a syntax error in SQLite)
    assert (
        await repo.update_attendance(uuid.uuid4(), user.id, {"qr_secret": "no"})
        is None  # pragma: allowlist secret
    )

    # 4. List user attended events
    events = await repo.list_user_attended_events(user.id, limit=2, locale="en")
    assert len(events) == 1
    assert events[0][0].id == event.id
    assert events[0][1].user_id == user.id
    assert events[0][2] == 1

    # 5. Delete attendance
    deleted = await repo.delete_attendance(event.id, user.id)
    assert deleted is True

    # Delete non-existent
    deleted_missing = await repo.delete_attendance(event.id, user.id)
    assert deleted_missing is False


@pytest.mark.asyncio
async def test_event_repository_files(db_session, user_factory):
    user = await user_factory()
    repo = EventRepository(db_session)

    starts = datetime.datetime.now(datetime.UTC) + datetime.timedelta(days=1)
    ends = starts + datetime.timedelta(hours=2)

    event = Event(
        id=generate_uuid7(),
        title="Event with Files",
        starts_at=starts,
        ends_at=ends,
        created_by=user.id,
    )
    db_session.add(event)
    await db_session.commit()

    file_rec = EventFile(
        id=generate_uuid7(),
        event_id=event.id,
        file_url="https://example.com/file.pdf",
    )
    db_session.add(file_rec)
    await db_session.commit()

    # 1. Get event files
    assert [f.file_url for f in await repo.get_event_files(event.id)] == [
        "https://example.com/file.pdf"
    ]

    # 2. Delete event files
    deleted_urls = await repo.delete_event_files(event.id)
    assert deleted_urls == ["https://example.com/file.pdf"]
    assert await repo.get_event_files(event.id) == []


@pytest.mark.asyncio
async def test_event_repository_search_events_sqlite_compatible(
    db_session, user_factory
):
    user = await user_factory()
    repo = EventRepository(db_session)

    starts = datetime.datetime.now(datetime.UTC) + datetime.timedelta(days=1)
    ends = starts + datetime.timedelta(hours=2)

    event = Event(
        id=generate_uuid7(),
        title="SQLite Compatible Search",
        event_type="webinar",
        location="Remote",
        starts_at=starts,
        ends_at=ends,
        created_by=user.id,
    )
    db_session.add(event)
    await db_session.commit()

    # 1. Test get_event_with_details (without attendance)
    det = await repo.get_event_with_details(event.id, user.id)
    assert det is not None
    assert det.event.title == "SQLite Compatible Search"
    assert det.participant_count == 0
    assert det.user_attendance is None

    # Test get_event_with_details with user_id = None
    det_no_user = await repo.get_event_with_details(event.id, None)
    assert det_no_user is not None
    assert det_no_user.user_attendance is None

    # Test get_event_with_details for missing event
    assert await repo.get_event_with_details(uuid.uuid4(), user.id) is None

    # 2. Test search_events with empty search query (compatible with SQLite)
    results = await repo.search_events(
        user_id=user.id,
        event_type="webinar",
        location="Remote",
        is_active=True,
        limit=5,
    )
    assert len(results) >= 1
    assert results[0].event.id == event.id

    # Call with is_active=False
    results_inactive = await repo.search_events(
        is_active=False,
        limit=5,
    )
    assert len(results_inactive) == 0

    # Call with cursor
    results_cursor = await repo.search_events(
        cursor=(starts, event.id),
        limit=5,
    )
    assert len(results_cursor) == 0

    # Call with no conditions (is_active=None, location=None, event_type=None)
    results_all = await repo.search_events(
        is_active=None,
        limit=5,
    )
    assert len(results_all) >= 1


@pytest.mark.asyncio
async def test_event_repository_search_events_postgres_query_builder():
    # Mock AsyncDatabaseSession to verify generated SQL statement without running on SQLite
    mock_db = AsyncMock()
    mock_result = MagicMock()
    # Mocking result.all() to return a mock row with a real EventDTO
    from app.schemas.dtos import EventDTO

    mock_event_dto = EventDTO(
        id=uuid.uuid4(),
        title="Rust Conf",
        title_en="Rust Conf EN",
        description="Description",
        description_en="Description EN",
        location="Remote",
        location_en="Remote EN",
        event_type="conference",
        event_type_en="conf",
        starts_at=datetime.datetime.now(datetime.UTC),
        ends_at=datetime.datetime.now(datetime.UTC) + datetime.timedelta(hours=1),
        created_by=uuid.uuid4(),
        created_at=datetime.datetime.now(datetime.UTC),
        is_active=True,
        speaker=None,
        image_url=None,
        about=None,
        about_en=None,
    )
    mock_row = (mock_event_dto, 1, None, 0.5)
    mock_result.all.return_value = [mock_row]
    mock_db.execute.return_value = mock_result

    repo = EventRepository(mock_db)

    await repo.search_events(search_query="rust conference")

    # Verify mock execute was called and inspect the compiled SQL
    assert mock_db.execute.called
    stmt = mock_db.execute.call_args[0][0]
    sql_str = str(stmt)

    # Assert PostgreSQL-specific tsquery and @@ operations exist in compiled query
    assert "@@" in sql_str
    assert "plainto_tsquery" in sql_str


@pytest.mark.asyncio
@pytest.mark.asyncio
async def test_count_search_events_without_filters_counts_visible_rows(
    db_session, user_factory
):
    user = await user_factory()
    repo = EventRepository(db_session)
    frozen_now = datetime.datetime(2026, 10, 17, 12, 0, tzinfo=datetime.UTC)

    assert await repo.count_search_events(is_active=None, now=frozen_now) == 0

    starts_at_values = (
        frozen_now - datetime.timedelta(hours=2),
        frozen_now + datetime.timedelta(hours=1),
    )
    db_session.add_all(
        [
            Event(
                id=generate_uuid7(),
                title=f"Unfiltered event count {index}",
                starts_at=starts_at,
                ends_at=starts_at + datetime.timedelta(hours=1),
                created_by=user.id,
                is_active=(index == 1),
            )
            for index, starts_at in enumerate(starts_at_values)
        ]
    )
    await db_session.commit()

    # Event.is_active is the manual-hide flag: the hidden row is not counted.
    assert await repo.count_search_events(is_active=None, now=frozen_now) == 1


@pytest.mark.asyncio
async def test_find_event_files_by_filename_matches_hierarchical_flat_and_escapes_like(
    db_session, user_factory
):
    user = await user_factory()
    repo = EventRepository(db_session)
    starts = datetime.datetime.now(datetime.UTC) + datetime.timedelta(days=1)
    event = Event(
        id=generate_uuid7(),
        title="Files search event",
        starts_at=starts,
        ends_at=starts + datetime.timedelta(hours=1),
        created_by=user.id,
    )
    db_session.add(event)
    await db_session.flush()

    flat_name = f"event_{event.id}_{uuid.uuid4().hex}.pdf"
    rows = [
        EventFile(
            id=uuid.UUID(int=(1 << 90) + 1),
            event_id=event.id,
            file_url=f"/static/event_files/event_{event.id}/agenda.pdf?v=1",
        ),
        EventFile(
            id=uuid.UUID(int=(1 << 90) + 2),
            event_id=event.id,
            file_url=f"/static/event_files/event_{event.id}/agenda.pdf#p=1",
        ),
        EventFile(
            id=uuid.UUID(int=(1 << 90) + 3),
            event_id=event.id,
            file_url=f"/static/event_files/{flat_name}",
        ),
        EventFile(
            id=uuid.UUID(int=(1 << 90) + 4),
            event_id=event.id,
            file_url=f"/static/event_files/event_{event.id}/aXb_!c.pdf",
        ),
    ]
    db_session.add_all(rows)
    await db_session.commit()

    hier = await repo.find_event_files_by_filename(event.id, "agenda.pdf")
    assert [row.file_url for row in hier] == [rows[0].file_url, rows[1].file_url]
    assert (
        len(await repo.find_event_files_by_filename(event.id, "agenda.pdf", limit=1))
        == 1
    )

    flat = await repo.find_event_files_by_filename(event.id, flat_name)
    assert [row.file_url for row in flat] == [rows[2].file_url]

    assert await repo.find_event_files_by_filename(event.id, "a%b_!c.pdf") == []
    assert await repo.find_event_files_by_filename(event.id, "a_b_!c.pdf") == []


@pytest.mark.asyncio
async def test_find_event_files_by_filename_matches_bare_stored_keys_only(
    db_session, user_factory
):
    user = await user_factory()
    repo = EventRepository(db_session)
    starts = datetime.datetime.now(datetime.UTC) + datetime.timedelta(days=1)
    event = Event(
        id=generate_uuid7(),
        title="Bare key files event",
        starts_at=starts,
        ends_at=starts + datetime.timedelta(hours=1),
        created_by=user.id,
    )
    db_session.add(event)
    await db_session.flush()

    rows = [
        EventFile(
            id=uuid.UUID(int=(1 << 91) + 1),
            event_id=event.id,
            file_url=f"event_files/event_{event.id}/agenda.pdf",
        ),
        EventFile(
            id=uuid.UUID(int=(1 << 91) + 2),
            event_id=event.id,
            file_url=f"event_files/event_{event.id}/agenda.pdf?sig=1",
        ),
        EventFile(
            id=uuid.UUID(int=(1 << 91) + 3),
            event_id=event.id,
            file_url=f"event_files/event_{event.id}/agenda.pdf#frag",
        ),
        EventFile(
            id=uuid.UUID(int=(1 << 91) + 4),
            event_id=event.id,
            file_url=f"other_event_files/event_{event.id}/agenda.pdf",
        ),
    ]
    db_session.add_all(rows)
    await db_session.commit()

    found = await repo.find_event_files_by_filename(event.id, "agenda.pdf")
    assert [row.file_url for row in found] == [
        rows[0].file_url,
        rows[1].file_url,
        rows[2].file_url,
    ]
