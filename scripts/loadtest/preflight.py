"""Non-destructive preflight checks and throwaway lab-file preparation.

Checks host tooling, shell environment, memory, disk, clean git worktree,
loopback ports, source IPs, and token/replay lifetimes for a disposable
``ue-wsload-*`` stack, and renders throwaway ``.env`` and ``.secrets/`` files
matching the ``Prepare full chaos compose environment`` workflow step. This
module never starts containers and never prints or returns secret values.
"""

from __future__ import annotations

import base64
import ipaddress
import json
import math
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import time
import uuid
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from scripts.loadtest import profiles, targets

PREFLIGHT_FORMAT = "ws-load-preflight"
PREFLIGHT_SCHEMA_VERSION = 1
REPO_ROOT = Path(__file__).resolve().parents[2]
PROJECT_RE = re.compile(r"^ue-wsload-[a-z0-9_-]{1,32}$")
REQUIRED_TOOLS = ("docker", "git", "bash", "k6")
DEFAULT_LAB_PORTS = (
    8000,
    8080,
    8083,
    54321,
    63791,
    50052,
    9000,
    4222,
    8222,
    9200,
)
LOW_MEMORY_WARN_MIB = 4096
HIGH_MEMORY_USED_PERCENT_WARN = 80
LOW_DISK_WARN_GIB = 5.0
TOKEN_MARGIN_MINUTES = 15
DEFAULT_TOKEN_EXPIRE_MINUTES = 60
DEFAULT_REPLAY_WINDOW_SECONDS = 3600

_SHA_RE = re.compile(r"^[0-9a-f]{40}$")
_ENV_ASSIGNMENT_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)=(.*)$")
_POSITIVE_INT_RE = re.compile(r"^[0-9]+$")
_REQUIRED_APPEND_KEYS = (
    "COMPOSE_PROJECT_NAME",
    "ACCESS_TOKEN_EXPIRE_MINUTES",
    "WS_REVOCATION_REPLAY_WINDOW_SECONDS",
)
_HEX24_ENV_KEYS = (
    "POSTGRES_PASSWORD",
    "UE_MIGRATOR_DB_PASSWORD",
    "UE_APP_DB_PASSWORD",
    "UE_WORKER_DB_PASSWORD",
    "UE_SPICEDB_DB_PASSWORD",
    "UE_TEMPORAL_DB_PASSWORD",
    "REDIS_PASSWORD",
    "REVOCATION_REDIS_PASSWORD",
    "ELASTIC_PASSWORD",
    "NATS_PASSWORD",
    "MINIO_ROOT_PASSWORD",
    "GRAFANA_ADMIN_PASSWORD",
    "METRICS_BASIC_AUTH_PASSWORD",
)
_HEX32_ENV_KEYS = (
    "SPICEDB_PRESHARED_KEY",
    "SECRET_KEY",
    "WS_HUB_INTERNAL_SECRET",
    "TOKEN_HMAC_SECRET",
    "AUDIT_LOG_SECRET",
    "CSRF_HMAC_SECRET",
    "INTERNAL_HMAC_SECRET",
    "IDEMPOTENCY_HMAC_SECRET",
    "SPOTIFY_OAUTH_STATE_SECRET",
    "IMGPROXY_KEY",
    "IMGPROXY_SALT",
)
_FERNET_ENV_KEYS = ("SPOTIFY_TOKEN_SECRET",)
_KEYRING_ENV_KEYS = (
    "MFA_EMAIL_OTP_HMAC_KEYS",
    "MFA_EMAIL_DELIVERY_KEKS",
    "MFA_TRUSTED_DEVICE_HMAC_KEYS",
)
_ACTIVE_ID_ENV_KEYS = (
    "MFA_EMAIL_OTP_ACTIVE_HMAC_KEY_ID",
    "MFA_EMAIL_DELIVERY_ACTIVE_KEK_ID",
    "MFA_TRUSTED_DEVICE_ACTIVE_HMAC_KEY_ID",
)
_USER_ENV_KEYS = (
    "NATS_USER",
    "MINIO_ROOT_USER",
)


CommandRunner = Callable[..., subprocess.CompletedProcess[str]]


