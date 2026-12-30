import asyncio
import hashlib
import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, date, datetime
from functools import wraps
from typing import Annotated, Any, Literal

import anyio
from botocore.exceptions import BotoCoreError, ClientError
from dishka import FromComponent
from dishka.integrations.fastapi import FromDishka, inject
from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    Header,
    HTTPException,
    Query,
    Request,
    Response,
    UploadFile,
    status,
)
from sqlalchemy import delete, func, select
from sqlalchemy.exc import IntegrityError, SQLAlchemyError

import app.models as models
from app.api.deps import (
    get_current_user_from_dishka,
)
from app.api.deps.auth import ensure_admin, get_permission_checker
from app.api.deps.etag import _set_language_headers, cached_endpoint
from app.api.utils import save_upload
from app.api.validation import (
    ensure_exists,
    raise_conflict,
    raise_forbidden,
    raise_http_error,
    raise_not_found,
    require_teacher_or_admin,
)
from app.auth.rbac import PermissionChecker, SpiceDBUnavailableError
from app.core.cache_versioning import events_cache_version
from app.core.config import settings
from app.core.di.read_replica import READ_COMPONENT
from app.core.localization import resolve_locale, translate
from app.core.logging import get_logger
from app.core.protocols import AsyncDatabaseSession
from app.core.ratelimit import sensitive_route_limit
from app.deps.cache import etag_matches, format_etag
from app.models.enums import UserRole
from app.repositories.event_repository import EventRepository
from app.schemas import schemas
from app.schemas.dtos import EventFileDTO
from app.services.content_media import (
    delete_unreferenced_owned_event_image,
    event_image_owned_by,
)
from app.services.event_service import (
    LEGACY_MY_EVENTS_LIMIT,
    EventService,
    InvalidMyEventsCursor,
    InvalidMyEventsQuery,
    MyEventsPaginationRequired,
)
from app.services.file_scanner import scan_for_malware
from app.services.private_attachments import (
    _path_segments,
    private_attachment_filename,
    private_attachment_response,
    private_attachment_storage_key,
)
from app.utils.files import (
    _get_storage_backend,
    cleanup_unreferenced_upload,
    delete_static_file,
    make_quarantine_handler,
    save_attachment,
    validate_image_upload,
)
from app.utils.pagination import InvalidCursorError

logger = get_logger(__name__)


router = APIRouter(prefix="/events", tags=["events"])

_EVENTS_CACHE_CONTROL = "private, max-age=180"
_EVENTS_LIST_MAX_CACHE_TTL_SECONDS = 30
# Uploads have no count limit per event, so the detail answer sets its own.
_EVENT_DETAIL_FILES_LIMIT = 100


def _fresh_private_event_endpoint(
    endpoint: Callable[..., Awaitable[Any]],
) -> Callable[..., Awaitable[Response]]:
    """Compute conditional responses only after reading the current private data."""

    @wraps(endpoint)
    async def wrapper(*args: Any, **kwargs: Any) -> Response:
        payload = await endpoint(*args, **kwargs)
        if isinstance(payload, list):
            encoded = (
                "["
                + ",".join(item.model_dump_json(by_alias=True) for item in payload)
                + "]"
            )
        else:
            encoded = payload.model_dump_json(by_alias=True)
        body = encoded.encode("utf-8")
        digest = hashlib.sha256(body).hexdigest()
        request: Request = kwargs["request"]
        locale = resolve_locale(request=request)
        if_none_match = kwargs.get("if_none_match") or request.headers.get(
            "if-none-match"
        )
        response = (
            Response(status_code=status.HTTP_304_NOT_MODIFIED)
            if etag_matches(digest, if_none_match)
            else Response(content=body, media_type="application/json")
        )
        response.headers["ETag"] = format_etag(digest)
        response.headers["Cache-Control"] = "private, no-store"
        _set_language_headers(response, locale)
        return response

    return wrapper


def _document_event_detail_lang(
    _lang: str | None = Query(
        default=None,
        alias="lang",
        description=(
            "Requested event detail locale. en/ru and regional tags such as ru-RU "
            "are recognized. Unsupported values are ignored; resolution then "
            "checks locale/language query aliases, Accept-Language, "
            "and finally en."
        ),
    ),
) -> None:
    """Expose the existing request locale query in OpenAPI without handler input."""
    return None


