"""Uploaded-file backups, the off-host copy and backup metrics for Compose.

The production Compose service ``backup-agent`` runs this module from the backend
image. ``db-backup`` (``infrastructure/postgres-backup/backup.sh``) dumps the
databases; this process

* copies the objects of the uploads bucket into ``FILE_BACKUP_DIR`` as
  content-addressed blobs plus one manifest per snapshot, after each new dump of
  the application database, so a restored row never points at a file that the
  snapshot missed because it was written later;
* when an off-host store is configured, copies the dumps, blobs and manifests to
  it over HTTPS and reads every uploaded object back; a local file that fails its
  checksum is never uploaded and never causes a deletion;
* refuses a snapshot when the bucket collapsed against the last one, and keeps the
  old backups until the objects are back or ``accept-files`` confirms the deletion;
* serves the age and result of the latest backup of every part as Prometheus
  metrics.

Commands: ``run`` (default), ``once``, ``accept-files``, ``healthcheck``,
``restore-files`` and ``fetch-offhost``. Credentials come only from files named by ``*_FILE`` variables.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import re
import signal
import sys
import time
import uuid
from collections.abc import (
    AsyncIterator,
    Awaitable,
    Callable,
    Iterable,
    Iterator,
    Mapping,
)
from contextlib import asynccontextmanager, contextmanager, nullcontext, suppress
from dataclasses import asdict, dataclass
from datetime import UTC, datetime, timedelta
from functools import partial
from pathlib import Path
from typing import Any, BinaryIO
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import aioboto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError
from prometheus_client import CollectorRegistry, start_http_server
from prometheus_client.core import GaugeMetricFamily, Metric
from prometheus_client.registry import Collector

from scripts.backup_db import (
    CHUNK_SIZE,
    BackupArtifactError,
    S3Settings,
    _close_body,
    _list_current_objects,
    _read_body,
    _require_empty_restore_bucket,
    _upload_file_create_only,
    _validate_object_key,
    s3_client,
    sha256_file,
)

FILES_PART = "files"
OFFHOST_PART = "offhost"
APPLICATION_PART = "app"
MANIFEST_VERSION = 1
# A marker dated further ahead than this was written while the clock was wrong and
# is not trusted as a success.
CLOCK_SKEW_SECONDS = 300
# A snapshot is refused when every object of the last one is gone, or more than
# half of them when it held at least this many.
COLLAPSE_MINIMUM_OBJECTS = 10
_VERIFIED_RECORD = ".offhost-verified.json"
MANIFEST_NAME = re.compile(r"^files-\d{8}T\d{6}Z(?:-\d+)?\.json$")
_SHA256 = re.compile(r"^[0-9a-f]{64}$")
_NAME_STAMP = re.compile(r"-(\d{8}T\d{6}Z)(?:\.dump|(?:-\d+)?\.json)$")
_DATABASE_NAME = re.compile(r"^[A-Za-z0-9_]+$")
_TIME_OF_DAY = re.compile(r"^([01]?\d|2[0-3]):([0-5]\d)$")
# Optional object headers that a restore puts back: manifest field, S3 name.
_HEADERS = (
    ("content_type", "ContentType"),
    ("content_encoding", "ContentEncoding"),
    ("cache_control", "CacheControl"),
    ("content_disposition", "ContentDisposition"),
)
EXPECTED_ERRORS = (
    BackupArtifactError,
    BotoCoreError,
    ClientError,
    OSError,
    ValueError,
)


class ConfigurationError(ValueError):
    """The environment does not describe a backup that can run."""


class DamagedBackup(BackupArtifactError):
    """A stored backup file is missing or no longer matches its checksum."""


class BackupBusy(BackupArtifactError):
    """Another run is writing the files backup."""


def log(message: str, *, error: bool = False) -> None:
    stamp = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    level = "ERROR: " if error else ""
    print(f"{stamp} [backup-agent] {level}{message}", flush=True)


# ------------------------------------------------------------- configuration


@dataclass(frozen=True)
class OffHost:
    """The off-host store. ``problem`` names a configuration fault, if any."""

    endpoint_url: str
    bucket: str
    prefix: str
    region: str
    access_key_file: str
    secret_key_file: str
    ca_file: str | None
    keep: int
    problem: str | None


@dataclass(frozen=True)
class AgentConfig:
    dump_dir: Path
    file_dir: Path
    # The application database first, like the dump order.
    databases: tuple[str, ...]
    slots: tuple[int, ...]
    zone: ZoneInfo
    max_age_seconds: int
    keep: int
    poll_seconds: int
    retry_seconds: int
    grace_seconds: int
    metrics_host: str
    metrics_port: int
    bucket: str
    endpoint_url: str
    region: str
    access_key_file: str
    secret_key_file: str
    offhost: OffHost | None

    def part(self, database: str) -> str:
        return APPLICATION_PART if database == self.databases[0] else database


def _number(env: Mapping[str, str], name: str, default: int, low: int) -> int:
    text = env.get(name, "").strip() or str(default)
    if not text.isdigit() or int(text) < low:
        raise ConfigurationError(f"{name} must be a whole number of at least {low}")
    return int(text)


def _slots(text: str) -> tuple[int, ...]:
    slots = []
    for item in text.split():
        match = _TIME_OF_DAY.fullmatch(item)
        if match is None:
            raise ConfigurationError("DB_BACKUP_TIMES entries must look like 02:00")
        slots.append(int(match[1]) * 3600 + int(match[2]) * 60)
    if not slots:
        raise ConfigurationError("DB_BACKUP_TIMES names no time")
    return tuple(sorted(set(slots)))


def longest_gap_seconds(slots: tuple[int, ...]) -> int:
    """The longest wait between two slots, like ``backup.sh`` computes it."""
    later = [*slots[1:], slots[0] + 86400]
    return max(end - start for start, end in zip(slots, later, strict=True))


def latest_slot(config: AgentConfig, now: float) -> float:
    """Epoch time of the most recent scheduled slot at or before ``now``."""
    today = datetime.fromtimestamp(now, config.zone).date()
    candidates = [
        (
            datetime.combine(day, datetime.min.time(), config.zone)
            + timedelta(seconds=slot)
        ).timestamp()
        for day in (today - timedelta(days=1), today)
        for slot in config.slots
    ]
    return max(moment for moment in candidates if moment <= now)


def _offhost(env: Mapping[str, str], keep: int) -> OffHost | None:
    endpoint = env.get("BACKUP_OFFHOST_ENDPOINT_URL", "").strip()
    bucket = env.get("BACKUP_OFFHOST_BUCKET", "").strip()
    if not endpoint and not bucket:
        return None
    prefix = env.get("BACKUP_OFFHOST_PREFIX", "").strip().strip("/")
    prefix = prefix or "university-backup"
    access = env.get("BACKUP_OFFHOST_ACCESS_KEY_ID_FILE", "").strip()
    secret = env.get("BACKUP_OFFHOST_SECRET_ACCESS_KEY_FILE", "").strip()
    parsed = urlsplit(endpoint)
    problem = None
    if not endpoint or not bucket:
        problem = "set both BACKUP_OFFHOST_ENDPOINT_URL and BACKUP_OFFHOST_BUCKET"
    elif (
        parsed.scheme != "https"
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
    ):
        problem = "BACKUP_OFFHOST_ENDPOINT_URL must be an https URL without credentials"
    elif not access or not secret:
        problem = "set both off-host credential files"
    return OffHost(
        endpoint_url=endpoint,
        bucket=bucket,
        prefix=prefix,
        region=env.get("BACKUP_OFFHOST_REGION", "").strip() or "us-east-1",
        access_key_file=access,
        secret_key_file=secret,
        ca_file=env.get("BACKUP_OFFHOST_CA_FILE", "").strip() or None,
        keep=_number(env, "BACKUP_OFFHOST_KEEP", keep, 0),
        problem=problem,
    )


def load_config(env: Mapping[str, str]) -> AgentConfig:
    application = env.get("PGDATABASE", "").strip()
    services = env.get(
        "DB_BACKUP_SERVICE_DATABASES", "spicedb temporal temporal_visibility"
    ).split()
    databases = (application, *services)
    if not all(_DATABASE_NAME.fullmatch(name) for name in databases):
        raise ConfigurationError("PGDATABASE and the service databases must be names")
    slots = _slots(env.get("DB_BACKUP_TIMES", "").strip() or "02:00 14:00")
    zone_name = env.get("DB_BACKUP_TIMEZONE", "").strip() or "Europe/Moscow"
    try:
        zone = ZoneInfo(zone_name)
    except (ZoneInfoNotFoundError, ValueError):
        raise ConfigurationError(f"unknown time zone {zone_name}") from None
    keep = _number(env, "DB_BACKUP_KEEP", 14, 1)
    return AgentConfig(
        dump_dir=Path(env.get("DB_BACKUP_DIR", "").strip() or "/backups"),
        file_dir=Path(env.get("FILE_BACKUP_DIR", "").strip() or "/file-backups"),
        databases=databases,
        slots=slots,
        zone=zone,
        max_age_seconds=_number(
            env, "DB_BACKUP_MAX_AGE_SECONDS", longest_gap_seconds(slots) + 3600, 1
        ),
        keep=keep,
        poll_seconds=_number(env, "BACKUP_AGENT_POLL_SECONDS", 60, 1),
        retry_seconds=_number(env, "DB_BACKUP_RETRY_DELAY_SECONDS", 300, 1),
        grace_seconds=_number(env, "BACKUP_AGENT_GRACE_SECONDS", 1800, 0),
        metrics_host=env.get("BACKUP_METRICS_HOST", "").strip() or "127.0.0.1",
        metrics_port=_number(env, "BACKUP_METRICS_PORT", 9103, 1),
        bucket=env.get("STORAGE_S3_BUCKET", "").strip() or "uploads",
        endpoint_url=env.get("STORAGE_S3_ENDPOINT_URL", "").strip()
        or "http://minio:9000",
        region=env.get("STORAGE_S3_REGION", "").strip() or "us-east-1",
        access_key_file=env.get("STORAGE_S3_ACCESS_KEY_ID_FILE", "").strip(),
        secret_key_file=env.get("STORAGE_S3_SECRET_ACCESS_KEY_FILE", "").strip(),
        offhost=_offhost(env, keep),
    )


def _secret(path: str, label: str) -> str:
    try:
        value = Path(path).read_text(encoding="utf-8").strip() if path else ""
    except OSError:
        raise ConfigurationError(f"the {label} file is unreadable") from None
    if not value:
        raise ConfigurationError(f"the {label} file is missing or empty")
    return value


def source_settings(config: AgentConfig) -> S3Settings:
    """The uploads bucket of the stack's own object store."""
    return S3Settings(
        endpoint_url=config.endpoint_url,
        bucket=config.bucket,
        prefix="",
        region=config.region,
        access_key_id=_secret(config.access_key_file, "object storage access key"),
        secret_access_key=_secret(config.secret_key_file, "object storage secret key"),
    )