class PreflightError(ValueError):
    """Preflight inputs are invalid or lab preparation cannot proceed safely."""


def _default_memory_bytes() -> tuple[int, int] | None:
    try:
        import psutil

        vm = psutil.virtual_memory()
    except (ImportError, OSError):
        return None
    return (int(vm.available), int(vm.total))


def _default_disk_bytes(path: Path) -> tuple[int, int] | None:
    try:
        usage = shutil.disk_usage(path)
    except OSError:
        return None
    return (int(usage.free), int(usage.total))


def _default_platform_name() -> str:
    return sys.platform


def _default_proc_version() -> str:
    if sys.platform != "linux":
        return ""
    version_path = Path("/proc/version")
    try:
        return version_path.read_text(encoding="utf-8") if version_path.exists() else ""
    except OSError:
        return ""


def _run_git_command(
    repo_root: Path,
    args: Sequence[str],
    *,
    runner: CommandRunner = subprocess.run,
) -> subprocess.CompletedProcess[str] | None:
    git_exe = shutil.which("git")
    if git_exe is None:
        return None
    try:
        return runner(
            [git_exe, *args],
            cwd=repo_root,
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None


def _default_git_status_porcelain(repo_root: Path) -> tuple[bool, str]:
    completed = _run_git_command(
        repo_root, ("status", "--porcelain", "--untracked-files=no")
    )
    if completed is None:
        return (False, "")
    return (completed.returncode == 0, completed.stdout)


def _default_git_head(repo_root: Path) -> str | None:
    completed = _run_git_command(repo_root, ("rev-parse", "HEAD"))
    if completed is None or completed.returncode != 0:
        return None
    head = completed.stdout.strip()
    return head if _SHA_RE.fullmatch(head) else None


def _default_git_is_ignored(repo_root: Path, target: Path) -> bool:
    completed = _run_git_command(
        repo_root.resolve(),
        ("check-ignore", "-q", "--", str(target.resolve())),
    )
    if completed is None:
        return False
    return completed.returncode == 0


def _try_bind(
    family: socket.AddressFamily,
    addr: str,
    port: int,
    *,
    ipv6_v6only: int | None = None,
) -> bool:
    exclusive_opt = getattr(socket, "SO_EXCLUSIVEADDRUSE", None)
    try:
        with socket.socket(family, socket.SOCK_STREAM) as sock:
            if exclusive_opt is not None:
                sock.setsockopt(socket.SOL_SOCKET, exclusive_opt, 1)
            if ipv6_v6only is not None:
                sock.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, ipv6_v6only)
            sock.bind((addr, port))
    except OSError:
        return False
    return True


def _default_port_free(host: str, port: int) -> bool:
    if not _try_bind(socket.AF_INET, host, port):
        return False
    if host == "127.0.0.1":
        if not _try_bind(socket.AF_INET, str(ipaddress.IPv4Address(0)), port):
            return False
        if socket.has_ipv6:
            exclusive_opt = getattr(socket, "SO_EXCLUSIVEADDRUSE", None)
            try:
                sock = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
            except OSError:
                return True
            with sock:
                try:
                    if exclusive_opt is not None:
                        sock.setsockopt(socket.SOL_SOCKET, exclusive_opt, 1)
                    sock.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
                except OSError:
                    return True
                try:
                    sock.bind((str(ipaddress.IPv6Address(0)), port))
                except OSError:
                    return False
    return True


@dataclass
class SystemProbes:
    """Injectable host probes so preflight checks stay unit-testable."""

    which: Callable[[str], str | None] = shutil.which
    memory_bytes: Callable[[], tuple[int, int] | None] = _default_memory_bytes
    disk_bytes: Callable[[Path], tuple[int, int] | None] = _default_disk_bytes
    platform_name: Callable[[], str] = _default_platform_name
    env: Mapping[str, str] = field(default_factory=lambda: dict(os.environ))
    proc_version: Callable[[], str] = _default_proc_version
    git_status_porcelain: Callable[[Path], tuple[bool, str]] = (
        _default_git_status_porcelain
    )
    git_head: Callable[[Path], str | None] = _default_git_head
    git_is_ignored: Callable[[Path, Path], bool] = _default_git_is_ignored
    port_free: Callable[[str, int], bool] = _default_port_free
    chmod: Callable[[Path, int], None] = os.chmod


