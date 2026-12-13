import base64
import hashlib
import json
import string
import uuid
from collections.abc import Sequence
from datetime import UTC, date, datetime, time, timedelta
from typing import Any, Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy.exc import IntegrityError, SQLAlchemyError

from app.auth.relationships import sync_event_attendee, sync_event_creator
from app.core.cache_versioning import events_cache_version
from app.core.config import settings
from app.core.exceptions.domain import EntityNotFound
from app.core.localization import normalize_locale, translate
from app.core.log_reference import log_reference
from app.core.logging import get_logger
from app.core.metrics import record_event_registration
from app.models import Event
from app.repositories.unit_of_work import UnitOfWork
from app.schemas import schemas
from app.schemas.dtos import EventAttendanceDTO, EventDTO, EventFileDTO
from app.services import attendance_tokens, stats_cache
from app.services.content_media import delete_unreferenced_owned_event_image
from app.services.vector_service import (
    SemanticSearchUnavailableError,
    VectorService,
)
from app.utils.pagination import (
    InvalidCursorError,
    decode_datetime_cursor,
    decode_ranked_datetime_cursor,
    encode_datetime_cursor,
    encode_ranked_datetime_cursor,
)

logger = get_logger(__name__)

LEGACY_MY_EVENTS_LIMIT = 100


class InvalidEventsCursor(InvalidCursorError):
    """The main-feed cursor is malformed or belongs to another query."""


def _events_cursor_binding(
    *,
    user_id: uuid.UUID | None,
    locale: str | None,
    limit: int,
    search: str,
    event_type: str,
    location: str,
    is_active: bool | None,
    order: Literal["starts_at_asc", "starts_at_desc"],
) -> str:
    binding = {
        "user": str(user_id) if user_id is not None else None,
        "locale": normalize_locale(locale),
        "limit": limit,
        "search": search,
        "type": event_type,
        "location": location,
        "is_active": is_active,
        "order": order,
    }
    raw = json.dumps(binding, sort_keys=True, separators=(",", ":")).encode()
    return hashlib.sha256(raw).hexdigest()


def _event_cursor_timestamp(value: datetime) -> str:
    aware = value if value.tzinfo is not None else value.replace(tzinfo=UTC)
    return aware.astimezone(UTC).isoformat()


def _encode_events_cursor(
    *,
    order: Literal["starts_at_asc", "starts_at_desc"],
    binding: str,
    starts_at: datetime,
    event_id: uuid.UUID,
) -> str:
    payload = {
        "v": 2,
        "order": order,
        "filter": binding,
        "key": {
            "starts_at": _event_cursor_timestamp(starts_at),
            "id": str(event_id),
        },
    }
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()
    encoded = base64.urlsafe_b64encode(raw).decode().rstrip("=")
    return f"e2:{encoded}"


def _decode_events_cursor(
    cursor: str | None,
    *,
    order: Literal["starts_at_asc", "starts_at_desc"],
    binding: str,
) -> tuple[datetime, uuid.UUID] | None:
    if cursor is None:
        return None
    try:
        if not cursor.startswith("e2:") or len(cursor) > 1024:
            raise ValueError("Wrong cursor version")
        encoded = cursor[3:]
        alphabet = string.ascii_letters + string.digits + "-_"
        if not encoded or any(char not in alphabet for char in encoded):
            raise ValueError("Invalid base64url cursor")
        raw = base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4))
        if base64.urlsafe_b64encode(raw).decode().rstrip("=") != encoded:
            raise ValueError("Noncanonical base64url cursor")
        payload = json.loads(raw)
        canonical = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()
        if raw != canonical:
            raise ValueError("Noncanonical cursor JSON")
        if (
            not isinstance(payload, dict)
            or set(payload) != {"v", "order", "filter", "key"}
            or type(payload["v"]) is not int
            or payload["v"] != 2
            or payload["order"] != order
            or payload["filter"] != binding
        ):
            raise ValueError("Cursor query binding mismatch")
        key = payload["key"]
        if not isinstance(key, dict) or set(key) != {"starts_at", "id"}:
            raise ValueError("Invalid cursor key")
        timestamp_text = key["starts_at"]
        event_id_text = key["id"]
        if not isinstance(timestamp_text, str) or not isinstance(event_id_text, str):
            raise ValueError("Invalid cursor key types")
        timestamp = datetime.fromisoformat(timestamp_text)
        if timestamp.tzinfo is None or timestamp.utcoffset() is None:
            raise ValueError("Cursor timestamp must be timezone-aware")
        timestamp = timestamp.astimezone(UTC)
        if _event_cursor_timestamp(timestamp) != timestamp_text:
            raise ValueError("Noncanonical cursor timestamp")
        event_id = uuid.UUID(event_id_text)
        if str(event_id) != event_id_text:
            raise ValueError("Noncanonical cursor UUID")
        return timestamp, event_id
    except (ValueError, TypeError, OverflowError, RecursionError) as exc:
        raise InvalidEventsCursor("Invalid events cursor") from exc


