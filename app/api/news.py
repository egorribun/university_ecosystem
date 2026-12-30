from __future__ import annotations

import asyncio
import uuid
from typing import Annotated, Any

import anyio
from dishka import FromComponent
from dishka.integrations.fastapi import FromDishka, inject
from fastapi import (
    APIRouter,
    Body,
    Depends,
    File,
    Header,
    HTTPException,
    Query,
    Request,
    Response,
    UploadFile,
)
from fastapi.exceptions import RequestValidationError
from pydantic import ValidationError
from sqlalchemy import exists, func, literal, select

import app.models as models
from app.api.deps import (
    get_current_admin_user_from_dishka,
    get_current_user_from_dishka,
    get_current_user_optional_from_dishka,
)
from app.api.deps.auth import ensure_admin, get_permission_checker
from app.api.deps.etag import cached_endpoint
from app.api.utils import save_upload
from app.api.validation import (
    raise_forbidden,
    raise_http_error,
    raise_not_found,
    raise_validation_error,
)
from app.auth.rbac import PermissionChecker
from app.core.cache_versioning import news_cache_version
from app.core.config import settings
from app.core.di.read_replica import READ_COMPONENT
from app.core.localization import (
    DEFAULT_LOCALE,
    SUPPORTED_LOCALES,
    resolve_locale,
    translate,
)
from app.core.logging import get_logger
from app.core.protocols import AsyncDatabaseSession
from app.core.ratelimit import sensitive_route_limit
from app.schemas import schemas
from app.services.file_scanner import scan_for_malware
from app.services.news_media import canonical_news_image_key
from app.services.news_service import NewsImageOwnershipError, NewsService
from app.utils import files as files_utils
from app.utils.files import make_quarantine_handler, validate_image_upload
from app.utils.pagination import (
    InvalidCursorError,
    decode_datetime_cursor,
    encode_datetime_cursor,
)

logger = get_logger(__name__)


router = APIRouter(prefix="/news", tags=["news"])

_NEWS_CACHE_CONTROL = "public, max-age=60, stale-while-revalidate=120"
_NEWS_LIST_CACHE_PREFIX = news_cache_version.prefix


def _comment_author_name(user: models.User, locale: str = "en") -> str:
    full_name: str | None = None if user.profile is None else user.profile.full_name
    if full_name and full_name.strip():
        return full_name
    return translate("news.comment.unnamed_user", locale=locale)


def _normalized_cache_locale(locale: str | None) -> str:
    """Normalize locale string for cache key purposes."""
    if locale is None:
        return DEFAULT_LOCALE
    if locale in SUPPORTED_LOCALES:
        return locale
    return DEFAULT_LOCALE


async def _get_news_list_version(cache: Any | None = None) -> str:
    return await news_cache_version.get_version(cache)


async def _increment_news_list_version(cache: Any | None = None) -> None:
    await news_cache_version.increment(cache)


@router.post(
    "",
    response_model=schemas.NewsOut,
    dependencies=[Depends(sensitive_route_limit(limit_value=settings.rate_limit_news))],
)
@inject
async def create_news(
    data: schemas.NewsCreate,
    request: Request,
    service: FromDishka[NewsService],
    user: models.User = Depends(get_current_admin_user_from_dishka),
) -> schemas.NewsOut:
    locale = resolve_locale(request=request)
    try:
        record = await service.create_news(data, locale=locale, owner_user_id=user.id)
    except NewsImageOwnershipError:
        raise_forbidden(locale)
    await _increment_news_list_version()
    serialized = service.serialize_news(record, locale)
    return serialized


@router.get(
    "",
    response_model=schemas.PaginatedNews,
    summary="List News",
    description="Get a paginated list of news articles.",
    responses={400: {"description": "Invalid pagination cursor"}},
)
@cached_endpoint(
    version_resolver=news_cache_version,
    cache_prefix=_NEWS_LIST_CACHE_PREFIX,
    cache_control=_NEWS_CACHE_CONTROL,
)
@inject
async def news_list(
    request: Request,
    response: Response,
    service: Annotated[NewsService, FromComponent(READ_COMPONENT)],
    limit: int = Query(20, ge=1, le=100, description="Number of items to return"),
    cursor: str | None = Query(None, description="Pagination cursor"),
    if_none_match: str | None = Header(default=None),
    user: models.User | None = Depends(get_current_user_optional_from_dishka),
) -> schemas.PaginatedNews | Response | Any:
    """
    Get paginated list of news articles.

    - **limit**: Items to return (1-100, default 20)
    - **cursor**: Pagination cursor for next page

    Returns news ordered by creation date (newest first).
    """
    locale = resolve_locale(request=request)
    normalized_locale = _normalized_cache_locale(locale)

    try:
        return await service.list_news(
            limit=limit,
            cursor=cursor,
            current_user_id=user.id if user else None,
            locale=normalized_locale,
        )
    except InvalidCursorError:
        raise_validation_error("errors.pagination.invalid_cursor", locale)


