import uuid
from collections.abc import Callable
from functools import lru_cache
from typing import NoReturn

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
from app.api.deps.auth import (
    ensure_admin,
    get_current_admin_user_from_dishka,
    get_permission_checker,
)
from app.api.openapi_responses import (
    ADMIN_FORBIDDEN,
    CSRF_REJECTED,
    RATE_LIMITED,
    UNAUTHENTICATED,
    combine,
)
from app.api.validation import (
    ensure_exists,
    raise_forbidden,
    raise_http_error,
    require_teacher_or_admin,
)
from app.auth.rbac import PermissionChecker, SpiceDBUnavailableError
from app.core.localization import resolve_locale, translate_lesson_type
from app.core.protocols import AsyncDatabaseSession
from app.core.ratelimit import sensitive_route_limit
from app.cqrs.bus import CommandBus, QueryBus
from app.cqrs.commands.schedule import (
    CreateScheduleCommand,
    DeleteScheduleCommand,
    UpdateScheduleCommand,
)
from app.cqrs.queries import GetScheduleQuery
from app.models.enums import UserRole
from app.schemas import schemas
from app.services.audit_service import AuditService
from app.services.schedule_teacher_links import (
    InvalidTeacherAccountError,
    link_teacher_name,
    list_own_lessons,
    list_teacher_accounts,
    list_unlinked_teachers,
)


@lru_cache(maxsize=1)
def _get_vary_helper() -> Callable[..., None]:
    from app.api.deps.etag import _ensure_vary_headers

    return _ensure_vary_headers


_SCHEDULE_VARY_HEADERS = ("Accept-Language", "Cookie", "Authorization")


# Teachers change a group's timetable at any time, so a browser must revalidate
# on every read; the ETag keeps an unchanged timetable a cheap 304.
_SCHEDULE_CACHE_CONTROL = "private, no-cache"


router = APIRouter(prefix="/schedule", tags=["schedule"])


def _reject_teacher_account(locale: str) -> NoReturn:
    raise_http_error(
        status.HTTP_422_UNPROCESSABLE_CONTENT,
        "errors.schedule.teacher_account",
        locale,
    )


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
        command = CreateScheduleCommand(
            data=data,
            locale=locale,
            actor_id=user.id,
            actor_role=UserRole(user.role),
            actor_tenant_id=user.tenant_id,
        )
        result = await command_bus.execute(command)
    except PermissionError:
        raise_forbidden(locale)
    except InvalidTeacherAccountError:
        _reject_teacher_account(locale)
    except BusinessRuleViolation:
        # Map domain exception to localized API conflict error without leaking str(e).
        raise_conflict("errors.schedule.conflict", locale)

    return schemas.ScheduleOut.model_validate(result)


# The static paths stay above "/{id}", which would otherwise take them.
@router.get(
    "/mine",
    response_model=list[schemas.MyScheduleOut],
    responses=UNAUTHENTICATED,
)
@inject
async def get_my_lessons(
    request: Request,
    response: Response,
    db: FromDishka[AsyncDatabaseSession],
    user: models.User = Depends(get_current_user_from_dishka),
) -> list[schemas.MyScheduleOut]:
    """The lessons linked to the signed-in teacher; empty for anyone else."""
    locale = resolve_locale(request=request, user=user)
    response.headers["Cache-Control"] = "private, no-store"
    return [
        schemas.MyScheduleOut.model_validate(
            {
                **schemas.ScheduleOut.model_validate(lesson).model_dump(),
                "lesson_type_display": translate_lesson_type(
                    lesson.lesson_type, locale=locale
                ),
                "group_name": group_name,
            }
        )
        for lesson, group_name in await list_own_lessons(db, user)
    ]


@router.get(
    "/teacher-accounts",
    response_model=list[schemas.TeacherAccountOut],
    responses=combine(UNAUTHENTICATED, ADMIN_FORBIDDEN),
)
@inject
async def get_teacher_accounts(
    request: Request,
    response: Response,
    db: FromDishka[AsyncDatabaseSession],
    user: models.User = Depends(get_current_user_from_dishka),
    checker: PermissionChecker = Depends(get_permission_checker),
) -> list[schemas.TeacherAccountOut]:
    """The accounts the caller may set on a lesson.

    An administrator gets every active teacher, a teacher only themselves.
    """
    locale = resolve_locale(request=request, user=user)
    require_teacher_or_admin(user, locale)
    if user.role == UserRole.ADMIN:
        await ensure_admin(checker, user, request)
    response.headers["Cache-Control"] = "private, no-store"
    accounts = await list_teacher_accounts(
        db,
        tenant_id=user.tenant_id,
        only=None if user.role == UserRole.ADMIN else user.id,
    )
    return [
        schemas.TeacherAccountOut(id=account_id, full_name=name, email=email)
        for account_id, name, email in accounts
    ]