def _document_my_events_lang(
    _lang: str | None = Query(
        default=None,
        alias="lang",
        description="Requested My-events locale; unsupported values use the usual locale fallback.",
    ),
) -> None:
    """Expose the existing locale query for the paginated My-events endpoint."""
    return None


def _event_attachment_url_matches_resource(
    storage_url: str,
    event_id: uuid.UUID | int,
    filename: str,
) -> bool:
    """Require a private storage key to carry the same event identity as its row."""
    segments = _path_segments(storage_url)
    expected_directory = f"event_{event_id}"
    for index, segment in enumerate(segments):
        if segment != "event_files":
            continue
        tail = segments[index + 1 :]
        if len(tail) == 1 and tail[0] == filename:
            # Current flat keys embed the owner in the generated filename.
            return filename.startswith(f"{expected_directory}_")
        if len(tail) == 2 and tail[1] == filename:
            # Historical hierarchical keys carry the owner in the directory.
            return tail[0] == expected_directory
    return False


def _validate_id_type(id_val: uuid.UUID | int, request: Request) -> uuid.UUID:
    if isinstance(id_val, int):
        # Event ids are UUIDs; an integer would fail inside the UUID column
        # bind on PostgreSQL and surface as an unhandled 500.
        raise_http_error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "errors.events.integer_id_unsupported",
            resolve_locale(request=request),
        )
    return id_val


_EVENTS_LIST_CACHE_PREFIX = events_cache_version.prefix


async def _increment_events_list_version(cache: Any | None = None) -> None:
    await events_cache_version.increment(cache)


# Removed obsolete cache key extraction and serialization helpers (now in deps/etag.py)


@router.post(
    "",
    response_model=schemas.EventOut,
    dependencies=[
        Depends(sensitive_route_limit(limit_value=settings.rate_limit_events))
    ],
)
@inject
async def create_event(
    data: schemas.EventCreate,
    request: Request,
    events: FromDishka[EventService],
    user: models.User = Depends(get_current_user_from_dishka),
    checker: PermissionChecker = Depends(get_permission_checker),
) -> schemas.EventOut:
    locale = resolve_locale(request=request)
    require_teacher_or_admin(user, locale)
    if user.role == UserRole.ADMIN:
        await ensure_admin(checker, user, request)
    if data.image_url:
        # Images attach after creation, through the upload bound to the event id.
        raise_http_error(
            status.HTTP_400_BAD_REQUEST, "errors.events.image_not_owned", locale
        )
    try:
        record = await events.create_event(data, user_id=user.id, locale=locale)
    except ValueError as exc:
        # Use localized error key instead of
        # raw exception message. Previously str(exc) leaked internal error details.
        logger.warning("Event creation failed: %s", exc)
        raise_http_error(
            status.HTTP_400_BAD_REQUEST, "errors.events.creation_failed", locale
        )
    # Invalidate the canonical cache used by cached_endpoint, not app-state
    # aliases. The version manager handles disabled caches and shared L2.
    await _increment_events_list_version()
    return events.serialize_event(record, locale)


