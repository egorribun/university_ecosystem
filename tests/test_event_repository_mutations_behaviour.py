"""Behavioral tests covering EventRepository edit locks, search fields, and files."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from sqlalchemy import event as sqlalchemy_event
from sqlalchemy import update
from sqlalchemy.dialects import postgresql
from sqlalchemy.ext.asyncio import AsyncSession

import app.models as models
import app.repositories.event_repository as event_repository_module
from app.core.database import async_session
from app.models import Event
from app.repositories.event_repository import EventRepository
from tests.helpers.fulltext_sqlite import fulltext_stand_ins, stored_words

_NOW = datetime(2026, 10, 17, 12, tzinfo=UTC)


def _uid(number: int) -> uuid.UUID:
    return uuid.UUID(int=(0xD << 124) + number)


def _searchable(
    number: int,
    *,
    hours: int = 1,
    ends_after: int = 1,
    created_at: datetime = _NOW,
    **fields: Any,
) -> Event:
    """Build an event whose search words mirror PostgreSQL on SQLite."""
    starts_at = _NOW + timedelta(hours=hours)
    fields.setdefault("title", f"Event {number}")
    searched = (
        "title",
        "title_en",
        "location",
        "location_en",
        "description",
        "description_en",
        "about",
        "about_en",
    )
    words = stored_words(*(fields.get(name) for name in searched))
    return Event(
        id=_uid(number),
        starts_at=starts_at,
        ends_at=starts_at + timedelta(hours=ends_after),
        created_by=None,
        created_at=created_at,
        **words,
        **fields,
    )


async def _add_event(
    db_session: AsyncSession,
    created_by: uuid.UUID,
    *,
    title: str = "Event",
    is_active: bool = True,
) -> Event:
    event = Event(
        title=title,
        starts_at=_NOW + timedelta(hours=1),
        ends_at=_NOW + timedelta(hours=2),
        created_by=created_by,
        is_active=is_active,
        created_at=_NOW,
    )
    db_session.add(event)
    await db_session.flush()
    return event


@pytest.mark.asyncio
async def test_get_for_edit_refreshes_stale_copy_and_returns_none_when_missing(
    db_session: AsyncSession, user_factory: Any
) -> None:
    owner = await user_factory()
    event = await _add_event(db_session, owner.id, title="Original title")
    await db_session.commit()
    event_id = event.id

    cached = await db_session.get(Event, event_id)
    assert cached is event
    assert cached.title == "Original title"
    assert cached.is_active is True

    async with async_session() as editor:
        await editor.execute(
            update(Event)
            .where(Event.id == event_id)
            .values(title="Edited elsewhere", is_active=False)
        )
        await editor.commit()

    repo = EventRepository(db_session)
    locked = await repo.get_for_edit(str(event_id))
    assert locked is cached
    assert locked.id == event_id
    assert locked.title == "Edited elsewhere"
    assert locked.is_active is False
    assert await repo.get_for_edit(uuid.uuid4()) is None


@pytest.mark.asyncio
async def test_get_for_edit_locks_row_with_for_update_and_populate_existing(
    db_session: AsyncSession,
) -> None:
    statements: list[Any] = []

    def collect(execute_state: Any) -> None:
        if execute_state.is_select:
            statements.append(execute_state.statement)

    missing_id = uuid.uuid4()
    sqlalchemy_event.listen(db_session.sync_session, "do_orm_execute", collect)
    try:
        assert await EventRepository(db_session).get_for_edit(missing_id) is None
    finally:
        sqlalchemy_event.remove(db_session.sync_session, "do_orm_execute", collect)

    assert len(statements) == 1
    locked_stmt = statements[0]
    locked_sql = str(locked_stmt.compile(dialect=postgresql.dialect()))
    assert locked_sql.endswith(" FOR UPDATE")
    assert "NOWAIT" not in locked_sql
    assert "LOCKED" not in locked_sql
    assert "FOR SHARE" not in locked_sql
    assert locked_stmt.compile().params == {"id_1": missing_id}
    assert locked_stmt.get_execution_options()["populate_existing"] is True


@pytest.mark.asyncio
async def test_search_uses_russian_description_and_falls_back_when_english_blank(
    db_session: AsyncSession,
) -> None:
    async with fulltext_stand_ins(db_session):
        db_session.add_all(
            [
                _searchable(
                    1,
                    title="Встреча",
                    title_en="Meetup",
                    description="Подробный анонс",
                    description_en="Detailed overview",
                    location="Актовый зал",
                    location_en="Main Hall",
                    about="Запасной текст",
                    about_en="Backup text",
                ),
                _searchable(
                    2,
                    title="Семинар",
                    title_en="Seminar",
                    description="Только по-русски",
                    description_en="",
                    location="Аудитория",
                    location_en="Room",
                    about="Иной текст",
                    about_en="Other text",
                ),
            ]
        )
        await db_session.flush()
        repo = EventRepository(db_session)

        ru_hits = await repo.search("meetup", english=False, limit=5)
        en_hits = await repo.search("meetup", english=True, limit=5)
        fallback_hits = await repo.search("seminar", english=True, limit=5)

    assert [(hit.id, hit.title, hit.summary) for hit in ru_hits] == [
        (_uid(1), "Встреча", "Подробный анонс")
    ]
    assert [(hit.id, hit.title, hit.summary) for hit in en_hits] == [
        (_uid(1), "Meetup", "Detailed overview")
    ]
    assert [(hit.id, hit.title, hit.summary) for hit in fallback_hits] == [
        (_uid(2), "Seminar", "Только по-русски")
    ]


@pytest.mark.asyncio
async def test_search_breaks_rank_ties_by_starts_at_not_ends_at_or_created_at(
    db_session: AsyncSession,
) -> None:
    async with fulltext_stand_ins(db_session):
        db_session.add_all(
            [
                _searchable(
                    1,
                    title="symposium",
                    hours=3,
                    ends_after=1,
                    created_at=_NOW,
                ),
                _searchable(
                    2,
                    title="symposium",
                    hours=1,
                    ends_after=9,
                    created_at=_NOW + timedelta(hours=5),
                ),
            ]
        )
        await db_session.flush()

        hits = await EventRepository(db_session).search(
            "symposium", english=False, limit=5
        )

    assert [hit.id for hit in hits] == [_uid(1), _uid(2)]


@pytest.mark.asyncio
async def test_search_does_not_plain_match_midword_description_substrings(
    db_session: AsyncSession,
) -> None:
    async with fulltext_stand_ins(db_session):
        db_session.add(
            _searchable(
                1,
                title="Briefing",
                location="Room",
                description="python",
                description_en="jupiter",
            )
        )
        await db_session.flush()
        repo = EventRepository(db_session)

        assert await repo.search("ytho", english=False, limit=5) == []
        assert await repo.search("upite", english=True, limit=5) == []
        assert [
            hit.id for hit in await repo.search("pyth", english=False, limit=5)
        ] == [_uid(1)]
        assert [
            hit.id for hit in await repo.search("jupit", english=True, limit=5)
        ] == [_uid(1)]


@pytest.mark.asyncio
async def test_delete_event_files_returns_non_empty_urls_for_target_event_only(
    db_session: AsyncSession, user_factory: Any
) -> None:
    owner = await user_factory()
    target = await _add_event(db_session, owner.id, title="Target")
    other = await _add_event(db_session, owner.id, title="Other")
    db_session.add_all(
        [
            models.EventFile(event_id=target.id, file_url="https://example.com/a.pdf"),
            models.EventFile(event_id=target.id, file_url="https://example.com/b.pdf"),
            models.EventFile(event_id=target.id, file_url=""),
            models.EventFile(
                event_id=other.id, file_url="https://example.com/other.pdf"
            ),
        ]
    )
    await db_session.flush()
    repo = EventRepository(db_session)

    deleted = await repo.delete_event_files(str(target.id))
    await db_session.flush()

    assert sorted(deleted) == [
        "https://example.com/a.pdf",
        "https://example.com/b.pdf",
    ]
    assert await repo.get_event_files(target.id) == []
    assert [f.file_url for f in await repo.get_event_files(other.id)] == [
        "https://example.com/other.pdf"
    ]

    assert await repo.delete_event_files(target.id) == []
    assert [f.file_url for f in await repo.get_event_files(other.id)] == [
        "https://example.com/other.pdf"
    ]


def test_module_exports_only_event_repository() -> None:
    assert event_repository_module.__all__ == ["EventRepository"]
    assert not hasattr(event_repository_module, "get_event_repository")
