"""What a delivery reports, journals, claims and hands to the outbox."""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any

import pytest
from prometheus_client import REGISTRY
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.tenant import set_current_tenant, tenant_id_ctx
from app.models import (
    Notification,
    NotificationDelivery,
    NotificationDeliveryOnce,
    PushSubscription,
    UserPushTopic,
)
from app.models.domain_events import StoredEvent
from app.services import webpush as webpush_module
from app.services.notifications import delivery
from app.services.webpush import WebPushResult

_VAPID_CACHE = ("VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "WEBPUSH_SUBJECT")


@pytest.fixture
def push_configured(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    for name in _VAPID_CACHE:
        settings.__dict__.pop(name, None)
    monkeypatch.setattr(settings, "vapid_public_key", "test-public-key")
    monkeypatch.setattr(settings, "vapid_private_key", "test-private-key")
    monkeypatch.setattr(settings, "vapid_subject", "mailto:test@example.com")

    async def _ignore(_results: object) -> None:
        return None

    monkeypatch.setattr(webpush_module, "process_push_results", _ignore)
    yield
    for name in _VAPID_CACHE:
        settings.__dict__.pop(name, None)


async def _add_subscription(
    db: AsyncSession, user_id: uuid.UUID, *, topics: list[str] | None = None
) -> PushSubscription:
    subscription = PushSubscription(
        user_id=user_id,
        endpoint=f"https://push.example.com/{uuid.uuid4().hex}",
        p256dh=uuid.uuid4().hex,
        auth=uuid.uuid4().hex,
        created_at=datetime.now(UTC),
        topics=topics or [],
    )
    db.add(subscription)
    await db.flush()
    return subscription


async def _add_notification(
    db: AsyncSession,
    user_id: uuid.UUID,
    *,
    number: int,
    kind: str | None = "news",
) -> uuid.UUID:
    """Add a notification whose id sorts by ``number``, the order of delivery."""

    identifier = uuid.UUID(f"00000000-0000-7000-8000-{number:012d}")
    db.add(
        Notification(
            id=identifier,
            user_id=user_id,
            title="Published",
            body="Body",
            type=kind,
            url="/news/42",
            created_at=datetime.now(UTC),
            read=False,
        )
    )
    await db.flush()
    return identifier


async def _claim(
    db: AsyncSession, notification_id: uuid.UUID, subscription_id: uuid.UUID
) -> None:
    db.add(
        NotificationDeliveryOnce(
            notification_id=notification_id,
            subscription_id=subscription_id,
            channel="webpush",
        )
    )
    await db.flush()


def _answer(
    monkeypatch: pytest.MonkeyPatch,
    answers: dict[uuid.UUID, str] | None = None,
) -> list[dict[str, Any]]:
    """Replace the network send; answer by notification id, ``sent`` by default."""

    payloads: list[dict[str, Any]] = []
    scripted = answers or {}

    async def _send(
        subscription: PushSubscription, payload: dict[str, Any]
    ) -> WebPushResult:
        payloads.append(payload)
        answer = scripted.get(uuid.UUID(payload["tag"]), "sent")
        if answer == "raise":
            raise ConnectionError("https://push.example.com/secret")
        status = "error" if answer == "unknown" else answer
        return WebPushResult(
            subscription_id=subscription.id,
            endpoint=str(subscription.endpoint),
            user_id=subscription.user_id,
            status=status,  # "sent", "gone" or "error"
            status_code={"sent": 201, "gone": 410, "error": 503}[status],
            outcome_unknown=answer == "unknown",
        )

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)
    return payloads


def _failed_total(kind: str, reason: str) -> float:
    value = REGISTRY.get_sample_value(
        "notifications_failed_total", {"type": kind, "reason": reason}
    )
    return value or 0.0


@pytest.mark.asyncio
async def test_redelivery_counts_every_send_of_each_outcome(
    db_session: AsyncSession,
    user_factory: Any,
    push_configured: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await user_factory()
    await _add_subscription(db_session, user.id)
    script = ["sent", "sent", "gone", "gone", "unknown", "unknown"]
    script += ["raise", "raise", "error"]
    answers = {
        await _add_notification(db_session, user.id, number=number): answer
        for number, answer in enumerate(script, start=1)
    }
    await db_session.commit()
    _answer(monkeypatch, answers)

    outcome = await delivery.redeliver_notifications(
        db_session, notification_ids=list(answers)
    )

    assert outcome == delivery.NotificationRedeliveryOutcome(
        sent=2, already_delivered=0, terminal_failures=4, retryable_failures=3
    )


@pytest.mark.asyncio
async def test_every_device_outside_the_topic_is_a_terminal_failure(
    db_session: AsyncSession,
    user_factory: Any,
    push_configured: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await user_factory()
    await _add_subscription(db_session, user.id, topics=["schedule"])
    identifiers = [
        await _add_notification(db_session, user.id, number=number) for number in (1, 2)
    ]
    await db_session.commit()
    payloads = _answer(monkeypatch)

    outcome = await delivery.redeliver_notifications(
        db_session, notification_ids=identifiers
    )

    assert outcome == delivery.NotificationRedeliveryOutcome(terminal_failures=2)
    assert payloads == []


@pytest.mark.asyncio
async def test_claimed_pairs_are_skipped_and_the_rest_is_still_sent(
    db_session: AsyncSession,
    user_factory: Any,
    push_configured: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await user_factory()
    subscription = await _add_subscription(db_session, user.id)
    identifiers = [
        await _add_notification(db_session, user.id, number=number)
        for number in (1, 2, 3)
    ]
    for claimed_id in identifiers[:2]:
        await _claim(db_session, claimed_id, subscription.id)
    await db_session.commit()
    payloads = _answer(monkeypatch)

    outcome = await delivery.redeliver_notifications(
        db_session, notification_ids=identifiers
    )

    assert outcome == delivery.NotificationRedeliveryOutcome(
        sent=1, already_delivered=2
    )
    assert [payload["tag"] for payload in payloads] == [str(identifiers[2])]


@pytest.mark.asyncio
async def test_redelivered_push_names_the_notification_type(
    db_session: AsyncSession,
    user_factory: Any,
    push_configured: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await user_factory()
    await _add_subscription(db_session, user.id)
    identifier = await _add_notification(db_session, user.id, number=1)
    await db_session.commit()
    payloads = _answer(monkeypatch)

    await delivery.redeliver_notifications(db_session, notification_ids=[identifier])

    assert len(payloads) == 1
    assert payloads[0]["type"] == "news"
    assert payloads[0]["title"] == "Published"
    assert payloads[0]["body"] == "Body"
    assert payloads[0]["url"] == "/news/42"
    assert payloads[0]["topic"] == "news.published"


@pytest.mark.asyncio
@pytest.mark.parametrize(("kind", "label"), [("news", "news"), (None, "unknown")])
async def test_unanswered_send_is_counted_as_an_error_of_its_type(
    db_session: AsyncSession,
    user_factory: Any,
    push_configured: None,
    monkeypatch: pytest.MonkeyPatch,
    kind: str | None,
    label: str,
) -> None:
    user = await user_factory()
    await _add_subscription(db_session, user.id)
    identifier = await _add_notification(db_session, user.id, number=1, kind=kind)
    await db_session.commit()
    _answer(monkeypatch, {identifier: "unknown"})
    before = _failed_total(label, "error")

    await delivery.redeliver_notifications(db_session, notification_ids=[identifier])

    assert _failed_total(label, "error") - before == 1.0


@pytest.mark.asyncio
async def test_failed_retry_keeps_the_journal_row_undelivered(
    db_session: AsyncSession,
    user_factory: Any,
    push_configured: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await user_factory()
    await _add_subscription(db_session, user.id)
    identifier = await _add_notification(db_session, user.id, number=1)
    await db_session.commit()
    _answer(monkeypatch, {identifier: "error"})

    for _attempt in range(2):
        await delivery.redeliver_notifications(
            db_session, notification_ids=[identifier]
        )

    rows = (await db_session.execute(select(NotificationDelivery))).scalars().all()
    assert [(row.status, row.status_code, row.delivered_at) for row in rows] == [
        ("error", 503, None)
    ]


class _SessionWithDialect:
    """The real session, reporting another database behind it."""

    def __init__(self, session: AsyncSession, dialect: str) -> None:
        self._session = session
        self._bind = SimpleNamespace(dialect=SimpleNamespace(name=dialect))

    def get_bind(self) -> SimpleNamespace:
        return self._bind

    def __getattr__(self, name: str) -> Any:
        return getattr(self._session, name)


@pytest.mark.asyncio
async def test_redelivery_refuses_a_database_without_claim_support(
    db_session: AsyncSession,
    user_factory: Any,
    push_configured: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await user_factory()
    await _add_subscription(db_session, user.id)
    identifier = await _add_notification(db_session, user.id, number=1)
    await db_session.commit()
    payloads = _answer(monkeypatch)

    with pytest.raises(
        RuntimeError,
        match=r"^Web Push delivery claims require PostgreSQL or SQLite$",
    ):
        await delivery.redeliver_notifications(
            _SessionWithDialect(db_session, "mysql"), notification_ids=[identifier]
        )

    assert payloads == []


class _CountingSession:
    """The real session, counting the DELETE statements sent through it."""

    def __init__(self, session: AsyncSession) -> None:
        self._session = session
        self.deletes = 0

    async def execute(self, statement: Any) -> Any:
        self.deletes += bool(getattr(statement, "is_delete", False))
        return await self._session.execute(statement)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._session, name)


@pytest.mark.asyncio
async def test_claim_release_is_split_at_three_bound_values_per_pair(
    db_session: AsyncSession,
    user_factory: Any,
    push_configured: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await user_factory()
    await _add_subscription(db_session, user.id)
    answers = {
        await _add_notification(db_session, user.id, number=number): "error"
        for number in (1, 2, 3)
    }
    await db_session.commit()
    _answer(monkeypatch, answers)
    monkeypatch.setattr(delivery, "_MAX_BIND_PARAMETERS", 6)
    session = _CountingSession(db_session)

    await delivery.redeliver_notifications(session, notification_ids=list(answers))

    # Six values are two pairs, so three released claims take two statements.
    assert session.deletes == 2
    claims = await db_session.execute(select(NotificationDeliveryOnce))
    assert claims.scalars().all() == []


@pytest.mark.asyncio
async def test_push_batch_is_sent_fifty_at_a_time_unless_told_otherwise(
    push_configured: None,
) -> None:
    seen: list[int] = []

    async def _deliverer(
        _subscriptions: object, _payload: object, *, topic: str | None, concurrency: int
    ) -> list[WebPushResult]:
        seen.append(concurrency)
        return []

    await delivery.deliver_and_process_push_results(
        [], {"title": "Test"}, topic=None, deliverer=_deliverer
    )

    assert seen == [50]


@pytest.mark.asyncio
async def test_only_users_the_filter_allows_are_notified(
    db_session: AsyncSession,
    user_factory: Any,
    push_configured: None,
) -> None:
    active = await user_factory()
    inactive = await user_factory(is_active=False)

    created = await delivery.create_notifications_for_users(
        db_session,
        title="Published",
        user_ids=[active.id, inactive.id],
        user_filter=delivery.only_active_users,
        push_via_outbox_only=True,
    )

    assert created == 1
    rows = await db_session.execute(select(Notification.user_id))
    assert rows.scalars().all() == [active.id]


@pytest.mark.asyncio
async def test_a_user_who_left_the_topic_gets_no_notification(
    db_session: AsyncSession,
    user_factory: Any,
    push_configured: None,
) -> None:
    interested = await user_factory()
    opted_out = await user_factory()
    db_session.add(UserPushTopic(user_id=opted_out.id, topics=["schedule"]))
    await db_session.flush()

    created = await delivery.create_notifications_for_users(
        db_session,
        title="Published",
        user_ids=[interested.id, opted_out.id],
        topic="news",
        push_via_outbox_only=True,
    )

    assert created == 1
    rows = await db_session.execute(select(Notification.user_id))
    assert rows.scalars().all() == [interested.id]


async def _outbox_events(db: AsyncSession) -> list[StoredEvent]:
    await db.flush()
    rows = await db.execute(select(StoredEvent))
    return [
        event
        for event in rows.scalars().all()
        if event.event_type == "notification.delivery_requested"
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("payload_data", "stored"),
    [
        (
            {"starts_at": datetime(2026, 3, 1, 9, 30, tzinfo=UTC)},
            {"starts_at": "2026-03-01T09:30:00+00:00"},
        ),
        (None, None),
    ],
)
async def test_outbox_event_carries_the_extra_push_data(
    db_session: AsyncSession,
    user_factory: Any,
    push_configured: None,
    payload_data: dict[str, Any] | None,
    stored: dict[str, str] | None,
) -> None:
    user = await user_factory()

    await delivery.create_notifications_for_users(
        db_session,
        title="Published",
        user_ids=[user.id],
        payload_data=payload_data,
        push_via_outbox_only=True,
    )

    events = await _outbox_events(db_session)
    assert [event.payload["payload_data"] for event in events] == [stored]


@pytest.mark.asyncio
async def test_each_outbox_batch_is_its_own_aggregate(
    db_session: AsyncSession,
    user_factory: Any,
    push_configured: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(delivery, "NOTIFICATION_EVENT_BATCH_SIZE", 1)
    users = [await user_factory(), await user_factory()]

    await delivery.create_notifications_for_users(
        db_session,
        title="Published",
        user_ids=[user.id for user in users],
        push_via_outbox_only=True,
    )

    events = await _outbox_events(db_session)
    assert [event.aggregate_type for event in events] == ["NotificationBatch"] * 2
    assert len({uuid.UUID(event.aggregate_id) for event in events}) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("in_tenant", [True, False])
async def test_outbox_event_keeps_the_tenant_of_the_request(
    db_session: AsyncSession,
    user_factory: Any,
    push_configured: None,
    in_tenant: bool,
) -> None:
    user = await user_factory()
    tenant_id = str(uuid.uuid4()) if in_tenant else None
    token = set_current_tenant(tenant_id)
    try:
        await delivery.create_notifications_for_users(
            db_session,
            title="Published",
            user_ids=[user.id],
            push_via_outbox_only=True,
        )
        events = await _outbox_events(db_session)
    finally:
        tenant_id_ctx.reset(token)

    expected = {"tenant_id": tenant_id} if in_tenant else None
    assert [event.metadata_ for event in events] == [expected]


@pytest.mark.asyncio
async def test_first_send_without_an_answer_is_claimed(
    db_session: AsyncSession,
    user_factory: Any,
    push_configured: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await user_factory()
    subscription = await _add_subscription(db_session, user.id)

    async def _unanswered(
        target: PushSubscription, _payload: dict[str, Any]
    ) -> WebPushResult:
        return WebPushResult(
            subscription_id=target.id,
            endpoint=str(target.endpoint),
            user_id=target.user_id,
            status="error",
            outcome_unknown=True,
        )

    monkeypatch.setattr(webpush_module, "_send_push_async", _unanswered)

    await delivery.create_notifications_for_users(
        db_session, title="Published", user_ids=[user.id]
    )

    notification_id = (await db_session.execute(select(Notification.id))).scalar_one()
    claims = await db_session.execute(
        select(
            NotificationDeliveryOnce.notification_id,
            NotificationDeliveryOnce.subscription_id,
        )
    )
    assert claims.all() == [(notification_id, subscription.id)]