@router.get(
    "",
    response_model=schemas.PaginatedEvents,
    summary="List Events",
    description="Get a paginated list of events.",
    responses={400: {"description": "Invalid or mismatched events cursor"}},
)
@cached_endpoint(
    version_resolver=events_cache_version,
    cache_prefix=_EVENTS_LIST_CACHE_PREFIX,
    cache_control=_EVENTS_CACHE_CONTROL,
    max_cache_ttl_seconds=_EVENTS_LIST_MAX_CACHE_TTL_SECONDS,
)
@inject
async def all_events(
    request: Request,
    response: Response,
    events: Annotated[EventService, FromComponent(READ_COMPONENT)],
    user: models.User = Depends(get_current_user_from_dishka),
    search: str = Query("", alias="search"),
    type: str = Query("", alias="type"),
    location: str = Query("", alias="location"),
    is_active: bool = Query(True, alias="is_active"),
    limit: int = Query(
        20,
        ge=1,
        le=100,
        alias="limit",
    ),
    order: Literal["starts_at_asc", "starts_at_desc"] | None = Query(None),
    cursor: str | None = Query(None, alias="cursor"),
    if_none_match: str | None = Header(default=None),
) -> schemas.PaginatedEvents | Response | dict[str, Any]:
    """
    Get paginated list of events.

    - **limit**: Number of items to return (1-100, default 20)
    - **cursor**: Pagination cursor for next page
    - **search**: Search query
    - **type**: Filter by event type
    - **location**: Filter by location
    - **is_active**: Filter by active status
    - **order**: Explicit start-date ASC or DESC, with an ID tie-break.

    Omitting order preserves legacy ASC dates and rank-first search results.
    """
    locale = resolve_locale(request=request)

    try:
        payload = await events.get_events(
            user_id=user.id,
            search=search,
            type=type,
            location=location,
            is_active=is_active,
            locale=locale,
            limit=limit,
            cursor=cursor,
            order=order,
        )
    except InvalidCursorError as exc:
        raise HTTPException(
            status_code=400,
            detail=translate("errors.events.invalid_cursor", locale=locale),
        ) from exc

    # Delegated all ETag formatting, 304 Not Modified
    # logic, Redis version checking, and serialization to `deps.etag.cached_endpoint`.
    # This keeps the router focused strictly on business logic and routing.
    return payload


# NOTE: SQLite drops timezone information for "datetime" columns. To keep the
# comparison with ``datetime.now(timezone.utc)`` working we need to normalize
# database values back to UTC-aware timestamps before comparing them.
def _to_utc(dt: datetime) -> datetime:
    return dt.replace(tzinfo=UTC) if dt.tzinfo is None else dt.astimezone(UTC)


@router.post(
    "/attendance",
    response_model=schemas.EventAttendanceOut,
    summary="Attend Event",
    description="Register attendance for an event.",
    dependencies=[
        Depends(sensitive_route_limit(limit_value=settings.rate_limit_interactions))
    ],
)
@inject
async def attend(
    data: schemas.EventAttendanceCreate,
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    events: FromDishka[EventService],
    user: models.User = Depends(get_current_user_from_dishka),
) -> schemas.EventAttendanceOut:
    """
    Register attendance for an event.

    Requires student role.
    """
    locale = resolve_locale(request=request)
    if user.role in ("admin", "teacher"):
        raise_forbidden(locale, "errors.events.registration_forbidden")
    event = await db.get(models.Event, data.event_id)
    ensure_exists(event, "events", locale)
    assert event is not None  # noqa: S101
    event_ends_at = _to_utc(event.ends_at)
    if not event.is_active or event_ends_at <= datetime.now(UTC):
        raise_conflict("errors.events.registration_closed", locale)
    try:
        dto = await events.register_attendance(data, user_id=user.id)
        return schemas.EventAttendanceOut.model_validate(dto)
    except LookupError:
        raise_not_found("events", locale)
    except ValueError:
        raise_conflict("errors.events.registration_closed", locale)


@router.delete("/attendance", response_model=dict)
@inject
async def unregister_event(
    data: schemas.EventAttendanceCreate,
    request: Request,
    events: FromDishka[EventService],
    user: models.User = Depends(get_current_user_from_dishka),
) -> dict[str, bool]:
    locale = resolve_locale(request=request)
    try:
        return await events.unregister_attendance(data, user_id=user.id)
    except ValueError:
        raise_conflict("errors.events.unregister_closed", locale)


