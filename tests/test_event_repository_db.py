"""Real-DB tests for EventRepository registration / attendance / file / search methods.

The existing ``test_event_repository_coverage.py`` exercises the list/search paths
against a mocked session. This file complements it with the attendance lifecycle,
event-file URLs, ``get_event_with_details``, and the non-full-text ``search_events``
filter branches (event_type / location / is_active / cursor) — all clearer to assert
against the real SQLite ``db_session``. ``events`` / ``event_attendance`` / ``event_files``
are created via the conftest DDL. Search builds PostgreSQL-only expressions: on
SQLite they run over the stand-ins of ``tests/helpers/fulltext_sqlite.py``, and
the DB performance gate runs this file on PostgreSQL itself. The ranked
pagination of the listing is in ``test_ranked_content_pagination.py``.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

import app.models as models
import app.repositories.event_repository as event_repository_module
from app.core.events import register_event_listeners
from app.models import Event
from app.models.domain_events import StoredEvent
from app.repositories.event_repository import EventRepository
from tests.helpers.fulltext_sqlite import fulltext_stand_ins, stored_words

_NOW = datetime(2026, 10, 17, 12, tzinfo=UTC)
# Start hour by id number. Ids and hours contradict each other and three events
# share one hour, so only a complete sort gives the expected order.
_HOURS = {30: 1, 10: 2, 50: 2, 20: 2, 40: 3}
_ASCENDING = [30, 10, 20, 50, 40]


def _uid(number: int) -> uuid.UUID:
    return uuid.UUID(int=(0xE << 124) + number)


def _fixed_event(
    number: int,
    *,
    creator: uuid.UUID | None,
    hours: int = 1,
    ends_after: int = 1,
    **fields: Any,
) -> Event:
    starts_at = _NOW + timedelta(hours=hours)
    fields.setdefault("title", f"Event {number}")
    return Event(
        id=_uid(number),
        starts_at=starts_at,
        ends_at=starts_at + timedelta(hours=ends_after),
        created_by=creator,
        created_at=_NOW,
        **fields,
    )


async def _attend(db: AsyncSession, event_number: int, user_id: uuid.UUID) -> None:
    db.add(
        models.EventAttendance(
            event_id=_uid(event_number),
            user_id=user_id,
            qr_secret=f"code-{event_number}-{user_id.hex[-6:]}",
            qr_hmac="h",
        )
    )
    await db.flush()


@pytest.fixture
def campus_clock(monkeypatch: pytest.MonkeyPatch) -> datetime:
    """Freeze the repository clock on a host whose local time is ahead of UTC."""

    class FrozenClock(datetime):
        @classmethod
        def now(cls, tz=None):
            if tz is None:
                return (_NOW + timedelta(hours=3)).replace(tzinfo=None)
            return _NOW.astimezone(tz)

    monkeypatch.setattr(event_repository_module, "datetime", FrozenClock)
    return _NOW


@pytest.fixture
def event_repo_db(db_session: AsyncSession) -> EventRepository:
    return EventRepository(db_session)


async def _add_event(
    db: AsyncSession,
    created_by: uuid.UUID,
    *,
    title: str = "Event",
    event_type: str | None = None,
    location: str | None = None,
    starts_in_hours: int = 1,
    duration_hours: int = 2,
    created_at: datetime | None = None,
) -> Event:
    now = datetime.now(UTC)
    starts = now + timedelta(hours=starts_in_hours)
    event = Event(
        title=title,
        event_type=event_type,
        location=location,
        starts_at=starts,
        ends_at=starts + timedelta(hours=duration_hours),
        created_by=created_by,
        is_active=True,
        created_at=created_at or now,
    )
    db.add(event)
    await db.flush()
    return event


@pytest.mark.asyncio
async def test_attendance_lifecycle(event_repo_db, db_session, user_factory):
    user = await user_factory()
    event = await _add_event(db_session, user.id)

    assert await event_repo_db.get_attendance(event.id, user.id) is None

    created = await event_repo_db.create_attendance(
        event_id=event.id, user_id=user.id, qr_secret="secret", qr_hmac="hmac"
    )
    assert created is not None

    got = await event_repo_db.get_attendance(event.id, user.id)
    assert got is not None

    attended = await event_repo_db.list_user_attended_events(
        user.id,
        limit=2,
        locale="en",
    )
    assert any(
        row.id == event.id and attendance.user_id == user.id and count == 1
        for row, attendance, count in attended
    )

    deleted = await event_repo_db.delete_attendance(event.id, user.id)
    assert deleted is True
    assert await event_repo_db.get_attendance(event.id, user.id) is None


@pytest.mark.asyncio
async def test_update_attendance(event_repo_db, db_session, user_factory):
    # Isolated test: update_attendance uses RETURNING, supported on SQLite 3.35+.
    user = await user_factory()
    event = await _add_event(db_session, user.id)
    await event_repo_db.create_attendance(
        event_id=event.id, user_id=user.id, qr_secret="s", qr_hmac="h"
    )
    updated = await event_repo_db.update_attendance(
        event.id, user.id, {"qr_hmac": "h2"}
    )
    assert updated is not None
    # Missing attendance → None.
    assert (
        await event_repo_db.update_attendance(event.id, uuid.uuid4(), {"qr_hmac": "x"})
        is None
    )


@pytest.mark.asyncio
async def test_event_file_urls_and_delete(event_repo_db, db_session, user_factory):
    user = await user_factory()
    event = await _add_event(db_session, user.id)
    event_file = models.EventFile(
        event_id=event.id, file_url="http://example.com/file.pdf"
    )
    db_session.add(event_file)
    await db_session.flush()

    files = await event_repo_db.get_event_files(event.id)
    assert len(files) == 1
    assert files[0].id == event_file.id
    assert files[0].event_id == event.id
    assert files[0].file_url == "http://example.com/file.pdf"

    deleted_urls = await event_repo_db.delete_event_files(event.id)
    assert deleted_urls == ["http://example.com/file.pdf"]
    await db_session.flush()
    assert await event_repo_db.get_event_files(event.id) == []


@pytest.mark.asyncio
async def test_get_event_with_details(event_repo_db, db_session, user_factory):
    user = await user_factory()
    event = await _add_event(db_session, user.id)
    await event_repo_db.create_attendance(
        event_id=event.id, user_id=user.id, qr_secret="s", qr_hmac="h"
    )

    result = await event_repo_db.get_event_with_details(event.id, user.id)
    assert result is not None
    assert result.event.id == event.id
    assert result.participant_count >= 1
    assert result.user_attendance is not None

    # Missing event → None.
    assert await event_repo_db.get_event_with_details(uuid.uuid4(), user.id) is None


@pytest.mark.asyncio
async def test_get_event_with_details_treats_hidden_event_as_missing(
    event_repo_db, db_session, user_factory
):
    user = await user_factory()
    event = await _add_event(db_session, user.id)
    await event_repo_db.create_attendance(
        event_id=event.id, user_id=user.id, qr_secret="s", qr_hmac="h"
    )
    event.is_active = False
    await db_session.flush()

    assert await event_repo_db.get_event_with_details(event.id, user.id) is None
    assert await event_repo_db.get_event_with_details(event.id, None) is None


@pytest.mark.asyncio
async def test_search_events_filter_branches(event_repo_db, db_session, user_factory):
    user = await user_factory()
    await _add_event(
        db_session, user.id, title="Conf", event_type="conference", location="Hall A"
    )

    by_type = await event_repo_db.search_events(event_type="confer")
    assert any(r.event.event_type == "conference" for r in by_type)

    by_loc = await event_repo_db.search_events(location="Hall")
    assert len(by_loc) >= 1

    # is_active=False → only past events; the future event is excluded.
    inactive = await event_repo_db.search_events(is_active=False)
    assert isinstance(inactive, list)

    # cursor branch.
    cursored = await event_repo_db.search_events(
        cursor=(datetime.now(UTC) - timedelta(hours=1), uuid.uuid4())
    )
    assert isinstance(cursored, list)


@pytest.mark.parametrize(
    ("time_filter", "expected_titles"),
    [
        (True, {"Upcoming"}),
        (False, {"Archived"}),
        (None, {"Upcoming", "Archived"}),
    ],
)
@pytest.mark.asyncio
async def test_manually_hidden_event_is_excluded_from_listing_and_total(
    event_repo_db, db_session, user_factory, time_filter, expected_titles
):
    """Manual visibility remains mandatory for every temporal filter mode."""
    user = await user_factory()
    now = datetime.now(UTC)
    db_session.add_all(
        [
            Event(
                title=title,
                starts_at=now + timedelta(hours=start_offset),
                ends_at=now + timedelta(hours=end_offset),
                created_by=user.id,
                is_active=visible,
                created_at=now,
            )
            for title, start_offset, end_offset, visible in (
                ("Upcoming", 1, 3, True),
                ("Archived", -3, -1, True),
                ("Hidden upcoming", 1, 3, False),
                ("Hidden archived", -3, -1, False),
            )
        ]
    )
    await db_session.flush()

    listed = await event_repo_db.search_events(is_active=time_filter, now=now)
    assert {row.event.title for row in listed} == expected_titles
    count = await event_repo_db.count_search_events(is_active=time_filter, now=now)
    assert count == len(expected_titles)


@pytest.mark.asyncio
async def test_hidden_event_is_excluded_from_my_events(
    event_repo_db, db_session, user_factory
):
    """A hidden event's detail and ticket are 404, so its card must not be listed."""
    user = await user_factory()
    now = datetime.now(UTC)
    visible, hidden = (
        Event(
            title=title,
            starts_at=now + timedelta(hours=1),
            ends_at=now + timedelta(hours=3),
            created_by=user.id,
            is_active=is_active,
            created_at=now,
        )
        for title, is_active in (("Visible", True), ("Hidden", False))
    )
    db_session.add_all([visible, hidden])
    await db_session.flush()
    for event in (visible, hidden):
        await event_repo_db.create_attendance(
            event_id=event.id, user_id=user.id, qr_secret="s", qr_hmac="h"
        )

    rows = await event_repo_db.list_user_attended_events(
        user.id, limit=10, locale="en", include_participant_count=False
    )

    assert [event.title for event, _attendance, _count in rows] == ["Visible"]


