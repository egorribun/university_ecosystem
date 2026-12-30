"""
Event repository for event data access operations.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any, ClassVar, Literal

from sqlalchemy import (
    and_,
    delete,
    func,
    literal,
    not_,
    or_,
    select,
    update,
)
from sqlalchemy.orm import aliased
from sqlalchemy.orm.attributes import flag_dirty, set_committed_value

import app.models as models
from app.core.events import EventCreated, EventUpdated
from app.core.protocols import AsyncDatabaseSession
from app.models import Event
from app.repositories.base import BaseRepository
from app.repositories.text_search import (
    SearchHit,
    TextMatch,
    best_hits,
    match_text,
)
from app.schemas.dtos import EventAttendanceDTO, EventDTO, EventSearchResultDTO

if TYPE_CHECKING:
    from collections.abc import Sequence

    from sqlalchemy.sql.elements import ColumnElement

    from app.core.protocols import AsyncDatabaseSession


class EventRepository(BaseRepository[Event, EventDTO, dict[str, Any], dict[str, Any]]):
    """Repository for Event model operations."""

    _MAX_USER_ATTENDED_EVENTS_QUERY_LIMIT = 101

    _EVENT_CATEGORY_PATTERNS: ClassVar[dict[str, str]] = {
        "lecture": r"лекци|lecture|занят|class|lesson",
        "seminar": r"семинар|seminar|коллоквиум|colloquium|круглый.?стол|round.?table",
        "conference": r"конференц|conference|форум|forum|саммит|summit|симпозиум|symposium",
        "workshop": r"мастер.?класс|workshop|тренинг|training|воркшоп|практикум|practicum",
        "social": r"встреча|meetup|вечер|party|концерт|concert|фестиваль|festival|выставка|exhibition|праздник|celebration",
        "sport": r"спорт|sport|футбол|football|баскетбол|basketball|турнир|tournament|соревнован|competition|забег|race",
    }

    def __init__(self, db: AsyncDatabaseSession):
        super().__init__(db)

    async def create(
        self, obj_in: dict[str, Any], *, locale: str | None = None
    ) -> EventDTO:
        data = dict(obj_in)
        is_active = data.get("is_active")
        data["is_published"] = True if is_active is None else bool(is_active)
        result = await super().create(data)
        record = await self._get_orm(result.id)
        if record is not None and record.is_active:
            record.record_event(
                EventCreated(
                    event_id_entity=record.id,
                    title=record.title,
                    organizer_id=record.created_by,
                    locale=locale,
                )
            )
            # Capture in this transaction so rollback cannot retain an emitter.
            flag_dirty(record)
            await self.db.flush()
        return result

    async def update(
        self, id: Any, obj_in: dict[str, Any], *, locale: str | None = None
    ) -> EventDTO | None:
        existing = await self._get_orm(id)
        if existing is None:
            return None
        was_active = bool(existing.is_active)
        was_unpublished = existing.is_published is False
        data = {k: v for k, v in obj_in.items() if k != "is_published"}
        if was_active and was_unpublished:
            # An event that is on is no draft. An earlier release switches one on
            # without noting it, and the clean-up of abandoned drafts would
            # delete it once it is switched off again.
            data["is_published"] = True
        claimed_first_publish = False
        if data.get("is_active") is True and was_unpublished:
            claimed = await self.db.execute(
                update(Event)
                .where(Event.id == existing.id, Event.is_published.is_(False))
                .values(is_published=True)
                .execution_options(synchronize_session=False)
            )
            claimed_first_publish = (getattr(claimed, "rowcount", 0) or 0) == 1
            if claimed_first_publish:
                set_committed_value(existing, "is_published", True)
            else:
                current_row = await self.db.execute(
                    select(Event.is_published).where(Event.id == existing.id)
                )
                current_is_published = current_row.first()
                if current_is_published is not None:
                    set_committed_value(
                        existing, "is_published", current_is_published[0]
                    )
        result = await super().update(id, data)
        if result is not None:
            record = existing
            record.record_event(
                EventUpdated(event_id_entity=record.id, title=record.title)
            )
            if not was_active and claimed_first_publish and record.is_active:
                record.record_event(
                    EventCreated(
                        event_id_entity=record.id,
                        title=record.title,
                        organizer_id=record.created_by,
                        locale=locale,
                    )
                )
            # Capture in this transaction so rollback cannot retain an emitter.
            flag_dirty(record)
            await self.db.flush()
        return result

    @property
    def model(self) -> type[Event]:
        return Event

    @property
    def dto_class(self) -> type[EventDTO]:
        return EventDTO

    async def get_for_registration(
        self, event_id: uuid.UUID | str | int
    ) -> Event | None:
        """Fetch an Event row with SELECT FOR UPDATE.

        P2-W5-15: Serializes concurrent attendance registrations so that
        is_active / ends_at checks and the INSERT are in the same DB-level
        critical section.  Returns the ORM object (not a DTO) so callers can
        revalidate fields and the row stays locked for the transaction duration.
        """
        event_id = self._cast_id(event_id)
        # The attendance endpoint may already hold this row in its identity map.
        # Recheck the locked database state rather than the earlier unlocked read.
        stmt = (
            select(Event)
            .where(Event.id == event_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        result = await self.db.execute(stmt)
        return result.scalar_one_or_none()

    async def get_for_edit(self, event_id: uuid.UUID | str | int) -> Event | None:
        """Lock the row and re-read it: an edit is compared with what is stored.

        The update route has already read the event for its permission check, so
        the locked read has to replace that copy.
        """
        return await self.get_for_registration(event_id)

    async def search(self, typed: str, *, english: bool, limit: int) -> list[SearchHit]:
        """Listed events that hold any of the typed words, the best first."""
        return await best_hits(
            self.db,
            key=Event.id,
            title=(Event.title, Event.title_en),
            body=(Event.description, Event.description_en),
            newest=Event.starts_at,
            found=self._match(typed, any_word=True),
            where=(Event.is_active.is_(True),),
            english=english,
            limit=limit,
        )

    @staticmethod
    def _match(typed: str, *, any_word: bool) -> TextMatch:
        places = (Event.title, Event.title_en, Event.location, Event.location_en)
        return match_text(Event.search_vector, places, typed, any_word=any_word)

    def _build_search_conditions(
        self,
        *,
        search_query: str,
        event_type: str | None,
        location: str | None,
        is_active: bool | None,
        now: datetime,
    ) -> tuple[list[Any], ColumnElement[float] | None]:
        conditions: list[Any] = []
        rank_expr: ColumnElement[float] | None = None

        if search_query:
            found = self._match(search_query, any_word=False)
            conditions.append(found.condition)
            rank_expr = found.rank

        if event_type:
            safe_type = self._escape_like(event_type)
            conditions.append(
                or_(
                    Event.event_type.ilike(f"%{safe_type}%", escape="\\"),
                    Event.event_type_en.ilike(f"%{safe_type}%", escape="\\"),
                )
            )

        if location:
            # Escape ILIKE wildcards before embedding.
            safe_loc = self._escape_like(location)
            conditions.append(
                or_(
                    Event.location.ilike(f"%{safe_loc}%", escape="\\"),
                    Event.location_en.ilike(f"%{safe_loc}%", escape="\\"),
                )
            )

        # Event.is_active is the manual-hide flag: hidden events are excluded from
        # listings and totals alike. The is_active argument only selects upcoming
        # (True) or archived, i.e. already ended (False), events.
        conditions.append(Event.is_active.is_(True))
        if is_active is True:
            conditions.append(Event.ends_at >= now)
        elif is_active is False:
            conditions.append(Event.ends_at < now)

        return conditions, rank_expr

    async def count_search_events(
        self,
        *,
        search_query: str = "",
        event_type: str | None = None,
        location: str | None = None,
        is_active: bool | None = True,
        now: datetime | None = None,
    ) -> int:
        """Count the same filtered event set used by the list query."""
        current_time = now or datetime.now(UTC)
        conditions, _ = self._build_search_conditions(
            search_query=search_query,
            event_type=event_type,
            location=location,
            is_active=is_active,
            now=current_time,
        )
        stmt = select(func.count(Event.id))
        # The shared builder always includes the manual-visibility predicate.
        stmt = stmt.where(and_(*conditions))
        result = await self.db.execute(stmt)
        return int(result.scalar_one() or 0)

    async def search_events(
        self,
        *,
        user_id: uuid.UUID | int | str | None = None,
        search_query: str = "",
        event_type: str | None = None,
        location: str | None = None,
        is_active: bool | None = True,
        limit: int = 20,
        cursor: tuple[datetime, uuid.UUID | int | str]
        | tuple[datetime, str, float | None]
        | None = None,
        order: Literal["starts_at_asc", "starts_at_desc"] | None = None,
        now: datetime | None = None,
    ) -> Sequence[EventSearchResultDTO]:
        now = now or datetime.now(UTC)

        conditions, rank_expr = self._build_search_conditions(
            search_query=search_query,
            event_type=event_type,
            location=location,
            is_active=is_active,
            now=now,
        )

        if cursor:
            last_starts_at, raw_id = cursor[:2]
            last_id = self._cast_cursor_id(raw_id)
            if order == "starts_at_desc":
                after_time = or_(
                    Event.starts_at < last_starts_at,
                    and_(Event.starts_at == last_starts_at, Event.id < last_id),
                )
            else:
                after_time = or_(
                    Event.starts_at > last_starts_at,
                    and_(Event.starts_at == last_starts_at, Event.id > last_id),
                )
            if rank_expr is not None and order is None:
                last_rank = (
                    cursor[2]
                    if len(cursor) == 3
                    else await self.db.scalar(
                        # A hidden event answers like a missing one.
                        select(rank_expr).where(
                            Event.id == last_id, Event.is_active.is_(True)
                        )
                    )
                )
                if last_rank is None:
                    return []
                conditions.append(
                    or_(rank_expr < last_rank, and_(rank_expr == last_rank, after_time))
                )
            else:
                conditions.append(after_time)

        # Replaced the global aggregating CTE with a correlated
        # scalar subquery.  The CTE scanned the entire event_attendance table
        # in a single HashAggregate before the main query's LIMIT could apply —
        # O(total_attendance_rows) memory on the DB server.  With a composite
        # index on event_attendance(event_id) the correlated COUNT(*) executes
        # an index scan per result row: O(limit * log(attendance_per_event))
        # which is far cheaper when limit ≤ 50.
        participant_count_col = (
            select(func.count())
            .where(models.EventAttendance.event_id == Event.id)
            .correlate(Event)
            .scalar_subquery()
            .label("participant_count")
        )

        user_attendance_alias = aliased(models.EventAttendance)
        join_cond = user_attendance_alias.event_id == Event.id
        if user_id:
            user_id = self._cast_id(user_id)
            join_cond = and_(join_cond, user_attendance_alias.user_id == user_id)
        else:
            # Use a dummy UUID that won't exist
            join_cond = and_(
                join_cond,
                user_attendance_alias.user_id == uuid.UUID(int=0),
            )

        stmt = select(
            Event,
            participant_count_col,
            user_attendance_alias,
        ).outerjoin(user_attendance_alias, join_cond)

        # The shared builder always includes the manual-visibility predicate.
        stmt = stmt.where(and_(*conditions))

        if rank_expr is not None:
            stmt = stmt.add_columns(rank_expr)
        if order == "starts_at_desc":
            stmt = stmt.order_by(Event.starts_at.desc(), Event.id.desc())
        elif order == "starts_at_asc":
            stmt = stmt.order_by(Event.starts_at.asc(), Event.id.asc())
        elif rank_expr is not None:
            stmt = stmt.order_by(
                rank_expr.desc(), Event.starts_at.asc(), Event.id.asc()
            )
        else:
            stmt = stmt.order_by(Event.starts_at.asc(), Event.id.asc())

        stmt = stmt.limit(limit)
        result = await self.db.execute(stmt)
        rows = result.all()

        return [
            EventSearchResultDTO(
                rank=float(row[3]) if rank_expr is not None else None,
                event=self._to_dto(row[0]),
                participant_count=row[1] or 0,
                user_attendance=EventAttendanceDTO.model_validate(row[2])
                if row[2]
                else None,
            )
            for row in rows
        ]

    async def get_event_with_details(
        self, event_id: uuid.UUID | int | str, user_id: uuid.UUID | int | str | None
    ) -> EventSearchResultDTO | None:
        """Fetch a visible event with participant count and user attendance.

        A hidden event (``is_active`` false) is treated as missing, like the
        listings do, so its detail and the attendee ticket are not served.
        """
        event_id = self._cast_id(event_id)
        if user_id:
            user_id = self._cast_id(user_id)

        participant_count_sub = (
            select(func.count())
            .where(models.EventAttendance.event_id == event_id)
            .scalar_subquery()
            .label("participant_count")
        )

        user_attendance_alias = aliased(models.EventAttendance)
        stmt = (
            select(Event, participant_count_sub, user_attendance_alias)
            .outerjoin(
                user_attendance_alias,
                and_(
                    user_attendance_alias.event_id == event_id,
                    user_attendance_alias.user_id == user_id,
                ),
            )
            .where(Event.id == event_id, Event.is_active.is_(True))
        )

        result = await self.db.execute(stmt)
        first = result.first()
        if not first:
            return None

        attendance_dto = (
            EventAttendanceDTO.model_validate(first[2]) if first[2] else None
        )
        return EventSearchResultDTO(
            event=self._to_dto(first[0]),
            participant_count=first[1] or 0,
            user_attendance=attendance_dto,
        )

    async def has_current_attendance(
        self, event_id: uuid.UUID | int | str, user_id: uuid.UUID | int | str
    ) -> bool:
        """Read membership freshly, through both tenant-visible parent rows.

        Attendance has no tenant RLS of its own. Select a scalar rather than
        consulting an ORM object or relationship that can outlive a revocation.
        Revocation-sensitive callers must provide the primary DB session.
        """
        stmt = (
            select(models.EventAttendance.id)
            .join(Event, Event.id == models.EventAttendance.event_id)
            .join(models.User, models.User.id == models.EventAttendance.user_id)
            .where(
                models.EventAttendance.event_id == self._cast_id(event_id),
                models.EventAttendance.user_id == self._cast_id(user_id),
            )
            .limit(1)
        )
        return (await self.db.scalar(stmt)) is not None

    async def get_attendance(
        self, event_id: uuid.UUID | int | str, user_id: uuid.UUID | int | str
    ) -> EventAttendanceDTO | None:
        """Get user attendance for a specific event."""
        event_id = self._cast_id(event_id)
        user_id = self._cast_id(user_id)
        stmt = select(models.EventAttendance).where(
            models.EventAttendance.event_id == event_id,
            models.EventAttendance.user_id == user_id,
        )
        result = await self.db.execute(stmt)
        obj = result.scalar_one_or_none()
        return EventAttendanceDTO.model_validate(obj) if obj else None

    async def create_attendance(self, **kwargs: Any) -> EventAttendanceDTO:
        """Create a new event attendance record."""
        record = models.EventAttendance(**kwargs)
        self.db.add(record)
        await self.db.flush()
        await self.db.refresh(record)
        return EventAttendanceDTO.model_validate(record)

    async def delete_attendance(
        self, event_id: uuid.UUID | int | str, user_id: uuid.UUID | int | str
    ) -> bool:
        """Delete user attendance for a specific event."""
        event_id = self._cast_id(event_id)
        user_id = self._cast_id(user_id)
        stmt = delete(models.EventAttendance).where(
            models.EventAttendance.event_id == event_id,
            models.EventAttendance.user_id == user_id,
        )
        result = await self.db.execute(stmt)
        return bool(getattr(result, "rowcount", 0))

    async def update_attendance(
        self,
        event_id: uuid.UUID | int | str,
        user_id: uuid.UUID | int | str,
        updates: dict[str, Any],
    ) -> EventAttendanceDTO | None:
        """Update user attendance for a specific event."""
        event_id = self._cast_id(event_id)
        user_id = self._cast_id(user_id)

        stmt = (
            update(models.EventAttendance)
            .where(
                models.EventAttendance.event_id == event_id,
                models.EventAttendance.user_id == user_id,
            )
            .values(**updates)
            .returning(models.EventAttendance)
        )
        result = await self.db.execute(stmt)
        obj = result.scalar_one_or_none()
        return EventAttendanceDTO.model_validate(obj) if obj else None

    async def list_user_attended_events(
        self,
        user_id: uuid.UUID | int | str,
        *,
        limit: int,
        locale: str,
        category: str | None = None,
        starts_at_from: datetime | None = None,
        starts_at_before: datetime | None = None,
        upcoming_after: datetime | None = None,
        sort: str = "newest",
        cursor_key: tuple[datetime | int, uuid.UUID] | None = None,
        include_participant_count: bool = True,
    ) -> list[tuple[Event, models.EventAttendance, int]]:
        """Fetch one bounded page after applying owner and display filters.

        The owner attendance predicate and all user-visible predicates (a hidden
        event is excluded, like in search) run in SQL before LIMIT. The unique
        ``(user_id, event_id)`` constraint keeps the join one-row-per-event, and
        no attendance/files collection is eagerly loaded. Popularity uses the same correlated count strategy as
        ``search_events`` so the page order does not aggregate the whole table.
        """
        if (
            isinstance(limit, bool)
            or not isinstance(limit, int)
            or not 1 <= limit <= self._MAX_USER_ATTENDED_EVENTS_QUERY_LIMIT
        ):
            raise ValueError("My-events query limit must be between 1 and 101")
        user_id = self._cast_id(user_id)
        if sort not in {"newest", "newest_desc", "popular", "upcoming"}:
            raise ValueError("Unsupported event sort")
        if category is not None and category not in {
            *self._EVENT_CATEGORY_PATTERNS,
            "other",
        }:
            raise ValueError("Unsupported event category")

        localized_type = (
            func.coalesce(func.nullif(Event.event_type, ""), Event.event_type_en)
            if locale == "ru"
            else func.coalesce(func.nullif(Event.event_type_en, ""), Event.event_type)
        )
        participant_count = (
            select(func.count())
            .select_from(models.EventAttendance)
            .where(models.EventAttendance.event_id == Event.id)
            .correlate(Event)
            .scalar_subquery()
            if include_participant_count
            else literal(0)
        )
        stmt = (
            select(
                Event,
                models.EventAttendance,
                participant_count.label("participant_count"),
            )
            .join(
                models.EventAttendance,
                models.EventAttendance.event_id == Event.id,
            )
            .where(
                models.EventAttendance.user_id == user_id,
                # A hidden event is missing for detail and ticket, so its card
                # must not be listed either.
                Event.is_active.is_(True),
            )
        )
        if category is not None:
            ordered_patterns = list(self._EVENT_CATEGORY_PATTERNS.items())
            matches = [
                localized_type.regexp_match(pattern, flags="i")
                for _, pattern in ordered_patterns
            ]
            if category == "other":
                stmt = stmt.where(or_(localized_type.is_(None), not_(or_(*matches))))
            else:
                selected_index = next(
                    index
                    for index, (category_id, _) in enumerate(ordered_patterns)
                    if category_id == category
                )
                stmt = stmt.where(matches[selected_index])
                if selected_index > 0:
                    stmt = stmt.where(not_(or_(*matches[:selected_index])))
        if starts_at_from is not None:
            stmt = stmt.where(Event.starts_at >= starts_at_from)
        if starts_at_before is not None:
            stmt = stmt.where(Event.starts_at < starts_at_before)
        if upcoming_after is not None:
            stmt = stmt.where(Event.starts_at > upcoming_after)

        if cursor_key is not None:
            cursor_value, cursor_event_id = cursor_key
            if sort in {"newest", "newest_desc", "upcoming"}:
                if not isinstance(cursor_value, datetime):
                    raise ValueError("Invalid date-ordered cursor key")
                if sort == "newest_desc":
                    stmt = stmt.where(
                        or_(
                            Event.starts_at < cursor_value,
                            and_(
                                Event.starts_at == cursor_value,
                                Event.id < cursor_event_id,
                            ),
                        )
                    )
                else:
                    stmt = stmt.where(
                        or_(
                            Event.starts_at > cursor_value,
                            and_(
                                Event.starts_at == cursor_value,
                                Event.id > cursor_event_id,
                            ),
                        )
                    )
            else:
                if isinstance(cursor_value, bool) or not isinstance(cursor_value, int):
                    raise ValueError("Invalid popular cursor key")
                stmt = stmt.where(
                    or_(
                        participant_count < cursor_value,
                        and_(
                            participant_count == cursor_value,
                            Event.id < cursor_event_id,
                        ),
                    )
                )

        if sort == "newest_desc":
            stmt = stmt.order_by(Event.starts_at.desc(), Event.id.desc())
        elif sort in {"newest", "upcoming"}:
            stmt = stmt.order_by(Event.starts_at.asc(), Event.id.asc())
        else:
            stmt = stmt.order_by(participant_count.desc(), Event.id.desc())
        stmt = stmt.limit(limit)
        result = await self.db.execute(stmt)
        return [(row[0], row[1], int(row[2] or 0)) for row in result.all()]

    async def delete_event_files(self, event_id: uuid.UUID | int | str) -> list[str]:
        """Delete all file records associated with an event and return their URLs."""
        from sqlalchemy import delete

        event_id = self._cast_id(event_id)
        result = await self.db.execute(
            delete(models.EventFile)
            .where(models.EventFile.event_id == event_id)
            .returning(models.EventFile.file_url)
        )
        return [url for url in result.scalars().all() if url]

    async def get_event_files(
        self, event_id: uuid.UUID | str | int
    ) -> list[models.EventFile]:
        """Fetch all attachments for the given event."""
        event_id = self._cast_id(event_id)
        stmt = (
            select(models.EventFile)
            .where(models.EventFile.event_id == event_id)
            .order_by(models.EventFile.id)
        )
        result = await self.db.execute(stmt)
        return list(result.scalars().all())

    async def get_newest_event_files(
        self, event_id: uuid.UUID | str | int, limit: int
    ) -> list[models.EventFile]:
        """Fetch the newest ``limit`` attachments of the event, in upload order."""
        stmt = (
            select(models.EventFile)
            .where(models.EventFile.event_id == self._cast_id(event_id))
            .order_by(models.EventFile.id.desc())
            .limit(limit)
        )
        result = await self.db.execute(stmt)
        return list(reversed(result.scalars().all()))

    async def find_event_files_by_filename(
        self,
        event_id: uuid.UUID | str | int,
        filename: str,
        *,
        limit: int = 10,
    ) -> list[models.EventFile]:
        """Fetch up to ``limit`` event files whose URL path matches ``filename``."""
        event_id = self._cast_id(event_id)
        bare_suffixes = [f"event_files/event_{event_id}/{filename}"]
        if filename.startswith(f"event_{event_id}_"):
            bare_suffixes.append(f"event_files/{filename}")
        conditions: list[ColumnElement[bool]] = []
        for bare in bare_suffixes:
            escaped = bare.replace("!", "!!").replace("%", "!%").replace("_", "!_")
            conditions.extend(
                (
                    models.EventFile.file_url == bare,
                    models.EventFile.file_url.like(f"{escaped}?%", escape="!"),
                    models.EventFile.file_url.like(f"{escaped}#%", escape="!"),
                    models.EventFile.file_url.like(f"%/{escaped}", escape="!"),
                    models.EventFile.file_url.like(f"%/{escaped}?%", escape="!"),
                    models.EventFile.file_url.like(f"%/{escaped}#%", escape="!"),
                )
            )
        stmt = (
            select(models.EventFile)
            .where(models.EventFile.event_id == event_id, or_(*conditions))
            .order_by(models.EventFile.id)
            .limit(limit)
        )
        result = await self.db.execute(stmt)
        return list(result.scalars().all())


__all__ = ["EventRepository"]