@asynccontextmanager
async def offhost_client(offhost: OffHost) -> AsyncIterator[Any]:
    if offhost.problem is not None:
        raise ConfigurationError(offhost.problem)
    access_key = _secret(offhost.access_key_file, "off-host access key")
    secret_key = _secret(offhost.secret_key_file, "off-host secret key")
    async with aioboto3.Session().client(
        "s3",
        endpoint_url=offhost.endpoint_url,
        region_name=offhost.region,
        aws_access_key_id=access_key,
        aws_secret_access_key=secret_key,
        # Never the stack's internal CA bundle (AWS_CA_BUNDLE): the off-host
        # store is verified against the public roots or its own CA file.
        verify=offhost.ca_file or True,
        # S3-compatible stores differ in checksum support; every upload is read
        # back and compared by SHA-256 instead.
        config=Config(
            connect_timeout=20,
            read_timeout=120,
            retries={"max_attempts": 3, "mode": "standard"},
            request_checksum_calculation="when_required",
            response_checksum_validation="when_required",
        ),
    ) as client:
        yield client


# --------------------------------------------------------------- status files


@dataclass(frozen=True)
class Success:
    epoch: int
    name: str
    # When the backup started; equal to ``epoch`` for database dumps.
    started: int


def _words(path: Path) -> list[str]:
    try:
        return path.read_text(encoding="utf-8").split()
    except FileNotFoundError:
        return []


