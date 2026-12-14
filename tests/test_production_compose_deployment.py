"""The documented production Compose command renders, starts and serves users.

These contracts render the exact command that ``docs/DEPLOY.md`` documents, in the
documented file order and in the reverse overlay order, then check that every
Python service accepts its rendered environment as production settings. The YAML
parsing contracts elsewhere cannot see Compose's merge bugs or a service that
crashes while it builds ``Settings``.
"""

from __future__ import annotations

import asyncio
import base64
import os
import re
import sys
from pathlib import Path
from typing import Any, NamedTuple

import pytest
import yaml
from cryptography.fernet import Fernet

from tests.test_s3_cutover_compose_contract import (
    _compose_config_result,
    _production_secret_source_overrides,
    _rendered,
)

ROOT = Path(__file__).resolve().parents[1]
_PYTHON_SERVICES = ("backend", "notifications-worker", "outbox-worker", "migrations")
_PLAINTEXT_SECRET_ENVIRONMENT = (
    "SECRET_KEY",
    "DATABASE_URL",
    "NATS_AUTH_TOKEN",
    "CACHE_REDIS_URL",
    "REVOCATION_REDIS_URL",
    "RATE_LIMIT_STORAGE_URI",
    "INTERNAL_AUTH_TOKEN",
    "INTERNAL_HMAC_SECRET",
    "WS_HUB_INTERNAL_SECRET",
    "SPICEDB_PRESHARED_KEY",
    "TOKEN_HMAC_SECRET",
    "AUDIT_LOG_SECRET",
    "ELASTICSEARCH_PASSWORD",
    "VAPID_PRIVATE_KEY",
    "SPOTIFY_CLIENT_SECRET",
    "STORAGE_S3_ACCESS_KEY_ID",
    "STORAGE_S3_SECRET_ACCESS_KEY",
)
_COMMAND = re.compile(
    r"docker compose --profile prod((?: -f docker-compose[\w.-]*\.yml)+) up -d"
)


def _documented_files(document: str) -> tuple[str, ...]:
    text = (ROOT / "docs" / document).read_text(encoding="utf-8")
    match = _COMMAND.search(text)
    assert match is not None, f"{document} no longer documents the production command"
    return tuple(re.findall(r"-f (\S+)", match.group(1)))


DOCUMENTED_FILES = _documented_files("DEPLOY.md")


def _model(
    tmp_path: Path, files: tuple[str, ...], **extra: str
) -> tuple[dict[str, Any], dict[str, str]]:
    overrides = _production_secret_source_overrides(tmp_path)
    overrides.update(extra)
    model = _rendered(
        tmp_path,
        "prod-deployment-contract",
        *files,
        profiles=("prod",),
        environment_overrides=overrides,
    )
    return model, overrides


def test_both_deploy_guides_document_the_same_command() -> None:
    assert _documented_files("DEPLOY.en.md") == DOCUMENTED_FILES
    assert DOCUMENTED_FILES == (
        "docker-compose.yml",
        "docker-compose.go.yml",
        "docker-compose.prod.yml",
        "docker-compose.prod-tls.yml",
    )


def test_rendered_production_stack_keeps_no_plaintext_secret_or_insecure_spicedb(
    tmp_path: Path,
) -> None:
    """Compose 5.6 ignores `!reset` in the third and later file; nothing may rely on it."""
    model, _ = _model(tmp_path, DOCUMENTED_FILES)

    for service_name in _PYTHON_SERVICES:
        environment = model["services"][service_name]["environment"]
        leaked = sorted(set(_PLAINTEXT_SECRET_ENVIRONMENT) & set(environment))
        assert leaked == [], f"{service_name} renders plaintext {leaked}"
        assert "SPICEDB_INSECURE" not in environment, service_name


def test_no_service_renders_a_plain_secret_beside_its_file_twin(
    tmp_path: Path,
) -> None:
    """For every service of the documented command, `X_FILE` excludes a plain `X`."""
    model, _ = _model(tmp_path, DOCUMENTED_FILES)

    survivors = {
        service_name: sorted(
            key.removesuffix("_FILE")
            for key in environment
            if key.endswith("_FILE")
            and str(environment[key]).startswith(("/run/secrets/", "/app/.secrets/"))
            and str(environment.get(key.removesuffix("_FILE")) or "") != ""
        )
        for service_name, service in model["services"].items()
        if (environment := service.get("environment") or {})
    }

    assert {name: keys for name, keys in survivors.items() if keys} == {}


