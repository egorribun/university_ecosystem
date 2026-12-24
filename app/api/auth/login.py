from __future__ import annotations

from typing import Any

from dishka.integrations.fastapi import FromDishka, inject
from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    Form,
    HTTPException,
    Request,
    Response,
    status,
)
from fastapi.security import OAuth2PasswordRequestForm
from redis.exceptions import RedisError
from sqlalchemy.exc import DataError, IntegrityError, SQLAlchemyError

from app.api.auth.password_rejection import password_rejected_detail
from app.api.deps import (
    get_current_user_from_dishka,
    get_current_user_optional,
)
from app.auth import constants, mfa
from app.auth.handlers.logout import router as logout_router
from app.auth.mfa.email_otp import (
    MfaNotEmailChallenge,
    MfaOtpCooldown,
    MfaOtpRejected,
    MfaSecurityUnavailable,
)
from app.auth.mfa.session_end import SESSION_BOUND_FLOWS, challenge_session_ended
from app.auth.relationships import sync_group_participant
from app.auth.schemas import (
    EmailOtpResendIn,
    LoginIn,
    MfaMethodChallengeOut,
    MfaVerifyIn,
    PendingMfaResponse,
)
from app.core.config import settings
from app.core.exceptions.domain import BusinessRuleViolation, EntityAlreadyExists
from app.core.fingerprint import extract_request_fingerprint
from app.core.localization import resolve_locale, translate
from app.core.logging import get_logger
from app.core.protocols import AsyncDatabaseSession
from app.core.ratelimit import RateLimitExceeded, sensitive_route_limit
from app.models import User
from app.schemas.schemas import (
    SessionSigningKeyOut,
    TokenWithProfile,
    UserCreate,
)
from app.services.auth.login_service import LoginService
from app.services.auth.mfa_coordinator import MfaCoordinator
from app.services.user.compliance_service import UserComplianceService

logger = get_logger(__name__)


router = APIRouter(tags=["auth"])
router.include_router(logout_router)


def _mfa_rate_limit_error(exc: RateLimitExceeded, *, detail: str) -> HTTPException:
    retry_after = max(0, int(exc.info.retry_after))
    return HTTPException(
        status.HTTP_429_TOO_MANY_REQUESTS,
        detail,
        headers={"Retry-After": str(retry_after)},
    )


def _login_auth_error_for_request_locale(
    exc: HTTPException, request: Request
) -> HTTPException | None:
    message_key = {
        status.HTTP_401_UNAUTHORIZED: "errors.auth.credentials_invalid",
        status.HTTP_423_LOCKED: "errors.auth.account_locked",
    }.get(exc.status_code)
    if message_key is None:
        return None
    return HTTPException(
        status_code=exc.status_code,
        detail=translate(message_key, locale=resolve_locale(request=request)),
        headers=exc.headers,
    )


def _mfa_text(request: Request, key: str) -> str:
    return translate(key, locale=resolve_locale(request=request))


async def _load_optional_active_session(
    request: Request, db: AsyncDatabaseSession
) -> Any:
    """Populate and return the session bound to an optional bearer/cookie JWT."""
    authorization = request.headers.get("authorization", "")
    bearer_token = (
        authorization[7:].strip()
        if isinstance(authorization, str)
        and authorization.lower().startswith("bearer ")
        else None
    )
    await get_current_user_optional(request, bearer_token, db)
    return getattr(request.state, "active_session", None)


def _session_ended_error(request: Request) -> HTTPException:
    """The answer to a code typed after its session ended: sign in again."""

    return HTTPException(
        status.HTTP_401_UNAUTHORIZED,
        translate("errors.auth.session_ended", locale=resolve_locale(request=request)),
        headers={"WWW-Authenticate": "Bearer"},
    )