def read_success(directory: Path, part: str) -> Success | None:
    words = _words(directory / f".last-success-{part}")
    if len(words) < 2 or not words[0].isdigit():
        return None
    if int(words[0]) > time.time() + CLOCK_SKEW_SECONDS:
        return None
    started = words[2] if len(words) > 2 and words[2].isdigit() else words[0]
    return Success(int(words[0]), words[1], int(started))


def read_result(directory: Path, part: str) -> bool | None:
    words = _words(directory / f".last-result-{part}")
    if len(words) != 2 or words[1] not in {"ok", "failed"}:
        return None
    return words[1] == "ok"


def write_atomically(path: Path, text: str) -> None:
    temporary = path.with_name(f".{path.name.lstrip('.')}.new")
    try:
        temporary.write_text(text, encoding="utf-8")
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def record_result(config: AgentConfig, part: str, succeeded: bool) -> None:
    marker = config.file_dir / f".last-result-{part}"
    outcome = "ok" if succeeded else "failed"
    try:
        write_atomically(marker, f"{int(time.time())} {outcome}\n")
    except OSError as error:
        log(f"cannot record the {part} result: {error}", error=True)
        # Never leave an older "ok" standing: a success without a result reads
        # as failed.
        with suppress(OSError):
            marker.unlink(missing_ok=True)


if sys.platform == "win32":
    import msvcrt

    def _lock_file(handle: BinaryIO) -> None:
        msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)

else:
    import fcntl

    def _lock_file(handle: BinaryIO) -> None:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)


@contextmanager
def exclusive(config: AgentConfig) -> Iterator[None]:
    """One writer of the files backup at a time; closing the file releases it."""
    with (config.file_dir / ".lock").open("a+b") as handle:
        handle.seek(0)
        try:
            _lock_file(handle)
        except OSError:
            raise BackupBusy("another files backup is running") from None
        yield


def _last_success_name(directory: Path, part: str) -> str | None:
    """The copy that the last successful backup wrote, however it is dated."""
    words = _words(directory / f".last-success-{part}")
    return words[1] if len(words) > 1 else None


def database_success(config: AgentConfig, database: str) -> Success | None:
    return read_success(config.dump_dir, database)


def _state(
    directory: Path, marker: str, part: str
) -> tuple[str, Success | None, bool | None]:
    success = read_success(directory, marker)
    outcome = read_result(directory, marker)
    if outcome is None and success is not None:
        outcome = False  # the latest attempt could not record its result
    return part, success, outcome


def part_states(config: AgentConfig) -> list[tuple[str, Success | None, bool | None]]:
    states = [
        _state(config.dump_dir, database, config.part(database))
        for database in config.databases
    ]
    parts = [FILES_PART, *([OFFHOST_PART] if config.offhost else [])]
    states.extend(_state(config.file_dir, part, part) for part in parts)
    return states


def first_seen(config: AgentConfig) -> int:
    """When this stack's backups were first watched; ages of new parts start here."""
    words = _words(config.file_dir / ".since")
    now = int(time.time())
    if words and words[0].isdigit() and int(words[0]) <= now + CLOCK_SKEW_SECONDS:
        return int(words[0])
    try:
        write_atomically(config.file_dir / ".since", f"{now}\n")
    except OSError as error:
        # A full disk must not stop the metrics that report it.
        log(f"cannot record the first watch time: {error}", error=True)
    return now


class BackupCollector(Collector):
    """Read the status files at every scrape; no state of its own."""

    def __init__(self, config: AgentConfig, since: int) -> None:
        self._config = config
        self._since = since

    def collect(self) -> Iterable[Metric]:
        timestamp = GaugeMetricFamily(
            "ue_backup_last_success_timestamp_seconds",
            "Unix time of the latest successful backup of a part, 0 if none.",
            labels=["part"],
        )
        age = GaugeMetricFamily(
            "ue_backup_last_success_age_seconds",
            "Seconds since the latest successful backup of a part, or since the "
            "backups were first watched if it never succeeded.",
            labels=["part"],
        )
        result = GaugeMetricFamily(
            "ue_backup_last_result",
            "Result of the latest backup attempt of a part: 1 ok, 0 failed.",
            labels=["part"],
        )
        now = time.time()
        for part, success, outcome in part_states(self._config):
            timestamp.add_metric([part], success.epoch if success else 0)
            since = success.epoch if success else self._since
            age.add_metric([part], max(0.0, now - since))
            if outcome is not None:
                result.add_metric([part], 1 if outcome else 0)
        limit = GaugeMetricFamily(
            "ue_backup_max_age_seconds",
            "A backup older than this is stale: the longest gap between two "
            "slots plus one hour.",
            value=self._config.max_age_seconds,
        )
        return (timestamp, age, result, limit)


# ------------------------------------------------------------- files snapshot


@dataclass(frozen=True)
class StoredObject:
    key: str
    size: int
    sha256: str
    etag: str
    content_type: str | None = None
    content_encoding: str | None = None
    cache_control: str | None = None
    content_disposition: str | None = None


@dataclass(frozen=True)
class FilesManifest:
    created_at: str
    bucket: str
    # The newest dump of each database known when the snapshot started.
    database_dumps: dict[str, str]
    objects: tuple[StoredObject, ...]
    # The place of the snapshot among the others: its start time, or one more than
    # the snapshot before it where the clock has been set back since.
    sequence: int = 0
    version: int = MANIFEST_VERSION

    def to_json(self) -> str:
        return json.dumps(asdict(self), indent=1, sort_keys=True) + "\n"


def _stored_object(value: Any) -> StoredObject:
    if not isinstance(value, dict):
        raise BackupArtifactError("files manifest: an object entry is not a mapping")
    try:
        entry = StoredObject(**value)
    except TypeError:
        raise BackupArtifactError("files manifest: unexpected object fields") from None
    _validate_object_key(entry.key)
    if (
        type(entry.size) is not int
        or entry.size < 0
        or not _SHA256.fullmatch(str(entry.sha256))
        or not isinstance(entry.etag, str)
        or any(
            not isinstance(getattr(entry, field), str | None) for field, _ in _HEADERS
        )
    ):
        raise BackupArtifactError("files manifest: an object entry is invalid")
    return entry