_INTERNAL_SECRETS = ("WS_HUB_INTERNAL_SECRET", "INTERNAL_AUTH_TOKEN")


def test_ws_hub_reads_the_internal_secrets_from_the_files_the_backend_reads(
    tmp_path: Path,
) -> None:
    """Hub and backend share each secret through one file; no plain copy is rendered."""
    model, _ = _model(tmp_path, DOCUMENTED_FILES)
    services = model["services"]
    hub_secrets = {secret["source"] for secret in services["ws-hub"]["secrets"]}

    for variable in _INTERNAL_SECRETS:
        name = variable.lower()
        path = f"/run/secrets/{name}"
        assert services["ws-hub"]["environment"][f"{variable}_FILE"] == path
        assert services["backend"]["environment"][f"{variable}_FILE"] == path
        assert name in hub_secrets
        plain = sorted(
            service_name
            for service_name, service in services.items()
            if variable in (service.get("environment") or {})
        )
        assert plain == [], f"{variable} is rendered as a plain value in {plain}"


def test_without_the_tls_overlay_the_hub_would_still_carry_plain_secrets(
    tmp_path: Path,
) -> None:
    """Negative control: the file-backed hub secrets come from the fourth file."""
    model, _ = _model(tmp_path, DOCUMENTED_FILES[:3])
    environment = model["services"]["ws-hub"]["environment"]

    for variable in _INTERNAL_SECRETS:
        assert environment[variable]
        assert f"{variable}_FILE" not in environment


def _backend_environment(model: dict[str, Any]) -> dict[str, str]:
    return {
        key: str(value)
        for key, value in model["services"]["backend"]["environment"].items()
    }


# Base-file backend settings the production file deliberately does not carry over
# (plain secrets, development switches) or sets itself (production origins).
_BASE_BACKEND_SETTINGS_NOT_CARRIED = frozenset(
    {
        "DATABASE_URL",
        "SECRET_KEY",
        "NATS_AUTH_TOKEN",
        "CACHE_REDIS_URL",
        "REVOCATION_REDIS_URL",
        "RATE_LIMIT_STORAGE_URI",
        "VAPID_PRIVATE_KEY",
        "SPOTIFY_CLIENT_SECRET",
        "SPICEDB_INSECURE",
        "INTERNAL_AUTH_TOKEN",
        "FRONTEND_ORIGIN",
        "FRONTEND_ORIGINS",
        "ALLOWED_HOSTS",
        "TRUSTED_PROXIES",
        # The TLS overlay moves the exporter to HTTPS.
        "OTEL_EXPORTER_OTLP_ENDPOINT",
    }
)


def test_production_backend_environment_restates_every_other_base_setting(
    tmp_path: Path,
) -> None:
    """`environment: !override` must not silently drop a setting the base file adds."""
    production, _ = _model(tmp_path, DOCUMENTED_FILES)
    base = _rendered(
        tmp_path, "prod-deployment-base", "docker-compose.yml", environment_overrides={}
    )

    restated = _backend_environment(production)
    # The rendered base model also inlines the env_file allowlist, so take the keys
    # from the base file's explicit `environment:` mapping.
    explicit = yaml.safe_load(
        (ROOT / "docker-compose.yml").read_text(encoding="utf-8")
    )["services"]["backend"]["environment"]
    expected = {
        key: value
        for key, value in _backend_environment(base).items()
        if key in explicit and key not in _BASE_BACKEND_SETTINGS_NOT_CARRIED
    }
    assert expected, "the base file defines non-secret backend settings"
    assert {key: restated.get(key) for key in expected} == expected


