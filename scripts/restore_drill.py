"""Repeatable restore drill: measure RPO and RTO for PostgreSQL and S3.

The drill creates its own disposable PostgreSQL and S3-compatible containers on
the local Docker daemon, fills them with synthetic data, keeps a synthetic
writer running while the existing paired backup (``scripts/backup_db.py``) is
taken, destroys the primary containers, restores into a fresh database and a
fresh bucket, and checks the result. It accepts no database URL, endpoint or
bucket name: anything it did not create itself is refused.

    uv run python -m scripts.restore_drill preflight
    uv run python -m scripts.restore_drill run --profile smoke
    uv run python -m scripts.restore_drill restore-dump --dump <file>.dump
    uv run python -m scripts.restore_drill cleanup --run-id <id>

``restore-dump`` restores one custom-format dump, such as the files that the
Compose ``db-backup`` service writes, into a disposable PostgreSQL container and
checks the result. It measures the restore time (RTO) but not RPO.

Exit codes: 0 all checks passed and both targets met; 1 the drill or a check
failed; 2 usage error (including an out-of-range option) or a target was
refused; 3 checks passed but the RPO or RTO target was missed; 4 cleanup left
resources behind; 130 interrupted after cleanup removed everything.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import inspect
import json
import os
import platform
import secrets
import subprocess
import sys
import tempfile
import threading
import uuid
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from datetime import datetime
from pathlib import Path
from typing import Any

import psycopg
from alembic.config import Config as AlembicConfig
from alembic.script import ScriptDirectory
from cryptography.fernet import Fernet
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

from scripts import backup_db
from scripts import restore_drill_checks as checks
from scripts import restore_drill_dump as dump_flow
from scripts import restore_drill_io as drill_io
from scripts import restore_drill_targets as targets
from scripts.restore_drill_writer import SyntheticWriter

REPO_ROOT = Path(__file__).resolve().parents[1]
SANDBOX_COMPOSE = REPO_ROOT / "docker-compose.sandbox.yml"
BOOTSTRAP_ROLES_DIR = REPO_ROOT / "infrastructure" / "postgres-roles"
RESTORE_OBJECT_PREFIX = "drill-restore"
BACKUP_KEY_PREFIX = "database"
REGION = "us-east-1"
DATABASE_USER = "drill_admin"
ROLES = ("backup-s3", "src-s3", "src-db", "tgt-db")
ALEMBIC_TIMEOUT_SECONDS = 900
APP_READY_TIMEOUT_SECONDS = 60.0
_APP_ARTIFACTS = (
    "app-database-url.secret",
    "app-secret-key.secret",
    "app-jwt-rs256.pem",
    "app.log",
)
# Owner decision 2026-12-17: database backups every 12 hours (Compose and Helm).
DEFAULT_BACKUP_INTERVAL_HOURS = 12.0
# Environment that the Alembic child process may inherit. Everything that could
# point it at another database (DATABASE_URL, dotenv files) is withheld.
_CHILD_ENVIRONMENT = (
    "PATH",
    "SYSTEMROOT",
    "WINDIR",
    "TEMP",
    "TMP",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "LANG",
    "LC_ALL",
    "PYTHONUTF8",
    "PYTHONIOENCODING",
)
_MIB = 1024 * 1024

# Backup CLI functions that the drill times or wraps. If one disappears the
# drill stops instead of silently measuring nothing.
_TIMED_FUNCTIONS: Mapping[str, str] = {
    "_download_object_to_file": "download_verify",
    "_download_paired_manifest": "download_verify",
    "_upload_file_create_only": "upload_objects",
    "_verify_uploaded_file": "upload_objects",
    "_require_empty_restore_bucket": "preflight_target",
    "_require_absent_restore_database": "preflight_target",
    "_rebase_restored_storage_references_transaction": "rebase_references",
}
_DUMP_FUNCTION = "dump_database"
_RESTORE_FUNCTION = "restore_archive"


@dataclass(frozen=True)
class Profile:
    name: str
    seed_rows: int
    object_bytes: int


# "reference" is a proposal for the dataset that MVP_MASTER_PLAN section 12 calls
# "the documented dataset"; the owner has not fixed one.
PROFILES: Mapping[str, Profile] = {
    "smoke": Profile("smoke", seed_rows=300, object_bytes=4 * 1024),
    "reference": Profile("reference", seed_rows=5000, object_bytes=32 * 1024),
}


@dataclass(frozen=True)
class DrillConfig:
    profile: Profile
    writes_per_second: float
    warmup_seconds: float
    disaster_delay_seconds: float
    backup_interval_seconds: float
    state_root: Path
    report_path: Path | None


@dataclass
class SourceFacts:
    alembic: list[str]
    table_counts: dict[str, int]
    schema: str
    roles: list[str]


@dataclass
class RunContext:
    config: DrillConfig
    identity: targets.RunIdentity
    cli: targets.DockerCli
    registry: targets.ResourceRegistry
    guard: targets.DisposableGuard
    recorder: checks.StageRecorder
    vault: checks.SecretVault
    ledger: checks.WriteLedger
    images: dict[str, str]
    process_runner: Callable[..., Any]
    sleep: Callable[[float], object]
    valid_fernet: bytes
    foreign_fernet: bytes
    source_password: str
    target_password: str
    store_secrets: dict[str, tuple[str, str]]
    environ: Mapping[str, str]
    repo_root: Path = REPO_ROOT
    popen_runner: Callable[..., Any] = subprocess.Popen
    port_allocator: Callable[[], int] = targets.allocate_loopback_port
    role_passwords: dict[str, str] = field(default_factory=dict)
    app_secret_key: str = ""
    rls_tenant_id: str | None = None
    rls_group_id: str | None = None
    app: targets.ApplicationProcess | None = None
    app_ready_detail: str | None = None
    src_db: targets.DatabaseEndpoint | None = None
    src_store: targets.ObjectStoreEndpoint | None = None
    backup_store: targets.ObjectStoreEndpoint | None = None
    tgt_db: targets.DatabaseEndpoint | None = None
    writer: SyntheticWriter | None = None
    writer_connection: Any = None
    writer_client: Any = None
    manifest_key: str | None = None
    manifest: backup_db.PairedSnapshotManifest | None = None
    expected_heads: list[str] = field(default_factory=list)
    source_facts: SourceFacts | None = None
    floor_seq: int = 0
    writes_during_backup: int = 0
    backup_finished_at: datetime | None = None
    rpo: checks.RpoResult | None = None
    results: list[checks.CheckResult] = field(default_factory=list)
    host: dict[str, Any] = field(default_factory=dict)
    diagnostics: dict[str, str] = field(default_factory=dict)
    failure: str | None = None
    refused: bool = False
    interrupted: bool = False
    primary_removed: list[str] = field(default_factory=list)
    dump_path: Path | None = None
    dump_facts: dict[str, Any] = field(default_factory=dict)
    restored: dump_flow.RestoredFacts | None = None

    def database_connection(
        self, endpoint: targets.DatabaseEndpoint, *, database: str | None = None
    ) -> Any:
        url = endpoint.url(database=database)
        self.guard.require_database_url(url)
        return psycopg.connect(url, autocommit=True)

    def role_connection(
        self,
        endpoint: targets.DatabaseEndpoint,
        *,
        user: str,
        password: str,
        database: str,
        autocommit: bool = True,
    ) -> Any:
        url = replace(endpoint, user=user, password=password, database=database).url()
        self.guard.require_database_url(url)
        return psycopg.connect(url, autocommit=autocommit)

    def object_client(self, endpoint: targets.ObjectStoreEndpoint) -> Any:
        self.guard.require_object_store(endpoint.endpoint_url, endpoint.bucket)
        return drill_io.make_s3_client(
            endpoint.endpoint_url, endpoint.access_key, endpoint.secret_key, REGION
        )


Step = Callable[[RunContext], None]


@contextmanager
def _local_http_allowed() -> Iterator[None]:
    """The backup CLI accepts plain HTTP only for loopback and only on request."""
    name = "BACKUP_S3_ALLOW_HTTP_FOR_LOCAL_DEV"
    previous = os.environ.get(name)
    os.environ[name] = "true"
    try:
        yield
    finally:
        if previous is None:
            os.environ.pop(name, None)
        else:
            os.environ[name] = previous


@contextmanager
def instrumented_backup_cli(
    module: Any,
    recorder: checks.StageRecorder,
    *,
    dump_runner: Callable[..., Any] | None = None,
    restore_runner: Callable[..., Any] | None = None,
) -> Iterator[None]:
    """Time the backup CLI's steps and run its PostgreSQL tools in a container.

    The CLI is called as it is. Only module-level functions are replaced for the
    duration of one call and always put back. A missing function aborts.
    """
    originals: dict[str, Any] = {}

    def original(name: str) -> Any:
        found = getattr(module, name, None)
        if found is None or not callable(found):
            raise targets.DrillError(f"the backup CLI no longer provides {name}")
        originals[name] = found
        return found

    def timed(name: str, label: str) -> Callable[..., Any]:
        function = original(name)
        if inspect.iscoroutinefunction(function):

            async def wrapped_async(*args: Any, **kwargs: Any) -> Any:
                with recorder.sub(label):
                    return await function(*args, **kwargs)

            return wrapped_async

        def wrapped(*args: Any, **kwargs: Any) -> Any:
            with recorder.sub(label):
                return function(*args, **kwargs)

        return wrapped

    replacements: dict[str, Callable[..., Any]] = {
        name: timed(name, label) for name, label in _TIMED_FUNCTIONS.items()
    }
    if dump_runner is not None:
        dump = original(_DUMP_FUNCTION)

        def dump_in_container(database_url: str, archive_path: Path) -> None:
            with recorder.sub("dump"):
                dump(database_url, archive_path, command_runner=dump_runner)

        replacements[_DUMP_FUNCTION] = dump_in_container
    if restore_runner is not None:
        restore = original(_RESTORE_FUNCTION)

        def restore_in_container(
            archive_path: Path,
            manifest: Any,
            admin_database_url: str,
            target_database: str,
        ) -> None:
            with recorder.sub("pg_restore"):
                restore(
                    archive_path,
                    manifest,
                    admin_database_url,
                    target_database,
                    command_runner=restore_runner,
                )

        replacements[_RESTORE_FUNCTION] = restore_in_container
    try:
        for name, replacement in replacements.items():
            setattr(module, name, replacement)
        yield
    finally:
        for name, function in originals.items():
            setattr(module, name, function)


def generate_rsa_private_key_pem() -> str:
    """Generate a throwaway 2048-bit RSA private key in unencrypted PKCS#8 PEM."""
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    return key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("ascii")


