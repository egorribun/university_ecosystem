"""Behaviour of the Compose ``backup-agent`` (``scripts/backup_agent.py``).

The object stores are in-memory S3 stand-ins with the calls the agent makes, so no
container or network is used. The live Compose proof covers the real stores.
"""

from __future__ import annotations

import asyncio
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
from botocore.exceptions import ClientError
from prometheus_client import CollectorRegistry, generate_latest

from scripts import backup_agent as agent
from scripts.backup_db import BackupArtifactError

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
        self.reads: list[str] = []
        self.writes: list[str] = []
        self.vanishing: set[str] = set()
        self.corrupt_reads = False
        self.refuses_delete = False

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

    async def get_object(self, **request: Any) -> dict[str, Any]:
        key = request["Key"]
        self.reads.append(key)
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

    with pytest.raises(BackupArtifactError, match="not empty"):
        asyncio.run(agent.restore_files(config, stack.files, None))

    stack.source.objects.clear()
    asyncio.run(agent.restore_files(config, stack.files, None))

    assert stack.source.objects == original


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

    with pytest.raises(BackupArtifactError, match="blob fails its checksum"):
        asyncio.run(agent.fetch_offhost(config, tmp_path / "fetched"))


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