def parse_manifest(payload: str) -> FilesManifest:
    try:
        value = json.loads(payload)
    except json.JSONDecodeError:
        raise BackupArtifactError("files manifest is not JSON") from None
    if (
        not isinstance(value, dict)
        or value.get("version") != MANIFEST_VERSION
        or not isinstance(value.get("created_at"), str)
        or not isinstance(value.get("bucket"), str)
        or not isinstance(value.get("database_dumps"), dict)
        or not isinstance(value.get("objects"), list)
        or type(value.get("sequence", 0)) is not int
    ):
        raise BackupArtifactError("files manifest has an unsupported layout")
    return FilesManifest(
        created_at=value["created_at"],
        bucket=value["bucket"],
        database_dumps={str(k): str(v) for k, v in value["database_dumps"].items()},
        objects=tuple(_stored_object(item) for item in value["objects"]),
        sequence=value.get("sequence", 0),
    )


def read_manifest(path: Path) -> FilesManifest:
    return parse_manifest(path.read_text(encoding="utf-8"))


def _named_time(name: str) -> int:
    """The UTC time in a dump or manifest name, as epoch seconds; 0 without one."""
    match = _NAME_STAMP.search(name)
    if match is None:
        return 0
    try:
        moment = datetime.strptime(match[1], "%Y%m%dT%H%M%SZ").replace(tzinfo=UTC)
    except ValueError:
        return 0
    return int(moment.timestamp())


def _recorded_sequence(payload: str | bytes) -> int | None:
    """The sequence number written in a manifest, if it can still be read."""
    try:
        value = json.loads(payload).get("sequence")
    except (AttributeError, ValueError):
        return None
    return value if type(value) is int and value > 0 else None


def _sequence(payload: str | bytes, name: str) -> int:
    """The sequence number of a manifest; one without it is placed by its name."""
    recorded = _recorded_sequence(payload)
    return _named_time(name) if recorded is None else recorded


def _file_order(path: Path) -> tuple[int, str]:
    try:
        payload = path.read_bytes()
    except OSError:
        payload = b""
    return _sequence(payload, path.name), path.name


def manifest_names(directory: Path) -> list[str]:
    """Manifest file names, oldest snapshot first.

    The order is that of ``FilesManifest.sequence``, which only grows, so a name
    written while the clock was wrong cannot pose as the latest snapshot.
    """
    if not directory.is_dir():
        return []
    found = (item for item in directory.iterdir() if MANIFEST_NAME.fullmatch(item.name))
    return [item.name for item in sorted(found, key=_file_order)]


def blob_path(files_root: Path, sha256: str) -> Path:
    return files_root / "blobs" / sha256[:2] / sha256


def _complete(files_root: Path, entry: StoredObject) -> bool:
    path = blob_path(files_root, entry.sha256)
    return path.is_file() and path.stat().st_size == entry.size


async def _fetch_object(
    client: Any, bucket: str, key: str, files_root: Path
) -> StoredObject | None:
    """Download one object into the blob store; None if it was deleted meanwhile."""
    try:
        response = await client.get_object(Bucket=bucket, Key=key)
    except ClientError as error:
        if error.response.get("Error", {}).get("Code") in {"NoSuchKey", "404"}:
            return None
        raise
    body = response["Body"]
    temporary = files_root / "blobs" / f".partial-{uuid.uuid4().hex}"
    digest = hashlib.sha256()
    size = 0
    try:
        with temporary.open("xb") as stream:
            while chunk := await _read_body(body, CHUNK_SIZE):
                stream.write(chunk)
                digest.update(chunk)
                size += len(chunk)
        if size != response["ContentLength"]:
            raise BackupArtifactError("an object was truncated while it was read")
        sha256 = digest.hexdigest()
        target = blob_path(files_root, sha256)
        target.parent.mkdir(mode=0o750, exist_ok=True)
        # Always replaced: this copy is verified, a stored one may have rotted.
        temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)
        await _close_body(body)
    return StoredObject(
        key=key,
        size=size,
        sha256=sha256,
        etag=str(response["ETag"]),
        content_type=response.get("ContentType"),
        content_encoding=response.get("ContentEncoding"),
        cache_control=response.get("CacheControl"),
        content_disposition=response.get("ContentDisposition"),
    )


def prune_files(files_root: Path, keep: int) -> None:
    """Keep the newest ``keep`` manifests and every blob that one of them names."""
    manifests = files_root / "manifests"
    names = manifest_names(manifests)
    for name in names[:-keep]:
        (manifests / name).unlink()
    # An unreadable kept manifest stops here, before any blob is removed.
    referenced = {
        entry.sha256
        for name in names[-keep:]
        for entry in read_manifest(manifests / name).objects
    }
    for blob in (files_root / "blobs").glob("*/*"):
        if _SHA256.fullmatch(blob.name) and blob.name not in referenced:
            blob.unlink()
    for leftover in (files_root / "blobs").glob(".partial-*"):
        leftover.unlink()


def damaged_blobs(files_root: Path) -> set[str]:
    """Names of the stored blobs whose content no longer matches their name."""
    return {
        blob.name
        for blob in (files_root / "blobs").glob("*/*")
        if _SHA256.fullmatch(blob.name) and sha256_file(blob) != blob.name
    }


def latest_manifest(files_root: Path) -> FilesManifest | None:
    """The newest readable manifest: the last snapshot that was accepted."""
    manifests = files_root / "manifests"
    for name in reversed(manifest_names(manifests)):
        try:
            return read_manifest(manifests / name)
        except (BackupArtifactError, OSError, ValueError) as error:
            log(f"ignoring the files manifest {name}: {error}", error=True)
    return None


def collapsed_objects(previous: FilesManifest, keys: set[str]) -> int:
    """How many objects of ``previous`` are gone, if that is a collapse; else 0."""
    total = len(previous.objects)
    lost = sum(entry.key not in keys for entry in previous.objects)
    if total and (
        lost == total or (total >= COLLAPSE_MINIMUM_OBJECTS and lost * 2 > total)
    ):
        return lost
    return 0


def _unchanged_candidates(
    files_root: Path, previous: FilesManifest | None, damaged: set[str]
) -> dict[tuple[str, str, int], StoredObject]:
    """Objects of the last snapshot, by key, ETag and size, whose blob is sound."""
    if previous is None:
        return {}
    return {
        (entry.key, entry.etag, entry.size): entry
        for entry in previous.objects
        if entry.sha256 not in damaged and _complete(files_root, entry)
    }