def repository_heads(repo_root: Path) -> list[str]:
    config = AlembicConfig(str(repo_root / "alembic.ini"))
    config.set_main_option("script_location", str(repo_root / "alembic"))
    return sorted(ScriptDirectory.from_config(config).get_heads())


def known_revisions(repo_root: Path) -> list[str]:
    config = AlembicConfig(str(repo_root / "alembic.ini"))
    config.set_main_option("script_location", str(repo_root / "alembic"))
    return dump_flow.known_revisions(ScriptDirectory.from_config(config))


def source_revision(repo_root: Path, runner: Callable[..., Any]) -> str:
    """The commit the drill ran from, marked when the tree was not clean."""
    try:
        head = runner(
            ["git", "rev-parse", "HEAD"],
            cwd=repo_root,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        dirty = runner(
            ["git", "status", "--porcelain"],
            cwd=repo_root,
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return "unknown"
    if head.returncode != 0 or not head.stdout.strip():
        return "unknown"
    suffix = (
        "+uncommitted-changes" if dirty.returncode != 0 or dirty.stdout.strip() else ""
    )
    return f"{head.stdout.strip()}{suffix}"


def run_alembic_upgrade(ctx: RunContext, database_url: str) -> None:
    """Migrate the drill's own source database to the repository head."""
    environment = {
        name: os.environ[name] for name in _CHILD_ENVIRONMENT if name in os.environ
    }
    environment["DATABASE_URL"] = database_url
    environment["ENV_FILE_PATH"] = ""
    completed = ctx.process_runner(
        [sys.executable, "-m", "alembic", "-c", "alembic.ini", "upgrade", "head"],
        cwd=ctx.repo_root,
        env=environment,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=ALEMBIC_TIMEOUT_SECONDS,
        check=False,
    )
    if completed.returncode != 0:
        tail = ctx.vault.redact((completed.stderr or "").strip())[-600:]
        raise targets.DrillError(f"alembic upgrade failed: {tail}")


def _backup_settings(ctx: RunContext) -> backup_db.S3Settings:
    store = ctx.backup_store
    if store is None:
        raise targets.DrillError("the backup store does not exist")
    return backup_db.S3Settings(
        endpoint_url=store.endpoint_url,
        bucket=ctx.identity.backup_bucket,
        prefix=BACKUP_KEY_PREFIX,
        region=REGION,
        access_key_id=store.access_key,
        secret_access_key=store.secret_key,
    )


async def take_backup(ctx: RunContext, dump_runner: Callable[..., Any]) -> str:
    """Take the paired snapshot with the writer still running.

    ``confirm_source_quiesced=True`` is supplied on purpose and only here: the
    source is disposable and its single writer is the append-only synthetic one
    (create-only objects, insert-only rows), so the snapshot can run under load.
    The manifest therefore says ``operator_quiesced`` although the source was
    live; the report states this.
    """
    source_database, source_store = ctx.src_db, ctx.src_store
    if source_database is None or source_store is None or ctx.backup_store is None:
        raise targets.DrillError("the primary targets do not exist")
    ctx.guard.require_database_url(source_database.url())
    ctx.guard.require_object_store(source_store.endpoint_url, source_store.bucket)
    ctx.guard.require_object_store(
        ctx.backup_store.endpoint_url, ctx.identity.backup_bucket
    )
    source_settings = backup_db.S3Settings(
        endpoint_url=source_store.endpoint_url,
        bucket=ctx.identity.source_bucket,
        prefix="",
        region=REGION,
        access_key_id=source_store.access_key,
        secret_access_key=source_store.secret_key,
    )
    with (
        _local_http_allowed(),
        instrumented_backup_cli(backup_db, ctx.recorder, dump_runner=dump_runner),
    ):
        return await backup_db.backup_paired_snapshot_to_s3(
            source_database.url(),
            _backup_settings(ctx),
            source_settings,
            confirm_source_quiesced=True,
        )


async def restore_backup(
    ctx: RunContext, restore_runner: Callable[..., Any]
) -> backup_db.PairedSnapshotManifest:
    target_database, store = ctx.tgt_db, ctx.backup_store
    if target_database is None or store is None or ctx.manifest_key is None:
        raise targets.DrillError("the recovery targets do not exist")
    ctx.guard.require_database_url(target_database.admin_url)
    ctx.guard.require_object_store(store.endpoint_url, ctx.identity.restore_bucket)
    target_settings = backup_db.S3Settings(
        endpoint_url=store.endpoint_url,
        bucket=ctx.identity.restore_bucket,
        prefix="",
        region=REGION,
        access_key_id=store.access_key,
        secret_access_key=store.secret_key,
    )
    with (
        _local_http_allowed(),
        instrumented_backup_cli(backup_db, ctx.recorder, restore_runner=restore_runner),
    ):
        return await backup_db.restore_paired_snapshot_from_s3(
            ctx.manifest_key,
            ctx.identity.restore_database,
            target_database.admin_url,
            _backup_settings(ctx),
            target_settings,
            ctx.identity.restore_bucket,
            RESTORE_OBJECT_PREFIX,
            target_public_base_url=f"{store.endpoint_url}/{ctx.identity.restore_bucket}",
        )


def _collect_source_facts(ctx: RunContext) -> SourceFacts:
    if ctx.src_db is None:
        raise targets.DrillError("the source database does not exist")
    with ctx.database_connection(ctx.src_db) as connection:
        return SourceFacts(
            alembic=drill_io.read_alembic_revisions(connection),
            table_counts=drill_io.read_table_counts(connection),
            schema=drill_io.read_schema_fingerprint(connection),
            roles=drill_io.read_cluster_roles(connection),
        )


def _restore_bucket_endpoint(ctx: RunContext) -> targets.ObjectStoreEndpoint:
    """The backup store, addressed through the bucket the restore writes to."""
    store = ctx.backup_store
    if store is None:
        raise targets.DrillError("the backup store does not exist")
    return replace(store, bucket=ctx.identity.restore_bucket)


def _tool_failure(
    label: str, error: Exception, runner: targets.ContainerPgRunner
) -> targets.DrillError:
    """A step failure that keeps the redacted stderr tail of the failed tool."""
    return targets.DrillError(f"{label}: {error}; {runner.last_error}".rstrip("; "))


# ---------------------------------------------------------------- steps


def step_preflight(ctx: RunContext) -> None:
    targets.require_local_docker(ctx.cli, ctx.environ)
    targets.require_images_present(ctx.cli, ctx.images)
    ctx.config.state_root.mkdir(parents=True, exist_ok=True)
    ctx.host["free_disk_mib"] = targets.require_free_disk(ctx.config.state_root) // _MIB
    targets.require_names_unused(ctx.cli, ctx.identity, ROLES)
    others = ctx.cli.run(["ps", "--quiet"]).stdout.split()
    ctx.host["other_running_containers_at_start"] = len(others)
    ctx.host["docker_server_version"] = ctx.cli.run(
        ["version", "--format", "{{.Server.Version}}"]
    ).stdout.strip()


def step_provision_primary(ctx: RunContext) -> None:
    with ctx.recorder.stage("provision_primary", counted_in_rto=False):
        identity = ctx.identity
        ctx.backup_store = targets.start_object_store(
            ctx.cli,
            ctx.registry,
            ctx.guard,
            role="backup-s3",
            image=ctx.images["object_store"],
            bucket=identity.backup_bucket,
            access_key=ctx.store_secrets["backup-s3"][0],
            secret_key=ctx.store_secrets["backup-s3"][1],
        )
        ctx.src_store = targets.start_object_store(
            ctx.cli,
            ctx.registry,
            ctx.guard,
            role="src-s3",
            image=ctx.images["object_store"],
            bucket=identity.source_bucket,
            access_key=ctx.store_secrets["src-s3"][0],
            secret_key=ctx.store_secrets["src-s3"][1],
        )
        ctx.src_db = targets.start_database(
            ctx.cli,
            ctx.registry,
            ctx.guard,
            role="src-db",
            image=ctx.images["postgres"],
            database=identity.source_database,
            user=DATABASE_USER,
            password=ctx.source_password,
        )
        for store in (ctx.backup_store, ctx.src_store):
            client = ctx.object_client(store)
            drill_io.check_credentials(client)
            drill_io.ensure_bucket(client, store.bucket)
        with ctx.database_connection(ctx.src_db) as connection:
            connection.execute("SELECT 1")


def step_migrate_source(ctx: RunContext) -> None:
    if ctx.src_db is None:
        raise targets.DrillError("the source database does not exist")
    with ctx.recorder.stage("migrate_source", counted_in_rto=False):
        ctx.guard.require_database_url(ctx.src_db.url())
        run_alembic_upgrade(ctx, ctx.src_db.url(scheme="postgresql+asyncpg"))
        ctx.expected_heads = repository_heads(ctx.repo_root)
        with ctx.database_connection(ctx.src_db) as connection:
            drill_io.create_drill_table(connection)


def step_seed(ctx: RunContext) -> None:
    if ctx.src_db is None or ctx.src_store is None:
        raise targets.DrillError("the source targets do not exist")
    with ctx.recorder.stage("seed_source", counted_in_rto=False):
        ctx.writer_connection = ctx.database_connection(ctx.src_db)
        ctx.writer_client = ctx.object_client(ctx.src_store)
        ctx.writer = SyntheticWriter(
            ledger=ctx.ledger,
            store=drill_io.make_object_putter(
                ctx.writer_client, ctx.identity.source_bucket
            ),
            insert=drill_io.make_row_inserter(ctx.writer_connection),
            cipher_material=ctx.valid_fernet,
            key_prefix=f"drill/{ctx.identity.run_id}",
            object_bytes=ctx.config.profile.object_bytes,
            redact=ctx.vault.redact,
        )
        ctx.writer.seed(ctx.config.profile.seed_rows)
        ctx.rls_tenant_id = str(uuid.uuid4())
        ctx.rls_group_id = str(uuid.uuid4())
        drill_io.seed_rls_probe_row(
            ctx.writer_connection,
            tenant_id=ctx.rls_tenant_id,
            group_id=ctx.rls_group_id,
            slug=f"drill-{ctx.identity.run_id}",
        )


def _close_writer_handles(ctx: RunContext) -> None:
    for name in ("writer_connection", "writer_client"):
        handle = getattr(ctx, name)
        close = getattr(handle, "close", None)
        setattr(ctx, name, None)
        if callable(close):
            with contextlib.suppress(OSError, psycopg.Error):
                close()


def step_backup_under_load(ctx: RunContext) -> None:
    writer, source = ctx.writer, ctx.src_db
    if writer is None or source is None:
        raise targets.DrillError("the writer does not exist")
    runner = targets.ContainerPgRunner(
        ctx.cli, source.container, user=DATABASE_USER, redact=ctx.vault.redact
    )
    writer.start(ctx.config.writes_per_second)
    ctx.sleep(ctx.config.warmup_seconds)
    if writer.error:
        raise targets.DrillError(f"the writer failed before the backup: {writer.error}")
    ctx.floor_seq = ctx.ledger.acknowledged
    with ctx.recorder.stage("backup", counted_in_rto=False):
        try:
            ctx.manifest_key = asyncio.run(take_backup(ctx, runner))
        except backup_db.BackupArtifactError as error:
            raise _tool_failure("backup failed", error, runner) from None
    ctx.backup_finished_at = ctx.recorder.now()
    ctx.writes_during_backup = ctx.ledger.acknowledged - ctx.floor_seq
    ctx.sleep(ctx.config.disaster_delay_seconds)
    writer.stop()
    _close_writer_handles(ctx)
    if writer.error:
        raise targets.DrillError(f"the writer failed during the backup: {writer.error}")
    ctx.source_facts = _collect_source_facts(ctx)


def step_disaster(ctx: RunContext) -> None:
    """Destroy the primary containers and volumes the drill created."""
    with ctx.recorder.stage("disaster", counted_in_rto=False):
        outcome = targets.cleanup_resources(
            ctx.cli, ctx.registry, roles=("src-db", "src-s3")
        )
        ctx.primary_removed = outcome["removed"]
        for role in ("src-db", "src-s3"):
            ctx.guard.forget_endpoint(role)
        if outcome["leftovers"]:
            raise targets.DrillError(
                "the primary could not be destroyed: " + "; ".join(outcome["leftovers"])
            )


def _provision_target_database(ctx: RunContext) -> targets.ContainerPgRunner:
    """Start the recovery server and return the runner for its client tools."""
    with ctx.recorder.stage("provision_database", counted_in_rto=True):
        ctx.tgt_db = targets.start_database(
            ctx.cli,
            ctx.registry,
            ctx.guard,
            role="tgt-db",
            image=ctx.images["postgres"],
            database="postgres",
            user=DATABASE_USER,
            password=ctx.target_password,
        )
        with ctx.database_connection(ctx.tgt_db, database="postgres") as connection:
            connection.execute("SELECT 1")
    return targets.ContainerPgRunner(
        ctx.cli, ctx.tgt_db.container, user=DATABASE_USER, redact=ctx.vault.redact
    )


def _bootstrap_roles(ctx: RunContext) -> None:
    target = ctx.tgt_db
    if target is None:
        raise targets.DrillError("the recovery server does not exist")
    with ctx.recorder.stage("bootstrap_roles", counted_in_rto=True):
        targets.run_role_bootstrap(
            ctx.cli,
            target,
            database=ctx.identity.restore_database,
            bootstrap_dir=ctx.repo_root / "infrastructure" / "postgres-roles",
            role_passwords=ctx.role_passwords,
        )


def _start_application(ctx: RunContext) -> None:
    target = ctx.tgt_db
    if target is None:
        raise targets.DrillError("the recovery server does not exist")
    with ctx.recorder.stage("start_application", counted_in_rto=True):
        pem = generate_rsa_private_key_pem()
        ctx.vault.add(pem)
        for line in pem.splitlines():
            stripped = line.strip()
            if stripped and not stripped.startswith("-----"):
                ctx.vault.add(stripped)
        app_db_url = replace(
            target,
            user="ue_app",
            password=ctx.role_passwords["app"],
            database=ctx.identity.restore_database,
        ).url(scheme="postgresql+asyncpg")
        run_dir = ctx.config.state_root / f"run-{ctx.identity.run_id}"
        ctx.app = targets.launch_application(
            guard=ctx.guard,
            repo_root=ctx.repo_root,
            run_dir=run_dir,
            database_url=app_db_url,
            secret_key=ctx.app_secret_key,
            jwt_private_key_pem=pem,
            environ=ctx.environ,
            child_env_allowlist=_CHILD_ENVIRONMENT,
            popen=ctx.popen_runner,
            port_allocator=ctx.port_allocator,
        )
        targets.wait_for_application_ready(
            ctx.app,
            ctx.guard,
            timeout_seconds=APP_READY_TIMEOUT_SECONDS,
            redact=ctx.vault.redact,
        )
        ctx.app_ready_detail = (
            f"GET /health/ready -> 200 (status=ready) on "
            f"127.0.0.1:{ctx.app.port} as ue_app"
        )


def _verify_roles_grants_and_rls(
    ctx: RunContext,
    *,
    admin_connection: Any,
    table_counts: Mapping[str, int],
) -> list[checks.CheckResult]:
    target = ctx.tgt_db
    if target is None:
        raise targets.DrillError("the recovery server does not exist")
    roles_dir = ctx.repo_root / "infrastructure" / "postgres-roles"
    rules = checks.parse_bootstrap_rules(
        (roles_dir / "bootstrap-app-roles.sql").read_text(encoding="utf-8"),
        (roles_dir / "bootstrap-narrow-grants.sql").read_text(encoding="utf-8"),
    )
    actual_roles = drill_io.read_role_attributes(admin_connection)
    actual_memberships = drill_io.read_role_memberships(admin_connection)
    actual_table_grants = drill_io.read_role_table_grants(admin_connection)
    results = list(
        checks.check_roles_and_grants(
            actual_roles,
            actual_memberships,
            actual_table_grants,
            rules,
        )
    )
    results.append(checks.check_application_ready(ctx.app_ready_detail))
    tenant_id, group_id = ctx.rls_tenant_id, ctx.rls_group_id
    if not (tenant_id and group_id):
        if "groups" in table_counts:
            found = drill_io.find_rls_probe_row(admin_connection)
            if found is not None:
                group_id, tenant_id = found
            elif "tenants" in table_counts:
                tenant_id = str(uuid.uuid4())
                group_id = str(uuid.uuid4())
                drill_io.seed_rls_probe_row(
                    admin_connection,
                    tenant_id=tenant_id,
                    group_id=group_id,
                    slug=f"drill-{ctx.identity.run_id}",
                )
            else:
                tenant_id = None
                group_id = None
        else:
            tenant_id = None
            group_id = None
    if tenant_id and group_id:
        with ctx.role_connection(
            target,
            user="ue_app",
            password=ctx.role_passwords["app"],
            database=ctx.identity.restore_database,
            autocommit=False,
        ) as app_connection:
            inside, outside = drill_io.probe_rls_as_role(
                app_connection, tenant_id=tenant_id, group_id=group_id
            )
    else:
        inside, outside = [], []
    results.append(
        checks.check_row_level_security(
            group_id=group_id,
            inside_tenant_ids=inside,
            without_tenant_ids=outside,
        )
    )
    return results


def step_recover(ctx: RunContext) -> None:
    facts = ctx.source_facts
    if ctx.backup_store is None or facts is None:
        raise targets.DrillError("nothing to recover from")
    recorder = ctx.recorder
    runner = _provision_target_database(ctx)
    with recorder.stage("provision_object_bucket", counted_in_rto=True):
        client = ctx.object_client(_restore_bucket_endpoint(ctx))
        drill_io.create_bucket(client, ctx.identity.restore_bucket)
    with recorder.stage("restore_snapshot", counted_in_rto=True):
        try:
            ctx.manifest = asyncio.run(restore_backup(ctx, runner))
        except backup_db.BackupArtifactError as error:
            raise _tool_failure("restore failed", error, runner) from None
    _bootstrap_roles(ctx)
    with recorder.stage("usable_probe", counted_in_rto=True):
        _usable_probe(ctx)
    _start_application(ctx)


def _usable_probe(ctx: RunContext) -> None:
    """The first read of the restored service: a query and an object as ue_app."""
    target = ctx.tgt_db
    if target is None:
        raise targets.DrillError("the recovery targets do not exist")
    with ctx.role_connection(
        target,
        user="ue_app",
        password=ctx.role_passwords["app"],
        database=ctx.identity.restore_database,
    ) as connection:
        count, newest = drill_io.read_usable_probe(connection)
        row = drill_io.read_newest_row(connection)
    if count <= 0 or row is None:
        raise targets.DrillError("the restored database answered but holds no data")
    client = ctx.object_client(_restore_bucket_endpoint(ctx))
    _, digest = drill_io.sha256_of_object(
        client, ctx.identity.restore_bucket, f"{RESTORE_OBJECT_PREFIX}/{row[0]}"
    )
    if digest != row[1] or newest <= 0:
        raise targets.DrillError("the newest restored object does not match its row")


def step_verify(ctx: RunContext) -> None:
    target, facts, manifest = ctx.tgt_db, ctx.source_facts, ctx.manifest
    if target is None or facts is None or manifest is None:
        raise targets.DrillError("there is no restored service to verify")
    results = ctx.results
    with ctx.recorder.stage("verification", counted_in_rto=False):
        with ctx.database_connection(
            target, database=ctx.identity.restore_database
        ) as connection:
            rows = drill_io.read_rows(connection)
            restored_alembic = drill_io.read_alembic_revisions(connection)
            restored_counts = drill_io.read_table_counts(connection)
            restored_schema = drill_io.read_schema_fingerprint(connection)
            role_results = _verify_roles_grants_and_rls(
                ctx, admin_connection=connection, table_counts=restored_counts
            )
        client = ctx.object_client(_restore_bucket_endpoint(ctx))
        objects = drill_io.list_stored_objects(
            client, ctx.identity.restore_bucket, f"{RESTORE_OBJECT_PREFIX}/"
        )
    writer_error = ctx.writer.error if ctx.writer else "no writer"
    results.append(
        checks.CheckResult(
            "writer_ran_without_error",
            writer_error is None,
            "no error" if writer_error is None else str(writer_error),
        )
    )
    results.append(
        checks.CheckResult(
            "writer_was_active_during_backup",
            ctx.writes_during_backup > 0,
            f"{ctx.writes_during_backup} writes acknowledged while the backup ran",
        )
    )
    results.append(
        checks.check_alembic_head(
            restored=restored_alembic,
            source_at_disaster=facts.alembic,
            repository_heads=ctx.expected_heads,
        )
    )
    results.extend(checks.check_rows(rows, ctx.ledger))
    restored_last = rows[-1].seq if rows else 0
    results.append(checks.check_durability_floor(restored_last, ctx.floor_seq))
    results.extend(
        checks.check_cross_store(
            rows, objects, target_prefix=RESTORE_OBJECT_PREFIX, ledger=ctx.ledger
        )
    )
    results.append(checks.check_object_inventory(len(manifest.objects), objects))
    results.append(checks.check_table_counts(facts.table_counts, restored_counts))
    results.append(checks.check_schema(facts.schema, restored_schema))
    results.extend(
        checks.check_encryption(
            rows,
            ctx.ledger,
            valid_fernet=ctx.valid_fernet,
            foreign_fernet=ctx.foreign_fernet,
        )
    )
    results.extend(role_results)
    last_made = ctx.ledger.last()
    if last_made is None or ctx.backup_finished_at is None:
        raise targets.DrillError("the writer made no writes")
    ctx.rpo = checks.compute_rpo(
        last_made=last_made,
        restored_last_seq=restored_last,
        restored_last_at=rows[-1].written_at if rows else None,
        backup_finished_at=ctx.backup_finished_at,
        backup_interval_seconds=ctx.config.backup_interval_seconds,
    )


STEPS: tuple[Step, ...] = (
    step_preflight,
    step_provision_primary,
    step_migrate_source,
    step_seed,
    step_backup_under_load,
    step_disaster,
    step_recover,
    step_verify,
)


# --------------------------------------------------------------- dump steps


def step_check_dump(ctx: RunContext) -> None:
    """The dump file is readable and matches its checksum file."""
    dump = ctx.dump_path
    if dump is None:
        raise targets.DrillError("no dump file was given")
    ctx.dump_facts["dump_file"] = dump.name
    results = dump_flow.check_dump_file(dump)
    ctx.results.extend(results)
    if not all(result.passed for result in results):
        raise targets.DrillError("the dump file failed its checks; it was not restored")


def step_restore_dump(ctx: RunContext) -> None:
    dump = ctx.dump_path
    if dump is None:
        raise targets.DrillError("no dump file was given")
    runner = _provision_target_database(ctx)
    target = ctx.tgt_db
    if target is None:
        raise targets.DrillError("the recovery server does not exist")
    with ctx.recorder.stage("restore_dump", counted_in_rto=True):
        try:
            dump_flow.restore_dump(runner, ctx.identity.restore_database, dump)
        except targets.DrillError as error:
            raise _tool_failure("restore failed", error, runner) from None
    _bootstrap_roles(ctx)
    with ctx.recorder.stage("usable_probe", counted_in_rto=True):
        with ctx.database_connection(
            target, database=ctx.identity.restore_database
        ) as connection:
            ctx.restored = dump_flow.read_restored(connection)
        dump_flow.require_data(ctx.restored)
    _start_application(ctx)


def step_verify_dump(ctx: RunContext) -> None:
    target, facts = ctx.tgt_db, ctx.restored
    if target is None or facts is None:
        raise targets.DrillError("there is no restored database to verify")
    with ctx.recorder.stage("verification", counted_in_rto=False):
        ctx.results.extend(
            dump_flow.check_restored(
                facts,
                known=known_revisions(ctx.repo_root),
                heads=repository_heads(ctx.repo_root),
            )
        )
        with ctx.database_connection(
            target, database=ctx.identity.restore_database
        ) as connection:
            ctx.results.extend(
                _verify_roles_grants_and_rls(
                    ctx, admin_connection=connection, table_counts=facts.counts
                )
            )
    ctx.dump_facts["table_row_counts"] = dict(sorted(facts.counts.items()))


DUMP_STEPS: tuple[Step, ...] = (
    step_preflight,
    step_check_dump,
    step_restore_dump,
    step_verify_dump,
)


# ------------------------------------------------------------ orchestration


def execute(ctx: RunContext, steps: Sequence[Step]) -> None:
    """Run the steps in order; the first failure is recorded and stops the run."""
    for step in steps:
        try:
            step(ctx)
        except targets.RefusedTargetError as error:
            ctx.refused = True
            ctx.failure = ctx.vault.redact(f"{step.__name__}: refused: {error}")
            return
        except Exception as error:  # RZ-22-01-JUSTIFIED: the drill must always reach cleanup and the report; the failure text is redacted
            ctx.failure = ctx.vault.redact(
                f"{step.__name__}: {type(error).__name__}: {error}"
            )[:600]
            return


def finish(ctx: RunContext) -> dict[str, list[str]]:
    """Stop the writer and application, keep log tails on failure, remove everything."""
    if ctx.writer is not None:
        ctx.writer.stop()
    _close_writer_handles(ctx)
    app_outcome: dict[str, list[str]] = {"removed": [], "leftovers": []}
    if ctx.app is not None:
        if ctx.failure:
            ctx.diagnostics["app"] = targets.read_application_log_tail(
                ctx.app, redact=ctx.vault.redact
            )
        try:
            app_outcome = targets.stop_application(ctx.app, ctx.guard)
        finally:
            ctx.app = None
    if ctx.failure:
        for resource in ctx.registry.resources:
            if resource.kind != "container":
                continue
            try:
                logs = ctx.cli.run(["logs", "--tail", "40", resource.name], check=False)
            except targets.DrillError:
                continue
            ctx.diagnostics[resource.role] = ctx.vault.redact(
                (logs.stdout + logs.stderr).strip()
            )[-1500:]
    docker_outcome = targets.cleanup_resources(ctx.cli, ctx.registry)
    outcome = {
        "removed": [*app_outcome.get("removed", []), *docker_outcome["removed"]],
        "leftovers": [
            *app_outcome.get("leftovers", []),
            *docker_outcome["leftovers"],
        ],
    }
    if not outcome["leftovers"]:
        ctx.registry.forget_state()
    return outcome


def _recovery_time(ctx: RunContext) -> checks.RtoResult | None:
    """The time to a usable service, when the run reached the started application."""
    recovered = any(
        stage.name == "start_application" and stage.counted_in_rto and stage.succeeded
        for stage in ctx.recorder.stages
    )
    ctx.host.update(
        {
            "platform": platform.platform(),
            "cpu_count": os.cpu_count(),
        }
    )
    return checks.compute_rto(ctx.recorder) if recovered else None


def assemble_dump_report(ctx: RunContext, cleanup: Mapping[str, Any]) -> dict[str, Any]:
    recorder = ctx.recorder
    return checks.build_report(
        drill_id=ctx.identity.run_id,
        generated_at=recorder.now(),
        source_revision=source_revision(ctx.repo_root, ctx.process_runner),
        profile={"name": "restore-dump", **ctx.dump_facts},
        images=ctx.images,
        rpo=None,
        rto=_recovery_time(ctx),
        other_stages=[stage for stage in recorder.stages if not stage.counted_in_rto],
        stage_details=checks.stage_details(recorder),
        checks=ctx.results,
        failure=ctx.failure,
        cleanup={**cleanup, "removed_at_disaster": []},
        host=ctx.host,
        diagnostics=ctx.diagnostics,
        scope=dump_flow.SCOPE,
        not_measured=dump_flow.NOT_MEASURED,
    )


def assemble_report(ctx: RunContext, cleanup: Mapping[str, Any]) -> dict[str, Any]:
    recorder = ctx.recorder
    rto = _recovery_time(ctx)
    return checks.build_report(
        drill_id=ctx.identity.run_id,
        generated_at=recorder.now(),
        source_revision=source_revision(ctx.repo_root, ctx.process_runner),
        profile={
            "name": ctx.config.profile.name,
            "seed_rows": ctx.config.profile.seed_rows,
            "object_bytes": ctx.config.profile.object_bytes,
            "writes_per_second": ctx.config.writes_per_second,
            "backup_interval_seconds": ctx.config.backup_interval_seconds,
            "writes_made": ctx.ledger.acknowledged,
            "snapshot_consistency_note": (
                "the manifest records operator_quiesced because the drill "
                "supplied the attestation; the source was live"
            ),
        },
        images=ctx.images,
        rpo=ctx.rpo,
        rto=rto,
        other_stages=[stage for stage in recorder.stages if not stage.counted_in_rto],
        stage_details=checks.stage_details(recorder),
        checks=ctx.results,
        failure=ctx.failure,
        cleanup={**cleanup, "removed_at_disaster": ctx.primary_removed},
        host=ctx.host,
        diagnostics=ctx.diagnostics,
    )


def run_drill(
    ctx: RunContext,
    steps: Sequence[Step] = STEPS,
    assemble: Callable[
        [RunContext, Mapping[str, Any]], dict[str, Any]
    ] = assemble_report,
) -> dict[str, Any]:
    """Run the steps, always clean up, and report what cleanup left behind.

    An interrupt stops the steps like a failure does. Cleanup still runs and its
    outcome reaches the report, so the caller can tell a clean interrupt from
    one that left resources behind.
    """
    try:
        execute(ctx, steps)
    except KeyboardInterrupt:
        ctx.interrupted = True
        ctx.failure = "interrupted by the operator"
    cleanup = finish(ctx)
    return assemble(ctx, cleanup)


# ----------------------------------------------------------------------- CLI


def _bounded(value: float, name: str, low: float, high: float) -> float:
    if not low <= value <= high:
        raise targets.UsageError(f"{name} must be between {low} and {high}")
    return value


def _require_writable_report(path: Path) -> None:
    """Fail before the run starts when the report could not be written at its end."""
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.is_dir():
            raise IsADirectoryError(path.name)
        with tempfile.TemporaryFile(dir=path.parent):
            pass
    except OSError as error:
        reason = error.strerror or type(error).__name__
        raise targets.UsageError(
            f"the report location cannot be written ({reason}): {path}"
        ) from None


def build_config(args: Any, state_root: Path) -> DrillConfig:
    base = PROFILES[args.profile]
    seed_rows = args.seed_rows if args.seed_rows is not None else base.seed_rows
    object_bytes = (
        args.object_bytes if args.object_bytes is not None else base.object_bytes
    )
    _bounded(seed_rows, "seed rows", 1, 200_000)
    _bounded(object_bytes, "object bytes", 1, 8 * _MIB)
    return DrillConfig(
        profile=Profile(base.name, int(seed_rows), int(object_bytes)),
        writes_per_second=_bounded(
            args.writes_per_second, "writes per second", 0.5, 500
        ),
        warmup_seconds=_bounded(args.warmup_seconds, "warm-up seconds", 0, 600),
        disaster_delay_seconds=_bounded(
            args.disaster_delay_seconds, "disaster delay seconds", 0, 600
        ),
        backup_interval_seconds=_bounded(
            args.backup_interval_hours, "backup interval hours", 0.01, 720
        )
        * 3600,
        state_root=state_root,
        report_path=Path(args.report) if args.report else None,
    )


def build_parser() -> Any:
    parser = backup_db.SafeArgumentParser(
        description=__doc__,
        allow_abbrev=False,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    commands = parser.add_subparsers(
        dest="command", parser_class=backup_db.SafeArgumentParser
    )
    for name in ("preflight", "run", "restore-dump", "cleanup"):
        sub = commands.add_parser(name, allow_abbrev=False)
        sub.add_argument("--state-dir", default=None)
        if name == "run":
            sub.add_argument("--profile", choices=sorted(PROFILES), default="smoke")
            sub.add_argument("--seed-rows", type=int, default=None)
            sub.add_argument("--object-bytes", type=int, default=None)
            sub.add_argument("--writes-per-second", type=float, default=20.0)
            sub.add_argument("--warmup-seconds", type=float, default=5.0)
            sub.add_argument("--disaster-delay-seconds", type=float, default=0.0)
            sub.add_argument(
                "--backup-interval-hours",
                type=float,
                default=DEFAULT_BACKUP_INTERVAL_HOURS,
            )
            sub.add_argument("--report", default=None)
        if name == "restore-dump":
            sub.add_argument("--dump", required=True)
            sub.add_argument("--report", default=None)
        if name == "cleanup":
            sub.add_argument("--run-id", required=True)
    return parser


def _state_root(raw: str | None) -> Path:
    return Path(raw) if raw else Path(tempfile.gettempdir()) / "ue-restore-drill"


def new_context(
    config: DrillConfig,
    *,
    environ: Mapping[str, str],
    docker_runner: Callable[..., Any] = subprocess.run,
    process_runner: Callable[..., Any] = subprocess.run,
    popen_runner: Callable[..., Any] = subprocess.Popen,
    port_allocator: Callable[[], int] | None = None,
) -> RunContext:
    identity = targets.RunIdentity.new()
    vault = checks.SecretVault()
    valid_fernet, foreign_fernet = Fernet.generate_key(), Fernet.generate_key()
    source_password = secrets.token_hex(16)
    target_password = secrets.token_hex(16)
    role_passwords = {
        name: secrets.token_hex(16) for name in ("migrator", "app", "worker")
    }
    app_secret_key = secrets.token_urlsafe(32)
    store_secrets = {
        role: (f"drill{secrets.token_hex(6)}", secrets.token_hex(20))
        for role in ("backup-s3", "src-s3")
    }
    vault.add(
        valid_fernet,
        foreign_fernet,
        source_password,
        target_password,
        *role_passwords.values(),
        app_secret_key,
    )
    for access_key, secret_key in store_secrets.values():
        vault.add(access_key, secret_key)
    vault.add(identity.token)
    cli = targets.DockerCli(
        targets.find_docker(),
        runner=docker_runner,
        environ=environ,
        redact=vault.redact,
    )
    registry = targets.ResourceRegistry(
        identity, config.state_root / f"run-{identity.run_id}" / "state.json"
    )
    return RunContext(
        config=config,
        identity=identity,
        cli=cli,
        registry=registry,
        guard=targets.DisposableGuard(identity),
        recorder=checks.StageRecorder(),
        vault=vault,
        ledger=checks.WriteLedger(),
        images=targets.parse_sandbox_images(
            SANDBOX_COMPOSE.read_text(encoding="utf-8")
        ),
        process_runner=process_runner,
        popen_runner=popen_runner,
        port_allocator=port_allocator or targets.allocate_loopback_port,
        role_passwords=role_passwords,
        app_secret_key=app_secret_key,
        sleep=_pause,
        valid_fernet=valid_fernet,
        foreign_fernet=foreign_fernet,
        source_password=source_password,
        target_password=target_password,
        store_secrets=store_secrets,
        environ=dict(environ),
    )


def _pause(seconds: float) -> None:
    if seconds > 0:
        threading.Event().wait(seconds)


def _emit(vault: checks.SecretVault, text: str) -> None:
    safe = vault.redact(text)
    vault.assert_clean(safe)
    print(safe)


@dataclass(frozen=True)
class Runners:
    """How the drill starts Docker and other programs; tests replace them."""

    docker: Callable[..., Any] = subprocess.run
    process: Callable[..., Any] = subprocess.run
    popen: Callable[..., Any] = subprocess.Popen


def command_run(args: Any, environ: Mapping[str, str], runners: Runners) -> int:
    config = build_config(args, _state_root(args.state_dir))
    ctx = new_context(
        config,
        environ=environ,
        docker_runner=runners.docker,
        process_runner=runners.process,
        popen_runner=runners.popen,
    )
    return _run_and_report(config, ctx, run_drill, checks.exit_code)


def command_restore_dump(
    args: Any, environ: Mapping[str, str], runners: Runners
) -> int:
    dump = Path(args.dump)
    if not dump.is_file():
        raise targets.UsageError("--dump must name an existing file")
    report_path = Path(args.report) if args.report else None
    config = replace(
        default_config(_state_root(args.state_dir)), report_path=report_path
    )
    ctx = new_context(
        config,
        environ=environ,
        docker_runner=runners.docker,
        process_runner=runners.process,
        popen_runner=runners.popen,
    )
    # Only the PostgreSQL image is needed: nothing else is started or checked.
    ctx.images = {"postgres": ctx.images["postgres"]}
    ctx.dump_path = dump

    def run(context: RunContext) -> dict[str, Any]:
        return run_drill(context, DUMP_STEPS, assemble_dump_report)

    def exit_of(report: Mapping[str, Any]) -> int:
        return checks.exit_code(report, rpo_required=False)

    return _run_and_report(config, ctx, run, exit_of)


def _run_and_report(
    config: DrillConfig,
    ctx: RunContext,
    run: Callable[[RunContext], dict[str, Any]],
    exit_of: Callable[[Mapping[str, Any]], int],
) -> int:
    run_directory = config.state_root / f"run-{ctx.identity.run_id}"
    if config.report_path is not None:
        _require_writable_report(config.report_path)
    _emit(
        ctx.vault, f"Restore drill run {ctx.identity.run_id}; files in {run_directory}"
    )
    try:
        report = run(ctx)
    except KeyboardInterrupt:
        # A second interrupt reached the cleanup itself: the state file stays.
        _emit(
            ctx.vault,
            "Interrupted again while cleaning up; finish with: "
            f"cleanup --run-id {ctx.identity.run_id} --state-dir {config.state_root}",
        )
        return 4
    report_path = config.report_path or run_directory / "report.json"
    report_path.parent.mkdir(parents=True, exist_ok=True)
    safe_report = ctx.vault.redact(json.dumps(report, indent=2, sort_keys=True)) + "\n"
    ctx.vault.assert_clean(safe_report)
    report_path.write_text(safe_report, encoding="utf-8")
    _emit(ctx.vault, checks.render_summary(report))
    _emit(ctx.vault, f"Report: {report_path}")
    code = exit_of(report)
    if code == 4:
        return code
    if ctx.interrupted:
        _emit(ctx.vault, "Interrupted; the drill's resources were removed.")
        return 130
    return 2 if ctx.refused else code


def default_config(state_root: Path) -> DrillConfig:
    return DrillConfig(
        profile=PROFILES["smoke"],
        writes_per_second=20.0,
        warmup_seconds=5.0,
        disaster_delay_seconds=0.0,
        backup_interval_seconds=DEFAULT_BACKUP_INTERVAL_HOURS * 3600,
        state_root=state_root,
        report_path=None,
    )


def command_preflight(args: Any, environ: Mapping[str, str], runners: Runners) -> int:
    ctx = new_context(
        default_config(_state_root(args.state_dir)),
        environ=environ,
        docker_runner=runners.docker,
        process_runner=runners.process,
    )
    step_preflight(ctx)
    heads = repository_heads(ctx.repo_root)
    _emit(
        ctx.vault,
        "Preflight passed: local Docker daemon, images present "
        f"({', '.join(sorted(ctx.images))}), "
        f"{ctx.host['free_disk_mib']} MiB free, repository Alembic head {heads}. "
        "No resources were created.",
    )
    return 0


def command_cleanup(args: Any, environ: Mapping[str, str], runners: Runners) -> int:
    root = _state_root(args.state_dir)
    state_path = root / f"run-{args.run_id}" / "state.json"
    registry = targets.ResourceRegistry.load(state_path, args.run_id)
    vault = checks.SecretVault()
    vault.add(registry.identity.token)
    cli = targets.DockerCli(
        targets.find_docker(),
        runner=runners.docker,
        environ=environ,
        redact=vault.redact,
    )
    targets.require_local_docker(cli, environ)
    outcome = targets.cleanup_resources(cli, registry)
    for filename in _APP_ARTIFACTS:
        try:
            (state_path.parent / filename).unlink(missing_ok=True)
        except OSError:
            outcome["leftovers"].append(f"file {filename}: could not be removed")
    if not outcome["leftovers"]:
        registry.forget_state()
    _emit(
        vault,
        f"Cleanup of run {args.run_id}: removed {len(outcome['removed'])}, "
        f"left behind {len(outcome['leftovers'])}",
    )
    for leftover in outcome["leftovers"]:
        _emit(vault, f"  LEFT BEHIND: {leftover}")
    return 4 if outcome["leftovers"] else 0


def main(argv: Sequence[str] | None = None, *, runners: Runners = Runners()) -> int:
    arguments = list(sys.argv[1:] if argv is None else argv)
    try:
        args = build_parser().parse_args(arguments)
    except backup_db.BackupArtifactError:
        print("Restore drill refused: invalid command-line arguments", file=sys.stderr)
        return 2
    handlers: Mapping[str | None, Callable[[Any, Mapping[str, str], Runners], int]] = {
        "run": command_run,
        "restore-dump": command_restore_dump,
        "preflight": command_preflight,
        "cleanup": command_cleanup,
    }
    handler = handlers.get(args.command)
    if handler is None:
        print("Restore drill refused: a command is required", file=sys.stderr)
        return 2
    try:
        return handler(args, os.environ, runners)
    except (targets.RefusedTargetError, targets.UsageError) as error:
        print(f"Restore drill refused: {error}", file=sys.stderr)
        return 2
    except targets.DrillError as error:
        print(f"Restore drill failed: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
