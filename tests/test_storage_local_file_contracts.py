"""What the filesystem backend writes, serves, lists and refuses on disk."""

from __future__ import annotations

import asyncio
import base64
import json
import os
import stat
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from app.services import storage
from app.services.storage import (
    StaticFSStorage,
    UnsafeQuarantineInventoryKey,
    get_storage_backend,
)
from tests.helpers.log_events import captured_log_events

ORIGIN = "http://localhost:8000"
BAD_CURSOR = "Invalid quarantine inventory cursor"


def _local(base: Path, base_url: str = "/static") -> StaticFSStorage:
    return StaticFSStorage(base, base_url=base_url, static_origin=ORIGIN)


def _cursor(payload: object) -> str:
    raw = json.dumps(payload, separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def _quarantine(base: Path, *names: str) -> None:
    (base / "quarantine").mkdir(exist_ok=True)
    for name in names:
        (base / "quarantine" / name).write_bytes(b"x")


async def _keys(backend: StaticFSStorage, cursor: str | None = None) -> list[str]:
    page = await backend.list_quarantine_page(cursor, limit=1000)
    return [item.key for item in page.objects]


class _Entry:
    """A directory entry that the host cannot create: a link or a device."""

    def __init__(self, name: str, *, link: bool) -> None:
        self.name = name
        self.link = link

    def is_symlink(self) -> bool:
        return self.link

    def is_dir(self, *, follow_symlinks: bool = True) -> bool:
        return False

    def is_file(self, *, follow_symlinks: bool = True) -> bool:
        return self.link and bool(follow_symlinks)

    def stat(self, *, follow_symlinks: bool = True) -> Any:
        return SimpleNamespace(st_mtime=0.0)


def _also_scan(monkeypatch: pytest.MonkeyPatch, extra: _Entry) -> None:
    real = os.scandir

    @contextmanager
    def scandir(path: Any) -> Iterator[list[Any]]:
        with real(path) as entries:
            yield [extra, *entries]

    monkeypatch.setattr(storage.os, "scandir", scandir)


def test_default_public_prefix_is_static(tmp_path: Path) -> None:
    assert StaticFSStorage(tmp_path).base_url == "/static"


@pytest.mark.parametrize("name", ["filesystem", " LOCAL "])
def test_local_backend_names_select_the_filesystem(name: str, tmp_path: Path) -> None:
    backend = get_storage_backend(
        SimpleNamespace(
            storage_backend=name,
            static_dir_path=tmp_path,
            storage_static_base_url="/files",
            storage_static_origin=ORIGIN,
        )
    )

    assert isinstance(backend, StaticFSStorage)
    assert backend.base_url == "/files"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("base_url", "url", "canonical"),
    [
        ("/", "/a.txt", "http://localhost:8000/a.txt"),
        ("/BOX/", "/BOX/a.txt", "http://localhost:8000/BOX/a.txt"),
        ("/XfilesX", "/XfilesX/a.txt", "http://localhost:8000/XfilesX/a.txt"),
        (
            "http://cdn.example.com/s",
            "http://cdn.example.com/s/a.txt",
            "http://cdn.example.com/s/a.txt",
        ),
        (
            "HTTPS://cdn.example.com/s",
            "HTTPS://cdn.example.com/s/a.txt",
            "https://cdn.example.com/s/a.txt",
        ),
    ],
)
async def test_saved_and_private_addresses_follow_the_public_prefix(
    base_url: str, url: str, canonical: str, tmp_path: Path
) -> None:
    backend = _local(tmp_path, base_url)

    assert await backend.save_file("a.txt", b"data") == url
    assert backend.canonical_file_url("a.txt") == canonical
    assert await backend.read_file(canonical) == b"data"


@pytest.mark.parametrize(
    "base_url",
    [
        "/a b",
        "/a\x01b",
        "/a\x7fb",
        "/a\\b",
        "/a?b",
        "/a#b",
        "//cdn.example.com",
        "ftp:files",
        "https://user@cdn.example.com/s",
    ],
)
def test_unsafe_public_prefix_cannot_name_a_private_file(
    base_url: str, tmp_path: Path
) -> None:
    with pytest.raises(ValueError) as error:
        _local(tmp_path, base_url).canonical_file_url("a.txt")

    assert str(error.value) == "Static base URL cannot identify a private attachment"


def test_private_address_keeps_upper_case_keys(tmp_path: Path) -> None:
    url = _local(tmp_path).canonical_file_url("Dir/A-1_b.PDF")

    assert url == "http://localhost:8000/static/Dir/A-1_b.PDF"