async def snapshot_files(config: AgentConfig, *, accept_loss: bool = False) -> str:
    """Write one manifest of the uploads bucket and the blobs it needs."""
    started = int(time.time())
    stamp = datetime.fromtimestamp(started, UTC).strftime("%Y%m%dT%H%M%SZ")
    manifests = config.file_dir / "manifests"
    manifests.mkdir(mode=0o750, exist_ok=True)
    (config.file_dir / "blobs").mkdir(mode=0o750, exist_ok=True)
    dumps = {
        database: success.name
        for database in config.databases
        if (success := database_success(config, database))
    }
    newest = manifest_names(manifests)[-1:]
    sequence = max([started, *(_file_order(manifests / n)[0] + 1 for n in newest)])
    previous = latest_manifest(config.file_dir)
    damaged = damaged_blobs(config.file_dir)
    for name in sorted(damaged):
        log(f"the stored blob {name} is damaged", error=True)
    known = _unchanged_candidates(config.file_dir, previous, damaged)
    settings = source_settings(config)
    objects: list[StoredObject] = []
    downloaded = 0
    async with s3_client(settings) as client:
        inventory = await _list_current_objects(client, settings.bucket)
        if previous is not None and not accept_loss:
            lost = collapsed_objects(previous, {item["Key"] for item in inventory})
            if lost:
                raise BackupArtifactError(
                    f"the {settings.bucket} bucket lost {lost} of the "
                    f"{len(previous.objects)} objects of the last snapshot; the old "
                    "backups are kept. Restore the objects, or confirm a "
                    "deliberate deletion with `accept-files`"
                )
        for listed in inventory:
            key, etag, size = listed["Key"], listed["ETag"], listed["Size"]
            stored = known.get((key, etag, size))
            if stored is None:
                stored = await _fetch_object(
                    client, settings.bucket, key, config.file_dir
                )
                downloaded += stored is not None
            if stored is not None:
                objects.append(stored)
    manifest = FilesManifest(
        created_at=datetime.fromtimestamp(started, UTC).isoformat(),
        bucket=settings.bucket,
        database_dumps=dumps,
        objects=tuple(objects),
        sequence=sequence,
    )
    taken_names: set[str] = set()
    if last_name := _last_success_name(config.file_dir, FILES_PART):
        taken_names.add(last_name)
    if config.offhost is not None:
        manifest_prefix = f"{config.offhost.prefix}/files/manifests/"
        taken_names.update(
            key.removeprefix(manifest_prefix)
            for key in _read_verified(config, config.offhost)
            if key.startswith(manifest_prefix)
        )
    name = f"files-{stamp}.json"
    suffix = 2
    while (manifests / name).exists() or name in taken_names:
        name = f"files-{stamp}-{suffix}.json"
        suffix += 1
    write_atomically(manifests / name, manifest.to_json())
    write_atomically(
        config.file_dir / f".last-success-{FILES_PART}",
        f"{int(time.time())} {name} {started}\n",
    )
    prune_files(config.file_dir, config.keep)
    total = sum(entry.size for entry in objects)
    log(
        f"files backup complete: {name}, {len(objects)} objects, {total} bytes, "
        f"{downloaded} downloaded"
    )
    broken = sorted(
        name
        for name in damaged
        if (blob := blob_path(config.file_dir, name)).is_file()
        and sha256_file(blob) != name
    )
    if broken:
        # The new snapshot is sound; an older one that names these blobs is not.
        raise DamagedBackup(
            f"{len(broken)} stored blobs of older snapshots are damaged and the "
            f"source no longer has their content: {', '.join(broken[:5])}"
        )
    return name


# ------------------------------------------------------------- off-host copy


async def _list_prefix(client: Any, bucket: str, prefix: str) -> dict[str, int]:
    """Key and size of every object under ``prefix/`` in the off-host bucket."""
    found: dict[str, int] = {}
    token: str | None = None
    while True:
        request: dict[str, Any] = {"Bucket": bucket, "Prefix": f"{prefix}/"}
        if token is not None:
            request["ContinuationToken"] = token
        page = await client.list_objects_v2(**request)
        for entry in page.get("Contents", []):
            found[entry["Key"]] = entry["Size"]
        if not page.get("IsTruncated"):
            return found
        token = page["NextContinuationToken"]


async def _download(client: Any, bucket: str, key: str, target: Path | None) -> str:
    """Stream an object, optionally into ``target``, and return its SHA-256."""
    response = await client.get_object(Bucket=bucket, Key=key)
    body = response["Body"]
    digest = hashlib.sha256()
    stream = target.open("wb") if target is not None else None
    try:
        while chunk := await _read_body(body, CHUNK_SIZE):
            digest.update(chunk)
            if stream is not None:
                stream.write(chunk)
    finally:
        if stream is not None:
            stream.close()
        await _close_body(body)
    return digest.hexdigest()


def _store_identity(offhost: OffHost) -> str:
    return f"{offhost.endpoint_url}/{offhost.bucket}/{offhost.prefix}"


def _read_verified(config: AgentConfig, offhost: OffHost) -> dict[str, int]:
    """Keys of this store that were read back and matched, with their sizes.

    A missing or damaged record only costs another read back.
    """
    try:
        value = json.loads(
            (config.file_dir / _VERIFIED_RECORD).read_text(encoding="utf-8")
        )
    except (FileNotFoundError, json.JSONDecodeError):
        return {}
    if not isinstance(value, dict) or value.get("store") != _store_identity(offhost):
        return {}
    keys = value.get("keys")
    if not isinstance(keys, dict):
        return {}
    return {str(key): size for key, size in keys.items() if type(size) is int}


