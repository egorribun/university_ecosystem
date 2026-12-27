from __future__ import annotations

import base64
import hashlib
import hmac
import json
import math
from datetime import UTC, datetime
from typing import Annotated, Any
from uuid import UUID

from dishka import FromComponent
from dishka.integrations.fastapi import FromDishka, inject
from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    File,
    HTTPException,
    Query,
    Request,
    UploadFile,
)
from fastapi.responses import Response

import app.models as models
from app.api import deps
from app.api.auth.password_rejection import (
    coded_password_rejection,
    password_rejected_detail,
)
from app.api.deps import (
    get_current_admin_user_from_dishka,
    get_current_user_full,
    require_fresh_mfa,
)
from app.api.deps.auth import get_permission_checker
from app.api.openapi_responses import (
    CSRF_REJECTED,
    RATE_LIMITED,
    UNAUTHENTICATED,
    combine,
)
from app.api.validation import raise_http_error, raise_validation_error
from app.auth.mfa import count_remaining_recovery_codes
from app.auth.rbac import PermissionChecker, SpiceDBUnavailableError
from app.auth.relationships import sync_group_participant
from app.auth.security import PasswordPolicyError
from app.core.config import settings
from app.core.di.read_replica import READ_COMPONENT
from app.core.localization import resolve_locale
from app.core.logging import get_logger
from app.core.protocols import AsyncDatabaseSession
from app.core.ratelimit import sensitive_route_limit
from app.models.enums import UserRole
from app.schemas import schemas
from app.schemas.dtos import UserAuthDTO, UserDTO
from app.schemas.mappers.user_mapper import map_user_orm_to_dict
from app.services.audit_service import AuditService
from app.services.auth.email_change import confirm_email_change_locked
from app.services.auth_service import AuthService
from app.services.data_access import (
    batch_log_data_access,
    log_data_access,
)
from app.services.file_scanner import scan_for_malware
from app.services.group_service import GroupService
from app.services.notifications import create_notifications_for_users
from app.services.user.admin_creation import create_admin_user
from app.services.user.compliance_service import UserComplianceService
from app.services.user.media_service import UserMediaService
from app.services.user.profile_service import UserProfileService

# Export for test compatibility
__all__ = ["create_notifications_for_users"]

logger = get_logger(__name__)

router = APIRouter()
password_router = APIRouter(prefix="/password", tags=["password"])
users_router = APIRouter(prefix="/users", tags=["users"])
groups_router = APIRouter(prefix="/groups", tags=["groups"])

PROFILE_CACHE_HEADER = "x-profile-cache-envelope"


