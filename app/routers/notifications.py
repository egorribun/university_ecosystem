"""Web push notification routes."""

from __future__ import annotations

import asyncio
import json
import uuid
from datetime import UTC, datetime
from hashlib import sha256
from typing import Annotated, Any

from dishka.integrations.fastapi import FromDishka, inject
from fastapi import APIRouter, Depends, HTTPException, Request, status
from sqlalchemy import delete, func, select
from sqlalchemy.exc import DBAPIError, IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.exc import StaleDataError

from app.api.deps import (
    get_current_admin_user_from_dishka,
    get_current_user_from_dishka,
)
from app.api.openapi_responses import RATE_LIMITED, UNAUTHENTICATED
from app.api.validation import raise_unauthorized
from app.auth.mfa import current_sign_in_id
from app.core.config import settings
from app.core.localization import resolve_locale, translate
from app.core.logging import get_logger
from app.core.protocols import AsyncDatabaseSession
from app.core.ratelimit import (
    RateLimitExceeded,
    RateLimitInfo,
    enforce_rate_limit,
    get_default_strategy,
    resolve_client_ip,
)
from app.core.ssrf import validate_public_https_url
from app.models import ActiveSession, PushSubscription, User, UserPushTopic
from app.schemas.notifications import (
    AdminUserTopicsResponse,
    AdminUserTopicsUpdate,
    DisableUserPushRequest,
    NotifyBody,
    PushSubscriptionDelete,
    PushSubscriptionIn,
    PushSubscriptionOut,
    PushSubscriptionTopicsUpdate,
    PushTestRequest,
    PushTopicsResponse,
    ReleaseAnnouncementRequest,
    ReleaseAnnouncementResponse,
    SendTestResponse,
)
from app.services.notifications.delivery import (
    deliver_and_process_push_results,
    push_subscription_query,
)
from app.services.notifications.system_release import announce_release
from app.services.push_service import deliver_push_to_subscriptions
from app.services.push_topics import (
    get_allowed_topics,
    normalize_topic,
    normalize_topics,
    resolve_subscription_topics_for_user,
    sort_topics,
    synchronize_user_topics,
)
from app.services.webpush import (
    ANNOUNCEMENT_KEY,
    WebPushResult,
    _is_postgres_deadlock,
    _validate_public_endpoint_dns,
)

logger = get_logger(__name__)

# One account keeps push on at most this many devices; one more replaces the
# device that has not registered or received anything for the longest time.
MAX_PUSH_DEVICES = 10

router = APIRouter(prefix="/push", tags=["push"])


def _endpoint_fingerprint(endpoint: str) -> str:
    """Return a stable reference without exposing the bearer endpoint."""
    return sha256(endpoint.encode("utf-8")).hexdigest()[:12]


def _serialize_subscription(subscription: PushSubscription) -> PushSubscriptionOut:
    topics = normalize_topics(subscription.topics or [])
    created_at = getattr(subscription, "created_at", None)
    if created_at is None:
        created_at = subscription.last_seen_at or datetime.now(UTC)
    data = {
        "id": subscription.id,
        "user_id": subscription.user_id,
        "endpoint": subscription.endpoint,
        "p256dh": subscription.p256dh,
        "auth": subscription.auth,
        "created_at": created_at,
        "user_agent": subscription.user_agent,
        "last_seen_at": subscription.last_seen_at,
        "updated_at": subscription.last_seen_at,
        "topics": topics,
    }
    return PushSubscriptionOut.model_validate(data)


def _aggregate_results(
    results: list[WebPushResult], *, failure_detail: str
) -> SendTestResponse:
    sent = sum(1 for r in results if r.status == "sent")
    removed = sum(1 for r in results if r.status == "gone")
    failed = sum(1 for r in results if r.status == "error")
    detail = None
    if results and sent == 0 and failed:
        detail = failure_detail
    return SendTestResponse(
        total=len(results),
        sent=sent,
        removed=removed,
        failed=failed,
        detail=detail,
    )


class _SubscriptionOwnerChanged(Exception):
    """The endpoint changed owner while owner locks were being acquired."""


def _mark_announcement(message: dict[str, Any]) -> None:
    """Give an announcement a name of its own: its content.

    Different announcements then all reach a device that was offline, while a
    resend of the same one still replaces itself at the push service.
    """
    content = json.dumps(message, sort_keys=True, default=str)
    message["data"] = {
        **(message.get("data") or {}),
        ANNOUNCEMENT_KEY: sha256(content.encode()).hexdigest()[:32],
    }