async def _publish(
    client: Any,
    offhost: OffHost,
    key: str,
    path: Path,
    present: dict[str, int],
    verified: dict[str, int],
    expected: str | None = None,
) -> bool:
    """Upload ``path`` if the store lacks it and read it back; True if uploaded.

    ``expected`` is a checksum recorded apart from the file (a blob's name, a
    dump's ``.sha256``). A file that fails it is never uploaded and never causes a
    deletion. An object counts only once a read back matched, so one that failed it
    is never taken for a good copy by a later run.
    """
    size = path.stat().st_size if path.is_file() else None
    if (
        key in verified
        and present.get(key) == verified[key]
        and size in (None, verified[key])
    ):
        return False
    if size is None:
        raise DamagedBackup(f"{path.name} is missing")
    actual = sha256_file(path)
    if expected is not None and actual != expected:
        raise DamagedBackup(f"{path.name} fails its checksum")
    upload = present.get(key) != size
    if upload:
        await _upload_file_create_only(client, offhost.bucket, key, path)
    if await _download(client, offhost.bucket, key, None) != actual:
        # Removed so that the next run uploads it again: our own bad upload, or a
        # stored copy that a verified file contradicts. Without a recorded checksum
        # an older copy may be the good one, so it stays. A key that may not delete
        # keeps failing here instead.
        if upload or expected is not None:
            await client.delete_object(Bucket=offhost.bucket, Key=key)
        raise BackupArtifactError(f"the off-host object {key} differs from its source")
    present[key] = verified[key] = size
    return upload


async def _copy_dump(
    client: Any,
    offhost: OffHost,
    dump: Path,
    present: dict[str, int],
    verified: dict[str, int],
) -> bool:
    checksum = dump.with_name(f"{dump.name}.sha256")
    try:
        expected = checksum.read_text(encoding="utf-8").split()[0]
    except (OSError, IndexError, ValueError):
        raise DamagedBackup(f"{checksum.name} is unreadable") from None
    key = f"{offhost.prefix}/databases/{dump.name}"
    if (
        verified.get(key) != dump.stat().st_size or f"{key}.sha256" not in verified
    ) and sha256_file(dump) != expected:
        raise DamagedBackup(f"{dump.name} fails its checksum")
    await _publish(client, offhost, f"{key}.sha256", checksum, present, verified)
    return await _publish(client, offhost, key, dump, present, verified, expected)


def _dump_files(config: AgentConfig, database: str) -> list[Path]:
    """The published dumps of one database, oldest first."""
    pattern = re.compile(rf"^{re.escape(database)}-\d{{8}}T\d{{6}}Z\.dump$")
    return sorted(
        item for item in config.dump_dir.iterdir() if pattern.fullmatch(item.name)
    )


def _expired_dumps(names: Iterable[str], keep: int, newest: str | None) -> list[str]:
    """The dumps that retention may drop; ``keep`` 0 drops none.

    A name dated in the future comes from a wrong clock and says nothing about the
    age of its dump: it is neither counted nor dropped. ``newest``, the last
    successful dump, always stays.
    """
    if not keep:
        return []
    limit = time.time() + CLOCK_SKEW_SECONDS
    dated = sorted(name for name in names if _named_time(name) <= limit)
    return [name for name in dated[:-keep] if name != newest]


async def _prune_offhost(
    client: Any,
    config: AgentConfig,
    offhost: OffHost,
    present: dict[str, int],
    verified: dict[str, int],
) -> None:
    """Keep the newest dumps per database and manifests, and the blobs they name.

    Only objects this installation uploaded or read back are deleted: a rebuilt
    server must not push out the backups of the one it replaces.
    """
    if not offhost.keep:
        return
    doomed: list[str] = []
    base = f"{offhost.prefix}/databases/"
    for database in config.databases:
        pattern = re.compile(rf"^{re.escape(database)}-\d{{8}}T\d{{6}}Z\.dump$")
        own = [key.removeprefix(base) for key in verified if key in present]
        for name in _expired_dumps(
            filter(pattern.fullmatch, own),
            offhost.keep,
            _last_success_name(config.dump_dir, database),
        ):
            key = base + name
            doomed.extend(x for x in (key, f"{key}.sha256") if x in present)
    base = f"{offhost.prefix}/files/manifests/"
    order: dict[str, tuple[int, str]] = {}
    contents: dict[str, tuple[StoredObject, ...]] = {}
    unreadable: dict[str, Exception] = {}
    for key in present:
        name = key.removeprefix(base)
        if not key.startswith(base) or not MANIFEST_NAME.fullmatch(name):
            continue
        response = await client.get_object(Bucket=offhost.bucket, Key=key)
        payload = await _read_body(response["Body"])
        await _close_body(response["Body"])
        order[key] = _sequence(payload, name), name
        try:
            contents[key] = parse_manifest(payload.decode()).objects
        except (BackupArtifactError, ValueError) as error:
            unreadable[key] = error
    own = sorted((key for key in order if key in verified), key=order.__getitem__)
    newest = f"{base}{_last_success_name(config.file_dir, FILES_PART)}"
    expired = {key for key in own[: -offhost.keep] if key != newest}
    referenced: set[str] | None = {
        entry.sha256
        for key, entries in contents.items()
        if key not in expired
        for entry in entries
    }
    for key, problem in unreadable.items():
        if key not in expired:
            log(f"keeping every off-host blob, {key} is unreadable: {problem}")
            referenced = None
    doomed.extend(sorted(expired))
    blobs = f"{offhost.prefix}/files/blobs/"
    if referenced is not None:
        doomed.extend(
            key
            for key in present
            if key.startswith(blobs)
            and key in verified
            and key[len(blobs) :] not in referenced
        )
    for key in doomed:
        await client.delete_object(Bucket=offhost.bucket, Key=key)
        del present[key]


