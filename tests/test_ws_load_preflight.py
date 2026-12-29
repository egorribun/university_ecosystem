"""Unit tests for the ws-hub load-test preflight checks and lab file preparation."""

from __future__ import annotations

import base64
import hashlib
import ipaddress
import json
import re
import socket
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from scripts import enforce_secret_strength
from scripts.loadtest import cli, preflight

ROOT = Path(__file__).resolve().parents[1]
_GIB = 1024**3
_MIB = 1024**2
_EXPECTED_CHECKS = frozenset(
    {
        "targets",
        "tools",
        "shell",
        "memory",
        "disk",
        "worktree",
        "ports",
        "source_ips",
        "token_lifetime",
    }
)
_FULL_SOURCE_IPS = ",".join(f"127.0.0.{octet}" for octet in range(1, 10))
_ENV_LINE_RE = re.compile(r"^(?P<key>[A-Z0-9_]+)=(?P<value>.*)$")
_SECRET_SUFFIXES = ("PASSWORD", "SECRET", "KEY")


def _fake_probes(**overrides: Any) -> preflight.SystemProbes:
    chmod_calls: list[tuple[Path, int]] = []
    defaults: dict[str, Any] = {
        "which": lambda tool: f"/usr/bin/{tool}",
        "memory_bytes": lambda: (16 * _GIB, 32 * _GIB),
        "disk_bytes": lambda _path: (50 * _GIB, 100 * _GIB),
        "platform_name": lambda: "Linux",
        "env": {},
        "proc_version": lambda: "Linux version 6.6.0-microsoft-standard-WSL2",
        "git_status_porcelain": lambda _repo: (True, ""),
        "git_head": lambda _repo: "a" * 40,
        "git_is_ignored": lambda _repo, _target: True,
        "port_free": lambda _host, _port: True,
        "chmod": lambda path, mode: chmod_calls.append((path, mode)),
    }
    defaults.update(overrides)
    return preflight.SystemProbes(**defaults)


def _check_by_name(result: dict[str, Any], name: str) -> dict[str, Any]:
    matches = [check for check in result["checks"] if check["name"] == name]
    assert len(matches) == 1, f"expected single check {name!r}, got {matches!r}"
    return matches[0]


def _b64url_decode(segment: str) -> bytes:
    padding_len = (-len(segment)) % 4
    return base64.urlsafe_b64decode(segment + ("=" * padding_len))


def _env_secret_values(env_path: Path) -> dict[str, str]:
    secrets: dict[str, str] = {}
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        match = _ENV_LINE_RE.match(line)
        if match is None:
            continue
        key = match.group("key")
        value = match.group("value").strip().strip("\"'")
        if key.endswith(_SECRET_SUFFIXES) and value and not value.startswith("$"):
            secrets[key] = value
    return secrets


def test_clean_preflight_passes_for_smoke_profile() -> None:
    result = preflight.run_preflight(
        scenario="steady_fanout",
        profile="smoke",
        project="ue-wsload-smoke1",
        probes=_fake_probes(),
    )
    assert result["format"] == preflight.PREFLIGHT_FORMAT == "ws-load-preflight"
    assert result["schema_version"] == preflight.PREFLIGHT_SCHEMA_VERSION == 1
    assert result["ok"] is True
    assert result["project"] == "ue-wsload-smoke1"
    assert result["scenario"] == "steady_fanout"
    assert result["profile"] == "smoke"
    checks = result["checks"]
    assert {check["name"] for check in checks} == _EXPECTED_CHECKS
    for check in checks:
        assert check["status"] in {"ok", "warn", "fail"}
        assert check["status"] != "fail"
        assert isinstance(check["detail"], str)


@pytest.mark.parametrize(
    "project",
    ["prod", "wsload-1", "ue-wsload-UPPER", "ue-wsload-a/../b"],
)
def test_invalid_project_name_rejected(project: str) -> None:
    with pytest.raises(preflight.PreflightError):
        preflight.run_preflight(
            scenario="steady_fanout",
            profile="smoke",
            project=project,
            probes=_fake_probes(),
        )