def test_production_file_replaces_instead_of_resetting_the_backend_environment() -> (
    None
):
    source = (ROOT / "docker-compose.prod.yml").read_text(encoding="utf-8")
    block = source.split("\n  backend:\n", 1)[1].split("\n  notifications-worker:", 1)[
        0
    ]

    assert "\n    environment: !override\n" in block
    assert "!reset null" not in block.split("\n    environment: !override\n", 1)[1]


def test_every_long_running_production_service_restarts_after_a_host_reboot(
    tmp_path: Path,
) -> None:
    model, _ = _model(tmp_path, DOCUMENTED_FILES)

    without_policy = sorted(
        name
        for name, service in model["services"].items()
        if "restart" not in service
        # One-shot initializers either carry `restart: "no"` or are never started
        # by the prod profile; nothing else may be left without a policy.
        and name not in {"temporal-jwks-ca"}
    )
    assert without_policy == [], without_policy
    for name in (
        "backend",
        "frontend",
        "postgres",
        "valkey",
        "minio",
        "spicedb",
        "temporal",
        "temporal-ui",
        "caddy",
        "gateway",
        "ws-hub",
        "notifications-worker",
        "outbox-worker",
        "pgbouncer",
    ):
        assert model["services"][name]["restart"] == "unless-stopped", name


def test_read_only_backend_keeps_gunicorn_state_on_a_writable_tmpfs(
    tmp_path: Path,
) -> None:
    """Gunicorn's control socket lives under $HOME/.gunicorn and needs a writable HOME."""
    model, _ = _model(tmp_path, DOCUMENTED_FILES)
    backend = model["services"]["backend"]

    assert backend["read_only"] is True
    home = backend["environment"]["HOME"]
    writable = [str(entry).split(":", 1)[0] for entry in backend["tmpfs"]]
    assert home in writable
    # Not an escape hatch: the image itself still ships the default control socket.
    dockerfile = (ROOT / "backend.Dockerfile").read_text(encoding="utf-8")
    assert "--no-control-socket" not in dockerfile


@pytest.mark.parametrize(
    "service_name", ["backend", "notifications-worker", "outbox-worker"]
)
def test_otlp_export_is_limited_to_traces_for_the_bundled_tempo(
    tmp_path: Path, service_name: str
) -> None:
    """Tempo's OTLP receiver rejects logs and metrics with `unknown service`."""
    model, _ = _model(tmp_path, DOCUMENTED_FILES)
    environment = model["services"][service_name]["environment"]

    assert environment["ENABLE_OTEL_LOGS"] == "false"
    assert environment["ENABLE_OTEL_METRICS"] == "false"
    # Trace export stays on and keeps pointing at the bundled Tempo.
    assert str(environment.get("ENABLE_OTEL", "true")).lower() != "false"
    if service_name in {"backend", "notifications-worker"}:
        assert environment["OTEL_EXPORTER_OTLP_ENDPOINT"] == "https://tempo:4317"
        assert environment["OTEL_EXPORTER_OTLP_CERTIFICATE"] == (
            "/run/secrets/internal_tls_ca"
        )
        mounted = {
            secret["source"] for secret in model["services"][service_name]["secrets"]
        }
        assert "internal_tls_ca" in mounted


def test_the_notifications_worker_disables_fastapis_extra_exporters(
    tmp_path: Path,
) -> None:
    """Its monitoring app is FastAPI; the native exporters must stay switched off."""
    model, _ = _model(tmp_path, DOCUMENTED_FILES)
    worker = model["services"]["notifications-worker"]["environment"]
    backend = model["services"]["backend"]["environment"]

    for signal in ("TRACES", "METRICS", "LOGS"):
        assert worker[f"OTEL_{signal}_EXPORTER"] == "none"
        # The API disables FastAPI's auto-configuration in code instead.
        assert f"OTEL_{signal}_EXPORTER" not in backend


