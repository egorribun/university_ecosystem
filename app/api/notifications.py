from __future__ import annotations

import uuid
from collections.abc import AsyncIterator, Mapping
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any, cast
from zoneinfo import ZoneInfo

from dishka import FromComponent
from dishka.integrations.fastapi import FromDishka, inject
from fastapi import APIRouter, Depends, Query, Request, Response
from pydantic import ValidationError
from sqlalchemy import (
    String,
    and_,
    delete,
    desc,
    func,
    inspect,
    literal,
    or_,
    select,
    update,
)
from sqlalchemy.exc import NoSuchTableError, SQLAlchemyError

from app.api.deps import get_current_user_from_dishka
from app.api.openapi_responses import CSRF_REJECTED, UNAUTHENTICATED, combine
from app.api.validation import ensure_exists, raise_not_found, raise_validation_error
from app.core.config import settings
from app.core.di.read_replica import READ_COMPONENT
from app.core.localization import localized_text, resolve_locale, translate
from app.core.logging import get_logger
from app.core.middleware import _ensure_vary_header as ensure_vary_header
from app.core.notification_contract import (
    build_notification_metadata,
    infer_notification_topic,
)
from app.core.protocols import AsyncDatabaseSession
from app.core.ratelimit import sensitive_route_limit
from app.models import Notification, Schedule, User
from app.schemas.schemas import (
    NotificationOut,
    NotificationsListOut,
)
from app.services.notifications import (
    build_schedule_reminder_message,
    create_notifications_for_users,
)
from app.services.notifications.dedupe import lock_notification_dedupe
from app.services.notifications.schedule_reminders import (
    schedule_occurrences_in_window,
    schedule_window_weekdays,
)
from app.utils.pagination import decode_datetime_cursor, encode_datetime_cursor

logger = get_logger(__name__)

router = APIRouter(prefix="/notifications", tags=["notifications"])

# A group has a handful of lessons per weekday; the cap only bounds a runaway row set.
_CHECK_SCHEDULE_LESSON_LIMIT = 200

_MISSING_COLUMN_MARKERS = (
    "no such column",
    "unknown column",
    "does not exist",
    "undefined column",
)


def _is_missing_column_error(exc: SQLAlchemyError) -> bool:
    message = str(getattr(exc, "orig", exc)).lower()
    return any(marker in message for marker in _MISSING_COLUMN_MARKERS)


def _ensure_vary_header(response: Response, header_name: str) -> None:
    ensure_vary_header(response, header_name)


def _parse_datetime(value: Any) -> datetime | None:
    """Attempt to coerce various inputs into an aware UTC datetime."""

    if isinstance(value, datetime):
        return value.astimezone(UTC) if value.tzinfo else value.replace(tzinfo=UTC)

    if isinstance(value, int | float):
        numeric = value
        if numeric > 1e12:
            numeric /= 1000.0
        try:
            return datetime.fromtimestamp(numeric, UTC)
        except (OverflowError, OSError, ValueError):
            return None

    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        candidate = text.replace("Z", "+00:00")
        try:
            parsed = datetime.fromisoformat(candidate)
        except ValueError:
            try:
                numeric = float(text)
            except ValueError:
                return None
            if numeric > 1e12:
                numeric /= 1000.0
            try:
                return datetime.fromtimestamp(numeric, UTC)
            except (OverflowError, OSError, ValueError):
                return None
        else:
            return (
                parsed.astimezone(UTC) if parsed.tzinfo else parsed.replace(tzinfo=UTC)
            )

    return None


def _ensure_utc(dt: Any) -> datetime:
    """Normalize datetimes from the database to aware UTC values."""

    parsed = _parse_datetime(dt)
    return parsed or datetime.now(UTC)


def _coerce_bool(value: Any) -> bool:
    """Best-effort conversion of various inputs to booleans."""

    if isinstance(value, bool):
        return value
    if isinstance(value, int | float):
        return value != 0
    if isinstance(value, str):
        normalized = value.strip().lower()
        if normalized in {"1", "true", "t", "yes", "y", "on"}:
            return True
        if normalized in {"0", "false", "f", "no", "n", "off"}:
            return False
    return bool(value)


def _coerce_int(value: Any, default: int = 0) -> int:
    """Coerce arbitrary values to integers, falling back to ``default``."""

    if value is None:
        return default
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, int):
        return value
    try:
        if isinstance(value, float):
            return int(value)
        text = str(value).strip()
    except (
        Exception
    ):  # RZ-22-01-JUSTIFIED: handler-nak — safe int parsing returns default
        return default
    if not text:
        return default
    try:
        return int(text)
    except ValueError:
        try:
            return int(float(text))
        except (TypeError, ValueError):
            return default