@router.get(
    "/my/page",
    response_model=schemas.PaginatedEvents,
    dependencies=[Depends(_document_my_events_lang)],
)
@_fresh_private_event_endpoint
@inject
async def my_events_page(
    request: Request,
    response: Response,
    events: FromDishka[EventService],
    user: models.User = Depends(get_current_user_from_dishka),
    limit: int = Query(20, ge=1, le=100, alias="limit"),
    cursor: str | None = Query(None, min_length=1, max_length=1024, alias="cursor"),
    category: Literal[
        "lecture", "seminar", "conference", "workshop", "social", "sport", "other"
    ]
    | None = Query(None),
    date_range: Literal["today", "week", "month"] | None = Query(None),
    date_anchor: date | None = Query(None),
    sort: Literal["newest", "newest_desc", "popular", "upcoming"] = Query("newest"),
    upcoming_after: datetime | None = Query(None),
    if_none_match: str | None = Header(default=None),
) -> schemas.PaginatedEvents | Response | Any:
    locale = resolve_locale(request=request)
    if (date_range is None) != (date_anchor is None):
        raise HTTPException(
            status_code=422, detail="date_range requires a campus-local date_anchor"
        )
    if sort == "upcoming":
        if upcoming_after is None or upcoming_after.tzinfo is None:
            raise HTTPException(
                status_code=422, detail="upcoming sort requires an aware upcoming_after"
            )
    elif upcoming_after is not None:
        raise HTTPException(
            status_code=422, detail="upcoming_after only applies to upcoming sort"
        )
    try:
        payload = await events.get_my_events_page(
            user_id=user.id,
            locale=locale,
            limit=limit,
            cursor=cursor,
            category=category,
            date_range=date_range,
            date_anchor=date_anchor,
            sort=sort,
            upcoming_after=upcoming_after,
        )
    except InvalidMyEventsQuery as exc:
        raise HTTPException(
            status_code=422,
            detail=translate("errors.events.invalid_my_query", locale=locale),
        ) from exc
    except InvalidMyEventsCursor as exc:
        raise HTTPException(
            status_code=422,
            detail=translate("errors.notifications.bad_cursor", locale=locale),
        ) from exc
    return payload


@router.get(
    "/my",
    response_model=list[schemas.EventOut],
    responses={
        409: {
            "description": "The legacy list exceeds its capacity; use the paginated endpoint.",
            "headers": {
                "Link": {
                    "description": "Alternate paginated My-events endpoint.",
                    "schema": {"type": "string"},
                }
            },
            "content": {
                "application/problem+json": {
                    "schema": {
                        "type": "object",
                        "required": [
                            "type",
                            "title",
                            "status",
                            "detail",
                            "instance",
                            "trace_id",
                            "code",
                            "legacy_limit",
                            "pagination_url",
                        ],
                        "properties": {
                            "type": {"type": "string"},
                            "title": {"type": "string"},
                            "status": {"type": "integer", "const": 409},
                            "detail": {"type": "string"},
                            "instance": {"type": "string"},
                            "trace_id": {
                                "anyOf": [{"type": "string"}, {"type": "null"}]
                            },
                            "code": {
                                "type": "string",
                                "const": "events_my_pagination_required",
                            },
                            "legacy_limit": {
                                "type": "integer",
                                "const": LEGACY_MY_EVENTS_LIMIT,
                            },
                            "pagination_url": {"type": "string"},
                        },
                    }
                }
            },
        }
    },
)
@_fresh_private_event_endpoint
@inject
async def my_events(
    request: Request,
    response: Response,
    events: FromDishka[EventService],
    user: models.User = Depends(get_current_user_from_dishka),
    if_none_match: str | None = Header(default=None),
) -> list[schemas.EventOut] | Response | Any:
    locale = resolve_locale(request=request)
    try:
        return await events.get_my_events(user_id=user.id, locale=locale)
    except MyEventsPaginationRequired as exc:
        error_locale = resolve_locale(request=request)
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "error": "events_my_pagination_required",
                "message": translate(
                    "errors.events.my_pagination_required", locale=error_locale
                ),
                "legacy_limit": LEGACY_MY_EVENTS_LIMIT,
                "pagination_url": "/api/v1/events/my/page",
            },
            headers={
                "Link": '</api/v1/events/my/page>; rel="alternate"',
                "Cache-Control": "private, no-store",
                "Content-Language": error_locale,
                "Vary": "Accept-Language, Cookie, Authorization",
            },
        ) from exc


async def _cleanup_unreferenced_event_file(url: str) -> None:
    """Delete an uploaded event file only if a fresh primary query finds no row."""
    await cleanup_unreferenced_upload(
        url,
        reference_stmt=(
            select(models.EventFile.id).where(models.EventFile.file_url == url).limit(1)
        ),
        check_failed_event="event_file_reference_check_failed",
        delete_failed_event="event_file_cleanup_delete_failed",
        delete_file=delete_static_file,
    )


