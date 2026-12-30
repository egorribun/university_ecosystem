from __future__ import annotations

from typing import TYPE_CHECKING, Literal, cast
from uuid import UUID

from dishka.integrations.fastapi import FromDishka, inject
from fastapi import (
    APIRouter,
    Depends,
    HTTPException,
    Request,
    status,
)
from sqlalchemy import select

from app.api.deps import (
    get_current_user_from_dishka,
    require_fresh_mfa,
)
from app.api.validation import (
    mfa_enrollment_not_found_text,
    mfa_enrollment_not_pending_text,
    mfa_failed_text,
    mfa_rejected_text,
    mfa_unavailable_text,
    raise_http_error,
)
from app.auth import mfa
from app.auth import schemas as auth_schemas
from app.auth.schemas import (
    TotpEnrollmentConfirmIn,
    TotpEnrollmentStartIn,
    TotpEnrollmentStartOut,
)
from app.core.config import settings
from app.core.fingerprint import extract_request_fingerprint
from app.core.localization import resolve_locale, translate
from app.core.logging import get_logger
from app.core.protocols import AsyncDatabaseSession
from app.core.ratelimit import RateLimitExceeded, sensitive_route_limit
from app.models import User
from app.models.auth import MfaTotpEnrollment
from app.schemas.schemas import (
    MfaFactorStatusOut,
    MfaTotpEnrollmentOut,
    RecoveryCodesGenerateOut,
)
from app.services.audit_service import AuditService
from app.services.auth.login_service import LoginService

if TYPE_CHECKING:
    from app.models import ActiveSession

logger = get_logger(__name__)

router = APIRouter(tags=["mfa"])


async def _commit_and_publish_mfa_revocations(
    db: AsyncDatabaseSession,
    pending: list[mfa.MfaSessionRevocation],
) -> None:
    try:
        await mfa.publish_mfa_session_revocations(pending)
        await db.commit()
    except Exception:  # RZ-22-01-JUSTIFIED: transaction cleanup before re-raise
        await db.rollback()
        raise


def _mfa_rate_limit_error(exc: RateLimitExceeded, *, detail: str) -> HTTPException:
    retry_after = max(0, int(exc.info.retry_after))
    return HTTPException(
        status.HTTP_429_TOO_MANY_REQUESTS,
        detail,
        headers={"Retry-After": str(retry_after)},
    )


async def _issue_email_challenge_for_session(
    *,
    flow: str,
    request: Request,
    db: AsyncDatabaseSession,
    login_service: LoginService,
    user: User,
) -> auth_schemas.MfaMethodChallengeOut:
    from app.auth.mfa.email_otp import MfaOtpRejected, MfaSecurityUnavailable
    from app.core.ratelimit import resolve_client_ip

    session = getattr(request.state, "active_session", None)
    if session is None:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            mfa_rejected_text(request, user),
        )
    try:
        issued = await login_service.get_email_otp_service().issue(
            db,
            user_id=user.id,
            expected_mfa_epoch=int(getattr(user, "mfa_epoch", 0) or 0),
            flow=flow,
            session_identifier=str(session.id),
            client_fingerprint=extract_request_fingerprint(request),
            client_ip=resolve_client_ip(request) or "unknown",
            locale=resolve_locale(request=request),
        )
        await db.commit()
    except RateLimitExceeded as exc:
        await db.rollback()
        raise _mfa_rate_limit_error(
            exc, detail=mfa_rejected_text(request, user)
        ) from exc
    except MfaSecurityUnavailable as exc:
        await db.rollback()
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            mfa_unavailable_text(request, user),
        ) from exc
    except MfaOtpRejected as exc:
        await db.rollback()
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            mfa_rejected_text(request, user),
        ) from exc
    return auth_schemas.MfaMethodChallengeOut(
        method=mfa.MFA_METHOD_EMAIL_OTP,
        challenge_token=issued.challenge_token,
        challenge_expires_at=issued.expires_at,
        attempt_count=0,
        attempt_limit=5,
        remaining_attempts=5,
        delivery_hint=issued.delivery_hint,
        resend_available_at=issued.resend_available_at,
        revision=issued.revision,
    )