def test_private_address_refuses_url_characters_in_the_key(tmp_path: Path) -> None:
    with pytest.raises(ValueError) as error:
        _local(tmp_path).canonical_file_url("a b.txt")

    assert str(error.value) == (
        "Canonical attachment key contains unsafe URL characters"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("path", "message"),
    [
        (" / ", "Relative path must not be empty"),
        ("a\\b", "Relative path contains invalid characters"),
        ("a\x00b", "Relative path contains invalid characters"),
        ("../a", "Relative path must not escape base directory"),
        (".", "Relative path must not escape base directory"),
    ],
)
async def test_unsafe_paths_are_refused_and_nothing_is_written(
    path: str, message: str, tmp_path: Path
) -> None:
    with pytest.raises(ValueError) as error:
        await _local(tmp_path).save_file(path, b"data")

    assert str(error.value) == message
    assert list(tmp_path.iterdir()) == []


@pytest.mark.asyncio
async def test_outer_letters_of_a_file_name_are_kept(tmp_path: Path) -> None:
    backend = _local(tmp_path)

    assert await backend.save_file("/XaX", b"data") == "/static/XaX"
    assert await backend.read_file("/static/XaX") == b"data"
    await backend.delete_file("/static/XaX")
    assert list(tmp_path.iterdir()) == []


@pytest.mark.asyncio
async def test_path_that_resolves_outside_the_base_directory_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    real = Path.resolve

    def resolve(path: Path, strict: bool = False) -> Path:
        # A mount point below the base directory that leads somewhere else.
        if path.name == "a.txt":
            return real(tmp_path / "elsewhere")
        return real(path, strict=strict)

    monkeypatch.setattr(Path, "resolve", resolve)

    with pytest.raises(ValueError) as error:
        await _local(tmp_path / "base").save_file("a.txt", b"data")

    assert str(error.value) == "Resolved path escapes base directory"
    assert list(tmp_path.iterdir()) == []