def _enforce_profile_cache_integrity(request: Request) -> None:
    raw_envelope = request.headers.get(PROFILE_CACHE_HEADER)
    if not raw_envelope:
        # Authentication has already resolved the active server session; a
        # missing client cache envelope is therefore a normal cache miss.
        return

    locale = resolve_locale(request=request)
    session = getattr(request.state, "active_session", None)

    # Extract and validate signing_key before use.
    # The original code used str(getattr(session, "signing_key", "")) inside
    # hmac.new(), which silently coerces None→"None" or empty string→"" — both
    # produce a trivially guessable HMAC key. Guard here explicitly so mypy and
    # runtime both agree the key is a non-empty str before it reaches the HMAC call.
    signing_key: str | None = getattr(session, "signing_key", None)
    if not signing_key:
        raise_validation_error("errors.sessions.signing_key_missing", locale)

    # Bound header size before parsing to prevent memory amplification.
    # json.loads on a 10 MB header allocates ~30 MB (Python JSON ~3x overhead) and
    # then runs HMAC over the whole payload — DoS at 50 concurrent requests.
    # 8 KiB is more than enough for any valid profile cache envelope.
    _MAX_ENVELOPE_BYTES = 8_192
    raw_bytes = raw_envelope.encode("utf-8")
    if len(raw_bytes) > _MAX_ENVELOPE_BYTES:
        raise_validation_error("errors.profile_cache.invalid_envelope", locale)

    try:
        candidate = json.loads(raw_bytes)
    except json.JSONDecodeError:
        raise_validation_error("errors.profile_cache.invalid_envelope", locale)

    if not isinstance(candidate, dict):
        raise_validation_error("errors.profile_cache.invalid_envelope", locale)

    signature = candidate.get("signature")
    if not isinstance(signature, str) or not signature:
        raise_validation_error("errors.profile_cache.invalid_signature", locale)

    payload = {
        "version": candidate.get("version"),
        "expiresAt": candidate.get("expiresAt"),
        "data": candidate.get("data"),
    }

    if (
        payload["version"] is None
        or payload["expiresAt"] is None
        or payload["data"] is None
    ):
        raise_validation_error("errors.profile_cache.invalid_envelope", locale)

    payload_json = json.dumps(payload, separators=(",", ":"))
    digest = hmac.new(
        signing_key.encode(),
        payload_json.encode(),
        hashlib.sha256,
    ).digest()
    expected_signature = base64.b64encode(digest).decode("ascii")

    # A JSON string may hold any code point, lone surrogates included.
    if not hmac.compare_digest(
        signature.encode(errors="surrogatepass"), expected_signature.encode()
    ):
        raise_validation_error("errors.profile_cache.invalid_signature", locale)

    # Validate temporal bounds after HMAC so forged cache hints still fail
    # integrity checks. Expired hints are ignored; the server session and DB
    # remain authoritative for the returned profile.
    try:
        val = payload["expiresAt"]
        if isinstance(val, bool):
            raise ValueError
        if isinstance(val, (int, float)):
            if not math.isfinite(val):
                raise ValueError
            expires_at = datetime.fromtimestamp(val / 1000.0, UTC)
        else:
            expires_at = datetime.fromisoformat(str(val))
            if expires_at.tzinfo is None:
                expires_at = expires_at.replace(tzinfo=UTC)

        if datetime.now(UTC) > expires_at:
            # An expired signed envelope is a cache miss; its data is never read.
            return
    except (ValueError, TypeError, OSError, OverflowError):
        raise_validation_error("errors.profile_cache.invalid_expires_at", locale)


@password_router.post(
    "/forgot",
    dependencies=[Depends(sensitive_route_limit())],
)
@inject
async def forgot_password(
    payload: schemas.ForgotPasswordIn,
    request: Request,
    bg: BackgroundTasks,
    auth_service: FromDishka[AuthService],
) -> dict[str, bool]:
    await auth_service.initiate_password_reset(payload.email, request, bg)
    return {"ok": True}


@password_router.post(
    "/reset",
    dependencies=[Depends(sensitive_route_limit())],
)
@inject
async def reset_password(
    payload: schemas.ResetPasswordIn,
    request: Request,
    auth_service: FromDishka[AuthService],
) -> dict[str, bool]:
    try:
        await auth_service.perform_password_reset(
            payload.token, payload.password, request
        )
    except HTTPException as exc:
        # A rejected new password names its field and rule for the form.
        if (coded := coded_password_rejection(exc)) is None:
            raise
        raise coded from exc
    return {"ok": True}


@users_router.get(
    "/me", response_model=schemas.UserOut, summary="Me", responses=UNAUTHENTICATED
)
@inject
async def me(
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    service: FromDishka[UserProfileService],
    user: models.User = Depends(get_current_user_full),
) -> schemas.UserOut:
    _enforce_profile_cache_integrity(request)
    pending_email = await service.get_pending_email(user.id)
    # ``recovery_codes`` is ``noload``; one COUNT reports the unused codes.
    recovery_codes_left = await count_remaining_recovery_codes(db, user=user)
    await log_data_access(
        db,
        actor_user_id=user.id,
        subject_user_id=user.id,
        resource_type="profile",
        resource_id=str(user.id),
        action="read",
        request=request,
    )
    response_data = map_user_orm_to_dict(user)
    response_data["pending_email"] = pending_email
    response_data["recovery_codes_left"] = recovery_codes_left
    return schemas.UserOut.model_validate(response_data)


async def _own_profile_out(
    db: AsyncDatabaseSession, user: UserAuthDTO, profile: object
) -> schemas.UserOut:
    """The caller's own profile with the real count of unused recovery codes.

    ``recovery_codes`` is ``noload`` and the profile DTOs carry no codes, so one
    COUNT fills the field. Admin endpoints keep 0 and never disclose another
    user's count.
    """
    out = schemas.UserOut.model_validate(profile)
    remaining = await count_remaining_recovery_codes(db, user=user)
    return out.model_copy(update={"recovery_codes_left": remaining})