async def copy_offhost(config: AgentConfig) -> str:
    offhost = config.offhost
    if offhost is None:
        raise ConfigurationError("no off-host store is configured")
    started = int(time.time())
    uploaded = 0
    # Older backups than the store retains are not uploaded again (0 keeps all).
    newest = slice(-offhost.keep if offhost.keep else None, None)
    old_dumps = {
        name
        for database in config.databases
        for name in _expired_dumps(
            (dump.name for dump in _dump_files(config, database)),
            offhost.keep,
            _last_success_name(config.dump_dir, database),
        )
    }
    verified = _read_verified(config, offhost)
    damaged: set[str] = set()
    async with offhost_client(offhost) as client:
        present = await _list_prefix(client, offhost.bucket, offhost.prefix)
        try:
            for database in config.databases:
                for dump in _dump_files(config, database):
                    if dump.name in old_dumps:
                        continue
                    try:
                        uploaded += await _copy_dump(
                            client, offhost, dump, present, verified
                        )
                    except DamagedBackup as error:
                        damaged.add(str(error))
            manifests = config.file_dir / "manifests"
            for name in manifest_names(manifests)[newest]:
                key = f"{offhost.prefix}/files/manifests/{name}"
                if key in verified and key in present:
                    continue
                try:
                    entries = read_manifest(manifests / name).objects
                except (BackupArtifactError, ValueError) as error:
                    damaged.add(f"{name}: {error}")
                    continue
                complete = True
                for entry in entries:
                    try:
                        uploaded += await _publish(
                            client,
                            offhost,
                            f"{offhost.prefix}/files/blobs/{entry.sha256}",
                            blob_path(config.file_dir, entry.sha256),
                            present,
                            verified,
                            entry.sha256,
                        )
                    except DamagedBackup as error:
                        damaged.add(str(error))
                        complete = False
                if complete:
                    # Published after its blobs, so a listed manifest is complete.
                    uploaded += await _publish(
                        client, offhost, key, manifests / name, present, verified
                    )
            if not damaged:
                await _prune_offhost(client, config, offhost, present, verified)
        finally:
            write_atomically(
                config.file_dir / _VERIFIED_RECORD,
                json.dumps(
                    {
                        "store": _store_identity(offhost),
                        "keys": {
                            key: size
                            for key, size in verified.items()
                            if key in present
                        },
                    }
                ),
            )
    if damaged:
        for problem in sorted(damaged):
            log(problem, error=True)
        raise DamagedBackup(
            f"{len(damaged)} local backup files are damaged; the rest was copied and "
            f"nothing was pruned: {'; '.join(sorted(damaged)[:10])}"
        )
    write_atomically(
        config.file_dir / f".last-success-{OFFHOST_PART}",
        f"{int(time.time())} {offhost.bucket} {started}\n",
    )
    log(f"off-host copy complete: {uploaded} new objects")
    return offhost.bucket


async def fetch_offhost(config: AgentConfig, destination: Path) -> None:
    """Download the whole off-host prefix in the layout that a restore reads.

    A damaged object does not stop the others; the run fails after naming each.
    """
    offhost = config.offhost
    if offhost is None:
        raise ConfigurationError("no off-host store is configured")
    bad: list[str] = []
    async with offhost_client(offhost) as client:
        present = await _list_prefix(client, offhost.bucket, offhost.prefix)
        for key, size in sorted(present.items()):
            relative = key.removeprefix(f"{offhost.prefix}/")
            _validate_object_key(relative)
            parts = relative.split("/")
            if parts[:2] == ["files", "blobs"] and len(parts) == 3:
                target = blob_path(destination / "files", parts[2])
                expected: str | None = parts[2]
            else:
                target = destination.joinpath(*parts)
                expected = None
            if (
                target.is_file()
                and target.stat().st_size == size
                and (expected is None or sha256_file(target) == expected)
            ):
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            temporary = target.with_name(f".{target.name}.partial")
            try:
                digest = await _download(client, offhost.bucket, key, temporary)
            except (BackupArtifactError, BotoCoreError, ClientError) as error:
                temporary.unlink(missing_ok=True)
                bad.append(f"{relative} cannot be read ({type(error).__name__})")
                continue
            if expected is not None and digest != expected:
                temporary.unlink()
                bad.append(f"{relative} fails its checksum")
                continue
            temporary.replace(target)
    for dump in sorted((destination / "databases").glob("*.dump")):
        checksum = dump.with_name(f"{dump.name}.sha256")
        try:
            sound = sha256_file(dump) == checksum.read_text("utf-8").split()[0]
        except (OSError, IndexError, ValueError):
            sound = False
        if not sound:
            # Renamed, so that no restore command picks it up.
            dump.replace(dump.with_name(f"{dump.name}.damaged"))
            bad.append(f"databases/{dump.name} fails its checksum")
    log(f"fetched the off-host copy into {destination}")
    if bad:
        for problem in bad:
            log(problem, error=True)
        raise DamagedBackup(
            f"{len(bad)} fetched objects are damaged: {'; '.join(bad[:10])}"
        )


async def restore_files(config: AgentConfig, source: Path, name: str | None) -> None:
    """Upload the objects of one manifest into the empty uploads bucket."""
    # Restoring from the live directory must not race a pruning snapshot.
    own = source.resolve() == config.file_dir.resolve()
    with exclusive(config) if own else nullcontext():
        await _restore_files(config, source, name)


def _latest_manifest_to_restore(manifests: Path, names: list[str]) -> str:
    """The manifest taken last, for a restore that names none.

    A damaged manifest is never passed over in silence when it is, or may be, the
    latest: one without a readable sequence number is placed by its name, which a
    wrong clock can have dated too early.
    """
    readable: list[str] = []
    suspects: list[str] = []
    for name in names:
        try:
            read_manifest(manifests / name)
        except (BackupArtifactError, OSError, ValueError):
            try:
                placed = _recorded_sequence((manifests / name).read_bytes())
            except OSError:
                placed = None
            if name == names[-1] or placed is None:
                suspects.append(name)
        else:
            readable.append(name)
    if suspects:
        raise BackupArtifactError(
            f"damaged and possibly the latest: {', '.join(suspects)}; nothing was "
            "restored. Choose a manifest with --manifest (readable, newest first: "
            f"{', '.join(reversed(readable[-3:])) or 'none'})"
        )
    chosen = names[-1]
    dated = max(names, key=_named_time)
    reason = "it was taken last"
    if _named_time(dated) > _named_time(chosen):
        reason += f"; {dated} carries a later date from a wrong clock"
    log(f"restoring {chosen}: {reason}")
    return chosen


async def _restore_files(config: AgentConfig, source: Path, name: str | None) -> None:
    names = manifest_names(source / "manifests")
    if name is None:
        if not names:
            raise BackupArtifactError("there is no files manifest to restore")
        name = _latest_manifest_to_restore(source / "manifests", names)
    elif name in names:
        log(f"restoring {name}: chosen with --manifest")
    else:
        raise BackupArtifactError("no such files manifest")
    manifest = read_manifest(source / "manifests" / name)
    # Verify every blob before the first upload, so nothing is restored partially
    # because of a damaged backup.
    for entry in manifest.objects:
        path = blob_path(source, entry.sha256)
        if not path.is_file() or sha256_file(path) != entry.sha256:
            raise BackupArtifactError(f"the blob of {entry.key} is missing or damaged")
    settings = source_settings(config)
    async with s3_client(settings) as client:
        if await _list_current_objects(client, settings.bucket):
            raise BackupArtifactError("the uploads bucket is not empty")
        await _require_empty_restore_bucket(client, settings.bucket, "")
        for entry in manifest.objects:
            headers = {
                field: value
                for field, _ in _HEADERS
                if (value := getattr(entry, field)) is not None
            }
            await _upload_file_create_only(
                client,
                settings.bucket,
                entry.key,
                blob_path(source, entry.sha256),
                **headers,
            )
    log(f"restored {len(manifest.objects)} objects from {name} into {settings.bucket}")