@router.get(
    "/unlinked-teachers",
    response_model=list[schemas.UnlinkedTeacherOut],
    responses=combine(UNAUTHENTICATED, ADMIN_FORBIDDEN),
)
@inject
async def get_unlinked_teachers(
    response: Response,
    db: FromDishka[AsyncDatabaseSession],
    _: models.User = Depends(get_current_admin_user_from_dishka),
) -> list[schemas.UnlinkedTeacherOut]:
    """Teacher names of lessons that no account is linked to."""
    response.headers["Cache-Control"] = "private, no-store"
    return [
        schemas.UnlinkedTeacherOut(teacher=name, lessons=lessons, groups=groups)
        for name, lessons, groups in await list_unlinked_teachers(db)
    ]


@router.post(
    "/teacher-links",
    response_model=schemas.TeacherLinkOut,
    dependencies=[Depends(sensitive_route_limit())],
    responses=combine(UNAUTHENTICATED, ADMIN_FORBIDDEN, CSRF_REJECTED, RATE_LIMITED),
)
@inject
async def add_teacher_link(
    data: schemas.TeacherLinkCreate,
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    audit: FromDishka[AuditService],
    user: models.User = Depends(get_current_admin_user_from_dishka),
) -> schemas.TeacherLinkOut:
    """Link every unlinked lesson that carries a teacher name to one account."""
    locale = resolve_locale(request=request, user=user)
    actor_id, tenant_id = user.id, user.tenant_id
    try:
        linked = await link_teacher_name(
            db,
            data.teacher,
            data.teacher_id,
            tenant_id=tenant_id,
            actor_id=actor_id,
        )
    except InvalidTeacherAccountError:
        _reject_teacher_account(locale)
    await db.commit()
    audit.log(
        "schedule.teacher_linked",
        request,
        user_id=actor_id,
        teacher_id=str(data.teacher_id),
        lessons=linked,
    )
    return schemas.TeacherLinkOut(linked=linked)


async def _can_see_schedule_creators(
    user: models.User | None, checker: PermissionChecker
) -> bool:
    if user is None:
        return False
    if user.role == UserRole.TEACHER:
        return True
    if user.role == UserRole.ADMIN:
        try:
            return await checker.check_admin(str(user.id), user=user)
        except SpiceDBUnavailableError:
            return False
    return False


@router.get("/{id}", response_model=list[schemas.ScheduleOut])
@inject
async def get_schedule(
    id: uuid.UUID,
    request: Request,
    response: Response,
    query_bus: FromDishka[QueryBus],
    user: models.User | None = Depends(get_current_user_optional_from_dishka),
    if_none_match: str | None = Header(default=None),
    checker: PermissionChecker = Depends(get_permission_checker),
) -> list[schemas.ScheduleOut] | Response:
    locale = resolve_locale(request=request, user=user)
    _get_vary_helper()(response, *_SCHEDULE_VARY_HEADERS)
    response.headers["Content-Language"] = locale
    _set_schedule_cache_headers(response)

    query = GetScheduleQuery(
        group_id=id,
        locale=locale,
        if_none_match=if_none_match,
        # Only teachers and SpiceDB-verified admins see who created lessons.
        include_creator_id=await _can_see_schedule_creators(user, checker),
    )
    result = await query_bus.execute(query)

    if result.not_modified:
        cached_response = Response(status_code=status.HTTP_304_NOT_MODIFIED)
        cached_response.headers["ETag"] = result.etag
        cached_response.headers["Content-Language"] = locale
        _get_vary_helper()(cached_response, *_SCHEDULE_VARY_HEADERS)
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

    from app.api.validation import raise_conflict
    from app.core.exceptions.domain import BusinessRuleViolation
    from app.services.schedule_service import InvalidScheduleTimeRangeError

    try:
        command = UpdateScheduleCommand(
            schedule_id=id,
            data=data,
            actor_id=user.id,
            actor_role=UserRole(user.role) if user.role else UserRole.STUDENT,
            actor_tenant_id=user.tenant_id,
        )
        updated = await command_bus.execute(command)
    except InvalidTeacherAccountError:
        _reject_teacher_account(locale)
    except InvalidScheduleTimeRangeError:
        raise_http_error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "errors.schedule.invalid_time_range",
            locale,
        )
    except BusinessRuleViolation:
        raise_conflict("errors.schedule.conflict", locale)
    except PermissionError:
        # Teacher tried to update another teacher's schedule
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