async def _lock_subscription_owners(db: AsyncSession, user_ids: set[uuid.UUID]) -> None:
    # All preference writers acquire owner locks before any device rows. A
    # transfer locks both owners in UUID order to avoid opposing-transfer cycles.
    # Without autoflush: a pending change to the caller's session row must not
    # lock that row ahead of the owners (a sign-out locks them the other way).
    await db.execute(
        select(User.id)
        .where(User.id.in_(sorted(user_ids)))
        .order_by(User.id)
        .with_for_update()
        .execution_options(autoflush=False)
    )


async def _locked_subscription_for_binding(
    db: AsyncSession, *, endpoint: str, user_id: uuid.UUID
) -> PushSubscription | None:
    observed_owner = (
        await db.execute(
            select(PushSubscription.user_id)
            .where(PushSubscription.endpoint == endpoint)
            .execution_options(autoflush=False)
        )
    ).scalar_one_or_none()
    owners = {user_id}
    if observed_owner is not None:
        owners.add(observed_owner)
    await _lock_subscription_owners(db, owners)
    subscription = (
        await db.execute(
            select(PushSubscription)
            .where(PushSubscription.endpoint == endpoint)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()
    if subscription is not None and subscription.user_id not in owners:
        raise _SubscriptionOwnerChanged
    return subscription


async def _require_live_sign_in(
    db: AsyncSession, session_id: uuid.UUID | None, *, locale: str
) -> None:
    """Refuse a registration whose sign-in ended while the request ran.

    Call under the owner lock. Whatever ends a sign-in for security takes that
    lock before it deletes the subscriptions, so a revoked session cannot store
    one after them.
    """
    if session_id is None:
        return
    live = (
        await db.execute(
            select(ActiveSession.id).where(
                ActiveSession.id == session_id,
                ActiveSession.revoked_at.is_(None),
            )
        )
    ).scalar_one_or_none()
    if live is None:
        raise_unauthorized(locale, "errors.auth.credentials_invalid")


async def _retire_devices_over_the_limit(
    db: AsyncSession, *, user_id: uuid.UUID, keep_id: uuid.UUID
) -> None:
    """Delete the account's devices beyond the limit, never the one registering.

    Call under the owner lock, so that registrations made at the same time count
    one after another.
    """
    last_used = func.coalesce(
        PushSubscription.last_seen_at, PushSubscription.created_at
    )
    surplus = (
        select(PushSubscription.id)
        .where(PushSubscription.user_id == user_id, PushSubscription.id != keep_id)
        .order_by(last_used.desc(), PushSubscription.id.desc())
        .offset(MAX_PUSH_DEVICES - 1)
    )
    replaced = (
        await db.scalars(
            delete(PushSubscription)
            .where(PushSubscription.id.in_(surplus))
            .returning(PushSubscription.id)
        )
    ).all()
    if replaced:
        logger.info(
            "push.subscribe.devices_replaced",
            extra={"user_id": user_id, "replaced": len(replaced)},
        )


async def _commit_subscription_snapshot(
    db: AsyncSession, subscription: PushSubscription
) -> PushSubscriptionOut:
    # Take the response while the owned row is still locked; a refresh after
    # commit could instead read another caller's subsequent binding.
    await db.flush()
    result = _serialize_subscription(subscription)
    await db.commit()
    return result


async def _bind_subscription_to_user(
    db: AsyncSession,
    subscription: PushSubscription,
    *,
    user_id: uuid.UUID,
    p256dh: str,
    auth: str,
    user_agent: str,
    now: datetime,
    requested_topics: list[str] | None,
    is_existing: bool = False,
    session_id: uuid.UUID | None = None,
) -> None:
    """Bind an endpoint to the caller and mirror the caller's preference.

    ADR-041: a transferred endpoint never keeps the previous owner's topics,
    and the previous owner's canonical preference is left untouched.
    """

    if subscription.user_id is not None and subscription.user_id != user_id:
        logger.info(
            "push.subscribe.owner_changed",
            extra={
                "subscription_id": subscription.id,
                "endpoint_fingerprint": _endpoint_fingerprint(subscription.endpoint),
            },
        )
    if is_existing:
        # Assign a SQL expression so concurrent registrations never lose an
        # increment, even when an ORM identity was loaded before another bind.
        subscription.binding_version = (
            func.coalesce(PushSubscription.binding_version, 0) + 1
        )
    subscription.p256dh = p256dh
    subscription.auth = auth
    subscription.user_id = user_id
    subscription.session_id = session_id
    subscription.user_agent = user_agent or None
    subscription.last_seen_at = now
    # Flush first so an explicit update mirrors to this row as the caller's.
    await db.flush()
    subscription.topics = list(
        await resolve_subscription_topics_for_user(
            db, user_id=user_id, requested_topics=requested_topics
        )
    )
    await _retire_devices_over_the_limit(db, user_id=user_id, keep_id=subscription.id)


async def _validate_subscription_payload(
    data: PushSubscriptionIn,
    *,
    locale: str | None,
) -> tuple[str, str, str]:
    endpoint = data.endpoint.strip()
    p256dh = data.keys.p256dh.strip()
    auth = data.keys.auth.strip()
    errors = []
    if not endpoint:
        errors.append(
            {
                "field": "endpoint",
                "message": translate(
                    "notifications.push.validation.endpoint_required",
                    locale=locale,
                ),
            }
        )
    else:
        try:
            validate_public_https_url(endpoint)
            # Development/test fixtures may use non-resolving provider
            # placeholders. Resolved hostnames must have only globally
            # routable answers before the subscription can be persisted.
            try:
                await _validate_public_endpoint_dns(endpoint)
            except ValueError as exc:
                if not (
                    settings.is_development and "DNS resolution failed" in str(exc)
                ):
                    raise
        except ValueError:
            errors.append(
                {
                    "field": "endpoint",
                    "message": translate(
                        "notifications.push.validation.endpoint_invalid",
                        locale=locale,
                    ),
                }
            )
    if not p256dh:
        errors.append(
            {
                "field": "keys.p256dh",
                "message": translate(
                    "notifications.push.validation.keys_p256dh_required",
                    locale=locale,
                ),
            }
        )
    if not auth:
        errors.append(
            {
                "field": "keys.auth",
                "message": translate(
                    "notifications.push.validation.keys_auth_required",
                    locale=locale,
                ),
            }
        )
    if errors:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "error": "invalid_subscription",
                "message": translate(
                    "errors.push.subscription_validation_failed", locale=locale
                ),
                "fields": errors,
            },
        )
    return endpoint, p256dh, auth