@router.post(
    "/login",
    response_model=TokenWithProfile | PendingMfaResponse,
    response_model_exclude_none=True,
    dependencies=[
        Depends(sensitive_route_limit(limit_value=settings.rate_limit_auth_login))
    ],
)
@inject
async def login(
    response: Response,
    request: Request,
    bg_tasks: BackgroundTasks,
    login_service: FromDishka[LoginService],
    db: FromDishka[AsyncDatabaseSession],
    trust_device: bool = Form(False),
    form_data: OAuth2PasswordRequestForm = Depends(OAuth2PasswordRequestForm),
) -> TokenWithProfile | PendingMfaResponse:
    try:
        result = await login_service.perform_login(
            email=form_data.username,
            password=form_data.password,
            request=request,
            response=response,
            bg_tasks=bg_tasks,
            trust_device=trust_device,
        )
    except MfaOtpRejected as exc:
        await db.rollback()
        raise HTTPException(
            status.HTTP_401_UNAUTHORIZED,
            translate(
                "errors.auth.credentials_invalid",
                locale=resolve_locale(request=request),
            ),
            headers={"WWW-Authenticate": "Bearer"},
        ) from exc
    except RateLimitExceeded as exc:
        await db.rollback()
        raise _mfa_rate_limit_error(
            exc, detail=_mfa_text(request, "errors.mfa.request_rejected")
        ) from exc
    except MfaSecurityUnavailable as exc:
        await db.rollback()
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            _mfa_text(request, "errors.mfa.service_unavailable"),
        ) from exc
    except HTTPException as exc:
        request_locale_error = _login_auth_error_for_request_locale(exc, request)
        if request_locale_error is None:
            raise
        raise request_locale_error from exc
    if isinstance(result, PendingMfaResponse):
        await db.commit()
    return result


@router.post(
    "/login/json",
    response_model=TokenWithProfile | PendingMfaResponse,
    response_model_exclude_none=True,
    dependencies=[
        Depends(sensitive_route_limit(limit_value=settings.rate_limit_auth_login))
    ],
)
@inject
async def login_json(
    payload: LoginIn,
    response: Response,
    request: Request,
    bg_tasks: BackgroundTasks,
    login_service: FromDishka[LoginService],
    db: FromDishka[AsyncDatabaseSession],
) -> TokenWithProfile | PendingMfaResponse:
    try:
        result = await login_service.perform_login(
            email=payload.email,
            password=payload.password,
            request=request,
            response=response,
            bg_tasks=bg_tasks,
            trust_device=payload.trust_device,
        )
    except MfaOtpRejected as exc:
        await db.rollback()
        raise HTTPException(
            status.HTTP_401_UNAUTHORIZED,
            translate(
                "errors.auth.credentials_invalid",
                locale=resolve_locale(request=request),
            ),
            headers={"WWW-Authenticate": "Bearer"},
        ) from exc
    except RateLimitExceeded as exc:
        await db.rollback()
        raise _mfa_rate_limit_error(
            exc, detail=_mfa_text(request, "errors.mfa.request_rejected")
        ) from exc
    except MfaSecurityUnavailable as exc:
        await db.rollback()
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            _mfa_text(request, "errors.mfa.service_unavailable"),
        ) from exc
    except HTTPException as exc:
        request_locale_error = _login_auth_error_for_request_locale(exc, request)
        if request_locale_error is None:
            raise
        raise request_locale_error from exc
    if isinstance(result, PendingMfaResponse):
        await db.commit()
    return result


