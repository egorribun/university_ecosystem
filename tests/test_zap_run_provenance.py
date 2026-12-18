"""Offline current-run receipt contracts; these do not exercise ZAP or Docker."""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

from scripts.quality import zap_run_provenance

# A file this large can never be read or copied; only its metadata may be used.
_SPARSE_FILE_SIZE = 1 << 40
# Probe the filesystem at a size that is cheap even if it reserves every byte.
_SPARSE_PROBE_SIZE = 16 << 20
_FSCTL_SET_SPARSE = 0x900C4

IDENTITY = {
    "source_sha": "a" * 40,
    "run_id": "123",
    "run_attempt": "2",
    "image": "ghcr.io/zaproxy/zaproxy@sha256:" + "b" * 64,
    "rules_sha256": "c" * 64,
    "hook_sha256": "d" * 64,
}


TARGET = "https://stage.example.test"


def _allocated_bytes(path: Path) -> int:
    """Return the space the filesystem reserved for a file, not its length."""
    if sys.platform != "win32":
        return path.stat().st_blocks * 512
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.GetCompressedFileSizeW.argtypes = [
        wintypes.LPCWSTR,
        ctypes.POINTER(wintypes.DWORD),
    ]
    kernel32.GetCompressedFileSizeW.restype = wintypes.DWORD
    high = wintypes.DWORD()
    ctypes.set_last_error(0)
    low = kernel32.GetCompressedFileSizeW(str(path), ctypes.byref(high))
    if low == 0xFFFFFFFF and ctypes.get_last_error():
        raise ctypes.WinError(ctypes.get_last_error())
    return (high.value << 32) | low


def _extend_windows_sparse(descriptor: int, size: int) -> None:
    """Move the end of an open NTFS file to size without writing or reserving.

    The C runtime behind truncate() extends a file by writing zeros, so its cost
    and disk use grow with the length even for a sparse-flagged file. Flag the
    file sparse and move the end-of-file mark directly instead.
    """
    import ctypes
    import msvcrt
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.DeviceIoControl.argtypes = [
        wintypes.HANDLE,
        wintypes.DWORD,
        wintypes.LPVOID,
        wintypes.DWORD,
        wintypes.LPVOID,
        wintypes.DWORD,
        ctypes.POINTER(wintypes.DWORD),
        wintypes.LPVOID,
    ]
    kernel32.DeviceIoControl.restype = wintypes.BOOL
    kernel32.SetFilePointerEx.argtypes = [
        wintypes.HANDLE,
        ctypes.c_longlong,
        ctypes.POINTER(ctypes.c_longlong),
        wintypes.DWORD,
    ]
    kernel32.SetFilePointerEx.restype = wintypes.BOOL
    kernel32.SetEndOfFile.argtypes = [wintypes.HANDLE]
    kernel32.SetEndOfFile.restype = wintypes.BOOL
    handle = msvcrt.get_osfhandle(descriptor)
    returned = wintypes.DWORD()
    if not (
        kernel32.DeviceIoControl(
            handle,
            _FSCTL_SET_SPARSE,
            None,
            0,
            None,
            0,
            ctypes.byref(returned),
            None,
        )
        and kernel32.SetFilePointerEx(handle, size, None, 0)
        and kernel32.SetEndOfFile(handle)
    ):
        raise ctypes.WinError(ctypes.get_last_error())


def _extend_sparse(path: Path, size: int = _SPARSE_FILE_SIZE) -> None:
    """Grow a file to a huge apparent length without reserving that space.

    POSIX filesystems leave a hole when truncate() extends a file. On Windows,
    truncate() writes every new byte, so a 1 TiB length fills the volume; use a
    sparse-flagged end-of-file move there. Prove with a small flushed probe that
    reserved space does not follow the length before growing to the real size;
    otherwise fail without the large extension.
    """
    import os

    def grow(handle, length: int) -> None:
        if sys.platform == "win32":
            _extend_windows_sparse(handle.fileno(), length)
        else:
            handle.truncate(length)

    with path.open("r+b") as handle:
        grow(handle, _SPARSE_PROBE_SIZE)
        handle.flush()
        os.fsync(handle.fileno())
        reserved = _allocated_bytes(path)
        if reserved >= _SPARSE_PROBE_SIZE // 4:
            pytest.fail(
                f"filesystem reserved {reserved} bytes for a sparse probe;"
                f" refusing to extend the file to {size} bytes"
            )
        grow(handle, size)


