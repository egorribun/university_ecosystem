"""Meaningful branch closure for non-auth quality-foundation services."""

from __future__ import annotations

from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from uuid import UUID, uuid4

import pytest

from app.core.config.notifications import NotificationSettings
from app.core.events import MfaEmailDeliveryRequested
from app.services import event_handlers
from app.services.notifications import delivery

NOW = datetime(2026, 8, 25, 12, 0, tzinfo=UTC)


def test_notification_topic_settings_reject_unknown_topics() -> None:
    with pytest.raises(ValueError, match="Unknown notification topic"):
        NotificationSettings._validate_notifications_allowed_push_topics(
            ["news.published", "unknown.topic"]
        )


def _session_context(db: object) -> MagicMock:
    context = MagicMock()
    context.__aenter__ = AsyncMock(return_value=db)
    context.__aexit__ = AsyncMock(return_value=False)
    return context


@pytest.mark.asyncio
async def test_mfa_delivery_event_requires_id_and_commits(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with pytest.raises(ValueError, match="missing delivery_id"):
        await event_handlers.handle_mfa_email_delivery_requested(
            MfaEmailDeliveryRequested()
        )
    db = MagicMock(commit=AsyncMock())
    service = MagicMock(deliver=AsyncMock())
    sender = SimpleNamespace()
    sender_factory = MagicMock(return_value=sender)
    monkeypatch.setattr(event_handlers, "async_session", lambda: _session_context(db))
    monkeypatch.setattr(
        "app.auth.mfa.email_otp.build_configured_email_delivery_service",
        lambda: service,
    )
    monkeypatch.setattr("app.auth.mfa.email_otp.SmtpMfaEmailSender", sender_factory)
    delivery_id = uuid4()
    await event_handlers.handle_mfa_email_delivery_requested(
        MfaEmailDeliveryRequested(delivery_id=delivery_id)
    )
    service.deliver.assert_awaited_once()
    delivery_call = service.deliver.await_args
    assert delivery_call.args[0] is db
    assert delivery_call.kwargs["delivery_id"] == delivery_id
    assert delivery_call.kwargs["sender"] is sender
    sender_factory.assert_called_once_with()
    db.commit.assert_awaited_once()


def test_mfa_delivery_event_deserializes_schema_version() -> None:
    delivery_id = uuid4()
    payload = {"_schema_version": 1, "delivery_id": str(delivery_id)}
    event = MfaEmailDeliveryRequested.from_dict(payload)
    assert event.delivery_id == str(delivery_id)
    assert "_schema_version" not in payload


@pytest.mark.asyncio
async def test_notification_redelivery_early_contracts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db = MagicMock(execute=AsyncMock(), flush=AsyncMock())
    with pytest.raises(ValueError, match="Unsupported"):
        await delivery.redeliver_notifications(
            db, notification_ids=[uuid4()], channel="email"
        )
    assert (
        await delivery.redeliver_notifications(db, notification_ids=[])
        == delivery.NotificationRedeliveryOutcome()
    )
    monkeypatch.setattr(delivery, "_is_push_configured", lambda: False)
    with pytest.raises(delivery.NotificationRedeliveryError) as unavailable:
        await delivery.redeliver_notifications(db, notification_ids=[uuid4()])
    assert unavailable.value.outcome.retryable_failures == 1


@pytest.mark.asyncio
async def test_notification_redelivery_returns_when_rows_disappeared(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(delivery, "_is_push_configured", lambda: True)
    rows = MagicMock()
    rows.scalars.return_value.all.return_value = []
    db = MagicMock(execute=AsyncMock(return_value=rows), flush=AsyncMock())
    assert (
        await delivery.redeliver_notifications(db, notification_ids=[uuid4()])
        == delivery.NotificationRedeliveryOutcome()
    )


def _scalar_rows(rows: list[object]) -> MagicMock:
    result = MagicMock()
    result.scalars.return_value.all.return_value = rows
    return result


def _claimed(*pairs: tuple[object, object]) -> MagicMock:
    """Result of the claim insert: the (notification, subscription) pairs it won."""
    result = MagicMock()
    result.all.return_value = list(pairs)
    return result


def _session(side_effect: object) -> MagicMock:
    """Session double on PostgreSQL, so the claim takes its production branch."""
    bind = MagicMock()
    bind.dialect.name = "postgresql"
    return MagicMock(
        execute=AsyncMock(side_effect=side_effect),
        flush=AsyncMock(),
        commit=AsyncMock(),
        get_bind=MagicMock(return_value=bind),
    )


def _notification(user_id: UUID) -> SimpleNamespace:
    return SimpleNamespace(
        id=uuid4(),
        user_id=user_id,
        title="Title",
        body="Body",
        url="/news/1",
        type="news",
        created_at=NOW,
    )


def _subscription(user_id: UUID) -> SimpleNamespace:
    return SimpleNamespace(id=uuid4(), user_id=user_id, user=None)


@pytest.mark.asyncio
async def test_notification_redelivery_handles_users_without_subscriptions(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_id = uuid4()
    monkeypatch.setattr(delivery, "_is_push_configured", lambda: True)
    db = MagicMock(
        execute=AsyncMock(
            side_effect=[_scalar_rows([_notification(user_id)]), _scalar_rows([])]
        ),
        flush=AsyncMock(),
        commit=AsyncMock(),
    )
    assert (
        await delivery.redeliver_notifications(db, notification_ids=[uuid4()])
        == delivery.NotificationRedeliveryOutcome()
    )
    db.flush.assert_awaited_once()


@pytest.mark.asyncio
async def test_notification_redelivery_skips_null_journal_and_unsupported_topic(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_id = uuid4()
    notification = _notification(user_id)
    subscription = _subscription(user_id)
    subscription.endpoint = "https://push.example.test/subscription"
    null_delivery = SimpleNamespace(subscription_id=None)
    db = MagicMock(
        execute=AsyncMock(
            side_effect=[
                _scalar_rows([notification]),
                _scalar_rows([subscription]),
                _scalar_rows([null_delivery]),
            ]
        ),
        flush=AsyncMock(),
        commit=AsyncMock(),
    )
    monkeypatch.setattr(delivery, "_is_push_configured", lambda: True)
    monkeypatch.setattr(delivery, "subscription_supports_topic", lambda *_args: False)
    outcome = await delivery.redeliver_notifications(
        db, notification_ids=[notification.id]
    )
    journal_query = db.execute.await_args_list[2].args[0]
    assert "notification_deliveries.notification_id IN" in str(
        journal_query.whereclause
    )
    assert [notification.id] in journal_query.compile().params.values()
    assert outcome.terminal_failures == 1


@pytest.mark.asyncio
async def test_notification_redelivery_applies_user_quiet_hours_to_payload(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_id = uuid4()
    notification = _notification(user_id)
    subscription = _subscription(user_id)
    subscription.endpoint = "https://push.example.test/subscription"
    subscription.user = SimpleNamespace(
        preferences=SimpleNamespace(dnd_enabled=True, dnd_start=None, dnd_end=None)
    )
    db = _session(
        [
            _scalar_rows([notification]),
            _scalar_rows([subscription]),
            _scalar_rows([]),
            _claimed((notification.id, subscription.id)),
            MagicMock(),
        ]
    )
    monkeypatch.setattr(delivery, "_is_push_configured", lambda: True)
    monkeypatch.setattr(delivery, "subscription_supports_topic", lambda *_args: True)
    send = AsyncMock(
        return_value=delivery.WebPushResult(
            subscription_id=subscription.id,
            endpoint=subscription.endpoint,
            user_id=user_id,
            status="sent",
        )
    )
    monkeypatch.setattr(delivery.webpush_module, "_send_push_async", send)

    outcome = await delivery.redeliver_notifications(
        db, notification_ids=[notification.id]
    )

    assert outcome.sent == 1
    payload = send.await_args.args[1]
    assert payload["silent"] is True
    assert payload["vibrate"] == []
    assert payload["renotify"] is False
    assert payload["requireInteraction"] is False
    assert payload["data"]["dnd_suppressed"] is True


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("with_prior", "notification_type"),
    [(False, "news"), (True, "news"), (False, None)],
)
async def test_notification_redelivery_records_provider_exceptions(
    monkeypatch: pytest.MonkeyPatch,
    with_prior: bool,
    notification_type: str | None,
) -> None:
    user_id = uuid4()
    notification = _notification(user_id)
    notification.type = notification_type
    subscription = _subscription(user_id)
    prior = SimpleNamespace(
        notification_id=notification.id,
        subscription_id=subscription.id,
        status="error",
        delivered_at=NOW,
        status_code=503,
        detail="old",
    )
    journal = [prior] if with_prior else []
    db = _session(
        [
            _scalar_rows([notification]),
            _scalar_rows([subscription]),
            _scalar_rows(journal),
            _claimed((notification.id, subscription.id)),
            MagicMock(),
            MagicMock(),
        ]
    )
    monkeypatch.setattr(delivery, "_is_push_configured", lambda: True)
    monkeypatch.setattr(delivery, "subscription_supports_topic", lambda *_args: True)
    monkeypatch.setattr(delivery, "normalize_topic", lambda _topic: None)
    monkeypatch.setattr(
        delivery.webpush_module,
        "_send_push_async",
        AsyncMock(
            side_effect=RuntimeError("https://push.example.test/private-endpoint")
        ),
    )
    build_row = MagicMock(side_effect=delivery._build_delivery_row)
    monkeypatch.setattr(delivery, "_build_delivery_row", build_row)
    record_failed = MagicMock()
    monkeypatch.setattr(delivery.metrics, "record_notification_failed", record_failed)
    outcome = await delivery.redeliver_notifications(
        db, notification_ids=[notification.id]
    )
    assert outcome.retryable_failures == 1
    record_failed.assert_called_once_with(
        notification_type=notification_type or "unknown",
        reason="exception",
    )
    if with_prior:
        assert prior.status == "error"
        assert prior.delivered_at is None
        assert prior.status_code is None
        assert prior.detail == "exception:RuntimeError"
        assert "private-endpoint" not in prior.detail
    else:
        assert build_row.call_args is not None
        assert build_row.call_args.kwargs["status"] == "error"
        assert build_row.call_args.kwargs["detail"] == "exception:RuntimeError"
        assert "private-endpoint" not in build_row.call_args.kwargs["detail"]


@pytest.mark.asyncio
async def test_notification_creation_stops_after_topic_preference_filter(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(delivery, "_is_push_configured", lambda: True)
    monkeypatch.setattr(
        delivery, "filter_user_ids_by_topic", AsyncMock(return_value=[])
    )
    db = MagicMock(execute=AsyncMock(), flush=AsyncMock())
    assert (
        await delivery.create_notifications_for_users(
            db,
            title="Filtered",
            user_ids=[uuid4()],
            topic="news.published",
        )
        == 0
    )
