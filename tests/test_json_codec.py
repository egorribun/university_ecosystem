"""Wire-format contract for ``app/core/json_codec.py``.

The codec replaced the former third-party serializer; these tests pin the
compact UTF-8 output, the natively encoded types and the strict decoder so
cache, logging, NATS and WebSocket payloads keep their established bytes.
"""

from __future__ import annotations

import json
import math
import uuid
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, time, timedelta, timezone
from enum import Enum, IntEnum
from typing import Any
from unittest.mock import AsyncMock

import pytest

from app.core import json_codec


class _Color(Enum):
    RED = "red"
    NESTED = (1, 2)


class _Level(IntEnum):
    HIGH = 3


class _Role(str, Enum):
    ADMIN = "admin"


@dataclass
class _Point:
    x: int
    label: str
    _secret: str = "hidden"


@dataclass(slots=True)
class _SlottedPoint:
    x: int
    _secret: str = field(default="hidden")


class _DatetimeSubclass(datetime):
    pass


def test_dumps_is_compact_utf8_bytes_and_dumps_str_matches() -> None:
    payload = {"name": "Привет é", "items": [1, 2.5, True, None], "sep": " "}

    raw = json_codec.dumps(payload)

    expected = '{"name":"Привет é","items":[1,2.5,true,null],"sep":" "}'
    assert raw == expected.encode("utf-8")
    assert json_codec.dumps_str(payload) == expected
    assert json_codec.dumps("\x00") == b'"\\u0000"'


def test_dumps_sort_keys_orders_nested_mappings() -> None:
    assert json_codec.dumps({"b": {"z": 1, "a": 2}, "a": 0}, sort_keys=True) == (
        b'{"a":0,"b":{"a":2,"z":1}}'
    )
    assert json_codec.dumps({"b": 1, "a": 2}) == b'{"b":1,"a":2}'


def test_dumps_encodes_temporal_and_uuid_types_in_rfc3339_form() -> None:
    payload = {
        "utc": datetime(2026, 12, 11, 8, 30, tzinfo=UTC),
        "offset": datetime(2026, 1, 2, 3, 4, 5, 6, tzinfo=timezone(timedelta(hours=3))),
        "naive": datetime(2026, 1, 2, 3, 4, 5),
        "day": date(2026, 12, 11),
        "clock": time(1, 2, 3, 4),
        "id": uuid.UUID("01234567-89ab-cdef-0123-456789abcdef"),
    }

    assert json_codec.dumps(payload) == (
        b'{"utc":"2026-12-11T08:30:00+00:00",'
        b'"offset":"2026-01-02T03:04:05.000006+03:00",'
        b'"naive":"2026-01-02T03:04:05","day":"2026-12-11",'
        b'"clock":"01:02:03.000004",'
        b'"id":"01234567-89ab-cdef-0123-456789abcdef"}'
    )


def test_dumps_encodes_enum_values_and_public_dataclass_attributes() -> None:
    point = _Point(1, "a")
    vars(point)["extra"] = "dynamic"
    payload = [
        _Color.RED,
        _Color.NESTED,
        _Level.HIGH,
        _Role.ADMIN,
        point,
        _SlottedPoint(2),
    ]

    assert json_codec.dumps(payload) == (
        b'["red",[1,2],3,"admin",{"x":1,"label":"a","extra":"dynamic"},{"x":2}]'
    )


def test_dumps_delegates_other_types_to_the_caller_default() -> None:
    calls: list[Any] = []

    def default(value: Any) -> str:
        calls.append(value)
        return "fallback"

    subclass_value = _DatetimeSubclass(2026, 1, 1)
    payload = {"sub": subclass_value, "cls": _Point, "obj": object()}

    assert json_codec.dumps(payload, default=default) == (
        b'{"sub":"fallback","cls":"fallback","obj":"fallback"}'
    )
    assert calls[:2] == [subclass_value, _Point]


def test_dumps_without_default_rejects_unknown_types() -> None:
    with pytest.raises(TypeError, match="Type is not JSON serializable: object"):
        json_codec.dumps({"o": object()})


