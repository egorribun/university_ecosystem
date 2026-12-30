"""Worker Sentry scrubbing and task UUID serialization for the NATS broker."""

from __future__ import annotations

import sys
import uuid
from contextlib import nullcontext
from types import SimpleNamespace
from typing import Any

import pytest

from app.core import nats_broker as nats_module


def test_worker_event_without_top_level_stacktrace_keeps_its_shape() -> None:
    """A Sentry event that carries only exception frames gains no stacktrace key."""
    broker_frame: dict[str, Any] = {
        "module": nats_module.__name__,
        "function": "run_worker",
        "lineno": 7,
        "vars": {"batch": "raw-task-batch"},
    }
    event: Any = {
        "message": "task failed",
        "exception": {
            "values": [
                {"type": "RuntimeError", "stacktrace": {"frames": [broker_frame]}},
            ]
        },
    }

    protected = nats_module._worker_error_event_without_broker_vars(event, {})

    assert "stacktrace" not in protected
    assert "stacktrace" not in event
    assert protected["message"] == "task failed"
    frame = protected["exception"]["values"][0]["stacktrace"]["frames"][0]
    assert frame is not broker_frame
    assert "vars" not in frame
    assert frame["function"] == "run_worker"
    assert frame["lineno"] == 7
    # The incoming event keeps its broker-frame locals; only the copy is scrubbed.
    assert event["exception"]["values"][0]["stacktrace"]["frames"][0] is broker_frame
    assert broker_frame["vars"] == {"batch": "raw-task-batch"}


def test_task_uuid_serializer_accepts_only_uuids() -> None:
    """Task JSON receives the canonical UUID text and nothing else is serialized."""

    class TaggedUUID(uuid.UUID):
        pass

    value = uuid.uuid4()
    tagged = TaggedUUID(str(value))

    assert nats_module._serialize_task_uuid(value) == str(value)
    assert nats_module._serialize_task_uuid(tagged) == str(tagged)
    with pytest.raises(
        TypeError, match=r"^Object of type object is not JSON serializable$"
    ):
        nats_module._serialize_task_uuid(object())


@pytest.mark.parametrize(
    "exception_section",
    ["opaque section", {"values": "opaque values"}],
    ids=["section_not_a_mapping", "values_not_a_list"],
)
def test_odd_exception_section_does_not_stop_the_thread_scrub(
    exception_section: object,
) -> None:
    event: Any = {
        "exception": exception_section,
        "threads": {
            "values": [{"stacktrace": {"frames": [_broker_frame()]}}],
        },
    }

    protected = nats_module._worker_error_event_without_broker_vars(event, {})

    assert protected["exception"] == exception_section
    (frame,) = protected["threads"]["values"][0]["stacktrace"]["frames"]
    assert "vars" not in frame


def test_worker_failure_is_captured_with_the_broker_locals_removed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    processors: list[Any] = []
    scope = SimpleNamespace(add_event_processor=processors.append)
    monkeypatch.setitem(
        sys.modules,
        "sentry_sdk",
        SimpleNamespace(new_scope=lambda: nullcontext(scope)),
    )

    nats_module._log_worker_task_failure("contracts.task", RuntimeError("boom"))

    (processor,) = processors
    protected = processor({"stacktrace": {"frames": [_broker_frame()]}}, {})
    assert "vars" not in protected["stacktrace"]["frames"][0]


def _broker_frame() -> dict[str, Any]:
    return {"module": nats_module.__name__, "vars": {"batch": "raw-task-batch"}}
