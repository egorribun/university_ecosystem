"""Notification delivery functionality.

This module handles the creation and delivery of notifications to users,
including push notification sending via web push.
"""

from __future__ import annotations

import asyncio
import datetime as dt
import uuid
from collections import defaultdict
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC
from itertools import batched
from typing import TYPE_CHECKING, Any, cast

from fastapi.encoders import jsonable_encoder
from sqlalchemy import delete, insert, select, tuple_
from sqlalchemy.dialects.postgresql import insert as postgresql_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.orm import selectinload

from app.core import metrics
from app.core.config import settings
from app.core.logging import get_logger
from app.core.notification_contract import (
    build_notification_metadata,
    infer_notification_topic,
)
from app.core.tenant import capture_tenant_id
from app.models import (
    Notification,
    NotificationDelivery,
    NotificationDeliveryOnce,
    PushSubscription,
    User,
)
from app.services import stats_cache
from app.services import webpush as webpush_module
from app.services.notifications.core import (
    _build_delivery_row,
    _coerce_optional_text,
    _normalize_translation_map,
)
from app.services.notifications.quiet_hours import prepare_push_payload_for_user
from app.services.push_topics import (
    IN_LIST_CHUNK,
    filter_user_ids_by_topic,
    normalize_topic,
    subscription_supports_topic,
)
from app.services.recipient_language import subscription_languages
from app.services.webpush import WebPushResult
from app.utils.uuid_v7 import generate_uuid7

if TYPE_CHECKING:
    from sqlalchemy import Table
    from sqlalchemy.dialects.postgresql import Insert as PostgreSQLInsert
    from sqlalchemy.dialects.sqlite import Insert as SQLiteInsert
    from sqlalchemy.sql import Select

    from app.core.protocols import AsyncDatabaseSession as AsyncSession

logger = get_logger(__name__)

# asyncpg and SQLite both reject a statement with more than 32767 bind parameters.
# Stay well below the cap so a statement that also binds filter values still fits.
_MAX_BIND_PARAMETERS = 30_000
# Notifications per ``NotificationsRequested`` event. A dispatch has a 10 s budget
# and Web Push runs 30 sends at once at 0.3-0.8 s each, so one event may carry only
# a few hundred sends.
NOTIFICATION_EVENT_BATCH_SIZE = 50
# Notifications per delivery transaction inside one event. Row locks, claims and the
# delivery journal commit after every chunk: a cut-off dispatch repeats at most the
# chunk in flight, and no transaction stays open across more than a few seconds of
# network sends.
_REDELIVERY_CHUNK_SIZE = 25


def _bind_parameters_per_row(model: type[Any], row: Mapping[str, Any]) -> int:
    """Count the bind parameters one row spends in a multi-row INSERT.

    A column missing from ``row`` still binds when it has a Python-side default
    that is evaluated for the statement (not a SQL expression or a sequence).
    """

    table = cast("Table", model.__table__)
    defaulted = sum(
        1
        for column in table.columns
        if column.key not in row
        and column.default is not None
        and not column.default.is_clause_element
        and not column.default.is_sequence
    )
    return len(row) + defaulted