@router.get("/vapid-public-key", responses=RATE_LIMITED)
# nosec: public_endpoint
async def get_vapid_public_key() -> dict[str, str | None]:
    """Return configured VAPID public key."""
    key = settings.VAPID_PUBLIC_KEY.strip() if settings.VAPID_PUBLIC_KEY else ""
    return {"publicKey": key if key else None}


@router.post("/subscribe", response_model=PushSubscriptionOut)
@inject
async def subscribe(
    payload: PushSubscriptionIn,
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    user: Annotated[User, Depends(get_current_user_from_dishka)],
) -> PushSubscriptionOut:
    caller_id = user.id
    sign_in_id = current_sign_in_id(request)
    locale = resolve_locale(request=request, user=user)
    client_host = resolve_client_ip(request) if request.client else None
    try:
        await enforce_rate_limit(
            identifier=f"user:{caller_id}",
            limit=20,
            window_seconds=60,
            strategy=get_default_strategy("push:subscribe:user"),
        )
        if client_host:
            await enforce_rate_limit(
                identifier=f"ip:{client_host}",
                limit=60,
                window_seconds=60,
                strategy=get_default_strategy("push:subscribe:ip"),
            )
    except RateLimitExceeded as exc:
        info: RateLimitInfo = exc.info
        retry_after = max(0, int(info.retry_after))
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail={
                "error": "rate_limited",
                "message": translate("errors.rate_limit.push_subscribe", locale=locale),
                "retry_after": retry_after,
            },
            headers={"Retry-After": str(retry_after)},
        ) from None

    # Charge the authenticated caller before DNS validation, which may block
    # on an attacker-controlled endpoint hostname.
    endpoint, p256dh, auth = await _validate_subscription_payload(
        payload, locale=locale
    )

    user_agent = payload.user_agent or request.headers.get("user-agent") or ""
    user_agent = user_agent.strip()
    if len(user_agent) > 512:
        user_agent = user_agent[:512]

    now = datetime.now(UTC)
    subscription: PushSubscription | None = None
    max_attempts = 3

    logger.info(
        "push.subscribe.start",
        extra={
            "endpoint_fingerprint": _endpoint_fingerprint(endpoint),
            "user_id": caller_id,
        },
    )

    snapshot: PushSubscriptionOut | None = None
    for attempt in range(max_attempts):
        try:
            existing = await _locked_subscription_for_binding(
                db, endpoint=endpoint, user_id=caller_id
            )
            await _require_live_sign_in(db, sign_in_id, locale=locale)

            logger.debug(
                "push.subscribe.attempt",
                extra={
                    "attempt": attempt + 1,
                    "existing": existing is not None,
                    "endpoint_fingerprint": _endpoint_fingerprint(endpoint),
                },
            )

            if existing:
                subscription = existing
            else:
                subscription = PushSubscription(
                    endpoint=endpoint, created_at=now, topics=[]
                )
                db.add(subscription)

            await _bind_subscription_to_user(
                db,
                subscription,
                user_id=caller_id,
                p256dh=p256dh,
                auth=auth,
                user_agent=user_agent,
                now=now,
                requested_topics=payload.topics,
                is_existing=existing is not None,
                session_id=sign_in_id,
            )
            snapshot = await _commit_subscription_snapshot(db, subscription)
            logger.info(
                "push.subscribe.success",
                extra={
                    "attempt": attempt + 1,
                    "subscription_id": snapshot.id,
                    "endpoint_fingerprint": _endpoint_fingerprint(endpoint),
                },
            )
            break
        except (IntegrityError, StaleDataError, _SubscriptionOwnerChanged) as e:
            logger.warning(
                "push.subscribe.integrity_error",
                extra={
                    "attempt": attempt + 1,
                    "error_type": type(e).__name__,
                    "endpoint_fingerprint": _endpoint_fingerprint(endpoint),
                },
            )
            await db.rollback()

            if attempt < max_attempts - 1:
                await asyncio.sleep(0.05 * (attempt + 1))
                continue

            try:
                existing = await _locked_subscription_for_binding(
                    db, endpoint=endpoint, user_id=caller_id
                )
                await _require_live_sign_in(db, sign_in_id, locale=locale)
                if existing:
                    await _bind_subscription_to_user(
                        db,
                        existing,
                        user_id=caller_id,
                        p256dh=p256dh,
                        auth=auth,
                        user_agent=user_agent,
                        now=now,
                        requested_topics=payload.topics,
                        is_existing=True,
                        session_id=sign_in_id,
                    )
                    snapshot = await _commit_subscription_snapshot(db, existing)
                    logger.info(
                        "push.subscribe.recovered",
                        extra={
                            "subscription_id": snapshot.id,
                            "endpoint_fingerprint": _endpoint_fingerprint(endpoint),
                        },
                    )
                else:
                    logger.warning(
                        "push.subscribe.not_found_after_error",
                        extra={
                            "endpoint_fingerprint": _endpoint_fingerprint(endpoint),
                            "user_id": caller_id,
                        },
                    )
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail={
                            "error": "duplicate_endpoint",
                            "message": translate(
                                "errors.push.subscription_exists", locale=locale
                            ),
                        },
                    ) from e
            except (
                IntegrityError,
                StaleDataError,
                _SubscriptionOwnerChanged,
            ) as final_error:
                await db.rollback()
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail={
                        "error": "duplicate_endpoint",
                        "message": translate(
                            "errors.push.subscription_exists", locale=locale
                        ),
                    },
                ) from final_error
            except DBAPIError as final_error:
                if not _is_postgres_deadlock(final_error):
                    raise
                await db.rollback()
                raise
        except DBAPIError as error:
            if not _is_postgres_deadlock(error):
                raise
            await db.rollback()
            logger.warning(
                "push.subscribe.deadlock",
                extra={
                    "attempt": attempt + 1,
                    "endpoint_fingerprint": _endpoint_fingerprint(endpoint),
                },
            )
            if attempt == max_attempts - 1:
                raise
            await asyncio.sleep(0.05 * (attempt + 1))

    if snapshot is None:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail={
                "error": "subscription_failed",
                "message": "Failed to create subscription",
            },
        )

    return snapshot


