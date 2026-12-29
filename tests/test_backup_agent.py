"""Behaviour of the Compose ``backup-agent`` (``scripts/backup_agent.py``).

The object stores are in-memory S3 stand-ins with the calls the agent makes, so no
container or network is used. The live Compose proof covers the real stores.
"""

from __future__ import annotations

import asyncio
import errno
import hashlib
import json
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import pytest
from botocore.exceptions import ClientError, ReadTimeoutError
from prometheus_client import CollectorRegistry, generate_latest

from scripts import backup_agent as agent
from scripts.backup_db import BackupArtifactError, _require_empty_restore_bucket

DATABASES = ("university", "spicedb", "temporal", "temporal_visibility")
STAMP = "20261222T020000Z"


def _etag(data: bytes) -> str:
    # S3 entity tags are MD5 based; this is a cache key here, not a security check.
    return f'"{hashlib.md5(data, usedforsecurity=False).hexdigest()}"'


class FakeBody:
    def __init__(self, data: bytes) -> None:
        self._data = data
        self._offset = 0

    async def read(self, size: int = -1) -> bytes:
        end = len(self._data) if size < 0 else self._offset + size
        chunk = self._data[self._offset : end]
        self._offset += len(chunk)
        return chunk

    def close(self) -> None:
        self._offset = len(self._data)


class FakeStore:
    """One bucket: key -> (data, headers)."""

    def __init__(self) -> None:
        self.objects: dict[str, tuple[bytes, dict[str, str]]] = {}
        self.versions: list[dict[str, Any]] = []
        self.delete_markers: list[dict[str, Any]] = []
        self.multipart_uploads: list[dict[str, Any]] = []
        self.reads: list[str] = []
        self.writes: list[str] = []
        self.vanishing: set[str] = set()
        self.corrupt_reads = False
        self.refuses_delete = False
        # A read of a gated key waits until its event is set; ``held`` tells when.
        self.gates: dict[str, asyncio.Event] = {}
        self.held: asyncio.Event | None = None

    def put(self, key: str, data: bytes, **headers: str) -> None:
        self.objects[key] = (data, headers)

    async def list_objects_v2(self, **request: Any) -> dict[str, Any]:
        prefix = request.get("Prefix", "")
        keys = sorted(key for key in self.objects if key.startswith(prefix))
        start = int(request.get("ContinuationToken", "0"))
        page = keys[start : start + 2]
        truncated = start + 2 < len(keys)
        result: dict[str, Any] = {
            "KeyCount": len(page),
            "IsTruncated": truncated,
            "Contents": [
                {
                    "Key": key,
                    "Size": len(self.objects[key][0]),
                    "ETag": _etag(self.objects[key][0]),
                }
                for key in page
            ],
        }
        if truncated:
            result["NextContinuationToken"] = str(start + 2)
        return result

    async def list_object_versions(self, **request: Any) -> dict[str, Any]:
        return {
            "Versions": list(self.versions),
            "DeleteMarkers": list(self.delete_markers),
            "IsTruncated": False,
        }

    async def list_multipart_uploads(self, **request: Any) -> dict[str, Any]:
        return {
            "Uploads": list(self.multipart_uploads),
            "IsTruncated": False,
        }

    async def get_object(self, **request: Any) -> dict[str, Any]:
        key = request["Key"]
        self.reads.append(key)
        if (gate := self.gates.pop(key, None)) is not None:
            assert self.held is not None
            self.held.set()
            await gate.wait()
        if key in self.vanishing or key not in self.objects:
            raise ClientError({"Error": {"Code": "NoSuchKey"}}, "GetObject")
        data, headers = self.objects[key]
        if self.corrupt_reads:
            data = data[:-1] + bytes([data[-1] ^ 1])
        return {
            "Body": FakeBody(data),
            "ContentLength": len(data),
            "ETag": _etag(data),
            **headers,
        }

    async def put_object(self, **request: Any) -> dict[str, Any]:
        key = request["Key"]
        if request.get("IfNoneMatch") == "*" and key in self.objects:
            raise ClientError({"Error": {"Code": "PreconditionFailed"}}, "PutObject")
        headers = {
            name: request[name]
            for name in ("ContentType", "CacheControl", "ContentDisposition")
            if name in request
        }
        self.writes.append(key)
        self.put(key, request["Body"], **headers)
        return {"ETag": _etag(request["Body"])}

    async def delete_object(self, **request: Any) -> None:
        if self.refuses_delete:
            raise ClientError({"Error": {"Code": "AccessDenied"}}, "DeleteObject")
        self.objects.pop(request["Key"], None)


