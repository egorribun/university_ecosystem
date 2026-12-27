import atexit
import base64
import contextlib
import hashlib
import inspect
import json
import math
import os
import shutil
import sys
import tempfile
import time
import types
from collections.abc import AsyncIterator, Iterator, Mapping, Sequence
from dataclasses import dataclass
from itertools import islice
from pathlib import Path
from threading import Lock
from typing import TYPE_CHECKING, Any, cast

# Add project root to sys.path
PROJECT_ROOT = Path(__file__).resolve().parents[1]
_DEFAULT_PROJECT_ROOT = PROJECT_ROOT.resolve()
sys.path.insert(0, str(PROJECT_ROOT))

# Pre-register magic as unavailable only on Windows or when libmagic is missing
# from the host system (preventing a libmagic.dll hang on Windows while letting
# Linux CI with libmagic exercise real MIME sniffing).
if "magic" not in sys.modules:
    import ctypes.util

    if sys.platform == "win32" or ctypes.util.find_library("magic") is None:
        cast(Any, sys.modules)["magic"] = None

import pytest

if TYPE_CHECKING:
    import fakeredis.aioredis

    from tests.fixtures.services.service_fixtures import _TestingRedisCache
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.engine import make_url
from sqlalchemy.ext.compiler import compiles

# The process environment before the test defaults below overwrite it. Tests that
# drive an external Compose stack (tests/chaos) hand this to `docker compose`, so
# test values such as DATABASE_URL do not reach its variable interpolation.
ENVIRONMENT_BEFORE_TEST_DEFAULTS: Mapping[str, str] = types.MappingProxyType(
    dict(os.environ)
)

# Core settings for tests
os.environ["ENVIRONMENT"] = "testing"

# Fix httpx crash with IPv6 no_proxy on Windows (Invalid port: ':1')
for proxy_key in ["no_proxy", "NO_PROXY"]:
    if proxy_key in os.environ:
        os.environ[proxy_key] = ",".join(
            item for item in os.environ[proxy_key].split(",") if ":" not in item
        )

worker_id = os.environ.get("PYTEST_XDIST_WORKER")

_AUTO_DATABASE_URL_ENV = "UNIVERSITY_ECOSYSTEM_PYTEST_AUTO_DATABASE_URL"
_AUTO_DATABASE_DIR_ENV = "UNIVERSITY_ECOSYSTEM_PYTEST_AUTO_DATABASE_DIR"
_DATABASE_MODE_ENV = "UNIVERSITY_ECOSYSTEM_PYTEST_DATABASE_MODE"
_EXTERNAL_DATABASE_URL_ENV = "UNIVERSITY_ECOSYSTEM_PYTEST_EXTERNAL_DATABASE_URL"
_AUTO_DATABASE_ROOT = (
    Path(tempfile.gettempdir()) / "university-ecosystem-pytest"
).resolve()
_STALE_OWNED_DIR_MAX_AGE_SECONDS = 24 * 60 * 60
_STALE_OWNED_DIR_SCAN_LIMIT = 32


@dataclass(frozen=True)
class _AutomaticDatabaseOwnership:
    directory: Path
    database_path: Path
    sentinel_value: str


@dataclass(frozen=True)
class _AutomaticBaseTempOwnership:
    directory: Path
    sentinel_value: str


def _pid_is_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if pid == os.getpid():
        return True
    try:
        os.kill(pid, 0)
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def _stale_directory_identity(directory: Path) -> tuple[int, str] | None:
    if directory.is_symlink() or directory.parent != _AUTO_DATABASE_ROOT:
        return None
    parts = directory.name.split("-", 2)
    if len(parts) != 3 or parts[0] not in {"pytest", "basetemp"}:
        return None
    try:
        pid = int(parts[1])
    except ValueError:
        return None
    sentinel = directory / ".pytest-owned"
    if sentinel.is_symlink():
        return None
    prefix = (
        "university-ecosystem-pytest-basetemp"
        if parts[0] == "basetemp"
        else "university-ecosystem-pytest"
    )
    expected = f"{prefix}:{pid}:{directory.name}\n"
    try:
        if sentinel.read_text(encoding="utf-8") != expected:
            return None
    except OSError:
        return None
    return pid, expected


def _scavenge_stale_owned_dirs(
    *,
    now: float | None = None,
    max_age_seconds: float = _STALE_OWNED_DIR_MAX_AGE_SECONDS,
    limit: int = _STALE_OWNED_DIR_SCAN_LIMIT,
) -> int:
    if limit <= 0 or max_age_seconds < 0 or not _AUTO_DATABASE_ROOT.is_dir():
        return 0
    current_time = time.time() if now is None else now
    bounded_limit = min(limit, 256)
    try:
        candidates = list(islice(_AUTO_DATABASE_ROOT.iterdir(), bounded_limit))
        candidates.sort(key=lambda path: path.stat().st_mtime)
    except OSError:
        return 0

    removed = 0
    for directory in candidates:
        try:
            age_seconds = current_time - directory.stat().st_mtime
        except OSError:
            continue
        if age_seconds < max_age_seconds:
            continue
        identity = _stale_directory_identity(directory)
        if identity is None:
            continue
        pid, _sentinel = identity
        if _pid_is_alive(pid):
            continue
        # Revalidate the immutable root and sentinel immediately before delete.
        if _stale_directory_identity(directory) != identity:
            continue
        shutil.rmtree(directory, ignore_errors=True)
        if not directory.exists():
            removed += 1
    return removed


_scavenge_stale_owned_dirs()


def _has_valid_ownership_sentinel(ownership: _AutomaticDatabaseOwnership) -> bool:
    directory = ownership.directory
    if (
        directory.parent != _AUTO_DATABASE_ROOT
        or not directory.name.startswith(f"pytest-{os.getpid()}-")
        or ownership.database_path.parent != directory
    ):
        return False
    try:
        return (directory / ".pytest-owned").read_text(
            encoding="utf-8"
        ) == ownership.sentinel_value
    except OSError:
        return False


def _remove_automatic_database_dir(ownership: _AutomaticDatabaseOwnership) -> None:
    if _has_valid_ownership_sentinel(ownership):
        shutil.rmtree(ownership.directory, ignore_errors=True)


def _remove_automatic_basetemp_dir(ownership: _AutomaticBaseTempOwnership) -> None:
    directory = ownership.directory
    if directory.parent != _AUTO_DATABASE_ROOT or not directory.name.startswith(
        f"basetemp-{os.getpid()}-"
    ):
        return
    try:
        sentinel_matches = (directory / ".pytest-owned").read_text(
            encoding="utf-8"
        ) == ownership.sentinel_value
    except OSError:
        return
    if sentinel_matches:
        shutil.rmtree(directory, ignore_errors=True)


def _create_automatic_basetemp() -> Path:
    _AUTO_DATABASE_ROOT.mkdir(parents=True, exist_ok=True)
    directory = Path(
        tempfile.mkdtemp(prefix=f"basetemp-{os.getpid()}-", dir=_AUTO_DATABASE_ROOT)
    ).resolve()
    sentinel_value = (
        f"university-ecosystem-pytest-basetemp:{os.getpid()}:{directory.name}\n"
    )
    (directory / ".pytest-owned").write_text(sentinel_value, encoding="utf-8")
    ownership = _AutomaticBaseTempOwnership(
        directory=directory,
        sentinel_value=sentinel_value,
    )
    atexit.register(_remove_automatic_basetemp_dir, ownership)
    return directory / "root"


def _create_automatic_sqlite_database_url(current_worker_id: str | None) -> str:
    _AUTO_DATABASE_ROOT.mkdir(parents=True, exist_ok=True)
    database_dir = Path(
        tempfile.mkdtemp(prefix=f"pytest-{os.getpid()}-", dir=_AUTO_DATABASE_ROOT)
    ).resolve()
    database_name = f"test_{current_worker_id}.db" if current_worker_id else "test.db"
    database_path = database_dir / database_name
    sentinel_value = f"university-ecosystem-pytest:{os.getpid()}:{database_dir.name}\n"
    (database_dir / ".pytest-owned").write_text(sentinel_value, encoding="utf-8")
    ownership = _AutomaticDatabaseOwnership(
        directory=database_dir,
        database_path=database_path,
        sentinel_value=sentinel_value,
    )
    database_url = f"sqlite+aiosqlite:///{database_path.as_posix()}"
    os.environ[_AUTO_DATABASE_URL_ENV] = database_url
    os.environ[_AUTO_DATABASE_DIR_ENV] = str(database_dir)
    atexit.register(_remove_automatic_database_dir, ownership)
    return database_url