@router.patch("/subscribe/topics", response_model=PushSubscriptionOut)
@inject
async def update_subscription_topics(
    payload: PushSubscriptionTopicsUpdate,
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    user: Annotated[User, Depends(get_current_user_from_dishka)],
) -> PushSubscriptionOut:
    caller_id = user.id
    locale = resolve_locale(request=request, user=user)
    client_host = resolve_client_ip(request) if request.client else None
    try:
        await enforce_rate_limit(
            identifier=f"user:{caller_id}",
            limit=20,
            window_seconds=60,
            strategy=get_default_strategy("push:topics:user"),
        )
        if client_host:
            await enforce_rate_limit(
                identifier=f"ip:{client_host}",
                limit=60,
                window_seconds=60,
                strategy=get_default_strategy("push:topics:ip"),
            )
    except RateLimitExceeded as exc:
        info: RateLimitInfo = exc.info
        retry_after = max(0, int(info.retry_after))
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail={
                "error": "rate_limited",
                "message": translate("errors.rate_limit.push_subscribe", locale=locale),
                "retry_after": retry_after,
            },
            headers={"Retry-After": str(retry_after)},
        ) from None

    endpoint = payload.endpoint.strip()
    if not endpoint:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "error": "invalid_subscription",
                "message": translate(
                    "notifications.push.validation.endpoint_required", locale=locale
                ),
            },
        )

    attempt = 0
    while True:
        try:
            await _lock_subscription_owners(db, {caller_id})
            subscription = (
                await db.execute(
                    select(PushSubscription)
                    .where(
                        PushSubscription.endpoint == endpoint,
                        PushSubscription.user_id == caller_id,
                    )
                    .with_for_update()
                    .execution_options(populate_existing=True)
                )
            ).scalar_one_or_none()
            if not subscription:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail={
                        "error": "subscription_not_found",
                        "message": translate(
                            "errors.push.subscription_not_found", locale=locale
                        ),
                    },
                )

            normalized_topics = await synchronize_user_topics(
                db,
                user_id=caller_id,
                topics=payload.topics,
            )
            subscription.topics = list(normalized_topics)
            subscription.last_seen_at = datetime.now(UTC)
            return await _commit_subscription_snapshot(db, subscription)
        except DBAPIError as error:
            if not _is_postgres_deadlock(error):
                raise
            await db.rollback()
            attempt += 1
            logger.warning(
                "push.topics.deadlock",
                extra={
                    "attempt": attempt,
                    "endpoint_fingerprint": _endpoint_fingerprint(endpoint),
                },
            )
            if attempt >= 3:
                raise
            await asyncio.sleep(0.05 * attempt)