@pytest.mark.parametrize("limit", [True, False, -1, 0, 102, "100"])
@pytest.mark.asyncio
async def test_user_attended_event_query_rejects_unbounded_limits(
    event_repo_db, limit: Any
) -> None:
    with pytest.raises(ValueError, match="between 1 and 101"):
        await event_repo_db.list_user_attended_events(
            uuid.uuid4(), limit=limit, locale="en"
        )


@pytest.mark.parametrize(
    ("event_type", "location", "time_filter", "expected_indexes"),
    [
        pytest.param(None, None, None, {0, 1, 2, 3, 4, 6}, id="all-visible"),
        pytest.param(None, None, True, {0, 1, 3, 4, 6}, id="active"),
        pytest.param(None, None, False, {2}, id="archived"),
        pytest.param("WORK", None, None, {0, 1, 2, 4, 6}, id="type"),
        pytest.param(None, "HALL A", None, {0, 1, 2, 3, 6}, id="location"),
        pytest.param("WORK", "HALL A", None, {0, 1, 2, 6}, id="combined"),
        pytest.param("WORK", "HALL A", True, {0, 1, 6}, id="combined-active"),
        pytest.param("WORK", "HALL A", False, {2}, id="combined-archived"),
        pytest.param("missing", None, None, set(), id="no-type-match"),
        pytest.param(None, "missing", None, set(), id="no-location-match"),
    ],
)
@pytest.mark.asyncio
async def test_filtered_event_total_matches_exhaustive_listing(
    event_repo_db,
    db_session,
    user_factory,
    event_type: str | None,
    location: str | None,
    time_filter: bool | None,
    expected_indexes: set[int],
) -> None:
    user = await user_factory()
    now = datetime(2026, 10, 17, 12, tzinfo=UTC)
    records = [
        Event(
            title=f"Parity {index}",
            event_type=kind,
            location=place,
            event_type_en="workshop" if index == 6 else None,
            location_en="Hall A" if index == 6 else None,
            starts_at=now + timedelta(hours=end_offset - 2),
            ends_at=now + timedelta(hours=end_offset),
            created_at=now,
            created_by=user.id,
            is_active=visible,
        )
        for index, (kind, place, end_offset, visible) in enumerate(
            [
                ("workshop", "Hall A", 2, True),
                ("workshop", "Hall A", 0, True),
                ("workshop", "Hall A", -1, True),
                ("lecture", "Hall A", 2, True),
                ("workshop", "Remote", 2, True),
                ("workshop", "Hall A", 2, False),
                ("Лекция", "Удалённо", 2, True),
            ]
        )
    ]
    db_session.add_all(records)
    await db_session.flush()

    # The limit exceeds this entire isolated fixture, making the list exhaustive.
    listed = await event_repo_db.search_events(
        event_type=event_type,
        location=location,
        is_active=time_filter,
        now=now,
        limit=len(records) + 1,
    )
    expected_ids = {records[index].id for index in expected_indexes}
    listed_ids = [row.event.id for row in listed]
    assert set(listed_ids) == expected_ids
    assert len(listed_ids) == len(expected_ids)

    total = await event_repo_db.count_search_events(
        event_type=event_type,
        location=location,
        is_active=time_filter,
        now=now,
    )
    assert total == len(listed_ids) == len(expected_ids)

    first_page = await event_repo_db.search_events(
        event_type=event_type,
        location=location,
        is_active=time_filter,
        now=now,
        limit=1,
    )
    assert len(first_page) == min(total, 1)
    assert {row.event.id for row in first_page} <= expected_ids