def _sqlite_url_for_worker(database_url: str, current_worker_id: str) -> str:
    parsed = make_url(database_url)
    if parsed.get_backend_name() != "sqlite" or parsed.database in {
        None,
        "",
        ":memory:",
    }:
        return database_url
    database_path = Path(parsed.database)
    worker_path = database_path.with_name(
        f"{database_path.stem}_{current_worker_id}{database_path.suffix}"
    )
    return str(parsed.set(database=worker_path.as_posix()))


def _postgres_database_for_worker(
    original_database: str, current_worker_id: str
) -> str:
    test_run_uid = os.environ.get("PYTEST_XDIST_TESTRUNUID") or f"pid-{os.getpid()}"
    digest = hashlib.sha256(
        f"{original_database}:{current_worker_id}:{test_run_uid}".encode()
    ).hexdigest()[:10]
    suffix = f"_{current_worker_id}_{digest}"
    return f"{original_database[: 63 - len(suffix)]}{suffix}"


# Configure parallel Postgres fixtures via testcontainers/xdist.
_container = None
_postgres_url = None

# 1. Try testcontainers if explicitly requested
if os.environ.get("USE_TESTCONTAINERS_POSTGRES") == "1":
    try:
        import atexit

        from testcontainers.community.postgres import PostgresContainer

        # Start a lightweight Postgres container with pgvector support per worker process
        _container = PostgresContainer(
            "pgvector/pgvector:pg17@sha256:ac08538c6f8b9904c33c8224c5e5706dbe760aca29db1d096972b4052c22a75d"
        )
        _container.start()
        atexit.register(_container.stop)
        # Obtain connection url with asyncpg driver
        _postgres_url = _container.get_connection_url(driver="asyncpg")
    except Exception as e:
        if (
            os.environ.get("UNIVERSITY_ECOSYSTEM_PYTEST_ALLOW_TESTCONTAINERS_FALLBACK")
            != "1"
        ):
            raise RuntimeError(f"Failed to start Postgres testcontainer: {e}") from e
        print(
            f"Warning: Failed to start Postgres testcontainer, falling back to other methods: {e}"
        )

# 2. Assign DATABASE_URL based on availability and xdist environment
env_db_url = os.environ.get("DATABASE_URL")
inherited_auto_db_url = os.environ.get(_AUTO_DATABASE_URL_ENV)
has_explicit_db_url = bool(env_db_url and env_db_url != inherited_auto_db_url)
if _postgres_url:
    os.environ.pop(_EXTERNAL_DATABASE_URL_ENV, None)
    os.environ["DATABASE_URL"] = _postgres_url
    os.environ[_DATABASE_MODE_ENV] = "harness-postgres"
    os.environ["RUN_INTEGRATION_TESTS"] = "1"
elif has_explicit_db_url and env_db_url and env_db_url.startswith("postgresql"):
    os.environ[_EXTERNAL_DATABASE_URL_ENV] = env_db_url
    if worker_id:
        # Rewrite DATABASE_URL to target a unique database name per worker.
        # Example: postgresql+asyncpg://test:test@localhost:5432/test -> postgresql+asyncpg://test:test@localhost:5432/test_gw0  # pragma: allowlist secret
        from urllib.parse import urlparse, urlunparse

        parsed = urlparse(env_db_url)
        original_db = parsed.path.lstrip("/")
        worker_db = _postgres_database_for_worker(original_db, worker_id)
        os.environ["DATABASE_URL"] = urlunparse(parsed._replace(path=f"/{worker_db}"))
        os.environ[_DATABASE_MODE_ENV] = "harness-postgres"
    else:
        os.environ[_DATABASE_MODE_ENV] = "explicit"
    os.environ["RUN_INTEGRATION_TESTS"] = "1"
else:
    if has_explicit_db_url and worker_id:
        os.environ[_EXTERNAL_DATABASE_URL_ENV] = env_db_url
        # Use unique database per worker for parallel testing with SQLite
        os.environ["DATABASE_URL"] = _sqlite_url_for_worker(env_db_url, worker_id)
        os.environ[_DATABASE_MODE_ENV] = "explicit"
    elif has_explicit_db_url and env_db_url:
        os.environ[_EXTERNAL_DATABASE_URL_ENV] = env_db_url
        os.environ["DATABASE_URL"] = env_db_url
        os.environ[_DATABASE_MODE_ENV] = "explicit"
    else:
        os.environ.pop(_EXTERNAL_DATABASE_URL_ENV, None)
        os.environ["DATABASE_URL"] = _create_automatic_sqlite_database_url(worker_id)
        os.environ[_DATABASE_MODE_ENV] = "harness-sqlite"
os.environ["SECRET_KEY"] = "test-secret-key-32-characters-long-entropy"
os.environ["ALGORITHM"] = "HS256"
os.environ["ACCESS_TOKEN_EXPIRE_MINUTES"] = "30"
os.environ["STATIC_DIR"] = "app/test-static"
os.environ["SPOTIFY_TOKEN_SECRET"] = "aN-c6G_Gi7q0E8VnXW0fvkYlCYwH14r2raXI5Qun7Ss="
os.environ["SPOTIFY_OAUTH_STATE_SECRET"] = (
    "aN-c6G_Gi7q0E8VnXW0fvkYlCYwH14r2raXI5Qun7Ss="
)
os.environ["CACHE_ENABLED"] = "false"
os.environ["ENABLE_OTEL"] = "false"
os.environ["SESSION_STORAGE_BACKEND"] = "redis"
os.environ["RATE_LIMIT_STORAGE_BACKEND"] = "memory"
os.environ["RATE_LIMIT_STORAGE_URI"] = "redis://localhost"
os.environ["RATE_LIMIT_ENABLED"] = "false"
os.environ["RATE_LIMIT_NEWS"] = "5/minute"
os.environ["RATE_LIMIT_AUTH_REGISTER"] = "4/minute"
os.environ["RATE_LIMIT_AUTH_PASSWORD_RESET"] = "4/minute"
os.environ.setdefault(
    "MFA_EMAIL_OTP_HMAC_KEYS",
    f"pytest-hmac:{base64.urlsafe_b64encode(b'h' * 32).decode('ascii').rstrip('=')}",
)
os.environ.setdefault("MFA_EMAIL_OTP_ACTIVE_HMAC_KEY_ID", "pytest-hmac")
os.environ.setdefault(
    "MFA_EMAIL_DELIVERY_KEKS",
    f"pytest-kek:{base64.urlsafe_b64encode(b'k' * 32).decode('ascii').rstrip('=')}",
)
os.environ.setdefault("MFA_EMAIL_DELIVERY_ACTIVE_KEK_ID", "pytest-kek")

Path(os.environ.get("STATIC_DIR", "app/test-static")).mkdir(parents=True, exist_ok=True)

# Load modular fixtures
pytest_plugins = [
    "scripts.quality.pytest_failure_locations",
    "tests.fixtures.database.database",
    "tests.fixtures.infrastructure.infrastructure",
    "tests.fixtures.auth.auth_fixtures",
    "tests.fixtures.auth.mfa_fixtures",
    "tests.fixtures.services.service_fixtures",
    "tests.fixtures.services.notification_fixtures",
    "tests.fixtures.services.websocket_fixtures",
]


@compiles(JSONB, "sqlite")
def _compile_jsonb_sqlite(
    _element: object, _compiler: object, **_kwargs: object
) -> str:
    return "TEXT"


@pytest.fixture(scope="session")
def anyio_backend() -> str:
    return "asyncio"


def _wait_for_s3_bucket(
    cell: Mapping[str, str], bucket: str, timeout: float = 60.0
) -> None:
    """SeaweedFS answers before it has created S3_BUCKET; wait for the bucket itself."""
    import boto3
    from botocore.config import Config
    from botocore.exceptions import BotoCoreError, ClientError

    client = boto3.client(
        "s3",
        endpoint_url=f"http://{cell['endpoint']}",
        aws_access_key_id=cell["access_key"],
        aws_secret_access_key=cell["secret_key"],
        region_name="us-east-1",
        config=Config(retries={"max_attempts": 1}, connect_timeout=2, read_timeout=2),
    )
    deadline = time.monotonic() + timeout
    while True:
        try:
            client.head_bucket(Bucket=bucket)
            return
        except (BotoCoreError, ClientError):
            if time.monotonic() >= deadline:
                pytest.fail(f"The disposable S3 cell never created bucket {bucket!r}")
            time.sleep(0.5)