def _encode_cursor(dt: datetime, nid: uuid.UUID | int | str) -> str:
    aware = _ensure_utc(dt)
    return encode_datetime_cursor(aware, str(nid))


def _decode_cursor(value: str | None) -> tuple[datetime, str] | None:
    result = decode_datetime_cursor(value)
    if result is None:
        return None
    dt, id_str = result
    return dt, id_str


def _localized_notification_field(
    locale: str | None,
    ru_value: str | None,
    en_value: str | None,
    *,
    required: bool = False,
) -> str | None:
    value = localized_text(locale, ru=ru_value, en=en_value)
    if value is not None:
        return value
    if required:
        if isinstance(ru_value, str) and ru_value.strip():
            return ru_value
        if isinstance(en_value, str) and en_value.strip():
            return en_value
        return ru_value or en_value or ""
    return ru_value or en_value


async def _existing_notification_columns(db: AsyncDatabaseSession) -> set[str]:
    def _sync_get_columns(sync_session: Any) -> set[str]:
        bind = sync_session.bind
        if bind is None:
            return set()
        inspector = inspect(bind)
        try:
            columns = inspector.get_columns(Notification.__tablename__)
        except NoSuchTableError:
            return set()
        return {column["name"] for column in columns}

    return await db.run_sync(_sync_get_columns)


@asynccontextmanager
async def _notification_query_savepoint(
    db: AsyncDatabaseSession,
) -> AsyncIterator[None]:
    """Keep PostgreSQL usable after a missing-column compatibility query."""
    bind = getattr(db, "bind", None)
    dialect = getattr(bind, "dialect", None)
    if getattr(dialect, "name", None) == "postgresql":
        async with db.begin_nested():
            yield
        return
    yield


async def _fetch_notification_rows(
    db: AsyncDatabaseSession,
    user_id: uuid.UUID | int | str,
    limit: int,
    cursor_info: tuple[datetime, str] | None,
) -> tuple[list[Mapping[str, Any]], set[str] | None]:
    table = Notification.__table__
    cols = table.c
    where = [cols.user_id == user_id]
    if cursor_info:
        cursor_dt, cursor_id = cursor_info
        # cursor_id is always UUID-validated at the route level (P2-W5-16).
        target_id: uuid.UUID | str | int = (
            uuid.UUID(cursor_id) if isinstance(cursor_id, str) else cursor_id
        )
        where.append(
            or_(
                cols.created_at < cursor_dt,
                and_(cols.created_at == cursor_dt, cols.id < target_id),
            )
        )
    stmt = (
        select(
            cols.id,
            cols.title,
            cols.title_en,
            cols.body,
            cols.body_en,
            cols.type,
            cols.url,
            cols.created_at.cast(String).label("created_at"),
            cols.read,
            cols.read_at.cast(String).label("read_at"),
        )
        .where(and_(*where))
        .order_by(desc(cols.created_at), desc(cols.id))
        .limit(limit + 1)
    )
    try:
        async with _notification_query_savepoint(db):
            rows = (await db.execute(stmt)).mappings().all()
        return cast(list[Mapping[str, Any]], rows), None
    except SQLAlchemyError as exc:
        if not _is_missing_column_error(exc):
            raise
    except ValueError:
        return await _fetch_notification_rows_fallback(db, user_id, limit, cursor_info)
    return await _fetch_notification_rows_fallback(db, user_id, limit, cursor_info)


async def _fetch_notification_rows_fallback(
    db: AsyncDatabaseSession,
    user_id: uuid.UUID | int | str,
    limit: int,
    cursor_info: tuple[datetime, str] | None,
) -> tuple[list[Mapping[str, Any]], set[str]]:
    available = await _existing_notification_columns(db)
    if not available or "id" not in available or "user_id" not in available:
        return [], available

    table = Notification.__table__
    cols = table.c

    def column(name: str, *, default: Any = None) -> Any:
        if name in available:
            column_obj = cols[name]
            if name in {"created_at", "read_at"}:
                return column_obj.cast(String).label(name)
            return column_obj
        return literal(default).label(name)

    where = [cols.user_id == user_id]
    if cursor_info:
        cursor_dt, cursor_id = cursor_info
        # cursor_id is always UUID-validated at the route level (P2-W5-16).
        target_id: uuid.UUID | str | int = (
            uuid.UUID(cursor_id) if isinstance(cursor_id, str) else cursor_id
        )

        if "created_at" in available:
            where.append(
                or_(
                    cols.created_at < cursor_dt,
                    and_(cols.created_at == cursor_dt, cols.id < target_id),
                )
            )
        else:
            where.append(cols.id < target_id)

    order_by_clauses = []
    if "created_at" in available:
        order_by_clauses.append(desc(cols.created_at))
    order_by_clauses.append(desc(cols.id))

    stmt = (
        select(
            column("id"),
            column("title"),
            column("title_en"),
            column("body"),
            column("body_en"),
            column("type"),
            column("url"),
            column("created_at"),
            column("read", default=False),
            column("read_at"),
        )
        .where(and_(*where))
        .order_by(*order_by_clauses)
        .limit(limit + 1)
    )
    rows = (await db.execute(stmt)).mappings().all()
    return cast(list[Mapping[str, Any]], rows), available