async def _rollback_and_cleanup_event_file(db: AsyncDatabaseSession, url: str) -> bool:
    """Roll back the failed upload transaction and remove the file if unreferenced."""
    try:
        await db.rollback()
    except (SQLAlchemyError, ConnectionError, OSError):
        logger.warning("event_file_rollback_failed")
        return False
    await _cleanup_unreferenced_event_file(url)
    return True


@router.post(
    "/{event_id}/upload_file",
    response_model=schemas.EventFileOut,
    dependencies=[
        Depends(sensitive_route_limit(limit_value=settings.rate_limit_upload))
    ],
)
@inject
async def upload_event_file(
    event_id: uuid.UUID | int,
    file: UploadFile = File(...),
    *,
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    user: models.User = Depends(get_current_user_from_dishka),
    checker: PermissionChecker = Depends(get_permission_checker),
) -> models.EventFile:
    _validate_id_type(event_id, request)
    locale = resolve_locale(request=request)
    event = await db.get(models.Event, event_id)
    ensure_exists(event, "events", locale)
    assert event is not None  # noqa: S101
    await _require_event_permission(
        checker,
        event_id=event.id,
        permission="edit",
        user_id=user.id,
        locale=locale,
    )
    # save_attachment scans the bytes and quarantines an infected file.
    url = await save_attachment(file, "event_files", f"event_{event_id}", locale=locale)
    ef = models.EventFile(event_id=event_id, file_url=url)
    db.add(ef)
    try:
        await db.commit()
    except IntegrityError:
        if await _rollback_and_cleanup_event_file(db, str(url)):
            try:
                remaining_event = await db.scalar(
                    select(models.Event)
                    .where(models.Event.id == event_id)
                    .execution_options(populate_existing=True)
                )
            except (SQLAlchemyError, ConnectionError, OSError, RuntimeError):
                logger.warning("event_file_parent_check_failed")
            else:
                if remaining_event is None:
                    raise_not_found("events", locale)
        raise
    except (
        Exception,
        asyncio.CancelledError,
    ):  # RZ-22-01-JUSTIFIED: re-raise-after-cleanup — rollback and cleanup file then re-raise
        with anyio.CancelScope(shield=True):
            try:
                async with asyncio.timeout(10.0):
                    await _rollback_and_cleanup_event_file(db, str(url))
            except TimeoutError:
                logger.warning("event_file_cleanup_timed_out")
        raise
    # The row is committed now: its file stays, whatever happens next.
    await db.refresh(ef)
    return ef


async def _require_event_permission(
    checker: PermissionChecker,
    *,
    event_id: uuid.UUID | int,
    permission: str,
    user_id: uuid.UUID | int,
    locale: str,
) -> None:
    """Enforce a consistent SpiceDB event permission, failing closed with 503."""
    try:
        allowed = await checker.check_permission(
            resource_type="event",
            resource_id=str(event_id),
            permission=permission,
            user_id=str(user_id),
            # A creator's committed grant must be visible to mutation checks.
            fully_consistent=True,
        )
    except SpiceDBUnavailableError:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail={
                "error": "authz_unavailable",
                "message": "Authorization service temporarily unavailable",
            },
        ) from None
    if not allowed:
        raise_forbidden(locale)


async def _get_visible_event(
    db: AsyncDatabaseSession, event_id: uuid.UUID | int, locale: str
) -> models.Event:
    """Load an event, treating a hidden one (``is_active`` false) as missing.

    Matches the detail and ticket routes, so a hidden event's attachments are not
    listed or served, and a missing id stays the standard event 404.
    """
    event = await db.get(models.Event, event_id)
    return ensure_exists(
        event if event is not None and event.is_active else None, "events", locale
    )


async def _require_event_file_view(
    repo: EventRepository,
    checker: PermissionChecker,
    event_id: uuid.UUID | int,
    user_id: uuid.UUID | int,
    locale: str,
) -> None:
    """Exclude stale attendee grants without replacing other graph permissions."""
    try:
        attending = await repo.has_current_attendance(event_id, user_id)
        allowed = await checker.check_permission(
            resource_type="event",
            resource_id=str(event_id),
            permission="view" if attending else "view_without_attendee",
            user_id=str(user_id),
        )
    except (SQLAlchemyError, SpiceDBUnavailableError):
        # A failed membership read or unavailable schema must never fall back
        # to the old view permission (including its cached attendee ALLOW).
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail={
                "error": "authz_unavailable",
                "message": "Authorization service temporarily unavailable",
            },
        ) from None
    if not allowed:
        raise_forbidden(locale)