@pytest.mark.parametrize("page_size", [1, 2])
@pytest.mark.parametrize(
    ("order", "expected"),
    [
        (None, _ASCENDING),
        ("starts_at_asc", _ASCENDING),
        ("starts_at_desc", _ASCENDING[::-1]),
    ],
)
async def test_listing_pages_follow_time_then_id_without_gaps_or_repeats(
    event_repo_db, db_session, user_factory, order, expected, page_size
):
    user = await user_factory()
    for number in (50, 40, 10, 30, 20):
        db_session.add(_fixed_event(number, creator=user.id, hours=_HOURS[number]))
        await db_session.flush()

    seen: list[uuid.UUID] = []
    cursor = None
    for _ in range(len(expected) + 1):
        page = await event_repo_db.search_events(
            order=order, limit=page_size, cursor=cursor, now=_NOW
        )
        if not page:
            break
        seen.extend(row.event.id for row in page)
        last = page[-1].event.id.int - _uid(0).int
        cursor = (_NOW + timedelta(hours=_HOURS[last]), str(_uid(last)))

    assert seen == [_uid(number) for number in expected]


async def test_listing_reports_counts_and_only_the_readers_own_registration(
    event_repo_db, db_session, user_factory
):
    reader, other = await user_factory(), await user_factory()
    db_session.add_all([_fixed_event(n, creator=other.id, hours=n) for n in (1, 2, 3)])
    await db_session.flush()
    await _attend(db_session, 1, other.id)
    await _attend(db_session, 1, reader.id)
    await _attend(db_session, 3, other.id)

    mine = await event_repo_db.search_events(user_id=str(reader.id), now=_NOW)
    anonymous = await event_repo_db.search_events(now=_NOW)

    for rows in (mine, anonymous):
        assert [(row.event.id, row.participant_count) for row in rows] == [
            (_uid(1), 2),
            (_uid(2), 0),
            (_uid(3), 1),
        ]
        assert [row.rank for row in rows] == [None, None, None]
    assert [row.user_attendance for row in anonymous] == [None, None, None]
    assert [row.user_attendance and row.user_attendance.user_id for row in mine] == [
        reader.id,
        None,
        None,
    ]