def _serialize_notification(
    record: Notification | Mapping[str, Any],
    locale: str | None,
    recipient_user_id: object | None = None,
) -> NotificationOut:
    def getter(key: str, default: Any = None) -> Any:
        if isinstance(record, Mapping):
            return record.get(key, default)
        return getattr(record, key, default)

    created_at = _ensure_utc(getter("created_at", None))
    read_at_raw = getter("read_at", None)
    read_at = _parse_datetime(read_at_raw) if read_at_raw else None
    type_raw = getter("type", None)
    url_raw = getter("url", None)
    identifier = getter("id")
    if isinstance(identifier, str):
        identifier = identifier.strip()

    topic = infer_notification_topic(type_raw)
    resolved_recipient_user_id = recipient_user_id
    if resolved_recipient_user_id is None:
        resolved_recipient_user_id = getter("user_id", None)
    metadata = build_notification_metadata(
        notification_id=identifier,
        topic=topic,
        notification_type=str(type_raw) if type_raw is not None else None,
        url=str(url_raw) if url_raw is not None else None,
        recipient_user_id=resolved_recipient_user_id,
    )
    data = {
        "id": identifier,
        "title": _localized_notification_field(
            locale,
            getter("title", None),
            getter("title_en", None),
            required=True,
        ),
        "body": _localized_notification_field(
            locale,
            getter("body", None),
            getter("body_en", None),
        ),
        "title_en": getter("title_en", None),
        "body_en": getter("body_en", None),
        "type": type_raw,
        "url": url_raw,
        "topic": topic,
        "metadata": metadata,
        "created_at": created_at,
        "read": _coerce_bool(getter("read", False)),
        "read_at": read_at,
    }
    try:
        return NotificationOut.model_validate(data)
    except ValidationError as exc:
        logger.warning(
            "Failed to validate notification payload",
            error_type=type(exc).__name__,
            error_count=exc.error_count(),
        )
        return NotificationOut.model_construct(**data)


async def _collect_notifications(
    *,
    request: Request,
    response: Response,
    db: AsyncDatabaseSession,
    user: User,
    cursor: str | None,
    limit: int,
) -> NotificationsListOut:
    """Build the notification page for ``user``.

    Kept separate from the route so ``check_schedule_and_generate`` can reuse
    it: calling the decorated route would make Dishka inject ``db`` a second
    time on top of the one already passed, which raises "got multiple values
    for keyword argument".
    """

    locale = resolve_locale(request=request, user=user)
    response.headers["Content-Language"] = locale or ""
    _ensure_vary_header(response, "Accept-Language")
    response.headers["Cache-Control"] = "no-store, max-age=0"
    response.headers["Pragma"] = "no-cache"
    cursor_info: tuple[datetime, str] | None = None
    if cursor:
        parsed = _decode_cursor(cursor)
        if not parsed:
            raise_validation_error("errors.notifications.bad_cursor", locale)
        cursor_dt, cursor_id = parsed
        # P2-W5-16: Strictly validate cursor_id as a UUID before letting it
        # reach the SQL query; a non-UUID string compared to a UUID column can
        # cause type confusion or unexpected DB cast behaviour.
        try:
            uuid.UUID(str(cursor_id))
        except (ValueError, AttributeError):
            raise_validation_error("errors.notifications.bad_cursor", locale)
        cursor_info = (_ensure_utc(cursor_dt), cursor_id)

    rows, available_columns = await _fetch_notification_rows(
        db, user.id, limit, cursor_info
    )
    items = rows[:limit]
    has_more = len(rows) > limit

    unread = 0
    if available_columns == set():
        unread = 0
    elif available_columns is None or "read" in available_columns:
        q_unread = select(func.count(Notification.id)).where(
            and_(Notification.user_id == user.id, Notification.read.is_(False))
        )
        try:
            unread = (await db.execute(q_unread)).scalar_one() or 0
        except SQLAlchemyError as exc:
            if not _is_missing_column_error(exc):
                raise
            # The class is enough to triage; the message can carry SQL and request data.
            logger.warning(
                "Falling back to row-based unread count due to schema mismatch",
                extra={"error_type": type(exc).__name__},
            )
            unread = sum(1 for row in rows if not _coerce_bool(row.get("read", False)))
    else:
        count_stmt = select(func.count(Notification.id)).where(
            Notification.user_id == user.id
        )
        try:
            unread = (await db.execute(count_stmt)).scalar_one() or 0
        except SQLAlchemyError as exc:
            logger.warning(
                "Falling back to row-based total count due to SQLAlchemy error",
                extra={"error_type": type(exc).__name__},
            )
            unread = sum(1 for row in rows if not _coerce_bool(row.get("read", False)))

    next_cursor = None
    if items and has_more:
        last = items[-1]
        last_created = _ensure_utc(last["created_at"])
        last_id = last["id"]
        next_cursor = _encode_cursor(last_created, last_id)

    return NotificationsListOut(
        items=[
            _serialize_notification(n, locale, recipient_user_id=user.id) for n in items
        ],
        unread_count=int(unread),
        has_more=has_more,
        next_cursor=next_cursor,
    )