@pytest.fixture(scope="session")
def minio_container() -> dict[str, str]:
    """Start a disposable SeaweedFS S3 cell for opt-in integration tests."""
    if os.environ.get("USE_TESTCONTAINERS_MINIO") != "1":
        pytest.skip("Set USE_TESTCONTAINERS_MINIO=1 to run the S3 cell")

    try:
        from testcontainers.core.container import DockerContainer
    except ImportError as error:
        pytest.skip(f"testcontainers is unavailable: {error}")

    container = (
        DockerContainer(
            "ghcr.io/chrislusf/seaweedfs:4.48@sha256:4e61d15fd35994cb1e43e1e553dff106794841fd9a99ade2fc8c8bfce4d7872d"
        )
        .with_env("AWS_ACCESS_KEY_ID", "minioadmin")
        .with_env(
            "AWS_SECRET_ACCESS_KEY", "minioadminsecret"
        )  # pragma: allowlist secret
        .with_env("S3_BUCKET", "quality-tests")
        .with_command("mini -dir=/data -s3.port=9000")
        .with_exposed_ports(9000)
    )
    with container as started:
        host = started.get_container_host_ip()
        port = started.get_exposed_port(9000)
        cell = {
            "endpoint": f"{host}:{port}",
            "access_key": "minioadmin",
            "secret_key": "minioadminsecret",  # pragma: allowlist secret
        }
        _wait_for_s3_bucket(cell, "quality-tests")
        yield cell


@pytest.fixture(scope="session")
def spicedb_container() -> dict[str, str]:
    """Start an in-memory SpiceDB cell for opt-in ReBAC integration tests."""
    if os.environ.get("USE_TESTCONTAINERS_SPICEDB") != "1":
        pytest.skip("Set USE_TESTCONTAINERS_SPICEDB=1 to run the SpiceDB cell")

    try:
        from testcontainers.core.container import DockerContainer
    except ImportError as error:
        pytest.skip(f"testcontainers is unavailable: {error}")

    container = (
        DockerContainer(
            "authzed/spicedb:v1.49.1@sha256:601cf2c86069197fff52ee589e1a63329e6812d63b1a4b4ba9d3becf4aa606a6"
        )
        .with_command(
            "serve --grpc-preshared-key test-spicedb-key "
            "--datastore-engine memory --grpc-addr 0.0.0.0:50051"
        )
        .with_exposed_ports(50051)
    )
    with container as started:
        host = started.get_container_host_ip()
        port = started.get_exposed_port(50051)
        endpoint = f"{host}:{port}"
        import grpc

        channel = grpc.insecure_channel(endpoint)
        try:
            grpc.channel_ready_future(channel).result(timeout=30)
        finally:
            channel.close()
        yield {"endpoint": endpoint, "token": "test-spicedb-key"}


@pytest.fixture(scope="session", autouse=True)
def initialize_database_for_tests() -> None:
    """
    Initialize the database engine for the test session.
    Must run after environment variables are set.
    """
    from app.core.database import init_database

    init_database()


@pytest.fixture(scope="session", autouse=True)
def mock_global_redis(
    monkeypatch_session: pytest.MonkeyPatch,
) -> fakeredis.aioredis.FakeRedis:
    """
    Global session-scoped fixture to redirect all Redis connections to fakeredis.
    This prevents 'Error 22' connection errors during test startup.
    """
    import fakeredis.aioredis
    from redis.asyncio import Redis as AsyncRedis

    # Create a shared fake client for the session
    fake_client = fakeredis.aioredis.FakeRedis(decode_responses=True)

    # Stable lock implementation to avoid AsyncMock/deepcopy RuntimeWarnings
    class SimpleAsyncLock:
        async def acquire(self, *_args: object, **_kwargs: object) -> bool:
            return True

        async def release(self, *_args: object, **_kwargs: object) -> None:
            pass

        async def __aenter__(self) -> SimpleAsyncLock:
            return self

        async def __aexit__(self, *_args: object, **_kwargs: object) -> None:
            pass

    from unittest.mock import MagicMock

    import redis.asyncio.client

    fake_lock = SimpleAsyncLock()

    # Monkeypatch the Redis constructor to return our fake client
    monkeypatch_session.setattr(
        AsyncRedis, "from_url", lambda *args, **kwargs: fake_client
    )
    # Also patch the class itself if used as a constructor
    monkeypatch_session.setattr(
        redis.asyncio.client, "Redis", lambda *args, **kwargs: fake_client
    )

    monkeypatch_session.setattr(fake_client, "lock", MagicMock(return_value=fake_lock))

    return fake_client


@pytest.fixture(scope="session", autouse=True)
def monkeypatch_session() -> Iterator[pytest.MonkeyPatch]:
    """Helper fixture to provide monkeypatch at session scope."""
    mp = pytest.MonkeyPatch()
    yield mp
    mp.undo()


@pytest.fixture
def preserve_logging_configuration() -> Iterator[None]:
    """Isolate tests that intentionally replace the process-wide log setup.

    Pytest reuses its capture handlers between tests. Leaving a console
    formatter attached makes later error-path tests render every traceback
    through Rich, including the very large generated sources used by mutmut.
    Restore the original handlers and processors without filtering any records.
    """
    import logging

    import structlog

    import app.core.logging as logging_mod

    root = logging.getLogger()
    handlers = root.handlers[:]
    handler_state = [
        (handler, handler.formatter, handler.level) for handler in handlers
    ]
    root_level = root.level
    configuration = structlog.get_config().copy()
    structlog_configured = structlog.is_configured()
    app_configured = logging_mod._configured
    # configure_logging also reaches the server loggers and, from their filter,
    # the handlers of their parents.
    servers = [
        logging.getLogger(name) for name in (*logging_mod._SERVER_LOGGERS, "gunicorn")
    ]
    server_state = [
        (
            server,
            server.filters[:],
            server.handlers[:],
            [(item, item.formatter, item.level) for item in server.handlers],
        )
        for server in servers
    ]
    filter_state = dict(vars(logging_mod._server_log_formatting))
    try:
        yield
    finally:
        root.handlers[:] = handlers
        root.setLevel(root_level)
        for handler, formatter, level in handler_state:
            handler.setFormatter(formatter)
            handler.setLevel(level)
        structlog.configure(**configuration)
        if not structlog_configured:
            structlog.reset_defaults()
        logging_mod._configured = app_configured
        for server, filters, own, formatting in server_state:
            server.filters[:] = filters
            server.handlers[:] = own
            for handler, formatter, level in formatting:
                handler.setFormatter(formatter)
                handler.setLevel(level)
        vars(logging_mod._server_log_formatting).clear()
        vars(logging_mod._server_log_formatting).update(filter_state)


@pytest.fixture(autouse=True)
def _uninstrument_sqlalchemy_otel_after_test() -> Iterator[None]:
    """Remove process-global SQLAlchemy OpenTelemetry wrappers after each test.

    ``SQLAlchemyInstrumentor.instrument()`` wraps ``sqlalchemy.create_engine``,
    ``create_async_engine`` and ``Engine.connect`` globally even when one engine
    is passed. A test that runs the real ``_configure_otel()`` would otherwise
    leak SQLCommenter suffixes into engines created by later tests in the same
    xdist worker.
    """
    yield
    from opentelemetry.instrumentation.sqlalchemy import SQLAlchemyInstrumentor

    instrumentor = SQLAlchemyInstrumentor()
    if instrumentor.is_instrumented_by_opentelemetry:
        instrumentor.uninstrument()


@pytest.fixture(autouse=True)
def mock_cache_backend(
    monkeypatch: pytest.MonkeyPatch,
    mock_global_redis: fakeredis.aioredis.FakeRedis,
) -> _TestingRedisCache:
    """Ensure the global cache backend uses the fake redis client."""
    from tests.fixtures.services.service_fixtures import _TestingRedisCache

    # Create a wrapper that uses our shared fake client
    mock_cache = _TestingRedisCache(url="redis://localhost", default_ttl=60)
    mock_cache._client = mock_global_redis

    monkeypatch.setattr("app.deps.cache._cache_backend", mock_cache)
    return mock_cache


@pytest.fixture(autouse=True)
async def clear_redis_between_tests(
    mock_global_redis: fakeredis.aioredis.FakeRedis,
) -> AsyncIterator[None]:
    """
    Clear the shared FakeRedis instance and in-memory rate limiters before each test.
    This prevents rate limits and cache data from leaking between tests.
    """
    await mock_global_redis.flushall()
    from app.core.ratelimit import clear_delay_memory, clear_memory_state
    from app.core.ratelimit.circuit_breaker import get_circuit_breaker

    clear_memory_state()
    clear_delay_memory()
    # The rate-limit circuit breaker is a process-wide singleton.  Mutation
    # clean-test unions run many otherwise independent tests in one process;
    # an earlier Redis-failure scenario must not force later memory/Redis
    # contract tests through the stricter fallback path.
    rate_limit_breaker = get_circuit_breaker()
    rate_limit_breaker.reset_for_testing()
    yield
    rate_limit_breaker.reset_for_testing()