async def test_event_detail_ignores_the_readers_other_registrations(
    event_repo_db, db_session, user_factory
):
    reader, other = await user_factory(), await user_factory()
    db_session.add_all([_fixed_event(n, creator=other.id) for n in (1, 2)])
    await db_session.flush()
    await _attend(db_session, 2, reader.id)
    await _attend(db_session, 1, other.id)

    detail = await event_repo_db.get_event_with_details(str(_uid(1)), str(reader.id))

    assert detail is not None
    assert detail.event.id == _uid(1)
    assert detail.participant_count == 1
    assert detail.user_attendance is None


async def test_registration_changes_touch_one_user_and_one_event(
    event_repo_db, db_session, user_factory
):
    first, second = await user_factory(), await user_factory()
    db_session.add_all([_fixed_event(n, creator=first.id) for n in (1, 2)])
    await db_session.flush()
    pairs = [(n, user.id) for n in (1, 2) for user in (first, second)]
    for number, user_id in pairs:
        await _attend(db_session, number, user_id)

    async def stored() -> dict[tuple[int, uuid.UUID], str]:
        rows = await db_session.execute(
            select(
                models.EventAttendance.event_id,
                models.EventAttendance.user_id,
                models.EventAttendance.qr_hmac,
            )
        )
        return {(event_id.int - _uid(0).int, user): mac for event_id, user, mac in rows}

    for number, user_id in pairs:
        found = await event_repo_db.get_attendance(_uid(number), user_id)
        assert found is not None
        assert (found.event_id, found.user_id) == (_uid(number), user_id)

    changed = await event_repo_db.update_attendance(
        str(_uid(1)), str(first.id), {"qr_hmac": "new"}
    )
    assert changed is not None
    assert await stored() == {
        pair: "new" if pair == (1, first.id) else "h" for pair in pairs
    }

    assert await event_repo_db.delete_attendance(_uid(1), first.id) is True
    assert set(await stored()) == set(pairs) - {(1, first.id)}
    # A second writer finds the registration already gone and removes nothing.
    assert await event_repo_db.delete_attendance(_uid(1), first.id) is False
    assert set(await stored()) == set(pairs) - {(1, first.id)}