def test_missing_tools_fails_tools_check() -> None:
    probes = _fake_probes(
        which=lambda tool: None if tool == "k6" else f"/usr/bin/{tool}"
    )
    result = preflight.run_preflight(
        scenario="steady_fanout",
        profile="smoke",
        project="ue-wsload-tools1",
        probes=probes,
    )
    check = _check_by_name(result, "tools")
    assert check["status"] == "fail"
    assert "k6" in check["detail"]
    assert result["ok"] is False


def test_memory_never_fails_as_a_gate() -> None:
    probes = _fake_probes(memory_bytes=lambda: (512 * _MIB, 8 * _GIB))
    result = preflight.run_preflight(
        scenario="steady_fanout",
        profile="smoke",
        project="ue-wsload-mem1",
        probes=probes,
    )
    check = _check_by_name(result, "memory")
    assert check["status"] == "warn"
    assert result["ok"] is True
    assert check["total_mib"] == pytest.approx(8192, abs=1)
    assert check["available_mib"] == pytest.approx(512, abs=1)
    assert check["used_percent"] == pytest.approx(93.75, abs=0.5)


def test_low_disk_warns_without_failing() -> None:
    probes = _fake_probes(disk_bytes=lambda _path: (2 * _GIB, 100 * _GIB))
    result = preflight.run_preflight(
        scenario="steady_fanout",
        profile="smoke",
        project="ue-wsload-disk1",
        probes=probes,
    )
    check = _check_by_name(result, "disk")
    assert check["status"] == "warn"
    assert result["ok"] is True


def test_shell_detection_windows_and_wsl2() -> None:
    win_git_bash = preflight.run_preflight(
        scenario="steady_fanout",
        profile="smoke",
        project="ue-wsload-sh1",
        probes=_fake_probes(
            platform_name=lambda: "Windows",
            which=lambda tool: f"C:/Program Files/Git/bin/{tool}.exe",
            env={},
        ),
    )
    git_bash_check = _check_by_name(win_git_bash, "shell")
    assert git_bash_check["status"] == "ok"
    assert "git bash" in git_bash_check["detail"].lower()

    win_no_bash = preflight.run_preflight(
        scenario="steady_fanout",
        profile="smoke",
        project="ue-wsload-sh2",
        probes=_fake_probes(
            platform_name=lambda: "Windows",
            which=lambda tool: None if tool == "bash" else f"C:/bin/{tool}.exe",
            env={},
        ),
    )
    no_bash_check = _check_by_name(win_no_bash, "shell")
    assert no_bash_check["status"] == "fail"
    assert win_no_bash["ok"] is False

    wsl2 = preflight.run_preflight(
        scenario="steady_fanout",
        profile="smoke",
        project="ue-wsload-sh3",
        probes=_fake_probes(
            platform_name=lambda: "Linux",
            proc_version=lambda: "Linux version 6.6-microsoft-standard-WSL2",
        ),
    )
    wsl2_check = _check_by_name(wsl2, "shell")
    assert wsl2_check["status"] == "ok"
    assert "wsl2" in wsl2_check["detail"].lower()


def test_dirty_worktree_fails_check() -> None:
    probes = _fake_probes(git_status_porcelain=lambda _repo: (True, " M app/main.py\n"))
    result = preflight.run_preflight(
        scenario="steady_fanout",
        profile="smoke",
        project="ue-wsload-wt1",
        probes=probes,
    )
    check = _check_by_name(result, "worktree")
    assert check["status"] == "fail"
    assert "worktree" in check["detail"].lower()
    assert result["ok"] is False


def test_busy_port_fails_check() -> None:
    probes = _fake_probes(port_free=lambda _host, port: port != 19108)
    result = preflight.run_preflight(
        scenario="steady_fanout",
        profile="smoke",
        project="ue-wsload-port1",
        probes=probes,
    )
    check = _check_by_name(result, "ports")
    assert check["status"] == "fail"
    assert "19108" in check["detail"]
    assert result["ok"] is False