@router.get(
    "/{id}",
    response_model=schemas.NewsOut,
    summary="Get News Item",
    description="Get a specific news article by ID.",
)
@cached_endpoint(
    version_resolver=news_cache_version,
    cache_prefix="ue:news:item",
    cache_control=_NEWS_CACHE_CONTROL,
)
@inject
async def get_news(
    id: uuid.UUID,
    request: Request,
    response: Response,
    db: Annotated[AsyncDatabaseSession, FromComponent(READ_COMPONENT)],
    service: Annotated[NewsService, FromComponent(READ_COMPONENT)],
    if_none_match: str | None = Header(default=None),
    user: models.User | None = Depends(get_current_user_optional_from_dishka),
) -> schemas.NewsOut | Response | Any:
    """
    Get a specific news article by ID.

    - **id**: News item ID

    Returns 404 if not found.
    """
    locale = resolve_locale(request=request)

    # Subqueries for counts
    likes_sub = (
        select(func.count(models.NewsLike.id))
        .where(models.NewsLike.news_id == id)
        .scalar_subquery()
        .label("likes_count")
    )
    comments_sub = (
        select(func.count(models.NewsComment.id))
        .where(models.NewsComment.news_id == id)
        .scalar_subquery()
        .label("comments_count")
    )

    # Subquery for user like status
    current_user_id = user.id if user else None
    is_liked_sub = literal(False).label("is_liked")
    if current_user_id:
        is_liked_sub = (
            select(
                exists().where(
                    models.NewsLike.news_id == models.News.id,
                    models.NewsLike.user_id == current_user_id,
                )
            )
            .scalar_subquery()
            .label("is_liked")
        )

    stmt = select(
        models.News,
        likes_sub,
        comments_sub,
        is_liked_sub,
    ).where(models.News.id == id)

    result = await db.execute(stmt)
    row = result.first()

    if not row:
        raise_not_found("news", locale)

    news_obj, l_count, c_count, liked = row
    # Map database row to model object with extra attributes
    news_obj.likes_count = l_count or 0
    news_obj.comments_count = c_count or 0
    news_obj.is_liked = bool(liked)

    serialized = service.serialize_news(news_obj, locale)
    return serialized


@router.patch(
    "/{id}",
    response_model=schemas.NewsOut,
    dependencies=[Depends(sensitive_route_limit(limit_value=settings.rate_limit_news))],
)
@inject
async def update_news(
    id: uuid.UUID,
    request: Request,
    service: FromDishka[NewsService],
    data: schemas.NewsUpdate | None = Body(default=None),
    user: models.User = Depends(get_current_admin_user_from_dishka),
    if_match: Annotated[str | None, Header()] = None,
) -> schemas.NewsOut:
    locale = resolve_locale(request=request)

    try:
        updated = await service.update_news(
            id,
            data or schemas.NewsUpdate(),
            owner_user_id=user.id,
            if_match=if_match,
        )
    except NewsImageOwnershipError:
        raise_forbidden(locale)
    except ValueError:
        raise_not_found("news", locale)

    await _increment_news_list_version()
    interactions = await service.get_interactions(id, user.id, limit=0, offset=0)
    serialized = service.serialize_news(updated, locale)
    return serialized.model_copy(
        update={
            "likes_count": interactions.likes_count,
            "comments_count": interactions.comments_count,
            "is_liked": interactions.is_liked,
        }
    )


@router.delete(
    "/{id}",
    response_model=dict,
    dependencies=[Depends(sensitive_route_limit(limit_value=settings.rate_limit_news))],
)
@inject
async def delete_news(
    id: uuid.UUID,
    request: Request,
    service: FromDishka[NewsService],
    user: models.User = Depends(get_current_admin_user_from_dishka),
) -> dict[str, bool]:
    locale = resolve_locale(request=request)

    deleted = await service.delete_news(id)
    if not deleted:
        raise_not_found("news", locale)

    await _increment_news_list_version()
    return {"ok": True}


