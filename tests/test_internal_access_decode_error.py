"""Tests for decode-error handling in internal token validation."""

from __future__ import annotations

from app.core.internal_access import has_valid_internal_token


class _FailingDecodeBytes(bytes):
    """Bytes subclass whose decode call records the encoding and fails."""

    error: Exception
    encodings: list[str]

    def __new__(cls, raw: bytes, error: Exception) -> _FailingDecodeBytes:
        instance = super().__new__(cls, raw)
        instance.error = error
        instance.encodings = []
        return instance

    def decode(self, encoding: str = "utf-8", errors: str = "strict") -> str:
        self.encodings.append(encoding)
        raise self.error


def test_has_valid_internal_token_rejects_unicode_decode_error() -> None:
    raw_token = b"expected-token"
    provided = _FailingDecodeBytes(
        raw_token,
        UnicodeDecodeError("latin-1", raw_token, 0, 1, "invalid byte"),
    )
    headers: dict[bytes, bytes] = {b"x-internal-token": provided}

    assert (
        has_valid_internal_token(headers, "X-Internal-Token", "expected-token") is False
    )
    assert provided.encodings == ["latin-1"]


def test_has_valid_internal_token_rejects_value_error() -> None:
    provided = _FailingDecodeBytes(b"expected-token", ValueError("invalid header"))
    headers: dict[bytes, bytes] = {b"x-internal-token": provided}

    assert (
        has_valid_internal_token(headers, "X-Internal-Token", "expected-token") is False
    )
    assert provided.encodings == ["latin-1"]