def test_source_ips_validation() -> None:
    valid_stack = {
        "ACCESS_TOKEN_EXPIRE_MINUTES": "60",
        "WS_REVOCATION_REPLAY_WINDOW_SECONDS": "3600",
    }
    invalid_cases: list[str | None] = [
        None,
        "127.0.0.1,127.0.0.2,127.0.0.3",
        (
            "127.0.0.1,127.0.0.1,127.0.0.2,127.0.0.3,127.0.0.4,"
            "127.0.0.5,127.0.0.6,127.0.0.7,127.0.0.8"
        ),
        (
            "127.0.0.1,not-an-ip,127.0.0.3,127.0.0.4,127.0.0.5,"
            "127.0.0.6,127.0.0.7,127.0.0.8,127.0.0.9"
        ),
    ]
    for source_ips in invalid_cases:
        result = preflight.run_preflight(
            scenario="steady_fanout",
            profile="full",
            project="ue-wsload-ips1",
            source_ips=source_ips,
            stack=valid_stack,
            probes=_fake_probes(),
        )
        check = _check_by_name(result, "source_ips")
        assert check["status"] == "fail", f"expected fail for {source_ips!r}"
        assert result["ok"] is False

    passed = preflight.run_preflight(
        scenario="steady_fanout",
        profile="full",
        project="ue-wsload-ips2",
        source_ips=_FULL_SOURCE_IPS,
        stack=valid_stack,
        probes=_fake_probes(),
    )
    ok_check = _check_by_name(passed, "source_ips")
    assert ok_check["status"] == "ok"
    assert passed["ok"] is True
    assert "WS_LOAD_UPGRADE_RATE_PER_MINUTE" in ok_check["detail"]
    assert "nat" in ok_check["detail"].lower()


def test_token_lifetime_and_replay_window_check() -> None:
    too_short = preflight.run_preflight(
        scenario="steady_fanout",
        profile="full",
        project="ue-wsload-tok1",
        source_ips=_FULL_SOURCE_IPS,
        stack={"ACCESS_TOKEN_EXPIRE_MINUTES": "30"},
        probes=_fake_probes(),
    )
    assert _check_by_name(too_short, "token_lifetime")["status"] == "fail"
    assert too_short["ok"] is False

    sufficient = preflight.run_preflight(
        scenario="steady_fanout",
        profile="full",
        project="ue-wsload-tok2",
        source_ips=_FULL_SOURCE_IPS,
        stack={
            "ACCESS_TOKEN_EXPIRE_MINUTES": "60",
            "WS_REVOCATION_REPLAY_WINDOW_SECONDS": "3600",
        },
        probes=_fake_probes(),
    )
    assert _check_by_name(sufficient, "token_lifetime")["status"] == "ok"
    assert sufficient["ok"] is True

    replay_too_short = preflight.run_preflight(
        scenario="steady_fanout",
        profile="full",
        project="ue-wsload-tok3",
        source_ips=_FULL_SOURCE_IPS,
        stack={
            "ACCESS_TOKEN_EXPIRE_MINUTES": "120",
            "WS_REVOCATION_REPLAY_WINDOW_SECONDS": "3600",
        },
        probes=_fake_probes(),
    )
    assert _check_by_name(replay_too_short, "token_lifetime")["status"] == "fail"
    assert replay_too_short["ok"] is False


def test_prepare_lab_files_refuses_non_git_ignored_path_inside_repo(
    tmp_path: Path,
) -> None:
    repo_root = tmp_path / "repo"
    repo_root.mkdir()
    target_dir = repo_root / "unignored_dir"
    probes = _fake_probes(git_is_ignored=lambda _repo, _target: False)
    with pytest.raises(preflight.PreflightError):
        preflight.prepare_lab_files(
            target_dir,
            project="ue-wsload-prep1",
            scenario="steady_fanout",
            profile="full",
            repo_root=repo_root,
            probes=probes,
        )
    assert not target_dir.exists()


