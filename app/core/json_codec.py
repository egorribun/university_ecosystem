"""Standard-library JSON codec for cache, logging, NATS and WebSocket payloads.

The wire format is compact UTF-8 JSON: no insignificant whitespace, non-ASCII
text left unescaped and non-finite floats encoded as ``null``. Before a
caller's ``default`` hook runs, the encoder serializes the exact ``datetime``,
``date``, ``time`` and ``UUID`` types, enum members and dataclass instances
(public attributes only). The decoder accepts strict JSON only: it rejects
invalid UTF-8, lone surrogates, the non-standard ``NaN``/``Infinity`` literals
and nesting deeper than the interpreter stack, all as ``JSONDecodeError``.
"""

from __future__ import annotations

import dataclasses
import json
import re
from datetime import date, datetime, time
from enum import Enum
from typing import TYPE_CHECKING, Any, NoReturn
from uuid import UUID

if TYPE_CHECKING:
    from collections.abc import Callable

JSONDecodeError = json.JSONDecodeError

_ISO_TYPES = (datetime, date, time)
# A whole string literal is consumed first, so tokens inside strings survive.
_NON_FINITE = re.compile(r'"(?:[^"\\]|\\.)*"|-?Infinity|NaN')
# Escaped backslashes and valid surrogate pairs are consumed before a lone
# surrogate escape can match, which keeps backslash parity correct.
_SURROGATE_ESCAPE = re.compile(
    r"\\(?:\\|u[dD][89abAB][0-9a-fA-F]{2}\\u[dD][c-fC-F][0-9a-fA-F]{2}"
    r"|(u[dD][89a-fA-F][0-9a-fA-F]{2}))"
)
_RAW_SURROGATE = re.compile(r"[\ud800-\udfff]")


def _reject_constant(name: str) -> NoReturn:
    raise JSONDecodeError(f"Invalid JSON constant {name}", name, 0)


_DECODER = json.JSONDecoder(parse_constant=_reject_constant)


def _null_non_finite(match: re.Match[str]) -> str:
    token = match.group()
    return token if token[0] == '"' else "null"


def _native_default(default: Callable[[Any], Any] | None) -> Callable[[Any], Any]:
    def encode(value: Any) -> Any:
        value_type = type(value)
        if value_type in _ISO_TYPES:
            return value.isoformat()
        if value_type is UUID:
            return str(value)
        if isinstance(value, Enum):
            return value.value
        if dataclasses.is_dataclass(value) and not isinstance(value, type):
            attributes = (
                vars(value)
                if hasattr(value, "__dict__")
                else {
                    field.name: getattr(value, field.name)
                    for field in dataclasses.fields(value)
                }
            )
            return {
                name: item
                for name, item in attributes.items()
                if not name.startswith("_")
            }
        if default is None:
            raise TypeError(f"Type is not JSON serializable: {value_type.__name__}")
        return default(value)

    return encode


def dumps_str(
    obj: Any,
    *,
    default: Callable[[Any], Any] | None = None,
    sort_keys: bool = False,
) -> str:
    """Serialize ``obj`` to a compact JSON string."""
    text = json.JSONEncoder(
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=sort_keys,
        default=_native_default(default),
    ).encode(obj)
    if "NaN" in text or "Infinity" in text:
        text = _NON_FINITE.sub(_null_non_finite, text)
    return text


def dumps(
    obj: Any,
    *,
    default: Callable[[Any], Any] | None = None,
    sort_keys: bool = False,
) -> bytes:
    """Serialize ``obj`` to compact UTF-8 JSON bytes."""
    return dumps_str(obj, default=default, sort_keys=sort_keys).encode("utf-8")


def loads(data: bytes | bytearray | memoryview | str) -> Any:
    """Deserialize one strict UTF-8 JSON document."""
    if isinstance(data, str):
        text = data
        if not text.isascii() and _RAW_SURROGATE.search(text):
            raise JSONDecodeError("Surrogates are not valid UTF-8", text, 0)
    else:
        try:
            text = str(data, "utf-8")
        except UnicodeDecodeError as exc:
            raise JSONDecodeError("Invalid UTF-8", "", exc.start) from exc
    if "\\u" in text and any(_SURROGATE_ESCAPE.findall(text)):
        raise JSONDecodeError("Lone surrogate escape", text, 0)
    try:
        return _DECODER.decode(text)
    except RecursionError as exc:
        raise JSONDecodeError("Maximum nesting depth exceeded", text, 0) from exc


__all__ = ["JSONDecodeError", "dumps", "dumps_str", "loads"]