@router.get("", response_model=NotificationsListOut)
@inject
async def list_notifications(
    request: Request,
    response: Response,
    db: Annotated[AsyncDatabaseSession, FromComponent(READ_COMPONENT)],
    cursor: str | None = Query(None),
    limit: int = Query(20, ge=1, le=100),
    user: User = Depends(get_current_user_from_dishka),
) -> NotificationsListOut:
    return await _collect_notifications(
        request=request,
        response=response,
        db=db,
        user=user,
        cursor=cursor,
        limit=limit,
    )


@router.patch("/{notif_id}/read")
@inject
async def mark_read_single(
    notif_id: uuid.UUID,
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    user: User = Depends(get_current_user_from_dishka),
) -> dict[str, bool]:
    locale = resolve_locale(request=request, user=user)
    notif = (
        await db.execute(select(Notification).where(Notification.id == notif_id))
    ).scalar_one_or_none()
    ensure_exists(notif, "notifications", locale)
    assert notif is not None  # noqa: S101

    if notif.user_id != user.id:
        raise_not_found("notifications", locale)

    if notif.read:
        return {"ok": True}

    from typing import cast

    notif.read = cast(Any, True)
    notif.read_at = cast(Any, datetime.now(UTC))
    await db.commit()

    return {"ok": True}


@router.post("/read-all", responses=combine(UNAUTHENTICATED, CSRF_REJECTED))
@inject
async def mark_all_read(
    db: FromDishka[AsyncDatabaseSession],
    user: User = Depends(get_current_user_from_dishka),
) -> dict[str, Any]:
    now = datetime.now(UTC)
    result = await db.execute(
        update(Notification)
        .where(and_(Notification.user_id == user.id, Notification.read.is_(False)))
        .values(read=True, read_at=now)
    )
    await db.commit()
    updated = getattr(result, "rowcount", 0)
    return {"ok": True, "updated": int(updated)}


@router.delete("/{notif_id}")
@inject
async def delete_notification(
    notif_id: uuid.UUID,
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    user: User = Depends(get_current_user_from_dishka),
) -> dict[str, bool]:
    locale = resolve_locale(request=request, user=user)
    notif = (
        await db.execute(select(Notification).where(Notification.id == notif_id))
    ).scalar_one_or_none()
    ensure_exists(notif, "notifications", locale)
    assert notif is not None  # noqa: S101

    if notif.user_id != user.id:
        raise_not_found("notifications", locale)

    await db.delete(notif)
    await db.commit()

    return {"ok": True}


@router.delete("", responses=combine(UNAUTHENTICATED, CSRF_REJECTED))
@inject
async def clear_notifications(
    db: FromDishka[AsyncDatabaseSession],
    user: User = Depends(get_current_user_from_dishka),
) -> dict[str, Any]:
    result = await db.execute(
        delete(Notification).where(Notification.user_id == user.id)
    )
    await db.commit()
    deleted = getattr(result, "rowcount", 0)
    return {"ok": True, "deleted": int(deleted)}