def test_prepare_lab_files_generates_valid_env_rsa_and_temporal_jwt(
    tmp_path: Path,
) -> None:
    chmod_calls: list[tuple[Path, int]] = []
    probes = _fake_probes(chmod=lambda path, mode: chmod_calls.append((path, mode)))
    target_dir = tmp_path / "lab"
    metadata = preflight.prepare_lab_files(
        target_dir,
        project="ue-wsload-prep1",
        scenario="steady_fanout",
        profile="full",
        probes=probes,
    )

    env_path = target_dir / ".env"
    secrets_dir = target_dir / ".secrets"
    priv_path = secrets_dir / "jwt_rs256.pem"
    pub_path = secrets_dir / "jwt_rs256.pub.pem"
    temporal_path = secrets_dir / "temporal_api_key"

    for key in (
        "directory",
        "env_file",
        "secrets_dir",
        "files",
        "access_token_expire_minutes",
        "ws_revocation_replay_window_seconds",
    ):
        assert key in metadata
    assert Path(metadata["directory"]) == target_dir
    assert Path(metadata["env_file"]) == env_path
    assert Path(metadata["secrets_dir"]) == secrets_dir
    assert metadata["files"]
    assert metadata["access_token_expire_minutes"] >= 60
    assert (
        metadata["ws_revocation_replay_window_seconds"]
        >= metadata["access_token_expire_minutes"] * 60
    )

    env_text = env_path.read_text(encoding="utf-8")
    active_env_lines = [
        line
        for line in env_text.splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    ]
    assert all("CHANGE_ME" not in line for line in active_env_lines)
    env_entries = dict(line.split("=", 1) for line in active_env_lines if "=" in line)
    assert env_entries.get("COMPOSE_PROJECT_NAME") == "ue-wsload-prep1"
    assert enforce_secret_strength._check_lines(env_path) == []

    priv_bytes = priv_path.read_bytes()
    pub_bytes = pub_path.read_bytes()
    private_key = serialization.load_pem_private_key(priv_bytes, password=None)
    public_key = serialization.load_pem_public_key(pub_bytes)
    assert isinstance(private_key, rsa.RSAPrivateKey)
    assert isinstance(public_key, rsa.RSAPublicKey)
    assert private_key.key_size == 2048
    assert public_key.key_size == 2048
    expected_pub_pem = private_key.public_key().public_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    assert (
        hashlib.sha256(pub_bytes.strip()).digest()
        == hashlib.sha256(expected_pub_pem.strip()).digest()
    )

    token = temporal_path.read_text(encoding="utf-8").strip()
    header_b64, payload_b64, sig_b64 = token.split(".")
    header = json.loads(_b64url_decode(header_b64).decode("utf-8"))
    payload = json.loads(_b64url_decode(payload_b64).decode("utf-8"))
    signature = _b64url_decode(sig_b64)
    assert header == {"alg": "RS256", "kid": "primary", "typ": "JWT"}
    assert payload["sub"] == "file-processor-service"
    assert payload["aud"] == "temporal"
    assert payload["exp"] > payload["iat"]
    public_key.verify(
        signature,
        f"{header_b64}.{payload_b64}".encode("ascii"),
        padding.PKCS1v15(),
        hashes.SHA256(),
    )

    recorded = {path.resolve(): mode for path, mode in chmod_calls}
    assert recorded[target_dir.resolve()] == 0o700
    assert recorded[secrets_dir.resolve()] == 0o755
    assert recorded[env_path.resolve()] == 0o600
    assert recorded[priv_path.resolve()] == 0o644
    assert recorded[pub_path.resolve()] == 0o644
    assert recorded[temporal_path.resolve()] == 0o644

    serialized_metadata = json.dumps(metadata)
    assert "PRIVATE KEY" not in serialized_metadata
    assert "PUBLIC KEY" not in serialized_metadata
    assert token not in serialized_metadata
    for secret_value in _env_secret_values(env_path).values():
        assert secret_value not in serialized_metadata


def _ignored_except(
    allowed: frozenset[Path], blocked: Path | None = None
) -> Callable[[Path, Path], bool]:
    def _probe(_repo: Path, target: Path) -> bool:
        resolved = target.resolve()
        return resolved in allowed and resolved != blocked

    return _probe


