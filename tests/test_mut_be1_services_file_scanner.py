"""Behaviour tests for surviving mutants in ``app.services.file_scanner``."""

from __future__ import annotations

import asyncio
import contextvars
import io
import logging
import struct
import sys
from collections.abc import Callable
from types import SimpleNamespace

import pytest
from fastapi import HTTPException, UploadFile

from app.core.circuit_breaker import CircuitBreaker, CircuitBreakerConfig
from app.services import file_scanner
from app.services.file_scanner import (
    FileScannerPayloadTooLarge,
    FileScannerUnavailableError,
    _check_clamd_health,
    _create_clamd_client,
    _log_scan_result,
    _read_clamd_response,
    _run_scan,
    _scan_bytes_with_clamd,
    _scan_upload_with_clamd,
    _scan_with_clamd_stream,
    _scanner_duration_limit_seconds,
    _scanner_size_limit_bytes,
    _ScanResult,
    _UploadStream,
    check_file_scanner_health,
    scan_for_malware,
)


class _RecordingLogger:
    def __init__(self) -> None:
        self.entries: list[tuple[int, str, dict[str, object]]] = []

    def log(self, level: int, msg: str, **kwargs: object) -> None:
        self.entries.append((level, msg, dict(kwargs)))

    def debug(self, msg: str, **kwargs: object) -> None:
        self.entries.append((logging.DEBUG, msg, dict(kwargs)))

    def info(self, msg: str, **kwargs: object) -> None:
        self.entries.append((logging.INFO, msg, dict(kwargs)))

    def warning(self, msg: str, **kwargs: object) -> None:
        self.entries.append((logging.WARNING, msg, dict(kwargs)))

    def error(self, msg: str, **kwargs: object) -> None:
        self.entries.append((logging.ERROR, msg, dict(kwargs)))


class _ChunkedReader:
    def __init__(self, chunks: list[bytes]) -> None:
        self._chunks = list(chunks)

    async def read(self, n: int = -1) -> bytes:
        if n == 0 or not self._chunks:
            return b""
        head = self._chunks[0]
        if n < 0 or len(head) <= n:
            return self._chunks.pop(0)
        self._chunks[0] = head[n:]
        return head[:n]


class _MemoryWriter:
    def __init__(self, *, wait_closed_error: Exception | None = None) -> None:
        self.buffer = bytearray()
        self.closed = False
        self._wait_closed_error = wait_closed_error

    def write(self, data: bytes) -> None:
        self.buffer.extend(data)

    async def drain(self) -> None:
        return None

    def close(self) -> None:
        self.closed = True

    async def wait_closed(self) -> None:
        if self._wait_closed_error is not None:
            raise self._wait_closed_error


def _fresh_breaker(*, failure_threshold: int = 3) -> CircuitBreaker:
    return CircuitBreaker(
        "clamav-mut-test",
        config=CircuitBreakerConfig(
            failure_threshold=failure_threshold,
            recovery_timeout_seconds=60.0,
            success_threshold=1,
        ),
    )


def _install_fake_clamd(
    monkeypatch: pytest.MonkeyPatch,
    *,
    instream_fn: Callable[[object], object] | None = None,
    ping_fn: Callable[[], object] | None = None,
    connect_error: Exception | None = None,
) -> dict[str, list[dict[str, object]]]:
    calls: dict[str, list[dict[str, object]]] = {"network": [], "unix": []}

    class _Client:
        def instream(self, stream: object) -> object:
            if instream_fn is not None:
                return instream_fn(stream)
            return {"stream": ("OK", None)}

        def ping(self) -> object:
            if ping_fn is not None:
                return ping_fn()
            return "PONG"

    def network_socket(*, host: str, port: int, timeout: float) -> _Client:
        calls["network"].append({"host": host, "port": port, "timeout": timeout})
        if connect_error is not None:
            raise connect_error
        return _Client()

    def unix_socket(*, path: str, timeout: float) -> _Client:
        calls["unix"].append({"path": path, "timeout": timeout})
        if connect_error is not None:
            raise connect_error
        return _Client()

    monkeypatch.setitem(
        sys.modules,
        "clamd",
        SimpleNamespace(
            ClamdNetworkSocket=network_socket,
            ClamdUnixSocket=unix_socket,
        ),
    )
    return calls