@pytest.fixture(autouse=True)
def seed_random_generators() -> None:
    """Ensure random generators are deterministically seeded before each test."""
    import random

    random.seed(42)
    try:
        import numpy as np

        np.random.seed(42)
    except ImportError:
        pass


@pytest.fixture(autouse=True)
def isolate_otel_sdk_disable_switch(monkeypatch):
    """Keep the CI process kill-switch from changing unit-test semantics.

    The backend unit workflow sets ``OTEL_SDK_DISABLED=true`` to prevent an
    application lifespan from starting real telemetry exporters.  Observability
    contract tests deliberately patch ``settings.enable_otel`` and exercise
    provider construction, so inheriting that process-wide switch makes those
    tests silently return ``None`` instead of testing the requested branch.
    Tests that cover the kill-switch explicitly set the variable themselves via
    ``monkeypatch``; this fixture only removes the ambient workflow default.
    """
    monkeypatch.delenv("OTEL_SDK_DISABLED", raising=False)
    yield


@pytest.fixture(autouse=True)
def link_read_db_to_write_db():
    """
    Ensure get_read_db uses the same dependency as get_db during tests.
    This allows tests that override get_db to automatically cover get_read_db,
    preventing issues where read-only endpoints use a different (empty) session.
    """
    from app.core.database import get_db, get_read_db
    from app.main import app

    app.dependency_overrides[get_read_db] = get_db
    yield
    # We carefully remove the override only if it matches our redirection
    current = app.dependency_overrides.get(get_read_db)
    if current == get_db:
        del app.dependency_overrides[get_read_db]


class _MirroringOverrides(dict):
    """A dependency_overrides mapping that keeps Dishka auth variants in step.

    Moved every route onto ``get_current_user_from_dishka`` and friends
    so authentication and the route body share one session.  Hundreds of tests
    still say "pretend this user is logged in" by overriding the legacy name,
    and that intent has not changed -- only the name the route reaches for.
    Mirroring on assignment keeps those tests meaningful while leaving routes
    whose auth a test did *not* override completely untouched, which a blanket
    override would not.
    """

    def __init__(self, source: dict, pairs: tuple[tuple[Any, Any], ...]) -> None:
        super().__init__(source)
        self._pairs = dict(pairs)

    def __setitem__(self, key: Any, value: Any) -> None:
        super().__setitem__(key, value)
        mirrored = self._pairs.get(key)
        if mirrored is not None:
            super().__setitem__(mirrored, value)

    def __delitem__(self, key: Any) -> None:
        super().__delitem__(key)
        mirrored = self._pairs.get(key)
        if mirrored is not None:
            super().pop(mirrored, None)

    def pop(self, key: Any, *default: Any) -> Any:
        mirrored = self._pairs.get(key)
        if mirrored is not None:
            super().pop(mirrored, None)
        return super().pop(key, *default)

    def setdefault(self, key: Any, default: Any = None) -> Any:
        if key not in self:
            self[key] = default
            return default
        return self[key]

    def update(self, *args: Any, **kwargs: Any) -> None:
        for key, value in dict(*args, **kwargs).items():
            self[key] = value

    def __ior__(self, other: Any) -> _MirroringOverrides:
        self.update(other)
        return self


@pytest.fixture(autouse=True)
def link_dishka_auth_to_legacy_auth():
    """Mirror an override of a legacy auth dependency onto its Dishka variant."""

    from app.api.deps import auth as auth_deps
    from app.main import app

    pairs = (
        (auth_deps.get_current_user, auth_deps.get_current_user_from_dishka),
        (
            auth_deps.get_current_user_optional,
            auth_deps.get_current_user_optional_from_dishka,
        ),
        (
            auth_deps.get_current_admin_user,
            auth_deps.get_current_admin_user_from_dishka,
        ),
    )
    original = app.dependency_overrides
    app.dependency_overrides = _MirroringOverrides(original, pairs)
    try:
        yield
    finally:
        app.dependency_overrides = original


@pytest.fixture(autouse=True)
def _reset_settings_cached_properties() -> Iterator[None]:
    """Pop settings @cached_property caches before each test (defense-in-depth).

    pydantic v2 does NOT invalidate a @cached_property (e.g.
    ``event_file_allowed_mime_types_set``) when its underlying RAW field
    (``event_file_allowed_mime_types``) is reassigned. In a shared in-process
    session — mutmut's clean-test runs the changed-modules covering subset in ONE
    pytest process; pytest-xdist within a worker; etc. — a stale derived value could
    otherwise leak across tests: a prior PDF-upload test caches {'application/pdf'},
    then a later text/plain test monkeypatches the raw field but save_attachment
    still reads the stale set. Popping the cached_property entries (identified via the
    class MRO, so pydantic FIELDS are never touched) forces every derived value to
    recompute from the current (monkeypatched-or-default) raw field.

    NOTE: the actual upload-415 seen in mutmut's clean-test was a DIFFERENT root cause
    — six event-upload tests overrode the derived sets via an unrestored
    ``type(settings).event_file_allowed_mime_types_set = property(...)`` CLASS
    mutation that leaked into every later test (fixed by switching them to
    ``monkeypatch.setattr`` in test_event_file_upload.py). That leak rebinds the
    attribute to a plain ``property`` object, which this fixture's
    ``isinstance(..., functools.cached_property)`` enumeration intentionally skips —
    so this fixture is retained purely as defense-in-depth against the genuine
    @cached_property-staleness sub-case, not as the upload-415 fix.
    """
    import functools

    from app.core.config import settings

    cached_names = [
        name
        for klass in type(settings).__mro__
        for name, attr in vars(klass).items()
        if isinstance(attr, functools.cached_property)
    ]
    for name in cached_names:
        settings.__dict__.pop(name, None)
    yield


@pytest.fixture(autouse=True)
def mock_nats_broker(monkeypatch: pytest.MonkeyPatch) -> None:
    """Mock the NATS broker so tests using LifespanManager don't hang on connect()."""
    from app.core.nats_broker import broker

    async def mock_connect(*_args: object, **_kwargs: object) -> None:
        pass

    async def mock_close(*_args: object, **_kwargs: object) -> None:
        pass

    async def mock_run_worker(*_args: object, **_kwargs: object) -> None:
        import asyncio

        try:
            while True:
                await asyncio.sleep(3600)
        except asyncio.CancelledError:
            pass

    async def mock_enqueue(*_args: object, **_kwargs: object) -> str:
        return "mocked_task_id"

    monkeypatch.setattr(broker, "connect", mock_connect)
    monkeypatch.setattr(broker, "close", mock_close)
    monkeypatch.setattr(broker, "run_worker", mock_run_worker)
    monkeypatch.setattr(broker, "enqueue", mock_enqueue)


@pytest.fixture(autouse=True)
def mock_health_checks(monkeypatch):
    """
    Mock health check probes that require external infrastructure (SpiceDB, etc.)
    to prevent 503 Service Unavailable errors in integration tests.
    """

    async def mock_spicedb_health(*args, **kwargs):
        return "ok", 0.0

    monkeypatch.setattr("app.core.health.check_spicedb_health", mock_spicedb_health)

    async def mock_wait_db(*args, **kwargs):
        return None

    monkeypatch.setattr("app.api.health.wait_db", mock_wait_db)
    from app.api.health import (
        reset_health_cache,
        reset_shutdown_flag,
        reset_storage_probe_cache,
    )

    # Cached probe results outlive monkeypatched dependencies. Isolate both
    # cache layers so an earlier failure cannot poison another test's healthz.
    reset_health_cache()
    reset_storage_probe_cache()
    reset_shutdown_flag()
    try:
        yield
    finally:
        reset_health_cache()
        reset_storage_probe_cache()


@pytest.fixture(autouse=True)
def mock_spicedb_permissions():
    """
    Global mock for SpiceDB permissions to prevent 503 errors in integration tests.
    Returns True for all permission checks if user.role == 'admin'.
    """
    from unittest.mock import AsyncMock, MagicMock

    from app.auth.rbac import PermissionChecker
    from app.main import app

    mock_checker = MagicMock(spec=PermissionChecker)

    async def mock_check_admin(user_id: str, *, user: Any = None) -> bool:
        if user and hasattr(user, "role"):
            return cast(bool, user.role == "admin")
        return True  # Default fallback for legacy calls

    async def mock_check_permission(
        resource_type,
        resource_id,
        permission,
        user_id,
        *,
        fully_consistent: bool = False,
    ) -> bool:
        return True

    mock_checker.check_admin = AsyncMock(side_effect=mock_check_admin)
    mock_checker.check_permission = AsyncMock(side_effect=mock_check_permission)

    from app.api.deps.auth import get_permission_checker

    app.dependency_overrides[get_permission_checker] = lambda: mock_checker
    # GraphQL context resolves PermissionChecker directly from Dishka, while
    # REST handlers use the legacy get_permission_checker dependency. Keep the
    # same fail-safe mock on both entry points so tests that temporarily swap a
    # narrow provider container cannot leak an authorization gap into a later
    # in-process pytest/mutmut run.
    app.dependency_overrides[PermissionChecker] = lambda: mock_checker
    yield mock_checker