def default_probes() -> SystemProbes:
    """Return probes bound to the local host."""
    return SystemProbes()


def estimate_needed_seconds(resolved: Mapping[str, Any]) -> int:
    """Estimate total run duration in seconds including synthetic seeding."""
    connections = int(resolved["topology"]["connections"])
    seed_estimate_s = max(60, math.ceil(connections * 0.5))
    return int(profiles.total_duration_s(resolved)) + seed_estimate_s


def recommended_token_minutes(needed_s: int) -> int:
    """Return the minimum recommended access-token lifetime in minutes."""
    return max(
        DEFAULT_TOKEN_EXPIRE_MINUTES,
        math.ceil(needed_s / 60) + TOKEN_MARGIN_MINUTES,
    )


def _validate_project(project: str) -> None:
    if not PROJECT_RE.fullmatch(project):
        raise PreflightError(
            f"project must match {PROJECT_RE.pattern}; got {project!r}"
        )


def _validate_port(name: str, value: int) -> None:
    if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= 65535:
        raise PreflightError(
            f"{name} must be an integer between 1 and 65535; got {value!r}"
        )


def _parse_positive_stack_int(stack: Mapping[str, str], key: str, default: int) -> int:
    if key not in stack:
        return default
    raw = str(stack[key]).strip()
    if not _POSITIVE_INT_RE.fullmatch(raw) or int(raw) < 1:
        raise PreflightError(f"{key} must be a positive integer; got {raw!r}")
    return int(raw)


def _check_tools(active: SystemProbes) -> dict[str, Any]:
    missing = [tool for tool in REQUIRED_TOOLS if active.which(tool) is None]
    if missing:
        return {
            "name": "tools",
            "status": "fail",
            "detail": f"missing required tools: {', '.join(missing)}",
            "missing": missing,
        }
    return {
        "name": "tools",
        "status": "ok",
        "detail": f"required tools available: {', '.join(REQUIRED_TOOLS)}",
        "missing": [],
    }


def _check_shell(active: SystemProbes) -> dict[str, Any]:
    plat = active.platform_name().lower()
    if plat.startswith("win"):
        if active.which("bash") is not None or active.env.get("MSYSTEM"):
            return {
                "name": "shell",
                "status": "ok",
                "detail": "Git Bash environment available on Windows",
            }
        return {
            "name": "shell",
            "status": "fail",
            "detail": "Git Bash is required on Windows (bash missing and MSYSTEM unset)",
        }
    if plat.startswith("linux"):
        if "microsoft" in active.proc_version().lower() or active.env.get(
            "WSL_DISTRO_NAME"
        ):
            return {
                "name": "shell",
                "status": "ok",
                "detail": "WSL2 shell environment detected",
            }
    if active.which("bash") is not None:
        return {
            "name": "shell",
            "status": "ok",
            "detail": "bash shell available",
        }
    return {
        "name": "shell",
        "status": "fail",
        "detail": "bash shell not found",
    }


def _check_memory(active: SystemProbes) -> dict[str, Any]:
    sample = active.memory_bytes()
    if sample is None:
        return {
            "name": "memory",
            "status": "warn",
            "detail": "host memory could not be measured",
        }
    avail, total = sample
    available_mib = avail // (1024 * 1024)
    total_mib = total // (1024 * 1024)
    used_percent = round(100.0 * (1.0 - avail / total), 1) if total > 0 else 0.0
    is_low = (
        available_mib < LOW_MEMORY_WARN_MIB
        or used_percent >= HIGH_MEMORY_USED_PERCENT_WARN
    )
    status = "warn" if is_low else "ok"
    detail = (
        f"available memory is low ({available_mib} MiB free of {total_mib} MiB, "
        f"{used_percent}% used)"
        if is_low
        else f"{available_mib} MiB free of {total_mib} MiB ({used_percent}% used)"
    )
    return {
        "name": "memory",
        "status": status,
        "detail": detail,
        "available_mib": available_mib,
        "total_mib": total_mib,
        "used_percent": used_percent,
    }