@router.post(
    "/mfa/verify",
    response_model=TokenWithProfile,
    response_model_exclude_none=True,
    dependencies=[
        Depends(sensitive_route_limit(limit_value=settings.rate_limit_auth_mfa))
    ],
)
@inject
async def verify_mfa_challenge(
    payload: MfaVerifyIn,
    response: Response,
    request: Request,
    bg_tasks: BackgroundTasks,
    login_service: FromDishka[LoginService],
    db: FromDishka[AsyncDatabaseSession],
) -> TokenWithProfile:
    active_session = await _load_optional_active_session(request, db)
    active_session_identifier = (
        str(active_session.id) if active_session is not None else None
    )
    login_session_identifier = request.cookies.get(MfaCoordinator.PREAUTH_COOKIE_NAME)
    client_fingerprint = extract_request_fingerprint(request)
    from app.core.ratelimit import resolve_client_ip

    client_ip = resolve_client_ip(request) or "unknown"

    if active_session is None and await challenge_session_ended(
        db,
        login_service.get_email_otp_service(),
        challenge_token=payload.challenge_token,
        client_fingerprint=client_fingerprint,
    ):
        await db.rollback()
        raise _session_ended_error(request)

    challenge_type: str | list[str] = constants.CHALLENGE_TYPE_TOTP_VERIFY
    if payload.method == constants.MFA_METHOD_TOTP:
        challenge_type = constants.CHALLENGE_TYPE_TOTP_VERIFY
    elif payload.method == constants.MFA_METHOD_RECOVERY_CODE:
        # Recovery code can be used for any auth challenge
        challenge_type = [
            constants.CHALLENGE_TYPE_TOTP_VERIFY,
        ]
    elif payload.method != constants.MFA_METHOD_EMAIL_OTP:
        # Invalid method
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=translate(
                "errors.mfa.invalid_method", locale=resolve_locale(request=request)
            ),
        )

    try:
        if payload.method == constants.MFA_METHOD_EMAIL_OTP:
            if not payload.code:
                raise MfaOtpRejected()
            email_otp_service = login_service.get_email_otp_service()
            challenge = await email_otp_service.verify_opaque(
                db,
                challenge_token=payload.challenge_token,
                code=payload.code,
                client_fingerprint=client_fingerprint,
                client_ip=client_ip,
                login_session_identifier=login_session_identifier,
                active_session_identifier=active_session_identifier,
            )
        elif payload.method == constants.MFA_METHOD_RECOVERY_CODE:
            if not payload.code:
                raise MfaOtpRejected()
            try:
                challenge = (
                    await login_service.get_email_otp_service().consume_recovery_opaque(
                        db,
                        challenge_token=payload.challenge_token,
                        code=payload.code,
                        client_fingerprint=client_fingerprint,
                        client_ip=client_ip,
                        login_session_identifier=login_session_identifier,
                        active_session_identifier=active_session_identifier,
                    )
                )
            except MfaNotEmailChallenge:
                challenge, _ = await mfa.consume_challenge(
                    db,
                    challenge_token=payload.challenge_token,
                    challenge_type=challenge_type,
                    provided_code=payload.code,
                    provided_method=payload.method,
                    client_fingerprint=client_fingerprint,
                    login_session_identifier=login_session_identifier,
                    active_session_identifier=active_session_identifier,
                    locale=resolve_locale(request=request),
                )
        else:
            challenge, _ = await mfa.consume_challenge(
                db,
                challenge_token=payload.challenge_token,
                challenge_type=challenge_type,
                provided_code=payload.code,
                provided_method=payload.method,
                client_fingerprint=client_fingerprint,
                login_session_identifier=login_session_identifier,
                active_session_identifier=active_session_identifier,
                locale=resolve_locale(request=request),
            )
    except RateLimitExceeded as exc:
        await db.rollback()
        raise _mfa_rate_limit_error(
            exc, detail=_mfa_text(request, "errors.mfa.verification_failed")
        ) from exc
    except MfaSecurityUnavailable as exc:
        await db.rollback()
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            _mfa_text(request, "errors.mfa.service_unavailable"),
        ) from exc
    except HTTPException as exc:
        # Failed-attempt CAS mutations must survive FastAPI's exception rollback.
        await db.commit()
        if exc.status_code in {
            status.HTTP_429_TOO_MANY_REQUESTS,
            status.HTTP_503_SERVICE_UNAVAILABLE,
        }:
            raise
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            _mfa_text(request, "errors.mfa.verification_failed"),
        ) from exc
    except MfaOtpRejected as exc:
        await db.commit()
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            _mfa_text(request, "errors.mfa.verification_failed"),
        ) from exc

    user = await db.get(User, challenge.user_id)
    if not user:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            _mfa_text(request, "errors.mfa.verification_failed"),
        )

    if challenge.trust_device_requested:
        try:
            token, expires_at = await mfa.create_trusted_device_token(
                db,
                user=user,
                user_agent=request.headers.get("user-agent") or "unknown",
                ip_address=client_ip,
            )
        except (RuntimeError, MfaSecurityUnavailable) as exc:
            await db.rollback()
            raise HTTPException(
                status.HTTP_503_SERVICE_UNAVAILABLE,
                _mfa_text(request, "errors.mfa.service_unavailable"),
            ) from exc
        response.set_cookie(
            settings.trusted_device_cookie_name,
            token,
            httponly=True,
            secure=settings.cookie_secure,
            samesite=settings.cookie_samesite,  # type: ignore[arg-type]
            expires=expires_at,
            max_age=settings.trusted_device_expire_days * 86400,
            path="/",
        )

    if challenge.flow in SESSION_BOUND_FLOWS:
        # Each authenticated-session flow fails closed at the same boundary.
        if active_session is None:
            await db.rollback()
            raise _session_ended_error(request)
        if challenge.flow == "email_verification":
            # Mailbox ownership is not an enrolled authentication factor. Preserve
            # the existing MFA freshness and never mint a login session.
            result = await login_service.build_session_response(
                user=user, session=active_session
            )
            await db.commit()
            return result

        pending_revocations = []
        if challenge.flow == "email_mfa_enablement":
            pending_revocations = await mfa.revoke_sibling_sessions_for_factor_change(
                db,
                user_id=user.id,
                current_session_id=active_session.id,
            )
        result = await login_service.complete_step_up(
            user=user,
            session=active_session,
            request=request,
            method=payload.method,
        )
        try:
            await mfa.publish_mfa_session_revocations(pending_revocations)
            await db.commit()
        except (
            Exception
        ):  # RZ-22-01-JUSTIFIED: rollback security mutation then re-raise
            await db.rollback()
            raise
        await login_service.publish_completed_step_up(
            user=user,
            session=active_session,
            request=request,
        )
        return result

    result = await login_service.finalize_login(
        user=user,
        request=request,
        response=response,
        bg_tasks=bg_tasks,
        mfa_completed=True,
        method=payload.method,
    )
    response.delete_cookie(
        MfaCoordinator.PREAUTH_COOKIE_NAME,
        path="/",
        httponly=True,
        secure=settings.cookie_secure,
        samesite=settings.cookie_samesite,  # type: ignore[arg-type]
    )
    return result