@pytest.mark.parametrize(
    ("service_name", "service_label"),
    [
        ("backend", "university-ecosystem"),
        ("notifications-worker", "notifications-worker"),
    ],
)
def test_the_trace_exporter_settings_come_from_the_rendered_environment(
    tmp_path: Path, service_name: str, service_label: str
) -> None:
    """Both tracing processes read the Tempo endpoint and export traces only."""
    environment = _boot_environment(tmp_path, service_name)

    result = _run_boot_probe(
        tmp_path,
        environment,
        _BOOT_PROBES[service_name],
        report=(
            "settings.otel_exporter_otlp_endpoint, settings.otel_service_name, "
            "settings.enable_otel, settings.enable_otel_logs, "
            "settings.enable_otel_metrics"
        ),
    )

    assert result.returncode == 0, result.stderr[-3000:]
    assert (
        f"https://tempo:4317 {service_label} True False False"
        in result.stdout.replace("'", "").replace(",", "")
    )


def test_the_outbox_worker_starts_no_exporter_of_its_own() -> None:
    """Only processes that call the observability setup need an OTLP endpoint."""
    outbox = (ROOT / "app/workers/outbox.py").read_text(encoding="utf-8")
    notifications = (ROOT / "app/workers/notifications.py").read_text(encoding="utf-8")

    assert "configure_worker_observability" not in outbox
    assert "configure_worker_observability(" in notifications


def test_single_organization_tenant_reaches_every_process_that_needs_it(
    tmp_path: Path,
) -> None:
    model, overrides = _model(tmp_path, DOCUMENTED_FILES)
    services = model["services"]

    for name in _PYTHON_SERVICES:
        assert (
            services[name]["environment"]["MVP_TENANT_ID"]
            == (overrides["MVP_TENANT_ID"])
        )
    migrations = services["migrations"]
    assert migrations["environment"]["MVP_TENANT_NAME"] == overrides["MVP_TENANT_NAME"]
    assert migrations["environment"]["MVP_TENANT_SLUG"] == overrides["MVP_TENANT_SLUG"]
    for name in ("backend", "notifications-worker", "outbox-worker"):
        environment = services[name]["environment"]
        assert "MVP_TENANT_NAME" not in environment
        assert "MVP_TENANT_SLUG" not in environment
    # The schema owner provisions the row after Alembic and partition maintenance.
    command = " ".join(migrations["command"])
    assert command.index("alembic upgrade head") < command.index(
        "app.services.partition_manager"
    )
    assert command.index("app.services.partition_manager") < command.index(
        "app.services.tenant_bootstrap"
    )


def test_links_cors_and_storage_follow_the_public_host_name(tmp_path: Path) -> None:
    model, overrides = _model(tmp_path, DOCUMENTED_FILES)
    backend = model["services"]["backend"]["environment"]
    outbox = model["services"]["outbox-worker"]["environment"]
    host = overrides["PUBLIC_HOSTNAME"]

    assert backend["APP_BASE_URL"] == f"https://{host}"
    for environment in (backend, outbox):
        assert environment["STORAGE_BACKEND"] == "minio"
        assert environment["STORAGE_S3_BUCKET"] == "uploads"
        # The TLS overlay serves the store over HTTPS and hands the services its CA.
        assert environment["STORAGE_S3_ENDPOINT_URL"] == "https://minio:9000"
        assert environment["AWS_CA_BUNDLE"] == "/run/secrets/internal_tls_ca"
        assert environment["STORAGE_S3_BASE_URL"] == f"https://{host}/api/v1/img"
        assert environment["STORAGE_S3_ACCESS_KEY_ID_FILE"] == (
            "/run/secrets/storage_s3_access_key_id"
        )
        assert environment["STORAGE_S3_SECRET_ACCESS_KEY_FILE"] == (
            "/run/secrets/storage_s3_secret_access_key"
        )
    assert (
        "STORAGE_BACKEND"
        not in model["services"]["notifications-worker"]["environment"]
    )
    caddy = model["services"]["caddy"]["environment"]
    assert caddy["ACME_EMAIL"] == overrides["ACME_EMAIL"]
    assert caddy["PUBLIC_HOSTNAME"] == host


def test_app_base_url_and_storage_base_url_can_be_overridden(tmp_path: Path) -> None:
    model, _ = _model(
        tmp_path,
        DOCUMENTED_FILES,
        APP_BASE_URL="https://app.synthetic.invalid",
        STORAGE_S3_BASE_URL="https://cdn.synthetic.invalid/img",
    )

    backend = model["services"]["backend"]["environment"]
    assert backend["APP_BASE_URL"] == "https://app.synthetic.invalid"
    assert backend["STORAGE_S3_BASE_URL"] == "https://cdn.synthetic.invalid/img"


