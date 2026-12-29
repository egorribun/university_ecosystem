"""Disposable Docker targets for the restore drill, and the guards around them.

The drill never receives a database URL, an object-store endpoint or a bucket
name from its caller. It creates its own labelled containers and volumes on the
local Docker daemon, publishes them on 127.0.0.1 only, and refuses to touch any
resource that does not carry this run's ownership labels. Every guard fails
closed: when ownership cannot be proved the operation is refused.
"""

from __future__ import annotations

import hashlib
import http.client
import json
import os
import re
import secrets
import shutil
import subprocess
import threading
import time
import uuid
from collections.abc import Callable, Mapping, Sequence
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, NamedTuple
from urllib.parse import quote, urlsplit

NAME_PREFIX = "ue-restore-drill-"
RUN_LABEL = "ue.restore-drill.run"
OWNER_LABEL = "ue.restore-drill.owner"
STATE_SCHEMA = 1
LOCAL_DOCKER_SCHEMES = ("unix://", "npipe://")
DATABASE_CONTAINER_PORT = 5432
OBJECT_STORE_CONTAINER_PORT = 9000
MIN_FREE_DISK_BYTES = 8 * 1024**3
# Scratch space for dump files inside the PostgreSQL container. It sits in the
# container's own layer, not in the data volume, and is removed after each use.
CONTAINER_SCRATCH_DIR = "/var/lib/postgresql"

_RUN_ID_RE = re.compile(r"^[0-9a-f]{12}$")
_ROLE_RE = re.compile(r"^[a-z][a-z0-9-]{1,23}$")
_DIGEST_PINNED_RE = re.compile(
    r"^[A-Za-z0-9._/-]+(?::[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$"
)
_PG_ROLE_NAME_RE = re.compile(r"^[a-z_][a-z0-9_]{0,62}$")
_SERVICE_HEADER_RE = re.compile(r"^  ([A-Za-z0-9_-]+):\s*$")
_IMAGE_LINE_RE = re.compile(r"^    image:\s*(\S+)\s*$")


class DrillError(RuntimeError):
    """The drill cannot continue; the message is already free of secrets."""


class RefusedTargetError(DrillError):
    """A guard refused to act because disposable ownership was not proved."""


class UsageError(DrillError):
    """The command line asked for something outside the drill's limits."""


class CommandResult(NamedTuple):
    returncode: int
    stdout: str
    stderr: str


@dataclass(frozen=True)
class RunIdentity:
    """Who owns the resources of one run. The token never leaves this process."""

    run_id: str
    token: str = field(repr=False)

    @classmethod
    def new(cls) -> RunIdentity:
        return cls(run_id=uuid.uuid4().hex[:12], token=secrets.token_hex(16))

    def __post_init__(self) -> None:
        if not _RUN_ID_RE.fullmatch(self.run_id) or len(self.token) < 16:
            raise RefusedTargetError("run identity is malformed")

    @property
    def owner_fingerprint(self) -> str:
        return hashlib.sha256(self.token.encode("ascii")).hexdigest()[:24]

    @property
    def labels(self) -> dict[str, str]:
        return {RUN_LABEL: self.run_id, OWNER_LABEL: self.owner_fingerprint}

    def resource_name(self, role: str) -> str:
        if not _ROLE_RE.fullmatch(role):
            raise RefusedTargetError("resource role is malformed")
        return f"{NAME_PREFIX}{self.run_id}-{role}"

    @property
    def source_database(self) -> str:
        return f"drill_{self.run_id}_src"

    @property
    def restore_database(self) -> str:
        return f"restore_drill_{self.run_id}"

    @property
    def source_bucket(self) -> str:
        return f"drill-{self.run_id}-src"

    @property
    def backup_bucket(self) -> str:
        return f"drill-{self.run_id}-bak"

    @property
    def restore_bucket(self) -> str:
        return f"drill-{self.run_id}-rst"


@dataclass(frozen=True)
class OwnedResource:
    kind: str
    name: str
    role: str
    image: str | None = None


@dataclass(frozen=True)
class DatabaseEndpoint:
    role: str
    container: str
    port: int
    user: str
    password: str = field(repr=False)
    database: str
    host: str = "127.0.0.1"

    def url(self, *, database: str | None = None, scheme: str = "postgresql") -> str:
        return (
            f"{scheme}://{quote(self.user, safe='')}:{quote(self.password, safe='')}"
            f"@{self.host}:{self.port}/{database or self.database}"
        )

    @property
    def admin_url(self) -> str:
        return self.url(database="postgres")


