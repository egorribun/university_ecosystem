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
    status,
)

import app.models as models
from app.api.deps import (
    get_current_admin_user_from_dishka,
)
from app.api.deps.etag import cached_endpoint
from app.api.openapi_responses import ADMIN_FORBIDDEN, UNAUTHENTICATED, combine
from app.api.utils import save_upload
from app.api.validation import raise_http_error, raise_not_found
from app.core.cache_versioning import (
    STORIES_GENERATION_TTL_SECONDS,
    StoriesVersionResolver,
)
from app.core.config import settings
from app.core.di.read_replica import READ_COMPONENT
from app.core.localization import (
    resolve_locale,
)
from app.core.logging import get_logger
from app.core.ratelimit import sensitive_route_limit
from app.deps.cache import get_cache
from app.schemas import schemas
from app.services.file_scanner import scan_for_malware
from app.services.story_service import (
    InvalidStoryPeriod,
    StoryCoverNotUploaded,
    StoryService,
)
from app.utils.files import (
    delete_static_file,
    make_quarantine_handler,
    validate_image_upload,
)

logger = get_logger(__name__)

router = APIRouter(prefix="/stories", tags=["stories"])

_STORIES_LIST_CACHE_KEY = "stories:list"
_ADMIN_LIST_RESPONSES = combine(UNAUTHENTICATED, ADMIN_FORBIDDEN)


stories_version_resolver = StoriesVersionResolver()


@router.get("", response_model=list[schemas.StoryOut])
@cached_endpoint(
    version_resolver=stories_version_resolver,
    cache_prefix="ue:stories:list",
    cache_control="public, max-age=180",
    respect_request_cache_control=True,
    max_cache_ttl_seconds=STORIES_GENERATION_TTL_SECONDS,
    cache_allowed=stories_version_resolver.cache_allowed,
)
@inject
async def list_stories(
    request: Request,
    response: Response,
    service: Annotated[StoryService, FromComponent(READ_COMPONENT)],
    if_none_match: str | None = Header(default=None),
) -> list[schemas.StoryOut] | Response | Any:
    locale = resolve_locale(request=request)

    # Service returns list[StoryOut] directly
    serialized = await service.list_active_stories(locale)
    return serialized


@router.get(
    "/all",
    response_model=list[schemas.StoryOut],
    responses=_ADMIN_LIST_RESPONSES,
)
@inject
async def list_all_stories(
    request: Request,
    response: Response,
    service: FromDishka[StoryService],
    limit: int = Query(100, ge=1, le=200),
    offset: int = Query(0, ge=0, le=100_000),
    user: models.User = Depends(get_current_admin_user_from_dishka),
) -> list[schemas.StoryOut]:
    locale = resolve_locale(request=request)
    response.headers["Cache-Control"] = "private, no-store"
    return await service.list_all_stories(locale, offset=offset, limit=limit)


@router.post(
    "",
    response_model=schemas.StoryOut,
    dependencies=[
        Depends(sensitive_route_limit(limit_value=settings.rate_limit_stories))
    ],
)
@inject
async def create_story(
    data: schemas.StoryCreate,
    request: Request,
    service: FromDishka[StoryService],
    user: models.User = Depends(get_current_admin_user_from_dishka),
) -> schemas.StoryOut:
    locale = resolve_locale(request=request)
    try:
        record = await service.create_story(data, created_by=user.id)
    except InvalidStoryPeriod:
        raise_http_error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "validation.stories.expires_after_publish",
            locale,
        )
    except StoryCoverNotUploaded:
        raise_http_error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "validation.stories.cover_not_uploaded",
            locale,
        )
    # Note: Explicitly invalidating wildcard keys because the inline keys generator was removed
    cache = get_cache()
    await cache.invalidate("ue:stories:list:*", _STORIES_LIST_CACHE_KEY)
    await stories_version_resolver.increment(cache)
    return service.serialize_story(record, locale)


@router.patch(
    "/{story_id}",
    response_model=schemas.StoryOut,
    dependencies=[
        Depends(sensitive_route_limit(limit_value=settings.rate_limit_stories))
    ],
)
@inject
async def update_story(
    story_id: uuid.UUID,
    request: Request,
    service: FromDishka[StoryService],
    data: schemas.StoryUpdate | None = Body(default=None),
    user: models.User = Depends(get_current_admin_user_from_dishka),
) -> schemas.StoryOut:
    locale = resolve_locale(request=request)

    try:
        updated = await service.update_story(story_id, data or schemas.StoryUpdate())
    except InvalidStoryPeriod:
        raise_http_error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "validation.stories.expires_after_publish",
            locale,
        )
    except StoryCoverNotUploaded:
        raise_http_error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "validation.stories.cover_not_uploaded",
            locale,
        )
    except ValueError:
        raise_not_found("stories", locale)

    cache = get_cache()
    await cache.invalidate("ue:stories:list:*", _STORIES_LIST_CACHE_KEY)
    await stories_version_resolver.increment(cache)
    return service.serialize_story(updated, locale)


@router.delete(
    "/{story_id}",
    response_model=dict,
    dependencies=[
        Depends(sensitive_route_limit(limit_value=settings.rate_limit_stories))
    ],
)
@inject
async def delete_story(
    story_id: uuid.UUID,
    request: Request,
    service: FromDishka[StoryService],
    user: models.User = Depends(get_current_admin_user_from_dishka),
) -> dict[str, bool]:
    locale = resolve_locale(request=request)

    deleted = await service.delete_story(story_id)
    if not deleted:
        raise_not_found("stories", locale)

    cache = get_cache()
    await cache.invalidate("ue:stories:list:*", _STORIES_LIST_CACHE_KEY)
    await stories_version_resolver.increment(cache)
    return {"ok": True}


@router.post(
    "/upload_cover",
    dependencies=[
        Depends(sensitive_route_limit(limit_value=settings.rate_limit_upload))
    ],
)
async def upload_story_cover(
    file: UploadFile = File(...),
    *,
    request: Request,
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
            subdir="story_covers",
            prefix="stories",
        ),
    )
    if await request.is_disconnected():
        raise HTTPException(
            status_code=499,
            detail="Client disconnected",
        )
    url = await save_upload(file, "story_covers", "stories", locale=locale)
    if await request.is_disconnected():
        with anyio.CancelScope(shield=True):
            try:
                async with asyncio.timeout(10.0):
                    await delete_static_file(str(url))
            except (OSError, TimeoutError, RuntimeError):
                logger.warning("story_cover_disconnect_cleanup_failed")
        raise HTTPException(
            status_code=499,
            detail="Client disconnected",
        )
    return {"url": url}


__all__ = ["router"]
