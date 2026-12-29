"""Behaviour tests covering recent changes in ``app.services.file_scanner``."""

from __future__ import annotations

import asyncio
import io
import sys
from types import SimpleNamespace

import pytest
from fastapi import HTTPException, UploadFile

from app.core.circuit_breaker import CircuitBreakerState
from app.services import file_scanner
from app.services.file_scanner import (
    FileScannerPayloadTooLarge,
    FileScannerUnavailableError,
    _scan_with_clamd_stream,
    scan_for_malware,
)


class _ChunkedReader:
    def __init__(self, data: bytes) -> None:
        self._data = data

    async def read(self, n: int = -1) -> bytes:
        if n == 0 or not self._data:
            return b""
        if n < 0 or len(self._data) <= n:
            chunk, self._data = self._data, b""
            return chunk
        chunk, self._data = self._data[:n], self._data[n:]
        return chunk


class _MemoryWriter:
    def __init__(self) -> None:
        self.buffer = bytearray()
        self.closed = False

    def write(self, data: bytes) -> None:
        self.buffer.extend(data)

    async def drain(self) -> None:
        return None

    def close(self) -> None:
        self.closed = True

    async def wait_closed(self) -> None:
        return None


def test_file_scanner_payload_too_large_contract() -> None:
    exc = FileScannerPayloadTooLarge(1000, limit_bytes=500)

    assert isinstance(exc, RuntimeError)
    assert str(exc) == "payload exceeds scanner limit (1000 > 500 bytes)"


@pytest.mark.asyncio
async def test_oversized_streaming_uploads_do_not_open_clamav_circuit_breaker(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    breaker = file_scanner._clamav_circuit_breaker
    writers: list[_MemoryWriter] = []

    async def fake_open_connection(
        host: str, port: int
    ) -> tuple[_ChunkedReader, _MemoryWriter]:
        writer = _MemoryWriter()
        writers.append(writer)
        return _ChunkedReader(b"stream: OK\0"), writer

    async def unexpected_unix_connection(
        path: str,
    ) -> tuple[_ChunkedReader, _MemoryWriter]:
        raise AssertionError(f"unexpected unix socket: {path}")

    monkeypatch.setattr(
        file_scanner,
        "settings",
        SimpleNamespace(
            event_file_scanner_enabled=True,
            event_file_scanner_backend="clamd",
            event_file_scanner_max_size_mb=10 / (1024 * 1024),
            event_file_scanner_max_duration_sec=10.0,
            event_file_scanner_host="127.0.0.1",
            event_file_scanner_port=3310,
            event_file_scanner_socket="",
            event_file_scanner_timeout=5.0,
        ),
    )
    monkeypatch.setattr(asyncio, "open_connection", fake_open_connection)
    monkeypatch.setattr(
        asyncio, "open_unix_connection", unexpected_unix_connection, raising=False
    )

    await breaker.reset()
    try:
        for _ in range(3):
            oversized = UploadFile(file=io.BytesIO(b"x" * 11), filename="oversized.bin")
            with pytest.raises(HTTPException) as exc_info:
                await scan_for_malware(oversized)
            assert exc_info.value.status_code == 413
            assert exc_info.value.detail == "Uploaded file exceeds the allowed size"

        assert breaker.state is CircuitBreakerState.CLOSED
        assert breaker.failure_count == 0
        assert len(writers) == 3
        assert all(writer.closed for writer in writers)

        within_limit = UploadFile(file=io.BytesIO(b"x" * 10), filename="clean.bin")
        await scan_for_malware(within_limit)
        assert len(writers) == 4
    finally:
        await breaker.reset()


@pytest.mark.parametrize("signature", ["NOT", ""])
def test_scan_with_clamd_stream_rejects_ok_with_signature(
    monkeypatch: pytest.MonkeyPatch,
    signature: str,
) -> None:
    class _Client:
        def instream(self, stream: object) -> dict[str, tuple[str, str]]:
            return {"stream": ("OK", signature)}

    def _connect(**_kwargs: object) -> _Client:
        return _Client()

    monkeypatch.setattr(
        file_scanner,
        "settings",
        SimpleNamespace(
            event_file_scanner_host="127.0.0.1",
            event_file_scanner_port=3310,
            event_file_scanner_socket="",
            event_file_scanner_timeout=30.0,
        ),
    )
    monkeypatch.setitem(
        sys.modules,
        "clamd",
        SimpleNamespace(
            ClamdNetworkSocket=_connect,
            ClamdUnixSocket=_connect,
        ),
    )

    with pytest.raises(FileScannerUnavailableError) as exc_info:
        _scan_with_clamd_stream(io.BytesIO(b"data"))

    assert str(exc_info.value) == "unsupported clamd status: OK"