def _start(tmp_path: Path):
    module = zap_run_provenance
    work = tmp_path / "run"
    nonce = module.start_run(work, IDENTITY)
    report = work / "scan" / "report_json.json"
    report.write_text(
        json.dumps(
            {
                "@version": "2.16.1",
                "site": [
                    {
                        "@name": TARGET,
                        "alerts": [{"pluginid": "10055", "riskcode": "2"}],
                    }
                ],
            }
        )
    )
    (work / "scan" / "origin-proof.json").write_text(
        json.dumps(
            {
                "schema_version": 1,
                "message_id": "1",
                "request_header": "GET https://stage.example.test/ HTTP/1.1\r\nHost: stage.example.test\r\n\r\n",
                "response_header": "HTTP/1.1 200 OK\r\n\r\n",
            }
        )
    )
    return module, work, nonce, report


@pytest.mark.parametrize("exit_code", [0, 1, 2])
def test_fresh_scan_receipt_accepts_documented_completed_exit_codes(
    tmp_path: Path, exit_code: int
) -> None:
    module, work, nonce, report = _start(tmp_path)
    receipt = module.finish_run(work, IDENTITY, nonce, exit_code, TARGET)
    payload = module.verify_run(work, IDENTITY, nonce, TARGET)
    assert payload == report.read_bytes()
    assert receipt["scanner_exit_code"] == exit_code
    assert receipt["run_nonce"] == nonce
    assert len(nonce) == 32
    assert not receipt.get("coverage_complete", False)


@pytest.mark.parametrize("exit_code", [3, 4, 124, -9, True])
def test_scanner_errors_do_not_create_success_receipt(
    tmp_path: Path, exit_code: int
) -> None:
    module, work, nonce, _ = _start(tmp_path)
    with pytest.raises(module.ScannerExitError) as raised:
        module.finish_run(work, IDENTITY, nonce, exit_code, TARGET)
    assert isinstance(raised.value, ValueError)
    # Only a plain bounded integer is kept; a bool is not an exit code.
    assert raised.value.exit_code == (None if exit_code is True else exit_code)
    assert raised.value.error_class is None
    assert not (work / "receipt.json").exists()


@pytest.mark.parametrize(
    ("log", "expected"),
    [
        (b"Total of 3 URLs\nERROR <class 'ValueError'>\n", "ValueError"),
        (
            b"ERROR <class 'KeyError'>\r\n"
            b"ERROR <class 'requests.exceptions.ReadTimeout'>\r\n",
            "requests.exceptions.ReadTimeout",
        ),
        (b"ERROR http://127.0.0.1:8080/private-path failed\n", None),
        (b"ERROR <class 'x y'>\n", None),
        (b"WARN <class 'ValueError'>\n", None),
        (b"", None),
    ],
)
def test_scanner_exit_reads_only_the_upstream_exception_class(
    tmp_path: Path, log: bytes, expected: str | None
) -> None:
    module, work, nonce, _ = _start(tmp_path)
    (work / "stdout.log").write_bytes(log)
    with pytest.raises(module.ScannerExitError) as raised:
        module.finish_run(work, IDENTITY, nonce, 3, TARGET)
    assert raised.value.exit_code == 3
    assert raised.value.error_class == expected


@pytest.mark.parametrize("exit_code", [256, -256, "3", None, 3.0])
def test_scanner_exit_error_keeps_only_bounded_values(exit_code: object) -> None:
    error = zap_run_provenance.ScannerExitError(exit_code, "not a class name!")
    assert str(error) == "ZAP scanner did not complete"
    assert error.exit_code is None
    assert error.error_class is None


def test_existing_workdir_is_never_reused(tmp_path: Path) -> None:
    module, work, _, _ = _start(tmp_path)
    with pytest.raises((ValueError, FileExistsError)):
        module.start_run(work, IDENTITY)


