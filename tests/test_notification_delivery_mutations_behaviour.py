"""Behavioral unit tests for notification delivery change contracts."""

from __future__ import annotations

import uuid
from collections.abc import Mapping
from datetime import UTC, datetime
from typing import Any
from unittest.mock import AsyncMock, MagicMock, Mock, call

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.events import NotificationsRequested
from app.models import (
    Notification,
    NotificationDeliveryOnce,
    PushSubscription,
    User,
)
from app.models.domain_events import StoredEvent
from app.services import webpush as webpush_module
from app.services.notifications import delivery
from app.services.webpush import WebPushResult
from tests.helpers.log_events import captured_log_events

_CREATED_AT = datetime(2026, 9, 1, 12, 0, tzinfo=UTC)


@pytest.fixture
def push_enabled(monkeypatch: pytest.MonkeyPatch) -> None:
    """Enable push delivery and silence provider post-processing."""
    monkeypatch.setattr(delivery, "_is_push_configured", lambda: True)
    monkeypatch.setattr(webpush_module, "process_push_results", AsyncMock())


async def _add_user_with_subscription(
    db: AsyncSession,
    user_factory: Any,
    *,
    language: str | None = None,
) -> tuple[User, PushSubscription]:
    user: User = await user_factory(is_active=True)
    if language is not None:
        user.notification_language = language
    subscription = PushSubscription(
        user_id=user.id,
        endpoint=f"https://push.example.test/{uuid.uuid4().hex}",
        p256dh="synthetic-p256dh",
        auth="synthetic-auth",
        created_at=_CREATED_AT,
        topics=[],
    )
    db.add(subscription)
    await db.flush()
    return user, subscription


async def _add_notification(
    db: AsyncSession,
    user_id: uuid.UUID,
    *,
    title: str = "Заголовок",
    title_en: str | None = None,
    body: str | None = "Тело",
    body_en: str | None = None,
    notification_type: str | None = "news",
) -> Notification:
    notification = Notification(
        id=uuid.uuid4(),
        user_id=user_id,
        title=title,
        title_en=title_en,
        body=body,
        body_en=body_en,
        type=notification_type,
        url="/news/1",
        created_at=_CREATED_AT,
        read=False,
    )
    db.add(notification)
    await db.flush()
    return notification


def _sent_result(
    subscription: PushSubscription,
    *,
    status: str = "sent",
    status_code: int | None = 201,
    error: str | None = None,
    outcome_unknown: bool = False,
) -> WebPushResult:
    return WebPushResult(
        subscription_id=subscription.id,
        endpoint=subscription.endpoint,
        user_id=subscription.user_id,
        status=status,
        status_code=status_code,
        error=error,
        outcome_unknown=outcome_unknown,
    )