def test_outbox_worker_can_deliver_push_and_mfa_mail(tmp_path: Path) -> None:
    """Every Web Push and MFA email is delivered by this worker."""
    model, overrides = _model(
        tmp_path,
        DOCUMENTED_FILES,
        VAPID_PUBLIC_KEY="synthetic-public-key",
        VAPID_SUBJECT="mailto:ops@synthetic.invalid",
    )
    outbox = model["services"]["outbox-worker"]
    environment = outbox["environment"]

    assert environment["RATE_LIMIT_STORAGE_BACKEND"] == "redis"
    assert environment["RATE_LIMIT_STORAGE_URI_FILE"] == (
        "/run/secrets/rate_limit_storage_uri"
    )
    assert environment["VAPID_PRIVATE_KEY_FILE"] == "/run/secrets/vapid_private_key"
    assert environment["VAPID_PUBLIC_KEY"] == "synthetic-public-key"
    assert environment["VAPID_SUBJECT"] == "mailto:ops@synthetic.invalid"
    assert environment["SMTP_HOST"] == overrides["SMTP_HOST"]
    assert environment["MFA_EMAIL_DELIVERY_KEKS_FILE"] == (
        "/run/secrets/mfa_email_delivery_keks"
    )


def test_migrations_service_carries_the_settings_its_maintenance_step_builds(
    tmp_path: Path,
) -> None:
    model, overrides = _model(tmp_path, DOCUMENTED_FILES)
    environment = model["services"]["migrations"]["environment"]

    assert environment["RATE_LIMIT_STORAGE_BACKEND"] == "redis"
    assert environment["RATE_LIMIT_STORAGE_URI_FILE"] == (
        "/run/secrets/rate_limit_storage_uri"
    )
    assert environment["TRUSTED_PROXIES"] == overrides["TRUSTED_PROXIES"]


def _b64url(length: int, seed: int) -> str:
    return (
        base64.urlsafe_b64encode(bytes((seed + index) % 256 for index in range(length)))
        .decode("ascii")
        .rstrip("=")
    )


def _database_url(role: str, password: str, address: str) -> str:
    credentials = ":".join((role, password))
    return f"postgresql+asyncpg://{credentials}@{address}/university"


def _synthetic_secret_files(directory: Path) -> dict[str, Path]:
    """Create syntactically valid secret files; every value is a throwaway literal."""
    fernet = Fernet.generate_key().decode("ascii")
    other_fernet = Fernet.generate_key().decode("ascii")
    values = {
        "secret_key": _b64url(48, 1),
        "audit_log_secret": _b64url(48, 2),
        "token_hmac_secret": _b64url(48, 3),
        "internal_hmac_secret": _b64url(48, 4),
        "idempotency_hmac_secret": _b64url(48, 5),
        "csrf_hmac_secret": _b64url(48, 6),
        "internal_auth_token": _b64url(32, 7),
        "ws_hub_internal_secret": _b64url(32, 7),
        "spicedb_preshared_key": _b64url(32, 8),
        "nats_auth_token": _b64url(32, 9),
        "elasticsearch_password": _b64url(32, 10),
        "smtp_password": _b64url(24, 11),
        "database_url": _database_url("ue_app", "pw1", "pgbouncer:5432"),
        "notifications_database_url": _database_url(
            "ue_worker", "pw2", "pgbouncer:5432"
        ),
        "migration_database_url": _database_url("ue_migrator", "pw3", "postgres:5432"),
        "cache_redis_url": "redis://:cachepw@valkey:6379/0",
        "rate_limit_storage_uri": "redis://:ratepw@valkey:6379/1",
        "revocation_redis_url": "redis://:revocationpw@revocation-valkey:6379/0",
        "mfa_totp_encryption_keys": f"totp1:{fernet}",
        "spotify_token_secret": other_fernet,
        "spotify_client_secret": "",
        "spotify_oauth_state_secret": "",
        "vapid_private_key": "",
        "mfa_email_otp_hmac_keys": f"otp1:{_b64url(32, 12)}",
        "mfa_email_delivery_keks": f"kek1:{_b64url(32, 13)}",
        "mfa_trusted_device_hmac_keys": f"trusted1:{_b64url(32, 14)}",
        "storage_s3_access_key_id": "synthetic-s3-key",
        "storage_s3_secret_access_key": _b64url(32, 15),
    }
    files: dict[str, Path] = {}
    for name, value in values.items():
        path = directory / name
        path.write_text(value, encoding="utf-8")
        files[name] = path
    return files