@router.post(
    "/check-schedule",
    response_model=NotificationsListOut,
    dependencies=[
        Depends(sensitive_route_limit(limit_value=settings.rate_limit_notifications))
    ],
)
@inject
async def check_schedule_and_generate(
    request: Request,
    response: Response,
    db: FromDishka[AsyncDatabaseSession],
    lookahead_minutes: int = Query(15, ge=1, le=180),
    user: User = Depends(get_current_user_from_dishka),
) -> NotificationsListOut:
    locale = resolve_locale(request=request, user=user)
    if not user.group_id:
        return await _collect_notifications(
            request=request, response=response, db=db, user=user, limit=20, cursor=None
        )

    now = datetime.now(UTC)
    soon = now + timedelta(minutes=lookahead_minutes)
    campus_timezone = ZoneInfo(settings.campus_timezone)

    # Lessons store a reference-week wall time, not a dated start, so a range
    # predicate on start_time never matches. Narrow by campus weekday in SQL and
    # resolve each lesson's next occurrence the way the reminder worker does.
    q = (
        select(Schedule)
        .where(
            and_(
                Schedule.group_id == user.group_id,
                Schedule.weekday.in_(
                    schedule_window_weekdays(
                        now_utc=now,
                        window_end_utc=soon,
                        campus_timezone=campus_timezone,
                    )
                ),
            )
        )
        .limit(_CHECK_SCHEDULE_LESSON_LIMIT)
    )
    group_lessons = (await db.execute(q)).scalars().all()
    lessons = schedule_occurrences_in_window(
        group_lessons,
        now_utc=now,
        window_end_utc=soon,
        campus_timezone=campus_timezone,
    )

    url = "/schedule"
    created_any = False
    if lessons:
        # Serialize concurrent per-user schedule checks to eliminate TOCTOU
        # duplicate notifications when multiple browser tabs mount together.
        await lock_notification_dedupe(db, f"schedule-check:{user.id}")

        # Pre-fetch existing deduplication keys and titles in a single query
        # instead of issuing an N+1 COUNT(*) per upcoming lesson.
        prepared: list[tuple[Any, ...]] = []
        candidate_keys: set[str] = set()
        candidate_titles: set[str] = set()
        for les, occurrence in lessons:
            msg = build_schedule_reminder_message(
                les, locale=locale, occurrence_at=occurrence
            )
            title, _body, tag, _data_payload, _tt, _bt, dedupe_key = msg
            key_for_dedupe = dedupe_key or tag or ""
            if key_for_dedupe:
                candidate_keys.add(key_for_dedupe)
            elif title:
                candidate_titles.add(title)
            prepared.append((*msg, key_for_dedupe))

        # Match the worker's per-key advisory lock order before reading existing
        # rows so the route and worker serialize on every candidate reminder key.
        for key in sorted(candidate_keys):
            await lock_notification_dedupe(db, key)

        predicates: list[Any] = []
        if candidate_keys:
            predicates.append(Notification.dedupe_key.in_(sorted(candidate_keys)))
        if candidate_titles:
            predicates.append(Notification.title.in_(sorted(candidate_titles)))

        seen_keys: set[str] = set()
        seen_titles: set[str] = set()
        if predicates:
            existing_rows = (
                await db.execute(
                    select(Notification.dedupe_key, Notification.title).where(
                        and_(
                            Notification.user_id == user.id,
                            Notification.url == url,
                            Notification.created_at >= now - timedelta(hours=1),
                            or_(*predicates),
                        )
                    )
                )
            ).all()
            for existing_key, existing_title in existing_rows:
                if existing_key:
                    seen_keys.add(str(existing_key))
                if existing_title:
                    seen_titles.add(str(existing_title))

        action_title = translate("notifications.actions.open_schedule", locale=locale)
        for (
            title,
            body,
            tag,
            data_payload,
            title_translations,
            body_translations,
            _dedupe_key,
            key_for_dedupe,
        ) in prepared:
            if key_for_dedupe:
                if key_for_dedupe in seen_keys:
                    continue
            elif title and title in seen_titles:
                continue

            await create_notifications_for_users(
                db,
                title=title,
                body=body,
                title_translations=title_translations,
                body_translations=body_translations,
                type="schedule.reminder",
                url=url,
                tag=tag,
                dedupe_key=key_for_dedupe,
                payload_data=data_payload,
                actions=[
                    {
                        "action": "open-schedule",
                        "title": action_title,
                        "url": url,
                    }
                ],
                user_ids=[user.id],
                topic="schedule",
                push_via_outbox_only=True,
            )
            if key_for_dedupe:
                seen_keys.add(key_for_dedupe)
            elif title:
                seen_titles.add(title)
            created_any = True

    if created_any:
        await db.commit()

    return await _collect_notifications(
        request=request,
        response=response,
        db=db,
        user=user,
        limit=20,
        cursor=None,
    )