def test_dumps_encodes_non_finite_floats_as_null_outside_strings() -> None:
    payload = {"NaN": [math.nan, math.inf, -math.inf], "text": 'NaN "Infinity"'}

    raw = json_codec.dumps(payload)

    assert raw == b'{"NaN":[null,null,null],"text":"NaN \\"Infinity\\""}'
    assert json.loads(raw) == {"NaN": [None, None, None], "text": 'NaN "Infinity"'}


@pytest.mark.parametrize(
    "data",
    [
        b'{"a":[1,"\xc3\xa9"]}',
        bytearray(b'{"a":[1,"\xc3\xa9"]}'),
        memoryview(b'{"a":[1,"\xc3\xa9"]}'),
        '{"a":[1,"é"]}',
        '{"a":[1,"\\u00e9"]}',
    ],
    ids=["bytes", "bytearray", "memoryview", "str", "ascii-escape"],
)
def test_loads_accepts_buffers_and_text(data: Any) -> None:
    assert json_codec.loads(data) == {"a": [1, "é"]}


@pytest.mark.parametrize(
    "data",
    [
        '"\\ud83d\\ude00"',
        '"\\uD83D\\uDE00"',
        '"\\\\ud800"',
        '"\\\\\\\\ud800"',
    ],
    ids=["pair", "upper-pair", "escaped-backslash", "double-escaped-backslash"],
)
def test_loads_accepts_surrogate_pairs_and_escaped_backslashes(data: str) -> None:
    assert json_codec.loads(data) == json.loads(data)


@pytest.mark.parametrize(
    "data",
    [
        b"\xff",
        b"\xef\xbb\xbf{}",
        '"\ud800"',
        '"\\ud800"',
        '"\\udc00"',
        '"\\ud800\\ud800\\udc00"',
        '"\\\\\\ud800"',
        "[NaN]",
        "[Infinity]",
        "[-Infinity]",
        "[1,2",
        "[]x",
        "[" * 200_000 + "]" * 200_000,
    ],
    ids=[
        "invalid-utf8",
        "utf8-bom",
        "raw-surrogate",
        "lone-high-escape",
        "lone-low-escape",
        "high-before-pair",
        "odd-backslashes",
        "nan",
        "infinity",
        "negative-infinity",
        "truncated",
        "extra-data",
        "too-deep",
    ],
)
def test_loads_rejects_non_strict_json_as_decode_error(data: Any) -> None:
    with pytest.raises(json_codec.JSONDecodeError):
        json_codec.loads(data)


async def test_task_enqueue_uuid_roundtrip_uses_codec() -> None:
    from app.core import nats_broker

    task_broker = nats_broker.NatsTaskBroker()
    jetstream = AsyncMock()
    task_broker._js = jetstream
    task_id = uuid.uuid4()

    await task_broker.enqueue("notifications.uuid", task_id, related={"id": task_id})

    payload = json.loads(jetstream.publish.await_args.args[1])
    assert payload["args"] == [str(task_id)]
    assert payload["kwargs"] == {"related": {"id": str(task_id)}}
    with pytest.raises(TypeError, match="not JSON serializable"):
        await task_broker.enqueue("notifications.uuid", object())
    assert jetstream.publish.await_count == 1


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (math.inf, "[null]"),
        (-math.inf, "[null]"),
        (math.nan, "[null]"),
        ("Infinity NaN", '["Infinity NaN"]'),
    ],
)
def test_dumps_str_nulls_a_lone_non_finite_float(value: Any, expected: str) -> None:
    assert json_codec.dumps_str([value]) == expected


@pytest.mark.parametrize(
    ("data", "message"),
    [
        ('"\ud800"', "Surrogates are not valid UTF-8"),
        (b'"\\ud800"', "Lone surrogate escape"),
        ("[" * 200_000 + "]" * 200_000, "Maximum nesting depth exceeded"),
    ],
    ids=["raw-surrogate", "lone-escape", "too-deep"],
)
def test_loads_reports_why_a_whole_document_was_refused(
    data: Any, message: str
) -> None:
    with pytest.raises(json_codec.JSONDecodeError) as caught:
        json_codec.loads(data)

    assert caught.value.msg == message
    assert caught.value.pos == 0