async def test_current_attendance_needs_the_exact_event_and_user(
    event_repo_db, db_session, user_factory
):
    attendee, stranger = await user_factory(), await user_factory()
    # An event whose organiser account is gone still admits its attendees.
    db_session.add_all([_fixed_event(n, creator=None) for n in (1, 2)])
    await db_session.flush()
    await _attend(db_session, 1, attendee.id)
    await _attend(db_session, 2, stranger.id)

    check = event_repo_db.has_current_attendance
    assert await check(str(_uid(1)), str(attendee.id)) is True
    assert await check(_uid(2), attendee.id) is False
    assert await check(_uid(1), stranger.id) is False


async def test_registration_lock_returns_the_requested_event(
    event_repo_db, db_session, user_factory
):
    user = await user_factory()
    db_session.add_all([_fixed_event(n, creator=user.id) for n in (1, 2, 3)])
    await db_session.flush()

    locked = await event_repo_db.get_for_registration(str(_uid(2)))

    assert locked is not None
    assert locked.id == _uid(2)
    assert await event_repo_db.get_for_registration(_uid(9)) is None


async def test_listing_and_total_default_to_events_not_yet_ended_in_utc(
    event_repo_db, db_session, user_factory, campus_clock
):
    user = await user_factory()
    db_session.add_all(
        [
            _fixed_event(1, creator=user.id, hours=-3),
            _fixed_event(2, creator=user.id, hours=0),
        ]
    )
    await db_session.flush()

    listed = await event_repo_db.search_events()

    assert [row.event.id for row in listed] == [_uid(2)]
    assert await event_repo_db.count_search_events() == 1


