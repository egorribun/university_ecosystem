"""Safe exception snapshots preserve diagnostics without representation hooks."""

from __future__ import annotations

import json
import re
import runpy
import sys
from pathlib import Path
from typing import Any

import pytest

import app.core.logging as logging_mod
from app.core.logging import (
    _format_safe_exc_info,
    _redact_free_text,
    _safe_exception_attributes,
    _safe_exception_snapshot,
)
from tests.helpers.configured_logging import configured, fresh_logger, last_record

pytestmark = pytest.mark.usefixtures("preserve_logging_configuration")


def snapshot(exception: BaseException) -> dict[str, Any]:
    attributes = _safe_exception_attributes(exception)
    assert attributes["exception.type"] in attributes["exception.stacktrace"]
    return _safe_exception_snapshot(
        exception,
        BaseException.__dict__["__traceback__"].__get__(exception),
        seen=set(),
    )


class Opaque:
    def __str__(self) -> str:
        raise AssertionError("opaque str hook")

    def __repr__(self) -> str:
        raise AssertionError("opaque repr hook")

    def __bool__(self) -> bool:
        raise AssertionError("opaque truth hook")


@pytest.mark.parametrize(
    "control",
    [None, False, True, (None, None, None), ("invalid", None, None), Opaque()],
)
def test_absent_or_invalid_exception_controls_do_not_render(control: Any) -> None:
    assert _safe_exception_attributes(control) == {}
    assert _format_safe_exc_info(
        None, "info", {"event": "safe", "exc_info": control}
    ) == {"event": "safe"}


def test_false_control_does_not_reveal_an_active_exception() -> None:
    try:
        raise ValueError({"authorization": "synthetic-value"})
    except ValueError:
        assert _safe_exception_attributes(False) == {}


def test_direct_exception_control_uses_actual_type_and_safe_arguments() -> None:
    error = ValueError({"authorization": "synthetic-value", "opaque": Opaque()})
    attributes = _safe_exception_attributes(error)
    assert attributes["exception.type"] == "ValueError"
    assert json.loads(attributes["exception.message"]) == {
        "args": [{"authorization": "[REDACTED]", "opaque": "[REDACTED]"}]
    }
    assert attributes["exception.stacktrace"] == (
        'ValueError: {"args":[{"authorization":"[REDACTED]","opaque":"[REDACTED]"}]}'
    )
    assert snapshot(error) == {
        "type": "ValueError",
        "args": ({"authorization": "[REDACTED]", "opaque": "[REDACTED]"},),
        "frames": [],
    }


def test_empty_exception_arguments_keep_the_type() -> None:
    attributes = _safe_exception_attributes(ValueError())
    assert attributes["exception.type"] == "ValueError"
    assert attributes["exception.message"] == ""
    assert attributes["exception.stacktrace"] == "ValueError"


@pytest.mark.parametrize("suppressed", [True, False])
def test_context_is_preserved_only_when_not_suppressed(suppressed: bool) -> None:
    inner = ValueError({"authorization": "synthetic-value"})
    outer = RuntimeError("safe outer")
    outer.__context__ = inner
    outer.__suppress_context__ = suppressed
    details = snapshot(outer)
    rendered = _safe_exception_attributes(outer)["exception.stacktrace"]
    if suppressed:
        assert "context" not in details
        assert rendered == "RuntimeError: safe outer"
    else:
        assert details["context"]["type"] == "ValueError"
        assert details["context"]["args"] == ({"authorization": "[REDACTED]"},)
        assert (
            "During handling of the above exception, another exception occurred:"
            in rendered
        )
    assert "synthetic-value" not in json.dumps(details)


def test_explicit_cause_takes_precedence_over_implicit_context() -> None:
    outer = RuntimeError("safe outer")
    outer.__cause__ = ValueError("cause")
    outer.__context__ = TypeError("context")
    details = snapshot(outer)
    assert details["cause"]["type"] == "ValueError"
    assert "context" not in details