_BOOT_PROBES = {
    "backend": ("app.core.config",),
    "notifications-worker": ("app.core.config", "app.workers.notifications"),
    "outbox-worker": ("app.core.config", "app.workers.outbox"),
    "migrations": (
        "app.core.config",
        "app.services.partition_manager",
        "app.services.tenant_bootstrap",
    ),
}


def _boot_environment(tmp_path: Path, service_name: str) -> dict[str, str]:
    """The environment Compose renders for a service, with secret files made local."""
    secret_files = _synthetic_secret_files(tmp_path)
    model, _ = _model(
        tmp_path,
        DOCUMENTED_FILES,
        MFA_TOTP_ACTIVE_ENCRYPTION_KEY_ID="totp1",
        MFA_EMAIL_OTP_ACTIVE_HMAC_KEY_ID="otp1",
        MFA_EMAIL_DELIVERY_ACTIVE_KEK_ID="kek1",
        MFA_TRUSTED_DEVICE_ACTIVE_HMAC_KEY_ID="trusted1",
        FRONTEND_ORIGIN="https://campus.synthetic.invalid",
        FRONTEND_ORIGINS="https://campus.synthetic.invalid",
        PUBLIC_HOSTNAME="campus.synthetic.invalid",
    )
    environment = {
        key: os.environ[key]
        for key in ("PATH", "SYSTEMROOT", "TEMP", "TMP", "HOME", "USERPROFILE")
        if key in os.environ
    }
    for key, value in model["services"][service_name]["environment"].items():
        if key.endswith("_FILE") and str(value).startswith("/run/secrets/"):
            value = secret_files[Path(str(value)).name]
        environment[key] = str(value)
    # The probe must not pick up a developer's dotenv file or a CI exemption.
    environment["ENV_FILE_PATH"] = ""
    return environment


class _ProbeResult(NamedTuple):
    returncode: int | None
    stdout: str
    stderr: str


def _run_boot_probe(
    tmp_path: Path,
    environment: dict[str, str],
    modules: tuple[str, ...],
    report: str | None = None,
) -> _ProbeResult:
    probe = "\n".join(
        [
            "import sys",
            f"sys.path.insert(0, {str(ROOT)!r})",
            *(f"import {module}" for module in modules),
            "from app.core.config import Settings",
            "settings = Settings(_env_file=None)",
            'assert settings.environment == "production"',
            *([f"print({report})"] if report else []),
            'print("settings-ok")',
        ]
    )

    async def run() -> _ProbeResult:
        process = await asyncio.create_subprocess_exec(
            sys.executable,
            "-I",
            "-c",
            probe,
            cwd=tmp_path,
            env=environment,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=180)
        return _ProbeResult(
            process.returncode,
            stdout.decode("utf-8", errors="replace"),
            stderr.decode("utf-8", errors="replace"),
        )

    return asyncio.run(run())


@pytest.mark.parametrize("service_name", _PYTHON_SERVICES)
def test_each_python_service_accepts_its_rendered_production_environment(
    tmp_path: Path, service_name: str
) -> None:
    """The service builds production `Settings` from exactly what Compose renders."""
    environment = _boot_environment(tmp_path, service_name)

    result = _run_boot_probe(tmp_path, environment, _BOOT_PROBES[service_name])

    assert result.returncode == 0, result.stderr[-3000:]
    assert "settings-ok" in result.stdout