async def test_the_listing_stops_at_twenty_rows_by_default(
    event_repo_db, db_session, user_factory
):
    user = await user_factory()
    db_session.add_all(
        [_fixed_event(n, creator=user.id, hours=n) for n in range(1, 22)]
    )
    await db_session.flush()

    assert len(await event_repo_db.search_events(now=_NOW)) == 20


@pytest.mark.parametrize(
    ("filters", "expected"),
    [
        ({"event_type": "0%"}, [1]),
        ({"event_type": "a_c"}, [3]),
        ({"location": "0%"}, [1]),
        ({"location": "a_c"}, [3]),
    ],
)
async def test_listing_filters_take_wildcard_characters_literally(
    event_repo_db, db_session, user_factory, filters, expected
):
    user = await user_factory()
    # The second and fourth rows match only if "%" or "_" work as wildcards.
    values = {1: "50%", 2: "0 seats", 3: "a_c", 4: "abc"}
    for column in ("event_type", "location"):
        base = 0 if column == "event_type" else 10
        for number, value in values.items():
            db_session.add(
                _fixed_event(
                    base + number, creator=user.id, hours=number, **{column: value}
                )
            )
            db_session.add(
                _fixed_event(
                    base + number + 100,
                    creator=user.id,
                    hours=number + 10,
                    **{f"{column}_en": value},
                )
            )
    await db_session.flush()

    listed = await event_repo_db.search_events(now=_NOW, **filters)

    base = 0 if "event_type" in filters else 10
    wanted = [_uid(base + n) for n in expected]
    wanted += [_uid(base + n + 100) for n in expected]
    assert [row.event.id for row in listed] == wanted
    assert await event_repo_db.count_search_events(now=_NOW, **filters) == len(wanted)


@pytest.fixture
async def searching(db_session: AsyncSession):
    async with fulltext_stand_ins(db_session):
        yield


def _searchable(number: int, *, hours: int = 1, **fields: Any) -> Event:
    """An event with its words; on PostgreSQL the column generates them."""
    fields.setdefault("title", f"Event {number}")
    searched = ("title", "title_en", "location", "description", "description_en")
    words = stored_words(*(fields.get(name) for name in searched))
    return _fixed_event(number, creator=None, hours=hours, **words, **fields)


async def _found(
    repo: EventRepository, typed: str, *, english: bool = False, limit: int = 10
) -> list[int]:
    hits = await repo.search(typed, english=english, limit=limit)
    return [hit.id.int - _uid(0).int for hit in hits]


@pytest.mark.parametrize(
    ("typed", "expected"),
    [
        # One typed word is enough; more matched words rank higher.
        ("rust go", [2, 1]),
        ("pyth", [3]),
        # A part of a title or of a place, as plain text.
        ("ust d", [1]),
        ("ain hal", [3]),
        ("lavn", [4]),
        ("ourtyar", [5]),
        ("", []),
    ],
)
async def test_event_search_takes_any_word_among_the_listed_events(
    event_repo_db, db_session, searching, typed, expected
):
    db_session.add_all(
        [
            _searchable(1, title="rust day"),
            _searchable(2, title="go night", description="rust talk"),
            _searchable(3, title="talk", location="main hall", description="python"),
            _searchable(4, title="other", title_en="Slavnost"),
            _searchable(5, title="yard", location_en="Courtyard"),
            _searchable(6, title="rust go pyth", is_active=False),
        ]
    )
    await db_session.flush()

    assert await _found(event_repo_db, typed) == expected


async def test_event_search_lists_equal_matches_latest_first_up_to_the_limit(
    event_repo_db, db_session, searching
):
    hours = ((3, 1), (1, 3), (4, 2), (2, 4), (5, 1))
    db_session.add_all(
        [_searchable(n, hours=hour, title="meetup") for n, hour in hours]
    )
    await db_session.flush()

    assert await _found(event_repo_db, "meetup") == [2, 1, 4, 5, 3]
    assert await _found(event_repo_db, "meetup", limit=3) == [2, 1, 4]