# ---------------------------------------------------------------------------
# G023: _create_clamd_client
# ---------------------------------------------------------------------------


def test_create_clamd_client_error_messages_and_settings_defaults(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setitem(sys.modules, "clamd", None)
    with pytest.raises(FileScannerUnavailableError) as exc_info:
        _create_clamd_client()
    assert str(exc_info.value) == "python-clamd is not installed"

    # Empty settings object must fall back to network 127.0.0.1:3310 timeout 30.0.
    calls = _install_fake_clamd(monkeypatch)
    monkeypatch.setattr(file_scanner, "settings", SimpleNamespace())
    _create_clamd_client()
    assert calls["unix"] == []
    assert calls["network"] == [{"host": "127.0.0.1", "port": 3310, "timeout": 30.0}]

    # Falsy timeout/port values must fall back to 30.0 and 3310.
    calls = _install_fake_clamd(monkeypatch)
    monkeypatch.setattr(
        file_scanner,
        "settings",
        SimpleNamespace(
            event_file_scanner_timeout=0,
            event_file_scanner_port=0,
            event_file_scanner_socket="",
        ),
    )
    _create_clamd_client()
    assert calls["network"] == [{"host": "127.0.0.1", "port": 3310, "timeout": 30.0}]

    # Explicit host/port/timeout settings must be forwarded verbatim.
    calls = _install_fake_clamd(monkeypatch)
    monkeypatch.setattr(
        file_scanner,
        "settings",
        SimpleNamespace(
            event_file_scanner_host="clamav.internal",
            event_file_scanner_port=4410,
            event_file_scanner_timeout=12.5,
            event_file_scanner_socket="",
        ),
    )
    _create_clamd_client()
    assert calls["network"] == [
        {"host": "clamav.internal", "port": 4410, "timeout": 12.5}
    ]

    # Connection failure produces the exact domain error message.
    _install_fake_clamd(monkeypatch, connect_error=OSError("refused"))
    with pytest.raises(FileScannerUnavailableError) as conn_exc:
        _create_clamd_client()
    assert str(conn_exc.value) == "unable to connect to clamd"


# ---------------------------------------------------------------------------
# G024 & G025: _scan_with_clamd_stream, _check_clamd_health
# ---------------------------------------------------------------------------


def test_scan_with_clamd_stream_exact_error_messages_and_fallbacks(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(file_scanner, "settings", SimpleNamespace())

    def raise_io(_stream: object) -> object:
        raise OSError("broken pipe")

    _install_fake_clamd(monkeypatch, instream_fn=raise_io)
    with pytest.raises(FileScannerUnavailableError) as exc_info:
        _scan_with_clamd_stream(io.BytesIO(b"x"))
    assert str(exc_info.value) == "clamd scan failed"

    _install_fake_clamd(monkeypatch, instream_fn=lambda _s: {})
    with pytest.raises(FileScannerUnavailableError) as exc_info:
        _scan_with_clamd_stream(io.BytesIO(b"x"))
    assert str(exc_info.value) == "unexpected clamd response format"

    _install_fake_clamd(monkeypatch, instream_fn=lambda _s: {"stream": ()})
    with pytest.raises(FileScannerUnavailableError) as exc_info:
        _scan_with_clamd_stream(io.BytesIO(b"x"))
    assert str(exc_info.value) == "malformed clamd response"

    _install_fake_clamd(monkeypatch, instream_fn=lambda _s: {"stream": ("", None)})
    with pytest.raises(FileScannerUnavailableError) as exc_info:
        _scan_with_clamd_stream(io.BytesIO(b"x"))
    assert str(exc_info.value) == "unsupported clamd status: "

    _install_fake_clamd(monkeypatch, instream_fn=lambda _s: {"stream": ("FOUND", "")})
    assert _scan_with_clamd_stream(io.BytesIO(b"x")) == "unknown"

    _install_fake_clamd(monkeypatch, instream_fn=lambda _s: {"stream": ("ERROR", "")})
    with pytest.raises(FileScannerUnavailableError) as exc_info:
        _scan_with_clamd_stream(io.BytesIO(b"x"))
    assert str(exc_info.value) == "clamd error"


def test_check_clamd_health_exact_error_messages(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(file_scanner, "settings", SimpleNamespace())

    def raise_ping() -> object:
        raise OSError("timeout")

    _install_fake_clamd(monkeypatch, ping_fn=raise_ping)
    with pytest.raises(FileScannerUnavailableError) as exc_info:
        _check_clamd_health()
    assert str(exc_info.value) == "clamd health check failed"

    _install_fake_clamd(monkeypatch, ping_fn=lambda: "NOPE")
    with pytest.raises(FileScannerUnavailableError) as exc_info:
        _check_clamd_health()
    assert str(exc_info.value) == "unexpected clamd health response"


# ---------------------------------------------------------------------------
# G026 & G027: _scanner_size_limit_bytes, _scanner_duration_limit_seconds
# ---------------------------------------------------------------------------


def test_scanner_limit_helpers_handle_missing_and_zero_settings(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(file_scanner, "settings", SimpleNamespace())
    assert _scanner_size_limit_bytes() == 0
    assert _scanner_duration_limit_seconds() == 0.0

    monkeypatch.setattr(
        file_scanner,
        "settings",
        SimpleNamespace(
            event_file_scanner_max_size_mb=0,
            event_file_scanner_max_duration_sec=0,
        ),
    )
    assert _scanner_size_limit_bytes() == 0
    assert _scanner_duration_limit_seconds() == 0.0


# ---------------------------------------------------------------------------
# G028, G029, G030: _UploadStream
# ---------------------------------------------------------------------------


def test_upload_stream_chunk_size_clamping_default_reads_and_seek() -> None:
    stream = _UploadStream(io.BytesIO(b"abcdef"), limit=10, chunk_size=2)
    assert stream.read() == b"ab"
    assert stream.read(0) == b"cd"
    assert stream.seek(-2, io.SEEK_END) == 4
    assert stream.read(2) == b"ef"

    min_chunk_stream = _UploadStream(io.BytesIO(b"abcd"), limit=10, chunk_size=0)
    assert min_chunk_stream.read() == b"a"


# ---------------------------------------------------------------------------
# G031: scan_for_malware
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_scan_for_malware_settings_defaults_size_boundary_and_quarantine(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    rec_logger = _RecordingLogger()
    monkeypatch.setattr(file_scanner, "logger", rec_logger)
    monkeypatch.setattr(file_scanner, "_clamav_circuit_breaker", _fresh_breaker())

    # Missing enabled flag defaults to disabled (no scan attempted).
    monkeypatch.setitem(sys.modules, "clamd", None)
    monkeypatch.setattr(file_scanner, "settings", SimpleNamespace())
    await scan_for_malware(b"payload")

    # Missing or blank backend defaults to clamd; clean scan logs scan_backend='clamd'.
    _install_fake_clamd(monkeypatch)
    monkeypatch.setattr(
        file_scanner,
        "settings",
        SimpleNamespace(event_file_scanner_enabled=True),
    )
    await scan_for_malware(b"clean-bytes")
    assert rec_logger.entries[-1][2]["extra"]["scan_backend"] == "clamd"

    monkeypatch.setattr(
        file_scanner,
        "settings",
        SimpleNamespace(
            event_file_scanner_enabled=True,
            event_file_scanner_backend="",
            event_file_scanner_max_size_mb=1,
        ),
    )
    # Exact size_limit (1 MiB) is allowed; size_limit + 1 raises localized 413.
    await scan_for_malware(b"ok", size_bytes=1024 * 1024)
    with pytest.raises(HTTPException) as too_large_exc:
        await scan_for_malware(b"ok", size_bytes=1024 * 1024 + 1, locale="ru")
    assert too_large_exc.value.status_code == 413
    assert too_large_exc.value.detail == "Размер файла превышает допустимый предел"

    # Unsupported backend raises localized 503 even when clamd is available.
    monkeypatch.setattr(
        file_scanner,
        "settings",
        SimpleNamespace(
            event_file_scanner_enabled=True,
            event_file_scanner_backend="unsupported-engine",
        ),
    )
    with pytest.raises(HTTPException) as unavail_exc:
        await scan_for_malware(b"ok", locale="ru")
    assert unavail_exc.value.status_code == 503
    assert unavail_exc.value.detail == "Служба проверки файлов временно недоступна"

    # Infected bytes invoke quarantine_handler with raw data fallback and localized 400.
    quarantined: list[tuple[bytes, str | None]] = []

    async def handle_quarantine(payload: bytes, signature: str | None) -> None:
        quarantined.append((payload, signature))

    _install_fake_clamd(
        monkeypatch, instream_fn=lambda _s: {"stream": ("FOUND", "EICAR")}
    )
    monkeypatch.setattr(
        file_scanner,
        "settings",
        SimpleNamespace(
            event_file_scanner_enabled=True,
            event_file_scanner_backend="clamd",
        ),
    )
    monkeypatch.setattr(file_scanner, "_clamav_circuit_breaker", _fresh_breaker())
    with pytest.raises(HTTPException) as infected_exc:
        await scan_for_malware(
            b"bad-bytes",
            locale="ru",
            quarantine_handler=handle_quarantine,
        )
    assert infected_exc.value.status_code == 400
    assert infected_exc.value.detail == "Файл содержит вредоносное содержимое"
    assert quarantined == [(b"bad-bytes", "EICAR")]


@pytest.mark.asyncio
async def test_scan_for_malware_logs_and_localizes_open_breaker_and_stream_overflow(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    rec_logger = _RecordingLogger()
    monkeypatch.setattr(file_scanner, "logger", rec_logger)
    monkeypatch.setattr(
        file_scanner,
        "settings",
        SimpleNamespace(
            event_file_scanner_enabled=True,
            event_file_scanner_backend="clamd",
            event_file_scanner_max_size_mb=100 / (1024 * 1024),
        ),
    )

    # Open circuit breaker logs exact warning metadata and raises localized 503.
    open_breaker = _fresh_breaker(failure_threshold=1)
    await open_breaker.force_open()
    monkeypatch.setattr(file_scanner, "_clamav_circuit_breaker", open_breaker)
    with pytest.raises(HTTPException) as cb_exc:
        await scan_for_malware(b"data", locale="ru")
    assert cb_exc.value.status_code == 503
    assert cb_exc.value.detail == "Служба проверки файлов временно недоступна"
    level, message, kwargs = rec_logger.entries[-1]
    assert level == logging.WARNING
    assert message == "File scanner circuit breaker open, rejecting upload"
    extra = kwargs["extra"]
    assert isinstance(extra, dict)
    assert set(extra) == {
        "event",
        "scan_backend",
        "scan_status",
        "remaining_seconds",
    }
    assert extra["event"] == "file_scan"
    assert extra["scan_backend"] == "clamd"
    assert extra["scan_status"] == "circuit_breaker_open"
    assert isinstance(extra["remaining_seconds"], float)
    assert extra["remaining_seconds"] > 0.0

    # Streaming upload exceeding limit logs exact warning metadata and raises localized 413.
    rec_logger.entries.clear()
    monkeypatch.setattr(file_scanner, "_clamav_circuit_breaker", _fresh_breaker())
    writer = _MemoryWriter()

    async def fake_open_connection(
        host: str, port: int
    ) -> tuple[_ChunkedReader, _MemoryWriter]:
        return _ChunkedReader([b"stream: OK\0"]), writer

    monkeypatch.setattr(asyncio, "open_connection", fake_open_connection)
    upload = UploadFile(file=io.BytesIO(b"x" * 200), filename="big.bin")
    with pytest.raises(HTTPException) as overflow_exc:
        await scan_for_malware(upload, locale="ru")
    assert overflow_exc.value.status_code == 413
    assert overflow_exc.value.detail == "Размер файла превышает допустимый предел"
    level, message, kwargs = rec_logger.entries[-1]
    assert level == logging.WARNING
    assert message == "File scan aborted: payload exceeded scanner limit"
    assert kwargs == {
        "extra": {
            "event": "file_scan",
            "scan_backend": "clamd",
            "scan_status": "payload_too_large",
            "scan_bytes": 200,
            "scan_limit": 100,
        }
    }


# ---------------------------------------------------------------------------
# G032: _log_scan_result
# ---------------------------------------------------------------------------


def test_log_scan_result_levels_messages_rounding_and_extra_schema(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    rec_logger = _RecordingLogger()
    monkeypatch.setattr(file_scanner, "logger", rec_logger)

    # Zero duration limit -> INFO even for positive duration; rounds to 6 decimals.
    monkeypatch.setattr(
        file_scanner,
        "settings",
        SimpleNamespace(event_file_scanner_max_duration_sec=0),
    )
    _log_scan_result(
        _ScanResult(signature=None, duration=0.1234567, bytes_scanned=42),
        "clamd",
    )
    assert rec_logger.entries[-1] == (
        logging.INFO,
        "File scan completed",
        {
            "extra": {
                "event": "file_scan",
                "scan_backend": "clamd",
                "scan_status": "clean",
                "scan_bytes": 42,
                "scan_duration_sec": 0.123457,
                "scan_signature": None,
                "scan_duration_limit_sec": 0.0,
            }
        },
    )

    # Duration equal to threshold stays INFO.
    monkeypatch.setattr(
        file_scanner,
        "settings",
        SimpleNamespace(event_file_scanner_max_duration_sec=2.0),
    )
    _log_scan_result(
        _ScanResult(signature=None, duration=2.0, bytes_scanned=10),
        "clamd",
    )
    assert rec_logger.entries[-1][0] == logging.INFO
    assert rec_logger.entries[-1][1] == "File scan completed"

    # Infected scan exceeding threshold logs WARNING and malware_detected status.
    _log_scan_result(
        _ScanResult(signature="EICAR", duration=2.5, bytes_scanned=68),
        "clamd",
    )
    assert rec_logger.entries[-1] == (
        logging.WARNING,
        "File scan exceeded duration threshold",
        {
            "extra": {
                "event": "file_scan",
                "scan_backend": "clamd",
                "scan_status": "malware_detected",
                "scan_bytes": 68,
                "scan_duration_sec": 2.5,
                "scan_signature": "EICAR",
                "scan_duration_limit_sec": 2.0,
            }
        },
    )


# ---------------------------------------------------------------------------
# G033 & G036: _scan_bytes_with_clamd, _run_scan
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_scan_bytes_with_clamd_passes_payload_stream_and_run_scan_measures_duration(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seen: list[bytes] = []

    def read_stream(stream: object) -> dict[str, tuple[str, str | None]]:
        assert isinstance(stream, io.BytesIO)
        seen.append(stream.read())
        return {"stream": ("OK", None)}

    _install_fake_clamd(monkeypatch, instream_fn=read_stream)
    monkeypatch.setattr(file_scanner, "settings", SimpleNamespace())

    bytes_result = await _scan_bytes_with_clamd(b"payload-bytes")
    assert seen == [b"payload-bytes"]
    assert bytes_result.signature is None
    assert bytes_result.bytes_scanned == 13

    ticks = iter([5.0, 5.5])
    monkeypatch.setattr(file_scanner.time, "perf_counter", lambda: next(ticks))
    run_result = await _run_scan(lambda: ("EICAR", 68))
    assert run_result.signature == "EICAR"
    assert run_result.bytes_scanned == 68
    assert run_result.duration == pytest.approx(0.5)


# ---------------------------------------------------------------------------
# G034: _read_clamd_response
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_read_clamd_response_framing_bounds_and_exact_errors() -> None:
    with pytest.raises(FileScannerUnavailableError) as incomplete_exc:
        await _read_clamd_response(_ChunkedReader([b"stream: OK"]))
    assert str(incomplete_exc.value) == "incomplete clamd response"

    with pytest.raises(FileScannerUnavailableError) as framing_exc:
        await _read_clamd_response(_ChunkedReader([b"stream: OK\0extra"]))
    assert str(framing_exc.value) == "malformed clamd response framing"

    with pytest.raises(FileScannerUnavailableError) as exact_4096_exc:
        await _read_clamd_response(_ChunkedReader([b"a" * 4096]))
    assert str(exact_4096_exc.value) == "clamd response too large"

    # Two packets totalling 4097 bytes (NUL at byte 4097) must cap the second read at 2048.
    with pytest.raises(FileScannerUnavailableError) as split_overflow_exc:
        await _read_clamd_response(_ChunkedReader([b"a" * 2048, b"b" * 2048 + b"\0"]))
    assert str(split_overflow_exc.value) == "clamd response too large"


# ---------------------------------------------------------------------------
# G035: _scan_upload_with_clamd
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_scan_upload_with_clamd_settings_chunking_limits_and_responses(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    rec_logger = _RecordingLogger()
    monkeypatch.setattr(file_scanner, "logger", rec_logger)
    connected: list[tuple[str, int]] = []
    writer_holder: list[_MemoryWriter] = []
    next_response: list[bytes] = [b"stream:OK\0"]
    next_wait_error: list[Exception | None] = [None]

    async def fake_open_connection(
        host: str, port: int
    ) -> tuple[_ChunkedReader, _MemoryWriter]:
        connected.append((host, port))
        writer = _MemoryWriter(wait_closed_error=next_wait_error[0])
        writer_holder.append(writer)
        return _ChunkedReader(list(next_response)), writer

    async def forbidden_unix(path: str) -> tuple[_ChunkedReader, _MemoryWriter]:
        raise AssertionError(f"unexpected unix socket: {path}")

    monkeypatch.setattr(asyncio, "open_connection", fake_open_connection)
    monkeypatch.setattr(asyncio, "open_unix_connection", forbidden_unix, raising=False)

    # 1. Missing settings default to 127.0.0.1:3310; 135 KiB splits into 128 KiB + 7 KiB;
    #    accepts compact 'stream:OK\0'; measures exact perf_counter delta; logs close failure.
    monkeypatch.setattr(file_scanner, "settings", SimpleNamespace())
    next_wait_error[0] = OSError("reset by peer")
    ticks = iter([10.0, 10.25])
    monkeypatch.setattr(file_scanner.time, "perf_counter", lambda: next(ticks))
    payload = b"z" * (135 * 1024)
    result = await _scan_upload_with_clamd(
        UploadFile(file=io.BytesIO(payload), filename="large.bin"),
        size_limit=0,
    )
    assert connected[-1] == ("127.0.0.1", 3310)
    assert result.signature is None
    assert result.bytes_scanned == 135 * 1024
    assert result.duration == pytest.approx(0.25)

    wire = bytes(writer_holder[-1].buffer)
    assert wire.startswith(b"zINSTREAM\0")
    first_chunk_len = struct.unpack("!I", wire[10:14])[0]
    assert first_chunk_len == 128 * 1024
    second_offset = 14 + first_chunk_len
    second_chunk_len = struct.unpack("!I", wire[second_offset : second_offset + 4])[0]
    assert second_chunk_len == 7 * 1024
    assert wire[-4:] == struct.pack("!I", 0)
    assert rec_logger.entries[-1] == (
        logging.DEBUG,
        "Failed to close clamd writer cleanly",
        {"exc_info": True},
    )

    # Restore normal perf_counter and no wait_closed error for remaining checks.
    monkeypatch.undo()
    monkeypatch.setattr(asyncio, "open_connection", fake_open_connection)
    monkeypatch.setattr(asyncio, "open_unix_connection", forbidden_unix, raising=False)
    next_wait_error[0] = None

    # 2. Custom host/port and zero-port fallback to 3310.
    monkeypatch.setattr(
        file_scanner,
        "settings",
        SimpleNamespace(
            event_file_scanner_host="clamav.local",
            event_file_scanner_port=4410,
            event_file_scanner_socket="",
            event_file_scanner_timeout=5.0,
        ),
    )
    next_response[:] = [b"stream: OK\0"]
    await _scan_upload_with_clamd(
        UploadFile(file=io.BytesIO(b"1234567890"), filename="exact.bin"),
        size_limit=10,
    )
    assert connected[-1] == ("clamav.local", 4410)

    monkeypatch.setattr(
        file_scanner,
        "settings",
        SimpleNamespace(event_file_scanner_port=0),
    )
    await _scan_upload_with_clamd(
        UploadFile(file=io.BytesIO(b"ok"), filename="zero-port.bin"),
        size_limit=0,
    )
    assert connected[-1] == ("127.0.0.1", 3310)

    # 3. Overflow raises FileScannerPayloadTooLarge with exact bytes_scanned & limit_bytes.
    with pytest.raises(FileScannerPayloadTooLarge) as limit_exc:
        await _scan_upload_with_clamd(
            UploadFile(file=io.BytesIO(b"0123456789a"), filename="over.bin"),
            size_limit=10,
        )
    assert limit_exc.value.size_bytes == 11
    assert limit_exc.value.limit_bytes == 10

    # 4. Non-UTF-8 bytes in FOUND reply use errors='replace'; strip() keeps leading/trailing 'X'.
    next_response[:] = [b"stream: Sig\xffName FOUND\0"]
    bad_utf8 = await _scan_upload_with_clamd(
        UploadFile(file=io.BytesIO(b"bad"), filename="sig.bin"),
        size_limit=0,
    )
    assert bad_utf8.signature == "Sig\ufffdName"

    next_response[:] = [b"XerrorX\0"]
    with pytest.raises(FileScannerUnavailableError) as x_err:
        await _scan_upload_with_clamd(
            UploadFile(file=io.BytesIO(b"x"), filename="x.bin"),
            size_limit=0,
        )
    assert str(x_err.value) == "clamd error: XerrorX"

    # 5. Empty response and connection failure exact error messages.
    next_response[:] = []
    with pytest.raises(FileScannerUnavailableError) as empty_exc:
        await _scan_upload_with_clamd(
            UploadFile(file=io.BytesIO(b"x"), filename="empty.bin"),
            size_limit=0,
        )
    assert str(empty_exc.value) == "empty response from clamd"

    async def broken_connect(
        host: str, port: int
    ) -> tuple[_ChunkedReader, _MemoryWriter]:
        raise OSError("unreachable")

    monkeypatch.setattr(asyncio, "open_connection", broken_connect)
    with pytest.raises(FileScannerUnavailableError) as fail_exc:
        await _scan_upload_with_clamd(
            UploadFile(file=io.BytesIO(b"x"), filename="fail.bin"),
            size_limit=0,
        )
    assert str(fail_exc.value) == "clamd scan failed"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "settings_obj",
    [
        SimpleNamespace(),
        SimpleNamespace(event_file_scanner_timeout=0),
    ],
)
async def test_scan_upload_with_clamd_default_30s_timeout_enforced(
    monkeypatch: pytest.MonkeyPatch,
    settings_obj: SimpleNamespace,
) -> None:
    loop = asyncio.get_running_loop()
    real_call_at = loop.call_at
    now = loop.time()
    scheduled: list[
        tuple[float, asyncio.TimerHandle, Callable[..., object], tuple[object, ...]]
    ] = []

    def fake_time() -> float:
        return now

    def tracking_call_at(
        when: float,
        callback: Callable[..., object],
        *args: object,
        context: contextvars.Context | None = None,
    ) -> asyncio.TimerHandle:
        handle = real_call_at(when, callback, *args, context=context)
        scheduled.append((when, handle, callback, args))
        return handle

    async def stalling_connect(
        host: str, port: int
    ) -> tuple[_ChunkedReader, _MemoryWriter]:
        nonlocal now
        now += 30.0
        for when, handle, callback, args in list(scheduled):
            if when <= now and not handle.cancelled():
                handle.cancel()
                callback(*args)
        gate: asyncio.Future[None] = loop.create_future()

        def finish_gate() -> None:
            if not gate.done():
                gate.set_result(None)

        loop.call_soon(finish_gate)
        await gate
        return _ChunkedReader([b"stream: OK\0"]), _MemoryWriter()

    monkeypatch.setattr(loop, "time", fake_time)
    monkeypatch.setattr(loop, "call_at", tracking_call_at)
    monkeypatch.setattr(asyncio, "open_connection", stalling_connect)
    monkeypatch.setattr(file_scanner, "settings", settings_obj)

    with pytest.raises(FileScannerUnavailableError) as exc_info:
        await _scan_upload_with_clamd(
            UploadFile(file=io.BytesIO(b"data"), filename="slow.bin"),
            size_limit=0,
        )
    assert str(exc_info.value) == "clamd scan timed out"


# ---------------------------------------------------------------------------
# G037: check_file_scanner_health
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_check_file_scanner_health_missing_enabled_and_backend_defaults(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Missing enabled flag defaults to disabled (no health check attempted).
    monkeypatch.setitem(sys.modules, "clamd", None)
    monkeypatch.setattr(file_scanner, "settings", SimpleNamespace())
    await check_file_scanner_health()

    # Missing or blank backend defaults to clamd.
    _install_fake_clamd(monkeypatch, ping_fn=lambda: "PONG")
    monkeypatch.setattr(
        file_scanner,
        "settings",
        SimpleNamespace(event_file_scanner_enabled=True),
    )
    await check_file_scanner_health()

    monkeypatch.setattr(
        file_scanner,
        "settings",
        SimpleNamespace(
            event_file_scanner_enabled=True,
            event_file_scanner_backend="",
        ),
    )
    await check_file_scanner_health()