@pytest.mark.parametrize(
    ("service_name", "dropped", "message"),
    [
        (
            "outbox-worker",
            ("RATE_LIMIT_STORAGE_BACKEND", "RATE_LIMIT_STORAGE_URI_FILE"),
            "RATE_LIMIT_STORAGE_BACKEND must be 'redis'",
        ),
        (
            "migrations",
            ("RATE_LIMIT_STORAGE_BACKEND", "RATE_LIMIT_STORAGE_URI_FILE"),
            "RATE_LIMIT_STORAGE_BACKEND must be 'redis'",
        ),
        ("migrations", ("TRUSTED_PROXIES",), "TRUSTED_PROXIES must list"),
    ],
)
def test_boot_probe_rejects_the_settings_the_old_overlay_omitted(
    tmp_path: Path, service_name: str, dropped: tuple[str, ...], message: str
) -> None:
    """Negative control: without these settings the process exits at import time."""
    environment = _boot_environment(tmp_path, service_name)
    for name in dropped:
        del environment[name]

    result = _run_boot_probe(tmp_path, environment, _BOOT_PROBES[service_name])

    assert result.returncode != 0
    assert message in result.stderr


def _required_compose_variables(relative_path: str) -> set[str]:
    source = (ROOT / relative_path).read_text(encoding="utf-8")
    return set(re.findall(r"\$\{([A-Z][A-Z0-9_]*):\?", source))


def _bind_sources_that_must_exist(relative_path: str) -> set[str]:
    services = yaml.safe_load(
        (ROOT / relative_path)
        .read_text(encoding="utf-8")
        .replace("!override", "")
        .replace("!reset", "")
    )["services"]
    sources: set[str] = set()
    for service in services.values():
        for volume in service.get("volumes", []):
            if (
                isinstance(volume, dict)
                and volume.get("type") == "bind"
                and volume.get("bind", {}).get("create_host_path") is False
            ):
                sources.add(str(volume["source"]).removeprefix("./"))
    return sources


@pytest.mark.parametrize("document", ["DEPLOY.md", "DEPLOY.en.md"])
def test_deploy_guide_names_every_required_input(document: str) -> None:
    """A required Compose variable or host file missing here fails the first deploy."""
    text = (ROOT / "docs" / document).read_text(encoding="utf-8")
    required = set().union(
        *(_required_compose_variables(path) for path in DOCUMENTED_FILES)
    )
    # Only the production file is documented as a block of *_SOURCE_FILE paths.
    missing_variables = sorted(name for name in required if name not in text)
    assert missing_variables == []

    host_files = set().union(
        *(_bind_sources_that_must_exist(path) for path in DOCUMENTED_FILES)
    )
    assert {
        ".secrets/jwt_rs256.pem",
        ".secrets/jwt_rs256.pub.pem",
        ".secrets/temporal_api_key",
        ".temporal-bootstrap/profile.toml",
    } <= host_files
    missing_files = sorted(
        path
        for path in host_files
        if path.startswith((".secrets/", ".temporal-bootstrap/")) and path not in text
    )
    assert missing_files == []


def test_env_example_matches_the_key_names_compose_mounts() -> None:
    example = (ROOT / ".env.example").read_text(encoding="utf-8")

    assert "jwt_rs256.pub.pem" in example
    assert "jwt_rs256_pub.pem" not in example
    for name in ("WS_HUB_INTERNAL_SECRET", "MVP_TENANT_ID", "MVP_TENANT_SLUG"):
        assert re.search(rf"^{name}=", example, re.MULTILINE), name
    # Compose refuses to render with an empty value, so the template must not
    # present the two keys as optional.
    assert "IMAGE PROXY (REQUIRED" in example


def test_missing_production_edge_inputs_fail_the_render(tmp_path: Path) -> None:
    overrides = _production_secret_source_overrides(tmp_path)
    for name in ("ACME_EMAIL", "PUBLIC_HOSTNAME"):
        values = {key: value for key, value in overrides.items() if key != name}
        result = _compose_config_result(
            tmp_path,
            "prod-edge-guard",
            *DOCUMENTED_FILES,
            profiles=("prod",),
            environment_overrides=values,
            unset_environment=(name,),
        )
        assert result.returncode != 0
        assert name in result.stderr