@users_router.put(
    "/me",
    response_model=schemas.UserOut,
    summary="Update Me",
    dependencies=[Depends(sensitive_route_limit())],
)
@inject
async def update_me(
    data: schemas.UserProfileUpdate,
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    service: FromDishka[UserProfileService],
    user: UserAuthDTO = Depends(deps.get_current_user_auth_dto),
) -> schemas.UserOut:
    user_dto = await service.update_user_profile(user, data, request)
    return await _own_profile_out(db, user, user_dto)


@users_router.post(
    "/me/email",
    response_model=schemas.UserOut,
    dependencies=[Depends(sensitive_route_limit())],
    summary="Change Email",
)
@inject
async def change_email(
    payload: schemas.UserEmailChangeIn,
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    bg: BackgroundTasks,
    auth_service: FromDishka[AuthService],
    _: None = Depends(require_fresh_mfa),
    user: UserAuthDTO = Depends(deps.get_current_user_auth_dto),
) -> schemas.UserOut:
    user_dto = await auth_service.initiate_email_change(user, payload, request, bg)
    return await _own_profile_out(db, user, user_dto)


@users_router.post(
    "/me/email/confirm",
    response_model=schemas.UserOut,
    dependencies=[Depends(sensitive_route_limit())],
    summary="Confirm Email Change",
)
@inject
async def verify_email_change(
    payload: schemas.UserEmailConfirmIn,
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    auth_service: FromDishka[AuthService],
    user: UserAuthDTO = Depends(deps.get_current_user_auth_dto),
) -> schemas.UserOut:
    user_dto = await confirm_email_change_locked(
        auth_service, user, payload.token, request
    )
    return await _own_profile_out(db, user, user_dto)


@users_router.post(
    "/me/password",
    response_model=schemas.PasswordChangeOut,
    dependencies=[Depends(sensitive_route_limit())],
)
@inject
async def change_password(
    payload: schemas.UserPasswordChangeIn,
    request: Request,
    auth_service: FromDishka[AuthService],
    _: None = Depends(require_fresh_mfa),
    user: UserAuthDTO = Depends(deps.get_current_user_auth_dto),
) -> schemas.PasswordChangeOut:
    try:
        ok, revoked = await auth_service.change_password(user, payload, request)
    except HTTPException as exc:
        # A rejected new password names its field and rule for the form.
        if (coded := coded_password_rejection(exc)) is None:
            raise
        raise coded from exc
    return schemas.PasswordChangeOut(ok=ok, revoked_sessions=revoked)


@users_router.post(
    "/me/export",
    deprecated=True,
    response_model=schemas.DataExportOut,
    dependencies=[Depends(sensitive_route_limit())],
    responses=combine(
        UNAUTHENTICATED,
        CSRF_REJECTED,
        {403: {"description": "The request has no active session for MFA step-up"}},
        {428: {"description": "A fresh MFA verification is required first"}},
        RATE_LIMITED,
    ),
)
@inject
async def export_current_user_data(
    request: Request,
    service: FromDishka[UserComplianceService],
    _: None = Depends(require_fresh_mfa),
    user: UserAuthDTO = Depends(deps.get_current_user_auth_dto),
) -> schemas.DataExportOut:
    return await service.export_user_data(user, request)


@users_router.post(
    "/me/delete",
    deprecated=True,
    response_model=schemas.DataDeletionOut,
    dependencies=[Depends(sensitive_route_limit())],
)
@inject
async def delete_current_user_account(
    payload: schemas.DataDeletionRequest,
    request: Request,
    service: FromDishka[UserComplianceService],
    _: None = Depends(require_fresh_mfa),
    user: UserAuthDTO = Depends(deps.get_current_user_auth_dto),
) -> schemas.DataDeletionOut:
    return await service.delete_user_data(user, request, confirm=payload.confirm)


@users_router.post(
    "/me/avatar",
    response_model=schemas.UserOut,
    dependencies=[
        Depends(sensitive_route_limit(limit_value=settings.rate_limit_users_avatar))
    ],
)
@inject
async def upload_avatar(
    file: UploadFile = File(...),
    *,
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    user: UserAuthDTO = Depends(deps.get_current_user_auth_dto),
    service: FromDishka[UserMediaService],
) -> schemas.UserOut:
    locale = resolve_locale(request=request, user=user)
    await scan_for_malware(file, locale=locale, size_bytes=file.size)
    user_dto = await service.upload_avatar(user, file)
    return await _own_profile_out(db, user, user_dto)