@router.post("/unsubscribe")
@inject
async def unsubscribe(
    payload: PushSubscriptionDelete,
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    user: Annotated[User, Depends(get_current_user_from_dishka)],
) -> dict[str, bool]:
    locale = resolve_locale(request=request, user=user)
    endpoint = payload.endpoint.strip()
    if not endpoint:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "error": "invalid_subscription",
                "message": translate(
                    "notifications.push.validation.endpoint_required", locale=locale
                ),
            },
        )

    client_host = resolve_client_ip(request) if request.client else None
    try:
        await enforce_rate_limit(
            identifier=f"user:{user.id}",
            limit=20,
            window_seconds=60,
            strategy=get_default_strategy("push:unsubscribe:user"),
        )
        if client_host:
            await enforce_rate_limit(
                identifier=f"ip:{client_host}",
                limit=60,
                window_seconds=60,
                strategy=get_default_strategy("push:unsubscribe:ip"),
            )
    except RateLimitExceeded as exc:
        info: RateLimitInfo = exc.info
        retry_after = max(0, int(info.retry_after))
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail={
                "error": "rate_limited",
                "message": translate(
                    "errors.rate_limit.push_unsubscribe", locale=locale
                ),
                "retry_after": retry_after,
            },
            headers={"Retry-After": str(retry_after)},
        ) from None

    # ADR-041: removing a device never changes the user's canonical topics.
    removed_id = (
        await db.execute(
            delete(PushSubscription)
            .where(
                PushSubscription.endpoint == endpoint,
                PushSubscription.user_id == user.id,
            )
            .returning(PushSubscription.id)
        )
    ).scalar_one_or_none()
    if removed_id is None:
        return {"ok": True, "removed": False}
    await db.commit()
    return {"ok": True, "removed": True}