@pytest.fixture(autouse=True)
def mock_spicedb_relationship_writes(monkeypatch: pytest.MonkeyPatch) -> Iterator[Any]:
    """Keep best-effort event creator/attendee writes off the gRPC channel.

    Tests that assert on the writer patch these names again inside the test body.
    """
    from unittest.mock import AsyncMock, MagicMock

    stub = MagicMock()
    stub.WriteRelationships = AsyncMock(return_value=None)
    monkeypatch.setattr(
        "app.auth.relationships.acquire_shared_spicedb_channel",
        AsyncMock(return_value=MagicMock()),
    )
    monkeypatch.setattr(
        "app.auth.relationships.PermissionsServiceStub",
        MagicMock(return_value=stub),
    )
    yield stub


@pytest.fixture(autouse=True)
def clear_dependency_overrides() -> Iterator[None]:
    """
    Clear ONLY the dependency overrides that were added by the CURRENT test.
    The previous implementation called app.dependency_overrides.clear,
    which destroyed session-scoped permanent overrides installed by fixtures like
    link_read_db_to_write_db and mock_spicedb_permissions. Those session-scoped
    fixtures register their overrides ONCE for the entire test session, but
    clear() wiped them after every test, making subsequent tests use the real
    (unavailable) read-replica and real SpiceDB, causing non-deterministic failures.
    """
    from app.main import app

    # Snapshot the keys of overrides that are already installed (from session-scoped fixtures).
    _permanent_keys = set(app.dependency_overrides.keys())
    yield
    # Remove only test-specific overrides, leaving permanent session-scoped ones intact.
    for key in list(app.dependency_overrides.keys()):
        if key not in _permanent_keys:
            del app.dependency_overrides[key]


# ---------------------------------------------------------------------------
# Reusable N+1 query detection fixture.
#
# Usage:
#   async def test_get_chats_query_count(client, auth_headers, assert_max_queries):
#       async with assert_max_queries(3):
#           resp = await client.get("/chats", headers=auth_headers)
#       assert resp.status_code == 200
#
# The fixture attaches a SQLAlchemy before_cursor_execute listener to the
# synchronous engine underlying the test's AsyncSession and fails the test if
# more than max_count queries were issued inside the context block.
#
# Why listen on the sync engine?  SQLAlchemy fires before_cursor_execute on the
# sync dialect layer — which all async sessions delegate to internally.  This is
# the same approach used by the existing _count_queries() helper in
# test_notifications_service.py and test_event_time_constraints.py, promoted
# here as a globally-available fixture so every test file can use it without
# copy-pasting the boilerplate.
# ---------------------------------------------------------------------------
@pytest.fixture
def assert_max_queries(db_session):
    """Return an async context manager that fails if more than N SQL queries are issued.

    Args:
        db_session: Injected by pytest from tests/fixtures/database/database.py.

    Example::

        async def test_list_users_query_count(client, auth_headers, assert_max_queries):
            async with assert_max_queries(2):
                resp = await client.get("/users", headers=auth_headers)
            assert resp.status_code == 200
    """
    from contextlib import asynccontextmanager

    from sqlalchemy import event

    @asynccontextmanager
    async def _check(max_count: int):
        queries: list[str] = []

        engine = getattr(db_session, "bind", None)
        if engine is None:
            # No engine bound (e.g. pure-unit test without DB) — skip counting.
            yield queries
            return

        sync_engine = engine.sync_engine

        def _before_execute(_conn, _cursor, statement, _params, _ctx, _many) -> None:
            queries.append(statement)

        event.listen(sync_engine, "before_cursor_execute", _before_execute)
        try:
            yield queries
        finally:
            event.remove(sync_engine, "before_cursor_execute", _before_execute)
            if len(queries) > max_count:
                query_list = "\n".join(
                    f"  [{i + 1}] {q[:300]}" for i, q in enumerate(queries)
                )
                pytest.fail(
                    f"Expected ≤{max_count} SQL queries, got {len(queries)}:\n{query_list}"
                )

    return _check


# ---------------------------------------------------------------------------
# SQL Query Logger for DB Performance Gate (Task 1)
# ---------------------------------------------------------------------------
from sqlalchemy import Engine, event

_logged_queries: set[str] = set()
_query_log_lock = Lock()
_query_capture_enabled = False
_require_query_capture = False
_required_query_log_failed = False
_worker_capture_failed = False
_worker_captured_query = False
_QUERY_CAPTURE_SIGNAL = "university_ecosystem_db_perf_capture"


@event.listens_for(Engine, "before_cursor_execute")
def _log_query_before_execute(
    conn, cursor, statement, parameters, context, executing_many
):
    global _required_query_log_failed

    if (
        not _query_capture_enabled
        and not _require_query_capture
        and Path(PROJECT_ROOT).resolve() == _DEFAULT_PROJECT_ROOT
    ):
        return

    stmt_upper = statement.strip().upper()
    if not any(
        stmt_upper.startswith(kw)
        for kw in ("SELECT", "INSERT", "UPDATE", "DELETE", "WITH")
    ):
        return

    normalized_stmt = " ".join(statement.split())
    with _query_log_lock:
        if normalized_stmt in _logged_queries:
            return

        worker_id = os.environ.get("PYTEST_XDIST_WORKER")
        log_suffix = f"_{worker_id}" if worker_id else ""
        log_path = Path(PROJECT_ROOT) / f"tests/queries{log_suffix}.log"
        line = normalized_stmt + "\n"
        try:
            with open(log_path, "a", encoding="utf-8") as log_file:
                if log_file.write(line) != len(line):
                    raise OSError("Incomplete query-log write")
        except OSError:  # RZ-22-01
            if _require_query_capture:
                _required_query_log_failed = True
                raise OSError("DB performance query capture failed") from None
            return

        # Closing the file is part of success. A failed append stays retryable.
        _logged_queries.add(normalized_stmt)


@pytest.hookimpl(optionalhook=True)
def pytest_testnodedown(node: Any, error: object | None) -> None:
    global _worker_capture_failed, _worker_captured_query

    if not _require_query_capture:
        return
    output = getattr(node, "workeroutput", None)
    signal = output.get(_QUERY_CAPTURE_SIGNAL) if isinstance(output, dict) else None
    if (
        error is not None
        or not isinstance(signal, dict)
        or set(signal) != {"failed", "captured"}
        or type(signal["failed"]) is not bool
        or type(signal["captured"]) is not bool
    ):
        _worker_capture_failed = True
        return
    _worker_capture_failed |= signal["failed"]
    _worker_captured_query |= signal["captured"]


@pytest.hookimpl(trylast=True)
def pytest_sessionfinish(session: pytest.Session, exitstatus: int) -> None:
    if not _require_query_capture:
        return
    worker_output = getattr(session.config, "workeroutput", None)
    if isinstance(worker_output, dict):
        worker_output[_QUERY_CAPTURE_SIGNAL] = {
            "failed": _required_query_log_failed,
            "captured": bool(_logged_queries),
        }
        # An idle worker is valid; the controller requires a complete union.
        return

    distributed = bool(
        getattr(getattr(session.config, "option", None), "numprocesses", 0)
    )
    captured = _worker_captured_query or (not distributed and bool(_logged_queries))
    if _required_query_log_failed or _worker_capture_failed or not captured:
        if session.exitstatus == pytest.ExitCode.OK:
            session.exitstatus = pytest.ExitCode.TESTS_FAILED
        plugin_manager = getattr(session.config, "pluginmanager", None)
        reporter = (
            plugin_manager.getplugin("terminalreporter")
            if plugin_manager is not None
            else None
        )
        if reporter is not None:
            reporter.write_sep("=", "DB performance query capture incomplete")


