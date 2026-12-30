"""Source contracts; deployed authentication and identity need PostgreSQL proof."""

import asyncio
import os
from pathlib import Path

import pytest

from tests.test_ci_fail_closed import _bash
from tests.test_production_compose_env_contract import (
    _compose,
    _merged_environment,
)

ROOT = Path(__file__).resolve().parents[1]


def test_roles_init_uses_secret_files_without_password_arguments() -> None:
    base = _compose("docker-compose.yml")["services"]["postgres-roles-init"]
    production = _compose("docker-compose.prod.yml")["services"]["postgres-roles-init"]
    environment = _merged_environment(base, production)
    for name in (
        "PGPASSWORD",
        "UE_MIGRATOR_DB_PASSWORD",
        "UE_APP_DB_PASSWORD",
        "UE_WORKER_DB_PASSWORD",
    ):
        assert name not in environment
        assert environment[f"{name}_FILE"].startswith("/run/secrets/")
    assert base["entrypoint"] == ["/bin/sh", "/bootstrap/run-bootstrap.sh"]
    assert "command" not in base
    full = _compose("docker-compose.full.yml")["services"]["postgres-roles-init"]
    assert full["entrypoint"] == base["entrypoint"]
    assert "command" not in full
    wrapper = (ROOT / "infrastructure/postgres-roles/run-bootstrap.sh").read_text()
    assert "psql -X --no-password" in wrapper
    assert "-v migrator_password" not in wrapper
    assert "-v app_password" not in wrapper
    assert "-v worker_password" not in wrapper
    assert "2>&1 >/dev/null" in wrapper
    assert "| collect_outcome" in wrapper
    assert "-v VERBOSITY=sqlstate -v SHOW_CONTEXT=never" in wrapper
    for setting in (
        "log_statement=none",
        "log_min_error_statement=panic",
        "log_min_duration_statement=-1",
        "log_min_duration_sample=-1",
        "log_transaction_sample_rate=0",
        "log_parameter_max_length_on_error=0",
    ):
        assert f"-c {setting}" in wrapper
    assert "export PGOPTIONS" in wrapper
    driver = (
        ROOT / "infrastructure/postgres-roles/bootstrap-from-environment.sql"
    ).read_text()
    for role in ("migrator", "app", "worker"):
        assert f"\\getenv {role}_password UE_{role.upper()}_DB_PASSWORD" in driver


def test_pooler_preserves_runtime_identities_and_excludes_admin_credentials() -> None:
    services = _compose("docker-compose.prod.yml")["services"]
    pooler = services["pgbouncer"]
    assert set(pooler["secrets"]) == {"ue_app_db_password", "ue_worker_db_password"}
    assert set(pooler["environment"]) == {"POSTGRES_DB"}
    assert pooler["entrypoint"] == ["/bin/sh", "/pooler/start.sh"]
    assert (
        pooler["depends_on"]["postgres-roles-init"]["condition"]
        == "service_completed_successfully"
    )
    script = (ROOT / "infrastructure/pgbouncer/start.sh").read_text()
    mapping = script.split("[databases]\n", 1)[1].split("[pgbouncer]", 1)[0]
    assert mapping == "${POSTGRES_DB} = host=postgres port=5432\n"
    assert "auth_type = scram-sha-256" in script
    assert "umask 077" in script
    assert "write_user ue_app /run/secrets/ue_app_db_password" in script
    assert "write_user ue_worker /run/secrets/ue_worker_db_password" in script
    assert "/entrypoint.sh" not in script
    assert "pgbouncer" not in services["migrations"]["depends_on"]


def _extract_pgbouncer_write_user() -> str:
    script = (ROOT / "infrastructure/pgbouncer/start.sh").read_text(encoding="utf-8")
    start = script.index("write_user() {")
    end = script.index("\n}\n", start) + 2
    return script[start:end]


@pytest.mark.parametrize(
    ("content", "expected_exit", "expected_stdout"),
    [
        (b"alpha-secret-value\n", 0, '"ue_app" "alpha-secret-value"\n'),
        (b"alpha-secret-value\r\n", 0, '"ue_app" "alpha-secret-value"\n'),
        (b"alpha\nbeta\n", 1, ""),
        (b"\r\n", 1, ""),
        (b"alpha\rbeta\n", 1, ""),
        (b"alpha\r", 1, ""),
        (b"", 1, ""),
        (b"alpha\r\r\n", 1, ""),
        (b'a"b\n', 0, '"ue_app" "a""b"\n'),
        (b"a\x00b\n", 1, ""),
        (b"a\x7fb\n", 1, ""),
    ],
    ids=[
        "lf",
        "crlf",
        "multiline",
        "empty-crlf",
        "embedded-cr",
        "bare-cr",
        "empty",
        "double-cr",
        "quoted",
        "nul-byte",
        "del-byte",
    ],
)
def test_pgbouncer_write_user_accepts_crlf_and_rejects_invalid_secret_safely(
    tmp_path: Path,
    content: bytes,
    expected_exit: int,
    expected_stdout: str,
) -> None:
    secret_file = tmp_path / "secret.txt"
    secret_file.write_bytes(content)
    wrapper = tmp_path / "run.sh"
    wrapper.write_text(
        f'{_extract_pgbouncer_write_user()}\nwrite_user ue_app "$1"\n',
        encoding="utf-8",
        newline="\n",
    )
    env = {
        key: os.environ[key]
        for key in ("PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR")
        if key in os.environ
    }

    async def _run() -> tuple[int, str, str]:
        process = await asyncio.create_subprocess_exec(
            _bash(),
            "-e",
            wrapper.as_posix(),
            secret_file.as_posix(),
            env=env,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=30)
        assert process.returncode is not None
        return (
            process.returncode,
            stdout.decode("utf-8", errors="replace"),
            stderr.decode("utf-8", errors="replace"),
        )

    returncode, stdout, stderr = asyncio.run(_run())
    assert returncode == expected_exit
    if expected_exit == 0:
        assert stdout == expected_stdout
        assert stderr == ""
    else:
        assert stdout == ""
        assert stderr.strip() == "Invalid secret file for role ue_app"
        for forbidden in ("alpha", "beta"):
            assert forbidden not in stderr


def test_pgbouncer_write_user_preserves_utf8_bytes_under_utf8_locale(
    tmp_path: Path,
) -> None:
    secret_file = tmp_path / "secret.txt"
    secret_file.write_bytes(b"p\xc3\xa4ss\n")
    wrapper = tmp_path / "run.sh"
    wrapper.write_text(
        f'{_extract_pgbouncer_write_user()}\nwrite_user ue_app "$1"\n',
        encoding="utf-8",
        newline="\n",
    )
    env = {
        key: os.environ[key]
        for key in ("PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR")
        if key in os.environ
    }
    env["LC_ALL"] = "C.UTF-8"

    async def _run() -> tuple[int, bytes, bytes]:
        process = await asyncio.create_subprocess_exec(
            _bash(),
            "-e",
            wrapper.as_posix(),
            secret_file.as_posix(),
            env=env,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=30)
        assert process.returncode is not None
        return process.returncode, stdout, stderr

    returncode, stdout, stderr = asyncio.run(_run())
    assert returncode == 0
    assert stderr == b""
    assert stdout == b'"ue_app" "p\xc3\xa4ss"\n'