async def _event_detail_files(
    repo: EventRepository,
    checker: PermissionChecker,
    event_id: uuid.UUID | int,
    user_id: uuid.UUID | int,
    locale: str,
) -> list[schemas.EventFileOut]:
    """The attachments one reader gets with the event, by the download's rule.

    A reader who may not download them, or whose right cannot be checked, still
    reads the event, only without the files.
    """
    try:
        await _require_event_file_view(repo, checker, event_id, user_id, locale)
    except HTTPException:
        return []
    files = await repo.get_newest_event_files(event_id, _EVENT_DETAIL_FILES_LIMIT)
    return [schemas.EventFileOut.model_validate(item) for item in files]


@router.get(
    "/{event_id}/files/{filename:path}",
    dependencies=[
        Depends(sensitive_route_limit(limit_value=settings.rate_limit_static))
    ],
    response_model=None,
)
@inject
async def download_event_file(
    event_id: uuid.UUID | int,
    filename: str,
    *,
    request: Request,
    # File authorization is revocation-sensitive; use the primary database
    # rather than a potentially lagging read replica.
    db: FromDishka[AsyncDatabaseSession],
    user: models.User = Depends(get_current_user_from_dishka),
    checker: PermissionChecker = Depends(get_permission_checker),
) -> Response:
    """Download an event file after checking the event's view permission."""

    _validate_id_type(event_id, request)
    locale = resolve_locale(request=request)
    try:
        private_attachment_storage_key("event", event_id, filename)
    except ValueError:
        raise_not_found("attachment", locale, exact_key="errors.not_found")

    event = await _get_visible_event(db, event_id, locale)
    repo = EventRepository(db)
    await _require_event_file_view(repo, checker, event.id, user.id, locale)
    files = await repo.find_event_files_by_filename(event_id, filename)
    event_file = next(
        (
            item
            for item in files
            if private_attachment_filename(item.file_url, "event") == filename
            and _event_attachment_url_matches_resource(
                item.file_url, event_id, filename
            )
        ),
        None,
    )
    if event_file is None:
        raise_not_found("attachment", locale, exact_key="errors.not_found")
    max_size_bytes = int(settings.event_file_max_size_bytes)
    try:
        data = await _get_storage_backend().read_file(
            event_file.file_url, max_bytes=max_size_bytes
        )
    except (FileNotFoundError, ValueError):
        raise_not_found("attachment", locale, exact_key="errors.not_found")
    if len(data) > max_size_bytes:
        raise_not_found("attachment", locale, exact_key="errors.not_found")
    return private_attachment_response(data, filename)


@router.post(
    "/upload_image",
    dependencies=[
        Depends(sensitive_route_limit(limit_value=settings.rate_limit_upload))
    ],
)
@inject
async def upload_event_image(
    file: UploadFile = File(...),
    *,
    request: Request,
    user: models.User = Depends(get_current_user_from_dishka),
    event_id: uuid.UUID | int = Form(...),
    db: FromDishka[AsyncDatabaseSession],
    checker: PermissionChecker = Depends(get_permission_checker),
) -> dict[str, str]:
    _validate_id_type(event_id, request)
    locale = resolve_locale(request=request)

    # Deny unlinked anonymous file uploads to prevent Storage DoS
    event = await db.get(models.Event, event_id)
    ensure_exists(event, "events", locale)
    assert event is not None  # noqa: S101

    # Check if user has edit rights for this specific event
    await _require_event_permission(
        checker,
        event_id=event.id,
        permission="edit",
        user_id=user.id,
        locale=locale,
    )

    data = await validate_image_upload(file, locale=locale)
    await scan_for_malware(
        data,
        locale=locale,
        size_bytes=len(data),
        quarantine_payload=data,
        quarantine_handler=make_quarantine_handler(
            subdir="event_images",
            prefix=f"event_{event_id}",
        ),
    )
    if await request.is_disconnected():
        raise HTTPException(
            status_code=499,
            detail="Client disconnected",
        )

    # The key stays under 'tmp/' even after the event references it, so no
    # bucket lifecycle rule can reap this prefix. The daily event image cleanup
    # (app/services/event_image_cleanup.py) deletes only objects that are old
    # and named nowhere in the database.
    url = await save_upload(
        file, "tmp/event_images", f"event_{event_id}", locale=locale
    )
    return {"url": url}