@dataclass(frozen=True)
class ObjectStoreEndpoint:
    role: str
    container: str
    port: int
    access_key: str = field(repr=False)
    secret_key: str = field(repr=False)
    bucket: str
    host: str = "127.0.0.1"

    @property
    def endpoint_url(self) -> str:
        return f"http://{self.host}:{self.port}"


def parse_sandbox_images(compose_text: str) -> dict[str, str]:
    """Read the pinned PostgreSQL and object-store images from the sandbox file.

    The drill runs the images that the repository already pins for its
    disposable sandbox. A reference without an immutable digest is refused.
    """
    services: dict[str, str] = {}
    current: str | None = None
    in_services = False
    for line in compose_text.splitlines():
        if line.startswith("services:"):
            in_services = True
            continue
        if in_services and line and not line.startswith((" ", "#")):
            in_services = False
        if not in_services:
            continue
        header = _SERVICE_HEADER_RE.match(line)
        if header:
            current = header.group(1)
            continue
        image = _IMAGE_LINE_RE.match(line)
        if image and current is not None and current not in services:
            services[current] = image.group(1).strip("\"'")
    result: dict[str, str] = {}
    for service, label in (("postgres", "postgres"), ("minio", "object_store")):
        reference = services.get(service)
        if reference is None or not _DIGEST_PINNED_RE.fullmatch(reference):
            raise DrillError(
                f"sandbox Compose service {service} has no digest-pinned image"
            )
        result[label] = reference
    return result


class DockerCli:
    """The only place that starts the Docker CLI."""

    def __init__(
        self,
        executable: str,
        *,
        runner: Callable[..., Any] = subprocess.run,
        environ: Mapping[str, str] | None = None,
        redact: Callable[[str], str] = lambda text: text,
        default_timeout: float = 300.0,
    ) -> None:
        self._executable = executable
        self._runner = runner
        self._environ = dict(os.environ if environ is None else environ)
        self._redact = redact
        self._default_timeout = default_timeout

    def run(
        self,
        args: Sequence[str],
        *,
        env: Mapping[str, str] | None = None,
        timeout: float | None = None,
        check: bool = True,
    ) -> CommandResult:
        environment = dict(self._environ)
        if env:
            environment.update(env)
        try:
            completed = self._runner(
                [self._executable, *args],
                env=environment,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=timeout or self._default_timeout,
                check=False,
            )
        except subprocess.TimeoutExpired:
            raise DrillError(f"docker {args[0]} timed out") from None
        except OSError:
            raise DrillError("the docker executable could not be started") from None
        result = CommandResult(
            completed.returncode, completed.stdout or "", completed.stderr or ""
        )
        if check and result.returncode != 0:
            tail = self._redact(result.stderr.strip())[-400:]
            raise DrillError(
                f"docker {' '.join(args[:2])} failed with exit code "
                f"{result.returncode}: {tail}"
            )
        return result


def find_docker(which: Callable[[str], str | None] = shutil.which) -> str:
    executable = which("docker")
    if not executable:
        raise DrillError("docker is not on PATH")
    return executable


def require_local_docker(cli: DockerCli, environ: Mapping[str, str]) -> None:
    """Refuse a remote daemon: the drill creates and deletes containers."""
    host = environ.get("DOCKER_HOST", "").strip()
    if host and not host.startswith(LOCAL_DOCKER_SCHEMES):
        raise RefusedTargetError("DOCKER_HOST points at a remote daemon")
    context = cli.run(["context", "show"]).stdout.strip()
    endpoint = cli.run(
        ["context", "inspect", context, "--format", "{{.Endpoints.docker.Host}}"]
    ).stdout.strip()
    if not endpoint.startswith(LOCAL_DOCKER_SCHEMES):
        raise RefusedTargetError("the active Docker context is not a local daemon")


def require_images_present(cli: DockerCli, images: Mapping[str, str]) -> None:
    """The drill never pulls: an image download is an owner decision."""
    for label, reference in images.items():
        if cli.run(["image", "inspect", reference], check=False).returncode != 0:
            raise DrillError(
                f"image for {label} is not present locally and the drill does "
                "not pull images"
            )