def _rows_per_statement(model: type[Any], row: Mapping[str, Any]) -> int:
    return max(1, _MAX_BIND_PARAMETERS // _bind_parameters_per_row(model, row))


async def _insert_rows(
    db: AsyncSession, model: type[Any], rows: Sequence[Mapping[str, Any]]
) -> None:
    """Insert ``rows`` in statements that stay under the driver's parameter cap.

    Every statement runs in the caller's transaction, so the rows remain atomic.
    """

    if not rows:
        return
    for batch in batched(rows, _rows_per_statement(model, rows[0]), strict=False):
        await db.execute(insert(model).values(list(batch)))


@dataclass(frozen=True, slots=True)
class NotificationRedeliveryOutcome:
    """Persisted result of one outbox-driven delivery attempt."""

    sent: int = 0
    already_delivered: int = 0
    terminal_failures: int = 0
    retryable_failures: int = 0

    def __add__(
        self, other: NotificationRedeliveryOutcome
    ) -> NotificationRedeliveryOutcome:
        return NotificationRedeliveryOutcome(
            sent=self.sent + other.sent,
            already_delivered=self.already_delivered + other.already_delivered,
            terminal_failures=self.terminal_failures + other.terminal_failures,
            retryable_failures=self.retryable_failures + other.retryable_failures,
        )


class NotificationRedeliveryError(RuntimeError):
    """Signal retryable Web Push failures to the transactional outbox worker."""

    def __init__(self, outcome: NotificationRedeliveryOutcome) -> None:
        self.outcome = outcome
        super().__init__(
            f"Web Push redelivery has {outcome.retryable_failures} retryable failure(s)"
        )


def _is_push_configured() -> bool:
    """Return True when VAPID credentials are available for push delivery."""
    return bool(settings.VAPID_PRIVATE_KEY and settings.VAPID_PUBLIC_KEY)


def push_subscription_query() -> Select[tuple[PushSubscription]]:
    """Load push preferences even when the User identity is already in-session.

    User preference relationships use ``lazy="noload"``.  ``populate_existing``
    lets the select-in loaders replace the cached ``None``/empty values while
    retaining the session's normal autoflush behavior.
    """
    return (
        select(PushSubscription)
        .where(PushSubscription.user.has(User.is_active.is_(True)))
        .options(
            selectinload(PushSubscription.user).options(
                selectinload(User.push_topic_preferences),
                selectinload(User.preferences),
            )
        )
        .execution_options(populate_existing=True)
    )


# Re-export for backward compatibility (used in _send_push)
send_web_push = webpush_module.send_web_push


async def _process_canonical_push_results(
    results: Sequence[WebPushResult],
) -> list[WebPushResult]:
    """Coalesce provider results and await their durable side effects."""

    # Side effects need each binding's result, even when an older binding of
    # the same subscription also appeared in this batch.
    await webpush_module.process_push_results(list(results))
    canonical_results = webpush_module.coalesce_push_results(list(results))
    return canonical_results


async def deliver_and_process_push_results(
    subscriptions: Sequence[PushSubscription],
    payload: Mapping[str, Any],
    *,
    topic: str | None,
    concurrency: int = 50,
    deliverer: Callable[..., Awaitable[list[WebPushResult]]] | None = None,
) -> list[WebPushResult]:
    """Deliver a push batch and apply the canonical result side effects.

    Every producer (including the test push and release announcements) must use
    this boundary so terminal (404/410) subscriptions are removed and
    successful subscriptions receive a ``last_seen_at`` update.  ``deliverer``
    is injectable for tests and for callers that already have a specialised
    sender; the default is the shared subscription fan-out implementation.

    Result processing is deliberately awaited before returning.  This keeps
    admin responses honest (a success is not reported before cleanup has
    committed) and means a processing failure propagates to the caller instead
    of being mistaken for a delivered notification.
    """

    if deliverer is None:
        # Import lazily to keep the notification package import graph acyclic:
        # ``push_service`` imports ``WebPushResult`` from ``webpush``.
        from app.services.push_service import deliver_push_to_subscriptions

        deliverer = deliver_push_to_subscriptions

    results = await deliverer(
        subscriptions,
        dict(payload),
        topic=topic,
        concurrency=concurrency,
    )
    return await _process_canonical_push_results(results)


def only_active_users(stmt: Select[Any]) -> Select[Any]:
    """Limit a user selection to accounts that are currently active."""

    return stmt.where(User.is_active.is_(True))


def _unique_notification_ids(values: Sequence[uuid.UUID | str]) -> list[uuid.UUID]:
    """Return valid notification UUIDs once, retaining their event order."""

    identifiers: list[uuid.UUID] = []
    seen: set[uuid.UUID] = set()
    for value in values:
        try:
            identifier = uuid.UUID(str(value))
        except (AttributeError, TypeError, ValueError):
            logger.warning("Ignoring invalid notification id in outbox event")
            continue
        if identifier not in seen:
            seen.add(identifier)
            identifiers.append(identifier)
    return identifiers


WEB_PUSH_CHANNEL = "webpush"


async def _claim_web_push_deliveries(
    db: AsyncSession,
    pairs: Sequence[tuple[uuid.UUID, uuid.UUID]],
) -> set[tuple[uuid.UUID, uuid.UUID]]:
    """Insert one claim per (notification, subscription) and return the new claims.

    The claim ledger has no ``attempted_at`` in its key, so a second claim
    for the same pair conflicts. ``ON CONFLICT DO NOTHING`` turns that conflict into
    a silent skip, and the caller sends only the pairs returned here.
    """

    if not pairs:
        return set()
    rows = [
        {
            "id": generate_uuid7(),
            "notification_id": notification_id,
            "subscription_id": subscription_id,
            "channel": WEB_PUSH_CHANNEL,
        }
        for notification_id, subscription_id in pairs
    ]
    dialect = db.get_bind().dialect.name
    claim: PostgreSQLInsert | SQLiteInsert
    claimed_pairs: set[tuple[uuid.UUID, uuid.UUID]] = set()
    for batch in batched(
        rows, _rows_per_statement(NotificationDeliveryOnce, rows[0]), strict=False
    ):
        if dialect == "postgresql":
            claim = postgresql_insert(NotificationDeliveryOnce).values(list(batch))
        elif dialect == "sqlite":
            claim = sqlite_insert(NotificationDeliveryOnce).values(list(batch))
        else:
            raise RuntimeError("Web Push delivery claims require PostgreSQL or SQLite")
        claimed = await db.execute(
            claim.on_conflict_do_nothing().returning(
                NotificationDeliveryOnce.notification_id,
                NotificationDeliveryOnce.subscription_id,
            )
        )
        claimed_pairs.update(
            (uuid.UUID(str(notification_id)), uuid.UUID(str(subscription_id)))
            for notification_id, subscription_id in claimed.all()
        )
    return claimed_pairs


async def _release_web_push_claims(
    db: AsyncSession,
    pairs: Sequence[tuple[uuid.UUID, uuid.UUID]],
) -> None:
    """Drop claims whose send did not succeed so a later attempt can retry them."""

    if not pairs:
        return
    # Each pair binds notification, subscription and channel.
    for batch in batched(pairs, max(1, _MAX_BIND_PARAMETERS // 3), strict=False):
        await db.execute(
            delete(NotificationDeliveryOnce).where(
                tuple_(
                    NotificationDeliveryOnce.notification_id,
                    NotificationDeliveryOnce.subscription_id,
                    NotificationDeliveryOnce.channel,
                ).in_(
                    [
                        (notification_id, subscription_id, WEB_PUSH_CHANNEL)
                        for notification_id, subscription_id in batch
                    ]
                )
            )
        )


async def redeliver_notifications(
    db: AsyncSession,
    *,
    notification_ids: Sequence[uuid.UUID | str],
    channel: str = "push",
    payload_data: Mapping[str, Any] | None = None,
    actions: Sequence[Mapping[str, Any]] | None = None,
) -> NotificationRedeliveryOutcome:
    """Deliver stored notifications and persist an idempotency journal.

    Delivery is at-least-once: a crash after provider acceptance but before the
    journal commits can repeat a push. Committed successful pairs are not sent
    again. The ids are processed in bounded chunks and every chunk commits its
    claims and journal before the next one starts, so a dispatch that is cut off
    keeps the finished chunks and its retry sends only the rest. PostgreSQL row
    locks serialize overlapping events, and successful claims plus failed-attempt
    evidence commit before subscription post-processing so a cleanup error cannot
    erase delivery progress. The caller supplies a dedicated delivery session;
    this function commits that session.
    """

    if channel != "push":
        raise ValueError(f"Unsupported notification delivery channel: {channel!r}")
    identifiers = _unique_notification_ids(notification_ids)
    if not identifiers:
        return NotificationRedeliveryOutcome()
    if not _is_push_configured():
        # Push is switched off: there is nothing to send and nothing to retry.
        # A retry signal would end every queued batch in the dead letters; the
        # in-app rows are already stored.
        logger.info(
            "web_push_not_configured_redelivery_skipped",
            notification_count=len(identifiers),
        )
        return NotificationRedeliveryOutcome()

    outcome = NotificationRedeliveryOutcome()
    for chunk in batched(identifiers, _REDELIVERY_CHUNK_SIZE, strict=False):
        outcome += await _redeliver_chunk(
            db, list(chunk), payload_data=payload_data, actions=actions
        )
    return outcome


def _has_english_action_title(actions: Sequence[Mapping[str, Any]] | None) -> bool:
    """Return whether any push action carries an English title."""
    return bool(
        actions
        and any(
            isinstance(action.get("title_en"), str) and action["title_en"].strip()
            for action in actions
        )
    )


def _localize_push_actions(
    actions: Sequence[Mapping[str, Any]], *, english: bool
) -> list[dict[str, Any]]:
    """Copy push actions with localized titles and without ``title_en``."""
    localized: list[dict[str, Any]] = []
    for action in actions:
        item = {key: value for key, value in action.items() if key != "title_en"}
        title_en = action.get("title_en")
        if english and isinstance(title_en, str) and title_en.strip():
            item["title"] = title_en
        localized.append(item)
    return localized


async def _redeliver_chunk(
    db: AsyncSession,
    identifiers: list[uuid.UUID],
    *,
    payload_data: Mapping[str, Any] | None,
    actions: Sequence[Mapping[str, Any]] | None,
) -> NotificationRedeliveryOutcome:
    """Send one bounded chunk of notifications and commit its journal."""

    notification_rows = await db.execute(
        select(Notification)
        .where(Notification.id.in_(identifiers))
        .order_by(Notification.id)
        .with_for_update()
    )
    notifications = list(notification_rows.scalars().all())
    if not notifications:
        return NotificationRedeliveryOutcome()

    user_ids = list({uuid.UUID(str(item.user_id)) for item in notifications})
    subscription_rows = await db.execute(
        push_subscription_query().where(PushSubscription.user_id.in_(user_ids))
    )
    subscriptions_by_user: defaultdict[uuid.UUID, list[PushSubscription]] = defaultdict(
        list
    )
    subscriptions: list[PushSubscription] = []
    for subscription in subscription_rows.scalars().all():
        user_id = uuid.UUID(str(subscription.user_id))
        subscriptions_by_user[user_id].append(subscription)
        subscriptions.append(subscription)

    subscription_ids = [uuid.UUID(str(item.id)) for item in subscriptions]
    delivered_pairs: set[tuple[uuid.UUID, uuid.UUID]] = set()
    prior_attempts: dict[tuple[uuid.UUID, uuid.UUID], NotificationDelivery] = {}
    if subscription_ids:
        delivered_rows = await db.execute(
            select(NotificationDelivery)
            .where(
                NotificationDelivery.notification_id.in_(identifiers),
                NotificationDelivery.channel == "webpush",
                NotificationDelivery.subscription_id.in_(subscription_ids),
            )
            .order_by(NotificationDelivery.attempted_at.desc())
        )
        for delivery in delivered_rows.scalars().all():
            if delivery.subscription_id is None:
                continue
            pair = (
                uuid.UUID(str(delivery.notification_id)),
                uuid.UUID(str(delivery.subscription_id)),
            )
            prior_attempts.setdefault(pair, delivery)
            if delivery.status == "sent":
                delivered_pairs.add(pair)

    # Only a text that also exists in English leaves anything to choose.
    has_english_actions = _has_english_action_title(actions)
    languages: dict[uuid.UUID, str] = {}
    if has_english_actions or any(
        item.title_en or item.body_en for item in notifications
    ):
        languages = await subscription_languages(db, subscriptions)

    already_delivered = 0
    terminal_failures = 0
    candidates: list[tuple[Notification, PushSubscription, Any]] = []
    for notification in notifications:
        notification_id = uuid.UUID(str(notification.id))
        topic = normalize_topic(infer_notification_topic(notification.type))
        for subscription in subscriptions_by_user.get(
            uuid.UUID(str(notification.user_id)), []
        ):
            subscription_id = uuid.UUID(str(subscription.id))
            if (notification_id, subscription_id) in delivered_pairs:
                already_delivered += 1
                continue
            if not subscription_supports_topic(subscription, topic):
                terminal_failures += 1
                continue
            english = languages.get(subscription_id) == "en"
            title = (english and notification.title_en) or notification.title
            body = (english and notification.body_en) or notification.body
            payload: dict[str, Any] = {
                "title": title,
                "body": body or "",
                "url": notification.url or "/",
                "type": notification.type,
                "tag": str(notification_id),
                "data": build_notification_metadata(
                    notification_id=notification_id,
                    topic=topic,
                    notification_type=notification.type,
                    url=notification.url,
                    recipient_user_id=notification.user_id,
                    extra=payload_data,
                ),
            }
            if topic:
                payload["topic"] = topic
            if actions:
                payload["actions"] = _localize_push_actions(actions, english=english)
            prepared = prepare_push_payload_for_user(
                payload, getattr(subscription, "user", None)
            )
            candidates.append((notification, subscription, prepared))

    # Claim every pair before sending. A pair another attempt already
    # claimed is skipped, and it counts as already delivered.
    claimed = await _claim_web_push_deliveries(
        db,
        [
            (uuid.UUID(str(notification.id)), uuid.UUID(str(subscription.id)))
            for notification, subscription, _prepared in candidates
        ],
    )
    send_jobs: list[tuple[Notification, PushSubscription]] = []
    tasks: list[Awaitable[WebPushResult]] = []
    for notification, subscription, prepared in candidates:
        pair = (uuid.UUID(str(notification.id)), uuid.UUID(str(subscription.id)))
        if pair not in claimed:
            already_delivered += 1
            continue
        send_jobs.append((notification, subscription))
        tasks.append(webpush_module._send_push_async(subscription, prepared))

    sent = 0
    retryable_failures = 0
    delivery_rows: list[dict[str, Any]] = []
    push_results: list[WebPushResult] = []
    results: list[WebPushResult | BaseException] = []
    if tasks:
        results = await asyncio.gather(*tasks, return_exceptions=True)
        for (notification, subscription), result in zip(
            send_jobs, results, strict=True
        ):
            attempted_at = dt.datetime.now(UTC)
            notification_id = uuid.UUID(str(notification.id))
            subscription_id = uuid.UUID(str(subscription.id))
            prior_attempt = prior_attempts.get((notification_id, subscription_id))
            if isinstance(result, WebPushResult):
                push_results.append(result)
                if prior_attempt is None:
                    delivery_rows.append(
                        _build_delivery_row(
                            notification_id,
                            notification.created_at,
                            status=result.status,
                            subscription_id=subscription_id,
                            attempted_at=attempted_at,
                            delivered=result.status == "sent",
                            status_code=result.status_code,
                            detail=result.error,
                        )
                    )
                else:
                    prior_attempt.status = result.status
                    prior_attempt.delivered_at = (
                        attempted_at if result.status == "sent" else None
                    )
                    prior_attempt.status_code = result.status_code
                    prior_attempt.detail = result.error
                if result.status == "sent":
                    sent += 1
                    metrics.record_notification_delivered(
                        notification_type=str(notification.type or "unknown")
                    )
                elif result.status == "gone":
                    terminal_failures += 1
                    metrics.record_notification_failed(
                        notification_type=str(notification.type or "unknown"),
                        reason="gone",
                    )
                elif result.outcome_unknown:
                    # It may have arrived, so it is not sent again.
                    terminal_failures += 1
                    metrics.record_notification_failed(
                        notification_type=str(notification.type or "unknown"),
                        reason="error",
                    )
                else:
                    retryable_failures += 1
                    metrics.record_notification_failed(
                        notification_type=str(notification.type or "unknown"),
                        reason="error",
                    )
            else:
                retryable_failures += 1
                # Exception text may contain the subscription URL, which is a
                # bearer endpoint. Persist only its type, never its message.
                detail = f"exception:{result.__class__.__name__}"
                if prior_attempt is None:
                    delivery_rows.append(
                        _build_delivery_row(
                            notification_id,
                            notification.created_at,
                            status="error",
                            subscription_id=subscription_id,
                            attempted_at=attempted_at,
                            detail=detail,
                        )
                    )
                else:
                    prior_attempt.status = "error"
                    prior_attempt.delivered_at = None
                    prior_attempt.status_code = None
                    prior_attempt.detail = detail
                metrics.record_notification_failed(
                    notification_type=str(notification.type or "unknown"),
                    reason="exception",
                )

    # A claim outlives only a send that succeeded or may have succeeded. Any
    # other outcome releases its claim, so the outbox retry can send it again.
    await _release_web_push_claims(
        db,
        [
            (uuid.UUID(str(notification.id)), uuid.UUID(str(subscription.id)))
            for (notification, subscription), result in zip(
                send_jobs, results, strict=True
            )
            if not (
                isinstance(result, WebPushResult)
                and (result.status == "sent" or result.outcome_unknown)
            )
        ],
    )
    await _insert_rows(db, NotificationDelivery, delivery_rows)
    await db.flush()
    # Provider side effects cannot be atomic with PostgreSQL. Persist the known
    # result before another session performs subscription cleanup/last-seen work.
    await db.commit()
    if push_results:
        await _process_canonical_push_results(push_results)

    return NotificationRedeliveryOutcome(
        sent=sent,
        already_delivered=already_delivered,
        terminal_failures=terminal_failures,
        retryable_failures=retryable_failures,
    )


async def create_notifications_for_users(
    db: AsyncSession,
    *,
    title: str,
    body: str | None = None,
    title_translations: Mapping[str, Any] | None = None,
    body_translations: Mapping[str, Any] | None = None,
    type: str | None = None,
    url: str | None = None,
    dedupe_key: str | None = None,
    actions: Sequence[Mapping[str, Any]] | None = None,
    payload_data: Mapping[str, Any] | None = None,
    user_ids: Sequence[uuid.UUID],
    topic: str | None = None,
    user_filter: Callable[[Select[Any]], Select[Any]] | None = None,
    push_via_outbox_only: bool = False,
) -> int:
    """Create notifications, optionally leaving push delivery to the outbox."""
    # Fail-fast before any DB operations when push is
    # not configured.  Notification rows are still created for in-app display only;
    # the early-exit here prevents creating delivery rows with status "skipped".
    # NOTE: This guard is intentionally for "push" channel only — the function
    # always writes Notification rows for in-app display; the guard only skips the
    # push-delivery path that requires VAPID keys.
    _push_enabled = _is_push_configured()
    now = dt.datetime.now(UTC)
    uids = list({uuid.UUID(str(uid)) for uid in user_ids})
    normalized_topic = normalize_topic(topic)
    if not uids:
        return 0

    tenant_id = capture_tenant_id()
    if user_filter is not None:
        allowed_ids: set[uuid.UUID] = set()
        for id_chunk in batched(uids, IN_LIST_CHUNK, strict=False):
            filtered_rows = await db.execute(
                user_filter(select(User.id).where(User.id.in_(id_chunk)))
            )
            allowed_ids.update(
                user_id
                for user_id in filtered_rows.scalars().all()
                if user_id is not None
            )
        uids = [uid for uid in uids if uid in allowed_ids]
        if not uids:
            return 0
    uids = await filter_user_ids_by_topic(db, user_ids=uids, topic=normalized_topic)
    if not uids:
        return 0
    title_map = _normalize_translation_map(title_translations)
    body_map = _normalize_translation_map(body_translations)

    title_ru = title_map.get("ru") or str(title)
    body_ru = body_map.get("ru") or _coerce_optional_text(body)
    notification_title_en = title_map.get("en")
    notification_body_en = body_map.get("en")

    notifications_data = [
        {
            "id": generate_uuid7(),
            "user_id": uid,
            "title": title_ru,
            "title_en": notification_title_en,
            "body": body_ru,
            "body_en": notification_body_en,
            "type": type,
            "url": url,
            "dedupe_key": dedupe_key,
            "created_at": now,
            "read": False,
        }
        for uid in uids
    ]

    await _insert_rows(db, Notification, notifications_data)
    notification_ids_by_user: dict[uuid.UUID, uuid.UUID] = {
        uuid.UUID(str(row["user_id"])): cast(uuid.UUID, row["id"])
        for row in notifications_data
    }

    await db.flush()

    # The direct send and the queued request carry the same buttons: the stored
    # notification row has none, so the request is their only way to the worker.
    push_actions: list[dict[str, Any]] = []
    for action in actions or ():
        normalized = {
            key: value
            for key, value in action.items()
            if key in {"action", "title", "title_en", "icon", "url"}
        }
        if normalized.get("action") and normalized.get("title"):
            push_actions.append(normalized)

    # RED-02 (audit 2026-03-14): Record a NotificationsRequested outbox event
    # atomically with the Notification rows so the OutboxWorker can drive push
    # delivery with at-least-once semantics. Most producers still dispatch
    # directly below and use the outbox for recovery; deduplicated producers
    # leave all network delivery to the worker after their transaction commits.
    # Without Web Push keys there is nothing to deliver: a request queued then
    # would fail every retry and end in the dead-letter queue. The rows above
    # are the in-app notification and are written either way.
    if _push_enabled:
        from app.core.events import NotificationsRequested
        from app.models.domain_events import StoredEvent

        # One event per bounded batch: the outbox dispatches each under its own
        # timeout and retry budget, so a broadcast never becomes one event that
        # cannot finish its sends in time.
        for id_batch in batched(
            (str(v) for v in notification_ids_by_user.values()),
            NOTIFICATION_EVENT_BATCH_SIZE,
            strict=False,
        ):
            event_payload: dict[str, Any] = {
                "_schema_version": 1,
                "notification_ids": list(id_batch),
                "channel": "push",
            }
            if push_via_outbox_only:
                event_payload["payload_data"] = (
                    jsonable_encoder(dict(payload_data)) if payload_data else None
                )
            if push_actions:
                event_payload["actions"] = push_actions
            outbox_event = StoredEvent(
                event_type=NotificationsRequested.EVENT_TYPE,
                aggregate_type="NotificationBatch",
                aggregate_id=str(uuid.uuid4()),
                payload=event_payload,
            )
            if tenant_id is not None:
                outbox_event.metadata_ = {"tenant_id": tenant_id}
            db.add(outbox_event)

    if notification_ids_by_user and type == "grade":
        await stats_cache.invalidate_user_stats_cache(
            user_ids=list(notification_ids_by_user.keys()),
            kinds=("grades",),
        )

    if push_via_outbox_only:
        return len(notification_ids_by_user)

    delivery_rows: list[dict[str, Any]] = []

    if not _push_enabled:
        # VAPID check was evaluated at function entry; log here where
        # the push path would have started so the debug context is informative.
        logger.debug(
            "Push delivery skipped: VAPID credentials not configured "
            "(notifications created in DB for in-app display only)"
        )
        return len(notification_ids_by_user)

    # Single batch IN query scoped to the users
    # that actually received notification rows (notification_ids_by_user.keys()),
    # not the full uids list which may include users blocked by user_filter.
    # Results are grouped into a defaultdict so multiple push subscriptions per
    # user are handled correctly without per-user round-trips.
    inserted_user_ids = list(notification_ids_by_user.keys())
    subs_by_user: defaultdict[uuid.UUID, list[PushSubscription]] = defaultdict(list)
    for id_chunk in batched(inserted_user_ids, IN_LIST_CHUNK, strict=False):
        subs_result = await db.execute(
            push_subscription_query().where(PushSubscription.user_id.in_(id_chunk))
        )
        for _sub in subs_result.scalars():
            _sub_user_id = getattr(_sub, "user_id", None)
            if _sub_user_id is not None:
                subs_by_user[uuid.UUID(str(_sub_user_id))].append(_sub)
    subs = [sub for sub_list in subs_by_user.values() for sub in sub_list]

    if not subs:
        attempt_ts = dt.datetime.now(UTC)
        for nid in notification_ids_by_user.values():
            delivery_rows.append(
                _build_delivery_row(
                    nid,
                    now,
                    status="skipped_no_subscription",
                    attempted_at=attempt_ts,
                )
            )
    else:
        base_payload: dict[str, Any] = {
            "title": title,
            "body": body or "",
            "url": url or "/",
            "type": type or None,
        }
        if normalized_topic:
            base_payload["topic"] = normalized_topic

        send_jobs: list[tuple[Any, Any]] = []
        tasks: list[Awaitable[WebPushResult]] = []
        has_english_actions = _has_english_action_title(push_actions)
        languages: dict[uuid.UUID, str] = {}
        if title_map or body_map or has_english_actions:
            languages = await subscription_languages(db, subs)

        # Use a high-level semaphore to control fan-out concurrency.
        # While the underlying service has its own lock, managing 5000+
        # in-flight coroutines can cause memory spikes and event-loop lag.
        _fanout_semaphore = asyncio.Semaphore(50)

        async def _send_push(
            subscription: PushSubscription, payload: Mapping[str, Any]
        ) -> WebPushResult:
            async with _fanout_semaphore:
                # RED-07 (audit 2026-03-15): Delegate to webpush_module._send_push_async
                # which enforces a 30-slot semaphore + 15 s asyncio.timeout per call.
                _send_func = send_web_push
                if _send_func is webpush_module.send_web_push:
                    return await webpush_module._send_push_async(
                        subscription, dict(payload)
                    )

                # Monkeypatched path (tests): preserve the override.
                try:
                    async with asyncio.timeout(15.0):
                        return await asyncio.to_thread(
                            _send_func, subscription, dict(payload)
                        )
                except TimeoutError:
                    user_id = getattr(subscription, "user_id", None)
                    logger.warning(
                        "WebPush timeout (test path) for subscription %s",
                        subscription.id,
                    )
                    return WebPushResult(
                        subscription_id=subscription.id,
                        endpoint=str(subscription.endpoint),
                        user_id=uuid.UUID(str(user_id)) if user_id else None,
                        status="error",
                        error="push delivery timed out",
                    )

        for sub in subs:
            # ``subs_by_user`` only contains subscriptions with a non-null
            # user_id, so this conversion is guaranteed by the grouping above.
            user_id_raw = sub.user_id
            user_id = uuid.UUID(str(user_id_raw))
            notification_id = notification_ids_by_user.get(user_id)
            if not notification_id:
                continue
            if not subscription_supports_topic(sub, normalized_topic):
                delivery_rows.append(
                    _build_delivery_row(
                        uuid.UUID(str(notification_id)),
                        now,
                        status="skipped_topic",
                        subscription_id=uuid.UUID(str(sub.id)),
                    )
                )
                continue
            payload_for_subscription = dict(base_payload)
            language = languages.get(sub.id)
            if language:
                payload_for_subscription["title"] = title_map.get(language, title)
                payload_for_subscription["body"] = body_map.get(language, body or "")
            if push_actions:
                payload_for_subscription["actions"] = _localize_push_actions(
                    push_actions, english=language == "en"
                )
            payload_for_subscription["tag"] = str(notification_id)
            payload_for_subscription["data"] = build_notification_metadata(
                notification_id=uuid.UUID(str(notification_id)),
                topic=normalized_topic,
                notification_type=type,
                url=url,
                recipient_user_id=user_id,
                extra=payload_data,
            )
            prepared_payload = prepare_push_payload_for_user(
                payload_for_subscription, getattr(sub, "user", None)
            )
            send_jobs.append((sub, notification_id))
            tasks.append(_send_push(sub, prepared_payload))

        if tasks:
            results = await asyncio.gather(*tasks, return_exceptions=True)

            valid_results = [r for r in results if isinstance(r, WebPushResult)]
            await _process_canonical_push_results(valid_results)

            # A send without an answer may have arrived. Claim it, as a
            # redelivery does, so that the outbox does not send it again.
            await _claim_web_push_deliveries(
                db,
                [
                    (uuid.UUID(str(notification_id)), uuid.UUID(str(sub.id)))
                    for (sub, notification_id), result in zip(
                        send_jobs, results, strict=False
                    )
                    if isinstance(result, WebPushResult) and result.outcome_unknown
                ],
            )

            for (sub, notification_id), result in zip(send_jobs, results, strict=False):
                attempt_ts = dt.datetime.now(UTC)
                if isinstance(result, WebPushResult):
                    delivery_rows.append(
                        _build_delivery_row(
                            uuid.UUID(str(notification_id)),
                            now,
                            status=result.status,
                            subscription_id=uuid.UUID(str(sub.id)),
                            attempted_at=attempt_ts,
                            delivered=result.status == "sent",
                            status_code=result.status_code,
                            detail=result.error or None,
                        )
                    )
                    if result.status == "sent":
                        metrics.record_notification_delivered(
                            notification_type=str(type or "unknown")
                        )
                    else:
                        metrics.record_notification_failed(
                            notification_type=str(type or "unknown"),
                            reason=str(result.status),
                        )
                else:
                    delivery_rows.append(
                        _build_delivery_row(
                            uuid.UUID(str(notification_id)),
                            now,
                            status="error",
                            subscription_id=uuid.UUID(str(sub.id)),
                            attempted_at=attempt_ts,
                            detail=f"exception:{result.__class__.__name__}",
                        )
                    )
                    metrics.record_notification_failed(
                        notification_type=str(type or "unknown"), reason="exception"
                    )

    if delivery_rows:
        await _insert_rows(db, NotificationDelivery, delivery_rows)
        await db.flush()

    return len(notifications_data)