@pytest.mark.parametrize(
    "field", ["source_sha", "run_id", "run_attempt", "image", "rules_sha256", "nonce"]
)
def test_receipt_cannot_be_replayed_into_different_run(
    tmp_path: Path, field: str
) -> None:
    module, work, nonce, _ = _start(tmp_path)
    module.finish_run(work, IDENTITY, nonce, 0, TARGET)
    expected = dict(IDENTITY)
    if field == "nonce":
        nonce = "d" * 32
    elif field == "source_sha":
        expected[field] = "d" * 40
    elif field == "image":
        expected[field] = "ghcr.io/zaproxy/zaproxy@sha256:" + "d" * 64
    elif field == "rules_sha256":
        expected[field] = "d" * 64
    else:
        expected[field] = "999"
    with pytest.raises(ValueError):
        module.verify_run(work, expected, nonce, TARGET)


def test_changed_report_cannot_reuse_receipt(tmp_path: Path) -> None:
    module, work, nonce, report = _start(tmp_path)
    module.finish_run(work, IDENTITY, nonce, 0, TARGET)
    report.write_text(report.read_text() + "\n")
    with pytest.raises(ValueError):
        module.verify_run(work, IDENTITY, nonce, TARGET)


@pytest.mark.parametrize("target", ["context.json", "report_json.json", "receipt.json"])
def test_symlinked_evidence_is_rejected(tmp_path: Path, target: str) -> None:
    module, work, nonce, _ = _start(tmp_path)
    module.finish_run(work, IDENTITY, nonce, 0, TARGET)
    path = work / "scan" / target if target == "report_json.json" else work / target
    saved = tmp_path / "other"
    path.rename(saved)
    path.symlink_to(saved)
    with pytest.raises((ValueError, OSError)):
        module.verify_run(work, IDENTITY, nonce, TARGET)


@pytest.mark.parametrize(
    "field,value",
    [
        ("image", "ghcr.io/zaproxy/zaproxy:stable"),
        ("image", "attacker.invalid/zap@sha256:" + "b" * 64),
        ("source_sha", "main"),
        ("run_id", "0"),
        ("run_attempt", "-1"),
        ("rules_sha256", "bad"),
    ],
)
def test_invalid_identity_cannot_start(tmp_path: Path, field: str, value: str) -> None:
    module = zap_run_provenance
    identity = {**IDENTITY, field: value}
    with pytest.raises(ValueError):
        module.start_run(tmp_path / "run", identity)
    assert not (tmp_path / "run").exists()


def test_scan_directory_symlink_cannot_redirect_report(tmp_path: Path) -> None:
    module, work, nonce, _ = _start(tmp_path)
    scan = work / "scan"
    saved = tmp_path / "saved"
    scan.rename(saved)
    scan.symlink_to(saved, target_is_directory=True)
    with pytest.raises(ValueError):
        module.finish_run(work, IDENTITY, nonce, 0, TARGET)


def test_context_must_be_an_object(tmp_path: Path) -> None:
    module, work, nonce, _ = _start(tmp_path)
    (work / "context.json").write_text("[]")
    with pytest.raises(ValueError):
        module.finish_run(work, IDENTITY, nonce, 0, TARGET)


def test_work_directory_symlink_is_rejected(tmp_path: Path) -> None:
    module, work, nonce, _ = _start(tmp_path)
    alias = tmp_path / "alias"
    alias.symlink_to(work, target_is_directory=True)
    with pytest.raises(ValueError):
        module.finish_run(alias, IDENTITY, nonce, 0, TARGET)


def test_invalid_nonce_is_rejected(tmp_path: Path) -> None:
    module, work, _, _ = _start(tmp_path)
    with pytest.raises(ValueError):
        module.finish_run(work, IDENTITY, "invalid", 0, TARGET)