def require_free_disk(
    path: Path,
    minimum_bytes: int = MIN_FREE_DISK_BYTES,
    *,
    usage: Callable[[Path], Any] = shutil.disk_usage,
) -> int:
    free = int(usage(path).free)
    if free < minimum_bytes:
        raise DrillError(
            f"only {free // 1024**2} MiB free; the drill needs at least "
            f"{minimum_bytes // 1024**2} MiB"
        )
    return free


def wait_until(
    probe: Callable[[], bool],
    *,
    what: str,
    timeout_seconds: float,
    interval_seconds: float = 0.5,
    monotonic: Callable[[], float] = time.monotonic,
    pause: Callable[[float], object] = threading.Event().wait,
) -> None:
    """Bounded retry; ``probe`` returns True when ready."""
    deadline = monotonic() + timeout_seconds
    while True:
        try:
            if probe():
                return
        except (OSError, DrillError, http.client.HTTPException):
            pass
        if monotonic() >= deadline:
            raise DrillError(f"{what} was not ready within {timeout_seconds:.0f} s")
        pause(interval_seconds)


class ResourceRegistry:
    """Every resource this run plans to create, saved before it is created.

    The state file lets ``cleanup`` finish a run whose process was killed. It
    names resources and holds the ownership token; it contains no credentials.
    """

    def __init__(self, identity: RunIdentity, state_path: Path) -> None:
        self.identity = identity
        self._state_path = state_path
        self._resources: list[OwnedResource] = []

    @property
    def resources(self) -> tuple[OwnedResource, ...]:
        return tuple(self._resources)

    def _check_name(self, resource: OwnedResource) -> None:
        expected = self.identity.resource_name(resource.role)
        if resource.name != expected and not resource.name.startswith(f"{expected}-"):
            raise RefusedTargetError("resource name does not belong to this run")
        if resource.kind not in {"container", "volume"}:
            raise RefusedTargetError("unsupported resource kind")

    def plan(self, resource: OwnedResource) -> None:
        self._check_name(resource)
        if any(
            known.kind == resource.kind and known.name == resource.name
            for known in self._resources
        ):
            raise RefusedTargetError("resource is already planned")
        self._resources.append(resource)
        self.save()

    def save(self) -> None:
        payload = {
            "schema": STATE_SCHEMA,
            "run_id": self.identity.run_id,
            "token": self.identity.token,
            "resources": [asdict(resource) for resource in self._resources],
        }
        self._state_path.parent.mkdir(parents=True, exist_ok=True)
        temporary = self._state_path.with_suffix(".tmp")
        temporary.write_text(json.dumps(payload, indent=2), encoding="utf-8")
        os.replace(temporary, self._state_path)
        try:
            self._state_path.chmod(0o600)
        except OSError:
            pass

    def forget_state(self) -> bool:
        try:
            self._state_path.unlink(missing_ok=True)
        except OSError:
            return False
        return True

    @classmethod
    def load(cls, state_path: Path, run_id: str) -> ResourceRegistry:
        """Read a recorded run; anything unexpected is refused."""
        try:
            payload = json.loads(state_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raise RefusedTargetError(
                "no readable state for this run; ownership cannot be proved"
            ) from None
        if (
            not isinstance(payload, dict)
            or payload.get("schema") != STATE_SCHEMA
            or payload.get("run_id") != run_id
            or not isinstance(payload.get("token"), str)
            or not isinstance(payload.get("resources"), list)
        ):
            raise RefusedTargetError("the state file does not describe this run")
        registry = cls(RunIdentity(run_id=run_id, token=payload["token"]), state_path)
        for entry in payload["resources"]:
            if not isinstance(entry, dict):
                raise RefusedTargetError("the state file has a malformed resource")
            image = entry.get("image")
            resource = OwnedResource(
                kind=str(entry.get("kind")),
                name=str(entry.get("name")),
                role=str(entry.get("role")),
                image=image if isinstance(image, str) else None,
            )
            try:
                registry._check_name(resource)
            except RefusedTargetError:
                raise RefusedTargetError(
                    "the state file names a foreign resource"
                ) from None
            registry._resources.append(resource)
        return registry


def _label_arguments(identity: RunIdentity) -> list[str]:
    arguments: list[str] = []
    for key, value in identity.labels.items():
        arguments += ["--label", f"{key}={value}"]
    return arguments


def _inspect(cli: DockerCli, resource: OwnedResource) -> dict[str, Any] | None:
    """Return the Docker object, or None when it does not exist."""
    command = (
        ["inspect", "--type", "container", resource.name]
        if resource.kind == "container"
        else ["volume", "inspect", resource.name]
    )
    result = cli.run(command, check=False)
    if result.returncode != 0:
        if "no such" in result.stderr.lower():
            return None
        raise DrillError(f"cannot inspect {resource.kind} {resource.name}")
    try:
        parsed = json.loads(result.stdout)
    except ValueError:
        raise DrillError(f"unreadable inspect output for {resource.name}") from None
    if (
        not isinstance(parsed, list)
        or len(parsed) != 1
        or not isinstance(parsed[0], dict)
    ):
        raise DrillError(f"unexpected inspect output for {resource.name}")
    return parsed[0]


def _labels_of(document: Mapping[str, Any], kind: str) -> Mapping[str, Any]:
    raw = (
        document.get("Config", {}).get("Labels")
        if kind == "container"
        else document.get("Labels")
    )
    return raw if isinstance(raw, dict) else {}


def require_owned(
    cli: DockerCli, identity: RunIdentity, resource: OwnedResource
) -> dict[str, Any] | None:
    """Prove ownership of an existing resource; None means it is absent."""
    document = _inspect(cli, resource)
    if document is None:
        return None
    labels = _labels_of(document, resource.kind)
    if (
        labels.get(RUN_LABEL) != identity.run_id
        or labels.get(OWNER_LABEL) != identity.owner_fingerprint
    ):
        raise RefusedTargetError(
            f"{resource.kind} {resource.name} does not carry this run's ownership labels"
        )
    if resource.kind == "container":
        if str(document.get("Name", "")).lstrip("/") != resource.name:
            raise RefusedTargetError(f"container name mismatch for {resource.name}")
        if resource.image and document.get("Config", {}).get("Image") != resource.image:
            raise RefusedTargetError(f"image mismatch for {resource.name}")
    return document


def remove_owned(cli: DockerCli, identity: RunIdentity, resource: OwnedResource) -> str:
    """Delete one resource after proving ownership; verify that it is gone."""
    if require_owned(cli, identity, resource) is None:
        return "absent"
    if resource.kind == "container":
        cli.run(["rm", "--force", "--volumes", resource.name])
    else:
        cli.run(["volume", "rm", resource.name])
    if _inspect(cli, resource) is not None:
        raise DrillError(
            f"{resource.kind} {resource.name} is still present after removal"
        )
    return "removed"


def cleanup_resources(
    cli: DockerCli,
    registry: ResourceRegistry,
    *,
    roles: Sequence[str] | None = None,
) -> dict[str, list[str]]:
    """Remove what the registry lists, containers before volumes; never raises."""
    removed: list[str] = []
    leftovers: list[str] = []
    for kind in ("container", "volume"):
        for resource in reversed(registry.resources):
            if resource.kind != kind or (
                roles is not None and resource.role not in roles
            ):
                continue
            try:
                outcome = remove_owned(cli, registry.identity, resource)
            except DrillError as error:
                leftovers.append(f"{resource.kind} {resource.name}: {error}")
            else:
                if outcome == "removed":
                    removed.append(f"{resource.kind} {resource.name}")
    return {"removed": removed, "leftovers": leftovers}


def require_names_unused(
    cli: DockerCli, identity: RunIdentity, roles: Sequence[str]
) -> None:
    for role in roles:
        name = identity.resource_name(role)
        for kind in ("container", "volume"):
            if _inspect(cli, OwnedResource(kind, name, role)) is not None:
                raise RefusedTargetError(f"{kind} {name} already exists")


def _published_port(cli: DockerCli, name: str, container_port: int) -> int:
    output = cli.run(["port", name, f"{container_port}/tcp"]).stdout.strip()
    for line in output.splitlines():
        host, _, port = line.strip().rpartition(":")
        if host in {"127.0.0.1", "[::1]"} and port.isdigit():
            return int(port)
    raise RefusedTargetError(f"{name} is not published on the loopback interface only")


def _create_container(
    cli: DockerCli,
    registry: ResourceRegistry,
    *,
    role: str,
    image: str,
    memory: str,
    container_port: int,
    data_path: str,
    environment: Mapping[str, str],
    command: Sequence[str],
) -> OwnedResource:
    identity = registry.identity
    name = identity.resource_name(role)
    volume = OwnedResource("volume", name, role)
    container = OwnedResource("container", name, role, image)
    registry.plan(volume)
    registry.plan(container)
    labels = _label_arguments(identity)
    cli.run(["volume", "create", *labels, name])
    # Values travel through the process environment, never through argv.
    environment_arguments: list[str] = []
    for variable in environment:
        environment_arguments += ["--env", variable]
    cli.run(
        [
            "run",
            "--detach",
            "--pull",
            "never",
            "--name",
            name,
            *labels,
            "--restart",
            "no",
            "--memory",
            memory,
            "--memory-swap",
            memory,
            "--cpus",
            "1",
            "--publish",
            f"127.0.0.1::{container_port}",
            "--volume",
            f"{name}:{data_path}",
            *environment_arguments,
            image,
            *command,
        ],
        env=environment,
    )
    return container


def start_database(
    cli: DockerCli,
    registry: ResourceRegistry,
    guard: DisposableGuard,
    *,
    role: str,
    image: str,
    database: str,
    user: str,
    password: str,
    memory: str = "1g",
    ready_timeout_seconds: float = 120.0,
) -> DatabaseEndpoint:
    container = _create_container(
        cli,
        registry,
        role=role,
        image=image,
        memory=memory,
        container_port=DATABASE_CONTAINER_PORT,
        data_path="/var/lib/postgresql/data",
        environment={
            "POSTGRES_USER": user,
            "POSTGRES_PASSWORD": password,
            "POSTGRES_DB": database,
        },
        command=["postgres", "-c", "max_connections=100"],
    )
    # TCP readiness: the image's first-start server listens on the socket only.
    wait_until(
        lambda: cli.run(
            ["exec", container.name, "pg_isready", "-h", "127.0.0.1", "-U", user],
            check=False,
        ).returncode
        == 0,
        what=f"database {role}",
        timeout_seconds=ready_timeout_seconds,
    )
    port = _published_port(cli, container.name, DATABASE_CONTAINER_PORT)
    guard.register_endpoint("127.0.0.1", port, role)
    return DatabaseEndpoint(
        role=role,
        container=container.name,
        port=port,
        user=user,
        password=password,
        database=database,
    )


def start_object_store(
    cli: DockerCli,
    registry: ResourceRegistry,
    guard: DisposableGuard,
    *,
    role: str,
    image: str,
    bucket: str,
    access_key: str,
    secret_key: str,
    memory: str = "768m",
    ready_timeout_seconds: float = 120.0,
) -> ObjectStoreEndpoint:
    container = _create_container(
        cli,
        registry,
        role=role,
        image=image,
        memory=memory,
        container_port=OBJECT_STORE_CONTAINER_PORT,
        data_path="/data",
        environment={
            "AWS_ACCESS_KEY_ID": access_key,
            "AWS_SECRET_ACCESS_KEY": secret_key,
            "S3_BUCKET": bucket,
        },
        command=["mini", "-dir=/data", f"-s3.port={OBJECT_STORE_CONTAINER_PORT}"],
    )
    port = _published_port(cli, container.name, OBJECT_STORE_CONTAINER_PORT)
    guard.register_endpoint("127.0.0.1", port, role)

    def answers() -> bool:
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
        try:
            connection.request("GET", "/status")
            return 200 <= connection.getresponse().status < 500
        finally:
            connection.close()

    wait_until(
        answers, what=f"object store {role}", timeout_seconds=ready_timeout_seconds
    )
    return ObjectStoreEndpoint(
        role=role,
        container=container.name,
        port=port,
        access_key=access_key,
        secret_key=secret_key,
        bucket=bucket,
    )


class DisposableGuard:
    """Refuses any database or object-store address the drill did not create."""

    def __init__(self, identity: RunIdentity) -> None:
        self._identity = identity
        self._endpoints: dict[tuple[str, int], str] = {}

    def register_endpoint(self, host: str, port: int, role: str) -> None:
        if host != "127.0.0.1" or not 1024 <= port <= 65535:
            raise RefusedTargetError("only loopback endpoints can be registered")
        self._endpoints[(host, port)] = role

    def forget_endpoint(self, role: str) -> None:
        for key in [key for key, value in self._endpoints.items() if value == role]:
            del self._endpoints[key]

    def _require_endpoint(self, host: str | None, port: int | None) -> None:
        if host != "127.0.0.1" or port is None:
            raise RefusedTargetError("target is not a loopback address")
        if (host, port) not in self._endpoints:
            raise RefusedTargetError("target is not an endpoint this run created")

    def require_database_url(self, url: str) -> None:
        try:
            parts = urlsplit(url)
            host, port = parts.hostname, parts.port
        except ValueError:
            raise RefusedTargetError("database target is malformed") from None
        self._require_endpoint(host, port)
        name = parts.path.lstrip("/")
        if name not in {
            self._identity.source_database,
            self._identity.restore_database,
            "postgres",
        }:
            raise RefusedTargetError("database name does not belong to this run")

    def require_object_store(self, endpoint_url: str, bucket: str) -> None:
        try:
            parts = urlsplit(endpoint_url)
            host, port = parts.hostname, parts.port
        except ValueError:
            raise RefusedTargetError("object-store target is malformed") from None
        if parts.scheme != "http":
            raise RefusedTargetError(
                "object-store target must be the local http endpoint"
            )
        self._require_endpoint(host, port)
        if bucket not in {
            self._identity.source_bucket,
            self._identity.backup_bucket,
            self._identity.restore_bucket,
        }:
            raise RefusedTargetError("bucket name does not belong to this run")


class ContainerPgRunner:
    """Run PostgreSQL client tools inside a drill-owned container.

    The backup CLI expects pg_dump, pg_restore and createdb on the host PATH.
    This runner has the same call shape as ``subprocess.run`` but executes the
    tool in the pinned PostgreSQL image, over the container's local socket, so
    the client matches the server version and no host install is needed. No
    password is passed: the container trusts its own local socket.
    """

    ALLOWED = frozenset({"pg_dump", "pg_restore", "createdb", "createuser"})

    def __init__(
        self,
        cli: DockerCli,
        container: str,
        *,
        user: str,
        redact: Callable[[str], str] = lambda text: text,
    ) -> None:
        self._cli = cli
        self._container = container
        self._user = user
        self._redact = redact
        self.last_error = ""

    def _exec(self, arguments: Sequence[str], database: str) -> CommandResult:
        return self._cli.run(
            [
                "exec",
                "--env",
                "PGUSER",
                "--env",
                "PGDATABASE",
                self._container,
                *arguments,
            ],
            env={"PGUSER": self._user, "PGDATABASE": database},
            check=False,
            timeout=1800,
        )

    def __call__(
        self, command: Sequence[str], *, env: Mapping[str, str] | None = None, **_: Any
    ) -> Any:
        tool = command[0] if command else ""
        if tool not in self.ALLOWED:
            raise RefusedTargetError("this tool is not allowed in a drill container")
        database = (env or {}).get("PGDATABASE") or "postgres"
        scratch = f"{CONTAINER_SCRATCH_DIR}/drill-{uuid.uuid4().hex}.dump"
        arguments = list(command)
        try:
            if tool == "pg_dump":
                index = arguments.index("--file")
                local = arguments[index + 1]
                arguments[index + 1] = scratch
                result = self._exec(arguments, database)
                if result.returncode == 0:
                    self._cli.run(["cp", f"{self._container}:{scratch}", local])
            elif tool == "pg_restore":
                local = arguments[-1]
                arguments[-1] = scratch
                self._cli.run(["cp", local, f"{self._container}:{scratch}"])
                result = self._exec(arguments, database)
            else:
                if tool == "createuser" and not _PG_ROLE_NAME_RE.fullmatch(
                    arguments[-1]
                ):
                    raise RefusedTargetError("role name is not a plain identifier")
                result = self._exec(arguments, database)
        except (ValueError, IndexError):
            raise RefusedTargetError(
                "unexpected arguments for a drill container tool"
            ) from None
        finally:
            if tool in {"pg_dump", "pg_restore"}:
                self._cli.run(
                    ["exec", self._container, "rm", "-f", scratch], check=False
                )
        self.last_error = self._redact(result.stderr.strip())[-400:]
        return result