def test_deep_exception_chain_is_bounded_without_recursion_failure() -> None:
    error = ValueError("safe root")
    for _ in range(64):
        outer = ValueError("safe outer")
        outer.__cause__ = error
        error = outer
    details = snapshot(error)
    assert (
        "ValueError: [exception chain truncated]"
        in _safe_exception_attributes(error)["exception.stacktrace"]
    )
    depth = 0
    while "cause" in details:
        depth += 1
        details = details["cause"]
    assert depth == 32
    assert details == {"type": "ValueError", "truncated": True}


def test_repeated_group_child_is_not_mistaken_for_a_cycle() -> None:
    child = ValueError({"authorization": "synthetic-value"})
    error = ExceptionGroup("safe group", [child, child])
    details = snapshot(error)
    rendered = _safe_exception_attributes(error)["exception.stacktrace"]
    assert rendered.count("ValueError:") == 2
    assert "[exception cycle omitted]" not in rendered
    expected = {
        "type": "ValueError",
        "args": ({"authorization": "[REDACTED]"},),
        "frames": [],
    }
    assert details["exceptions"] == [expected, expected]


class HostileGroup(ExceptionGroup):
    @property
    def exceptions(self) -> tuple[Exception, ...]:
        raise AssertionError("group property must not be called")


def test_exception_group_children_are_read_without_custom_properties() -> None:
    details = snapshot(HostileGroup("safe", [ValueError("child")]))
    assert details["type"] == "HostileGroup"
    assert details["exceptions"][0]["type"] == "ValueError"


def test_exception_notes_follow_the_same_structured_redaction() -> None:
    error = ValueError("safe")
    error.__notes__ = [{"authorization": "synthetic-value"}, Opaque(), "mail a@b.cc"]
    details = snapshot(error)
    assert details["notes"] == [
        {"authorization": "[REDACTED]"},
        "[REDACTED]",
        "mail [REDACTED]",
    ]
    rendered = _safe_exception_attributes(error)["exception.stacktrace"]
    assert '{"note":{"authorization":"[REDACTED]"}}' in rendered
    assert "mail [REDACTED]" in rendered


def test_non_list_exception_note_is_rendered_without_iterating_its_characters() -> None:
    error = ValueError("safe")
    error.__notes__ = "mail a@b.cc"
    assert (
        _safe_exception_attributes(error)["exception.stacktrace"]
        == "ValueError: safe\nmail [REDACTED]"
    )


def test_traceback_snapshot_never_reads_source_lines_or_frame_locals(
    tmp_path: Path,
) -> None:
    synthetic_phone = "4" * 11
    source = tmp_path / f"{synthetic_phone}-exception_probe.py"
    safe_parent = _redact_free_text(str(source.parent))
    safe_source = str(Path(safe_parent) / "[REDACTED]-exception_probe.py")
    source.write_text(
        "def fail():\n"
        "    local_payload = 'synthetic-value'\n"
        "    raise ValueError('safe message')  # synthetic-value\n",
        encoding="utf-8",
    )
    fail = runpy.run_path(str(source))["fail"]
    try:
        fail()
    except ValueError:
        attributes = _safe_exception_attributes(sys.exc_info())
        _, error, traceback = sys.exc_info()
        details = _safe_exception_snapshot(error, traceback, seen=set())
    assert "synthetic-value" not in json.dumps(attributes)
    assert "local_payload" not in json.dumps(attributes)
    frames = details["frames"]
    assert frames[-1] == {"file": safe_source, "line": 3, "function": "fail"}
    assert synthetic_phone not in frames[-1]["file"]
    assert synthetic_phone not in json.dumps(attributes)
    assert all(set(frame) == {"file", "line", "function"} for frame in frames)
    assert (
        f'  File "{safe_source}", line 3, in fail\nValueError: safe message'
        in attributes["exception.stacktrace"]
    )


HIDDEN = "[REDACTED]"


MAIL = "person@example.com"


def _exception_text(error: BaseException) -> str:
    with configured() as out:
        fresh_logger().error("failed", exc_info=error)
        return last_record(out)["exception"]


def _group(*children: Exception) -> ExceptionGroup:
    return ExceptionGroup("several", list(children))