@pytest.fixture(autouse=True)
async def cleanup_asyncio_tasks(
    request: pytest.FixtureRequest,
) -> AsyncIterator[None]:
    """Cancel tasks spawned by the current test without touching test runners.

    Async tests in this suite are executed by both pytest-asyncio and AnyIO.
    AnyIO keeps an internal dispatcher task alive while it runs async fixtures;
    its ``run_asyncgen_fixture`` implementation also creates an outer waiter
    task.  Cancelling every task in ``asyncio.all_tasks()`` therefore cancels
    pytest's own fixture finalizer and prevents database cleanup from running.
    Keep a per-fixture snapshot and only cancel tasks created after setup.  The
    AnyIO dispatcher/waiter are still excluded explicitly because the waiter is
    created after setup and legitimately awaits the fixture finalizer itself.
    """
    import asyncio
    import gc

    from tests.fixtures.database.database import _is_pure_parser_profile_case

    # Snapshot the loop before the test body starts.  The AnyIO dispatcher is
    # present here and must survive teardown; the outer waiter is handled by
    # ``_is_async_test_framework_task`` because it is created later.
    baseline_tasks = set(asyncio.all_tasks())
    yield

    current_task = asyncio.current_task()
    tasks = [
        task
        for task in asyncio.all_tasks()
        if task is not current_task
        and task not in baseline_tasks
        and not _is_async_test_framework_task(task)
    ]
    if tasks:
        for task in tasks:
            task.cancel()
        try:
            await asyncio.wait_for(
                asyncio.gather(*tasks, return_exceptions=True), timeout=3.0
            )
        except TimeoutError:
            pass

    # Reclaim memory to prevent OOM-killer termination in CI. Only the exact
    # allowlisted parser matrices skip the full GC; task scanning and
    # cancellation above remain unconditional. Other tests amortize full
    # collections: one runs after _FULL_GC_TEST_INTERVAL tests or once the RSS
    # has grown by _FULL_GC_RSS_GROWTH_BYTES since the previous collection.
    if not _is_pure_parser_profile_case(request.node):
        if _record_test_for_full_gc(_FULL_GC_STATE, _resident_set_bytes()):
            gc.collect()
            _mark_full_gc(_FULL_GC_STATE, _resident_set_bytes())


# Full-collection amortization rule for cleanup_asyncio_tasks (owner decision
# 2026-11-04): a full gc.collect() runs when either bound is reached first.
_FULL_GC_TEST_INTERVAL = 50
_FULL_GC_RSS_GROWTH_BYTES = 256 * 1024 * 1024


@dataclass
class _FullGcState:
    tests_since_collect: int = 0
    rss_at_collect: int | None = None


_FULL_GC_STATE = _FullGcState()


def _resident_set_bytes() -> int:
    import psutil

    return int(psutil.Process().memory_info().rss)


def _record_test_for_full_gc(state: _FullGcState, rss_bytes: int) -> bool:
    """Count one eligible test and return whether a full collection is due."""
    if state.rss_at_collect is None:
        state.rss_at_collect = rss_bytes
    state.tests_since_collect += 1
    return (
        state.tests_since_collect >= _FULL_GC_TEST_INTERVAL
        or rss_bytes - state.rss_at_collect >= _FULL_GC_RSS_GROWTH_BYTES
    )


def _mark_full_gc(state: _FullGcState, rss_bytes: int) -> None:
    state.tests_since_collect = 0
    state.rss_at_collect = rss_bytes


def _is_async_test_framework_task(task: Any) -> bool:
    """Return whether *task* belongs to pytest's async test harness.

    AnyIO's outer ``_call_in_runner_task`` waiter is created after the cleanup
    fixture setup and consequently cannot be identified by the baseline task
    snapshot.  On Python 3.14 the coroutine's ``__module__`` can be empty,
    however, so identify the runner by its qualified name and source filename
    as well.  Task names are intentionally ignored because callers can
    override them and they differ across Python versions.
    """
    coroutine = task.get_coro()
    module = getattr(coroutine, "__module__", "") or ""
    if module.startswith(("anyio.", "pytest_asyncio.")):
        return True

    qualname = getattr(coroutine, "__qualname__", "")
    if qualname in {
        "TestRunner._run_tests_and_fixtures",
        "TestRunner._call_in_runner_task",
    }:
        return True

    def _is_framework_filename(filename: object) -> bool:
        normalized = str(filename).replace("\\", "/").lower()
        path_parts = {part for part in normalized.split("/") if part}
        return bool(path_parts & {"anyio", "pytest_asyncio"})

    code = getattr(coroutine, "cr_code", None)
    if _is_framework_filename(getattr(code, "co_filename", "")):
        return True

    # A wrapper coroutine may expose application metadata while suspending in
    # the AnyIO runner.  Restrict stack inspection to the runner entry points
    # so application tasks awaiting an AnyIO primitive remain owned by the
    # test and are still cancelled.
    for frame in task.get_stack():
        if frame.f_code.co_name in {
            "_run_tests_and_fixtures",
            "_call_in_runner_task",
        } and _is_framework_filename(frame.f_code.co_filename):
            return True
    return False


def pytest_addoption(parser: pytest.Parser) -> None:
    parser.addoption(
        "--run-quarantined",
        action="store_true",
        default=False,
        help="run quarantined (flaky) tests",
    )
    parser.addoption(
        "--shard-id",
        type=int,
        default=None,
        help="0-based index of the current test shard to run",
    )
    parser.addoption(
        "--num-shards",
        type=int,
        default=None,
        help="Total number of test shards to split tests across",
    )


def _logical_cpu_budget() -> int:
    """Return the logical CPUs this process may schedule on (at least one)."""

    # os.process_cpu_count() is affinity-aware on Python 3.13+; the fallbacks
    # cover older interpreters and platforms without it.
    count = None
    process_cpu_count = getattr(os, "process_cpu_count", None)
    if process_cpu_count is not None:
        count = process_cpu_count()
    if not count and hasattr(os, "sched_getaffinity"):
        count = len(os.sched_getaffinity(0))
    if not count:
        count = os.cpu_count()
    return max(1, count or 1)


def pytest_xdist_auto_num_workers(config: pytest.Config) -> int:
    # pytest-xdist sizes ``-n auto`` from psutil's physical-core count, which
    # halves the worker count on SMT hosts such as the 4-vCPU hosted runner.
    # Size it from logical CPUs instead so the runner's real parallelism is used.
    return _logical_cpu_budget()


def pytest_configure(config: pytest.Config) -> None:
    global _query_capture_enabled, _require_query_capture, _required_query_log_failed
    global _worker_capture_failed, _worker_captured_query

    with _query_log_lock:
        _logged_queries.clear()
        _require_query_capture = (
            os.environ.get("UNIVERSITY_ECOSYSTEM_DB_PERF_CAPTURE_REQUIRED") == "1"
        )
        _query_capture_enabled = _require_query_capture or (
            os.environ.get("UE_TEST_QUERY_LOG") == "1"
        )
        _required_query_log_failed = False
        _worker_capture_failed = False
        _worker_captured_query = False

    invocation_args = tuple(str(arg) for arg in config.invocation_params.args)
    explicit_basetemp = any(
        arg == "--basetemp" or arg.startswith("--basetemp=") for arg in invocation_args
    )
    if not explicit_basetemp:
        config.option.basetemp = str(_create_automatic_basetemp())
    config.addinivalue_line("markers", "quarantine: mark test as quarantined/flaky")


def pytest_runtest_setup(item: pytest.Item) -> None:
    # The marker, not the keywords: those also hold folder names, parameter ids
    # and function attributes, which would drop a test that nobody quarantined.
    marked = item.get_closest_marker("quarantine") is not None
    if marked and not item.config.getoption("--run-quarantined"):
        pytest.skip("skipping quarantined flaky test (use --run-quarantined to run)")


def _duration_history_object(pairs: list[tuple[str, object]]) -> dict[str, object]:
    payload: dict[str, object] = {}
    for key, value in pairs:
        if key in payload:
            raise ValueError(f"duplicate key {key!r}")
        payload[key] = value
    return payload


def _load_historical_test_durations(path: Path) -> tuple[dict[str, float], float]:
    """Load the shard planner's tracked timing input without silent fallback."""

    try:
        payload = json.loads(
            path.read_text(encoding="utf-8"),
            object_pairs_hook=_duration_history_object,
        )
    except (OSError, UnicodeError, ValueError) as error:
        raise pytest.UsageError(
            f"Unable to read historical test durations: {error}"
        ) from error
    if not isinstance(payload, dict):
        raise pytest.UsageError(
            "Invalid historical test durations: root must be an object"
        )

    raw_durations = payload.get("durations", {})
    if not isinstance(raw_durations, dict):
        raise pytest.UsageError(
            "Invalid historical test durations: durations must be an object"
        )
    raw_default = payload.get("default_duration_seconds", 1.0)
    if (
        isinstance(raw_default, bool)
        or not isinstance(raw_default, int | float)
        or not math.isfinite(float(raw_default))
        or raw_default < 0
    ):
        raise pytest.UsageError(
            "Invalid historical test durations: default duration must be finite and non-negative"
        )

    durations: dict[str, float] = {}
    for test_path, raw_duration in raw_durations.items():
        if (
            not isinstance(test_path, str)
            or not test_path
            or isinstance(raw_duration, bool)
            or not isinstance(raw_duration, int | float)
            or not math.isfinite(float(raw_duration))
            or raw_duration < 0
        ):
            raise pytest.UsageError(
                "Invalid historical test durations: entries must map non-empty paths "
                "to finite non-negative numbers"
            )
        durations[test_path] = float(raw_duration)
    return durations, float(raw_default)