class Stack:
    """A dump directory, a files backup directory, a source and an off-host store."""

    def __init__(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        self.dumps = tmp_path / "backups"
        self.files = tmp_path / "file-backups"
        self.dumps.mkdir()
        self.files.mkdir()
        self.source = FakeStore()
        self.remote = FakeStore()
        key = tmp_path / "key"
        key.write_text("synthetic\n", encoding="utf-8")
        self.environment = {
            "PGDATABASE": "university",
            "DB_BACKUP_DIR": str(self.dumps),
            "FILE_BACKUP_DIR": str(self.files),
            "STORAGE_S3_ACCESS_KEY_ID_FILE": str(key),
            "STORAGE_S3_SECRET_ACCESS_KEY_FILE": str(key),
        }
        self.offhost_environment = {
            "BACKUP_OFFHOST_ENDPOINT_URL": "https://objects.example.test",
            "BACKUP_OFFHOST_BUCKET": "offhost",
            "BACKUP_OFFHOST_ACCESS_KEY_ID_FILE": str(key),
            "BACKUP_OFFHOST_SECRET_ACCESS_KEY_FILE": str(key),
        }

        @asynccontextmanager
        async def source_client(_settings: object) -> AsyncIterator[FakeStore]:
            yield self.source

        @asynccontextmanager
        async def offhost_client(offhost: agent.OffHost) -> AsyncIterator[FakeStore]:
            if offhost.problem is not None:
                raise agent.ConfigurationError(offhost.problem)
            yield self.remote

        monkeypatch.setattr(agent, "s3_client", source_client)
        monkeypatch.setattr(agent, "offhost_client", offhost_client)

    def config(self, *, offhost: bool = False, **extra: str) -> agent.AgentConfig:
        environment = {**self.environment, **extra}
        if offhost:
            environment = {**self.offhost_environment, **environment}
        return agent.load_config(environment)

    def dump(self, database: str, stamp: str = STAMP, *, age: int = 60) -> str:
        name = f"{database}-{stamp}.dump"
        data = f"PGDMP {database} {stamp}".encode()
        (self.dumps / name).write_bytes(data)
        (self.dumps / f"{name}.sha256").write_text(
            f"{hashlib.sha256(data).hexdigest()}  {name}\n", encoding="utf-8"
        )
        (self.dumps / f".last-success-{database}").write_text(
            f"{int(time.time()) - age} {name}\n", encoding="utf-8"
        )
        (self.dumps / f".last-result-{database}").write_text(
            f"{int(time.time()) - age} ok\n", encoding="utf-8"
        )
        return name

    def manifests(self) -> list[str]:
        return agent.manifest_names(self.files / "manifests")

    def manifest(self, index: int = -1) -> agent.FilesManifest:
        return agent.read_manifest(self.files / "manifests" / self.manifests()[index])

    def blobs(self) -> set[str]:
        return {path.name for path in (self.files / "blobs").glob("*/*")}


@pytest.fixture
def stack(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Stack:
    return Stack(tmp_path, monkeypatch)


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _stamped(monkeypatch: pytest.MonkeyPatch, epoch: int) -> None:
    """Freeze the agent's clock, so that each snapshot has its own stamp."""
    monkeypatch.setattr(time, "time", lambda: float(epoch))


# ------------------------------------------------------------- configuration


def test_the_defaults_match_the_backup_script(stack: Stack) -> None:
    config = stack.config()

    assert config.databases == DATABASES
    assert config.part("university") == "app"
    assert config.part("temporal") == "temporal"
    assert config.slots == (2 * 3600, 14 * 3600)
    assert config.zone == ZoneInfo("Europe/Moscow")
    assert config.keep == 14
    assert config.max_age_seconds == 13 * 3600
    assert config.offhost is None
    assert config.metrics_host == "127.0.0.1"


@pytest.mark.parametrize(
    ("times", "limit_hours"),
    [("02:00 14:00", 13), ("03:00", 25), ("00:00 06:00 18:00", 13)],
)
def test_the_stale_limit_is_the_longest_gap_plus_one_hour(
    stack: Stack, times: str, limit_hours: int
) -> None:
    config = stack.config(DB_BACKUP_TIMES=times)

    assert config.max_age_seconds == limit_hours * 3600


def test_the_latest_slot_is_in_the_backup_time_zone(stack: Stack) -> None:
    config = stack.config()
    moscow = ZoneInfo("Europe/Moscow")
    before = datetime(2026, 12, 22, 1, 59, tzinfo=moscow).timestamp()

    assert agent.latest_slot(config, before) == (
        datetime(2026, 12, 21, 14, tzinfo=moscow).timestamp()
    )
    assert agent.latest_slot(config, before + 60) == (
        datetime(2026, 12, 22, 2, tzinfo=moscow).timestamp()
    )


@pytest.mark.parametrize(
    ("overrides", "problem"),
    [
        ({"BACKUP_OFFHOST_BUCKET": ""}, "set both BACKUP_OFFHOST_ENDPOINT_URL"),
        ({"BACKUP_OFFHOST_ENDPOINT_URL": "http://objects.example.test"}, "https URL"),
        ({"BACKUP_OFFHOST_ENDPOINT_URL": "https://u:p@example.test"}, "https URL"),
        ({"BACKUP_OFFHOST_ACCESS_KEY_ID_FILE": ""}, "credential files"),
    ],
)
def test_a_misconfigured_off_host_store_is_reported_not_skipped(
    stack: Stack, overrides: dict[str, str], problem: str
) -> None:
    config = stack.config(offhost=True, **overrides)

    assert config.offhost is not None
    assert problem in str(config.offhost.problem)
    stack.dump("university")
    assert not asyncio.run(
        agent.attempt(config, agent.OFFHOST_PART, agent.copy_offhost)
    )
    assert agent.read_result(stack.files, "offhost") is False
    assert stack.remote.writes == []


def test_the_real_off_host_client_refuses_an_empty_key_file(tmp_path: Path) -> None:
    empty = tmp_path / "empty"
    empty.write_text("", encoding="utf-8")
    config = agent.load_config(
        {
            "PGDATABASE": "university",
            "BACKUP_OFFHOST_ENDPOINT_URL": "https://objects.example.test",
            "BACKUP_OFFHOST_BUCKET": "offhost",
            "BACKUP_OFFHOST_ACCESS_KEY_ID_FILE": str(empty),
            "BACKUP_OFFHOST_SECRET_ACCESS_KEY_FILE": str(empty),
        }
    )
    offhost = config.offhost
    assert offhost is not None

    async def open_client() -> None:
        async with agent.offhost_client(offhost):
            pass

    with pytest.raises(agent.ConfigurationError, match="missing or empty"):
        asyncio.run(open_client())


@pytest.mark.parametrize(
    "overrides",
    [
        {"PGDATABASE": ""},
        {"DB_BACKUP_TIMES": "25:00"},
        {"DB_BACKUP_TIMEZONE": "Mars/Olympus"},
        {"DB_BACKUP_KEEP": "0"},
    ],
)
def test_invalid_configuration_is_refused(
    stack: Stack, overrides: dict[str, str]
) -> None:
    with pytest.raises(agent.ConfigurationError):
        stack.config(offhost=False, **overrides)


# ------------------------------------------------------------- files snapshot


def test_a_snapshot_stores_each_content_once_and_records_the_dumps(
    stack: Stack,
) -> None:
    app_dump = stack.dump("university")
    stack.source.put(
        "avatars/a.png",
        b"same bytes",
        ContentType="image/png",
        CacheControl="max-age=60",
    )
    stack.source.put("news/b.png", b"same bytes", ContentType="image/png")
    stack.source.put("news/c.pdf", b"other bytes")

    assert asyncio.run(
        agent.attempt(stack.config(), agent.FILES_PART, agent.snapshot_files)
    )

    manifest = stack.manifest()
    assert manifest.database_dumps == {"university": app_dump}
    assert [(o.key, o.sha256, o.content_type) for o in manifest.objects] == [
        ("avatars/a.png", _sha(b"same bytes"), "image/png"),
        ("news/b.png", _sha(b"same bytes"), "image/png"),
        ("news/c.pdf", _sha(b"other bytes"), None),
    ]
    assert manifest.objects[0].cache_control == "max-age=60"
    assert stack.blobs() == {_sha(b"same bytes"), _sha(b"other bytes")}
    success = agent.read_success(stack.files, agent.FILES_PART)
    assert success is not None and success.name == stack.manifests()[-1]
    assert agent.read_result(stack.files, agent.FILES_PART) is True


def test_unchanged_objects_are_not_downloaded_again_and_deleted_ones_are_skipped(
    stack: Stack, monkeypatch: pytest.MonkeyPatch
) -> None:
    stack.source.put("a", b"one")
    stack.source.put("b", b"two")
    config = stack.config()
    _stamped(monkeypatch, 1_800_000_000)
    asyncio.run(agent.snapshot_files(config))
    stack.source.reads.clear()
    stack.source.put("b", b"two, rewritten")
    stack.source.put("c", b"three")
    stack.source.vanishing.add("c")

    _stamped(monkeypatch, 1_800_043_200)
    asyncio.run(agent.snapshot_files(config))

    assert stack.source.reads == ["b", "c"]
    assert [o.key for o in stack.manifest().objects] == ["a", "b"]


def test_retention_keeps_the_newest_manifests_and_only_their_blobs(
    stack: Stack, monkeypatch: pytest.MonkeyPatch
) -> None:
    config = stack.config(DB_BACKUP_KEEP="2")
    for index in range(3):
        stack.source.put("a", f"version {index}".encode())
        _stamped(monkeypatch, 1_800_000_000 + index * 43_200)
        asyncio.run(agent.snapshot_files(config))

    assert len(stack.manifests()) == 2
    assert stack.blobs() == {_sha(b"version 1"), _sha(b"version 2")}


def test_a_failed_snapshot_is_recorded_and_publishes_no_manifest(
    stack: Stack,
) -> None:
    config = stack.config(STORAGE_S3_SECRET_ACCESS_KEY_FILE="")

    assert not asyncio.run(
        agent.attempt(config, agent.FILES_PART, agent.snapshot_files)
    )

    assert agent.read_result(stack.files, agent.FILES_PART) is False
    assert agent.read_success(stack.files, agent.FILES_PART) is None
    assert stack.manifests() == []


# --------------------------------------------------------------------- restore


def test_a_restore_uploads_every_object_with_its_headers_into_an_empty_bucket(
    stack: Stack,
) -> None:
    stack.source.put("avatars/a.png", b"avatar", ContentType="image/png")
    config = stack.config()
    asyncio.run(agent.snapshot_files(config))
    original = dict(stack.source.objects)

    with pytest.raises(
        BackupArtifactError,
        match=r"Restore object target prefix must be empty",
    ):
        asyncio.run(agent.restore_files(config, stack.files, None))

    stack.source.objects.clear()
    asyncio.run(agent.restore_files(config, stack.files, None))

    assert stack.source.objects == original


def test_require_empty_restore_bucket_reports_truncated_first_object() -> None:
    class TruncatedClient:
        async def list_objects_v2(self, **_request: Any) -> dict[str, Any]:
            return {
                "KeyCount": 1,
                "IsTruncated": True,
                "Contents": [{"Key": "a"}],
                "NextContinuationToken": "1",
            }

        async def list_object_versions(self, **_request: Any) -> dict[str, Any]:
            return {"Versions": [], "DeleteMarkers": [], "IsTruncated": False}

        async def list_multipart_uploads(self, **_request: Any) -> dict[str, Any]:
            return {"Uploads": [], "IsTruncated": False}

    with pytest.raises(
        BackupArtifactError,
        match=r"^Restore object target prefix must be empty$",
    ):
        asyncio.run(_require_empty_restore_bucket(TruncatedClient(), "uploads", ""))


def test_restore_checks_emptiness_without_listing_current_objects(
    stack: Stack, monkeypatch: pytest.MonkeyPatch
) -> None:
    stack.source.put("a", b"one")
    stack.source.put("b", b"two")
    config = stack.config()
    asyncio.run(agent.snapshot_files(config))
    max_keys_seen: list[int | None] = []
    original_list = stack.source.list_objects_v2

    async def limited_list(**request: Any) -> dict[str, Any]:
        max_keys = request.get("MaxKeys")
        max_keys_seen.append(max_keys)
        result = await original_list(**request)
        if isinstance(max_keys, int) and len(result["Contents"]) > max_keys:
            result["Contents"] = result["Contents"][:max_keys]
            result["KeyCount"] = max_keys
            result["IsTruncated"] = True
            result["NextContinuationToken"] = str(max_keys)
        return result

    async def forbid_full_list(*_args: Any, **_kwargs: Any) -> list[Any]:
        raise AssertionError("_list_current_objects must not run during restore")

    monkeypatch.setattr(stack.source, "list_objects_v2", limited_list)
    monkeypatch.setattr(agent, "_list_current_objects", forbid_full_list)

    with pytest.raises(
        BackupArtifactError,
        match=r"^Restore object target prefix must be empty$",
    ):
        asyncio.run(agent.restore_files(config, stack.files, None))

    assert max_keys_seen == [1]


def test_a_restore_refuses_a_damaged_blob_before_the_first_upload(
    stack: Stack,
) -> None:
    stack.source.put("a", b"one")
    stack.source.put("b", b"two")
    config = stack.config()
    asyncio.run(agent.snapshot_files(config))
    stack.source.objects.clear()
    agent.blob_path(stack.files, _sha(b"two")).write_bytes(b"tw0")

    with pytest.raises(BackupArtifactError, match="blob of b"):
        asyncio.run(agent.restore_files(config, stack.files, None))

    assert stack.source.objects == {}


@pytest.mark.parametrize("residual", ["version", "delete-marker", "multipart"])
def test_a_restore_refuses_non_current_versions_delete_markers_and_multipart_uploads(
    stack: Stack, residual: str
) -> None:
    stack.source.put("a", b"upload")
    config = stack.config()
    asyncio.run(agent.snapshot_files(config))
    stack.source.objects.clear()
    if residual == "version":
        stack.source.versions = [{"Key": "old"}]
    elif residual == "delete-marker":
        stack.source.delete_markers = [{"Key": "old"}]
    else:
        stack.source.multipart_uploads = [{"Key": "part"}]

    with pytest.raises(BackupArtifactError):
        asyncio.run(agent.restore_files(config, stack.files, None))

    assert stack.source.objects == {}


@pytest.mark.parametrize(
    "payload",
    [
        "not json",
        json.dumps({"version": 2}),
        json.dumps(
            {
                "version": 1,
                "created_at": "x",
                "bucket": "uploads",
                "database_dumps": {},
                "objects": [
                    {"key": "../x", "size": 1, "sha256": "0" * 64, "etag": "e"}
                ],
            }
        ),
    ],
)
def test_a_tampered_manifest_is_refused(payload: str) -> None:
    with pytest.raises(BackupArtifactError):
        agent.parse_manifest(payload)


# ------------------------------------------------------------------- off-host


def _local_backup(stack: Stack) -> None:
    for database in DATABASES:
        stack.dump(database)
    stack.source.put("a", b"upload")
    asyncio.run(agent.snapshot_files(stack.config()))


def test_the_off_host_copy_holds_every_dump_and_file_and_is_idempotent(
    stack: Stack,
) -> None:
    _local_backup(stack)
    config = stack.config(offhost=True)

    assert asyncio.run(agent.attempt(config, agent.OFFHOST_PART, agent.copy_offhost))

    prefix = "university-backup"
    keys = set(stack.remote.objects)
    for database in DATABASES:
        dump = f"{prefix}/databases/{database}-{STAMP}.dump"
        assert {dump, f"{dump}.sha256"} <= keys
    manifest = f"{prefix}/files/manifests/{stack.manifests()[-1]}"
    blob = f"{prefix}/files/blobs/{_sha(b'upload')}"
    assert {manifest, blob} <= keys
    # A manifest is published only after its blobs.
    assert stack.remote.writes.index(blob) < stack.remote.writes.index(manifest)
    stack.remote.writes.clear()
    asyncio.run(agent.copy_offhost(config))
    assert stack.remote.writes == []


def test_an_off_host_object_that_reads_back_differently_fails_the_copy(
    stack: Stack,
) -> None:
    _local_backup(stack)
    stack.remote.corrupt_reads = True

    assert not asyncio.run(
        agent.attempt(
            stack.config(offhost=True), agent.OFFHOST_PART, agent.copy_offhost
        )
    )
    assert agent.read_result(stack.files, "offhost") is False
    assert agent.read_success(stack.files, "offhost") is None


def test_a_damaged_off_host_object_is_removed_and_uploaded_again(
    stack: Stack,
) -> None:
    stack.dump("university")
    config = stack.config(offhost=True)
    stack.remote.corrupt_reads = True
    with pytest.raises(BackupArtifactError, match="differs from its source"):
        asyncio.run(agent.copy_offhost(config))
    assert stack.remote.objects == {}

    stack.remote.corrupt_reads = False
    asyncio.run(agent.copy_offhost(config))

    assert len(stack.remote.objects) == 2


def test_a_damaged_object_that_cannot_be_removed_never_counts_as_copied(
    stack: Stack,
) -> None:
    stack.dump("university")
    config = stack.config(offhost=True)
    stack.remote.corrupt_reads = True
    stack.remote.refuses_delete = True

    for _ in range(2):
        assert not asyncio.run(
            agent.attempt(config, agent.OFFHOST_PART, agent.copy_offhost)
        )
    # The second run found the object with the right size and still read it back.
    assert len(stack.remote.writes) == 1
    assert agent.read_success(stack.files, "offhost") is None


def test_objects_are_read_back_again_for_another_off_host_store(stack: Stack) -> None:
    stack.dump("university")
    asyncio.run(agent.copy_offhost(stack.config(offhost=True)))
    stack.remote.reads.clear()

    asyncio.run(agent.copy_offhost(stack.config(offhost=True)))
    assert stack.remote.reads == []

    moved = stack.config(offhost=True, BACKUP_OFFHOST_BUCKET="moved")
    asyncio.run(agent.copy_offhost(moved))
    assert len(stack.remote.reads) == 2


def test_dumps_older_than_the_off_host_retention_are_not_uploaded_again(
    stack: Stack,
) -> None:
    for day in ("20", "21", "22"):
        stack.dump("university", f"202612{day}T020000Z")
    config = stack.config(offhost=True, BACKUP_OFFHOST_KEEP="1")
    asyncio.run(agent.copy_offhost(config))
    stack.remote.writes.clear()

    asyncio.run(agent.copy_offhost(config))

    assert stack.remote.writes == []
    assert [key for key in stack.remote.objects if key.endswith(".dump")] == [
        "university-backup/databases/university-20261222T020000Z.dump"
    ]


def test_a_damaged_local_dump_is_never_copied_off_host(stack: Stack) -> None:
    name = stack.dump("university")
    (stack.dumps / name).write_bytes(b"damaged")

    with pytest.raises(BackupArtifactError, match="fails its checksum"):
        asyncio.run(agent.copy_offhost(stack.config(offhost=True)))

    assert stack.remote.writes == []


@pytest.mark.parametrize(("keep", "kept"), [("2", 2), ("0", 3)])
def test_off_host_retention_keeps_the_newest_per_database(
    stack: Stack, keep: str, kept: int
) -> None:
    config = stack.config(offhost=True, BACKUP_OFFHOST_KEEP=keep)
    for day in ("20", "21", "22"):
        stack.dump("university", f"202612{day}T020000Z")
        asyncio.run(agent.copy_offhost(config))

    dumps = sorted(key for key in stack.remote.objects if key.endswith(".dump"))
    assert len(dumps) == kept
    assert dumps[-1].endswith("university-20261222T020000Z.dump")
    assert len([k for k in stack.remote.objects if k.endswith(".sha256")]) == kept


def test_off_host_retention_drops_blobs_that_no_kept_manifest_names(
    stack: Stack, monkeypatch: pytest.MonkeyPatch
) -> None:
    config = stack.config(offhost=True, BACKUP_OFFHOST_KEEP="1")
    for index in range(2):
        stack.source.put("a", f"version {index}".encode())
        _stamped(monkeypatch, 1_800_000_000 + index * 43_200)
        asyncio.run(agent.snapshot_files(config))
        asyncio.run(agent.copy_offhost(config))

    blobs = [key for key in stack.remote.objects if "/blobs/" in key]
    assert blobs == [f"university-backup/files/blobs/{_sha(b'version 1')}"]


def test_a_fetched_off_host_copy_restores_the_files(
    stack: Stack, tmp_path: Path
) -> None:
    _local_backup(stack)
    config = stack.config(offhost=True)
    asyncio.run(agent.copy_offhost(config))
    destination = tmp_path / "fetched"

    asyncio.run(agent.fetch_offhost(config, destination))

    assert (destination / "databases" / f"university-{STAMP}.dump").is_file()
    stack.source.objects.clear()
    asyncio.run(agent.restore_files(config, destination / "files", None))
    assert stack.source.objects["a"][0] == b"upload"


def test_a_fetched_blob_must_match_its_name(stack: Stack, tmp_path: Path) -> None:
    _local_backup(stack)
    config = stack.config(offhost=True)
    asyncio.run(agent.copy_offhost(config))
    stack.remote.put(f"university-backup/files/blobs/{_sha(b'upload')}", b"tampered")

    with pytest.raises(BackupArtifactError, match=r"files/blobs/.* fails its checksum"):
        asyncio.run(agent.fetch_offhost(config, tmp_path / "fetched"))


def test_fetch_offhost_handles_read_timeout_and_cleans_partial_file(
    stack: Stack, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _local_backup(stack)
    config = stack.config(offhost=True)
    asyncio.run(agent.copy_offhost(config))
    destination = tmp_path / "fetched"
    failing_relative = f"databases/spicedb-{STAMP}.dump"
    failing_key = f"university-backup/{failing_relative}"
    real_download = agent._download

    async def timeout_on_one_object(
        client: Any, bucket: str, key: str, target: Path | None
    ) -> str:
        if key == failing_key:
            assert target is not None
            target.write_bytes(b"partial")
            raise ReadTimeoutError(endpoint_url="https://s3.example.test")
        return await real_download(client, bucket, key, target)

    monkeypatch.setattr(agent, "_download", timeout_on_one_object)

    with pytest.raises(agent.DamagedBackup) as exc_info:
        asyncio.run(agent.fetch_offhost(config, destination))

    assert failing_relative in str(exc_info.value)
    assert list(destination.rglob("*.partial")) == []
    for key, (expected_data, _) in stack.remote.objects.items():
        if key == failing_key:
            assert not (destination / failing_relative).exists()
            continue
        relative = key.removeprefix("university-backup/")
        parts = relative.split("/")
        if parts[:2] == ["files", "blobs"] and len(parts) == 3:
            fetched_path = agent.blob_path(destination / "files", parts[2])
        else:
            fetched_path = destination.joinpath(*parts)
        assert fetched_path.read_bytes() == expected_data


# ----------------------------------------------------- schedule and visibility


def test_files_follow_each_new_application_dump(stack: Stack) -> None:
    config = stack.config()
    started = time.time()
    # Nothing yet: wait for the first dump instead of snapshotting before it.
    assert not agent.files_due(config, started, started)

    stack.dump("university", age=0)
    assert agent.files_due(config, time.time(), started)

    asyncio.run(agent.snapshot_files(config))
    assert not agent.files_due(config, time.time(), started)


def test_without_a_new_dump_files_are_backed_up_after_the_grace_period(
    stack: Stack,
) -> None:
    config = stack.config(BACKUP_AGENT_GRACE_SECONDS="600")
    moscow = ZoneInfo("Europe/Moscow")
    # Started between two slots: the first one is due after the grace period.
    started = datetime(2026, 12, 22, 8, tzinfo=moscow).timestamp()

    assert not agent.files_due(config, started + 599, started)
    assert agent.files_due(config, started + 600, started)
    # A slot that passes while running is due a grace period after that slot.
    slot = datetime(2026, 12, 22, 14, tzinfo=moscow).timestamp()
    (stack.files / ".last-success-files").write_text(
        f"{int(started)} x\n", encoding="utf-8"
    )
    assert not agent.files_due(config, slot + 599, started)
    assert agent.files_due(config, slot + 600, started)


def test_the_off_host_copy_is_due_whenever_something_newer_exists(
    stack: Stack,
) -> None:
    assert not agent.offhost_due(stack.config())
    config = stack.config(offhost=True)
    assert not agent.offhost_due(config)

    stack.dump("university", age=60)
    assert agent.offhost_due(config)

    asyncio.run(agent.copy_offhost(config))
    assert not agent.offhost_due(config)

    stack.dump("spicedb", age=-5)
    assert agent.offhost_due(config)


def _metrics(config: agent.AgentConfig, since: int) -> dict[str, float]:
    registry = CollectorRegistry()
    registry.register(agent.BackupCollector(config, since))
    text = generate_latest(registry).decode()
    return {
        line.rsplit(" ", 1)[0]: float(line.rsplit(" ", 1)[1])
        for line in text.splitlines()
        if line and not line.startswith("#")
    }


def test_the_metrics_report_age_result_and_limit_of_every_part(
    stack: Stack,
) -> None:
    stack.dump("university", age=120)
    stack.dump("spicedb", age=50_000)
    (stack.dumps / ".last-result-temporal").write_text(
        f"{int(time.time())} failed\n", encoding="utf-8"
    )

    values = _metrics(stack.config(offhost=True), int(time.time()) - 30)

    age = "ue_backup_last_success_age_seconds"
    success = "ue_backup_last_success_timestamp_seconds"
    result = "ue_backup_last_result"
    assert values[f'{age}{{part="app"}}'] == pytest.approx(120, abs=5)
    assert values[f'{age}{{part="spicedb"}}'] == pytest.approx(50_000, abs=5)
    # Never succeeded: the age counts from when the backups were first watched.
    assert values[f'{age}{{part="temporal"}}'] == pytest.approx(30, abs=5)
    assert values[f'{success}{{part="files"}}'] == 0
    assert values[f'{result}{{part="app"}}'] == 1
    assert values[f'{result}{{part="temporal"}}'] == 0
    assert f'{result}{{part="files"}}' not in values
    assert f'{age}{{part="offhost"}}' in values
    assert values["ue_backup_max_age_seconds"] == 13 * 3600


def test_without_an_off_host_store_there_is_no_off_host_metric(stack: Stack) -> None:
    values = _metrics(stack.config(), int(time.time()))

    assert not [name for name in values if "offhost" in name]


def test_the_first_watch_time_survives_restarts(stack: Stack) -> None:
    config = stack.config()

    first = agent.first_seen(config)
    (stack.files / ".since").write_text(f"{first - 100}\n", encoding="utf-8")

    assert agent.first_seen(config) == first - 100


def test_the_health_check_covers_files_and_the_off_host_copy(
    stack: Stack, capsys: pytest.CaptureFixture[str]
) -> None:
    config = stack.config(offhost=True)
    assert agent.healthcheck(config) == 1
    assert "no successful files backup" in capsys.readouterr().err
    old = int(time.time()) - 14 * 3600
    for part in ("files", "offhost"):
        (stack.files / f".last-success-{part}").write_text(
            f"{old} x\n", encoding="utf-8"
        )
    assert agent.healthcheck(config) == 1
    assert "newest successful offhost backup" in capsys.readouterr().err
    for part in ("files", "offhost"):
        (stack.files / f".last-success-{part}").write_text(
            f"{int(time.time())} x\n", encoding="utf-8"
        )
    assert agent.healthcheck(config) == 0


def test_the_command_line_reports_failures_with_a_non_zero_exit(
    stack: Stack, monkeypatch: pytest.MonkeyPatch
) -> None:
    for name, value in stack.environment.items():
        monkeypatch.setenv(name, value)
    stack.source.put("a", b"one")

    assert agent.main(["healthcheck"]) == 1
    assert agent.main(["once"]) == 0
    assert agent.main(["healthcheck"]) == 0
    assert agent.main(["restore-files"]) == 1  # the bucket is not empty
    assert agent.main(["fetch-offhost", "--destination", str(stack.files)]) == 1
    monkeypatch.setenv("PGDATABASE", "")
    assert agent.main(["once"]) == 1


# ------------------------------------------------------------------ damaged files


NOON = 1_800_000_000
ROUND = 43_200
BLOBS = "university-backup/files/blobs"


def _rot(path: Path) -> None:
    data = path.read_bytes()
    path.write_bytes(data[:-1] + bytes([data[-1] ^ 1]))


def _backed_up(config: agent.AgentConfig) -> bool:
    return asyncio.run(agent.attempt(config, agent.FILES_PART, agent.snapshot_files))


def _copied(config: agent.AgentConfig) -> bool:
    return asyncio.run(agent.attempt(config, agent.OFFHOST_PART, agent.copy_offhost))


def test_a_rotted_blob_is_read_from_the_source_again(
    stack: Stack, monkeypatch: pytest.MonkeyPatch
) -> None:
    stack.source.put("a", b"avatar bytes")
    config = stack.config()
    _stamped(monkeypatch, NOON)
    assert _backed_up(config)
    blob = agent.blob_path(stack.files, _sha(b"avatar bytes"))
    _rot(blob)
    stack.source.reads.clear()

    _stamped(monkeypatch, NOON + ROUND)
    assert _backed_up(config)

    assert stack.source.reads == ["a"]
    assert blob.read_bytes() == b"avatar bytes"


def test_a_rotted_blob_that_the_source_no_longer_has_fails_the_result(
    stack: Stack, monkeypatch: pytest.MonkeyPatch
) -> None:
    config = stack.config()
    for index in range(2):
        stack.source.put("a", f"version {index}".encode())
        _stamped(monkeypatch, NOON + index * ROUND)
        assert _backed_up(config)
    _rot(agent.blob_path(stack.files, _sha(b"version 0")))

    _stamped(monkeypatch, NOON + 2 * ROUND)
    assert not _backed_up(config)

    assert agent.read_result(stack.files, "files") is False
    # The new snapshot itself is complete and recorded.
    success = agent.read_success(stack.files, "files")
    assert success is not None and success.started == NOON + 2 * ROUND


def test_a_rotted_blob_never_costs_the_off_host_copy_its_good_one(
    stack: Stack,
) -> None:
    _local_backup(stack)
    config = stack.config(offhost=True)
    assert _copied(config)
    (stack.files / ".offhost-verified.json").unlink()
    _rot(agent.blob_path(stack.files, _sha(b"upload")))

    assert not _copied(config)

    assert stack.remote.objects[f"{BLOBS}/{_sha(b'upload')}"][0] == b"upload"


def test_a_rotted_blob_is_not_uploaded_and_the_rest_is_still_copied(
    stack: Stack,
) -> None:
    stack.dump("university")
    stack.source.put("a", b"first upload")
    stack.source.put("b", b"second upload")
    asyncio.run(agent.snapshot_files(stack.config()))
    _rot(agent.blob_path(stack.files, _sha(b"first upload")))

    assert not _copied(stack.config(offhost=True))

    keys = set(stack.remote.objects)
    assert f"{BLOBS}/{_sha(b'first upload')}" not in keys
    assert f"{BLOBS}/{_sha(b'second upload')}" in keys
    assert f"university-backup/databases/university-{STAMP}.dump" in keys
    # A manifest with a missing blob is not offered for a restore.
    assert not [key for key in keys if "/manifests/" in key]


def test_a_fetch_continues_past_damaged_objects_and_names_each(
    stack: Stack, tmp_path: Path
) -> None:
    stack.dump("university")
    stack.dump("spicedb")
    stack.source.put("a", b"first upload")
    stack.source.put("b", b"second upload")
    asyncio.run(agent.snapshot_files(stack.config()))
    config = stack.config(offhost=True)
    asyncio.run(agent.copy_offhost(config))
    damaged = sorted((_sha(b"first upload"), _sha(b"second upload")))[0]
    stack.remote.put(f"{BLOBS}/{damaged}", b"tampered")
    stack.remote.put(f"university-backup/databases/spicedb-{STAMP}.dump", b"tampered")
    destination = tmp_path / "fetched"

    with pytest.raises(BackupArtifactError) as failure:
        asyncio.run(agent.fetch_offhost(config, destination))

    assert f"files/blobs/{damaged} fails its checksum" in str(failure.value)
    assert f"databases/spicedb-{STAMP}.dump fails" in str(failure.value)
    assert (destination / "databases" / f"university-{STAMP}.dump").is_file()
    assert not (destination / "databases" / f"spicedb-{STAMP}.dump").exists()
    assert (destination / "files" / "manifests" / stack.manifests()[-1]).is_file()
    assert len(list((destination / "files" / "blobs").glob("*/*"))) == 1


# ------------------------------------------------------------------- a collapse


def test_a_wiped_bucket_keeps_every_backup_until_the_deletion_is_confirmed(
    stack: Stack, monkeypatch: pytest.MonkeyPatch
) -> None:
    for name, value in {**stack.environment, "DB_BACKUP_KEEP": "1"}.items():
        monkeypatch.setenv(name, value)
    config = stack.config(DB_BACKUP_KEEP="1")
    for key in "abc":
        stack.source.put(key, f"upload {key}".encode())
    _stamped(monkeypatch, NOON)
    assert _backed_up(config)
    first = stack.manifests()
    stack.source.objects.clear()

    for index in range(1, 4):
        _stamped(monkeypatch, NOON + index * ROUND)
        assert not _backed_up(config)

    assert stack.manifests() == first
    assert len(stack.blobs()) == 3
    assert agent.read_result(stack.files, "files") is False

    _stamped(monkeypatch, NOON + 4 * ROUND)
    assert agent.main(["accept-files"]) == 0
    assert stack.manifest().objects == ()
    assert stack.blobs() == set()


@pytest.mark.parametrize(
    ("total", "deleted", "refused"),
    [
        (1, 1, True),
        (9, 8, False),
        (9, 9, True),
        (10, 5, False),
        (10, 6, True),
        (12, 7, True),
    ],
)
def test_the_collapse_criteria_count_the_lost_objects(
    stack: Stack,
    monkeypatch: pytest.MonkeyPatch,
    total: int,
    deleted: int,
    refused: bool,
) -> None:
    config = stack.config()
    for index in range(total):
        stack.source.put(f"old-{index:02d}", f"upload {index}".encode())
    _stamped(monkeypatch, NOON)
    assert _backed_up(config)
    for index in range(deleted):
        del stack.source.objects[f"old-{index:02d}"]
    # New uploads do not hide what is gone.
    for index in range(total):
        stack.source.put(f"new-{index:02d}", f"new {index}".encode())

    _stamped(monkeypatch, NOON + ROUND)

    assert _backed_up(config) is not refused


def test_off_host_retention_never_deletes_what_another_server_uploaded(
    stack: Stack, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A rebuilt server meets the copies of the one it replaces.
    old_blob = _sha(b"old upload")
    manifest = agent.FilesManifest(
        created_at="2026-12-19T23:00:00+00:00",
        bucket="uploads",
        database_dumps={},
        objects=(agent.StoredObject(key="x", size=10, sha256=old_blob, etag="e"),),
    )
    foreign = {
        "university-backup/databases/university-20261219T230000Z.dump": b"old",
        "university-backup/databases/university-20261219T230000Z.dump.sha256": b"sum",
        "university-backup/files/manifests/files-20261219T230000Z.json": (
            manifest.to_json().encode()
        ),
        f"{BLOBS}/{old_blob}": b"old upload",
    }
    for key, data in foreign.items():
        stack.remote.put(key, data)
    config = stack.config(offhost=True, BACKUP_OFFHOST_KEEP="1")

    for index, day in enumerate(("21", "22")):
        stack.dump("university", f"202612{day}T020000Z")
        stack.source.put("a", f"upload {day}".encode())
        _stamped(monkeypatch, NOON + index * ROUND)
        assert _backed_up(config)
        assert _copied(config)

    keys = set(stack.remote.objects)
    assert set(foreign) <= keys
    # Its own older copies still rotate.
    assert "university-backup/databases/university-20261221T020000Z.dump" not in keys
    assert f"{BLOBS}/{_sha(b'upload 21')}" not in keys
    assert f"{BLOBS}/{_sha(b'upload 22')}" in keys


# ------------------------------------------------- one writer, full disk, clock


def test_a_second_run_cannot_prune_what_a_running_snapshot_wrote(
    stack: Stack,
) -> None:
    stack.source.put("a", b"first upload")
    stack.source.put("b", b"second upload")
    config = stack.config(DB_BACKUP_KEEP="1")

    async def overlap() -> tuple[bool, int]:
        release = asyncio.Event()
        stack.source.held = asyncio.Event()
        stack.source.gates["b"] = release
        running = asyncio.create_task(
            agent.attempt(config, agent.FILES_PART, agent.snapshot_files)
        )
        await stack.source.held.wait()
        del stack.source.objects["a"]
        second = await agent.once(config)
        release.set()
        return await running, second

    assert asyncio.run(overlap()) == (True, 1)
    for name in stack.manifests():
        manifest = agent.read_manifest(stack.files / "manifests" / name)
        assert {entry.sha256 for entry in manifest.objects} <= stack.blobs()


def test_a_full_disk_leaves_no_older_ok_standing(
    stack: Stack, monkeypatch: pytest.MonkeyPatch
) -> None:
    stack.source.put("a", b"upload")
    config = stack.config()
    assert _backed_up(config)
    write = agent.write_atomically

    def full(path: Path, text: str) -> None:
        if path.name.startswith(".last-"):
            raise OSError(errno.ENOSPC, "No space left on device")
        write(path, text)

    monkeypatch.setattr(agent, "write_atomically", full)

    assert not _backed_up(config)

    assert (
        _metrics(config, int(time.time()))['ue_backup_last_result{part="files"}'] == 0
    )


def test_a_marker_dated_by_a_wrong_clock_is_not_trusted(stack: Stack) -> None:
    stack.dump("university")
    tomorrow = int(time.time()) + 86_400
    (stack.files / ".last-success-files").write_text(
        f"{tomorrow} files-x.json\n", encoding="utf-8"
    )
    (stack.files / ".since").write_text(f"{tomorrow}\n", encoding="utf-8")
    config = stack.config()

    assert agent.healthcheck(config) == 1
    assert agent.files_due(config, time.time(), time.time())
    assert agent.first_seen(config) <= time.time()


def test_a_new_manifest_survives_newer_names_left_by_a_wrong_clock(
    stack: Stack,
) -> None:
    (stack.files / "manifests").mkdir()
    later = agent.FilesManifest(
        created_at="2099-01-01T00:00:00+00:00",
        bucket="uploads",
        database_dumps={},
        objects=(),
    )
    (stack.files / "manifests" / "files-20990101T000000Z.json").write_text(
        later.to_json(), encoding="utf-8"
    )
    stack.source.put("a", b"upload")

    assert _backed_up(stack.config(DB_BACKUP_KEEP="1"))

    success = agent.read_success(stack.files, "files")
    assert success is not None and success.name in stack.manifests()
    assert stack.blobs() == {_sha(b"upload")}


# --------------------------------------------- copies made under a wrong clock


def test_a_snapshot_under_a_fast_clock_does_not_stay_the_latest(
    stack: Stack, monkeypatch: pytest.MonkeyPatch
) -> None:
    for index in range(12):
        stack.source.put(f"{index}", f"upload {index}".encode())
    config = stack.config()
    now = int(time.time())
    _stamped(monkeypatch, now + 86_400)
    assert _backed_up(config)
    _stamped(monkeypatch, now)  # the clock is corrected
    for index in range(11):
        del stack.source.objects[f"{index}"]
    assert not _backed_up(config)

    assert asyncio.run(agent.accept_files(config)) == 0

    _stamped(monkeypatch, now + 60)
    assert _backed_up(config), "the confirmation did not stick"
    stack.source.objects.clear()
    asyncio.run(agent.restore_files(config, stack.files, None))
    assert list(stack.source.objects) == ["11"]


def test_retention_drops_the_snapshot_of_a_fast_clock_before_later_ones(
    stack: Stack, monkeypatch: pytest.MonkeyPatch
) -> None:
    config = stack.config(offhost=True, DB_BACKUP_KEEP="1")
    now = int(time.time())
    for moment, data in ((now + 86_400, b"first"), (now, b"second")):
        _stamped(monkeypatch, moment)
        stack.source.put("a", data)
        assert _backed_up(config)
        assert _copied(config)

    assert [entry.sha256 for entry in stack.manifest().objects] == [_sha(b"second")]
    assert stack.blobs() == {_sha(b"second")}
    remote = [key for key in stack.remote.objects if "/files/" in key]
    assert sorted(remote) == [
        f"{BLOBS}/{_sha(b'second')}",
        f"university-backup/files/manifests/{stack.manifests()[0]}",
    ]


def test_dumps_named_in_the_future_never_push_out_a_real_one(stack: Stack) -> None:
    config = stack.config(offhost=True, BACKUP_OFFHOST_KEEP="2")
    future = [stack.dump("university", f"2099010{day}T000000Z") for day in ("1", "2")]
    assert _copied(config)
    real = []
    for day in ("19", "20", "21"):
        real.append(stack.dump("university", f"202612{day}T020000Z"))
        assert _copied(config)

    dumps = {
        key.rsplit("/", 1)[1] for key in stack.remote.objects if key.endswith(".dump")
    }
    assert dumps == {*future, *real[-2:]}


def test_the_last_successful_dump_is_copied_even_with_an_older_name(
    stack: Stack,
) -> None:
    config = stack.config(offhost=True, BACKUP_OFFHOST_KEEP="1")
    stack.dump("university", "20261220T020000Z")
    assert _copied(config)
    # Taken while the clock was behind: its name sorts before the one above.
    name = stack.dump("university", "20261101T020000Z")

    assert _copied(config)

    assert f"university-backup/databases/{name}" in stack.remote.objects


def _under_a_fast_then_a_right_clock(
    stack: Stack, monkeypatch: pytest.MonkeyPatch, config: agent.AgentConfig
) -> tuple[str, str]:
    """Two snapshots; returns the names of the stale future one and the latest."""
    now = int(time.time())
    for moment, data in ((now + 86_400, b"stale"), (now, b"current")):
        _stamped(monkeypatch, moment)
        stack.source.put("a", data)
        assert _backed_up(config)
    stale, latest = stack.manifests()
    stack.source.objects.clear()
    return stale, latest


def test_a_restore_says_which_snapshot_it_takes_and_why(
    stack: Stack,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    config = stack.config()
    stale, latest = _under_a_fast_then_a_right_clock(stack, monkeypatch, config)
    capsys.readouterr()

    asyncio.run(agent.restore_files(config, stack.files, None))

    assert (
        f"restoring {latest}: it was taken last; {stale} carries a later date "
        "from a wrong clock"
    ) in capsys.readouterr().out


@pytest.mark.parametrize("damage", ["cut off", "zeroed", "another layout"])
def test_a_damaged_latest_snapshot_is_never_replaced_in_silence(
    stack: Stack,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    damage: str,
) -> None:
    config = stack.config()
    stale, latest = _under_a_fast_then_a_right_clock(stack, monkeypatch, config)
    path = stack.files / "manifests" / latest
    content = path.read_bytes()
    path.write_bytes(
        {
            "cut off": content[: len(content) // 3],
            "zeroed": bytes(len(content)),
            "another layout": content.replace(b'"bucket"', b'"basket"'),
        }[damage]
    )

    with pytest.raises(agent.BackupArtifactError, match="--manifest") as refusal:
        asyncio.run(agent.restore_files(config, stack.files, None))
    assert latest in str(refusal.value)
    assert stale in str(refusal.value)
    assert not stack.source.objects

    capsys.readouterr()
    asyncio.run(agent.restore_files(config, stack.files, stale))
    assert stack.source.objects["a"][0] == b"stale"
    assert f"restoring {stale}: chosen with --manifest" in capsys.readouterr().out


def test_same_second_snapshots_preserve_both_manifests_and_upload_both_offhost(
    stack: Stack, monkeypatch: pytest.MonkeyPatch
) -> None:
    config = stack.config(offhost=True)
    _stamped(monkeypatch, NOON)
    stack.source.put("a", b"first")
    asyncio.run(agent.snapshot_files(config))
    asyncio.run(agent.copy_offhost(config))
    (first_name,) = stack.manifests()

    stack.source.put("a", b"second")
    stack.source.put("b", b"added")
    asyncio.run(agent.snapshot_files(config))
    asyncio.run(agent.copy_offhost(config))

    manifests = stack.manifests()
    assert len(manifests) == 2
    assert len(set(manifests)) == 2
    assert first_name in manifests
    (second_name,) = [name for name in manifests if name != first_name]
    first = agent.read_manifest(stack.files / "manifests" / first_name)
    second = agent.read_manifest(stack.files / "manifests" / second_name)
    assert [(entry.key, entry.sha256) for entry in first.objects] == [
        ("a", _sha(b"first"))
    ]
    assert [(entry.key, entry.sha256) for entry in second.objects] == [
        ("a", _sha(b"second")),
        ("b", _sha(b"added")),
    ]
    remote_keys = set(stack.remote.objects)
    expected_manifests = {
        f"university-backup/files/manifests/{name}" for name in manifests
    }
    expected_blobs = {
        f"{BLOBS}/{_sha(data)}" for data in (b"first", b"second", b"added")
    }
    assert expected_manifests <= remote_keys
    assert expected_blobs <= remote_keys


def test_same_second_snapshot_avoids_verified_offhost_manifest_name_after_local_prune(
    stack: Stack, monkeypatch: pytest.MonkeyPatch
) -> None:
    config = stack.config(offhost=True, DB_BACKUP_KEEP="1", BACKUP_OFFHOST_KEEP="3")
    _stamped(monkeypatch, NOON)
    payloads = (b"round one", b"round two", b"round three")
    for payload in payloads:
        stack.source.put("a", payload)
        asyncio.run(agent.snapshot_files(config))
        asyncio.run(agent.copy_offhost(config))

    remote_keys = set(stack.remote.objects)
    remote_manifests = {
        key
        for key in remote_keys
        if key.startswith("university-backup/files/manifests/")
    }
    assert len(remote_manifests) == 3
    assert {f"{BLOBS}/{_sha(payload)}" for payload in payloads} <= remote_keys