@router.patch("/{event_id}", response_model=schemas.EventOut)
@inject
async def update_event(
    event_id: uuid.UUID | int,
    data: schemas.EventUpdate,
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    events: FromDishka[EventService],
    user: models.User = Depends(get_current_user_from_dishka),
    checker: PermissionChecker = Depends(get_permission_checker),
    if_match: Annotated[str | None, Header()] = None,
) -> schemas.EventOut:
    ev_id = _validate_id_type(event_id, request)
    locale = resolve_locale(request=request)
    q = await db.get(models.Event, event_id)
    ensure_exists(q, "events", locale)
    assert q is not None  # noqa: S101

    # ReBAC: Migrated from require_owner_or_admin
    await _require_event_permission(
        checker,
        event_id=event_id,
        permission="edit",
        user_id=user.id,
        locale=locale,
    )

    q = ensure_exists(
        await db.get(
            models.Event,
            ev_id,
            populate_existing=True,
            with_for_update=True,
        ),
        "events",
        locale,
    )

    if (
        data.image_url
        and data.image_url != q.image_url
        and not event_image_owned_by(data.image_url, event_id)
    ):
        raise_http_error(
            status.HTTP_400_BAD_REQUEST, "errors.events.image_not_owned", locale
        )
    old_image_url = q.image_url
    try:
        event_dto = await events.update_event(
            ev_id, data, if_match=if_match, locale=locale
        )
    except ValueError as exc:
        logger.debug("Event update validation failed: %s", exc)
        raise_http_error(
            status.HTTP_400_BAD_REQUEST, "validation.events.end_after_start", locale
        )

    if old_image_url and event_dto.image_url != old_image_url:
        await delete_unreferenced_owned_event_image(
            str(old_image_url), event_id=event_id, db_session=db
        )

    raw_files = await EventRepository(db).get_newest_event_files(
        event_dto.id, _EVENT_DETAIL_FILES_LIMIT
    )
    files = [EventFileDTO.model_validate(f) for f in raw_files]

    participant_count_res = await db.execute(
        select(func.count())
        .select_from(models.EventAttendance)
        .where(models.EventAttendance.event_id == event_dto.id)
    )
    participant_count = participant_count_res.scalar() or 0

    await _increment_events_list_version()
    return events.serialize_event(
        event_dto,
        locale,
        participant_count=int(participant_count),
        files=files,
    )


@router.delete("/{event_id}", response_model=dict)
@inject
async def delete_event(
    event_id: uuid.UUID | int,
    request: Request,
    events: FromDishka[EventService],
    user: models.User = Depends(get_current_user_from_dishka),
    checker: PermissionChecker = Depends(get_permission_checker),
) -> dict[str, bool]:
    _validate_id_type(event_id, request)
    locale = resolve_locale(request=request)

    # Replaced require_owner_or_admin with
    # SpiceDB ReBAC check to stay consistent with update_event. Users whose
    # editor permission was revoked via SpiceDB could previously still delete
    # events via the legacy RBAC path because they remained the DB owner.
    q = await events.get_event_by_id(event_id)
    ensure_exists(q, "events", locale)

    await _require_event_permission(
        checker,
        event_id=event_id,
        permission="delete",
        user_id=user.id,
        locale=locale,
    )

    await events.delete_event(event_id)
    await _increment_events_list_version()
    return {"ok": True}