@pytest.mark.asyncio
async def test_upper_case_scheme_is_a_foreign_address(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(Path, "exists", lambda _path, **_kwargs: True)

    assert await _local(tmp_path).exists("HTTP://other/a") is False


@pytest.mark.asyncio
async def test_missing_file_is_named_in_the_refusal(tmp_path: Path) -> None:
    backend = _local(tmp_path)

    for address in ("gone.txt", "https://other.example.com/a.txt"):
        with pytest.raises(FileNotFoundError) as error:
            await backend.read_file(address)
        assert str(error.value) == f"File not found: {address}"


@pytest.mark.asyncio
async def test_empty_address_is_refused_as_a_path(tmp_path: Path) -> None:
    backend = _local(tmp_path)

    with pytest.raises(ValueError, match=r"^Relative path must not be empty$"):
        await backend.read_file("")
    with pytest.raises(ValueError, match=r"^Relative path must not be empty$"):
        await backend.exists("")


@pytest.mark.asyncio
async def test_successful_cancellable_save_leaves_no_loop_error(
    tmp_path: Path,
) -> None:
    loop = asyncio.get_running_loop()
    problems: list[dict[str, Any]] = []
    previous = loop.get_exception_handler()
    loop.set_exception_handler(lambda _loop, context: problems.append(context))
    try:
        url = await _local(tmp_path).save_file_cancellable("a.bin", b"data")
        await asyncio.sleep(0)
    finally:
        loop.set_exception_handler(previous)

    assert url == "/static/a.bin"
    assert problems == []


@pytest.mark.asyncio
async def test_taken_name_fails_the_upload_and_keeps_the_old_file(
    tmp_path: Path,
) -> None:
    (tmp_path / "a.bin").write_bytes(b"old")

    with pytest.raises(FileExistsError):
        await asyncio.wait_for(
            _local(tmp_path).save_file_cancellable("a.bin", b"new"), timeout=5
        )

    assert (tmp_path / "a.bin").read_bytes() == b"old"


@pytest.mark.asyncio
async def test_stopped_executor_fails_the_upload_with_its_reason(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    loop = asyncio.get_running_loop()

    def stopped(*_: object) -> asyncio.Future[None]:
        future: asyncio.Future[None] = loop.create_future()
        future.cancel()
        return future

    monkeypatch.setattr(loop, "run_in_executor", stopped)

    with pytest.raises(RuntimeError) as error:
        await asyncio.wait_for(
            _local(tmp_path).save_file_cancellable("a.bin", b"data"), timeout=5
        )

    assert str(error.value) == "Static write executor stopped before the upload started"


@pytest.mark.asyncio
async def test_failed_removal_of_a_partial_upload_is_reported(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    class _Unwritable:
        def __enter__(self) -> _Unwritable:
            return self

        def __exit__(self, *_: object) -> None:
            return None

        def write(self, _data: bytes) -> None:
            raise OSError("disk full")

    def refuse_removal(_path: Path) -> None:
        raise RuntimeError("busy")

    monkeypatch.setattr(Path, "open", lambda *_args, **_kwargs: _Unwritable())
    monkeypatch.setattr(Path, "unlink", refuse_removal)

    with captured_log_events(storage) as events:
        with pytest.raises(OSError, match="disk full"):
            await asyncio.wait_for(
                _local(tmp_path).save_file_cancellable("a.bin", b"data"), timeout=5
            )

    assert events == [{"event": "static_write_cleanup_failed", "log_level": "warning"}]


@pytest.mark.asyncio
async def test_quarantine_cursor_is_compact_url_safe_text(tmp_path: Path) -> None:
    _quarantine(tmp_path, "a", "b")

    page = await _local(tmp_path).list_quarantine_page(None, limit=1)

    state = b'{"version":2,"stack":[["quarantine","a"]]}'
    expected = base64.urlsafe_b64encode(state).decode().rstrip("=")
    assert page.next_cursor == expected


@pytest.mark.asyncio
async def test_padded_cursor_text_is_emitted_without_padding(tmp_path: Path) -> None:
    _quarantine(tmp_path, "ab", "b")
    backend = _local(tmp_path)

    first = await backend.list_quarantine_page(None, limit=1)

    assert first.next_cursor is not None
    assert not first.next_cursor.endswith("=")
    assert await _keys(backend, first.next_cursor) == ["quarantine/b"]


@pytest.mark.asyncio
async def test_cursor_uses_the_url_safe_alphabet(tmp_path: Path) -> None:
    _quarantine(tmp_path, "~~~~~~", "~~~~~~~")
    backend = _local(tmp_path)

    first = await backend.list_quarantine_page(None, limit=1)

    assert first.next_cursor is not None
    assert "-" in first.next_cursor
    assert await _keys(backend, first.next_cursor) == ["quarantine/~~~~~~~"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "cursor",
    [
        "é",
        "bm90IGpzb24",
        _cursor({"version": 2, "stack": [["quarantine", None]]}) + "!!!!",
        _cursor([]),
        _cursor({"stack": []}),
        _cursor({"version": True, "stack": [["quarantine", None]]}),
        _cursor({"version": 3, "stack": [["quarantine", None]]}),
        _cursor({"version": 2, "stack": "quarantine"}),
        _cursor({"version": 2, "stack": []}),
        _cursor({"version": 2, "stack": ["qq"]}),
        _cursor({"version": 2, "stack": [["quarantine", None, 1]]}),
        _cursor({"version": 2, "stack": [[1, None]]}),
        _cursor({"version": 2, "stack": [["quarantine/", None]]}),
        _cursor({"version": 2, "stack": [["other", None]]}),
        _cursor({"version": 2, "stack": [["quarantine", 5]]}),
        _cursor({"version": 2, "stack": [["quarantine", "a/b"]]}),
        _cursor({"version": 2, "stack": [["quarantine", "a\x1f"]]}),
        _cursor({"version": 1, "stack": [["quarantine", True]]}),
        _cursor({"version": 1, "stack": [["quarantine", "0"]]}),
        _cursor({"version": 1, "stack": [["quarantine", -1]]}),
        _cursor({"version": 1, "stack": [["quarantine", 0], ["quarantine", -1]]}),
    ],
)
async def test_forged_quarantine_cursor_is_refused(cursor: str, tmp_path: Path) -> None:
    _quarantine(tmp_path, "a")

    with pytest.raises(ValueError) as error:
        await _local(tmp_path).list_quarantine_page(cursor, limit=1)

    assert str(error.value) == BAD_CURSOR


@pytest.mark.asyncio
async def test_old_cursor_restarts_the_walk(tmp_path: Path) -> None:
    _quarantine(tmp_path, "a", "b")
    cursor = _cursor({"version": 1, "stack": [["quarantine", 0]]})

    assert await _keys(_local(tmp_path), cursor) == ["quarantine/a", "quarantine/b"]


@pytest.mark.asyncio
async def test_cursor_resumes_inside_a_subdirectory(tmp_path: Path) -> None:
    _quarantine(tmp_path)
    (tmp_path / "quarantine" / "sub").mkdir()
    for name in ("a", "b"):
        (tmp_path / "quarantine" / "sub" / name).write_bytes(b"x")
    backend = _local(tmp_path)

    first = await backend.list_quarantine_page(None, limit=1)

    assert [item.key for item in first.objects] == ["quarantine/sub/a"]
    assert await _keys(backend, first.next_cursor) == ["quarantine/sub/b"]


@pytest.mark.asyncio
async def test_quarantine_times_are_utc_and_the_largest_page_is_allowed(
    tmp_path: Path,
) -> None:
    _quarantine(tmp_path, "a")
    stamp = datetime(2030, 1, 1, 12, 0, tzinfo=UTC)
    os.utime(tmp_path / "quarantine" / "a", (stamp.timestamp(), stamp.timestamp()))

    page = await _local(tmp_path).list_quarantine_page(None, limit=1000)

    assert [item.last_modified for item in page.objects] == [stamp]


@pytest.mark.asyncio
async def test_one_page_scans_a_bounded_number_of_entries(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(storage, "_QUARANTINE_SCAN_STEPS_MAX", 2)
    _quarantine(tmp_path, "a", "b", "c")
    backend = _local(tmp_path)

    first = await backend.list_quarantine_page(None, limit=10)

    assert [item.key for item in first.objects] == ["quarantine/a", "quarantine/b"]
    assert await _keys(backend, first.next_cursor) == ["quarantine/c"]


@pytest.mark.asyncio
@pytest.mark.parametrize("link", [True, False])
async def test_links_and_devices_are_passed_over(
    link: bool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _quarantine(tmp_path, "b")
    _also_scan(monkeypatch, _Entry("a", link=link))

    assert await _keys(_local(tmp_path)) == ["quarantine/b"]


@pytest.mark.asyncio
async def test_entry_that_turns_into_a_link_before_reading_is_passed_over(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _quarantine(tmp_path, "a", "b")
    real = os.stat
    swapped = os.fspath((tmp_path / "quarantine" / "a").resolve())

    def stat_after_swap(path: Any, *args: Any, **kwargs: Any) -> Any:
        found = real(path, *args, **kwargs)
        named = isinstance(path, str | os.PathLike) and os.fspath(path) == swapped
        if named and not kwargs.get("follow_symlinks", True):
            return os.stat_result((stat.S_IFLNK, *found[1:10]))
        return found

    monkeypatch.setattr(os, "stat", stat_after_swap)

    assert await _keys(_local(tmp_path)) == ["quarantine/b"]


@pytest.mark.asyncio
async def test_prefix_listing_does_not_follow_links(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "docs").mkdir()
    _also_scan(monkeypatch, _Entry("link", link=True))

    assert await _local(tmp_path).list_objects("docs/", limit=5) == []


@pytest.mark.asyncio
async def test_listing_accepts_short_and_dotted_names(tmp_path: Path) -> None:
    for folder in ("a/b", "a/..b"):
        (tmp_path / folder).mkdir(parents=True)
        (tmp_path / folder / "f").write_bytes(b"x")
        listed = await _local(tmp_path).list_objects(f"{folder}/", limit=5)
        assert [item.key for item in listed] == [f"{folder}/f"]


@pytest.mark.asyncio
@pytest.mark.parametrize("prefix", ["a/./b/", "a\\b/"])
async def test_listing_refuses_dot_segments_and_backslashes(
    prefix: str, tmp_path: Path
) -> None:
    with pytest.raises(ValueError) as error:
        await _local(tmp_path).list_objects(prefix, limit=1)

    assert (
        str(error.value) == "Listing prefix must be plain path segments ending in '/'"
    )


@pytest.mark.asyncio
async def test_quarantine_refusals_name_their_reason(tmp_path: Path) -> None:
    backend = _local(tmp_path)

    with pytest.raises(ValueError) as key_error:
        await backend.delete_quarantine_key("docs/a")
    (tmp_path / "quarantine").write_bytes(b"x")
    with pytest.raises(RuntimeError) as root_error:
        await backend.list_quarantine_page(None, limit=1)

    assert str(key_error.value) == "Quarantine key must use the quarantine prefix"
    assert str(root_error.value) == "Quarantine root is not a directory"


@pytest.mark.asyncio
async def test_oversized_directory_stops_the_walk_with_its_reason(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(storage, "_QUARANTINE_DIRECTORY_ENTRIES_MAX", 1)
    _quarantine(tmp_path, "a", "b")

    with pytest.raises(RuntimeError) as error:
        await _local(tmp_path).list_quarantine_page(None, limit=1)

    assert str(error.value) == "Quarantine directory exceeds the inventory bound"


@pytest.mark.asyncio
async def test_unmanageable_file_name_stops_the_walk_with_its_reason(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _quarantine(tmp_path)
    _also_scan(monkeypatch, _Entry("a\x01", link=False))

    with pytest.raises(UnsafeQuarantineInventoryKey) as error:
        await _local(tmp_path).list_quarantine_page(None, limit=1)

    assert str(error.value) == "Filesystem returned an invalid quarantine object key"
    monkeypatch.undo()
    _also_scan(monkeypatch, _Entry("..", link=False))
    with pytest.raises(UnsafeQuarantineInventoryKey) as parent_error:
        await _local(tmp_path).list_quarantine_page(None, limit=1)
    assert str(parent_error.value) == str(error.value)