class InvalidMyEventsCursor(ValueError):
    """The cursor is malformed or belongs to a different My-events query."""


class InvalidMyEventsQuery(ValueError):
    """A My-events date/time query value cannot be represented safely."""


class MyEventsPaginationRequired(ValueError):
    """The legacy array would exceed its bounded response capacity."""


def _my_events_cursor_binding(
    *,
    user_id: uuid.UUID | int,
    locale: str,
    limit: int,
    category: str | None,
    date_range: str | None,
    date_anchor: date | None,
    sort: str,
    upcoming_after: datetime | None,
) -> str:
    binding = {
        "user": str(user_id),
        "locale": locale,
        "limit": limit,
        "category": category,
        "date_range": date_range,
        "date_anchor": date_anchor.isoformat() if date_anchor else None,
        "sort": sort,
        "upcoming_after": upcoming_after.isoformat() if upcoming_after else None,
    }
    encoded = json.dumps(binding, sort_keys=True, separators=(",", ":")).encode()
    return hashlib.sha256(encoded).hexdigest()


def _encode_my_events_cursor(
    *, sort: str, binding: str, event: Event, participant_count: int
) -> str:
    def timestamp_text(value: datetime) -> str:
        aware = value if value.tzinfo is not None else value.replace(tzinfo=UTC)
        return aware.astimezone(UTC).isoformat()

    key: dict[str, str | int]
    if sort in {"newest", "newest_desc", "upcoming"}:
        key = {"value": timestamp_text(event.starts_at), "id": str(event.id)}
    else:
        key = {"value": participant_count, "id": str(event.id)}
    payload = {"v": 1, "sort": sort, "filter": binding, "key": key}
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def _decode_my_events_cursor(
    cursor: str | None, *, sort: str, binding: str
) -> tuple[datetime | int, uuid.UUID] | None:
    if cursor is None:
        return None
    try:
        if not cursor or len(cursor) > 1024:
            raise ValueError
        raw = base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4))
        if base64.urlsafe_b64encode(raw).decode().rstrip("=") != cursor:
            raise ValueError
        payload = json.loads(raw)
        if (
            not isinstance(payload, dict)
            or set(payload) != {"v", "sort", "filter", "key"}
            or isinstance(payload["v"], bool)
            or not isinstance(payload["v"], int)
            or payload["v"] != 1
            or payload["sort"] != sort
            or payload["filter"] != binding
        ):
            raise ValueError
        key = payload["key"]
        if not isinstance(key, dict) or set(key) != {"value", "id"}:
            raise ValueError
        event_id_text = key["id"]
        event_id = uuid.UUID(event_id_text)
        if str(event_id) != event_id_text:
            raise ValueError
        value = key["value"]
        if sort == "popular":
            if (
                isinstance(value, bool)
                or not isinstance(value, int)
                or value < 0
                or value > (2**63 - 1)
            ):
                raise ValueError
            return value, event_id
        if not isinstance(value, str):
            raise ValueError
        timestamp = datetime.fromisoformat(value)
        if timestamp.tzinfo is None or timestamp.utcoffset() is None:
            raise ValueError
        return timestamp.astimezone(UTC), event_id
    except (
        ValueError,
        TypeError,
        AttributeError,
        KeyError,
        UnicodeDecodeError,
        json.JSONDecodeError,
        OverflowError,
    ) as exc:
        raise InvalidMyEventsCursor("Invalid My-events cursor") from exc