def _planned_file_durations(
    file_to_items: Mapping[str, Sequence[object]], durations: Mapping[str, float]
) -> list[tuple[str, float]]:
    """Estimate each collected file's cost for greedy shard planning.

    The history stores measured seconds per file, not per-item counts, so the
    per-item cost comes from the files that have both a measurement and a
    collection in this run.  An unknown file is then priced at its own item
    count times that per-item cost.  The historical ``default_duration_seconds``
    is a per-file median and must not be multiplied by item counts.
    """

    known = [path for path in file_to_items if path in durations]
    known_items = sum(len(file_to_items[path]) for path in known)
    known_seconds = sum(durations[path] for path in known)
    per_item = known_seconds / known_items if known_items else 1.0
    return [
        (
            path,
            durations[path] if path in durations else len(file_items) * per_item,
        )
        for path, file_items in file_to_items.items()
    ]


def pytest_collection_modifyitems(config, items):
    shard_id = config.getoption("--shard-id")
    num_shards = config.getoption("--num-shards")

    if shard_id is not None or num_shards is not None:
        if shard_id is None or num_shards is None:
            raise pytest.UsageError(
                "Both --shard-id and --num-shards must be specified together."
            )
        if shard_id < 0 or shard_id >= num_shards:
            raise pytest.UsageError(
                f"--shard-id must be between 0 and {num_shards - 1} inclusive."
            )

        from collections import defaultdict

        # Keep the complete collection before filtering so CI can prove that
        # the four selected shard populations are a disjoint cover of the
        # same test universe.  The manifest is opt-in through the environment
        # and therefore does not create files during ordinary local runs.
        all_items = list(items)

        # 1. Group items by file
        file_to_items = defaultdict(list)
        for item in all_items:
            rel_path = os.path.relpath(item.fspath, PROJECT_ROOT).replace("\\", "/")
            file_to_items[rel_path].append(item)

        # 2. Load durations
        durations_path = PROJECT_ROOT / "quality" / "test-durations.json"
        durations = {}
        if durations_path.exists():
            durations, _default_per_file = _load_historical_test_durations(
                durations_path
            )

        # 3. Estimate duration of each file
        file_durations = _planned_file_durations(file_to_items, durations)

        # Sort files descending by duration for greedy sharding
        file_durations.sort(key=lambda x: x[1], reverse=True)

        # 4. Partition files greedily
        shards = [[] for _ in range(num_shards)]
        shard_sums = [0.0 for _ in range(num_shards)]

        for file_path, duration in file_durations:
            min_idx = shard_sums.index(min(shard_sums))
            shards[min_idx].append(file_path)
            shard_sums[min_idx] += duration

        # 5. Filter items
        allowed_files = set(shards[shard_id])
        sharded_items = [
            item
            for item in all_items
            if os.path.relpath(item.fspath, PROJECT_ROOT).replace("\\", "/")
            in allowed_files
        ]

        items[:] = sharded_items

        manifest_path = os.environ.get("PYTEST_SHARD_MANIFEST", "").strip()
        if manifest_path:
            from scripts.quality.pytest_shard_manifest import (
                ManifestError,
                write_manifest,
            )

            try:
                write_manifest(
                    Path(manifest_path),
                    shard_id=shard_id,
                    num_shards=num_shards,
                    all_nodeids=[str(item.nodeid) for item in all_items],
                    selected_nodeids=[str(item.nodeid) for item in sharded_items],
                )
            except (AttributeError, ManifestError) as error:
                raise pytest.UsageError(
                    f"Unable to write pytest shard manifest: {error}"
                ) from error


# ---------------------------------------------------------------------------
# Calling a Dishka-injected endpoint directly
# ---------------------------------------------------------------------------
# ``@inject`` reads the container from the endpoint's own ``Request``
# parameter (dishka/integrations/fastapi.py::_container_getter), resolves each
# injected parameter with ``await container.get(Type, component)`` and passes
# the results as keyword arguments.  A test that calls an endpoint function
# directly therefore cannot pass those services itself -- that raises "got
# multiple values for keyword argument" -- and must supply a request instead.
#
# ``injected_request`` keeps such a test the shape it had before the
# migration: name the objects the endpoint should receive and hand the result
# to the endpoint as ``request=``.


class _StubDishkaContainer:
    """Resolve only what a test explicitly provided, and fail loudly otherwise."""

    def __init__(self, provided: dict[str, Any]) -> None:
        self._provided = provided

    async def get(self, dependency: Any, component: str = "") -> Any:
        # ``AsyncDatabaseSession`` is an alias for ``Any`` at runtime, so the
        # container asks for ``Any``; accept the name tests actually write.
        candidates = [getattr(dependency, "__name__", None), str(dependency)]
        if dependency is Any:
            candidates.append("AsyncDatabaseSession")
        for name in candidates:
            if name in self._provided:
                return self._provided[name]
        name = candidates[0] or candidates[1]
        raise AssertionError(
            f"the endpoint asked the container for {name!r}"
            f"{f' in component {component!r}' if component else ''}, which this "
            "test did not provide; add it to the provides= mapping"
        )


def injected_request(**provided: Any) -> Any:
    """Return a stub ``Request`` whose container yields ``provided``.

    Keys are annotation names, so ``injected_request(NewsService=service)``
    satisfies a parameter annotated ``FromDishka[NewsService]``.  The stub also
    carries ``app.state`` because some endpoints reach through it.
    """

    from types import SimpleNamespace

    return SimpleNamespace(
        state=SimpleNamespace(dishka_container=_StubDishkaContainer(provided)),
        app=SimpleNamespace(state=SimpleNamespace()),
        headers={},
        query_params={},
        cookies={},
    )


@pytest.fixture
def injected_request_factory():
    """Fixture form of :func:`injected_request` for tests that prefer injection."""

    return injected_request


async def call_injected(endpoint: Any, *args: Any, **kwargs: Any) -> Any:
    """Call a ``@inject`` endpoint directly, wiring the container for it.

    Dishka takes the container from a parameter annotated exactly ``Request``
    when the endpoint declares one, and otherwise from the hidden
    ``___dishka_request`` parameter it adds itself.  Tests should not have to
    know which shape an endpoint has, so pass the objects the endpoint needs as
    ``provides=`` and let this helper place the stub correctly.
    """

    import inspect

    provides: dict[str, Any] = kwargs.pop("provides", {})
    stub = injected_request(**provides)
    parameters = inspect.signature(endpoint).parameters

    # Dishka's container getter reads ``kwargs["request"]``, so a positional
    # request would be invisible to it.  Bind every positional argument to its
    # parameter name first; after this the call is purely keyword-based.
    names = [
        name
        for name, parameter in parameters.items()
        if parameter.kind
        in (
            inspect.Parameter.POSITIONAL_ONLY,
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
        )
    ]
    for position, value in enumerate(args):
        if position < len(names):
            kwargs.setdefault(names[position], value)
    args = ()

    # Order matters.  Dishka only reads ``kwargs["request"]`` when the endpoint
    # declares a parameter typed exactly ``Request``; otherwise it adds
    # ``___dishka_request`` of its own.  An endpoint whose ``request`` is a
    # request *body* model -- app/api/dlq.py has one -- therefore has both
    # names in its signature, and only the hidden one carries the container.
    if "___dishka_request" in parameters:
        kwargs["___dishka_request"] = stub
    elif "request" in parameters:
        supplied = kwargs.get("request")
        if supplied is None:
            kwargs["request"] = stub
        else:
            # Keep the caller's request -- it may carry headers the endpoint
            # reads -- and only attach the container to it.
            state = getattr(supplied, "state", None)
            if state is None:
                from types import SimpleNamespace

                supplied.state = SimpleNamespace()
                state = supplied.state
            state.dishka_container = stub.state.dishka_container

    return await endpoint(*args, **kwargs)