@router.get("/topics", response_model=PushTopicsResponse, responses=UNAUTHENTICATED)
@inject
async def get_push_topics(
    db: FromDishka[AsyncDatabaseSession],
    user: Annotated[User, Depends(get_current_user_from_dishka)],
) -> PushTopicsResponse:
    record = (
        await db.execute(select(UserPushTopic).where(UserPushTopic.user_id == user.id))
    ).scalar_one_or_none()
    allowed = get_allowed_topics(settings)
    topics = sort_topics(
        record.topics if record else [],
        allowed_topics=allowed,
    )
    endpoints = await db.execute(
        select(PushSubscription.endpoint).where(PushSubscription.user_id == user.id)
    )
    return PushTopicsResponse(
        allowed=allowed,
        topics=topics,
        has_preferences=record is not None,
        updated_at=record.updated_at if record else None,
        device_fingerprints=sorted(map(_endpoint_fingerprint, endpoints.scalars())),
    )


@router.post("/test", response_model=SendTestResponse)
@inject
async def send_test(
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    user: Annotated[User, Depends(get_current_admin_user_from_dishka)],
    payload: PushTestRequest | None = None,
) -> SendTestResponse:
    locale = resolve_locale(request=request, user=user)

    vapid_ready = bool(settings.VAPID_PRIVATE_KEY and settings.VAPID_PUBLIC_KEY)
    allow_missing_credentials = str(settings.environment).lower() in {
        "test",
        "testing",
    }
    if not vapid_ready and not allow_missing_credentials:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=translate("errors.push.not_configured", locale=locale),
        )

    client_host = resolve_client_ip(request) if request and request.client else None
    try:
        await enforce_rate_limit(
            identifier=f"user:{user.id}",
            limit=5,
            window_seconds=60,
            strategy=get_default_strategy("push:test:user"),
        )
        if client_host:
            await enforce_rate_limit(
                identifier=f"ip:{client_host}",
                limit=15,
                window_seconds=60,
                strategy=get_default_strategy("push:test:ip"),
            )
    except RateLimitExceeded as exc:
        info: RateLimitInfo = exc.info
        retry_after = max(0, int(info.retry_after))
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail={
                "error": "rate_limited",
                "message": translate("errors.rate_limit.push_test", locale=locale),
                "retry_after": retry_after,
            },
            headers={"Retry-After": str(retry_after)},
        ) from exc

    target_id = payload.user_id if payload and payload.user_id else user.id
    target = await db.get(User, target_id)
    if not target:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={
                "error": "user_not_found",
                "message": translate("errors.users.not_found", locale=locale),
            },
        )

    subscriptions = (
        (
            await db.execute(
                push_subscription_query().where(PushSubscription.user_id == target.id)
            )
        )
        .scalars()
        .all()
    )
    if not subscriptions:
        return SendTestResponse(
            total=0,
            sent=0,
            removed=0,
            failed=0,
            detail=translate("notifications.push.test.no_subscriptions", locale=locale),
        )

    normalized_topic = normalize_topic(payload.topic if payload else None) or "system"
    base_url = payload.url if payload and payload.url else settings.app_base_url_clean
    title = (
        payload.title
        if payload and "title" in payload.model_fields_set and payload.title
        else translate("notifications.push.test.title_default", locale=locale)
    )
    body = (
        payload.body
        if payload and "body" in payload.model_fields_set and payload.body
        else translate("notifications.push.test.body_default", locale=locale)
    )
    message: dict[str, Any] = {
        "title": title,
        "body": body,
        "url": base_url,
    }
    message["topic"] = normalized_topic

    optional_fields = ("tag", "badge", "ttl", "urgency", "actions", "data")
    if payload:
        for field in optional_fields:
            value = getattr(payload, field, None)
            if value is not None:
                if field == "actions":
                    message[field] = [
                        action.model_dump(exclude_none=True) for action in value
                    ]
                else:
                    message[field] = value
    _mark_announcement(message)

    results = await deliver_and_process_push_results(
        subscriptions,
        message,
        topic=normalized_topic,
        concurrency=20,
        # Keep the router-level dependency injectable for focused tests and
        # preserve the shared push fan-out implementation.
        deliverer=deliver_push_to_subscriptions,
    )
    summary = _aggregate_results(
        results,
        failure_detail=translate("notifications.push.test_failure", locale=locale),
    )
    logger.info(
        "push.test.summary",
        extra={
            "user_id": user.id,
            "target_user_id": target.id,
            "sent": summary.sent,
            "removed": summary.removed,
            "failed": summary.failed,
        },
    )
    return summary


