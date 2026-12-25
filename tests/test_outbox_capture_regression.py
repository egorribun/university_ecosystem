"""Regression tests for central producer-side outbox capture.

The fix (`app/core/events.py`) closed a systemic gap that broke the
ENTIRE domain-event/outbox subsystem (new_message, notifications, embeddings,
attachment-cleanup) — `stored_events` was empty for ALL aggregate types in.

Root cause: an aggregate flushed BEFORE its ``record_event`` call (the real
trigger: ``repository.create_message()`` flushes the Message, THEN
``command_service`` records ``MessageSent``) is *persistent* — it sits in none of
``session.new | session.dirty | session.deleted`` at the next flush — so the
``after_flush`` listener (``capture_domain_events``) never saw it. For a
content-only commit, no further flush ever fired, so the StoredEvent (outbox row)
was silently dropped.

The fix added three things:
  1. ``_event_emitters`` tracking in ``record_event`` (registers the emitter on
     ``session.info`` so capture can scan it even when it is not in new/dirty/deleted),
  2. a scan of that tracked set inside ``capture_domain_events``,
  3. a ``before_commit`` catch-all (``capture_on_commit``) — ``before_commit`` fires
     on EVERY commit regardless of pending flushes, so it reliably captures events
     recorded after their emitter's last flush.

These tests guard all three so a future refactor cannot silently re-break the
outbox. The downstream consumer (``handle_message_sent``) is guarded separately by
``tests/services/test_chat_helpers.py``; THIS file guards the PRODUCER (the capture
mechanism that writes the StoredEvent in the first place).
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import ClassVar

import pytest
from sqlalchemy import event as sa_event
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.core import events
from app.core.events import (
    DomainEvent,
    EventEmitterMixin,
    EventMetadata,
    MessageSent,
    _persist_captured_events,
    capture_domain_events,
    capture_on_commit,
    register_event_listeners,
)
from app.core.tenant import set_current_tenant, tenant_id_ctx
from app.models.domain_events import StoredEvent
from app.models.news import News
from tests.helpers.log_events import captured_log_events


@pytest.mark.asyncio
async def test_event_recorded_after_flush_is_captured_at_commit(db_session) -> None:
    """THE regression: record an event AFTER the emitter's last flush → the
    ``before_commit`` catch-all persists exactly one StoredEvent at commit.

    Reproduces the exact production trigger end-to-end (flush, then
    ``record_event``, then commit with NO further flush) through the real
    ``record_event`` ``_event_emitters`` tracking + the ``before_commit``
    listener + real StoredEvent persistence. Without ALL THREE of the
    additions, NO StoredEvent is produced — the systemic gap.

    ``News`` is the minimal constructable ``EventEmitterMixin`` aggregate; the
    capture listener is model-agnostic, so it stands in for the ``Message`` that
    triggered the real bug. The recorded ``MessageSent`` is the exact event whose
    ``chat.message_sent`` outbox row was being dropped (closing the §Honesty
    new_message-live gap).
    """
    await register_event_listeners()  # idempotent — ensures the 3 listeners are wired

    news = News(title="W205 capture regression", content="record-after-flush")
    db_session.add(news)
    await db_session.flush()  # news is now PERSISTENT — absent from new|dirty|deleted

    # Record the event AFTER the flush — the scenario after_flush alone never sees.
    news.record_event(MessageSent(message_id=uuid.uuid4(), content_preview="x"))

    await db_session.commit()  # before_commit → capture_on_commit → StoredEvent

    count = await db_session.scalar(
        select(func.count())
        .select_from(StoredEvent)
        .where(
            StoredEvent.aggregate_type == "News",
            StoredEvent.aggregate_id == str(news.id),
            StoredEvent.event_type == "chat.message_sent",
        )
    )
    assert count == 1  # exactly one — and idempotent even under double-listener init


@pytest.mark.asyncio
async def test_register_event_listeners_wires_all_three_capture_listeners() -> None:
    """Wiring guard: dropping the ``before_commit`` registration (or either
    ``after_flush`` listener) would silently re-break the outbox — this fails if
    any of the three capture listeners is unwired on the base ``Session``.
    """
    await register_event_listeners()

    assert sa_event.contains(Session, "after_flush", capture_domain_events)
    assert sa_event.contains(Session, "after_flush_postexec", _persist_captured_events)
    # The catch-all — the one that closed the systemic gap.
    assert sa_event.contains(Session, "before_commit", capture_on_commit)


def test_capture_on_commit_idempotent_with_prior_after_flush() -> None:
    """``capture_on_commit`` reuses collect+persist; ``clear_events()`` empties the
    emitter after the first pass, so an ``after_flush`` capture followed by the
    ``before_commit`` catch-all produces exactly ONE StoredEvent — no duplicate
    (safe even with the x2 listener init the commit message calls out).
    """

    class _FakeEmitter:
        def __init__(self) -> None:
            self.id = uuid.uuid4()
            self._pending_domain_events = [
                MessageSent(message_id=uuid.uuid4(), content_preview="y")
            ]

        def clear_events(self) -> None:
            self._pending_domain_events = []

    class _FakeSession:
        """Minimal Session stand-in: an emitter tracked in ``_event_emitters`` but
        absent from new|dirty|deleted — the exact post-flush-record state."""

        def __init__(self, emitter: _FakeEmitter) -> None:
            self.new: set = set()
            self.dirty: set = set()
            self.deleted: set = set()
            self.info: dict = {"_event_emitters": {emitter}}
            self.added: list = []

        def add_all(self, objs) -> None:
            self.added.extend(objs)

    emitter = _FakeEmitter()
    session = _FakeSession(emitter)

    # after_flush pass (collect) + after_flush_postexec (persist).
    capture_domain_events(session, None)
    _persist_captured_events(session, None)
    assert len(session.added) == 1  # captured once
    assert isinstance(session.added[0], StoredEvent)
    assert session.added[0].event_type == "chat.message_sent"
    assert emitter._pending_domain_events == []  # cleared
    assert session.info["_event_emitters"] == set()  # tracked set drained

    # before_commit catch-all — emitter already cleared → collects nothing → no duplicate.
    capture_on_commit(session)
    assert len(session.added) == 1  # STILL exactly one, not two


@dataclass
class _VersionedEvent(DomainEvent):
    EVENT_TYPE: ClassVar[str] = "test.versioned"
    EVENT_VERSION: ClassVar[int] = 3

    note: str = ""


@dataclass
class _UnversionedEvent(DomainEvent):
    EVENT_TYPE: ClassVar[str] = "test.unversioned"

    note: str = ""


class _Aggregate(EventEmitterMixin):
    def __init__(self, **attributes: object) -> None:
        for name, value in attributes.items():
            setattr(self, name, value)


def _flush(**collections: set) -> SimpleNamespace:
    state = {"new": set(), "dirty": set(), "deleted": set(), "info": {}}
    return SimpleNamespace(**(state | collections))


def _captured(session: SimpleNamespace) -> list[StoredEvent]:
    capture_domain_events(session, None)
    return session.info.get("_pending_stored_events", [])


@pytest.mark.parametrize("state", ["new", "dirty", "deleted", "tracked"])
def test_an_emitter_is_captured_in_every_flush_state(state: str) -> None:
    aggregate = _Aggregate(id="only")
    aggregate.record_event(_VersionedEvent(note="x"))
    session = _flush()
    if state == "tracked":
        session.info["_event_emitters"] = {aggregate}
    else:
        setattr(session, state, {aggregate})

    assert [row.aggregate_id for row in _captured(session)] == ["only"]
    assert aggregate._pending_domain_events == []
    assert session.info.get("_event_emitters", set()) == set()


def test_a_dirty_emitter_is_kept_when_nothing_is_deleted() -> None:
    created, changed = _Aggregate(id="created"), _Aggregate(id="changed")
    for aggregate in (created, changed):
        aggregate.record_event(_VersionedEvent())

    rows = _captured(_flush(new={created}, dirty={changed}))

    assert sorted(row.aggregate_id for row in rows) == ["changed", "created"]


def test_the_stored_row_carries_the_event_and_its_tracing_data() -> None:
    aggregate_id, actor, tenant = uuid.uuid4(), uuid.uuid4(), str(uuid.uuid4())
    event = _VersionedEvent(
        event_id="event-1",
        occurred_at=datetime(2026, 3, 1, 8, 30, tzinfo=UTC),
        metadata=EventMetadata(correlation_id="corr-1", user_id=actor),
        note="kept",
    )
    aggregate = _Aggregate(id=aggregate_id)
    token = set_current_tenant(tenant)
    try:
        aggregate.record_event(event)
    finally:
        tenant_id_ctx.reset(token)

    (row,) = _captured(_flush(new={aggregate}))

    assert row.event_type == "test.versioned"
    assert row.aggregate_type == "_Aggregate"
    assert row.aggregate_id == str(aggregate_id)
    assert row.aggregate_id_uuid == aggregate_id
    assert row.payload == {"_schema_version": 3, "note": "kept"}
    assert row.metadata_ == {
        "event_id": "event-1",
        "occurred_at": "2026-03-01T08:30:00+00:00",
        "correlation_id": "corr-1",
        "user_id": str(actor),
        "tenant_id": tenant,
    }


def test_an_event_without_actor_tenant_or_version_uses_the_defaults() -> None:
    aggregate = _Aggregate(id="news-1")
    aggregate.record_event(_UnversionedEvent(event_id="event-2"))

    (row,) = _captured(_flush(new={aggregate}))

    assert row.payload == {"_schema_version": 1, "note": ""}
    assert row.metadata_["user_id"] is None
    assert "tenant_id" not in row.metadata_
    assert (row.aggregate_id, row.aggregate_id_uuid) == ("news-1", None)


@pytest.mark.parametrize(
    ("attributes", "stored_id", "warned"),
    [
        ({"id": 7}, "7", False),
        ({}, "unknown", False),
        ({"id": None}, "unknown", True),
        ({"id": ["a"]}, "unknown", True),
    ],
)
def test_only_an_unusable_aggregate_id_is_replaced_and_reported(
    attributes: dict, stored_id: str, warned: bool
) -> None:
    aggregate = _Aggregate(**attributes)
    aggregate.record_event(_VersionedEvent())

    with captured_log_events(events) as logs:
        (row,) = _captured(_flush(new={aggregate}))

    assert (row.aggregate_id, row.aggregate_id_uuid) == (stored_id, None)
    warning = {
        "event": "Unsafe aggregate ID detected",
        "log_level": "warning",
        "extra": {"aggregate_type": "_Aggregate"},
    }
    assert logs == ([warning] if warned else [])


@pytest.mark.asyncio
async def test_repeated_registration_adds_each_listener_once(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    hooks = {
        "after_flush": "capture_domain_events",
        "after_flush_postexec": "_persist_captured_events",
        "before_commit": "capture_on_commit",
    }

    def inert():
        return lambda *_args: None

    listeners = {hook: inert() for hook in hooks}
    for hook, name in hooks.items():
        monkeypatch.setattr(events, name, listeners[hook])
    added: dict[str, int] = {}
    try:
        await register_event_listeners()
        await register_event_listeners()
        dispatch = Session().dispatch
        added = {
            hook: list(getattr(dispatch, hook)).count(listener)
            for hook, listener in listeners.items()
        }
    finally:
        for hook, listener in listeners.items():
            if sa_event.contains(Session, hook, listener):
                sa_event.remove(Session, hook, listener)

    assert added == dict.fromkeys(hooks, 1)


async def test_listener_registration_is_reported_and_stays_single(
    db_session,
) -> None:
    with captured_log_events(events) as logs:
        await register_event_listeners()
        await register_event_listeners()

    assert (
        logs
        == [
            {
                "event": "Domain event persistence listeners registered.",
                "log_level": "info",
            }
        ]
        * 2
    )

    news = News(title="Registered twice", content="one row per event")
    news.record_event(_VersionedEvent(note="once"))
    db_session.add(news)
    await db_session.commit()

    count = await db_session.scalar(
        select(func.count())
        .select_from(StoredEvent)
        .where(StoredEvent.event_type == "test.versioned")
    )
    assert count == 1
