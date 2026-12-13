import uuid
from collections.abc import Callable
from functools import lru_cache

from dishka.integrations.fastapi import FromDishka, inject
from fastapi import (
    APIRouter,
    Depends,
    Header,
    Request,
    Response,
    status,
)

import app.models as models
from app.api.deps import (
    get_current_user_from_dishka,
    get_current_user_optional_from_dishka,
)
from app.api.deps.auth import ensure_admin, get_permission_checker
from app.api.validation import ensure_exists, raise_forbidden, require_teacher_or_admin
from app.auth.rbac import PermissionChecker
from app.core.localization import resolve_locale
from app.cqrs.bus import CommandBus, QueryBus
from app.cqrs.commands.schedule import (
    CreateScheduleCommand,
    DeleteScheduleCommand,
    UpdateScheduleCommand,
)
from app.cqrs.queries import GetScheduleQuery
from app.models.enums import UserRole
from app.schemas import schemas


@lru_cache(maxsize=1)
def _get_vary_helper() -> Callable[[Response, str], None]:
    from app.core.middleware.response_hardening import _ensure_vary_header

    return _ensure_vary_header


# Teachers change a group's timetable at any time, so a browser must revalidate
# on every read; the ETag keeps an unchanged timetable a cheap 304.
_SCHEDULE_CACHE_CONTROL = "private, no-cache"


router = APIRouter(prefix="/schedule", tags=["schedule"])


def _set_schedule_cache_headers(response: Response) -> None:
    response.headers["Cache-Control"] = _SCHEDULE_CACHE_CONTROL


@router.post("", response_model=schemas.ScheduleOut)
@inject
async def add_schedule(
    data: schemas.ScheduleCreate,
    request: Request,
    command_bus: FromDishka[CommandBus],
    user: models.User = Depends(get_current_user_from_dishka),
    checker: PermissionChecker = Depends(get_permission_checker),
) -> schemas.ScheduleOut:
    locale = resolve_locale(request=request, user=user)
    require_teacher_or_admin(user, locale)
    if user.role == UserRole.ADMIN:
        await ensure_admin(checker, user, request)

    from app.api.validation import raise_conflict
    from app.core.exceptions.domain import BusinessRuleViolation

    try:
        command = CreateScheduleCommand(data=data, locale=locale, actor_id=user.id)
        result = await command_bus.execute(command)
    except BusinessRuleViolation:
        # Map domain exception to localized API conflict error without leaking str(e).
        raise_conflict("errors.schedule.conflict", locale)

    return schemas.ScheduleOut.model_validate(result)


@router.get("/{id}", response_model=list[schemas.ScheduleOut])
@inject
async def get_schedule(
    id: uuid.UUID,
    request: Request,
    response: Response,
    query_bus: FromDishka[QueryBus],
    user: models.User | None = Depends(get_current_user_optional_from_dishka),
    if_none_match: str | None = Header(default=None),
) -> list[schemas.ScheduleOut] | Response:
    locale = resolve_locale(request=request, user=user)
    _get_vary_helper()(response, "Accept-Language")
    response.headers["Content-Language"] = locale
    _set_schedule_cache_headers(response)

    query = GetScheduleQuery(
        group_id=id,
        locale=locale,
        if_none_match=if_none_match,
        # Only the staff who can change lessons need to know who created them.
        include_creator_id=user is not None
        and user.role in (UserRole.ADMIN, UserRole.TEACHER),
    )
    result = await query_bus.execute(query)

    if result.not_modified:
        cached_response = Response(status_code=status.HTTP_304_NOT_MODIFIED)
        cached_response.headers["ETag"] = result.etag
        cached_response.headers["Content-Language"] = locale
        _get_vary_helper()(cached_response, "Accept-Language")
        _set_schedule_cache_headers(cached_response)
        return cached_response

    if result.etag:
        response.headers["ETag"] = result.etag

    from typing import cast

    return cast(list[schemas.ScheduleOut], result.payload)


@router.patch(
    "/{id}",
    response_model=schemas.ScheduleOut,
    responses={
        409: {
            "description": "The schedule update conflicts with an existing event; detail is localized.",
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
                        },
                    }
                }
            },
        }
    },
)
@inject
async def update_schedule(
    id: uuid.UUID,
    data: schemas.ScheduleUpdate,
    request: Request,
    command_bus: FromDishka[CommandBus],
    user: models.User = Depends(get_current_user_from_dishka),
    checker: PermissionChecker = Depends(get_permission_checker),
) -> schemas.ScheduleOut:
    locale = resolve_locale(request=request, user=user)
    require_teacher_or_admin(user, locale)
    if user.role == UserRole.ADMIN:
        await ensure_admin(checker, user, request)

    from app.api.validation import raise_conflict, raise_http_error
    from app.core.exceptions.domain import BusinessRuleViolation
    from app.services.schedule_service import InvalidScheduleTimeRangeError

    try:
        command = UpdateScheduleCommand(
            schedule_id=id,
            data=data,
            actor_id=user.id,
            actor_role=UserRole(user.role) if user.role else UserRole.STUDENT,
        )
        updated = await command_bus.execute(command)
    except InvalidScheduleTimeRangeError:
        raise_http_error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "errors.schedule.invalid_time_range",
            locale,
        )
    except BusinessRuleViolation:
        raise_conflict("errors.schedule.conflict", locale)
    except PermissionError:
        # SEC-BE-01: teacher tried to update another teacher's schedule
        raise_forbidden(locale)
    except ValueError:
        ensure_exists(None, "schedule", locale)  # Will raise 404

    return schemas.ScheduleOut.model_validate(updated)


@router.delete("/{id}", response_model=dict)
@inject
async def delete_schedule(
    id: uuid.UUID,
    request: Request,
    command_bus: FromDishka[CommandBus],
    user: models.User = Depends(get_current_user_from_dishka),
    checker: PermissionChecker = Depends(get_permission_checker),
) -> dict[str, bool]:
    locale = resolve_locale(request=request, user=user)
    require_teacher_or_admin(user, locale)
    if user.role == UserRole.ADMIN:
        await ensure_admin(checker, user, request)

    try:
        command = DeleteScheduleCommand(
            schedule_id=id,
            actor_id=user.id,
            actor_role=UserRole(user.role) if user.role else UserRole.STUDENT,
        )
        deleted = await command_bus.execute(command)
    except PermissionError:
        raise_forbidden(locale)
    if not deleted:
        ensure_exists(None, "schedule", locale)

    return {"ok": True}


__all__ = ["router"]