@router.post(
    "/{id}/like",
    dependencies=[
        Depends(sensitive_route_limit(limit_value=settings.rate_limit_interactions))
    ],
)
@inject
async def like_news(
    id: uuid.UUID,
    request: Request,
    service: FromDishka[NewsService],
    user: models.User = Depends(get_current_user_from_dishka),
) -> dict[str, bool]:
    locale = resolve_locale(request=request)
    news = await service.get_news_item(id)
    if not news:
        raise_not_found("news", locale)
    try:
        is_liked = await service.toggle_like(id, user.id)
    except LookupError:
        raise_not_found("news", locale)
    await _increment_news_list_version()
    return {"is_liked": is_liked}


@router.post(
    "/{id}/comment",
    response_model=schemas.NewsCommentOut,
    dependencies=[
        Depends(sensitive_route_limit(limit_value=settings.rate_limit_interactions))
    ],
)
@inject
async def comment_on_news(
    id: uuid.UUID,
    request: Request,
    service: FromDishka[NewsService],
    content: str = Body(..., embed=True),
    user: models.User = Depends(get_current_user_from_dishka),
) -> schemas.NewsCommentOut | dict[str, Any]:
    locale = resolve_locale(request=request)
    news = await service.get_news_item(id)
    if not news:
        raise_not_found("news", locale)
    if not content.strip():
        raise_validation_error("errors.validation.required", locale)

    try:
        content = schemas.NewsCommentCreate(content=content).content
    except ValidationError as exc:
        errors = [
            {
                "loc": ("body", *error.get("loc", ())),
                "msg": error["msg"],
                "type": error["type"],
            }
            for error in exc.errors()
        ]
        raise RequestValidationError(errors, body={"content": content}) from exc

    if not content.strip():
        raise_validation_error("errors.validation.required", locale)

    try:
        comment = await service.create_comment(id, user.id, content, locale=locale)
    except LookupError:
        raise_not_found("news", locale)
    await _increment_news_list_version()

    return {
        "id": comment.id,
        "content": comment.content,
        "user_id": comment.user_id,
        "user_name": _comment_author_name(user, locale),
        "created_at": comment.created_at,
    }


@router.get(
    "/{id}/interactions",
    response_model=schemas.NewsInteractionsOut,
    response_model_exclude_unset=True,
)
@inject
async def get_news_interact(
    id: uuid.UUID,
    request: Request,
    service: Annotated[NewsService, FromComponent(READ_COMPONENT)],
    limit: int = Query(50, ge=1, le=100),
    offset: int = Query(0, ge=0, le=10_000),
    cursor: Annotated[
        str | None,
        Query(
            min_length=1,
            max_length=128,
            description="Send 'start' to begin cursor paging, then pass next_cursor; omit for legacy offset paging.",
        ),
    ] = None,
    user: models.User | None = Depends(get_current_user_optional_from_dishka),
) -> schemas.NewsInteractionsOut:
    locale = resolve_locale(request=request)
    cursor_key = None
    if cursor is not None:
        if offset:
            raise_http_error(422, "errors.pagination.invalid_cursor", locale)
        if cursor != "start":
            decoded = decode_datetime_cursor(cursor)
            if decoded is None:
                raise_http_error(422, "errors.pagination.invalid_cursor", locale)
            try:
                cursor_key = (decoded[0], uuid.UUID(decoded[1]))
            except ValueError:
                raise_http_error(422, "errors.pagination.invalid_cursor", locale)
    news = await service.get_news_item(id)
    if not news:
        raise_not_found("news", locale)

    # Cursor paging reads one row past the page to learn whether another page exists.
    fetch_limit = limit if cursor is None else limit + 1
    unnamed_user = translate("news.comment.unnamed_user", locale=locale)
    if cursor_key is None:
        interactions = await service.get_interactions(
            id,
            user.id if user else None,
            limit=fetch_limit,
            offset=offset,
            unnamed_user=unnamed_user,
        )
    else:
        interactions = await service.get_interactions(
            id,
            user.id if user else None,
            limit=fetch_limit,
            offset=offset,
            cursor=cursor_key,
            unnamed_user=unnamed_user,
        )
    response = schemas.NewsInteractionsOut.model_validate(interactions)
    if cursor is not None:
        response.next_cursor = None
        if len(response.comments) > limit:
            del response.comments[limit:]
            last_comment = response.comments[-1]
            response.next_cursor = encode_datetime_cursor(
                last_comment.created_at, str(last_comment.id)
            )
    return response


