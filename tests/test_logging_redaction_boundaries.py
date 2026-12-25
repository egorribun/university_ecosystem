"""Adversarial boundaries of the central redactor used by both export sinks."""

from __future__ import annotations

import json
import logging
import sys
import uuid
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any
from uuid import UUID

import pytest

import app.core.logging as logging_mod


class Opaque:
    def __str__(self) -> str:
        raise AssertionError("opaque string conversion")

    def __repr__(self) -> str:
        raise AssertionError("opaque representation")

    def __bool__(self) -> bool:
        raise AssertionError("opaque truth conversion")


def test_non_string_keys_are_dropped_without_coercion_or_caller_mutation() -> None:
    key = Opaque()
    event = {key: "synthetic-value", 7: "synthetic-value", "event": "safe"}
    assert not logging_mod._is_pii_field_name(key)
    assert not logging_mod._is_pii_field_name(7)
    assert logging_mod._redact_pii(None, "info", event) == {"event": "safe"}
    assert event[key] == event[7] == "synthetic-value"


@pytest.mark.parametrize(
    ("message", "expected"),
    [
        ("phone   : 555.123.4567", "phone   : [REDACTED]"),
        ("version   : 555.123.4567", "version   : 555.123.4567"),
    ],
)
def test_context_with_spacing_preserves_versions_but_masks_phone_numbers(
    message: str, expected: str
) -> None:
    assert logging_mod._redact_free_text(message) == expected


def test_uuid_metadata_survives_between_contacts_without_protecting_neighbors() -> None:
    message = (
        "a@b.cc 01234567-89ab-cdef-0123-456789abcdef phone +1 555 123 4567 "
        "fedcba98-7654-3210-fedc-ba9876543210 b@c.dd"
    )
    assert logging_mod._redact_free_text(message) == (
        "[REDACTED] 01234567-89ab-cdef-0123-456789abcdef phone [REDACTED] "
        "fedcba98-7654-3210-fedc-ba9876543210 [REDACTED]"
    )


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("exc_info", Opaque()),
        ("exc_info", (ValueError, ValueError("safe"))),
        ("exc_info", (ValueError, ValueError("safe"), Opaque())),
        ("_record", Opaque()),
        ("_from_structlog", 1),
        ("stack_info", Opaque()),
    ],
)
def test_invalid_framework_controls_are_dropped_without_truth_or_repr_hooks(
    name: str, value: Any
) -> None:
    event = {"event": "safe", name: value}
    assert logging_mod._redact_pii(None, "info", event) == {"event": "safe"}
    assert event[name] is value


@pytest.mark.parametrize("stack", [True, False, "safe stack text"])
def test_valid_stack_controls_survive_until_the_stack_renderer(
    stack: bool | str,
) -> None:
    record = logging.LogRecord("safe", logging.INFO, __file__, 1, "safe", (), None)
    event = {
        "event": "safe",
        "stack_info": stack,
        "_record": record,
        "_from_structlog": False,
    }
    redacted = logging_mod._redact_pii(None, "info", event)
    assert redacted["stack_info"] is stack
    assert redacted["_record"] is record
    assert redacted["_from_structlog"] is False


def test_real_json_serializer_preserves_known_metadata_without_unknown_repr() -> None:
    value = {
        "id": UUID("01234567-89ab-cdef-0123-456789abcdef"),
        "at": datetime(2026, 11, 5, tzinfo=UTC),
        "opaque": Opaque(),
    }
    assert json.loads(logging_mod._json_serializer(value)) == {
        "id": "01234567-89ab-cdef-0123-456789abcdef",
        "at": "2026-11-05T00:00:00+00:00",
        "opaque": "[REDACTED]",
    }


HIDDEN = "[REDACTED]"


MAIL = "person@example.com"


PROBE = "01234567-89ab-cdef-0123-456789abcdef"


def _redact(**event: Any) -> dict[str, Any]:
    return logging_mod._redact_pii(None, "info", event)


@pytest.mark.parametrize(
    "key",
    [
        "Email",
        "APIKey",
        "apiKey",
        "X-CSRF-Token",
        "SessionID",
        "Set-Cookie",
        "JWTSigningKeys",
        "__password__",
        "oauth2Token",
        "my_secret",
        "userPassword",
    ],
)
def test_private_field_names(key: str) -> None:
    assert _redact(**{key: "value"}) == {key: HIDDEN}


