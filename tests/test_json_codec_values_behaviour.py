"""Strict UTF-8, non-standard constant, and Unicode round-trip behaviour of json_codec."""

from __future__ import annotations

from collections.abc import Callable

import pytest

from app.core import json_codec


@pytest.mark.parametrize(
    "wrap_buffer",
    [bytes, bytearray, memoryview],
    ids=["bytes", "bytearray", "memoryview"],
)
@pytest.mark.parametrize(
    ("raw", "expected_offset"),
    [
        (b"\xff", 0),
        (b'"\xed\xa0\x80"', 1),
        (b'{"a":"\xff"}', 6),
        (b'["ok","\xc3"]', 7),
        (b'["\xc3\xa9","\xff"]', 7),
    ],
    ids=[
        "offset-zero",
        "utf8-encoded-surrogate",
        "object-value-invalid-byte",
        "truncated-multibyte-sequence",
        "after-multibyte-character",
    ],
)
def test_loads_rejects_invalid_utf8_with_exact_error_details(
    wrap_buffer: Callable[[bytes], bytes | bytearray | memoryview],
    raw: bytes,
    expected_offset: int,
) -> None:
    payload = wrap_buffer(raw)

    with pytest.raises(json_codec.JSONDecodeError) as caught:
        json_codec.loads(payload)

    error = caught.value
    assert error.msg == "Invalid UTF-8"
    assert error.doc == ""
    assert error.pos == expected_offset
    assert error.lineno == 1
    assert error.colno == expected_offset + 1
    cause = error.__cause__
    assert isinstance(cause, UnicodeDecodeError)
    assert cause.encoding == "utf-8"
    assert cause.start == expected_offset


@pytest.mark.parametrize(
    ("document", "expected_name", "expected_message"),
    [
        ("NaN", "NaN", "Invalid JSON constant NaN"),
        ("Infinity", "Infinity", "Invalid JSON constant Infinity"),
        ("-Infinity", "-Infinity", "Invalid JSON constant -Infinity"),
        ("  \nInfinity", "Infinity", "Invalid JSON constant Infinity"),
        ("[NaN]", "NaN", "Invalid JSON constant NaN"),
        ("[Infinity]", "Infinity", "Invalid JSON constant Infinity"),
        ("[-Infinity]", "-Infinity", "Invalid JSON constant -Infinity"),
        ('{"value":NaN}', "NaN", "Invalid JSON constant NaN"),
        ('{"value":Infinity}', "Infinity", "Invalid JSON constant Infinity"),
        ('{"value":-Infinity}', "-Infinity", "Invalid JSON constant -Infinity"),
        (b'{"nested":[NaN]}', "NaN", "Invalid JSON constant NaN"),
        (b'{"nested":[Infinity]}', "Infinity", "Invalid JSON constant Infinity"),
        (b'{"nested":[-Infinity]}', "-Infinity", "Invalid JSON constant -Infinity"),
    ],
    ids=[
        "top-nan",
        "top-infinity",
        "top-neg-infinity",
        "leading-whitespace-infinity",
        "list-nan",
        "list-infinity",
        "list-neg-infinity",
        "dict-nan",
        "dict-infinity",
        "dict-neg-infinity",
        "bytes-nested-nan",
        "bytes-nested-infinity",
        "bytes-nested-neg-infinity",
    ],
)
def test_loads_rejects_non_standard_constants_with_exact_error_details(
    document: bytes | str,
    expected_name: str,
    expected_message: str,
) -> None:
    with pytest.raises(json_codec.JSONDecodeError) as caught:
        json_codec.loads(document)

    error = caught.value
    assert error.msg == expected_message
    assert error.doc == expected_name
    assert error.pos == 0
    assert error.lineno == 1
    assert error.colno == 1


@pytest.mark.parametrize(
    ("document", "expected"),
    [
        ('"NaN"', "NaN"),
        ('"Infinity"', "Infinity"),
        ('"-Infinity"', "-Infinity"),
        (
            '{"a":"NaN","b":"Infinity","c":"-Infinity",'
            '"items":["NaN","Infinity","-Infinity"]}',
            {
                "a": "NaN",
                "b": "Infinity",
                "c": "-Infinity",
                "items": ["NaN", "Infinity", "-Infinity"],
            },
        ),
        (
            b'{"note":"NaN Infinity -Infinity"}',
            {"note": "NaN Infinity -Infinity"},
        ),
    ],
    ids=[
        "quoted-nan",
        "quoted-infinity",
        "quoted-neg-infinity",
        "nested-quoted-constants",
        "bytes-sentence-with-constant-words",
    ],
)
def test_loads_decodes_constant_names_when_quoted_as_strings(
    document: bytes | str,
    expected: object,
) -> None:
    assert json_codec.loads(document) == expected


def test_dumps_and_dumps_str_round_trip_unescaped_unicode_compactly() -> None:
    payload: dict[str, object] = {
        "ключ": "Привет мир",
        "latin": "café naïve résumé",
        "emoji": "🚀😀",
        "separators": "\u2028\u2029",
        "items": [1, 2, "ok"],
    }
    expected_text = (
        '{"ключ":"Привет мир","latin":"café naïve résumé",'
        '"emoji":"🚀😀","separators":"\u2028\u2029","items":[1,2,"ok"]}'
    )
    expected_sorted_text = (
        '{"emoji":"🚀😀","items":[1,2,"ok"],"latin":"café naïve résumé",'
        '"separators":"\u2028\u2029","ключ":"Привет мир"}'
    )

    encoded_text = json_codec.dumps_str(payload)
    encoded_bytes = json_codec.dumps(payload)

    assert encoded_text == expected_text
    assert encoded_bytes == expected_text.encode("utf-8")
    assert "\\u" not in encoded_text
    assert json_codec.loads(encoded_text) == payload
    assert json_codec.loads(encoded_bytes) == payload

    assert json_codec.dumps_str(payload, sort_keys=True) == expected_sorted_text
    assert json_codec.dumps(payload, sort_keys=True) == expected_sorted_text.encode(
        "utf-8"
    )
    assert json_codec.dumps({"é": "Привет"}) == (
        b'{"\xc3\xa9":"\xd0\x9f\xd1\x80\xd0\xb8\xd0\xb2\xd0\xb5\xd1\x82"}'
    )


def test_dumps_and_dumps_str_preserve_unicode_returned_by_default_hook() -> None:
    class _Label:
        def __init__(self, text: str) -> None:
            self.text = text

    def encode_label(value: object) -> str:
        if isinstance(value, _Label):
            return value.text
        raise TypeError(f"Unsupported type: {type(value).__name__}")

    payload = {"greeting": _Label("café Привет 🚀\u2028")}
    expected_text = '{"greeting":"café Привет 🚀\u2028"}'

    assert json_codec.dumps_str(payload, default=encode_label) == expected_text
    raw = json_codec.dumps(payload, default=encode_label)
    assert raw == expected_text.encode("utf-8")
    assert json_codec.loads(raw) == {"greeting": "café Привет 🚀\u2028"}