@router.post(
    "/mfa/email/verification/start",
    response_model=auth_schemas.MfaMethodChallengeOut,
)
@inject
async def start_email_verification(
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    login_service: FromDishka[LoginService],
    user: User = Depends(get_current_user_from_dishka),
) -> auth_schemas.MfaMethodChallengeOut:
    return await _issue_email_challenge_for_session(
        flow="email_verification",
        request=request,
        db=db,
        login_service=login_service,
        user=user,
    )


@router.post(
    "/mfa/email/enable",
    response_model=auth_schemas.MfaMethodChallengeOut,
    dependencies=[Depends(require_fresh_mfa)],
)
@inject
async def start_email_mfa_enablement(
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    login_service: FromDishka[LoginService],
    user: User = Depends(get_current_user_from_dishka),
) -> auth_schemas.MfaMethodChallengeOut:
    return await _issue_email_challenge_for_session(
        flow="email_mfa_enablement",
        request=request,
        db=db,
        login_service=login_service,
        user=user,
    )


@router.delete(
    "/mfa/email",
    response_model=MfaFactorStatusOut,
    dependencies=[Depends(require_fresh_mfa)],
)
@inject
async def disable_email_mfa_endpoint(
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    audit: FromDishka[AuditService],
    user: User = Depends(get_current_user_from_dishka),
) -> MfaFactorStatusOut:
    pending = await mfa.disable_email_mfa(
        db, user=user, device_session_id=mfa.current_sign_in_id(request)
    )
    await _commit_and_publish_mfa_revocations(db, pending)
    audit.log("auth.mfa.email.disabled", request, user_id=user.id, reason="revoked")
    return MfaFactorStatusOut(
        disabled=True,
        mfa_default_method=cast(
            Literal["totp", "email_otp"] | None, user.mfa_default_method
        ),
        mfa_required=bool(user.mfa_required),
    )


@router.post(
    "/mfa/totp/start",
    response_model=TotpEnrollmentStartOut,
    dependencies=[Depends(require_fresh_mfa)],
)
@inject
async def start_totp_enrollment_endpoint(
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    audit: FromDishka[AuditService],
    payload: TotpEnrollmentStartIn | None = None,
    user: User = Depends(get_current_user_from_dishka),
) -> TotpEnrollmentStartOut:
    label = payload.label if payload else None
    reuse_existing = bool(payload.reuse_existing) if payload else False

    user_id = user.id
    # ``require_fresh_mfa`` has already loaded this user's factors, and
    # ``start_totp_enrollment`` reads enrollments under its own row lock.
    enrollment, secret, otpauth_url = await mfa.start_totp_enrollment(
        db,
        user=user,
        label=label,
        reuse_existing=reuse_existing,
        locale=resolve_locale(request=request),
    )
    await db.commit()
    await db.refresh(enrollment)

    audit.log(
        "auth.mfa.totp.enroll_start",
        request,
        user_id=user_id,
        reason="issued",
        extra={"enrollment_id": enrollment.id, "label": label},
    )

    return TotpEnrollmentStartOut(
        enrollment=MfaTotpEnrollmentOut.model_validate(enrollment),
        secret=secret,
        otpauth_url=otpauth_url,
    )