async def _load_topic_preferences(
    db: AsyncDatabaseSession, user_id: uuid.UUID
) -> UserPushTopic | None:
    """Read the saved preference row itself, never the noload relationship.

    When an admin targets their own account, the authenticated ``User`` is
    already in the session identity map with ``push_topic_preferences``
    resolved to ``None`` by ``lazy="noload"``. Neither ``selectinload`` nor
    ``refresh`` repopulates it, so the response would report no saved
    preference although the row exists.
    """
    return (
        await db.execute(
            select(UserPushTopic)
            .where(UserPushTopic.user_id == user_id)
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()


@router.get("/admin/topics/{user_id}", response_model=AdminUserTopicsResponse)
@inject
async def admin_get_user_topics(
    user_id: uuid.UUID,
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    user: Annotated[User, Depends(get_current_admin_user_from_dishka)],
) -> AdminUserTopicsResponse:
    locale = resolve_locale(request=request, user=user)
    target = (
        await db.execute(select(User).where(User.id == user_id))
    ).scalar_one_or_none()
    if not target:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={
                "error": "user_not_found",
                "message": translate("errors.users.not_found", locale=locale),
            },
        )
    record = await _load_topic_preferences(db, target.id)
    allowed = get_allowed_topics(settings)
    topics = sort_topics(record.topics if record else [], allowed_topics=allowed)
    return AdminUserTopicsResponse(
        user_id=target.id,
        email=target.email,
        topics=topics,
        allowed_topics=allowed,
        updated_at=getattr(record, "updated_at", None),
    )


@router.put("/admin/topics/{user_id}", response_model=AdminUserTopicsResponse)
@inject
async def admin_update_user_topics(
    user_id: uuid.UUID,
    payload: AdminUserTopicsUpdate,
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    user: Annotated[User, Depends(get_current_admin_user_from_dishka)],
) -> AdminUserTopicsResponse:
    locale = resolve_locale(request=request, user=user)
    target = (
        await db.execute(select(User).where(User.id == user_id).with_for_update())
    ).scalar_one_or_none()
    if not target:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={
                "error": "user_not_found",
                "message": translate("errors.users.not_found", locale=locale),
            },
        )
    allowed = get_allowed_topics(settings)
    normalized_topics = await synchronize_user_topics(
        db,
        user_id=target.id,
        topics=payload.topics,
    )
    await db.commit()
    record = await _load_topic_preferences(db, target.id)
    topics = sort_topics(normalized_topics, allowed_topics=allowed)
    return AdminUserTopicsResponse(
        user_id=target.id,
        email=target.email,
        topics=topics,
        allowed_topics=allowed,
        updated_at=getattr(record, "updated_at", None),
    )


@router.post("/admin/disable-user", deprecated=True)
@inject
async def disable_user_push(
    payload: DisableUserPushRequest,
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    user: Annotated[User, Depends(get_current_admin_user_from_dishka)],
) -> dict[str, int | bool]:
    locale = resolve_locale(request=request, user=user)

    target = await db.get(User, payload.user_id, with_for_update=True)
    if not target:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={
                "error": "user_not_found",
                "message": translate("errors.users.not_found", locale=locale),
            },
        )

    existing = (
        (
            await db.execute(
                select(PushSubscription.id).where(PushSubscription.user_id == target.id)
            )
        )
        .scalars()
        .all()
    )
    if not existing:
        return {"ok": True, "removed": 0}

    await db.execute(
        delete(PushSubscription).where(PushSubscription.user_id == target.id)
    )
    await db.commit()
    logger.info(
        "push.admin.disable_all",
        extra={
            "user_id": user.id,
            "target_user_id": target.id,
            "removed": len(existing),
        },
    )
    return {"ok": True, "removed": len(existing)}