def _check_disk(active: SystemProbes, repo_root: Path) -> dict[str, Any]:
    sample = active.disk_bytes(repo_root)
    if sample is None:
        return {
            "name": "disk",
            "status": "warn",
            "detail": "free disk space could not be measured",
        }
    free, total = sample
    free_gib = round(free / (1024**3), 2)
    total_gib = round(total / (1024**3), 2)
    is_low = free_gib < LOW_DISK_WARN_GIB
    status = "warn" if is_low else "ok"
    detail = (
        f"low free disk space ({free_gib} GiB free of {total_gib} GiB)"
        if is_low
        else f"{free_gib} GiB free of {total_gib} GiB"
    )
    return {
        "name": "disk",
        "status": status,
        "detail": detail,
        "free_gib": free_gib,
        "total_gib": total_gib,
    }


def _check_worktree(active: SystemProbes, repo_root: Path) -> dict[str, Any]:
    status_ok, output = active.git_status_porcelain(repo_root)
    head = active.git_head(repo_root)
    if (
        status_ok
        and not output.strip()
        and head is not None
        and _SHA_RE.fullmatch(head)
    ):
        return {
            "name": "worktree",
            "status": "ok",
            "detail": f"clean worktree at {head}",
        }
    if not status_ok:
        detail = (
            "could not inspect git worktree status; use a clean checkout via "
            "git worktree add --detach"
        )
    elif output.strip():
        detail = (
            "worktree has uncommitted tracked changes; create a clean checkout via "
            "git worktree add --detach"
        )
    else:
        detail = (
            "could not resolve a 40-hex git HEAD SHA; use a clean worktree via "
            "git worktree add --detach"
        )
    return {
        "name": "worktree",
        "status": "fail",
        "detail": detail,
    }


def _check_ports(
    active: SystemProbes, api_port: int, metrics_port: int
) -> dict[str, Any]:
    ports = sorted({*DEFAULT_LAB_PORTS, api_port, metrics_port})
    busy_ports = [port for port in ports if not active.port_free("127.0.0.1", port)]
    if busy_ports:
        joined = ", ".join(str(port) for port in busy_ports)
        return {
            "name": "ports",
            "status": "fail",
            "detail": f"ports already in use on 127.0.0.1: {joined}",
            "busy_ports": busy_ports,
        }
    return {
        "name": "ports",
        "status": "ok",
        "detail": f"all {len(ports)} lab ports are free on 127.0.0.1",
        "busy_ports": [],
    }


def _check_source_ips(
    resolved: Mapping[str, Any],
    source_ips: str | None,
    stack: Mapping[str, str],
) -> dict[str, Any]:
    required = int(resolved["source_ips"])
    valid_map: dict[str, None] = {}
    invalid: list[str] = []
    if source_ips is not None:
        for piece in source_ips.split(","):
            entry = piece.strip()
            if not entry:
                continue
            try:
                normalized = str(ipaddress.ip_address(entry))
            except ValueError:
                invalid.append(entry)
            else:
                valid_map[normalized] = None
    valid = list(valid_map)
    nat_note = ""
    if required > 1 and "WS_LOAD_UPGRADE_RATE_PER_MINUTE" not in stack:
        nat_note = (
            "; note: Docker bridge NAT can collapse client IPs — verify distinct "
            "peer visibility or set WS_LOAD_UPGRADE_RATE_PER_MINUTE"
        )
    if invalid:
        return {
            "name": "source_ips",
            "status": "fail",
            "detail": f"invalid source IP value(s): {', '.join(invalid)}",
            "required": required,
            "count": len(valid),
        }
    if required > 1 and len(valid) < required:
        return {
            "name": "source_ips",
            "status": "fail",
            "detail": (
                f"scenario requires {required} distinct source IPs, got {len(valid)}"
                f"{nat_note}"
            ),
            "required": required,
            "count": len(valid),
        }
    if source_ips is None or not valid:
        detail = f"scenario requires 1 source IP (default host address){nat_note}"
    else:
        detail = (
            f"configured {len(valid)} distinct source IP(s) for requirement {required}"
            f"{nat_note}"
        )
    return {
        "name": "source_ips",
        "status": "ok",
        "detail": detail,
        "required": required,
        "count": len(valid),
    }