@router.post(
    "/mfa/email/resend",
    response_model=MfaMethodChallengeOut,
    dependencies=[
        Depends(sensitive_route_limit(limit_value=settings.rate_limit_auth_mfa))
    ],
)
@inject
async def resend_email_mfa_challenge(
    payload: EmailOtpResendIn,
    request: Request,
    login_service: FromDishka[LoginService],
    db: FromDishka[AsyncDatabaseSession],
) -> MfaMethodChallengeOut:
    from app.core.ratelimit import resolve_client_ip

    active_session = await _load_optional_active_session(request, db)
    if active_session is None and await challenge_session_ended(
        db,
        login_service.get_email_otp_service(),
        challenge_token=payload.challenge_token,
        client_fingerprint=extract_request_fingerprint(request),
    ):
        await db.rollback()
        raise _session_ended_error(request)
    try:
        issued = await login_service.get_email_otp_service().resend_opaque(
            db,
            challenge_token=payload.challenge_token,
            client_fingerprint=extract_request_fingerprint(request),
            client_ip=resolve_client_ip(request) or "unknown",
            locale=resolve_locale(request=request),
            login_session_identifier=request.cookies.get(
                MfaCoordinator.PREAUTH_COOKIE_NAME
            ),
            active_session_identifier=(
                str(active_session.id) if active_session is not None else None
            ),
        )
        await db.commit()
    except RateLimitExceeded as exc:
        await db.rollback()
        raise _mfa_rate_limit_error(
            exc, detail=_mfa_text(request, "errors.mfa.request_rejected")
        ) from exc
    except MfaOtpCooldown as exc:
        await db.rollback()
        raise HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            _mfa_text(request, "errors.mfa.request_rejected"),
        ) from exc
    except MfaSecurityUnavailable as exc:
        await db.rollback()
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            _mfa_text(request, "errors.mfa.service_unavailable"),
        ) from exc
    except MfaOtpRejected as exc:
        await db.rollback()
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            _mfa_text(request, "errors.mfa.request_rejected"),
        ) from exc
    return MfaMethodChallengeOut(
        method=constants.MFA_METHOD_EMAIL_OTP,
        challenge_token=issued.challenge_token,
        challenge_expires_at=issued.expires_at,
        attempt_count=0,
        attempt_limit=5,
        remaining_attempts=5,
        resend_available_at=issued.resend_available_at,
        revision=issued.revision,
        delivery_hint=issued.delivery_hint,
    )


