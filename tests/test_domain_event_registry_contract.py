"""Every outbox event type the application records must be dispatchable.

``SecureAuditService.record_domain_event`` stores rows in ``stored_events`` as
``pending``; the polling ``OutboxWorker`` then reconstructs them through
``app.core.events._EVENT_REGISTRY`` and fails closed on an unknown type. An
unregistered type therefore turns every such write into a permanently failed
outbox row.
"""

from __future__ import annotations

import ast
import os
import re
import uuid
from copy import deepcopy
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.core.events import _EVENT_REGISTRY
from app.workers.outbox import OutboxWorker

APP_ROOT = Path(__file__).resolve().parents[1] / "app"


_MUTANT_FUNCTION = re.compile(r"__mutmut_\d+$")


def _active_mutant() -> str:
    """Name of the mutmut variant under test, or an empty string."""
    return os.environ.get("MUTANT_UNDER_TEST", "").rpartition(".")[2]


class _RecorderScan(ast.NodeVisitor):
    """Collect literal ``record_domain_event`` event types from live code.

    mutmut rewrites each mutated module with one sibling function per mutant.
    Those inactive variants are not executable code, so they are skipped;
    the original and the variant currently under test are scanned.
    """

    def __init__(self, location: str, found: dict[str, list[str]]) -> None:
        self.location = location
        self.found = found

    def _visit_function(self, node: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
        if _MUTANT_FUNCTION.search(node.name) and node.name != _active_mutant():
            return
        self.generic_visit(node)

    visit_FunctionDef = _visit_function
    visit_AsyncFunctionDef = _visit_function

    def visit_Call(self, node: ast.Call) -> None:
        func = node.func
        name = (
            func.attr if isinstance(func, ast.Attribute) else getattr(func, "id", None)
        )
        if name == "record_domain_event":
            for keyword in node.keywords:
                if keyword.arg == "event_type":
                    assert isinstance(keyword.value, ast.Constant), (
                        f"{self.location}:{node.lineno} must pass a literal event_type"
                    )
                    self.found.setdefault(str(keyword.value.value), []).append(
                        f"{self.location}:{node.lineno}"
                    )
        self.generic_visit(node)


def _recorded_event_types() -> dict[str, list[str]]:
    """Map each literal ``event_type`` passed to ``record_domain_event`` to its sources."""
    found: dict[str, list[str]] = {}
    for path in sorted(APP_ROOT.rglob("*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        _RecorderScan(str(path.relative_to(APP_ROOT.parent)), found).visit(tree)
    return found


def test_scan_finds_the_known_recorders() -> None:
    recorded = _recorded_event_types()
    assert {"SCHEDULE_CREATED", "SCHEDULE_UPDATED", "SCHEDULE_DELETED"} <= set(recorded)


def test_every_recorded_event_type_is_registered() -> None:
    unregistered = {
        event_type: sources
        for event_type, sources in _recorded_event_types().items()
        if event_type not in _EVENT_REGISTRY
    }
    assert unregistered == {}


@pytest.mark.asyncio
async def test_outbox_dispatches_a_recorded_schedule_deletion() -> None:
    schedule_id = uuid.uuid4()
    stored = MagicMock()
    stored.id = uuid.uuid4()
    stored.event_type = "SCHEDULE_DELETED"
    stored.payload = {"deleted": True, "subject": "Physics"}
    stored.metadata_ = None
    stored.aggregate_id_uuid = schedule_id
    stored.sequence_number = 2
    stored.aggregate_type = "schedule"
    bus = AsyncMock()

    with patch("app.workers.outbox.event_bus", bus):
        await OutboxWorker()._dispatch_event(stored)

    event = bus.publish.await_args.args[0]
    assert event.EVENT_TYPE == "SCHEDULE_DELETED"
    assert event.subject == "Physics"


@pytest.mark.asyncio
async def test_message_sent_round_trip_normalizes_uuid_identifiers() -> None:
    from app.core.events import MessageSent

    message_id = uuid.uuid4()
    chat_id = uuid.uuid4()
    sender_id = uuid.uuid4()
    payload = {
        "message_id": str(message_id),
        "chat_id": str(chat_id),
        "sender_id": str(sender_id),
        "content_preview": "synthetic preview",
    }

    rebuilt = MessageSent.from_dict(payload.copy())
    assert rebuilt.message_id == message_id
    assert rebuilt.chat_id == chat_id
    assert rebuilt.sender_id == sender_id

    stored = MagicMock()
    stored.id = uuid.uuid4()
    stored.event_type = MessageSent.EVENT_TYPE
    stored.payload = payload
    stored.metadata_ = None
    stored.aggregate_id_uuid = chat_id
    stored.sequence_number = 1
    stored.aggregate_type = "chat"
    bus = AsyncMock()
    with patch("app.workers.outbox.event_bus", bus):
        await OutboxWorker()._dispatch_event(stored)

    dispatched = bus.publish.await_args.args[0]
    assert isinstance(dispatched, MessageSent)
    assert dispatched.message_id == message_id
    assert dispatched.chat_id == chat_id
    assert dispatched.sender_id == sender_id


def test_schedule_deletion_rebuilds_from_a_stored_payload() -> None:
    from app.core.events import ScheduleDeleted

    event = ScheduleDeleted.from_dict(
        {
            "_schema_version": 1,
            "schedule_id": "s-1",
            "subject": "Physics",
            "group_id": "g-1",
            "previous_state": {"room": "101"},
            "unexpected": "ignored",
        }
    )

    assert (event.schedule_id, event.subject, event.group_id) == (
        "s-1",
        "Physics",
        "g-1",
    )
    assert event.previous_state == {"room": "101"}
    assert event.deleted is True
    assert not hasattr(event, "unexpected")


@pytest.mark.parametrize(
    "event_type", ["NOTIFICATION_DEAD_LETTER_RETRY", "NOTIFICATION_DEAD_LETTER_PURGE"]
)
def test_dead_letter_audit_events_rebuild_their_batch_count(event_type: str) -> None:
    event_cls = _EVENT_REGISTRY[event_type]

    assert (
        event_cls.from_dict({"_schema_version": 1, "batch_count": "3"}).batch_count == 3
    )
    assert event_cls.from_dict({}).batch_count == 0
    assert event_cls.EVENT_TYPE == event_type


@pytest.mark.parametrize("include_schema", [False, True])
@pytest.mark.parametrize("populated", [False, True])
def test_schedule_deletion_consumes_only_schema_metadata(
    include_schema: bool, populated: bool
) -> None:
    from app.core.events import ScheduleDeleted

    payload: dict[str, Any] = {"unexpected": {"retained": [1, 2]}}
    if populated:
        payload.update(
            schedule_id="s-1",
            subject="Physics",
            group_id="g-1",
            deleted=False,
            previous_state={"room": "101"},
        )
    expected_remaining = deepcopy(payload)
    if include_schema:
        payload["_schema_version"] = 2

    event = ScheduleDeleted.from_dict(payload)

    assert payload == expected_remaining
    assert (event.schedule_id, event.subject, event.group_id, event.deleted) == (
        ("s-1", "Physics", "g-1", False) if populated else (None, "", None, True)
    )
    assert event.previous_state == ({"room": "101"} if populated else {})
    assert not hasattr(event, "unexpected")
    assert not hasattr(event, "_schema_version")


@pytest.mark.parametrize("include_schema", [False, True])
@pytest.mark.parametrize("populated", [False, True])
@pytest.mark.parametrize(
    "event_name", ["NotificationDeadLetterRetried", "NotificationDeadLetterPurged"]
)
def test_dead_letter_events_consume_only_schema_metadata(
    event_name: str, include_schema: bool, populated: bool
) -> None:
    from app.core import events

    event_class = getattr(events, event_name)
    payload: dict[str, Any] = {"unexpected": {"retained": [1, 2]}}
    if populated:
        payload["batch_count"] = "3"
    expected_remaining = deepcopy(payload)
    if include_schema:
        payload["_schema_version"] = 2

    event = event_class.from_dict(payload)

    assert payload == expected_remaining
    assert event.batch_count == (3 if populated else 0)
    assert not hasattr(event, "unexpected")
    assert not hasattr(event, "_schema_version")


def test_scan_ignores_inactive_mutmut_variants(monkeypatch: pytest.MonkeyPatch) -> None:
    source = """
def record__mutmut_orig(audit):
    audit.record_domain_event(event_type="REAL")

def record__mutmut_1(audit):
    audit.record_domain_event(event_type="XXREALXX")

def record__mutmut_2(audit):
    audit.record_domain_event(event_type="OTHER")
"""
    tree = ast.parse(source)

    monkeypatch.delenv("MUTANT_UNDER_TEST", raising=False)
    inactive: dict[str, list[str]] = {}
    _RecorderScan("m.py", inactive).visit(tree)
    assert set(inactive) == {"REAL"}

    monkeypatch.setenv("MUTANT_UNDER_TEST", "app.m.record__mutmut_2")
    active: dict[str, list[str]] = {}
    _RecorderScan("m.py", active).visit(tree)
    assert set(active) == {"REAL", "OTHER"}


def test_a_registered_class_is_found_by_its_name_and_its_event_type() -> None:
    from app.core import events

    with patch.dict(events._EVENT_REGISTRY):

        class Probe(events.DomainEvent):
            EVENT_TYPE = "test.probe"

        assert events.register_domain_event(Probe) is Probe
        assert events.get_registered_events()["Probe"] is Probe
        assert events.get_registered_events()["test.probe"] is Probe


@pytest.mark.parametrize("include_schema", [False, True])
def test_stored_payload_never_replaces_the_envelope(include_schema: bool) -> None:
    from app.core.events import EventMetadata, UserDeleted

    forged_time = datetime(2000, 1, 1, tzinfo=UTC)
    payload: dict[str, Any] = {
        "event_id": "forged",
        "occurred_at": forged_time,
        "metadata": EventMetadata(source="forged"),
        "user_id": "u-1",
    }
    if include_schema:
        payload["_schema_version"] = 2

    event = UserDeleted.from_dict(payload)

    assert event.user_id == "u-1"
    assert event.event_id != "forged"
    assert event.occurred_at != forged_time
    assert event.metadata.source == "app"
    assert "_schema_version" not in payload


@pytest.mark.parametrize("include_schema", [False, True])
@pytest.mark.parametrize("form", ["absent", "none", "text", "uuid"])
def test_news_comment_events_rebuild_their_comment_id(
    form: str, include_schema: bool
) -> None:
    from app.core.events import EventMetadata, NewsCommentCreated

    comment_id = uuid.uuid4()
    payload: dict[str, Any] = {
        "locale": "en",
        "event_id": "forged",
        "occurred_at": datetime(2000, 1, 1, tzinfo=UTC),
        "metadata": EventMetadata(source="forged"),
        "unexpected": 1,
    }
    if form != "absent":
        payload["comment_id"] = {
            "none": None,
            "text": str(comment_id),
            "uuid": comment_id,
        }[form]
    if include_schema:
        payload["_schema_version"] = 2

    event = NewsCommentCreated.from_dict(payload)

    assert event.comment_id == (None if form in {"absent", "none"} else comment_id)
    assert event.locale == "en"
    assert event.event_id != "forged"
    assert event.occurred_at.year != 2000
    assert event.metadata.source == "app"
    assert "_schema_version" not in payload


def test_a_news_comment_id_of_another_type_is_refused() -> None:
    from app.core.events import NewsCommentCreated

    with pytest.raises(TypeError) as error:
        NewsCommentCreated.from_dict({"comment_id": 7})

    assert str(error.value) == "comment_id must be a UUID, UUID string, or None"


@pytest.mark.parametrize("event_name", ["MessageEdited", "MessageDeleted"])
def test_message_events_normalize_only_textual_identifiers(event_name: str) -> None:
    from app.core import events

    event_class = getattr(events, event_name)
    message_id, chat_id = uuid.uuid4(), uuid.uuid4()

    parsed = event_class(message_id=str(message_id), chat_id=str(chat_id))
    kept = event_class(message_id=message_id, chat_id=chat_id)
    empty = event_class()

    assert (parsed.message_id, parsed.chat_id) == (message_id, chat_id)
    assert kept.message_id is message_id and kept.chat_id is chat_id
    assert (empty.message_id, empty.chat_id) == (None, None)