def _check_token_lifetime(
    resolved: Mapping[str, Any], stack: Mapping[str, str]
) -> dict[str, Any]:
    needed_s = estimate_needed_seconds(resolved)
    rec_min = recommended_token_minutes(needed_s)
    rec_replay_s = rec_min * 60
    expire_minutes = _parse_positive_stack_int(
        stack, "ACCESS_TOKEN_EXPIRE_MINUTES", DEFAULT_TOKEN_EXPIRE_MINUTES
    )
    replay_window_s = _parse_positive_stack_int(
        stack, "WS_REVOCATION_REPLAY_WINDOW_SECONDS", DEFAULT_REPLAY_WINDOW_SECONDS
    )
    token_ttl_s = expire_minutes * 60
    failed = token_ttl_s < needed_s or replay_window_s < token_ttl_s
    detail = (
        f"token lifetime ({expire_minutes}m / {token_ttl_s}s) or replay window "
        f"({replay_window_s}s) is too short for estimated {needed_s}s run; set "
        f"ACCESS_TOKEN_EXPIRE_MINUTES={rec_min} and "
        f"WS_REVOCATION_REPLAY_WINDOW_SECONDS={rec_replay_s}"
        if failed
        else (
            f"token lifetime ({expire_minutes}m) and replay window "
            f"({replay_window_s}s) cover estimated {needed_s}s run"
        )
    )
    return {
        "name": "token_lifetime",
        "status": "fail" if failed else "ok",
        "detail": detail,
        "needed_seconds": needed_s,
        "token_expire_minutes": expire_minutes,
        "replay_window_seconds": replay_window_s,
        "recommended_expire_minutes": rec_min,
        "recommended_replay_window_seconds": rec_replay_s,
    }


def _check_targets(active: SystemProbes) -> dict[str, Any]:
    """Refuse a run whose environment already points away from the local stand."""
    refused = []
    for name, schemes in targets.TARGET_SCHEMES.items():
        url = active.env.get(name)
        if not url:
            continue
        try:
            targets.require_local_url(url, schemes, name)
        except targets.TargetError as exc:
            refused.append(str(exc))
    return {
        "name": "targets",
        "status": "fail" if refused else "ok",
        "detail": "; ".join(refused)
        or "no target outside the local stand in the environment",
    }


def run_preflight(
    *,
    scenario: str,
    profile: str,
    project: str,
    source_ips: str | None = None,
    stack: Mapping[str, str] | None = None,
    api_port: int = 18000,
    metrics_port: int = 19108,
    repo_root: Path = REPO_ROOT,
    probes: SystemProbes | None = None,
) -> dict[str, Any]:
    """Run all non-destructive preflight checks and return a structured report."""
    _validate_project(project)
    _validate_port("api_port", api_port)
    _validate_port("metrics_port", metrics_port)
    resolved = profiles.resolve(
        profiles.load_profiles(), scenario, profile, "preflight"
    )
    active = probes if probes is not None else default_probes()
    active_stack = stack if stack is not None else {}
    checks = [
        _check_targets(active),
        _check_tools(active),
        _check_shell(active),
        _check_memory(active),
        _check_disk(active, repo_root),
        _check_worktree(active, repo_root),
        _check_ports(active, api_port, metrics_port),
        _check_source_ips(resolved, source_ips, active_stack),
        _check_token_lifetime(resolved, active_stack),
    ]
    return {
        "schema_version": PREFLIGHT_SCHEMA_VERSION,
        "format": PREFLIGHT_FORMAT,
        "ok": all(check["status"] != "fail" for check in checks),
        "project": project,
        "scenario": scenario,
        "profile": profile,
        "checks": checks,
    }