# ---------------------------------------------------------------------------
# Binding the app's Dishka container to the test session
# ---------------------------------------------------------------------------
# The suite isolates the database by overriding ``get_db`` through FastAPI's
# dependency_overrides.  A Dishka-injected endpoint never consults those
# overrides, so once a route asks for ``FromDishka[AsyncDatabaseSession]`` it
# would open its own session while ``get_current_user`` still used the test's
# -- SQLAlchemy then raises "Object is already attached to session N".
#
# Rebinding the container is the equivalent lever: the same session object is
# handed to both components so reads and writes in a test stay on one identity
# map.  The read component deliberately resolves to the same session here,
# matching the existing ``dependency_overrides[get_read_db] = get_db`` rule.


def test_session_overrides(app: Any) -> tuple[Any, ...]:
    """Providers that make Dishka follow ``dependency_overrides[get_db]``.

    The suite already has one lever for database isolation -- overriding
    ``get_db`` (and ``get_read_db``) on the app -- and hundreds of tests pull
    it.  Rather than teach each of them about the container, the test container
    resolves ``AsyncDatabaseSession`` through that same override, so a
    Dishka-injected endpoint lands on exactly the session the test installed.
    When no override is present the application provider is used unchanged.
    """

    from dishka import Provider, Scope, provide

    from app.core.database import get_db, get_read_db
    from app.core.di.read_replica import READ_COMPONENT
    from app.core.protocols import AsyncDatabaseSession

    async def _resolve(dependency: Any):
        # No override means the test wants the real dependency, exactly as it
        # got before the endpoint moved to Dishka.  Generator dependencies are
        # driven to completion rather than abandoned after their first yield:
        # leaving ``get_db``'s ``async with`` unfinished closes the session
        # from the wrong task and raises IllegalStateChangeError.
        produced = app.dependency_overrides.get(dependency, dependency)()
        if inspect.isasyncgen(produced):
            try:
                yield await anext(produced)
            finally:
                await produced.aclose()
            return
        if inspect.isgenerator(produced):
            try:
                yield next(produced)
            finally:
                produced.close()
            return
        if inspect.isawaitable(produced):
            produced = await produced
        yield produced

    class _OverrideAwareSession(Provider):
        @provide(scope=Scope.REQUEST)
        async def session(self) -> AsyncIterator[AsyncDatabaseSession]:
            async for resolved in _resolve(get_db):
                yield resolved

    class _OverrideAwareReadSession(Provider):
        component = READ_COMPONENT

        @provide(scope=Scope.REQUEST)
        async def session(self) -> AsyncIterator[AsyncDatabaseSession]:
            # conftest already maps get_read_db onto get_db for tests, so this
            # follows whichever the test actually installed.
            async for resolved in _resolve(get_read_db):
                yield resolved

    return (_OverrideAwareSession(), _OverrideAwareReadSession())


@contextlib.contextmanager
def dishka_overrides(app: Any, **provides: Any):
    """Temporarily make the app's container yield ``provides`` for a test.

    The HTTP-level counterpart of :func:`call_injected`.  A test that used to
    write ``app.dependency_overrides[get_x_service] = ...`` needs this instead
    once the endpoint injects that service, because Dishka never consults
    FastAPI's overrides.  Keys are type names, matching ``provides=``.
    """

    from app.core.di_provider import create_dishka_container

    # Swap the container on app.state rather than calling setup_dishka: that
    # helper also installs middleware, and Starlette refuses to add middleware
    # to an application that has already started.
    previous = getattr(app.state, "dishka_container", None)
    app.state.dishka_container = create_dishka_container(
        overrides=(*test_session_overrides(app), *_override_providers(**provides))
    )
    try:
        yield
    finally:
        app.state.dishka_container = previous


def _override_providers(**provides: Any) -> tuple[Any, ...]:
    """Build the providers that substitute ``provides`` in every component.

    A route reaches a read-replica service with
    ``Annotated[T, FromComponent(READ_COMPONENT)]``, and dishka components do
    not fall back to the default one: a provider registered only in the
    default component leaves such a route resolving the real service, and the
    substitution silently does nothing.  Registering the same binding in both
    components makes a test's replacement apply wherever the endpoint asks for
    it.
    """

    from dishka import Provider, Scope

    from app.core.di.read_replica import READ_COMPONENT

    provider = Provider(scope=Scope.REQUEST)
    for name, value in provides.items():
        dependency = _PROVIDABLE_TYPES[name]
        # These call sites grew out of ``dependency_overrides[get_x] = ...``,
        # which accepted either the object or a zero-argument factory for it.
        # A plain function is never itself a service, so calling it here keeps
        # both spellings working instead of provisioning the function object.
        if isinstance(value, types.FunctionType) and isinstance(dependency, type):
            value = value()
        provider.provide(
            (lambda bound: lambda: bound)(value),
            provides=dependency,
            scope=Scope.REQUEST,
        )
    return (provider, provider.to_component(READ_COMPONENT))


class _ProvidableTypes(dict):
    """Resolve a type name to the class the container provides it under."""

    _MODULES = (
        "app.services.audit_service",
        "app.services.secure_audit_service",
        "app.services.auth_service",
        "app.services.news_service",
        "app.services.event_service",
        "app.services.story_service",
        "app.services.schedule_service",
        "app.services.group_service",
        "app.services.notification_service",
        "app.services.vector_service",
        "app.services.user_service",
        "app.services.chat.query_service",
        "app.services.chat.creation_service",
        "app.services.chat.command_service",
        "app.cqrs.queries",
    )

    def __missing__(self, name: str) -> Any:
        import importlib

        for module_name in self._MODULES:
            try:
                module = importlib.import_module(module_name)
            except ImportError:
                # A module that cannot be imported simply cannot own the name.
                continue
            found = getattr(module, name, None)
            if found is not None:
                self[name] = found
                return found
        raise KeyError(
            f"{name!r} is not a type this helper knows how to provide; add its "
            "module to _ProvidableTypes._MODULES"
        )


_PROVIDABLE_TYPES = _ProvidableTypes()


@pytest.fixture
def dishka_override(app):
    """Install container overrides for a test, restoring them at teardown.

    The fixture form of :func:`dishka_overrides`, for tests that used to write
    ``app.dependency_overrides[get_x_service] = lambda: svc`` and have no
    convenient place for a ``with`` block.  Call it as
    ``dishka_override(NewsService=service)``; repeated calls accumulate.
    """

    from app.core.di_provider import create_dishka_container

    previous = getattr(app.state, "dishka_container", None)
    installed: dict[str, Any] = {}

    def install(**provides: Any) -> None:
        installed.update(provides)
        app.state.dishka_container = create_dishka_container(
            overrides=(
                *test_session_overrides(app),
                *_override_providers(**installed),
            )
        )

    yield install

    app.state.dishka_container = previous


_ACTIVE_DISHKA_OVERRIDES: dict[str, Any] = {}


def install_dishka_override(app: Any, **provides: Any) -> None:
    """Substitute a service in the app's container for the current test.

    The replacement for ``app.dependency_overrides[get_x_service] = ...`` on a
    Dishka-injected route, which never reads FastAPI's overrides.  Repeated
    calls accumulate, and ``_reset_dishka_overrides`` restores the container
    when the test ends, so callers need no teardown of their own.
    """

    from app.core.di_provider import create_dishka_container

    _ACTIVE_DISHKA_OVERRIDES.update(provides)
    app.state.dishka_container = create_dishka_container(
        overrides=(
            *test_session_overrides(app),
            *_override_providers(**_ACTIVE_DISHKA_OVERRIDES),
        )
    )


def build_dishka_app(*routers: Any, **provides: Any) -> Any:
    """Build a standalone FastAPI app whose routes can resolve from a container.

    ``install_dishka_override`` only swaps the container on ``app.state``; it
    assumes dishka's middleware is already there to copy it onto the request,
    which is true for ``app.main.app`` but not for an app a test assembles
    itself.  Without the middleware an injected route raises
    ``AttributeError: 'State' object has no attribute 'dishka_container'``, so
    a test that builds its own app needs this instead.
    """

    from dishka.integrations.fastapi import setup_dishka
    from fastapi import FastAPI

    from app.core.di_provider import create_dishka_container

    test_app = FastAPI()
    for router in routers:
        test_app.include_router(router)
    setup_dishka(
        create_dishka_container(
            overrides=(
                *test_session_overrides(test_app),
                *_override_providers(**provides),
            )
        ),
        test_app,
    )
    return test_app


@pytest.fixture(autouse=True)
def _reset_dishka_overrides():
    """Drop any container substitution a test installed."""

    yield
    if not _ACTIVE_DISHKA_OVERRIDES:
        return
    _ACTIVE_DISHKA_OVERRIDES.clear()
    from app.core.di_provider import create_dishka_container
    from app.main import app

    app.state.dishka_container = create_dishka_container(
        overrides=test_session_overrides(app)
    )