def _noted(error: BaseException, notes: object) -> BaseException:
    error.__dict__["__notes__"] = notes
    return error


def _chained(
    error: BaseException,
    *,
    cause: BaseException | None = None,
    context: BaseException | None = None,
) -> BaseException:
    if cause is not None:
        error.__cause__ = cause
    error.__context__ = context
    return error


CAUSE_LINE = "The above exception was the direct cause of the following exception:"


CONTEXT_LINE = "During handling of the above exception, another exception occurred:"


@pytest.mark.parametrize(
    ("error", "text"),
    [
        (ValueError(), "ValueError"),
        (ValueError("plain"), "ValueError: plain"),
        (ValueError(f"for {MAIL}"), f"ValueError: for {HIDDEN}"),
        (ValueError("a", 2), 'ValueError: {"args":["a",2]}'),
        (ValueError(7), 'ValueError: {"args":[7]}'),
        (
            _chained(ValueError("v"), cause=KeyError("k")),
            f"KeyError: k\n\n{CAUSE_LINE}\n\nValueError: v",
        ),
        (
            _chained(ValueError("v"), context=KeyError("k")),
            f"KeyError: k\n\n{CONTEXT_LINE}\n\nValueError: v",
        ),
        (
            _group(ValueError("a"), KeyError("b")),
            "ExceptionGroup: several (2 sub-exceptions)\n"
            "+---------------- 1 ----------------\n"
            "  ValueError: a\n"
            "+---------------- 2 ----------------\n"
            "  KeyError: b",
        ),
        (
            _noted(ValueError("v"), ["first", {"n": 1}]),
            'ValueError: v\nfirst\n{"note":{"n":1}}',
        ),
        (_noted(ValueError("v"), "whole"), "ValueError: v\nwhole"),
    ],
    ids=[
        "empty",
        "text",
        "private",
        "several",
        "number",
        "cause",
        "context",
        "group",
        "notes",
        "single-note",
    ],
)
def test_exception_text(error, text) -> None:
    assert _exception_text(error) == text


def test_exception_cycle_and_depth_are_cut() -> None:
    first, second = ValueError("first"), ValueError("second")
    first.__cause__, second.__cause__ = second, first
    assert _exception_text(first).split("\n")[0] == (
        "ValueError: [exception cycle omitted]"
    )

    error = ValueError("link")
    for _ in range(40):
        error = _chained(ValueError("link"), cause=error)
    text = _exception_text(error)

    assert text.split("\n")[0] == "ValueError: [exception chain truncated]"
    assert text.count("ValueError: link") == 32


def test_raised_exception_lists_its_frames() -> None:
    def fail() -> None:
        raise KeyError("gone")

    with configured() as out:
        try:
            fail()
        except KeyError:
            fresh_logger().error("failed", exc_info=True)
        lines = last_record(out)["exception"].split("\n")

    assert lines[0] == "Traceback (most recent call last):"
    frame = r'  File ".+test_logging_exception_redaction\.py", line \d+, in '
    assert re.fullmatch(frame + "test_raised_exception_lists_its_frames", lines[1])
    assert re.fullmatch(frame + "fail", lines[2])
    assert lines[3:] == ["KeyError: gone"]


def test_exception_is_accepted_as_a_triple_and_ignored_when_absent() -> None:
    error = ValueError("triple")

    with configured() as out:
        fresh_logger().error("failed", exc_info=(ValueError, error, None))
        assert last_record(out)["exception"] == "ValueError: triple"
        fresh_logger().error("failed", exc_info=True)
        assert "exception" not in last_record(out)
        fresh_logger().error("failed", exc_info=False)
        assert "exception" not in last_record(out)


def test_exception_attributes_for_tracing() -> None:
    assert logging_mod._safe_exception_attributes(None) == {}
    assert logging_mod._safe_exception_attributes(ValueError(f"for {MAIL}")) == {
        "exception.type": "ValueError",
        "exception.message": f"for {HIDDEN}",
        "exception.stacktrace": f"ValueError: for {HIDDEN}",
    }