@pytest.mark.asyncio
async def test_redelivery_push_off_logs_unique_valid_count_and_returns_empty_outcome(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(delivery, "_is_push_configured", lambda: False)
    db = MagicMock()
    db.execute = AsyncMock()
    first_id = uuid.uuid4()
    second_id = uuid.uuid4()

    with captured_log_events(delivery) as events:
        outcome = await delivery.redeliver_notifications(
            db,
            notification_ids=[first_id, first_id, "invalid-id", second_id],
            actions=[{"action": "open", "title": "Open"}],
        )

    assert outcome == delivery.NotificationRedeliveryOutcome()
    assert (
        outcome.sent,
        outcome.already_delivered,
        outcome.terminal_failures,
        outcome.retryable_failures,
    ) == (0, 0, 0, 0)
    db.execute.assert_not_awaited()
    assert [
        (entry["log_level"], entry["event"], entry.get("notification_count"))
        for entry in events
        if entry["log_level"] == "info"
    ] == [("info", "web_push_not_configured_redelivery_skipped", 2)]


@pytest.mark.asyncio
async def test_redelivery_forwards_actions_copy_and_omits_empty_actions(
    db_session: AsyncSession,
    user_factory: Any,
    push_enabled: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user, _sub = await _add_user_with_subscription(db_session, user_factory)
    first = await _add_notification(db_session, user.id)
    second = await _add_notification(db_session, user.id)
    third = await _add_notification(db_session, user.id)
    fourth = await _add_notification(db_session, user.id)
    first_id = uuid.UUID(str(first.id))
    second_id = uuid.UUID(str(second.id))
    third_id = uuid.UUID(str(third.id))
    fourth_id = uuid.UUID(str(fourth.id))
    await db_session.commit()

    payloads: dict[uuid.UUID, dict[str, Any]] = {}

    async def _send(
        subscription: PushSubscription, payload: Mapping[str, Any]
    ) -> WebPushResult:
        payloads[uuid.UUID(str(payload["tag"]))] = dict(payload)
        return _sent_result(subscription)

    monkeypatch.setattr(delivery, "_REDELIVERY_CHUNK_SIZE", 1)
    monkeypatch.setattr(webpush_module, "_send_push_async", _send)
    action_tuple = ({"action": "open", "title": "Open", "url": "/news/1"},)

    await delivery.redeliver_notifications(
        db_session,
        notification_ids=[first_id, second_id],
        actions=action_tuple,
    )
    await delivery.redeliver_notifications(
        db_session,
        notification_ids=[third_id],
        actions=[],
    )
    await delivery.redeliver_notifications(db_session, notification_ids=[fourth_id])

    for nid in (first_id, second_id):
        assert type(payloads[nid]["actions"]) is list
        assert payloads[nid]["actions"] == list(action_tuple)
    assert "actions" not in payloads[third_id]
    assert "actions" not in payloads[fourth_id]


@pytest.mark.asyncio
async def test_redelivery_localizes_text_for_english_and_preserves_fallbacks(
    db_session: AsyncSession,
    user_factory: Any,
    push_enabled: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    en_user, en_sub = await _add_user_with_subscription(
        db_session, user_factory, language="en"
    )
    ru_user, ru_sub = await _add_user_with_subscription(
        db_session, user_factory, language="ru"
    )
    unset_user, unset_sub = await _add_user_with_subscription(
        db_session, user_factory, language=None
    )
    n_en = await _add_notification(
        db_session,
        en_user.id,
        title="Русский заголовок",
        title_en="English title",
        body="Русский текст",
        body_en="English body",
    )
    n_ru = await _add_notification(
        db_session,
        ru_user.id,
        title="Русский заголовок",
        title_en="English title",
        body="Русский текст",
        body_en="English body",
    )
    n_unset = await _add_notification(
        db_session,
        unset_user.id,
        title="Русский заголовок",
        title_en="English title",
        body="Русский текст",
        body_en="English body",
    )
    en_sub_id = uuid.UUID(str(en_sub.id))
    ru_sub_id = uuid.UUID(str(ru_sub.id))
    unset_sub_id = uuid.UUID(str(unset_sub.id))
    ids = [uuid.UUID(str(item.id)) for item in (n_en, n_ru, n_unset)]
    await db_session.commit()

    payloads: dict[uuid.UUID, dict[str, Any]] = {}

    async def _send(
        subscription: PushSubscription, payload: Mapping[str, Any]
    ) -> WebPushResult:
        payloads[uuid.UUID(str(subscription.id))] = dict(payload)
        return _sent_result(subscription)

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)

    outcome = await delivery.redeliver_notifications(db_session, notification_ids=ids)

    assert outcome.sent == 3
    assert (payloads[en_sub_id]["title"], payloads[en_sub_id]["body"]) == (
        "English title",
        "English body",
    )
    assert (payloads[ru_sub_id]["title"], payloads[ru_sub_id]["body"]) == (
        "Русский заголовок",
        "Русский текст",
    )
    assert (payloads[unset_sub_id]["title"], payloads[unset_sub_id]["body"]) == (
        "Русский заголовок",
        "Русский текст",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("title_en", "body_en", "expected_en_title", "expected_en_body"),
    [
        ("Only EN title", None, "Only EN title", "Тело два"),
        (None, "Only EN body", "Заголовок два", "Only EN body"),
    ],
    ids=["title_en_only", "body_en_only"],
)
async def test_redelivery_resolves_partial_english_fields_in_mixed_chunks(
    db_session: AsyncSession,
    user_factory: Any,
    push_enabled: None,
    monkeypatch: pytest.MonkeyPatch,
    title_en: str | None,
    body_en: str | None,
    expected_en_title: str,
    expected_en_body: str,
) -> None:
    en_user, _en_sub = await _add_user_with_subscription(
        db_session, user_factory, language="en"
    )
    ru_user, _ru_sub = await _add_user_with_subscription(
        db_session, user_factory, language="ru"
    )
    plain = await _add_notification(
        db_session,
        en_user.id,
        title="Заголовок один",
        title_en=None,
        body="Тело один",
        body_en=None,
    )
    partial_en = await _add_notification(
        db_session,
        en_user.id,
        title="Заголовок два",
        title_en=title_en,
        body="Тело два",
        body_en=body_en,
    )
    partial_ru = await _add_notification(
        db_session,
        ru_user.id,
        title="Заголовок два",
        title_en=title_en,
        body="Тело два",
        body_en=body_en,
    )
    plain_id = uuid.UUID(str(plain.id))
    partial_en_id = uuid.UUID(str(partial_en.id))
    partial_ru_id = uuid.UUID(str(partial_ru.id))
    await db_session.commit()

    payloads: dict[uuid.UUID, dict[str, Any]] = {}

    async def _send(
        subscription: PushSubscription, payload: Mapping[str, Any]
    ) -> WebPushResult:
        payloads[uuid.UUID(str(payload["tag"]))] = dict(payload)
        return _sent_result(subscription)

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)

    await delivery.redeliver_notifications(
        db_session, notification_ids=[plain_id, partial_en_id, partial_ru_id]
    )

    assert (payloads[plain_id]["title"], payloads[plain_id]["body"]) == (
        "Заголовок один",
        "Тело один",
    )
    assert (payloads[partial_en_id]["title"], payloads[partial_en_id]["body"]) == (
        expected_en_title,
        expected_en_body,
    )
    assert (payloads[partial_ru_id]["title"], payloads[partial_ru_id]["body"]) == (
        "Заголовок два",
        "Тело два",
    )


@pytest.mark.asyncio
async def test_redelivery_does_not_query_languages_without_english_text(
    db_session: AsyncSession,
    user_factory: Any,
    push_enabled: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    en_user, _sub = await _add_user_with_subscription(
        db_session, user_factory, language="en"
    )
    notification = await _add_notification(
        db_session,
        en_user.id,
        title="Только русский",
        title_en="",
        body="Текст",
        body_en=None,
    )
    notification_id = uuid.UUID(str(notification.id))
    await db_session.commit()

    language_lookup = AsyncMock(wraps=delivery.subscription_languages)
    payloads: list[dict[str, Any]] = []

    async def _send(
        subscription: PushSubscription, payload: Mapping[str, Any]
    ) -> WebPushResult:
        payloads.append(dict(payload))
        return _sent_result(subscription)

    monkeypatch.setattr(delivery, "subscription_languages", language_lookup)
    monkeypatch.setattr(webpush_module, "_send_push_async", _send)

    await delivery.redeliver_notifications(
        db_session, notification_ids=[notification_id]
    )

    language_lookup.assert_not_awaited()
    assert len(payloads) == 1
    assert (payloads[0]["title"], payloads[0]["body"]) == ("Только русский", "Текст")


@pytest.mark.asyncio
async def test_redelivery_outcome_unknown_records_error_metric_with_type_fallback(
    db_session: AsyncSession,
    user_factory: Any,
    push_enabled: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user, sub = await _add_user_with_subscription(db_session, user_factory)
    typed = await _add_notification(db_session, user.id, notification_type="news")
    untyped = await _add_notification(db_session, user.id, notification_type=None)
    sub_id = uuid.UUID(str(sub.id))
    typed_id = uuid.UUID(str(typed.id))
    untyped_id = uuid.UUID(str(untyped.id))
    await db_session.commit()

    failed = Mock()

    async def _unanswered(
        subscription: PushSubscription, _payload: Mapping[str, Any]
    ) -> WebPushResult:
        return _sent_result(
            subscription,
            status="error",
            status_code=None,
            error="deadline exceeded",
            outcome_unknown=True,
        )

    monkeypatch.setattr(webpush_module, "_send_push_async", _unanswered)
    monkeypatch.setattr(delivery.metrics, "record_notification_failed", failed)

    outcome = await delivery.redeliver_notifications(
        db_session, notification_ids=[typed_id, untyped_id]
    )

    assert (
        outcome.sent,
        outcome.already_delivered,
        outcome.terminal_failures,
        outcome.retryable_failures,
    ) == (0, 0, 2, 0)
    assert sorted(
        failed.call_args_list, key=lambda item: item.kwargs["notification_type"]
    ) == [
        call(notification_type="news", reason="error"),
        call(notification_type="unknown", reason="error"),
    ]
    claims = (
        await db_session.execute(
            select(
                NotificationDeliveryOnce.notification_id,
                NotificationDeliveryOnce.subscription_id,
                NotificationDeliveryOnce.channel,
            )
        )
    ).all()
    assert set(claims) == {
        (typed_id, sub_id, "webpush"),
        (untyped_id, sub_id, "webpush"),
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("push_via_outbox_only", [True, False])
async def test_outbox_event_stores_only_normalized_push_actions(
    db_session: AsyncSession,
    user_factory: Any,
    push_enabled: None,
    monkeypatch: pytest.MonkeyPatch,
    push_via_outbox_only: bool,
) -> None:
    user, _sub = await _add_user_with_subscription(db_session, user_factory)
    sent_payloads: list[dict[str, Any]] = []

    async def _send(
        subscription: PushSubscription, payload: Mapping[str, Any]
    ) -> WebPushResult:
        sent_payloads.append(dict(payload))
        return _sent_result(subscription)

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)
    expected_actions = [
        {"action": "open", "title": "Open", "icon": "/i.png", "url": "/go"}
    ]

    created = await delivery.create_notifications_for_users(
        db_session,
        title="Buttons",
        user_ids=[user.id],
        push_via_outbox_only=push_via_outbox_only,
        actions=(
            {
                "action": "open",
                "title": "Open",
                "icon": "/i.png",
                "url": "/go",
                "extra": "drop",
            },
            {"action": "no-title", "icon": "/i.png"},
            {"title": "no-action", "url": "/go"},
            {"action": "", "title": "Empty action"},
            {"action": "empty-title", "title": ""},
        ),
    )

    assert created == 1
    notification_id = (
        await db_session.execute(
            select(Notification.id).where(Notification.user_id == user.id)
        )
    ).scalar_one()
    events = (
        (
            await db_session.execute(
                select(StoredEvent).where(
                    StoredEvent.event_type == NotificationsRequested.EVENT_TYPE
                )
            )
        )
        .scalars()
        .all()
    )
    matching = [
        event
        for event in events
        if str(notification_id) in event.payload.get("notification_ids", ())
    ]
    assert len(matching) == 1
    assert matching[0].payload["actions"] == expected_actions
    if push_via_outbox_only:
        assert sent_payloads == []
    else:
        assert len(sent_payloads) == 1
        assert sent_payloads[0]["actions"] == expected_actions


@pytest.mark.asyncio
@pytest.mark.parametrize("push_via_outbox_only", [True, False])
async def test_invalid_only_actions_are_omitted_from_outbox_and_direct_payload(
    db_session: AsyncSession,
    user_factory: Any,
    push_enabled: None,
    monkeypatch: pytest.MonkeyPatch,
    push_via_outbox_only: bool,
) -> None:
    user, _sub = await _add_user_with_subscription(db_session, user_factory)
    sent_payloads: list[dict[str, Any]] = []

    async def _send(
        subscription: PushSubscription, payload: Mapping[str, Any]
    ) -> WebPushResult:
        sent_payloads.append(dict(payload))
        return _sent_result(subscription)

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)

    await delivery.create_notifications_for_users(
        db_session,
        title="No valid buttons",
        user_ids=[user.id],
        push_via_outbox_only=push_via_outbox_only,
        actions=(
            {"action": "no-title"},
            {"action": "", "title": "Empty"},
            {"action": "empty", "title": ""},
        ),
    )

    notification_id = (
        await db_session.execute(
            select(Notification.id).where(Notification.user_id == user.id)
        )
    ).scalar_one()
    events = (
        (
            await db_session.execute(
                select(StoredEvent).where(
                    StoredEvent.event_type == NotificationsRequested.EVENT_TYPE
                )
            )
        )
        .scalars()
        .all()
    )
    matching = [
        event
        for event in events
        if str(notification_id) in event.payload.get("notification_ids", ())
    ]
    assert len(matching) == 1
    assert "actions" not in matching[0].payload
    if not push_via_outbox_only:
        assert len(sent_payloads) == 1
        assert "actions" not in sent_payloads[0]


@pytest.mark.asyncio
async def test_direct_push_localizes_title_and_body_per_subscription_language(
    db_session: AsyncSession,
    user_factory: Any,
    push_enabled: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    en_user, en_sub = await _add_user_with_subscription(
        db_session, user_factory, language="en"
    )
    ru_user, ru_sub = await _add_user_with_subscription(
        db_session, user_factory, language="ru"
    )
    unset_user, unset_sub = await _add_user_with_subscription(
        db_session, user_factory, language=None
    )
    en_sub_id = uuid.UUID(str(en_sub.id))
    ru_sub_id = uuid.UUID(str(ru_sub.id))
    unset_sub_id = uuid.UUID(str(unset_sub.id))
    payloads: dict[uuid.UUID, dict[str, Any]] = {}

    async def _send(
        subscription: PushSubscription, payload: Mapping[str, Any]
    ) -> WebPushResult:
        payloads[uuid.UUID(str(subscription.id))] = dict(payload)
        return _sent_result(subscription)

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)

    created = await delivery.create_notifications_for_users(
        db_session,
        title="Default title",
        body="Default body",
        title_translations={"ru": "RU title", "en": "EN title", "fr": "FR title"},
        body_translations={"ru": "RU body", "en": "EN body"},
        user_ids=[en_user.id, ru_user.id, unset_user.id],
    )

    assert created == 3
    assert (payloads[en_sub_id]["title"], payloads[en_sub_id]["body"]) == (
        "EN title",
        "EN body",
    )
    assert (payloads[ru_sub_id]["title"], payloads[ru_sub_id]["body"]) == (
        "RU title",
        "RU body",
    )
    assert (payloads[unset_sub_id]["title"], payloads[unset_sub_id]["body"]) == (
        "Default title",
        "Default body",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    (
        "body",
        "title_translations",
        "body_translations",
        "expected_en",
        "expected_ru",
    ),
    [
        (
            "Default body",
            {"ru": "RU title"},
            None,
            ("Default title", "Default body"),
            ("RU title", "Default body"),
        ),
        (
            None,
            None,
            {"ru": "RU body"},
            ("Default title", ""),
            ("Default title", "RU body"),
        ),
    ],
    ids=["title_map_only", "body_map_only"],
)
async def test_direct_push_falls_back_when_only_one_translation_map_is_present(
    db_session: AsyncSession,
    user_factory: Any,
    push_enabled: None,
    monkeypatch: pytest.MonkeyPatch,
    body: str | None,
    title_translations: dict[str, str] | None,
    body_translations: dict[str, str] | None,
    expected_en: tuple[str, str],
    expected_ru: tuple[str, str],
) -> None:
    en_user, en_sub = await _add_user_with_subscription(
        db_session, user_factory, language="en"
    )
    ru_user, ru_sub = await _add_user_with_subscription(
        db_session, user_factory, language="ru"
    )
    en_sub_id = uuid.UUID(str(en_sub.id))
    ru_sub_id = uuid.UUID(str(ru_sub.id))
    payloads: dict[uuid.UUID, dict[str, Any]] = {}

    async def _send(
        subscription: PushSubscription, payload: Mapping[str, Any]
    ) -> WebPushResult:
        payloads[uuid.UUID(str(subscription.id))] = dict(payload)
        return _sent_result(subscription)

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)

    await delivery.create_notifications_for_users(
        db_session,
        title="Default title",
        body=body,
        title_translations=title_translations,
        body_translations=body_translations,
        user_ids=[en_user.id, ru_user.id],
    )

    assert (payloads[en_sub_id]["title"], payloads[en_sub_id]["body"]) == expected_en
    assert (payloads[ru_sub_id]["title"], payloads[ru_sub_id]["body"]) == expected_ru


@pytest.mark.asyncio
async def test_direct_push_does_not_query_languages_without_supported_translations(
    db_session: AsyncSession,
    user_factory: Any,
    push_enabled: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    en_user, _sub = await _add_user_with_subscription(
        db_session, user_factory, language="en"
    )
    language_lookup = AsyncMock(wraps=delivery.subscription_languages)
    payloads: list[dict[str, Any]] = []

    async def _send(
        subscription: PushSubscription, payload: Mapping[str, Any]
    ) -> WebPushResult:
        payloads.append(dict(payload))
        return _sent_result(subscription)

    monkeypatch.setattr(delivery, "subscription_languages", language_lookup)
    monkeypatch.setattr(webpush_module, "_send_push_async", _send)

    await delivery.create_notifications_for_users(
        db_session,
        title="Default title",
        body="Default body",
        title_translations={"fr": "Bonjour"},
        body_translations={"de": "   "},
        user_ids=[en_user.id],
    )

    language_lookup.assert_not_awaited()
    assert len(payloads) == 1
    assert (payloads[0]["title"], payloads[0]["body"]) == (
        "Default title",
        "Default body",
    )


@pytest.mark.asyncio
async def test_direct_push_claims_only_outcome_unknown_results(
    db_session: AsyncSession,
    user_factory: Any,
    push_enabled: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sent_user, _sent_sub = await _add_user_with_subscription(db_session, user_factory)
    error_user, _error_sub = await _add_user_with_subscription(db_session, user_factory)
    raised_user, _raised_sub = await _add_user_with_subscription(
        db_session, user_factory
    )
    unknown_user, unknown_sub = await _add_user_with_subscription(
        db_session, user_factory
    )
    unknown_sub_id = uuid.UUID(str(unknown_sub.id))

    async def _send(
        subscription: PushSubscription, _payload: Mapping[str, Any]
    ) -> WebPushResult:
        owner_id = uuid.UUID(str(subscription.user_id))
        if owner_id == sent_user.id:
            return _sent_result(subscription, status="sent", status_code=201)
        if owner_id == error_user.id:
            return _sent_result(
                subscription,
                status="error",
                status_code=503,
                error="transient failure",
                outcome_unknown=False,
            )
        if owner_id == raised_user.id:
            raise RuntimeError("transport failure")
        return _sent_result(
            subscription,
            status="error",
            status_code=None,
            error="deadline exceeded",
            outcome_unknown=True,
        )

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)

    created = await delivery.create_notifications_for_users(
        db_session,
        title="Mixed outcomes",
        user_ids=[sent_user.id, error_user.id, raised_user.id, unknown_user.id],
    )
    unknown_notification_id = (
        await db_session.execute(
            select(Notification.id).where(Notification.user_id == unknown_user.id)
        )
    ).scalar_one()
    await db_session.commit()

    assert created == 4
    claims = (
        await db_session.execute(
            select(
                NotificationDeliveryOnce.notification_id,
                NotificationDeliveryOnce.subscription_id,
                NotificationDeliveryOnce.channel,
            )
        )
    ).all()
    assert set(claims) == {
        (uuid.UUID(str(unknown_notification_id)), unknown_sub_id, "webpush")
    }


@pytest.mark.asyncio
async def test_redelivery_localizes_actions_and_strips_title_en(
    db_session: AsyncSession,
    user_factory: Any,
    push_enabled: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    en_user, en_sub = await _add_user_with_subscription(
        db_session, user_factory, language="en"
    )
    ru_user, ru_sub = await _add_user_with_subscription(
        db_session, user_factory, language="ru"
    )
    unset_user, unset_sub = await _add_user_with_subscription(
        db_session, user_factory, language=None
    )
    n_en = await _add_notification(db_session, en_user.id)
    n_ru = await _add_notification(db_session, ru_user.id)
    n_unset = await _add_notification(db_session, unset_user.id)
    en_sub_id = uuid.UUID(str(en_sub.id))
    ru_sub_id = uuid.UUID(str(ru_sub.id))
    unset_sub_id = uuid.UUID(str(unset_sub.id))
    ids = [uuid.UUID(str(item.id)) for item in (n_en, n_ru, n_unset)]
    await db_session.commit()

    payloads: dict[uuid.UUID, dict[str, Any]] = {}

    async def _send(
        subscription: PushSubscription, payload: Mapping[str, Any]
    ) -> WebPushResult:
        payloads[uuid.UUID(str(subscription.id))] = dict(payload)
        return _sent_result(subscription)

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)
    localized_action = {
        "action": "open-schedule",
        "title": "Открыть расписание",
        "title_en": "Open schedule",
        "url": "/schedule",
    }
    plain_action = {"action": "details", "title": "Details", "url": "/details"}

    outcome = await delivery.redeliver_notifications(
        db_session,
        notification_ids=ids,
        actions=(localized_action, plain_action),
    )

    assert outcome.sent == 3
    assert payloads[en_sub_id]["actions"] == [
        {
            "action": "open-schedule",
            "title": "Open schedule",
            "url": "/schedule",
        },
        plain_action,
    ]
    for sub_id in (ru_sub_id, unset_sub_id):
        assert payloads[sub_id]["actions"] == [
            {
                "action": "open-schedule",
                "title": "Открыть расписание",
                "url": "/schedule",
            },
            plain_action,
        ]
    for payload in payloads.values():
        assert all("title_en" not in item for item in payload["actions"])
    assert localized_action["title_en"] == "Open schedule"


@pytest.mark.asyncio
async def test_outbox_event_preserves_action_title_en_for_redelivery(
    db_session: AsyncSession,
    user_factory: Any,
    push_enabled: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    en_user, en_sub = await _add_user_with_subscription(
        db_session, user_factory, language="en"
    )
    ru_user, ru_sub = await _add_user_with_subscription(
        db_session, user_factory, language="ru"
    )
    en_sub_id = uuid.UUID(str(en_sub.id))
    ru_sub_id = uuid.UUID(str(ru_sub.id))
    sent_payloads: dict[uuid.UUID, dict[str, Any]] = {}

    async def _send(
        subscription: PushSubscription, payload: Mapping[str, Any]
    ) -> WebPushResult:
        sent_payloads[uuid.UUID(str(subscription.id))] = dict(payload)
        return _sent_result(subscription)

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)
    plain_action = {"action": "details", "title": "Details", "url": "/details"}
    await delivery.create_notifications_for_users(
        db_session,
        title="Schedule",
        user_ids=[en_user.id, ru_user.id],
        push_via_outbox_only=True,
        actions=(
            {
                "action": "open-schedule",
                "title": "Открыть расписание",
                "title_en": "Open schedule",
                "url": "/schedule",
                "extra": "drop",
            },
            plain_action,
        ),
    )
    notification_ids = list(
        (
            await db_session.execute(
                select(Notification.id).where(
                    Notification.user_id.in_([en_user.id, ru_user.id])
                )
            )
        )
        .scalars()
        .all()
    )
    target_ids = {str(item) for item in notification_ids}
    events = (
        (
            await db_session.execute(
                select(StoredEvent).where(
                    StoredEvent.event_type == NotificationsRequested.EVENT_TYPE
                )
            )
        )
        .scalars()
        .all()
    )
    matching = [
        event
        for event in events
        if target_ids.issubset(set(event.payload.get("notification_ids", ())))
    ]
    assert len(matching) == 1
    stored_actions = matching[0].payload["actions"]
    assert stored_actions == [
        {
            "action": "open-schedule",
            "title": "Открыть расписание",
            "title_en": "Open schedule",
            "url": "/schedule",
        },
        plain_action,
    ]
    assert sent_payloads == {}
    await db_session.commit()

    outcome = await delivery.redeliver_notifications(
        db_session,
        notification_ids=notification_ids,
        actions=stored_actions,
    )

    assert outcome.sent == 2
    assert sent_payloads[en_sub_id]["actions"] == [
        {
            "action": "open-schedule",
            "title": "Open schedule",
            "url": "/schedule",
        },
        plain_action,
    ]
    assert sent_payloads[ru_sub_id]["actions"] == [
        {
            "action": "open-schedule",
            "title": "Открыть расписание",
            "url": "/schedule",
        },
        plain_action,
    ]
    for payload in sent_payloads.values():
        assert all("title_en" not in item for item in payload["actions"])


@pytest.mark.asyncio
async def test_direct_push_localizes_actions_and_strips_title_en(
    db_session: AsyncSession,
    user_factory: Any,
    push_enabled: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    en_user, en_sub = await _add_user_with_subscription(
        db_session, user_factory, language="en"
    )
    ru_user, ru_sub = await _add_user_with_subscription(
        db_session, user_factory, language="ru"
    )
    unset_user, unset_sub = await _add_user_with_subscription(
        db_session, user_factory, language=None
    )
    en_sub_id = uuid.UUID(str(en_sub.id))
    ru_sub_id = uuid.UUID(str(ru_sub.id))
    unset_sub_id = uuid.UUID(str(unset_sub.id))
    payloads: dict[uuid.UUID, dict[str, Any]] = {}

    async def _send(
        subscription: PushSubscription, payload: Mapping[str, Any]
    ) -> WebPushResult:
        payloads[uuid.UUID(str(subscription.id))] = dict(payload)
        return _sent_result(subscription)

    monkeypatch.setattr(webpush_module, "_send_push_async", _send)
    localized_action = {
        "action": "open-schedule",
        "title": "Открыть расписание",
        "title_en": "Open schedule",
        "url": "/schedule",
    }
    plain_action = {"action": "details", "title": "Details", "url": "/details"}

    created = await delivery.create_notifications_for_users(
        db_session,
        title="Schedule",
        user_ids=[en_user.id, ru_user.id, unset_user.id],
        push_via_outbox_only=False,
        actions=(localized_action, plain_action),
    )

    assert created == 3
    assert payloads[en_sub_id]["actions"] == [
        {
            "action": "open-schedule",
            "title": "Open schedule",
            "url": "/schedule",
        },
        plain_action,
    ]
    for sub_id in (ru_sub_id, unset_sub_id):
        assert payloads[sub_id]["actions"] == [
            {
                "action": "open-schedule",
                "title": "Открыть расписание",
                "url": "/schedule",
            },
            plain_action,
        ]
    for payload in payloads.values():
        assert all("title_en" not in item for item in payload["actions"])
    assert localized_action["title_en"] == "Open schedule"
    notification_ids = [
        str(item)
        for item in (
            await db_session.execute(
                select(Notification.id).where(
                    Notification.user_id.in_([en_user.id, ru_user.id, unset_user.id])
                )
            )
        )
        .scalars()
        .all()
    ]
    events = (
        (
            await db_session.execute(
                select(StoredEvent).where(
                    StoredEvent.event_type == NotificationsRequested.EVENT_TYPE
                )
            )
        )
        .scalars()
        .all()
    )
    matching = [
        event
        for event in events
        if set(notification_ids).issubset(
            set(event.payload.get("notification_ids", ()))
        )
    ]
    assert len(matching) == 1
    assert matching[0].payload["actions"] == [
        localized_action,
        plain_action,
    ]