def _base64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _build_env_values(
    project: str, expire_minutes: int, replay_window_seconds: int
) -> dict[str, str]:
    values: dict[str, str] = {}
    for env_name in _HEX24_ENV_KEYS:
        values[env_name] = secrets.token_hex(24)
    for env_name in _HEX32_ENV_KEYS:
        values[env_name] = secrets.token_hex(32)
    for env_name in _FERNET_ENV_KEYS:
        values[env_name] = base64.urlsafe_b64encode(secrets.token_bytes(32)).decode(
            "ascii"
        )
    for env_name in _KEYRING_ENV_KEYS:
        values[env_name] = f"k1:{_base64url(secrets.token_bytes(32))}"
    for env_name in _ACTIVE_ID_ENV_KEYS:
        values[env_name] = "k1"
    for env_name in _USER_ENV_KEYS:
        values[env_name] = f"wsload_{secrets.token_hex(12)}"
    values["MINIO_ACCESS_KEY"] = values["MINIO_ROOT_USER"]
    values["MINIO_SECRET_KEY"] = values["MINIO_ROOT_PASSWORD"]
    values["MVP_TENANT_ID"] = str(uuid.uuid4())
    values["MVP_TENANT_NAME"] = "WS Load Lab"
    values["MVP_TENANT_SLUG"] = "ws-load-lab"
    values["COMPOSE_PROJECT_NAME"] = project
    values["ACCESS_TOKEN_EXPIRE_MINUTES"] = str(expire_minutes)
    values["WS_REVOCATION_REPLAY_WINDOW_SECONDS"] = str(replay_window_seconds)
    return values


def _render_env(template_text: str, values: Mapping[str, str]) -> str:
    output_lines: list[str] = []
    seen: set[str] = set()
    for line in template_text.splitlines():
        match = _ENV_ASSIGNMENT_RE.match(line)
        if match is not None and match.group(1) in values:
            env_name = match.group(1)
            output_lines.append(f"{env_name}={values[env_name]}")
            seen.add(env_name)
        else:
            output_lines.append(line)
    for env_name in _REQUIRED_APPEND_KEYS:
        if env_name not in seen:
            output_lines.append(f"{env_name}={values[env_name]}")
    for line in output_lines:
        stripped = line.lstrip()
        if stripped and not stripped.startswith("#") and "CHANGE_ME" in line:
            env_name = line.partition("=")[0].strip()[:64]
            raise PreflightError(
                f"rendered .env still contains a CHANGE_ME placeholder for {env_name}"
            )
    return "\n".join(output_lines) + "\n"