@users_router.post(
    "/me/cover",
    deprecated=True,
    response_model=schemas.UserOut,
    dependencies=[
        Depends(sensitive_route_limit(limit_value=settings.rate_limit_users_avatar))
    ],
)
@inject
async def upload_cover(
    file: UploadFile = File(...),
    *,
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    user: UserAuthDTO = Depends(deps.get_current_user_auth_dto),
    service: FromDishka[UserMediaService],
) -> schemas.UserOut:
    locale = resolve_locale(request=request, user=user)
    await scan_for_malware(file, locale=locale, size_bytes=file.size)
    user_dto = await service.upload_cover(user, file)
    return await _own_profile_out(db, user, user_dto)


@users_router.delete(
    "/me/avatar",
    response_model=schemas.UserOut,
    dependencies=[
        Depends(sensitive_route_limit(limit_value=settings.rate_limit_users_avatar))
    ],
    responses=combine(UNAUTHENTICATED, CSRF_REJECTED, RATE_LIMITED),
)
@inject
async def delete_avatar(
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    service: FromDishka[UserMediaService],
    user: UserAuthDTO = Depends(deps.get_current_user_auth_dto),
) -> schemas.UserOut:
    user_dto = await service.delete_avatar(user)
    return await _own_profile_out(db, user, user_dto)


@users_router.delete(
    "/me/cover",
    deprecated=True,
    response_model=schemas.UserOut,
    dependencies=[
        Depends(sensitive_route_limit(limit_value=settings.rate_limit_users_avatar))
    ],
    responses=combine(UNAUTHENTICATED, CSRF_REJECTED, RATE_LIMITED),
)
@inject
async def delete_cover(
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    service: FromDishka[UserMediaService],
    user: UserAuthDTO = Depends(deps.get_current_user_auth_dto),
) -> schemas.UserOut:
    user_dto = await service.delete_cover(user)
    return await _own_profile_out(db, user, user_dto)


@users_router.post("", response_model=schemas.UserOut)
@inject
async def create_user(
    data: schemas.UserCreate,
    request: Request,
    service: FromDishka[UserComplianceService],
    user: models.User = Depends(get_current_admin_user_from_dishka),
    # After the admin gate, so a non-admin sees 403 rather than a step-up prompt.
    _: None = Depends(require_fresh_mfa),
) -> schemas.UserOut:
    try:
        user_dto = await create_admin_user(
            service.uow, service.audit, data, request, user
        )
    except PasswordPolicyError as exc:
        raise HTTPException(
            status_code=400, detail=password_rejected_detail(str(exc), exc)
        ) from exc
    except ValueError as exc:
        locale = resolve_locale(request=request, user=user)
        logger.debug("Admin create_user validation failed: %s", exc)
        raise_http_error(400, "errors.common.bad_request", locale)
    # Best-effort SpiceDB group sync after the create commit.
    await sync_group_participant(user_dto.id, None, data.group_id)
    return schemas.UserOut.model_validate(user_dto)


async def _is_spicedb_admin(checker: PermissionChecker, user: UserDTO) -> bool | None:
    """SpiceDB admin decision for ``user``; ``None`` when SpiceDB is unreachable.

    Callers treat ``None`` as not-admin for admin-only fields (fail closed).
    """
    if user.role != UserRole.ADMIN:
        return False
    try:
        return await checker.check_admin(str(user.id), user=user)
    except SpiceDBUnavailableError:
        return None


@users_router.get(
    "",
    response_model=list[schemas.UserPublicOut | schemas.UserOut],
    summary="Search Users",
)
@inject
async def get_users(
    request: Request,
    bg: BackgroundTasks,
    service: FromDishka[UserProfileService],
    db: FromDishka[AsyncDatabaseSession],
    checker: Annotated[PermissionChecker, Depends(get_permission_checker)],
    filters: schemas.UserSearchFilter = Depends(),
    current_user: UserDTO = Depends(deps.get_current_user_dto),
) -> list[schemas.UserPublicOut | schemas.UserOut]:
    """
    Search for users.
    Admins see full profiles (UserOut), others see only public info (UserPublicOut).
    Full profiles require the SpiceDB admin permission as well as the role column;
    an unreachable authorization service degrades to the public view.
    """
    is_admin = await _is_spicedb_admin(checker, current_user)
    users = await service.get_users(
        request,
        current_user,
        filters=filters,
        is_admin=is_admin,
    )

    # Log data access for each fetched user
    log_entries = [
        {
            "actor_user_id": current_user.id,
            "subject_user_id": item.id,
            "resource_type": "profile",
            "resource_id": str(item.id),
            "action": "read",
        }
        for item in users
    ]
    bg.add_task(batch_log_data_access, db, entries=log_entries, request=request)

    if not is_admin:
        # Force strict serialization to public schema for non-admins
        return [
            schemas.UserPublicOut.model_validate(u, from_attributes=True) for u in users
        ]

    # Admins get full objects
    return [schemas.UserOut.model_validate(u) for u in users]