@pytest.mark.parametrize(
    "key", ["token_type", "secret_name", "passwords_total", "HTTPServer", "emails"]
)
def test_public_field_names(key: str) -> None:
    assert _redact(**{key: "value"}) == {key: "value"}


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        (MAIL, HIDDEN),
        ("_a@example.com", HIDDEN),
        (".a@example.com", f".{HIDDEN}"),
        ("to a.b+c-d@ex.co.uk now", f"to {HIDDEN} now"),
        ("a@example.com,b@example.org", f"{HIDDEN},{HIDDEN}"),
        ("éab.c@example.com", f"éab{HIDDEN}"),
        ("éabc@example.com", "éabc@example.com"),
        ("...@example.com", "...@example.com"),
        ("user@localhost", "user@localhost"),
        ("redis@10.0.0.1", "redis@10.0.0.1"),
        ("trailing word", "trailing word"),
        ("ends with@", "ends with@"),
        ("@example.com", "@example.com"),
    ],
)
def test_addresses_in_text(text: str, expected: str) -> None:
    assert _redact(note=text) == {"note": expected}


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("555-0199", HIDDEN),
        ("version 555-0199", "version 555-0199"),
        ("Version: 555-0199", "Version: 555-0199"),
        ("ticket #555-0199", "ticket #555-0199"),
        ("identifier =  555-0199", "identifier =  555-0199"),
        ("v 555-0199", "v 555-0199"),
        ("dev 555-0199", f"dev {HIDDEN}"),
        ("xidentifier 555-0199", f"xidentifier {HIDDEN}"),
        ("555.123.4567", "555.123.4567"),
        ("call 555.123.4567", f"call {HIDDEN}"),
        ("Telephone: 555.123.4567", f"Telephone: {HIDDEN}"),
        ("phone - 555.123.4567", f"phone - {HIDDEN}"),
        ("+7.999.123.4567", "+7.999.123.4567"),
        ("+7 999 123-45-67", HIDDEN),
        (f"{PROBE} 555-0199", f"{PROBE} {HIDDEN}"),
        (f"555-0199 {PROBE} 555-0198", f"{HIDDEN} {PROBE} {HIDDEN}"),
    ],
)
def test_phone_numbers_in_text(text: str, expected: str) -> None:
    assert _redact(note=text) == {"note": expected}


def test_nested_values_keep_their_shape() -> None:
    moment = datetime.now(UTC)
    identity = uuid.uuid4()
    kept = [None, True, 3, 1.5, identity, moment]

    result = _redact(
        items=list(kept),
        pair=(MAIL, 1),
        mapping={"inner": MAIL, 5: "dropped"},
        raw=b"bytes",
        chosen={1, 2},
        **{"plain": object()},
    )

    assert result == {
        "items": kept,
        "pair": (HIDDEN, 1),
        "mapping": {"inner": HIDDEN},
        "raw": HIDDEN,
        "chosen": HIDDEN,
        "plain": HIDDEN,
    }


def test_event_that_contains_itself_is_cut() -> None:
    event: dict[str, Any] = {}
    event["again"] = event

    assert logging_mod._redact_pii(None, "info", event) == {"again": HIDDEN}
    assert logging_mod._redact_pii(None, "info", {5: "dropped"}) == {}


def _triple() -> tuple[Any, ...]:
    try:
        raise ValueError("with traceback")
    except ValueError:
        return sys.exc_info()


@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("exc_info", True),
        ("exc_info", False),
        ("exc_info", ValueError("x")),
        ("exc_info", (ValueError, ValueError("x"), None)),
        ("exc_info", _triple()),
        ("_record", logging.makeLogRecord({})),
        ("_from_structlog", True),
        ("stack_info", True),
        ("stack_info", "stack text"),
    ],
)
def test_framework_controls_pass_unchanged(key: str, value: Any) -> None:
    assert _redact(**{key: value})[key] is value


@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("exc_info", "yes"),
        ("exc_info", 1),
        ("exc_info", (ValueError, ValueError("x"))),
        ("exc_info", ("ValueError", ValueError("x"), None)),
        ("exc_info", (str, ValueError("x"), None)),
        ("exc_info", (ValueError, "x", None)),
        ("exc_info", (ValueError, ValueError("x"), "traceback")),
        ("_record", {"msg": "x"}),
        ("_from_structlog", "yes"),
        ("stack_info", 1),
    ],
)
def test_impostor_controls_are_dropped(key: str, value: Any) -> None:
    assert _redact(**{key: value}) == {}


def _interpolate(event: str, args: Any) -> dict[str, Any]:
    return logging_mod._format_safe_positional_args(
        None, "info", {"event": event, "positional_args": args}
    )


@pytest.mark.parametrize(
    ("event", "args", "expected"),
    [
        ("%s and %s", ("a", "b"), "a and b"),
        ("%(n)s items", ({"n": 2},), "2 items"),
        ("%s", ({},), "{}"),
        ("%s@example.com", ("person",), HIDDEN),
        ("unchanged", (), "unchanged"),
    ],
)
def test_arguments_are_interpolated_and_redacted(event, args, expected) -> None:
    assert _interpolate(event, args) == {"event": expected}


@pytest.mark.parametrize(
    ("event", "args"),
    [
        ("%d", ("text",)),
        ("100%", ("x",)),
        ("%(absent)s", ({"n": 1},)),
        ("%c", (10**10,)),
    ],
    ids=["type", "value", "key", "overflow"],
)
def test_failed_interpolation_keeps_template_and_arguments(event, args) -> None:
    result = _interpolate(event, args)

    assert result["event"] == event
    assert result["positional_args"] in (args, args[0])


@pytest.mark.parametrize("method", ["is_enabled_for", "isEnabledFor"])
def test_enabled_check_uses_the_method_of_the_logger(method: str) -> None:
    logger = SimpleNamespace(**{method: lambda level: level >= logging.WARNING})

    assert logging_mod.is_logger_enabled(logger, logging.ERROR) is True
    assert logging_mod.is_logger_enabled(logger, logging.INFO) is False