@pytest.mark.parametrize(
    ("english", "expected"),
    [(False, ("Встреча", "")), (True, ("Meetup", "Bring a friend"))],
)
async def test_an_event_hit_is_shown_in_the_readers_language(
    event_repo_db, db_session, searching, english, expected
):
    db_session.add(
        _searchable(
            1, title="Встреча", title_en="Meetup", description_en="Bring a friend"
        )
    )
    await db_session.flush()

    (hit,) = await event_repo_db.search("meetup", english=english, limit=1)

    assert (hit.title, hit.summary) == expected


@pytest.mark.parametrize(
    ("typed", "expected"),
    [
        # The listing needs every word; only the last one may be unfinished.
        ("rust day", [1]),
        ("day rus", [1]),
        ("rus day", []),
        ("rust night day", []),
        ("main hall", [3]),
    ],
)
async def test_the_listing_search_needs_every_word(
    event_repo_db, db_session, searching, typed, expected
):
    db_session.add_all(
        [
            _searchable(1, title="rust", description="open day"),
            _searchable(2, title="rust night"),
            _searchable(3, title="talk", location="main hall"),
        ]
    )
    await db_session.flush()

    listed = await event_repo_db.search_events(search_query=typed, now=_NOW)

    assert [row.event.id for row in listed] == [_uid(n) for n in expected]
    total = await event_repo_db.count_search_events(search_query=typed, now=_NOW)
    assert total == len(expected)


@pytest.mark.parametrize(
    ("order", "expected"),
    [("starts_at_asc", [1, 2]), ("starts_at_desc", [2, 1])],
)
async def test_a_search_in_date_order_pages_by_date_alone(
    event_repo_db, db_session, searching, order, expected
):
    # The better match starts later in one order and earlier in the other.
    db_session.add_all(
        [
            _searchable(1, hours=1, title="rust rust rust"),
            _searchable(2, hours=2, title="rust"),
        ]
    )
    await db_session.flush()

    seen: list[uuid.UUID] = []
    cursor = None
    for _ in range(3):
        rows = await event_repo_db.search_events(
            search_query="rust", order=order, limit=1, cursor=cursor, now=_NOW
        )
        if not rows:
            break
        seen.append(rows[0].event.id)
        cursor = (rows[0].event.starts_at, rows[0].event.id)

    assert seen == [_uid(number) for number in expected]


async def test_a_cursor_of_a_hidden_event_does_not_say_whether_it_matches(
    event_repo_db, db_session, searching
):
    db_session.add_all(
        [
            _searchable(1, title="rust day"),
            _searchable(2, title="secret rust rust", is_active=False),
        ]
    )
    await db_session.flush()

    async def after(number: int, typed: str) -> list[uuid.UUID]:
        # A cursor without a rank: the rank is read from the row it names.
        rows = await event_repo_db.search_events(
            search_query=typed, cursor=(_NOW, _uid(number)), now=_NOW
        )
        return [row.event.id for row in rows]

    for typed in ("rust", "secret"):
        assert await after(2, typed) == await after(9, typed) == []


async def test_event_update_is_announced_with_the_event_and_its_new_title(
    event_repo_db, db_session, user_factory
):
    await register_event_listeners()
    user = await user_factory()
    db_session.add(_fixed_event(1, creator=user.id))
    await db_session.commit()

    assert await event_repo_db.update(_uid(9), {"title": "Nobody"}) is None
    await event_repo_db.update(str(_uid(1)), {"title": "Moved to Friday"})
    await db_session.commit()

    payloads = (
        await db_session.scalars(
            select(StoredEvent.payload).where(StoredEvent.event_type == "event.updated")
        )
    ).all()
    assert [(p["event_id_entity"], p["title"]) for p in payloads] == [
        (str(_uid(1)), "Moved to Friday")
    ]
