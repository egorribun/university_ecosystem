"""Focused closure tests for the domain event registry and bus."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import UUID, uuid4

import pytest

import app.core.events as events
from app.core.events import (
    AttachmentCleanupRequested,
    ChatDeleted,
    EventBus,
    EventCreated,
    EventEmitterMixin,
    EventMetadata,
    EventRegistration,
    EventUpdated,
    GradeAssigned,
    GradeModified,
    MessageSent,
    MfaEnabled,
    NewsCreated,
    NewsUpdated,
    NotificationDeadLetterRetried,
    NotificationSent,
    NotificationsRequested,
    ScheduleCreated,
    ScheduleDeleted,
    ScheduleUpdated,
    UserCreated,
    UserDeleted,
    UserLoggedIn,
    UserUpdated,
)
from app.core.tenant import set_current_tenant, tenant_id_ctx
from tests.helpers.log_events import captured_log_events


def _bus_wait(side_effect: object):
    """Replace ``asyncio.wait`` for the event bus only, not for the whole process."""
    scoped = SimpleNamespace(**vars(asyncio))
    scoped.wait = AsyncMock(side_effect=side_effect)
    return patch.object(events, "asyncio", scoped)


def _debug(event: str, *args: object) -> dict[str, object]:
    entry: dict[str, object] = {"event": event, "log_level": "debug"}
    if args:
        entry["positional_args"] = args
    return entry


def test_registry_snapshot_and_all_event_from_dict_variants() -> None:
    snapshot = events.get_registered_events()
    assert snapshot["UserCreated"] is UserCreated
    snapshot.pop("UserCreated")
    assert events.get_registered_events()["UserCreated"] is UserCreated

    cases = [
        (EventUpdated, {"event_id_entity": str(uuid4()), "title": "updated"}),
        (EventRegistration, {"event_id_entity": str(uuid4()), "user_id": str(uuid4())}),
        (NewsCreated, {"news_id": str(uuid4()), "title": "news"}),
        (NewsUpdated, {"news_id": str(uuid4()), "title": "updated"}),
        (
            AttachmentCleanupRequested,
            {"chat_id": str(uuid4()), "attachment_urls": ["a"]},
        ),
        (
            NotificationSent,
            {"notification_id": "notification", "notification_type": "push"},
        ),
        (NotificationsRequested, {"notification_ids": ["one"], "channel": "email"}),
        (EventCreated, {"event_id_entity": str(uuid4()), "organizer_id": str(uuid4())}),
        (MessageSent, {"message_id": str(uuid4()), "content_preview": "hello"}),
        (ChatDeleted, {"chat_id": str(uuid4()), "participant_id": str(uuid4())}),
        (MfaEnabled, {"user_id": str(uuid4()), "method": "totp"}),
        (UserDeleted, {"user_id": str(uuid4())}),
        (UserLoggedIn, {"user_id": str(uuid4()), "ip_address": "127.0.0.1"}),
        (UserUpdated, {"user_id": str(uuid4()), "updated_fields": ["email"]}),
    ]
    for event_class, payload in cases:
        payload["_schema_version"] = 2
        payload["unknown"] = "ignored"
        event = event_class.from_dict(payload)
        assert event.event_type == event_class.EVENT_TYPE


def test_schedule_and_grade_events_filter_schema_metadata() -> None:
    cases = [
        (ScheduleCreated, {"schedule_id": str(uuid4()), "subject": "Math"}),
        (ScheduleUpdated, {"schedule_id": str(uuid4()), "changes": {"room": "A"}}),
        (GradeAssigned, {"grade_id": str(uuid4()), "score": 95.0}),
        (GradeModified, {"grade_id": str(uuid4()), "new_score": 98.0}),
    ]
    for event_class, payload in cases:
        payload["_schema_version"] = 2
        payload["unknown"] = "ignored"
        event = event_class.from_dict(payload)
        assert event.event_type == event_class.EVENT_TYPE


def test_schedule_deleted_rebuilds_trusted_envelope_and_consumes_schema_version() -> (
    None
):
    forged_time = datetime(2000, 1, 1, tzinfo=UTC)
    payload = {
        "_schema_version": 2,
        "event_id": "forged-event-id",
        "occurred_at": forged_time,
        "metadata": EventMetadata(source="forged"),
        "schedule_id": "lesson-1",
        "subject": "Mathematics",
        "unknown": "ignored",
    }

    event = ScheduleDeleted.from_dict(payload)

    assert event.event_id != "forged-event-id"
    assert event.occurred_at != forged_time
    assert event.metadata.source == "app"
    assert event.schedule_id == "lesson-1"
    assert event.subject == "Mathematics"
    assert "_schema_version" not in payload
    assert (
        ScheduleDeleted.from_dict({"schedule_id": "lesson-2"}).schedule_id == "lesson-2"
    )


def test_notification_dead_letter_retry_consumes_optional_schema_version() -> None:
    payload = {"_schema_version": 2, "batch_count": "3"}

    event = NotificationDeadLetterRetried.from_dict(payload)

    assert event.batch_count == 3
    assert "_schema_version" not in payload
    assert NotificationDeadLetterRetried.from_dict({"batch_count": 4}).batch_count == 4


def test_registry_accepts_class_without_event_type_without_alias() -> None:
    before = events.get_registered_events()

    class NoEventType:
        pass

    try:
        assert events.register_domain_event(NoEventType) is NoEventType
        assert events.get_registered_events()["NoEventType"] is NoEventType
        assert "NoEventType.EVENT_TYPE" not in events.get_registered_events()
    finally:
        events._EVENT_REGISTRY.clear()
        events._EVENT_REGISTRY.update(before)


def test_capture_domain_events_serializes_changed_and_tracked_emitters() -> None:
    class StoredEvent:
        def __init__(self, **kwargs: object) -> None:
            self.__dict__.update(kwargs)

    class Entity(EventEmitterMixin):
        pass

    tracked = Entity()
    tracked.id = UUID("019c1468-f495-7980-9ad0-d8f31705df79")
    tracked._pending_domain_events = [
        UserCreated(user_id=uuid4(), email="user@example.com")
    ]
    unsafe = Entity()
    unsafe.id = object()
    unsafe._pending_domain_events = [UserDeleted(user_id=uuid4())]
    session = SimpleNamespace(
        new={tracked, unsafe},
        dirty=set(),
        deleted=set(),
        info={"_event_emitters": {tracked}},
    )

    with patch("app.models.domain_events.StoredEvent", StoredEvent):
        events.capture_domain_events(session, None)

    stored = session.info["_pending_stored_events"]
    assert len(stored) == 2
    assert {item.aggregate_id for item in stored} == {str(tracked.id), "unknown"}
    assert session.info["_event_emitters"] == set()
    assert tracked._pending_domain_events == []
    assert unsafe._pending_domain_events == []


def test_record_event_tracks_session_bound_emitters_and_empty_capture_is_safe() -> None:
    class Entity(EventEmitterMixin):
        pass

    session = SimpleNamespace(info={})
    entity = Entity()
    with patch("sqlalchemy.inspect", return_value=SimpleNamespace(session=session)):
        entity.record_event(UserCreated(email="tracked@example.com"))
    assert entity in session.info["_event_emitters"]

    empty_session = SimpleNamespace(new=set(), dirty=set(), deleted=set(), info={})
    events.capture_domain_events(empty_session, None)
    assert empty_session.info == {}


def test_register_event_listeners_registers_all_hooks() -> None:
    with (
        patch("sqlalchemy.event.contains", return_value=False),
        patch("sqlalchemy.event.listen") as listen,
    ):
        asyncio.run(events.register_event_listeners())

    assert [call.args[1:] for call in listen.call_args_list] == [
        ("after_flush", events.capture_domain_events),
        ("after_flush_postexec", events._persist_captured_events),
        ("before_commit", events.capture_on_commit),
    ]


def test_persist_and_commit_helpers_cover_empty_and_pending_states() -> None:
    pending = object()
    session = MagicMock()
    session.info = {"_pending_stored_events": [pending]}
    events._persist_captured_events(session, None)
    session.add_all.assert_called_once_with([pending])

    session.info = {}
    events._persist_captured_events(session, None)
    session.add_all.assert_called_once()

    with (
        patch.object(events, "capture_domain_events") as capture,
        patch.object(events, "_persist_captured_events") as persist,
    ):
        events.capture_on_commit(session)
    capture.assert_called_once_with(session, None)
    persist.assert_called_once_with(session, None)


@pytest.mark.asyncio
async def test_event_bus_timeout_middleware_exception_and_cancel_paths() -> None:
    event = UserCreated(email="user@example.com")
    bus = EventBus()

    await EventBus().publish(event)

    async def handler(_event: object) -> None:
        await asyncio.sleep(1)

    bus.subscribe(event.event_type, handler)

    async def pending_wait(tasks: set[asyncio.Task[object]], timeout: float):
        del timeout
        return set(), tasks

    with _bus_wait(pending_wait):
        await bus.publish(event)

    failing_bus = EventBus()

    async def failing_middleware(_event: object, _next: object) -> None:
        raise RuntimeError("middleware failed")

    failing_bus.add_middleware(failing_middleware)
    failing_bus.subscribe(event.event_type, handler)
    with pytest.raises(RuntimeError, match="middleware failed"):
        await failing_bus.publish(event)

    cancelled_bus = EventBus()
    cancelled_bus.subscribe(event.event_type, handler)
    with _bus_wait(asyncio.CancelledError):
        with pytest.raises(asyncio.CancelledError):
            await cancelled_bus.publish(event)

    bus.unsubscribe(event.event_type, handler)
    bus.unsubscribe(event.event_type, handler)
    bus.unsubscribe_all(handler)


@pytest.mark.asyncio
async def test_event_bus_external_cancellation_awaits_child_handler_cleanup() -> None:
    event = UserCreated(email="cancel-cleanup@example.com")
    bus = EventBus()
    handler_started = asyncio.Event()
    cleanup_complete = asyncio.Event()

    async def hanging_handler(_event: object) -> None:
        handler_started.set()
        try:
            await asyncio.Future()
        finally:
            # Make cleanup asynchronous so an un-awaited child task is observable.
            await asyncio.sleep(0)
            cleanup_complete.set()

    async def wait_forever(
        _tasks: set[asyncio.Task[object]], *, timeout: float
    ) -> None:
        del timeout
        await asyncio.Future()

    bus.subscribe(event.event_type, hanging_handler)
    with _bus_wait(wait_forever):
        publish_task = asyncio.create_task(bus.publish(event))
        await handler_started.wait()
        publish_task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await publish_task

    assert cleanup_complete.is_set()


@pytest.mark.asyncio
async def test_event_bus_timeout_awaits_child_handler_cleanup() -> None:
    event = UserCreated(email="timeout-cleanup@example.com")
    bus = EventBus()
    handler_started = asyncio.Event()
    cleanup_complete = asyncio.Event()

    async def hanging_handler(_event: object) -> None:
        handler_started.set()
        try:
            await asyncio.Future()
        finally:
            # Keep cleanup asynchronous so timeout ownership is observable.
            await asyncio.sleep(0)
            cleanup_complete.set()

    async def pending_wait(
        tasks: set[asyncio.Task[object]], *, timeout: float
    ) -> tuple[set[asyncio.Task[object]], set[asyncio.Task[object]]]:
        del timeout
        await handler_started.wait()
        return set(), tasks

    bus.subscribe(event.event_type, hanging_handler)
    with _bus_wait(pending_wait):
        await bus.publish(event)

    assert cleanup_complete.is_set()


@pytest.mark.asyncio
async def test_durable_event_requires_specific_handler_even_with_wildcard() -> None:
    event = UserCreated(email="user@example.test")
    bus = EventBus()
    observed: list[str] = []

    async def wildcard(_event: object) -> None:
        observed.append("wildcard")

    bus.subscribe_all(wildcard)
    with pytest.raises(RuntimeError, match="No durable event handler registered"):
        await bus.publish(event, durable=True)
    assert observed == []
    await bus.publish(event)
    assert observed == ["wildcard"]


@pytest.mark.asyncio
async def test_durable_event_failure_is_sanitized_and_retryable() -> None:
    event = UserCreated(email="user@example.test")
    bus = EventBus()
    completed_event_ids: set[str] = set()
    delivered: list[str] = []
    attempts = 0

    async def idempotent_handler(evt: UserCreated) -> None:
        if evt.event_id not in completed_event_ids:
            delivered.append(evt.event_id)
            completed_event_ids.add(evt.event_id)

    async def flaky_handler(_event: UserCreated) -> None:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise RuntimeError("recipient user@example.test, code 123456")

    bus.subscribe(event.event_type, idempotent_handler)
    bus.subscribe(event.event_type, flaky_handler)
    with pytest.raises(RuntimeError, match="Durable event handler failed") as error:
        await bus.publish(event, durable=True)
    assert error.value.__cause__ is None
    assert "user@example.test" not in str(error.value)
    assert "123456" not in str(error.value)
    await bus.publish(event, durable=True)
    assert attempts == 2
    assert delivered == [event.event_id]


@pytest.mark.asyncio
async def test_durable_event_deferral_is_not_collapsed_into_handler_failure() -> None:
    event = UserCreated(email="user@example.test")
    bus = EventBus()

    async def deferred(_event: object) -> None:
        raise events.DurableEventDeferred()

    bus.subscribe(event.event_type, deferred)
    with pytest.raises(events.DurableEventDeferred):
        await bus.publish(event, durable=True)


@pytest.mark.asyncio
async def test_durable_handler_cancellation_is_not_masked_as_a_failure() -> None:
    event = UserCreated(email="user@example.test")
    bus = EventBus()

    async def cancelled(_event: object) -> None:
        raise asyncio.CancelledError

    bus.subscribe(event.event_type, cancelled)
    with pytest.raises(asyncio.CancelledError):
        await bus.publish(event, durable=True)


@pytest.mark.asyncio
async def test_durable_event_timeout_is_retryable_after_child_cleanup() -> None:
    event = UserCreated(email="user@example.test")
    bus = EventBus()
    started = asyncio.Event()
    release = asyncio.Event()
    cleaned = asyncio.Event()

    async def late_handler(_event: object) -> None:
        started.set()
        try:
            await release.wait()
        finally:
            await asyncio.sleep(0)
            cleaned.set()

    async def pending_wait(
        tasks: set[asyncio.Task[object]], *, timeout: float
    ) -> tuple[set[asyncio.Task[object]], set[asyncio.Task[object]]]:
        del timeout
        await started.wait()
        release.set()
        return set(), tasks

    bus.subscribe(event.event_type, late_handler)
    with _bus_wait(pending_wait):
        with pytest.raises(TimeoutError, match="Durable event dispatch timed out"):
            await bus.publish(event, durable=True)
    assert cleaned.is_set()


@pytest.mark.asyncio
async def test_durable_push_delivery_is_not_cut_by_the_dispatch_timer() -> None:
    """A cut dispatch drops its claims, so its retry sends finished pushes again."""
    event = events.NotificationsRequested(notification_ids=[str(uuid4())])
    bus = EventBus()
    started = asyncio.Event()
    completed = asyncio.Event()

    async def deliver(_event: object) -> None:
        started.set()
        await asyncio.sleep(0)
        completed.set()

    async def pending_wait(
        tasks: set[asyncio.Task[object]], *, timeout: float
    ) -> tuple[set[asyncio.Task[object]], set[asyncio.Task[object]]]:
        del timeout
        await started.wait()
        return set(), tasks

    bus.subscribe(event.event_type, deliver)
    with _bus_wait(pending_wait):
        await bus.publish(event, durable=True)
    assert completed.is_set()


@pytest.mark.asyncio
async def test_durable_attachment_cleanup_waits_for_bounded_storage_work() -> None:
    event = events.AttachmentCleanupRequested(attachment_urls=["/static/chat/one"])
    bus = EventBus()
    started = asyncio.Event()
    completed = asyncio.Event()

    async def cleanup(_event: object) -> None:
        started.set()
        await asyncio.sleep(0)
        completed.set()

    async def pending_wait(
        tasks: set[asyncio.Task[object]], *, timeout: float
    ) -> tuple[set[asyncio.Task[object]], set[asyncio.Task[object]]]:
        del timeout
        await started.wait()
        return set(), tasks

    bus.subscribe(event.event_type, cleanup)
    with _bus_wait(pending_wait):
        await bus.publish(event, durable=True)
    assert completed.is_set()


@pytest.mark.asyncio
async def test_event_bus_successful_chain_and_handler_registry_lifecycle() -> None:
    event = UserCreated(email="success@example.com")
    bus = EventBus()

    async def successful_handler(_event: object) -> None:
        return None

    bus.subscribe(event.event_type, successful_handler)
    bus.subscribe_all(successful_handler)
    assert bus.get_handler_count(event.event_type) == 2
    assert bus.get_handler_count() == 2
    await bus.publish(event)

    bus.unsubscribe_all(successful_handler)
    bus.unsubscribe_all(successful_handler)
    bus.clear()
    assert bus.get_handler_count() == 0


@pytest.mark.asyncio
async def test_safe_handle_reports_dlq_failure() -> None:
    bus = EventBus()
    event = UserCreated(email="user@example.com")

    async def failing_handler(_event: object) -> None:
        raise RuntimeError("handler failed")

    dlq = MagicMock()
    dlq.add = AsyncMock(side_effect=RuntimeError("dlq failed"))
    bus.set_dlq(dlq)
    await bus._safe_handle(failing_handler, event)
    dlq.add.assert_awaited_once()

    no_dlq_bus = EventBus()
    await no_dlq_bus._safe_handle(failing_handler, event)


def test_subscriptions_and_middleware_are_reported() -> None:
    async def handler(_event: object) -> None:
        return None

    async def tracing(_event: object, _next: object) -> None:
        return None

    class Auditing:
        async def __call__(self, _event: object, _next: object) -> None:
            return None

    bus = EventBus()
    with captured_log_events(events) as logs:
        bus.add_middleware(tracing)
        bus.add_middleware(Auditing())
        bus.subscribe("user.created", handler)
        bus.subscribe_all(handler)

    assert logs == [
        _debug("Middleware added: %s", "tracing"),
        _debug("Middleware added: %s", "Auditing"),
        _debug("Handler subscribed to %s", "user.created"),
        _debug("Handler subscribed to all events"),
    ]


@pytest.mark.asyncio
async def test_publication_is_reported_with_the_number_of_handlers() -> None:
    received: list[object] = []

    async def handler(event: object) -> None:
        received.append(event)

    event = UserCreated(email="report@example.test")
    silent, bus = EventBus(), EventBus()
    bus.subscribe(event.event_type, handler)
    bus.subscribe_all(handler)

    with captured_log_events(events) as logs:
        await silent.publish(event)
        await bus.publish(event)

    assert logs == [
        _debug("No handlers for event %s", "user.created"),
        _debug("Publishing %s to %d handlers", "user.created", 2),
    ]
    assert received == [event, event]


@pytest.mark.asyncio
async def test_middleware_passes_the_same_event_on() -> None:
    seen: list[object] = []

    async def middleware(event: object, next_handler) -> None:
        seen.append(event)
        await next_handler(event)

    async def handler(event: object) -> None:
        seen.append(event)

    event = UserCreated(email="chain@example.test")
    bus = EventBus()
    bus.add_middleware(middleware)
    bus.add_middleware(middleware)
    bus.subscribe(event.event_type, handler)

    await bus.publish(event)

    assert len(seen) == 3 and all(item is event for item in seen)


@pytest.mark.asyncio
async def test_a_cancelled_handler_does_not_stop_the_others() -> None:
    finished: list[str] = []

    async def cancelled(_event: object) -> None:
        raise asyncio.CancelledError

    async def slow(_event: object) -> None:
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        finished.append("slow")

    event = UserCreated(email="cancelled@example.test")
    bus = EventBus()
    bus.subscribe(event.event_type, cancelled)
    bus.subscribe(event.event_type, slow)

    await bus.publish(event)

    assert finished == ["slow"]


@pytest.mark.asyncio
@pytest.mark.parametrize("durable", [False, True])
@pytest.mark.parametrize(
    "event",
    [UserCreated(), events.MfaEmailDeliveryRequested()],
    ids=["ordinary", "mfa-mail"],
)
async def test_a_dispatch_over_ten_seconds_is_reported_and_cancelled(
    event: events.DomainEvent, durable: bool
) -> None:
    started, release = asyncio.Event(), asyncio.Event()
    outcome: list[str] = []
    limits: list[float] = []
    external = durable and isinstance(event, events.MfaEmailDeliveryRequested)

    async def handler(_event: object) -> None:
        started.set()
        try:
            await release.wait()
            outcome.append("done")
        except asyncio.CancelledError:
            outcome.append("cancelled")
            raise

    async def expired(tasks, *, timeout):
        limits.append(timeout)
        await started.wait()
        if external:
            release.set()
        return set(), tasks

    bus = EventBus()
    bus.subscribe(event.event_type, handler)
    with (
        _bus_wait(expired),
        captured_log_events(events) as logs,
    ):
        if durable and not external:
            with pytest.raises(TimeoutError):
                await bus.publish(event, durable=True)
        else:
            await bus.publish(event, durable=durable)

    identity = {"event_type": event.event_type, "event_id": event.event_id}
    reported = [entry for entry in logs if entry["log_level"] != "debug"]
    assert limits == [10.0]
    assert outcome == (["done"] if external else ["cancelled"])
    assert reported == [
        {
            "event": (
                "Durable external delivery exceeded event dispatch timer"
                if external
                else "Event production timed out (10s)"
            ),
            "log_level": "warning" if external else "error",
            "extra": identity,
        }
    ]


@pytest.mark.asyncio
async def test_a_bus_without_a_dead_letter_queue_reports_only_the_failure() -> None:
    async def failing_handler(_event: object) -> None:
        raise ValueError("private detail")

    event = UserCreated(email="no-dlq@example.test")
    with captured_log_events(events) as logs:
        await EventBus()._safe_handle(failing_handler, event)

    assert logs == [
        {
            "event": "Domain event handler failed",
            "log_level": "error",
            "event_type": "user.created",
            "handler_name": "failing_handler",
            "error_type": "ValueError",
        }
    ]


def test_recording_stamps_the_current_tenant_and_keeps_the_rest() -> None:
    tenant = str(uuid4())
    session = SimpleNamespace(info={})
    entity = EventEmitterMixin()
    event = UserCreated(metadata=EventMetadata(correlation_id="corr-7"))

    token = set_current_tenant(tenant)
    try:
        with patch("sqlalchemy.inspect", return_value=SimpleNamespace(session=session)):
            entity.record_event(event)
    finally:
        tenant_id_ctx.reset(token)

    assert event.metadata == EventMetadata(correlation_id="corr-7", tenant_id=tenant)
    assert entity._pending_domain_events == [event]
    assert session.info["_event_emitters"] == {entity}