def _my_events_date_bounds(
    date_range: str | None, date_anchor: date | None
) -> tuple[datetime | None, datetime | None]:
    if date_range is None:
        if date_anchor is not None:
            raise ValueError("A date anchor requires a date range")
        return None, None
    if date_anchor is None:
        raise ValueError("A date range requires its campus-local anchor date")
    if date_range not in {"today", "week", "month"}:
        raise ValueError("Unsupported date range")

    try:
        if date_range == "today":
            start_date = date_anchor
            end_date = start_date + timedelta(days=1)
        elif date_range == "week":
            start_date = date_anchor - timedelta(days=date_anchor.weekday())
            end_date = start_date + timedelta(days=7)
        else:
            start_date = date(date_anchor.year, date_anchor.month, 1)
            end_date = (
                date(date_anchor.year + 1, 1, 1)
                if date_anchor.month == 12
                else date(date_anchor.year, date_anchor.month + 1, 1)
            )
    except (OverflowError, ValueError) as exc:
        raise InvalidMyEventsQuery("Date range is outside supported bounds") from exc

    try:
        campus_zone = ZoneInfo(settings.campus_timezone)
    except (ZoneInfoNotFoundError, TypeError, ValueError) as exc:
        raise RuntimeError("Configured campus timezone is unavailable") from exc
    try:
        start = datetime.combine(start_date, time.min, tzinfo=campus_zone).astimezone(
            UTC
        )
        end = datetime.combine(end_date, time.min, tzinfo=campus_zone).astimezone(UTC)
    except OverflowError as exc:
        raise InvalidMyEventsQuery("Date range is outside supported bounds") from exc
    return start, end


def _localized_event_field(
    locale: str | None,
    ru_value: str | None,
    en_value: str | None,
    *,
    required: bool = False,
) -> str | None:
    """Select the appropriate language field based on locale."""
    target = locale or "ru"
    if target == "ru":
        return ru_value or en_value
    return en_value or ru_value