@router.post(
    "/mfa/totp/confirm",
    response_model=MfaTotpEnrollmentOut,
    dependencies=[
        Depends(require_fresh_mfa),
        Depends(sensitive_route_limit(limit_value=settings.rate_limit_auth_mfa)),
    ],
)
@inject
async def confirm_totp_enrollment(
    payload: TotpEnrollmentConfirmIn,
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    audit: FromDishka[AuditService],
    user: User = Depends(get_current_user_from_dishka),
) -> MfaTotpEnrollmentOut:
    # Of two confirmations at the same moment only the first may end the other
    # sessions: wait for the account, then read what the other one saved. This
    # is the User -> enrollment lock order of complete_totp_enrollment.
    await db.execute(select(User.id).where(User.id == user.id).with_for_update())
    enrollment = await db.get(
        MfaTotpEnrollment, payload.enrollment_id, populate_existing=True
    )
    if not enrollment or enrollment.user_id != user.id:
        raise HTTPException(
            status.HTTP_404_NOT_FOUND,
            mfa_enrollment_not_found_text(request, user),
        )

    # A retry of a confirmation must not end the other sessions again.
    retried = enrollment.confirmed_at is not None
    try:
        updated = await mfa.complete_totp_enrollment(
            db,
            enrollment=enrollment,
            code=payload.code,
            locale=resolve_locale(request=request),
        )
    except HTTPException:
        audit.log(
            "auth.mfa.totp.enroll_failure",
            request,
            user_id=user.id,
            reason="invalid_code",
            extra={"enrollment_id": payload.enrollment_id},
        )
        raise

    await mfa.refresh_user_mfa_preferences(db, user=user)
    session: ActiveSession | None = getattr(request.state, "active_session", None)
    if session is None:
        await db.rollback()
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            mfa_failed_text(request, user),
        )
    try:
        if not retried:
            pending_revocations = await mfa.revoke_sibling_sessions_for_factor_change(
                db,
                user_id=user.id,
                current_session_id=session.id,
            )
            await mfa.record_mfa_success(
                db,
                user=user,
                session=session,
                method=mfa.MFA_METHOD_TOTP,
            )
            await mfa.publish_mfa_session_revocations(pending_revocations)
        await db.commit()
    except (
        Exception
    ):  # RZ-22-01-JUSTIFIED: transaction boundary rolls back then re-raises
        await db.rollback()
        raise
    await db.refresh(updated)

    audit.log(
        "auth.mfa.totp.enroll_complete",
        request,
        user_id=user.id,
        reason="confirmed",
        extra={"enrollment_id": updated.id},
    )

    # CSRF rotation on MFA enrollment completion.
    # Adding a second factor is a privilege escalation — rotate the CSRF token so
    # any pre-enrollment CSRF cookies captured by an attacker become invalid.
    from app.core.csrf import signal_csrf_rotation

    signal_csrf_rotation(request)

    return MfaTotpEnrollmentOut.model_validate(updated)


# The website reads ``totp_enrollments`` of the profile. The next change removes
# this operation; the OpenAPI compatibility check accepts that only when the base
# branch marks it.
@router.get("/mfa/totp", response_model=list[MfaTotpEnrollmentOut], deprecated=True)
@inject
async def list_totp_enrollments(
    db: FromDishka[AsyncDatabaseSession],
    user: User = Depends(get_current_user_from_dishka),
) -> list[MfaTotpEnrollmentOut]:
    stmt = (
        select(MfaTotpEnrollment)
        .where(MfaTotpEnrollment.user_id == user.id)
        .where(MfaTotpEnrollment.confirmed_at.is_not(None))
        .order_by(MfaTotpEnrollment.created_at.desc())
    )
    result = await db.execute(stmt)
    return [MfaTotpEnrollmentOut.model_validate(e) for e in result.scalars()]


@router.delete(
    "/mfa/totp/pending/{enrollment_id}", status_code=status.HTTP_204_NO_CONTENT
)
@inject
async def delete_pending_totp_enrollment(
    enrollment_id: UUID,
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    audit: FromDishka[AuditService],
    user: User = Depends(get_current_user_from_dishka),
) -> None:
    enrollment = await db.get(MfaTotpEnrollment, enrollment_id, with_for_update=True)
    if not enrollment or enrollment.user_id != user.id:
        raise HTTPException(
            status.HTTP_404_NOT_FOUND,
            mfa_enrollment_not_found_text(request, user),
        )
    if enrollment.confirmed_at is not None or enrollment.revoked_at is not None:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            mfa_enrollment_not_pending_text(request, user),
        )

    await db.delete(enrollment)
    await db.commit()

    audit.log(
        "auth.mfa.totp.pending_cancel",
        request,
        user_id=user.id,
        reason="pending_cancelled",
        extra={"enrollment_id": enrollment_id},
    )


@router.delete("/mfa/totp/{enrollment_id}", response_model=MfaFactorStatusOut)
@inject
async def delete_totp_enrollment(
    enrollment_id: UUID,
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    audit: FromDishka[AuditService],
    _: None = Depends(require_fresh_mfa),
    user: User = Depends(get_current_user_from_dishka),
) -> MfaFactorStatusOut:
    disabled_count, pending = await mfa.disable_totp(
        db,
        user=user,
        enrollment_id=enrollment_id,
        device_session_id=mfa.current_sign_in_id(request),
    )
    await mfa.refresh_user_mfa_preferences(db, user=user)
    payload = MfaFactorStatusOut(
        disabled=bool(disabled_count),
        mfa_default_method=cast(
            Literal["totp", "email_otp"] | None, user.mfa_default_method
        ),
        mfa_required=bool(user.mfa_required),
    )
    await _commit_and_publish_mfa_revocations(db, pending)

    audit.log(
        "auth.mfa.totp.disabled",
        request,
        user_id=user.id,
        reason="revoked",
        extra={
            "disabled": bool(disabled_count),
            "enrollment_id": enrollment_id,
            "default_method": payload.mfa_default_method,
            "mfa_required": payload.mfa_required,
        },
    )
    return payload