@router.get(
    "/{event_id}",
    response_model=schemas.EventOut,
    dependencies=[Depends(_document_event_detail_lang)],
)
@_fresh_private_event_endpoint
@inject
async def get_event(
    event_id: uuid.UUID | int,
    request: Request,
    response: Response,
    # Detail may repair legacy QR material, so it must use the primary UoW.
    events: FromDishka[EventService],
    # File authorization is revocation-sensitive: the primary database again.
    db: FromDishka[AsyncDatabaseSession],
    user: models.User = Depends(get_current_user_from_dishka),
    checker: PermissionChecker = Depends(get_permission_checker),
    if_none_match: str | None = Header(default=None),
) -> schemas.EventOut | Response | Any:
    _validate_id_type(event_id, request)
    locale = resolve_locale(request=request)

    payload = await events.get_event_detail(event_id, user.id, locale=locale)
    if not payload:
        raise_not_found("events", locale)

    files = await _event_detail_files(
        EventRepository(db), checker, event_id, user.id, locale
    )
    if files:
        payload = payload.model_copy(update={"files": files})
    return payload


@router.get(
    "/{event_id}/ticket",
    response_model=schemas.EventTicketOut,
    summary="Get My Event Ticket",
    description=(
        "Return the caller's own check-in ticket for an event they are registered "
        "for: a rotating signed QR token and a stable manual-entry code."
    ),
    responses={404: {"description": "The caller is not registered for this event"}},
    dependencies=[
        Depends(sensitive_route_limit(limit_value=settings.rate_limit_interactions))
    ],
)
@_fresh_private_event_endpoint
@inject
async def get_my_event_ticket(
    event_id: uuid.UUID,
    request: Request,
    response: Response,
    # Issuing may repair legacy QR material, so it must use the primary UoW.
    events: FromDishka[EventService],
    user: models.User = Depends(get_current_user_from_dishka),
    if_none_match: str | None = Header(default=None),
) -> schemas.EventTicketOut | Response | Any:
    locale = resolve_locale(request=request)
    ticket = await events.get_attendance_ticket(event_id, user.id)
    if ticket is None:
        raise_not_found("events", locale, exact_key="errors.events.ticket_not_found")
    return ticket


@router.delete("/file/{file_id}", response_model=dict)
@inject
async def delete_event_file(
    file_id: uuid.UUID | int,
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    user: models.User = Depends(get_current_user_from_dishka),
    checker: PermissionChecker = Depends(get_permission_checker),
) -> dict[str, bool]:
    _validate_id_type(file_id, request)
    locale = resolve_locale(request=request)
    ef = await db.get(models.EventFile, file_id)
    if not ef:
        raise_not_found("events", locale, exact_key="errors.events.file_not_found")
    assert ef is not None  # noqa: S101  # narrowing for type checkers
    file_url = str(ef.file_url)
    event = await db.get(models.Event, ef.event_id)
    # Explicitly guard against a concurrently deleted
    # parent event. Without this check `event.created_by` raises AttributeError
    # which propagated as an unhandled 500, while the file deletion still
    # proceeded — an authorization bypass.
    ensure_exists(event, "events", locale)
    assert event is not None  # noqa: S101  # narrowing for type checkers
    await _require_event_permission(
        checker,
        event_id=event.id,
        permission="edit",
        user_id=user.id,
        locale=locale,
    )
    # Delete from storage BEFORE committing the DB transaction.
    # This prevents orphaned files in storage if the DB commit fails or is
    # interrupted. Verify removal because storage backends may swallow delete
    # errors rather than raising.
    backend = _get_storage_backend()
    try:
        await backend.delete_file(file_url)
        still_exists = await backend.exists(file_url)
    except (
        OSError,
        ConnectionError,
        TimeoutError,
        ValueError,
        BotoCoreError,
        ClientError,
    ) as exc:
        logger.warning(
            "event_file_storage_delete_failed",
            error_type=type(exc).__name__,
        )
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=translate("errors.common.service_unavailable", locale=locale),
        ) from None
    if still_exists:
        logger.warning("event_file_storage_delete_incomplete")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=translate("errors.common.service_unavailable", locale=locale),
        )
    result = await db.execute(
        delete(models.EventFile).where(models.EventFile.id == file_id)
    )
    if getattr(result, "rowcount", None) == 0:
        await db.rollback()
        raise_not_found("events", locale, exact_key="errors.events.file_not_found")
    await db.commit()
    return {"ok": True}


__all__ = ["router"]