@router.post("/admin/releases", response_model=ReleaseAnnouncementResponse)
@inject
async def announce_platform_release(
    data: ReleaseAnnouncementRequest,
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    user: Annotated[User, Depends(get_current_admin_user_from_dishka)],
) -> ReleaseAnnouncementResponse:
    """Announce a released platform version once to every active user."""
    locale = resolve_locale(request=request, user=user)
    try:
        await enforce_rate_limit(
            strategy=get_default_strategy(),
            identifier=f"notifications:release:{user.id}",
            limit=5,
            window_seconds=3600,
        )
    except RateLimitExceeded as exc:
        retry_after = max(0, int(exc.info.retry_after))
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail={
                "error": "rate_limited",
                "message": translate("errors.rate_limit.push_broadcast", locale=locale),
                "retry_after": retry_after,
            },
            headers={"Retry-After": str(retry_after)},
        ) from None

    result = await announce_release(
        db,
        version=data.version,
        notes={"ru": data.notes_ru, "en": data.notes_en},
    )
    await db.commit()
    logger.info(
        "notifications.release.announced",
        extra={
            "user_id": user.id,
            "version": result.version,
            "created": result.created,
            "already_announced": result.already_announced,
        },
    )
    return ReleaseAnnouncementResponse(
        version=result.version,
        created=result.created,
        already_announced=result.already_announced,
    )


@router.post("/broadcast", deprecated=True, response_model=SendTestResponse)
@inject
async def broadcast(
    data: NotifyBody,
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    user: Annotated[User, Depends(get_current_admin_user_from_dishka)],
) -> SendTestResponse:
    locale = resolve_locale(request=request, user=user)
    # Auth check BEFORE rate limit — prevents unauthenticated users
    # from exhausting the admin's rate-limit budget.
    vapid_ready = bool(settings.VAPID_PRIVATE_KEY and settings.VAPID_PUBLIC_KEY)
    allow_missing_credentials = settings.is_testing_environment
    if not vapid_ready and not allow_missing_credentials:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=translate("errors.push.not_configured", locale=locale),
        )

    # Rate limit broadcast — max 5 per hour to prevent DB/WebPush saturation
    try:
        await enforce_rate_limit(
            strategy=get_default_strategy(),
            identifier=f"push:broadcast:{user.id}",
            limit=5,
            window_seconds=3600,
        )
    except RateLimitExceeded as exc:
        retry_after = max(0, int(exc.info.retry_after))
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail={
                "error": "rate_limited",
                "message": translate("errors.rate_limit.push_broadcast", locale=locale),
                "retry_after": retry_after,
            },
            headers={"Retry-After": str(retry_after)},
        ) from None

    topic = normalize_topic(data.topic)
    payload = data.model_dump(exclude_none=True)
    if topic:
        payload["topic"] = topic
    else:
        payload.pop("topic", None)
    _mark_announcement(payload)

    # Stream subscriptions in batches to avoid loading all ORM objects at once.
    # Accumulate integer counters per batch so peak memory stays strictly bounded
    # at BROADCAST_BATCH_SIZE regardless of total subscription count.
    _BROADCAST_BATCH_SIZE = 500
    total = 0
    sent = 0
    removed = 0
    failed = 0
    last_subscription_id: uuid.UUID | None = None

    while True:
        statement = push_subscription_query().order_by(PushSubscription.id)
        if last_subscription_id is not None:
            # Keyset pagination remains correct when the previous batch's
            # result processing removed stale subscriptions in a separate
            # transaction; offset pagination would skip rows after deletes.
            statement = statement.where(PushSubscription.id > last_subscription_id)
        statement = statement.limit(_BROADCAST_BATCH_SIZE)
        batch = (await db.execute(statement)).scalars().all()
        if not batch:
            break

        batch_results = await deliver_and_process_push_results(
            batch,
            payload,
            topic=topic,
            concurrency=50,
            deliverer=deliver_push_to_subscriptions,
        )
        total += len(batch_results)
        sent += sum(1 for r in batch_results if r.status == "sent")
        removed += sum(1 for r in batch_results if r.status == "gone")
        failed += sum(1 for r in batch_results if r.status == "error")
        last_raw_id = getattr(batch[-1], "id", None)
        try:
            last_subscription_id = uuid.UUID(str(last_raw_id))
        except (AttributeError, TypeError, ValueError):
            # A malformed fixture/provider object must not create a runaway
            # loop.  The normal ORM path always supplies a UUID primary key.
            break
        # Yield to the event loop between batches so other requests are not starved.
        await asyncio.sleep(0)
    failure_detail = translate("notifications.push.broadcast_failure", locale=locale)
    summary = SendTestResponse(
        total=total,
        sent=sent,
        removed=removed,
        failed=failed,
        detail=failure_detail if (total and sent == 0 and failed) else None,
    )
    logger.info(
        "push.broadcast.summary",
        extra={
            "user_id": user.id,
            "total": summary.total,
            "sent": summary.sent,
            "removed": summary.removed,
            "failed": summary.failed,
        },
    )
    return summary