def test_prepare_lab_files_allows_repo_root_when_targets_are_ignored(
    tmp_path: Path,
) -> None:
    template_text = (ROOT / ".env.example").read_text(encoding="utf-8")
    repo_root = tmp_path / "repo"
    repo_root.mkdir()
    template_path = repo_root / ".env.example"
    template_path.write_text(template_text, encoding="utf-8")
    target_rel_paths = (
        Path(".env"),
        Path(".secrets/jwt_rs256.pem"),
        Path(".secrets/jwt_rs256.pub.pem"),
        Path(".secrets/temporal_api_key"),
    )
    allowed_targets = frozenset(
        (repo_root / rel_path).resolve() for rel_path in target_rel_paths
    )
    chmod_calls: list[tuple[Path, int]] = []
    probes = _fake_probes(
        git_is_ignored=_ignored_except(allowed_targets),
        chmod=lambda path, mode: chmod_calls.append((path, mode)),
    )
    preflight.prepare_lab_files(
        repo_root,
        project="ue-wsload-root1",
        scenario="steady_fanout",
        profile="smoke",
        template_path=template_path,
        repo_root=repo_root,
        probes=probes,
    )
    for rel_path in target_rel_paths:
        assert (repo_root / rel_path).is_file()
    recorded = {path.resolve(): mode for path, mode in chmod_calls}
    assert repo_root.resolve() not in recorded
    assert recorded[(repo_root / ".secrets").resolve()] == 0o755

    for index, rel_path in enumerate(target_rel_paths):
        case_root = tmp_path / f"repo_unignored_{index}"
        case_root.mkdir()
        case_template = case_root / ".env.example"
        case_template.write_text(template_text, encoding="utf-8")
        case_targets = frozenset(
            (case_root / item).resolve() for item in target_rel_paths
        )
        case_probes = _fake_probes(
            git_is_ignored=_ignored_except(
                case_targets, blocked=(case_root / rel_path).resolve()
            )
        )
        with pytest.raises(preflight.PreflightError):
            preflight.prepare_lab_files(
                case_root,
                project="ue-wsload-root2",
                scenario="steady_fanout",
                profile="smoke",
                template_path=case_template,
                repo_root=case_root,
                probes=case_probes,
            )
        assert not (case_root / ".env").exists()
        assert not (case_root / ".secrets").exists()

    sub_root = tmp_path / "repo_sub"
    sub_root.mkdir()
    sub_template = sub_root / ".env.example"
    sub_template.write_text(template_text, encoding="utf-8")
    app_dir = sub_root / "app"
    with pytest.raises(preflight.PreflightError):
        preflight.prepare_lab_files(
            app_dir,
            project="ue-wsload-root3",
            scenario="steady_fanout",
            profile="smoke",
            template_path=sub_template,
            repo_root=sub_root,
            probes=_fake_probes(git_is_ignored=lambda _repo, _target: False),
        )
    assert not app_dir.exists()