def _generate_jwt_artifacts() -> tuple[bytes, bytes, bytes]:
    signing_obj = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    private_pem = signing_obj.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    )
    public_pem = signing_obj.public_key().public_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    header = {"alg": "RS256", "kid": "primary", "typ": "JWT"}
    now = int(time.time())
    payload = {
        "sub": "file-processor-service",
        "aud": "temporal",
        "iat": now,
        "exp": now + 31_536_000,
        "jti": secrets.token_hex(16),
    }
    header_b64 = _base64url(json.dumps(header, separators=(",", ":")).encode("utf-8"))
    payload_b64 = _base64url(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
    signature = signing_obj.sign(signing_input, padding.PKCS1v15(), hashes.SHA256())
    jwt_bytes = f"{header_b64}.{payload_b64}.{_base64url(signature)}".encode("ascii")
    return private_pem, public_pem, jwt_bytes


def _ensure_no_link(path: Path) -> None:
    if path.is_symlink() or os.path.isjunction(path):
        raise PreflightError(f"refusing link path: {path}")


def _ensure_directory_if_exists(path: Path) -> None:
    if os.path.lexists(path) and not path.is_dir():
        raise PreflightError(f"expected directory path: {path}")


def _create_dir_chain(directory: Path, created_dirs: list[Path]) -> bool:
    missing: list[Path] = []
    current = directory
    while not current.exists():
        missing.append(current)
        parent = current.parent
        if parent == current:
            break
        current = parent
    if not missing:
        return False
    for path in reversed(missing):
        path.mkdir()
        created_dirs.append(path)
    return True


def _write_file_exclusive(
    path: Path,
    data: bytes,
    mode: int,
    chmod_fn: Callable[[Path, int], None],
    created_files: list[Path],
) -> None:
    no_follow = int(getattr(os, "O_NOFOLLOW", 0))
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | no_follow
    try:
        descriptor = os.open(path, flags, mode)
    except FileExistsError as exc:
        raise PreflightError(f"refusing to overwrite existing file: {path}") from exc
    except OSError as exc:
        raise PreflightError(f"cannot create file {path}: {exc}") from exc
    created_files.append(path)
    with os.fdopen(descriptor, "wb") as handle:
        handle.write(data)
    chmod_fn(path, mode)


def prepare_lab_files(
    target_dir: Path,
    *,
    project: str,
    scenario: str,
    profile: str,
    template_path: Path = REPO_ROOT / ".env.example",
    repo_root: Path = REPO_ROOT,
    probes: SystemProbes | None = None,
) -> dict[str, Any]:
    """Generate throwaway ``.env`` and ``.secrets/`` files for a disposable lab."""
    _validate_project(project)
    resolved = profiles.resolve(
        profiles.load_profiles(), scenario, profile, "preflight"
    )
    active = probes if probes is not None else default_probes()
    secrets_dir = target_dir / ".secrets"
    env_path = target_dir / ".env"
    priv_path = secrets_dir / "jwt_rs256.pem"
    pub_path = secrets_dir / "jwt_rs256.pub.pem"
    jwt_path = secrets_dir / "temporal_api_key"
    target_files = (env_path, priv_path, pub_path, jwt_path)

    _ensure_no_link(target_dir)
    _ensure_no_link(secrets_dir)
    for target_file in target_files:
        _ensure_no_link(target_file)
    _ensure_directory_if_exists(target_dir)
    _ensure_directory_if_exists(secrets_dir)

    target_resolved = target_dir.resolve()
    root_resolved = repo_root.resolve()
    if target_resolved == root_resolved:
        if not all(
            active.git_is_ignored(repo_root, target_file)
            for target_file in target_files
        ):
            raise PreflightError(
                "target files inside the repository root must be git-ignored"
            )
    elif target_resolved.is_relative_to(root_resolved):
        if not (
            active.git_is_ignored(repo_root, target_dir)
            and all(
                active.git_is_ignored(repo_root, target_file)
                for target_file in target_files
            )
        ):
            raise PreflightError(
                "target directory inside the repository must be git-ignored"
            )

    for target_file in target_files:
        if os.path.lexists(target_file):
            raise PreflightError(f"refusing to overwrite existing file: {target_file}")

    try:
        template_text = template_path.read_text(encoding="utf-8")
    except OSError as exc:
        raise PreflightError(
            f"cannot read template {template_path.name}: {exc}"
        ) from exc
    expire_minutes = recommended_token_minutes(estimate_needed_seconds(resolved))
    replay_window_seconds = expire_minutes * 60
    rendered_env = _render_env(
        template_text,
        _build_env_values(project, expire_minutes, replay_window_seconds),
    )
    private_pem, public_pem, jwt_bytes = _generate_jwt_artifacts()

    created_dirs: list[Path] = []
    created_files: list[Path] = []
    try:
        created_target_dir = _create_dir_chain(target_dir, created_dirs)
        if created_target_dir:
            active.chmod(target_dir, 0o700)
        created_secrets_dir = _create_dir_chain(secrets_dir, created_dirs)
        if created_secrets_dir:
            active.chmod(secrets_dir, 0o755)

        _write_file_exclusive(
            env_path, rendered_env.encode("utf-8"), 0o600, active.chmod, created_files
        )
        _write_file_exclusive(
            priv_path, private_pem, 0o644, active.chmod, created_files
        )
        _write_file_exclusive(pub_path, public_pem, 0o644, active.chmod, created_files)
        _write_file_exclusive(jwt_path, jwt_bytes, 0o644, active.chmod, created_files)
    except BaseException:
        for created_file in reversed(created_files):
            created_file.unlink(missing_ok=True)
        for created_dir in reversed(created_dirs):
            try:
                created_dir.rmdir()
            except OSError:
                pass
        raise

    return {
        "directory": str(target_dir),
        "env_file": str(env_path),
        "secrets_dir": str(secrets_dir),
        "files": [
            str(env_path),
            str(priv_path),
            str(pub_path),
            str(jwt_path),
        ],
        "access_token_expire_minutes": expire_minutes,
        "ws_revocation_replay_window_seconds": replay_window_seconds,
    }