@users_router.get(
    "/audit/export",
    deprecated=True,
    # Rate-limit this endpoint — it triggers a
    # potentially large DB query and CPU-intensive CSV serialization per call.
    # A compromised admin token could otherwise hammer this indefinitely.
    dependencies=[Depends(sensitive_route_limit())],
    response_model=None,
)
@inject
async def export_access_audit(
    request: Request,
    db: Annotated[AsyncDatabaseSession, FromComponent(READ_COMPONENT)],
    audit: FromDishka[AuditService],
    start_at: datetime | None = Query(None),
    end_at: datetime | None = Query(None),
    user: models.User = Depends(get_current_admin_user_from_dishka),
) -> Response:
    from datetime import timedelta

    from fastapi import HTTPException

    # Keep the SQL query bounded even when the caller omits one or both dates.
    # Naive timestamps follow the export service's existing UTC interpretation.
    try:
        if start_at is not None:
            start_at = (
                start_at.replace(tzinfo=UTC)
                if start_at.tzinfo is None
                else start_at.astimezone(UTC)
            )
        if end_at is not None:
            end_at = (
                end_at.replace(tzinfo=UTC)
                if end_at.tzinfo is None
                else end_at.astimezone(UTC)
            )

        if start_at is None:
            if end_at is None:
                end_at = datetime.now(UTC)
            start_at = end_at - timedelta(days=31)
        elif end_at is None:
            end_at = start_at + timedelta(days=31)
    except OverflowError as exc:
        raise HTTPException(
            status_code=400,
            detail={
                "error": "invalid_date_range",
                "message": "Date range is outside supported datetime bounds",
            },
        ) from exc

    # Prevent multi-year queries from overloading the reader replica.
    if (end_at - start_at) > timedelta(days=31):
        raise HTTPException(
            status_code=400,
            detail={
                "error": "date_range_too_large",
                "message": "Date range must not exceed 31 days",
            },
        )

    from fastapi.responses import StreamingResponse

    from app.services.data_access import export_access_logs_stream

    audit.log("users.audit.export", request, user_id=user.id)

    return StreamingResponse(
        export_access_logs_stream(
            db,
            start_at=start_at,
            end_at=end_at,
            actor_user_id=None,
            subject_user_id=None,
        ),
        media_type="text/csv",
        headers={"Content-Disposition": "attachment; filename=access_audit.csv"},
    )


@users_router.patch("/{user_id}", response_model=schemas.UserOut)
@inject
async def update_user_admin(
    user_id: UUID,
    data: schemas.UserAdminUpdate,
    request: Request,
    service: FromDishka[UserProfileService],
    user: models.User = Depends(get_current_admin_user_from_dishka),
    _: None = Depends(require_fresh_mfa),
) -> schemas.UserOut:
    user_dto = await service.admin_update_user(user_id, data, request, user)
    return schemas.UserOut.model_validate(user_dto)


@users_router.delete("/{user_id}", response_model=dict)
@inject
async def delete_user_admin(
    user_id: UUID,
    request: Request,
    service: FromDishka[UserComplianceService],
    user: models.User = Depends(get_current_admin_user_from_dishka),
    _: None = Depends(require_fresh_mfa),
) -> dict[str, Any]:
    return await service.admin_delete_user(user_id, request, user)


@groups_router.get("", response_model=list[schemas.GroupOut], responses=RATE_LIMITED)
@inject
async def get_groups(service: FromDishka[GroupService]) -> list[schemas.GroupOut]:
    groups = await service.get_groups()
    return [schemas.GroupOut.model_validate(g) for g in groups]


router.include_router(users_router)

router.include_router(password_router)
router.include_router(groups_router)