# ----------------------------------------------------------------- schedule


def files_due(config: AgentConfig, now: float, running_since: float) -> bool:
    """After each new application dump; without one, at each slot after a grace."""
    success = read_success(config.file_dir, FILES_PART)
    application = database_success(config, config.databases[0])
    if application is not None and (
        success is None or success.started < application.epoch
    ):
        return True
    slot = latest_slot(config, now)
    if success is not None and success.started >= slot:
        return False
    return now >= max(slot, running_since) + config.grace_seconds


def offhost_due(config: AgentConfig) -> bool:
    """Whenever a local backup is newer than the latest complete off-host copy."""
    if config.offhost is None:
        return False
    local = [
        success.epoch
        for part, success, _ in part_states(config)
        if success is not None and part != OFFHOST_PART
    ]
    if not local:
        return False
    copied = read_success(config.file_dir, OFFHOST_PART)
    return copied is None or copied.started <= max(local)


async def attempt(
    config: AgentConfig,
    part: str,
    action: Callable[[AgentConfig], Awaitable[str]],
) -> bool:
    """Run one backup and record its result, also when it fails unexpectedly."""
    succeeded = False
    try:
        with exclusive(config):
            try:
                await action(config)
                succeeded = True
            except EXPECTED_ERRORS as error:
                log(
                    f"{part} backup failed: {type(error).__name__}: {error}",
                    error=True,
                )
            finally:
                record_result(config, part, succeeded)
    except BackupBusy as error:
        # Not an attempt: the run that holds the lock records its own result.
        log(f"{part} backup not started: {error}", error=True)
    except OSError as error:
        log(f"{part} backup failed: {type(error).__name__}: {error}", error=True)
        record_result(config, part, False)
    return succeeded


async def run(config: AgentConfig) -> None:
    since = first_seen(config)
    registry = CollectorRegistry()
    registry.register(BackupCollector(config, since))
    start_http_server(config.metrics_port, addr=config.metrics_host, registry=registry)
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()

    def request_stop(_signum: int, _frame: object) -> None:
        loop.call_soon_threadsafe(stop.set)

    for signum in (signal.SIGTERM, signal.SIGINT):
        signal.signal(signum, request_stop)
    offhost = "off" if config.offhost is None else config.offhost.bucket
    log(
        f"watching {', '.join(config.databases)} and the {config.bucket} bucket; "
        f"off-host copy: {offhost}; metrics on port {config.metrics_port}"
    )
    running_since = time.time()
    retry_at = {FILES_PART: 0.0, OFFHOST_PART: 0.0}
    while not stop.is_set():
        now = time.time()
        if now >= retry_at[FILES_PART] and files_due(config, now, running_since):
            if not await attempt(config, FILES_PART, snapshot_files):
                retry_at[FILES_PART] = time.time() + config.retry_seconds
        if now >= retry_at[OFFHOST_PART] and offhost_due(config):
            if not await attempt(config, OFFHOST_PART, copy_offhost):
                retry_at[OFFHOST_PART] = time.time() + config.retry_seconds
        try:
            await asyncio.wait_for(stop.wait(), config.poll_seconds)
        except TimeoutError:
            continue
    log("stopping")


async def once(config: AgentConfig) -> int:
    succeeded = await attempt(config, FILES_PART, snapshot_files)
    if config.offhost is not None:
        succeeded = await attempt(config, OFFHOST_PART, copy_offhost) and succeeded
    return 0 if succeeded else 1


async def accept_files(config: AgentConfig) -> int:
    """One files snapshot that accepts a deliberate large deletion."""
    action = partial(snapshot_files, accept_loss=True)
    return 0 if await attempt(config, FILES_PART, action) else 1


def healthcheck(config: AgentConfig) -> int:
    """Unhealthy while the files backup or the off-host copy is stale."""
    now = time.time()
    healthy = True
    for part, success, _ in part_states(config):
        if part not in {FILES_PART, OFFHOST_PART}:
            continue
        if success is None:
            print(f"no successful {part} backup recorded yet", file=sys.stderr)
            healthy = False
        elif now - success.epoch > config.max_age_seconds:
            print(
                f"the newest successful {part} backup is "
                f"{int(now - success.epoch)} s old "
                f"(limit {config.max_age_seconds} s)",
                file=sys.stderr,
            )
            healthy = False
    return 0 if healthy else 1


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").split("\n")[0])
    commands = parser.add_subparsers(dest="command")
    commands.add_parser("run", help="back up files, copy off-host, serve metrics")
    commands.add_parser("once", help="one files backup and off-host copy now")
    commands.add_parser(
        "accept-files", help="snapshot the uploads after a deliberate large deletion"
    )
    commands.add_parser("healthcheck", help="exit 1 while a part is stale")
    restore = commands.add_parser("restore-files", help="upload a files backup")
    restore.add_argument("--source", type=Path, help="a files backup directory")
    restore.add_argument("--manifest", help="manifest file name; default newest")
    fetch = commands.add_parser("fetch-offhost", help="download the off-host copy")
    fetch.add_argument("--destination", type=Path, required=True)
    arguments = parser.parse_args(argv)
    try:
        config = load_config(os.environ)
        if arguments.command == "once":
            return asyncio.run(once(config))
        if arguments.command == "accept-files":
            return asyncio.run(accept_files(config))
        if arguments.command == "healthcheck":
            return healthcheck(config)
        if arguments.command == "restore-files":
            source = arguments.source or config.file_dir
            asyncio.run(restore_files(config, source, arguments.manifest))
        elif arguments.command == "fetch-offhost":
            asyncio.run(fetch_offhost(config, arguments.destination))
        else:
            asyncio.run(run(config))
    except EXPECTED_ERRORS as error:
        log(f"{type(error).__name__}: {error}", error=True)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