def test_backwards_clock_does_not_complete_scan(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    module, work, nonce, _ = _start(tmp_path)
    started = json.loads((work / "context.json").read_text())["started_ns"]
    monkeypatch.setattr(module.time, "time_ns", lambda: started - 1)
    with pytest.raises(ValueError):
        module.finish_run(work, IDENTITY, nonce, 0, TARGET)
    assert not (work / "receipt.json").exists()


@pytest.mark.parametrize(
    "field,value",
    [
        ("scanner_exit_code", 3),
        ("coverage_complete", True),
        ("finished_ns", 0),
        ("started_ns", True),
        ("schema_version", True),
    ],
)
def test_invalid_receipt_does_not_verify(
    tmp_path: Path, field: str, value: object
) -> None:
    module, work, nonce, _ = _start(tmp_path)
    receipt = module.finish_run(work, IDENTITY, nonce, 0, TARGET)
    receipt[field] = value
    (work / "receipt.json").write_text(json.dumps(receipt))
    with pytest.raises(ValueError):
        module.verify_run(work, IDENTITY, nonce, TARGET)


@pytest.mark.parametrize(
    "site",
    [
        {},
        {"@name": "https://other.test"},
        {"@name": "invalid"},
        {"@name": "http://stage.example.test"},
        {"@name": "https://stage.example.test:444"},
    ],
)
def test_receipt_rejects_report_without_target_site(tmp_path, site):
    module, work, nonce, _ = _start(tmp_path)
    source = work / "scan" / "report_json.json"
    value = json.loads(source.read_text())
    value["site"] = [{**site, "alerts": []}]
    source.write_text(json.dumps(value))
    with pytest.raises(ValueError, match="target site"):
        module.finish_run(work, IDENTITY, nonce, 0, TARGET)
    assert not (work / "receipt.json").exists()


@pytest.mark.parametrize(
    "name", [TARGET, "https://STAGE.example.test:443", "https://stage.example.test/"]
)
def test_clean_report_target_site_is_sufficient(tmp_path, name):
    module, work, nonce, report = _start(tmp_path)
    report.write_text(
        json.dumps(
            {
                "@version": "2.16.1",
                "site": [
                    {"@name": "https://other.test", "alerts": []},
                    {
                        "@name": name,
                        "@host": "stage.example.test",
                        "@port": "443",
                        "@ssl": "true",
                        "alerts": [],
                    },
                ],
            }
        )
    )
    module.finish_run(work, IDENTITY, nonce, 0, TARGET)
    assert module.verify_run(work, IDENTITY, nonce, TARGET) == report.read_bytes()


@pytest.mark.parametrize(
    ("log", "expected"),
    [
        (
            b"ERROR [Errno 5] Failed to connect to ZAP after 3600 seconds\n",
            "startup_wait_expired",
        ),
        (
            b"ERROR [Errno 5] Failed to connect to ZAP after 3600 seconds\r\n",
            "startup_wait_expired",
        ),
        (
            b"private_secret_sentinel\nERROR [Errno 5] Failed to connect to ZAP after 3600 seconds\n",
            "startup_wait_expired",
        ),
        (b"ERROR [Errno 5] Failed to connect to ZAP after 3600 seconds", "unknown"),
        (
            b"prefix ERROR [Errno 5] Failed to connect to ZAP after 3600 seconds\n",
            "unknown",
        ),
        (
            b"ERROR [Errno 5] Failed to connect to ZAP after 3600 seconds private_secret_sentinel\n",
            "unknown",
        ),
        (b"ERROR [Errno 5] Failed to connect to ZAP after 03600 seconds\n", "unknown"),
        (b"ERROR [Errno 5] Failed to connect to ZAP after 600 seconds\n", "unknown"),
        (b"ERROR [Errno 5] Failed to connect to ZAP after -3600 seconds\n", "unknown"),
        (
            b"ERROR [Errno 5] Failed to connect to ZAP after 3600 seconds\r\r\n",
            "unknown",
        ),
        (
            b"ERROR [Errno 5] Failed to connect to ZAP after 3600 seconds\x00\n",
            "unknown",
        ),
        (
            b"ERROR https://private_secret_sentinel.invalid/?token=private_secret_sentinel\n",
            "unknown",
        ),
        (b"Authorization: Bearer private_secret_sentinel\n", "unknown"),
        (b"ERROR <class 'private_secret_sentinel'>\n", "scanner_exception"),
        (b"ERROR <class 'ValueError'>\n", "scanner_exception"),
        (b"\xff\xfe\n", "unknown"),
        (b"", "unknown"),
    ],
)
def test_scanner_failure_reason_is_a_fixed_enum_from_complete_stdout_lines(
    tmp_path: Path, log: bytes, expected: str
) -> None:
    module, work, nonce, _ = _start(tmp_path)
    (work / "stdout.log").write_bytes(log)
    (work / "stderr.log").write_bytes(b"private_secret_sentinel\n")
    with pytest.raises(module.ScannerExitError) as raised:
        module.finish_run(work, IDENTITY, nonce, 3, TARGET)
    assert getattr(raised.value, "reason", None) == expected
    assert "private_secret_sentinel" not in str(raised.value)
    assert not (work / "receipt.json").exists()


@pytest.mark.parametrize("exit_code", [125, 137, -9, True, "3", 999])
def test_startup_marker_does_not_reclassify_other_exit_codes(tmp_path, exit_code):
    module, work, nonce, _ = _start(tmp_path)
    (work / "stdout.log").write_bytes(
        b"ERROR [Errno 5] Failed to connect to ZAP after 3600 seconds\n"
    )
    with pytest.raises(module.ScannerExitError) as raised:
        module.finish_run(work, IDENTITY, nonce, exit_code, TARGET)
    assert getattr(raised.value, "reason", None) == "unknown"
    assert not (work / "receipt.json").exists()


@pytest.mark.parametrize(
    "mode", ["missing", "directory", "symlink", "fifo", "unreadable", "stderr-only"]
)
def test_missing_or_unsafe_stdout_is_unknown_without_reading_stderr(
    tmp_path, monkeypatch, mode
):
    import os

    module, work, nonce, _ = _start(tmp_path)
    path = work / "stdout.log"
    marker = b"ERROR [Errno 5] Failed to connect to ZAP after 3600 seconds\n"
    (work / "stderr.log").write_bytes(marker + b"private_secret_sentinel\n")
    if mode == "directory":
        path.mkdir()
    elif mode == "symlink":
        path.symlink_to(work / "stderr.log")
    elif mode == "fifo":
        os.mkfifo(path)
    elif mode == "unreadable":
        path.write_bytes(marker)
        original = os.open

        def denied(source, *args, **kwargs):
            if source == path:
                raise PermissionError("private_secret_sentinel")
            return original(source, *args, **kwargs)

        monkeypatch.setattr(os, "open", denied)
    with pytest.raises(module.ScannerExitError) as raised:
        module.finish_run(work, IDENTITY, nonce, 3, TARGET)
    assert getattr(raised.value, "reason", None) == "unknown"
    assert not (work / "receipt.json").exists()


@pytest.mark.parametrize("mode", ["outside-tail", "cut-line", "complete-line"])
def test_startup_marker_requires_a_complete_line_within_bounded_tail(tmp_path, mode):
    module, work, nonce, _ = _start(tmp_path)
    marker = b"ERROR [Errno 5] Failed to connect to ZAP after 3600 seconds\n"
    if mode == "outside-tail":
        payload = marker + b"x" * 65536
        expected = "unknown"
    elif mode == "cut-line":
        payload = b"private_secret_sentinel" + marker + b"x" * (65536 - len(marker))
        expected = "unknown"
    else:
        payload = b"x" * 70000 + b"\n" + marker
        expected = "startup_wait_expired"
    (work / "stdout.log").write_bytes(payload)
    with pytest.raises(module.ScannerExitError) as raised:
        module.finish_run(work, IDENTITY, nonce, 3, TARGET)
    assert getattr(raised.value, "reason", None) == expected


@pytest.mark.parametrize(
    "log",
    [
        b"ERROR <class 'bad class'>\n",
        b"ERROR <class 'private_secret_sentinel'>",
        b"ERROR <class 'private_secret_sentinel'> suffix\n",
        b"ERROR [Errno 5] Failed to connect to ZAP after 3600 seconds\nERROR unrecognized private_secret_sentinel\n",
        b"ERROR <class 'ValueError'>\nERROR <class 'bad class'>\n",
    ],
)
def test_malformed_or_later_unmatched_error_marker_is_unknown(tmp_path, log):
    module, work, nonce, _ = _start(tmp_path)
    (work / "stdout.log").write_bytes(log)
    with pytest.raises(module.ScannerExitError) as raised:
        module.finish_run(work, IDENTITY, nonce, 3, TARGET)
    assert getattr(raised.value, "reason", None) == "unknown"


@pytest.mark.parametrize(
    "reason",
    [
        "private_secret_sentinel",
        "http://private_secret_sentinel.invalid",
        None,
        True,
        3,
        [],
        {},
    ],
)
def test_untrusted_exception_reason_is_normalized_to_unknown(reason):
    error = zap_run_provenance.ScannerExitError(3, reason=reason)
    assert error.reason == "unknown"
    assert "private_secret_sentinel" not in str(error)


@pytest.mark.parametrize(
    "log",
    [
        b"ERROR [Errno 5] Failed to connect to ZAP after 3600 seconds\nERROR partial",
        b"ERROR <class 'ValueError'>\r\r\n",
    ],
)
def test_incomplete_final_output_and_malformed_class_ending_are_unknown(tmp_path, log):
    module, work, nonce, _ = _start(tmp_path)
    (work / "stdout.log").write_bytes(log)
    with pytest.raises(module.ScannerExitError) as raised:
        module.finish_run(work, IDENTITY, nonce, 3, TARGET)
    assert raised.value.reason == "unknown"


@pytest.mark.parametrize(
    "kind", ["missing", "empty", "present", "sparse", "hostile-name"]
)
def test_failed_scan_projects_engine_metadata_without_reading_content(
    tmp_path, monkeypatch, kind
):
    import os

    module, work, nonce, _ = _start(tmp_path)
    path = work / "scan" / "zap.out"
    if kind == "hostile-name":
        (path.parent / "zap.out-private_secret_sentinel").write_bytes(
            b"private_secret_sentinel"
        )
    elif kind != "missing":
        path.write_bytes(
            b"" if kind == "empty" else b"\xffAuthorization: private_secret_sentinel\n"
        )
        if kind == "sparse":
            _extend_sparse(path)
    original = os.open

    def no_engine_open(source, *args, **kwargs):
        assert str(source) not in {"zap.out", str(path)}, (
            "engine content must not be opened"
        )
        return original(source, *args, **kwargs)

    monkeypatch.setattr(os, "open", no_engine_open)
    with pytest.raises(module.ScannerExitError) as raised:
        module.finish_run(work, IDENTITY, nonce, 3, TARGET)
    expected = {
        "missing": "unavailable",
        "hostile-name": "unavailable",
        "empty": "empty",
    }.get(kind, "present")
    assert raised.value.engine_output == expected
    assert raised.value.reason == "unknown"
    assert "private_secret_sentinel" not in str(raised.value)
    assert not (work / "receipt.json").exists()


@pytest.mark.parametrize(
    "kind",
    [
        "symlink",
        "directory",
        "fifo",
        "socket",
        "device",
        "hardlink",
        "unreadable",
        "foreign-owner",
        "writable",
    ],
)
def test_engine_metadata_rejects_unsafe_files(tmp_path, monkeypatch, kind):
    import os
    import stat
    from types import SimpleNamespace

    module, work, nonce, _ = _start(tmp_path)
    path = work / "scan" / "zap.out"
    if kind == "symlink":
        path.symlink_to("/dev/null")
    elif kind == "directory":
        path.mkdir()
    elif kind == "fifo":
        os.mkfifo(path)
    else:
        path.write_bytes(b"private_secret_sentinel")
        if kind == "hardlink":
            os.link(path, path.with_name("private_secret_sentinel"))
        elif kind == "unreadable":
            path.chmod(0)
        elif kind == "writable":
            path.chmod(0o666)
        elif kind in {"foreign-owner", "socket", "device"}:
            # The sandbox disallows socket creation. Exercise the exact stat
            # result without creating a socket/device or opening file contents.
            original = os.stat

            def unsafe(source, *args, **kwargs):
                info = original(source, *args, **kwargs)
                if source == "zap.out":
                    mode = {"socket": stat.S_IFSOCK, "device": stat.S_IFCHR}.get(
                        kind, stat.S_IFREG
                    ) | 0o644
                    return SimpleNamespace(
                        st_mode=mode,
                        st_uid=os.getuid() + (kind == "foreign-owner"),
                        st_nlink=info.st_nlink,
                        st_size=info.st_size,
                    )
                return info

            monkeypatch.setattr(os, "stat", unsafe)
    with pytest.raises(module.ScannerExitError) as raised:
        module.finish_run(work, IDENTITY, nonce, 3, TARGET)
    assert raised.value.engine_output == "unavailable"
    assert not (work / "receipt.json").exists()


@pytest.mark.parametrize("component", ["ancestor", "work", "scan"])
def test_engine_metadata_never_traverses_symlink_directories(tmp_path, component):
    module, work, _, _ = _start(tmp_path)
    (work / "scan" / "zap.out").write_bytes(b"private_secret_sentinel")
    if component == "ancestor":
        alias = tmp_path / "private_secret_sentinel"
        alias.symlink_to(tmp_path, target_is_directory=True)
        work = alias / "run"
    else:
        path = work if component == "work" else work / "scan"
        saved = path.with_name(path.name + "-saved")
        path.rename(saved)
        path.symlink_to(saved, target_is_directory=True)
    assert module._engine_output(work) == "unavailable"


@pytest.mark.parametrize("component", ["work", "scan"])
@pytest.mark.parametrize("kind", ["foreign-owner", "writable"])
def test_engine_metadata_requires_owned_private_directories(
    tmp_path, monkeypatch, component, kind
):
    import os
    from types import SimpleNamespace

    module, work, _, _ = _start(tmp_path)
    path = work if component == "work" else work / "scan"
    (work / "scan" / "zap.out").write_bytes(b"private_secret_sentinel")
    if kind == "writable":
        path.chmod(0o777)
    else:
        inode = path.stat().st_ino
        original = os.fstat

        def foreign(fd):
            info = original(fd)
            if info.st_ino == inode:
                return SimpleNamespace(st_mode=info.st_mode, st_uid=os.getuid() + 1)
            return info

        monkeypatch.setattr(os, "fstat", foreign)
    assert module._engine_output(work) == "unavailable"


@pytest.mark.parametrize("operation", ["open", "fstat", "stat"])
def test_engine_metadata_errors_are_private_and_close_descriptors(
    tmp_path, monkeypatch, operation
):
    import os

    module, work, _, _ = _start(tmp_path)
    before = len(list(Path("/proc/self/fd").iterdir()))
    original = getattr(os, operation)

    def denied(*args, **kwargs):
        raise PermissionError("private_secret_sentinel")

    monkeypatch.setattr(os, operation, denied)
    assert module._engine_output(work) == "unavailable"
    monkeypatch.setattr(os, operation, original)
    assert len(list(Path("/proc/self/fd").iterdir())) == before


@pytest.mark.parametrize("exit_code", [0, 1, 2])
def test_completed_scan_never_observes_engine_output(tmp_path, monkeypatch, exit_code):
    module, work, nonce, _ = _start(tmp_path)

    def forbidden(*args):
        pytest.fail("successful scanner exits must not inspect engine output")

    monkeypatch.setattr(module, "_engine_output", forbidden)
    assert (
        module.finish_run(work, IDENTITY, nonce, exit_code, TARGET)["scanner_exit_code"]
        == exit_code
    )


@pytest.mark.parametrize(
    "value",
    ["present", "empty", "unavailable", "private_secret_sentinel", True, None, [], {}],
)
def test_engine_output_public_enum_is_strict(value):
    error = zap_run_provenance.ScannerExitError(3, engine_output=value)
    assert error.engine_output == (
        value if type(value) is str and value in {"present", "empty"} else "unavailable"
    )


@pytest.mark.parametrize(
    "path", [Path("/") / Path(*(["x"] * 128)), Path("/private_secret_sentinel/../run")]
)
def test_engine_metadata_rejects_unbounded_or_parent_traversal_paths(path, monkeypatch):
    import os

    def forbidden(*args, **kwargs):
        pytest.fail("invalid directory traversal must not start")

    monkeypatch.setattr(os, "open", forbidden)
    assert zap_run_provenance._engine_output(path) == "unavailable"


def test_hostile_work_directory_name_does_not_become_diagnostic(tmp_path):
    hostile = tmp_path / "private_secret_sentinel\nERROR fake"
    hostile.mkdir()
    module, work, nonce, _ = _start(hostile)
    (work / "scan" / "zap.out").write_bytes(b"private_secret_sentinel")
    with pytest.raises(module.ScannerExitError) as raised:
        module.finish_run(work, IDENTITY, nonce, 3, TARGET)
    assert raised.value.engine_output == "present"
    assert "private_secret_sentinel" not in str(raised.value)


def test_engine_metadata_cwd_failure_is_unavailable(tmp_path, monkeypatch):
    def unavailable(path):
        raise OSError("private_secret_sentinel")

    monkeypatch.setattr(Path, "absolute", unavailable)
    assert zap_run_provenance._engine_output(Path("run")) == "unavailable"