@router.patch("/comments/{comment_id}", response_model=schemas.NewsCommentOut)
@inject
async def update_comment(
    comment_id: uuid.UUID,
    request: Request,
    data: schemas.NewsCommentUpdate,
    service: FromDishka[NewsService],
    user: models.User = Depends(get_current_user_from_dishka),
) -> schemas.NewsCommentOut | dict[str, Any]:
    locale = resolve_locale(request=request)
    if not data.content.strip():
        raise_validation_error("errors.validation.required", locale)
    try:
        comment = await service.update_comment(comment_id, user.id, data.content)
        await _increment_news_list_version()
        return {
            "id": comment.id,
            "content": comment.content,
            "user_id": comment.user_id,
            "user_name": _comment_author_name(user, locale),
            "created_at": comment.created_at,
        }
    except LookupError:
        raise_not_found("news", locale, exact_key="errors.not_found")
    except PermissionError:
        raise_forbidden(locale)


@router.delete("/comments/{comment_id}")
@inject
async def delete_comment(
    comment_id: uuid.UUID,
    request: Request,
    service: FromDishka[NewsService],
    user: models.User = Depends(get_current_user_from_dishka),
    checker: PermissionChecker = Depends(get_permission_checker),
) -> dict[str, bool]:
    locale = resolve_locale(request=request)
    try:
        try:
            await service.delete_comment(comment_id, user.id, is_admin=False)
        except PermissionError:
            # Ownership is checked before any mutation. Only the privileged
            # moderation exception needs the authoritative administrator grant.
            await ensure_admin(checker, user, request)
            await service.delete_comment(comment_id, user.id, is_admin=True)
        await _increment_news_list_version()
        return {"ok": True}
    except LookupError:
        raise_not_found("news", locale, exact_key="errors.not_found")
    except PermissionError:
        raise_forbidden(locale)


async def _cleanup_unreferenced_news_image(url: str) -> None:
    """Delete an uploaded news image only if a fresh primary query finds no row."""
    if canonical_news_image_key(url) is None:
        return
    await files_utils.cleanup_unreferenced_upload(
        url,
        reference_stmt=(
            select(models.NewsMediaAsset.id)
            .where(models.NewsMediaAsset.storage_url == url)
            .limit(1)
        ),
        check_failed_event="news_image_reference_check_failed",
        delete_failed_event="news_image_cleanup_delete_failed",
        delete_file=files_utils.delete_static_file,
    )


@router.post(
    "/upload_image",
    dependencies=[
        Depends(sensitive_route_limit(limit_value=settings.rate_limit_upload))
    ],
)
@inject
async def upload_news_image(
    file: UploadFile = File(...),
    *,
    request: Request,
    service: FromDishka[NewsService],
    user: models.User = Depends(get_current_admin_user_from_dishka),
) -> dict[str, str]:
    locale = resolve_locale(request=request)
    data = await validate_image_upload(file, locale=locale)
    await scan_for_malware(
        data,
        locale=locale,
        size_bytes=len(data),
        quarantine_payload=data,
        quarantine_handler=make_quarantine_handler(
            subdir="news_images",
            prefix="news",
        ),
    )
    if await request.is_disconnected():
        raise HTTPException(
            status_code=499,
            detail="Client disconnected",
        )
    url = await save_upload(file, "news_images", "news", locale=locale)
    try:
        await service.register_uploaded_image(url, owner_user_id=user.id)
    except NewsImageOwnershipError:
        raise_forbidden(locale)
    except (
        Exception,
        asyncio.CancelledError,
    ):  # RZ-22-01-JUSTIFIED: re-raise-after-cleanup
        # Clean up the unreferenced news image before re-raising.
        with anyio.CancelScope(shield=True):
            try:
                async with asyncio.timeout(10.0):
                    await _cleanup_unreferenced_news_image(str(url))
            except TimeoutError:
                logger.warning("news_image_cleanup_timed_out")
        raise
    return {"url": url}


__all__ = ["router"]
