"""Broadcast fan-out stays inside the driver and dispatch limits at campus scale."""

from __future__ import annotations

import asyncio
import heapq
import itertools
import math
import typing
import uuid
from collections import Counter
from datetime import UTC, datetime

import pytest
from sqlalchemy import event, func, insert, select
from sqlalchemy.dialects import postgresql

from app.core.config import settings
from app.core.events import NotificationsRequested
from app.models import (
    Notification,
    NotificationDelivery,
    NotificationDeliveryOnce,
    PushSubscription,
    User,
    UserPushTopic,
)
from app.models.domain_events import StoredEvent
from app.services import event_handlers
from app.services import webpush as webpush_module
from app.services.notifications import core as notifications_core
from app.services.notifications import delivery as notifications_delivery
from app.services.webpush import WebPushResult

_DRIVER_PARAMETER_CAP = 32_767
_DISPATCH_BUDGET_SECONDS = 10.0
_PUSH_CONCURRENCY = 30


def _reset_vapid_cache() -> None:
    for cached in ("VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "WEBPUSH_SUBJECT"):
        settings.__dict__.pop(cached, None)


@pytest.fixture
def push_configured(monkeypatch: pytest.MonkeyPatch) -> typing.Generator[None]:
    _reset_vapid_cache()
    monkeypatch.setattr(settings, "vapid_public_key", "test-public-key")
    monkeypatch.setattr(settings, "vapid_private_key", "test-private-key")
    monkeypatch.setattr(settings, "vapid_subject", "mailto:test@example.com")

    async def _noop(_results: object) -> None:
        return None

    monkeypatch.setattr(webpush_module, "process_push_results", _noop)
    yield
    _reset_vapid_cache()


class VirtualPushNetwork:
    """Models Web Push latency on a virtual clock instead of sleeping.

    The sender admits ``_PUSH_CONCURRENCY`` sends at once like the real
    semaphore, and every send takes 0.3-0.8 s. Sends that start together form a
    batch; a batch begins when the previous one has finished, which is how the
    delivery code awaits one chunk before it commits and starts the next.
    """

    def __init__(self) -> None:
        # Cycle through the realistic range so the latency mix is repeatable.
        self._latencies = itertools.cycle((0.3, 0.8, 0.45, 0.65, 0.55, 0.75, 0.35))
        self.horizon = 0.0
        self.sends: Counter[uuid.UUID] = Counter()
        self.max_batch = 0
        self._inflight = 0
        self._batch_start = 0.0
        self._batch_size = 0
        self._free_at: list[float] = []

    async def send(
        self, subscription: PushSubscription, payload: dict[str, typing.Any]
    ) -> WebPushResult:
        if self._inflight == 0:
            self._batch_start = self.horizon
            self._batch_size = 0
            self._free_at = [self._batch_start] * _PUSH_CONCURRENCY
        self._inflight += 1
        self._batch_size += 1
        self.max_batch = max(self.max_batch, self._batch_size)
        start = heapq.heappop(self._free_at)
        finish = start + next(self._latencies)
        heapq.heappush(self._free_at, finish)
        self.horizon = max(self.horizon, finish)
        self.sends[uuid.UUID(str(subscription.id))] += 1
        # Yield so every send of the batch registers before the first completes.
        await asyncio.sleep(0)
        self._inflight -= 1
        return WebPushResult(
            subscription_id=subscription.id,
            endpoint=subscription.endpoint,
            user_id=subscription.user_id,
            status="sent",
            status_code=201,
        )


async def _seed_recipients(
    db,
    count: int,
    *,
    extra_device_every: int = 0,
    with_subscriptions: bool = True,
) -> tuple[list[uuid.UUID], int]:
    """Insert active users (and push subscriptions); return ids and subscription count."""

    credential_digest = uuid.uuid4().hex
    user_rows = [
        {
            "id": uuid.uuid4(),
            "email": f"recipient-{index}@example.com",
            "hashed_password": credential_digest,
            "role": "student",
            "is_active": True,
        }
        for index in range(count)
    ]
    await notifications_delivery._insert_rows(db, User, user_rows)
    subscription_rows = []
    if with_subscriptions:
        for index, user in enumerate(user_rows):
            devices = 2 if extra_device_every and index % extra_device_every == 0 else 1
            for _ in range(devices):
                subscription_rows.append(
                    {
                        "id": uuid.uuid4(),
                        "user_id": user["id"],
                        "endpoint": f"https://push.example.com/{uuid.uuid4().hex}",
                        "p256dh": "p256dh-key",
                        "auth": uuid.uuid4().hex,
                        "created_at": datetime.now(UTC),
                        "topics": [],
                    }
                )
        await notifications_delivery._insert_rows(
            db, PushSubscription, subscription_rows
        )
    await db.commit()
    return [row["id"] for row in user_rows], len(subscription_rows)


async def _count(db, model) -> int:
    return int((await db.execute(select(func.count()).select_from(model))).scalar_one())


def _statement_parameter_counts(db) -> list[int]:
    """Record how many bind parameters each executed statement carried."""

    bind = db.get_bind()
    engine = getattr(bind, "sync_engine", bind)
    counts: list[int] = []

    def record(_conn, _cursor, _statement, parameters, _context, _executemany):
        counts.append(len(parameters))

    event.listen(engine, "before_cursor_execute", record)
    return counts


@pytest.mark.asyncio
async def test_broadcast_above_the_bind_parameter_cap_is_inserted_in_chunks(
    db_session,
):
    """11 parameters per row: 2979 recipients already exceeded the driver cap."""
    recipients, _ = await _seed_recipients(db_session, 3500, with_subscriptions=False)
    counts = _statement_parameter_counts(db_session)

    created = await notifications_delivery.create_notifications_for_users(
        db_session,
        title="Campus news",
        user_ids=recipients,
        push_via_outbox_only=True,
    )
    await db_session.commit()

    assert created == 3500
    assert await _count(db_session, Notification) == 3500
    assert max(counts) <= _DRIVER_PARAMETER_CAP
    assert len([count for count in counts if count > 1000]) >= 2


@pytest.mark.asyncio
@pytest.mark.parametrize("outbox_only", [True, False])
async def test_no_push_request_is_queued_without_web_push_keys(
    db_session, monkeypatch, outbox_only
):
    """The request could only fail; the in-app notification is kept."""
    _reset_vapid_cache()
    monkeypatch.setattr(settings, "vapid_public_key", "")
    monkeypatch.setattr(settings, "vapid_private_key", "")
    recipients, _ = await _seed_recipients(db_session, 3, with_subscriptions=False)

    created = await notifications_delivery.create_notifications_for_users(
        db_session,
        title="Release",
        user_ids=recipients,
        push_via_outbox_only=outbox_only,
    )
    await db_session.commit()
    _reset_vapid_cache()

    assert created == 3
    assert await _count(db_session, Notification) == 3
    assert await _count(db_session, StoredEvent) == 0


@pytest.mark.asyncio
async def test_broadcast_is_split_into_bounded_atomic_outbox_events(
    db_session, push_configured
):
    recipients, _ = await _seed_recipients(db_session, 130, with_subscriptions=False)

    await notifications_delivery.create_notifications_for_users(
        db_session,
        title="Release",
        user_ids=recipients,
        push_via_outbox_only=True,
        payload_data={"release": "1.0.0"},
    )
    await db_session.commit()

    events = list((await db_session.scalars(select(StoredEvent))).all())
    batch_ids = [event.payload["notification_ids"] for event in events]
    assert sorted(len(ids) for ids in batch_ids) == [
        30,
        notifications_delivery.NOTIFICATION_EVENT_BATCH_SIZE,
        notifications_delivery.NOTIFICATION_EVENT_BATCH_SIZE,
    ]
    flattened = [notification_id for ids in batch_ids for notification_id in ids]
    stored = {
        str(value)
        for value in (await db_session.scalars(select(Notification.id))).all()
    }
    assert len(flattened) == len(set(flattened)) == 130
    assert set(flattened) == stored
    assert len({event.aggregate_id for event in events}) == 3
    assert {event.event_type for event in events} == {NotificationsRequested.EVENT_TYPE}
    assert all(
        event.payload["payload_data"] == {"release": "1.0.0"} for event in events
    )


@pytest.mark.asyncio
async def test_small_broadcast_keeps_a_single_event(db_session, push_configured):
    recipients, _ = await _seed_recipients(db_session, 3, with_subscriptions=False)

    await notifications_delivery.create_notifications_for_users(
        db_session, title="Hello", user_ids=recipients, push_via_outbox_only=True
    )
    await db_session.commit()

    [stored_event] = (await db_session.scalars(select(StoredEvent))).all()
    assert len(stored_event.payload["notification_ids"]) == 3


@pytest.mark.parametrize(
    ("model", "row"),
    [
        (
            Notification,
            {
                "id": uuid.uuid4(),
                "user_id": uuid.uuid4(),
                "title": "t",
                "title_en": None,
                "body": None,
                "body_en": None,
                "type": None,
                "url": None,
                "dedupe_key": None,
                "created_at": datetime.now(UTC),
                "read": False,
            },
        ),
        (
            NotificationDelivery,
            notifications_core._build_delivery_row(
                uuid.uuid4(), datetime.now(UTC), status="sent"
            ),
        ),
        (
            NotificationDeliveryOnce,
            {
                "id": uuid.uuid4(),
                "notification_id": uuid.uuid4(),
                "subscription_id": uuid.uuid4(),
                "channel": "webpush",
            },
        ),
    ],
)
def test_rows_per_statement_follows_the_compiled_parameter_count(model, row):
    compiled = insert(model).values([row]).compile(dialect=postgresql.dialect())
    per_row = len(compiled.params)

    assert notifications_delivery._bind_parameters_per_row(model, row) == per_row
    rows_per_statement = notifications_delivery._rows_per_statement(model, row)
    assert rows_per_statement * per_row <= _DRIVER_PARAMETER_CAP
    assert (
        rows_per_statement + 1
    ) * per_row > notifications_delivery._MAX_BIND_PARAMETERS


@pytest.mark.asyncio
async def test_insert_of_no_rows_is_a_no_op(db_session):
    await notifications_delivery._insert_rows(db_session, Notification, [])

    assert await _count(db_session, Notification) == 0


@pytest.mark.asyncio
async def test_topic_and_user_filters_chunk_their_id_lists(db_session, monkeypatch):
    """A broadcast beyond one IN-list chunk still filters every recipient."""
    monkeypatch.setattr(notifications_delivery, "IN_LIST_CHUNK", 40)
    from app.services import push_topics

    monkeypatch.setattr(push_topics, "IN_LIST_CHUNK", 40)
    recipients, _ = await _seed_recipients(db_session, 130, with_subscriptions=False)
    opted_out = recipients[:5] + recipients[100:103]
    await notifications_delivery._insert_rows(
        db_session,
        UserPushTopic,
        [
            {"user_id": user_id, "topics": ["chat"], "updated_at": datetime.now(UTC)}
            for user_id in opted_out
        ],
    )
    await db_session.commit()
    excluded = recipients[60]

    created = await notifications_delivery.create_notifications_for_users(
        db_session,
        title="News",
        user_ids=recipients,
        topic="news",
        user_filter=lambda statement: statement.where(User.id != excluded),
        push_via_outbox_only=True,
    )

    assert created == 130 - len(opted_out) - 1


@pytest.mark.asyncio
async def test_cut_off_dispatch_keeps_finished_chunks_and_retry_sends_the_rest(
    db_session, push_configured, monkeypatch
):
    recipients, subscription_count = await _seed_recipients(db_session, 80)
    network = VirtualPushNetwork()
    monkeypatch.setattr(webpush_module, "_send_push_async", network.send)
    await notifications_delivery.create_notifications_for_users(
        db_session, title="News", user_ids=recipients, push_via_outbox_only=True
    )
    await db_session.commit()
    notification_ids = list((await db_session.scalars(select(Notification.id))).all())

    original = notifications_delivery._redeliver_chunk
    calls = 0

    async def cut_off_on_third_chunk(*args, **kwargs):
        nonlocal calls
        calls += 1
        if calls == 3:
            raise TimeoutError("dispatch timed out")
        return await original(*args, **kwargs)

    monkeypatch.setattr(
        notifications_delivery, "_redeliver_chunk", cut_off_on_third_chunk
    )
    with pytest.raises(TimeoutError):
        await notifications_delivery.redeliver_notifications(
            db_session, notification_ids=notification_ids
        )

    chunk = notifications_delivery._REDELIVERY_CHUNK_SIZE
    assert sum(network.sends.values()) == 2 * chunk
    assert await _count(db_session, NotificationDeliveryOnce) == 2 * chunk

    monkeypatch.setattr(notifications_delivery, "_redeliver_chunk", original)
    outcome = await notifications_delivery.redeliver_notifications(
        db_session, notification_ids=notification_ids
    )

    assert outcome.sent == subscription_count - 2 * chunk
    assert outcome.already_delivered == 2 * chunk
    assert outcome.retryable_failures == 0
    assert sum(network.sends.values()) == subscription_count
    assert set(network.sends.values()) == {1}


@pytest.mark.asyncio
async def test_event_with_more_ids_than_one_chunk_commits_chunk_by_chunk(
    db_session, push_configured, monkeypatch
):
    recipients, subscription_count = await _seed_recipients(db_session, 60)
    network = VirtualPushNetwork()
    monkeypatch.setattr(webpush_module, "_send_push_async", network.send)
    await notifications_delivery.create_notifications_for_users(
        db_session, title="News", user_ids=recipients, push_via_outbox_only=True
    )
    await db_session.commit()
    notification_ids = list((await db_session.scalars(select(Notification.id))).all())
    commits: list[int] = []
    original_commit = db_session.commit

    async def counting_commit() -> None:
        commits.append(sum(network.sends.values()))
        await original_commit()

    monkeypatch.setattr(db_session, "commit", counting_commit)

    outcome = await notifications_delivery.redeliver_notifications(
        db_session, notification_ids=notification_ids
    )

    assert outcome.sent == subscription_count
    chunk = notifications_delivery._REDELIVERY_CHUNK_SIZE
    assert commits == [chunk, 2 * chunk, subscription_count]


@pytest.mark.asyncio
async def test_five_thousand_recipient_broadcast_fits_every_dispatch_budget(
    db_session, push_configured, monkeypatch
):
    """Load model: 5200 recipients, 1300 with a second device, 0.3-0.8 s per push.

    The broadcast must leave the outbox as bounded events, every event must
    finish its sends inside the 10 s dispatch budget, no push may repeat, and
    no event may raise (a raise is a retry and, after five, a dead letter).
    """
    recipients, subscription_count = await _seed_recipients(
        db_session, 5200, extra_device_every=4
    )
    network = VirtualPushNetwork()
    monkeypatch.setattr(webpush_module, "_send_push_async", network.send)

    created = await notifications_delivery.create_notifications_for_users(
        db_session,
        title="Campus announcement",
        user_ids=recipients,
        push_via_outbox_only=True,
        payload_data={"scope": "campus"},
    )
    await db_session.commit()
    assert created == 5200
    stored_events = list(
        (
            await db_session.scalars(
                select(StoredEvent).order_by(StoredEvent.created_at, StoredEvent.id)
            )
        ).all()
    )
    assert len(stored_events) == math.ceil(
        5200 / notifications_delivery.NOTIFICATION_EVENT_BATCH_SIZE
    )

    event_seconds: list[float] = []
    for stored in stored_events:
        started = network.horizon
        await event_handlers.handle_notifications_requested(
            NotificationsRequested(
                notification_ids=stored.payload["notification_ids"],
                channel=stored.payload["channel"],
                payload_data=stored.payload["payload_data"],
            )
        )
        event_seconds.append(network.horizon - started)

    assert max(event_seconds) < _DISPATCH_BUDGET_SECONDS
    assert sum(network.sends.values()) == subscription_count
    assert set(network.sends.values()) == {1}
    assert network.max_batch <= (notifications_delivery._REDELIVERY_CHUNK_SIZE * 2)
    assert await _count(db_session, NotificationDeliveryOnce) == subscription_count
    sent_rows = await db_session.scalar(
        select(func.count())
        .select_from(NotificationDelivery)
        .where(NotificationDelivery.status == "sent")
    )
    assert sent_rows == subscription_count


@pytest.mark.asyncio
async def test_an_unsplit_broadcast_event_could_not_meet_the_dispatch_budget():
    """Why the fan-out is split: one 5200-notification event needs minutes."""
    network = VirtualPushNetwork()
    subscription = PushSubscription(
        user_id=uuid.uuid4(),
        endpoint="https://push.example.com/one",
        p256dh="p",
        auth="a",
        topics=[],
    )
    subscription.id = uuid.uuid4()

    await asyncio.gather(*(network.send(subscription, {}) for _ in range(6500)))

    assert network.horizon > 10 * _DISPATCH_BUDGET_SECONDS