def test_prepare_lab_files_refuses_existing_target_without_changes(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    other_checkout = tmp_path / "other_checkout"
    other_checkout.mkdir()
    existing_env = other_checkout / ".env"
    existing_env.write_text("KEEP_ENV=1\n", encoding="utf-8")
    chmod_calls: list[tuple[Path, int]] = []
    probes = _fake_probes(chmod=lambda path, mode: chmod_calls.append((path, mode)))
    with pytest.raises(preflight.PreflightError, match=r"\.env"):
        preflight.prepare_lab_files(
            other_checkout,
            project="ue-wsload-keep1",
            scenario="steady_fanout",
            profile="smoke",
            probes=probes,
        )
    assert existing_env.read_text(encoding="utf-8") == "KEEP_ENV=1\n"
    assert not (other_checkout / ".secrets").exists()
    assert chmod_calls == []

    other_key_checkout = tmp_path / "other_key_checkout"
    key_secrets = other_key_checkout / ".secrets"
    key_secrets.mkdir(parents=True)
    existing_key = key_secrets / "jwt_rs256.pem"
    existing_key.write_text("KEEP_KEY\n", encoding="utf-8")
    key_chmod_calls: list[tuple[Path, int]] = []
    key_probes = _fake_probes(
        chmod=lambda path, mode: key_chmod_calls.append((path, mode))
    )
    with pytest.raises(preflight.PreflightError, match=r"jwt_rs256\.pem"):
        preflight.prepare_lab_files(
            other_key_checkout,
            project="ue-wsload-keep2",
            scenario="steady_fanout",
            profile="smoke",
            probes=key_probes,
        )
    assert existing_key.read_text(encoding="utf-8") == "KEEP_KEY\n"
    assert not (other_key_checkout / ".env").exists()
    assert not (key_secrets / "jwt_rs256.pub.pem").exists()
    assert not (key_secrets / "temporal_api_key").exists()
    assert key_chmod_calls == []

    cli_chmod_calls: list[tuple[Path, int]] = []
    monkeypatch.setattr(
        preflight,
        "default_probes",
        lambda: _fake_probes(
            chmod=lambda path, mode: cli_chmod_calls.append((path, mode))
        ),
    )
    exit_code = cli.main(
        [
            "preflight",
            "--scenario",
            "steady_fanout",
            "--profile",
            "smoke",
            "--project",
            "ue-wsload-keep1",
            "--prepare-dir",
            str(other_checkout),
        ]
    )
    captured = capsys.readouterr()
    assert exit_code == cli.EXIT_INVALID
    assert ".env" in captured.err
    assert existing_env.read_text(encoding="utf-8") == "KEEP_ENV=1\n"
    assert cli_chmod_calls == []


def test_a_file_that_appears_after_the_check_is_kept_and_not_cleaned_up(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "lab"
    foreign = target / ".secrets" / "jwt_rs256.pub.pem"
    generate = preflight._generate_jwt_artifacts

    def another_writer() -> tuple[bytes, bytes, bytes]:
        foreign.parent.mkdir(parents=True)
        foreign.write_text("NOT_OURS\n", encoding="utf-8")
        return generate()

    monkeypatch.setattr(preflight, "_generate_jwt_artifacts", another_writer)
    with pytest.raises(preflight.PreflightError, match="refusing to overwrite"):
        preflight.prepare_lab_files(
            target,
            project="ue-wsload-race1",
            scenario="steady_fanout",
            profile="smoke",
            probes=_fake_probes(),
        )
    assert foreign.read_text(encoding="utf-8") == "NOT_OURS\n"
    assert sorted(path.name for path in target.rglob("*")) == [
        ".secrets",
        "jwt_rs256.pub.pem",
    ]


def test_prepare_lab_files_does_not_chmod_existing_directories(tmp_path: Path) -> None:
    target_dir = tmp_path / "existing_lab"
    secrets_dir = target_dir / ".secrets"
    secrets_dir.mkdir(parents=True)
    chmod_calls: list[tuple[Path, int]] = []
    probes = _fake_probes(chmod=lambda path, mode: chmod_calls.append((path, mode)))
    preflight.prepare_lab_files(
        target_dir,
        project="ue-wsload-exist1",
        scenario="steady_fanout",
        profile="smoke",
        probes=probes,
    )
    chmod_paths = {path.resolve() for path, _mode in chmod_calls}
    assert target_dir.resolve() not in chmod_paths
    assert secrets_dir.resolve() not in chmod_paths
    assert chmod_paths == {
        (target_dir / ".env").resolve(),
        (secrets_dir / "jwt_rs256.pem").resolve(),
        (secrets_dir / "jwt_rs256.pub.pem").resolve(),
        (secrets_dir / "temporal_api_key").resolve(),
    }


def test_prepare_lab_files_refuses_symlinks(tmp_path: Path) -> None:
    outside_dir = tmp_path / "outside_dir"
    outside_dir.mkdir()
    linked_target = tmp_path / "linked_target"
    linked_target.symlink_to(outside_dir, target_is_directory=True)
    dir_chmod_calls: list[tuple[Path, int]] = []
    with pytest.raises(preflight.PreflightError):
        preflight.prepare_lab_files(
            linked_target,
            project="ue-wsload-sym1",
            scenario="steady_fanout",
            profile="smoke",
            probes=_fake_probes(
                chmod=lambda path, mode: dir_chmod_calls.append((path, mode))
            ),
        )
    assert not (outside_dir / ".env").exists()
    assert not (outside_dir / ".secrets").exists()
    assert dir_chmod_calls == []

    secrets_target = tmp_path / "secrets_target"
    secrets_target.mkdir()
    outside_secrets = tmp_path / "outside_secrets"
    outside_secrets.mkdir()
    (secrets_target / ".secrets").symlink_to(outside_secrets, target_is_directory=True)
    secrets_chmod_calls: list[tuple[Path, int]] = []
    with pytest.raises(preflight.PreflightError):
        preflight.prepare_lab_files(
            secrets_target,
            project="ue-wsload-sym2",
            scenario="steady_fanout",
            profile="smoke",
            probes=_fake_probes(
                chmod=lambda path, mode: secrets_chmod_calls.append((path, mode))
            ),
        )
    assert not (secrets_target / ".env").exists()
    assert list(outside_secrets.iterdir()) == []
    assert secrets_chmod_calls == []

    file_target = tmp_path / "file_target"
    file_target.mkdir()
    outside_env = tmp_path / "outside_env"
    outside_env.write_text("OUTSIDE=1\n", encoding="utf-8")
    (file_target / ".env").symlink_to(outside_env)
    file_chmod_calls: list[tuple[Path, int]] = []
    with pytest.raises(preflight.PreflightError):
        preflight.prepare_lab_files(
            file_target,
            project="ue-wsload-sym3",
            scenario="steady_fanout",
            profile="smoke",
            probes=_fake_probes(
                chmod=lambda path, mode: file_chmod_calls.append((path, mode))
            ),
        )
    assert outside_env.read_text(encoding="utf-8") == "OUTSIDE=1\n"
    assert not (file_target / ".secrets").exists()
    assert file_chmod_calls == []

    broken_target = tmp_path / "broken_target"
    broken_secrets = broken_target / ".secrets"
    broken_secrets.mkdir(parents=True)
    missing_dest = tmp_path / "missing_dest"
    (broken_secrets / "temporal_api_key").symlink_to(missing_dest)
    broken_chmod_calls: list[tuple[Path, int]] = []
    with pytest.raises(preflight.PreflightError):
        preflight.prepare_lab_files(
            broken_target,
            project="ue-wsload-sym4",
            scenario="steady_fanout",
            profile="smoke",
            probes=_fake_probes(
                chmod=lambda path, mode: broken_chmod_calls.append((path, mode))
            ),
        )
    assert not missing_dest.exists()
    assert not (broken_target / ".env").exists()
    assert broken_chmod_calls == []


def test_prepare_lab_files_rolls_back_only_created_files_on_abort(
    tmp_path: Path,
) -> None:
    target_dir = tmp_path / "rollback_lab"
    target_dir.mkdir()
    keep_file = target_dir / "keep.txt"
    keep_file.write_text("keep", encoding="utf-8")
    chmod_calls: list[tuple[Path, int]] = []

    def _failing_chmod(path: Path, mode: int) -> None:
        if path.name == "jwt_rs256.pub.pem":
            raise OSError("simulated chmod failure")
        chmod_calls.append((path, mode))

    with pytest.raises(OSError, match="simulated chmod failure"):
        preflight.prepare_lab_files(
            target_dir,
            project="ue-wsload-rb1",
            scenario="steady_fanout",
            profile="smoke",
            probes=_fake_probes(chmod=_failing_chmod),
        )
    assert target_dir.exists()
    assert keep_file.read_text(encoding="utf-8") == "keep"
    assert not (target_dir / ".env").exists()
    assert not (target_dir / ".secrets" / "jwt_rs256.pem").exists()
    assert not (target_dir / ".secrets" / "jwt_rs256.pub.pem").exists()
    assert not (target_dir / ".secrets" / "temporal_api_key").exists()
    assert not (target_dir / ".secrets").exists()


def test_default_port_free_detects_wildcard_and_loopback_listeners() -> None:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as loopback_sock:
        loopback_sock.bind(("127.0.0.1", 0))
        loopback_sock.listen(1)
        loopback_port = int(loopback_sock.getsockname()[1])
        assert preflight._default_port_free("127.0.0.1", loopback_port) is False

    wildcard_addr = str(ipaddress.IPv4Address(0))
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as wildcard_sock:
        wildcard_sock.bind((wildcard_addr, 0))
        wildcard_sock.listen(1)
        wildcard_port = int(wildcard_sock.getsockname()[1])
        assert preflight._default_port_free("127.0.0.1", wildcard_port) is False

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as free_sock:
        free_sock.bind(("127.0.0.1", 0))
        free_port = int(free_sock.getsockname()[1])
    assert preflight._default_port_free("127.0.0.1", free_port) is True


def test_cli_preflight_never_prints_secrets_and_returns_expected_exit_codes(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    lab_dir = tmp_path / "lab"
    out_file = tmp_path / "preflight.json"
    monkeypatch.setattr(preflight, "default_probes", _fake_probes)

    ok_code = cli.main(
        [
            "preflight",
            "--scenario",
            "steady_fanout",
            "--profile",
            "smoke",
            "--project",
            "ue-wsload-cli1",
            "--prepare-dir",
            str(lab_dir),
            "--out",
            str(out_file),
        ]
    )
    captured = capsys.readouterr()
    assert ok_code == cli.EXIT_OK
    out_text = out_file.read_text(encoding="utf-8")
    assert json.loads(out_text)["ok"] is True

    combined = captured.out + captured.err + out_text
    assert "PRIVATE KEY" not in combined
    temporal_jwt = (
        (lab_dir / ".secrets" / "temporal_api_key").read_text(encoding="utf-8").strip()
    )
    assert temporal_jwt not in combined
    for secret_value in _env_secret_values(lab_dir / ".env").values():
        assert secret_value not in combined

    monkeypatch.setattr(
        preflight,
        "default_probes",
        lambda: _fake_probes(
            memory_bytes=lambda: (512 * _MIB, 8 * _GIB),
            disk_bytes=lambda _path: (2 * _GIB, 100 * _GIB),
        ),
    )
    warn_code = cli.main(
        [
            "preflight",
            "--scenario",
            "steady_fanout",
            "--profile",
            "smoke",
            "--project",
            "ue-wsload-cli1",
        ]
    )
    capsys.readouterr()
    assert warn_code == cli.EXIT_OK

    monkeypatch.setattr(
        preflight,
        "default_probes",
        lambda: _fake_probes(
            which=lambda tool: None if tool == "k6" else f"/usr/bin/{tool}"
        ),
    )
    fail_code = cli.main(
        [
            "preflight",
            "--scenario",
            "steady_fanout",
            "--profile",
            "smoke",
            "--project",
            "ue-wsload-cli1",
        ]
    )
    capsys.readouterr()
    assert fail_code == cli.EXIT_FAIL

    bad_project_code = cli.main(
        [
            "preflight",
            "--scenario",
            "steady_fanout",
            "--profile",
            "smoke",
            "--project",
            "prod",
        ]
    )
    capsys.readouterr()
    assert bad_project_code == cli.EXIT_INVALID

    bad_scenario_code = cli.main(
        [
            "preflight",
            "--scenario",
            "unknown_scenario",
            "--profile",
            "smoke",
            "--project",
            "ue-wsload-cli1",
        ]
    )
    capsys.readouterr()
    assert bad_scenario_code == cli.EXIT_INVALID


@pytest.mark.parametrize("linked", ["directory", ".secrets"])
def test_prepare_lab_files_refuses_junctions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, linked: str
) -> None:
    # A Windows junction is not a symlink, so it has to be asked for by name.
    target = tmp_path / "target"
    (target / ".secrets").mkdir(parents=True)
    junction = target if linked == "directory" else target / ".secrets"
    monkeypatch.setattr(
        preflight.os.path, "isjunction", lambda path: Path(path) == junction
    )
    with pytest.raises(preflight.PreflightError, match="refusing link"):
        preflight.prepare_lab_files(
            target,
            project="ue-wsload-junction",
            scenario="steady_fanout",
            profile="smoke",
            probes=_fake_probes(),
        )
    assert not (target / ".env").exists()
    assert list((target / ".secrets").iterdir()) == []


# The layered files of the lab stack (docs/testing/performance-lab-protocol.md).
_LAB_COMPOSE_FILES = (
    "docker-compose.yml",
    "docker-compose.infra.yml",
    "docker-compose.go.yml",
    "docker-compose.ci-loadtest.yml",
    "tests/performance/ws_load/compose.metrics.yml",
)
# Compose reads its project name from .env itself; no file has to name it.
_READ_BY_COMPOSE_ITSELF = frozenset({"COMPOSE_PROJECT_NAME"})


def test_every_generated_environment_name_is_read_by_the_compose_files() -> None:
    interpolated: set[str] = set()
    for relative_path in _LAB_COMPOSE_FILES:
        for line in (ROOT / relative_path).read_text(encoding="utf-8").splitlines():
            if not line.lstrip().startswith("#"):
                interpolated.update(re.findall(r"(?<!\$)\$\{([A-Z0-9_]+)", line))
    # A bare name in an env_file allowlist is resolved from the same .env.
    for allowlist in ROOT.glob("docker-compose.runtime-*.allowlist"):
        interpolated.update(
            line.strip()
            for line in allowlist.read_text(encoding="utf-8").splitlines()
            if line.strip() and not line.startswith("#")
        )

    generated = preflight._build_env_values("ue-wsload-names", 60, 3600)

    assert set(generated) - interpolated - _READ_BY_COMPOSE_ITSELF == set()
    # A placeholder left out of the lab file must be one that the lab does not read.
    assert interpolated.isdisjoint(preflight._OTHER_STACK_ENV_KEYS)