@router.post("/mfa/recovery-codes", response_model=RecoveryCodesGenerateOut)
@inject
async def generate_recovery_codes_endpoint(
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    audit: FromDishka[AuditService],
    _: None = Depends(require_fresh_mfa),
    user: User = Depends(get_current_user_from_dishka),
) -> RecoveryCodesGenerateOut:
    if user.email_mfa_enabled_at is None and not await mfa.has_totp_enabled(db, user):
        raise_http_error(
            status.HTTP_400_BAD_REQUEST,
            "errors.auth.mfa_totp_missing",
            resolve_locale(request=request),
        )
    session: ActiveSession | None = getattr(request.state, "active_session", None)
    try:
        codes = await mfa.generate_recovery_codes(
            db,
            user=user,
            fresh_mfa_verified_at=session.mfa_verified_at if session else None,
        )
    except PermissionError as exc:
        raise HTTPException(
            status.HTTP_428_PRECONDITION_REQUIRED,
            detail={
                "error": "mfa_step_up_required",
                "message": translate(
                    "errors.auth.mfa_step_up_required",
                    locale=resolve_locale(request=request),
                ),
            },
        ) from exc
    await db.commit()

    audit.log(
        "auth.mfa.recovery_codes.generated",
        request,
        user_id=user.id,
        reason="user_requested",
    )

    from datetime import UTC, datetime

    return RecoveryCodesGenerateOut(
        codes=codes,
        created_at=datetime.now(UTC),
    )


@router.post(
    "/mfa/step-up",
    response_model=auth_schemas.PendingMfaResponse,
    status_code=status.HTTP_202_ACCEPTED,
)
@inject
async def request_step_up(
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    audit: FromDishka[AuditService],
    login_service: FromDishka[LoginService],
    user: User = Depends(get_current_user_from_dishka),
) -> auth_schemas.PendingMfaResponse:
    locale = resolve_locale(request=request)
    session: ActiveSession | None = getattr(request.state, "active_session", None)

    capabilities = await login_service._resolve_mfa_capabilities(user)

    # Capabilities are resolved from the authoritative MFA repository.  Do not
    # use the request's ``lazy="noload"`` relationship collection here: an
    # empty identity-map value is not proof that the account has no factor.
    if not capabilities.get(mfa.MFA_METHOD_TOTP, False) and not capabilities.get(
        mfa.MFA_METHOD_EMAIL_OTP, False
    ):
        raise_http_error(
            status.HTTP_400_BAD_REQUEST,
            "errors.auth.mfa_totp_missing",
            locale,
        )

    from app.auth.mfa.email_otp import MfaOtpRejected, MfaSecurityUnavailable

    try:
        methods = await login_service._collect_mfa_challenges(
            user,
            locale,
            capabilities,
            session,
            request=request,
            flow="step_up",
        )
    except RateLimitExceeded as exc:
        await db.rollback()
        raise _mfa_rate_limit_error(
            exc, detail=mfa_rejected_text(request, user)
        ) from exc
    except MfaSecurityUnavailable as exc:
        await db.rollback()
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            mfa_unavailable_text(request, user),
        ) from exc
    except MfaOtpRejected as exc:
        await db.rollback()
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            mfa_rejected_text(request, user),
        ) from exc
    preferred = str(user.mfa_default_method or "")
    default_method = (
        preferred
        if preferred in {mfa.MFA_METHOD_TOTP, mfa.MFA_METHOD_EMAIL_OTP}
        and capabilities.get(preferred, False)
        else (
            mfa.MFA_METHOD_TOTP
            if capabilities.get(mfa.MFA_METHOD_TOTP, False)
            else mfa.MFA_METHOD_EMAIL_OTP
        )
    )
    await db.commit()

    audit.log(
        "auth.mfa.step_up_requested",
        request,
        user_id=user.id,
    )

    pending = auth_schemas.PendingMfaResponse(
        user_id=user.id,
        session_id=session.id if session else None,
        default_method=cast(
            "Literal['totp', 'email_otp'] | None",
            default_method,
        ),
        methods=methods,
    )
    return pending