class EventService:
    def __init__(self, uow: UnitOfWork, vector_service: VectorService):
        self.uow = uow
        self.repo = uow.events
        self.vector_service = vector_service

    async def get_event_by_id(self, event_id: uuid.UUID | int) -> EventDTO | None:
        """Fetch a single event by primary key.

        Returns None when the event does not exist.  API controllers MUST use
        this method instead of accessing ``self.repo.get()`` directly to keep
        service-layer indirection intact (TD-002).
        """
        return await self.repo.get(event_id)

    def serialize_event(
        self,
        record: Event | EventDTO,
        locale: str | None,
        *,
        participant_count: int = 0,
        files: Sequence[EventFileDTO | schemas.EventFileOut] = (),
        is_registered: bool | None = None,
        my_qr_token: str | None = None,
    ) -> schemas.EventOut:
        normalized_locale = normalize_locale(locale)
        prepared_files: list[schemas.EventFileOut] = []
        for f in files:
            if isinstance(f, schemas.EventFileOut):
                prepared_files.append(f)
            else:
                prepared_files.append(schemas.EventFileOut.model_validate(f))

        data: dict[str, Any] = {
            "id": record.id,
            "title": _localized_event_field(
                normalized_locale,
                record.title,
                record.title_en,
                required=True,
            ),
            "description": _localized_event_field(
                normalized_locale,
                record.description,
                record.description_en,
            ),
            "title_en": record.title_en,
            "description_en": record.description_en,
            "location": _localized_event_field(
                normalized_locale,
                record.location,
                record.location_en,
            ),
            "location_en": record.location_en,
            "event_type": _localized_event_field(
                normalized_locale,
                record.event_type,
                record.event_type_en,
            ),
            "event_type_en": record.event_type_en,
            "starts_at": record.starts_at,
            "ends_at": record.ends_at,
            "created_by": record.created_by,
            "created_at": record.created_at,
            "is_active": record.is_active,
            "speaker": record.speaker,
            "image_url": record.image_url,
            "about": _localized_event_field(
                normalized_locale,
                record.about,
                record.about_en,
            ),
            "about_en": record.about_en,
            "files": prepared_files,
            "participant_count": participant_count,
            "is_registered": is_registered,
            "my_qr_token": my_qr_token,
        }

        return schemas.EventOut.model_validate(data)

    async def get_events(
        self,
        *,
        user_id: uuid.UUID | None = None,
        search: str = "",
        type: str = "",
        location: str = "",
        is_active: bool | None = True,
        limit: int = 20,
        cursor: str | None = None,
        locale: str | None = None,
        order: Literal["starts_at_asc", "starts_at_desc"] | None = None,
    ) -> schemas.PaginatedEvents:
        decoded_cursor: (
            tuple[datetime, uuid.UUID | int | str]
            | tuple[datetime, str, float | None]
            | None
        )
        cursor_binding = ""
        if order is None:
            if cursor is not None and cursor.startswith("e2:"):
                raise InvalidEventsCursor("Explicit-order cursor requires its order")
            decoded_cursor = decode_ranked_datetime_cursor(
                cursor
            ) or decode_datetime_cursor(cursor)
        else:
            cursor_binding = _events_cursor_binding(
                user_id=user_id,
                locale=locale,
                limit=limit,
                search=search,
                event_type=type,
                location=location,
                is_active=is_active,
                order=order,
            )
            decoded_cursor = _decode_events_cursor(
                cursor, order=order, binding=cursor_binding
            )

        query_embedding = None
        if search:
            try:
                query_embedding = await self.vector_service.get_embedding(search)
            except SemanticSearchUnavailableError:
                query_embedding = None

        # Keep list and total filters on the same time snapshot.
        filter_time = datetime.now(UTC)

        # Get limit+1 to determine has_more
        results = await self.repo.search_events(
            user_id=user_id,
            search_query=search,
            event_type=type,
            location=location,
            is_active=is_active,
            limit=limit + 1,
            cursor=decoded_cursor,
            order=order,
            query_embedding=query_embedding,
            now=filter_time,
        )

        has_more = len(results) > limit
        items_to_process = results[:limit]

        # Calculate total only on first page
        total = None
        if not cursor:
            total = await self.repo.count_search_events(
                search_query=search,
                event_type=type,
                location=location,
                is_active=is_active,
                query_embedding=query_embedding,
                now=filter_time,
            )

        output: list[schemas.EventOut] = []
        for search_result in items_to_process:
            event = search_result.event
            p_count = search_result.participant_count
            attendance = search_result.user_attendance

            # If user_id is provided, attendance will be User's record or None
            is_registered = attendance is not None if user_id else None
            my_qr_token = None
            if is_registered and attendance:
                try:
                    my_qr_token = attendance_tokens.issue_token(attendance)
                except (
                    attendance_tokens.AttendanceTokenError,
                    KeyError,
                    ValueError,
                    TypeError,
                ) as exc:  # RZ-22-01
                    # TD-W19-03 / BE-SVC-011: narrowed from bare Exception.
                    # Token issuance can fail due to AttendanceTokenError
                    # (missing qr_secret / invalid config), KeyError, ValueError,
                    # or TypeError.
                    logger.debug(
                        "event.attendance_proof_generation_failed",
                        error_type=exc.__class__.__name__,
                    )

            output.append(
                self.serialize_event(
                    event,
                    locale,
                    participant_count=p_count,
                    files=[],  # We should probably handle files in EventDTO if needed
                    is_registered=is_registered,
                    my_qr_token=my_qr_token,
                )
            )
        next_cursor = None
        if has_more and items_to_process:
            last_result = items_to_process[-1]
            if order is not None:
                next_cursor = _encode_events_cursor(
                    order=order,
                    binding=cursor_binding,
                    starts_at=last_result.event.starts_at,
                    event_id=last_result.event.id,
                )
            elif last_result.rank is not None:
                next_cursor = encode_ranked_datetime_cursor(
                    last_result.event.starts_at,
                    str(last_result.event.id),
                    last_result.rank,
                )
            else:
                next_cursor = encode_datetime_cursor(
                    last_result.event.starts_at, str(last_result.event.id)
                )

        return schemas.PaginatedEvents(
            items=output,
            total=total,
            limit=limit,
            cursor=cursor,
            next_cursor=next_cursor,
            has_more=has_more,
        )

    async def create_event(
        self,
        data: schemas.EventCreate,
        user_id: uuid.UUID,
        *,
        locale: str | None = None,
    ) -> EventDTO:
        if data.starts_at >= data.ends_at:
            raise ValueError(translate("validation.events.end_after_start"))

        obj_data = data.model_dump()
        obj_data["created_by"] = user_id
        if locale is None:
            event = await self.repo.create(obj_data)
        else:
            event = await self.repo.create(obj_data, locale=locale)
        async with self.uow:
            await self.uow.commit()
        # Best effort: the event is committed, so a SpiceDB failure only logs.
        await sync_event_creator(event.id, user_id)
        return event

    async def update_event(
        self, event_id: uuid.UUID, data: schemas.EventUpdate
    ) -> EventDTO:
        event = await self.repo.get(event_id)
        if not event:
            raise EntityNotFound("Event", event_id)

        updates = data.model_dump(exclude_unset=True)
        if "starts_at" in updates or "ends_at" in updates:
            new_start = updates.get("starts_at", event.starts_at)
            new_end = updates.get("ends_at", event.ends_at)
            if new_start >= new_end:
                raise ValueError(translate("validation.events.end_after_start"))

        updated_event = await self.repo.update(event_id, updates)
        assert updated_event is not None  # noqa: S101

        async with self.uow:
            await self.uow.commit()
        return updated_event

    async def delete_event(self, event_id: uuid.UUID | int) -> bool:
        event = await self.repo.get(event_id)
        if not event:
            return False

        # Get file URLs via repo before deletion
        file_urls = await self.repo.get_event_file_urls(event_id)
        image_url = event.image_url

        # MED-W19: Delete DB records first, then clean up storage after a
        # successful commit. This prevents orphaned DB rows when the commit
        # fails; a failed storage delete is non-fatal (logged only).
        await self.repo.delete_event_files(event_id)
        await self.repo.delete(event_id)
        async with self.uow:
            await self.uow.commit()

        from app.services import search_indexer

        await search_indexer.remove_document(search_indexer.EVENTS_INDEX, event_id)

        from app.utils.files import delete_static_file

        if image_url:
            try:
                async with self.uow:
                    await delete_unreferenced_owned_event_image(
                        str(image_url),
                        event_id=event_id,
                        db_session=self.uow.session,
                    )
            except (OSError, SQLAlchemyError) as exc:
                # RZ-20-04: Retain the object if post-commit cleanup cannot proceed.
                logger.warning(
                    "Failed to safely clean event image",
                    object_ref=log_reference("event-image", image_url),
                    exception_type=type(exc).__name__,
                )

        for url in file_urls:
            try:
                await delete_static_file(url)
            except (FileNotFoundError, OSError) as exc:
                # RZ-20-04: Narrowed — file deletion is best-effort.
                logger.warning(
                    "Failed to delete event file",
                    object_ref=log_reference("event-file", url),
                    exception_type=type(exc).__name__,
                )

        return True

    async def register_attendance(
        self, data: schemas.EventAttendanceCreate, user_id: uuid.UUID
    ) -> EventAttendanceDTO:
        cache_kinds = ("attendance", "participation")

        # P2-W5-15: Lock the Event row before reading is_active/ends_at so that
        # the check-then-act sequence is serialized at the DB level.  Without
        # FOR UPDATE two concurrent requests can both pass the validity check,
        # then both insert attendance, exceeding intended capacity limits.
        event_locked = await self.repo.get_for_registration(data.event_id)
        if event_locked is None:
            raise EntityNotFound("Event", data.event_id)
        now_utc = datetime.now(UTC)
        ends_at = event_locked.ends_at
        if ends_at is not None and ends_at.tzinfo is None:
            ends_at = ends_at.replace(tzinfo=UTC)
        if not event_locked.is_active or (ends_at is not None and ends_at <= now_utc):
            raise ValueError("registration_closed")

        # Use repository to find existing attendance
        exist = await self.repo.get_attendance(data.event_id, user_id)

        if exist:
            updates: dict[str, Any] = {}
            if exist.registered_at is None:
                updates["registered_at"] = datetime.now(UTC)

            if updates:
                exist = await self.repo.update_attendance(
                    data.event_id, user_id, updates
                )
                assert exist is not None  # noqa: S101
            # Release the registration row lock before the best-effort RPC,
            # including when the existing attendance needs no database update.
            async with self.uow:
                await self.uow.commit()
            if updates:
                await events_cache_version.increment()
            await sync_event_attendee(data.event_id, user_id, attending=True)

            # Helper logic to set token attribute for response
            token = attendance_tokens.issue_token(exist)
            return exist.model_copy(update={"qr_token": token})

        secret = attendance_tokens.generate_secret()
        try:
            record = await self.repo.create_attendance(
                user_id=user_id,
                event_id=data.event_id,
                qr_secret=secret,
                qr_hmac=attendance_tokens.compute_secret_hmac(secret),
                registered_at=datetime.now(UTC),
            )
            async with self.uow:
                await self.uow.commit()
            await events_cache_version.increment()
            record_event_registration()
            # No domain event covers attendance, so SpiceDB is synced after commit.
            await sync_event_attendee(data.event_id, user_id, attending=True)
        except IntegrityError as exc:
            await self.uow.rollback()
            # Race condition retry
            exist = await self.repo.get_attendance(data.event_id, user_id)
            if not exist:
                event = await self.repo.get(data.event_id)
                if not event:
                    raise EntityNotFound("Event", data.event_id) from exc
                raise ValueError(
                    translate("errors.events.attendance_registration_failed")
                ) from exc

            # Existing found after race
            retry_updates: dict[str, Any] = {}
            if exist.registered_at is None:
                retry_updates["registered_at"] = datetime.now(UTC)

            if retry_updates:
                updated_exist = await self.repo.update_attendance(
                    data.event_id, user_id, retry_updates
                )
                if updated_exist:
                    exist = updated_exist
                async with self.uow:
                    await self.uow.commit()
                await events_cache_version.increment()

            await sync_event_attendee(data.event_id, user_id, attending=True)
            enriched_exist = exist.model_copy(
                update={"qr_token": attendance_tokens.issue_token(exist)}
            )
            await stats_cache.invalidate_user_stats_cache(
                user_ids=user_id,
                kinds=cache_kinds,
            )
            return enriched_exist

        # record is already refreshed in repo.create_attendance
        enriched_record = record.model_copy(
            update={"qr_token": attendance_tokens.issue_token(record)}
        )
        await stats_cache.invalidate_user_stats_cache(
            user_ids=user_id,
            kinds=cache_kinds,
        )
        return enriched_record

    async def unregister_attendance(
        self, data: schemas.EventAttendanceCreate, user_id: uuid.UUID | int
    ) -> dict[str, bool]:
        ok = await self.repo.delete_attendance(data.event_id, user_id)
        if ok:
            async with self.uow:
                await self.uow.commit()
            await events_cache_version.increment()
            await sync_event_attendee(data.event_id, user_id, attending=False)
            await stats_cache.invalidate_user_stats_cache(
                user_ids=user_id,
                kinds=("attendance", "participation"),
            )
        return {"ok": ok}

    async def get_my_events(
        self, user_id: uuid.UUID | int, *, locale: str | None = None
    ) -> list[schemas.EventOut]:
        """Return the complete legacy array or require the paginated endpoint."""
        normalized_locale = normalize_locale(locale)
        rows = await self.repo.list_user_attended_events(
            user_id,
            limit=LEGACY_MY_EVENTS_LIMIT + 1,
            locale=normalized_locale,
            sort="newest",
            cursor_key=None,
            include_participant_count=False,
        )
        if len(rows) > LEGACY_MY_EVENTS_LIMIT:
            raise MyEventsPaginationRequired("My-events pagination is required")
        return [
            self.serialize_event(
                event,
                normalized_locale,
                participant_count=0,
                files=[],
                is_registered=True,
                my_qr_token=attendance_tokens.issue_token(user_attendance),
            )
            for event, user_attendance, _participant_count in rows
        ]

    async def get_my_events_page(
        self,
        user_id: uuid.UUID | int,
        *,
        locale: str | None = None,
        limit: int = 20,
        cursor: str | None = None,
        category: str | None = None,
        date_range: str | None = None,
        date_anchor: date | None = None,
        sort: str = "newest",
        upcoming_after: datetime | None = None,
    ) -> schemas.PaginatedEvents:
        """Return one bounded filtered page of the authenticated user's registrations."""
        normalized_locale = normalize_locale(locale)
        if sort not in {"newest", "newest_desc", "popular", "upcoming"}:
            raise ValueError("Unsupported event sort")
        if upcoming_after is not None:
            if upcoming_after.tzinfo is None:
                raise InvalidMyEventsQuery("upcoming_after must be timezone-aware")
            try:
                if upcoming_after.utcoffset() is None:
                    raise InvalidMyEventsQuery("upcoming_after must be timezone-aware")
                upcoming_after = upcoming_after.astimezone(UTC)
            except (OverflowError, TypeError, ValueError) as exc:
                raise InvalidMyEventsQuery(
                    "upcoming_after is outside supported bounds"
                ) from exc
        if sort == "upcoming" and upcoming_after is None:
            raise ValueError("upcoming sort requires a time cutoff")
        if sort != "upcoming" and upcoming_after is not None:
            raise ValueError("upcoming_after only applies to upcoming sort")
        starts_at_from, starts_at_before = _my_events_date_bounds(
            date_range, date_anchor
        )
        binding = _my_events_cursor_binding(
            user_id=user_id,
            locale=normalized_locale,
            limit=limit,
            category=category,
            date_range=date_range,
            date_anchor=date_anchor,
            sort=sort,
            upcoming_after=upcoming_after,
        )
        cursor_key = _decode_my_events_cursor(cursor, sort=sort, binding=binding)
        rows = await self.repo.list_user_attended_events(
            user_id,
            limit=limit + 1,
            locale=normalized_locale,
            category=category,
            starts_at_from=starts_at_from,
            starts_at_before=starts_at_before,
            upcoming_after=upcoming_after,
            sort=sort,
            cursor_key=cursor_key,
        )
        has_more = len(rows) > limit
        page_rows = rows[:limit]

        result: list[schemas.EventOut] = []
        for event, user_attendance, participant_count in page_rows:
            qr_token = attendance_tokens.issue_token(user_attendance)
            result.append(
                self.serialize_event(
                    event,
                    normalized_locale,
                    participant_count=participant_count,
                    files=[],
                    is_registered=True,
                    my_qr_token=qr_token,
                )
            )

        next_cursor = None
        if has_more and page_rows:
            last_event, _, last_participant_count = page_rows[-1]
            next_cursor = _encode_my_events_cursor(
                sort=sort,
                binding=binding,
                event=last_event,
                participant_count=last_participant_count,
            )
        return schemas.PaginatedEvents(
            items=result,
            total=None,
            limit=limit,
            cursor=cursor,
            next_cursor=next_cursor,
            has_more=has_more,
        )

    async def get_event_detail(
        self, event_id: Any, user_id: Any, *, locale: str | None = None
    ) -> schemas.EventOut | None:
        """Fetch event details with optimized loading."""
        result = await self.repo.get_event_with_details(event_id, user_id)
        if not result:
            return None

        event_record = result.event
        p_count = result.participant_count
        attendance = result.user_attendance

        qr_token = None
        if attendance:
            attendance = await self._with_secret_material(event_record.id, attendance)
            qr_token = attendance_tokens.issue_token(attendance)

        return self.serialize_event(
            event_record,
            locale,
            participant_count=p_count,
            files=[],  # Handle files later if needed
            is_registered=attendance is not None,
            my_qr_token=qr_token,
        )

    async def get_attendance_ticket(
        self, event_id: uuid.UUID, user_id: uuid.UUID
    ) -> schemas.EventTicketOut | None:
        """Return the caller's own check-in ticket, or None when not registered.

        The lookup is keyed by the caller's id, so it can never return another
        attendee's registration; a visible event without that registration and
        a missing event are indistinguishable to the caller.
        """
        result = await self.repo.get_event_with_details(event_id, user_id)
        if result is None or result.user_attendance is None:
            return None
        attendance = await self._with_secret_material(
            result.event.id, result.user_attendance
        )
        ticket = attendance_tokens.issue_ticket(attendance)
        return schemas.EventTicketOut(
            event_id=attendance.event_id,
            qr_token=ticket.token,
            short_code=ticket.short_code,
            refresh_at=ticket.refresh_at,
        )

    async def _with_secret_material(
        self, event_id: uuid.UUID, attendance: EventAttendanceDTO
    ) -> EventAttendanceDTO:
        """Persist repaired legacy QR secret material before issuing proofs."""
        updates = attendance_tokens.secret_material_updates(attendance)
        if not updates:
            return attendance
        repaired = await self.repo.update_attendance(
            event_id, attendance.user_id, updates
        )
        if repaired is None:
            raise EntityNotFound("EventAttendance", attendance.id)
        async with self.uow:
            await self.uow.commit()
        await events_cache_version.increment()
        return repaired