@router.get(
    "/csrf-cookie",
    summary="Initialize CSRF token",
    description="This endpoint sets a new robust CSRF cookie and is intended for SPAs to call before attempting a login.",
)
async def get_csrf_cookie(response: Response) -> dict[str, str]:
    response.headers["Cache-Control"] = "private, no-store"
    return {"detail": "CSRF cookie set"}


_INFRASTRUCTURE_ERRORS = (SQLAlchemyError, OSError, RedisError)


def _is_infrastructure_failure(error: BaseException | None) -> bool:
    """True for a database, network or Redis outage, false for a rejected row."""
    if isinstance(error, (IntegrityError, DataError)):
        return False
    return isinstance(error, _INFRASTRUCTURE_ERRORS)


def _registration_unavailable(locale: str) -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail=translate("errors.common.service_unavailable", locale=locale),
    )


@router.post(
    "/register",
    dependencies=[
        Depends(sensitive_route_limit(limit_value=settings.rate_limit_auth_register))
    ],
)
@inject
async def register(
    user: UserCreate,
    request: Request,
    compliance_service: FromDishka[UserComplianceService],
    login_service: FromDishka[LoginService],
    db: FromDishka[AsyncDatabaseSession],
) -> dict[str, Any]:
    locale = resolve_locale(request=request)
    try:
        created = await compliance_service.register_user(user)
        # Best-effort SpiceDB group sync after the registration commit.
        await sync_group_participant(created.id, None, user.group_id)
    except EntityAlreadyExists as exc:
        await db.rollback()
        if (
            exc.details.get("entity") == "User"
            and exc.details.get("identifier") == user.email.strip().lower()
        ):
            return {"status": "ok"}
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=translate("errors.users.create_failed", locale=locale),
        ) from exc
    except BusinessRuleViolation as exc:
        await db.rollback()
        # The service wraps every persistence failure in this rule violation;
        # a dependency outage is still a 503, only a rejected row is a 400.
        if _is_infrastructure_failure(exc.__cause__):
            raise _registration_unavailable(locale) from exc.__cause__
        message = translate(exc.message, locale=locale)
        # The RFC 7807 ``code`` member lets the form point at the invite field.
        detail: str | dict[str, str] = (
            {"error": "invalid_invite", "message": message}
            if exc.message == "errors.users.invalid_invite"
            else message
        )
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail=detail
        ) from exc
    except ValueError as exc:
        # Password policy and breach check rejections: ``code`` names the
        # field and ``reason`` the rule the client localizes.
        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=password_rejected_detail(str(exc), exc),
        ) from exc
    except HTTPException:
        # The tenant lookup fails closed with its own status (503); keep it.
        await db.rollback()
        raise
    except _INFRASTRUCTURE_ERRORS as exc:
        await db.rollback()
        if not _is_infrastructure_failure(exc):
            raise
        raise _registration_unavailable(locale) from exc
    except Exception:  # RZ-22-01-JUSTIFIED: transaction cleanup before re-raising an unclassified failure as a 500
        await db.rollback()
        raise

    return {"status": "ok"}


@router.get("/session/signing-key", response_model=SessionSigningKeyOut)
async def get_session_signing_key(
    request: Request, _: User = Depends(get_current_user_from_dishka)
) -> SessionSigningKeyOut:
    session = getattr(request.state, "active_session", None)
    if session is None or not getattr(session, "signing_key", None):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=translate(
                "errors.sessions.signing_key_missing",
                locale=resolve_locale(request=request),
            ),
        )
    return SessionSigningKeyOut(signing_key=session.signing_key)
