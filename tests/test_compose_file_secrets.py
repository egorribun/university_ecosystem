"""Production Compose uses explicit file-backed secret sources, not Swarm refs."""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

import pytest

from app.core.config.notifications import validate_api_smtp_configuration
from tests.test_s3_cutover_compose_contract import (
    _PRODUCTION_SECRET_SOURCE_VARIABLES,
    _compose_config_result,
    _production_secret_source_overrides,
    _rendered,
)

_PRODUCTION_COMPOSE_FILES = ("docker-compose.yml", "docker-compose.prod.yml")
_SECRET_NAMES = (
    "secret_key",
    "database_url",
    "migration_database_url",
    "notifications_database_url",
    "nats_auth_token",
    "cache_redis_url",
    "rate_limit_storage_uri",
    "revocation_redis_url",
    "postgres_password",
    "ue_app_db_password",
    "ue_worker_db_password",
    "ue_migrator_db_password",
    "ue_spicedb_db_password",
    "ue_temporal_db_password",
    "ue_backup_db_password",
    "mfa_totp_encryption_keys",
    "vapid_private_key",
    "spotify_client_secret",
    "spotify_oauth_state_secret",
    "spotify_token_secret",
    "audit_log_secret",
    "elasticsearch_password",
    "internal_auth_token",
    "internal_hmac_secret",
    "spicedb_preshared_key",
    "token_hmac_secret",
    "idempotency_hmac_secret",
    "ws_hub_internal_secret",
    "csrf_hmac_secret",
    "mfa_email_otp_hmac_keys",
    "mfa_email_delivery_keks",
    "mfa_trusted_device_hmac_keys",
    "smtp_password",
    "storage_s3_access_key_id",
    "storage_s3_secret_access_key",
)
# Every Compose secret name uses the matching <NAME>_SOURCE_FILE variable.
_SECRET_SOURCE_VARIABLES = {
    name: f"{name.upper()}_SOURCE_FILE" for name in _SECRET_NAMES
}
_PRODUCTION_SERVICE_SECRETS = {
    "backend": {
        "secret_key",
        "database_url",
        "nats_auth_token",
        "cache_redis_url",
        "rate_limit_storage_uri",
        "revocation_redis_url",
        "mfa_totp_encryption_keys",
        "vapid_private_key",
        "spotify_client_secret",
        "spotify_oauth_state_secret",
        "spotify_token_secret",
        "audit_log_secret",
        "elasticsearch_password",
        "internal_auth_token",
        "internal_hmac_secret",
        "spicedb_preshared_key",
        "token_hmac_secret",
        "idempotency_hmac_secret",
        "ws_hub_internal_secret",
        "csrf_hmac_secret",
        "mfa_email_otp_hmac_keys",
        "mfa_email_delivery_keks",
        "mfa_trusted_device_hmac_keys",
        "smtp_password",
        "storage_s3_access_key_id",
        "storage_s3_secret_access_key",
    },
    "notifications-worker": {
        "secret_key",
        "notifications_database_url",
        "nats_auth_token",
        "cache_redis_url",
        "rate_limit_storage_uri",
        "vapid_private_key",
        "spotify_token_secret",
        "audit_log_secret",
        "elasticsearch_password",
        "internal_auth_token",
        "internal_hmac_secret",
        "spicedb_preshared_key",
        "token_hmac_secret",
        "idempotency_hmac_secret",
        "ws_hub_internal_secret",
    },
    "outbox-worker": {
        "secret_key",
        "database_url",
        "nats_auth_token",
        "cache_redis_url",
        "rate_limit_storage_uri",
        "vapid_private_key",
        "storage_s3_access_key_id",
        "storage_s3_secret_access_key",
        "spotify_token_secret",
        "audit_log_secret",
        "elasticsearch_password",
        "internal_auth_token",
        "internal_hmac_secret",
        "spicedb_preshared_key",
        "token_hmac_secret",
        "idempotency_hmac_secret",
        "ws_hub_internal_secret",
        "mfa_email_delivery_keks",
        "smtp_password",
    },
    "migrations": {
        "secret_key",
        "migration_database_url",
        "nats_auth_token",
        "cache_redis_url",
        "rate_limit_storage_uri",
        "revocation_redis_url",
        "mfa_totp_encryption_keys",
        "spotify_token_secret",
        "audit_log_secret",
        "elasticsearch_password",
        "internal_auth_token",
        "internal_hmac_secret",
        "spicedb_preshared_key",
        "token_hmac_secret",
        "idempotency_hmac_secret",
        "ws_hub_internal_secret",
    },
    "postgres": {"postgres_password"},
    "postgres-databases-init": {"postgres_password"},
    "pgbouncer": {"ue_app_db_password", "ue_worker_db_password"},
    "postgres-roles-init": {
        "postgres_password",
        "ue_app_db_password",
        "ue_worker_db_password",
        "ue_migrator_db_password",
        "ue_spicedb_db_password",
        "ue_temporal_db_password",
        "ue_backup_db_password",
    },
    "db-backup": {"ue_backup_db_password"},
    "backup-agent": {"storage_s3_access_key_id", "storage_s3_secret_access_key"},
}
_SERVICE_FILE_ENVIRONMENT = {
    "db-backup": {"PGPASSWORD_FILE": "/run/secrets/ue_backup_db_password"},
    "backup-agent": {
        "STORAGE_S3_ACCESS_KEY_ID_FILE": "/run/secrets/storage_s3_access_key_id",
        "STORAGE_S3_SECRET_ACCESS_KEY_FILE": (
            "/run/secrets/storage_s3_secret_access_key"
        ),
    },
    "backend": {
        "SECRET_KEY_FILE": "/run/secrets/secret_key",
        "DATABASE_URL_FILE": "/run/secrets/database_url",
        "NATS_AUTH_TOKEN_FILE": "/run/secrets/nats_auth_token",
        "CACHE_REDIS_URL_FILE": "/run/secrets/cache_redis_url",
        "RATE_LIMIT_STORAGE_URI_FILE": "/run/secrets/rate_limit_storage_uri",
        "REVOCATION_REDIS_URL_FILE": "/run/secrets/revocation_redis_url",
        "MFA_TOTP_ENCRYPTION_KEYS_FILE": "/run/secrets/mfa_totp_encryption_keys",
        "VAPID_PRIVATE_KEY_FILE": "/run/secrets/vapid_private_key",
        "SPOTIFY_CLIENT_SECRET_FILE": "/run/secrets/spotify_client_secret",
        "SPOTIFY_OAUTH_STATE_SECRET_FILE": "/run/secrets/spotify_oauth_state_secret",
        "SPOTIFY_TOKEN_SECRET_FILE": "/run/secrets/spotify_token_secret",
        "AUDIT_LOG_SECRET_FILE": "/run/secrets/audit_log_secret",
        "ELASTICSEARCH_PASSWORD_FILE": "/run/secrets/elasticsearch_password",
        "INTERNAL_AUTH_TOKEN_FILE": "/run/secrets/internal_auth_token",
        "INTERNAL_HMAC_SECRET_FILE": "/run/secrets/internal_hmac_secret",
        "SPICEDB_PRESHARED_KEY_FILE": "/run/secrets/spicedb_preshared_key",
        "TOKEN_HMAC_SECRET_FILE": "/run/secrets/token_hmac_secret",
        "IDEMPOTENCY_HMAC_SECRET_FILE": "/run/secrets/idempotency_hmac_secret",
        "WS_HUB_INTERNAL_SECRET_FILE": "/run/secrets/ws_hub_internal_secret",
        "CSRF_HMAC_SECRET_FILE": "/run/secrets/csrf_hmac_secret",
        "MFA_EMAIL_OTP_HMAC_KEYS_FILE": "/run/secrets/mfa_email_otp_hmac_keys",
        "MFA_EMAIL_DELIVERY_KEKS_FILE": "/run/secrets/mfa_email_delivery_keks",
        "MFA_TRUSTED_DEVICE_HMAC_KEYS_FILE": "/run/secrets/mfa_trusted_device_hmac_keys",
        "SMTP_PASSWORD_FILE": "/run/secrets/smtp_password",
        "STORAGE_S3_ACCESS_KEY_ID_FILE": "/run/secrets/storage_s3_access_key_id",
        "STORAGE_S3_SECRET_ACCESS_KEY_FILE": "/run/secrets/storage_s3_secret_access_key",
    },
    "notifications-worker": {
        "SECRET_KEY_FILE": "/run/secrets/secret_key",
        "DATABASE_URL_FILE": "/run/secrets/notifications_database_url",
        "NATS_AUTH_TOKEN_FILE": "/run/secrets/nats_auth_token",
        "CACHE_REDIS_URL_FILE": "/run/secrets/cache_redis_url",
        "RATE_LIMIT_STORAGE_URI_FILE": "/run/secrets/rate_limit_storage_uri",
        "VAPID_PRIVATE_KEY_FILE": "/run/secrets/vapid_private_key",
        "SPOTIFY_TOKEN_SECRET_FILE": "/run/secrets/spotify_token_secret",
        "AUDIT_LOG_SECRET_FILE": "/run/secrets/audit_log_secret",
        "ELASTICSEARCH_PASSWORD_FILE": "/run/secrets/elasticsearch_password",
        "INTERNAL_AUTH_TOKEN_FILE": "/run/secrets/internal_auth_token",
        "INTERNAL_HMAC_SECRET_FILE": "/run/secrets/internal_hmac_secret",
        "SPICEDB_PRESHARED_KEY_FILE": "/run/secrets/spicedb_preshared_key",
        "TOKEN_HMAC_SECRET_FILE": "/run/secrets/token_hmac_secret",
        "IDEMPOTENCY_HMAC_SECRET_FILE": "/run/secrets/idempotency_hmac_secret",
        "WS_HUB_INTERNAL_SECRET_FILE": "/run/secrets/ws_hub_internal_secret",
    },
    "outbox-worker": {
        "SECRET_KEY_FILE": "/run/secrets/secret_key",
        "DATABASE_URL_FILE": "/run/secrets/database_url",
        "NATS_AUTH_TOKEN_FILE": "/run/secrets/nats_auth_token",
        "CACHE_REDIS_URL_FILE": "/run/secrets/cache_redis_url",
        "SPOTIFY_TOKEN_SECRET_FILE": "/run/secrets/spotify_token_secret",
        "AUDIT_LOG_SECRET_FILE": "/run/secrets/audit_log_secret",
        "ELASTICSEARCH_PASSWORD_FILE": "/run/secrets/elasticsearch_password",
        "INTERNAL_AUTH_TOKEN_FILE": "/run/secrets/internal_auth_token",
        "INTERNAL_HMAC_SECRET_FILE": "/run/secrets/internal_hmac_secret",
        "SPICEDB_PRESHARED_KEY_FILE": "/run/secrets/spicedb_preshared_key",
        "TOKEN_HMAC_SECRET_FILE": "/run/secrets/token_hmac_secret",
        "IDEMPOTENCY_HMAC_SECRET_FILE": "/run/secrets/idempotency_hmac_secret",
        "WS_HUB_INTERNAL_SECRET_FILE": "/run/secrets/ws_hub_internal_secret",
        "MFA_EMAIL_DELIVERY_KEKS_FILE": "/run/secrets/mfa_email_delivery_keks",
        "SMTP_PASSWORD_FILE": "/run/secrets/smtp_password",
        "RATE_LIMIT_STORAGE_URI_FILE": "/run/secrets/rate_limit_storage_uri",
        "VAPID_PRIVATE_KEY_FILE": "/run/secrets/vapid_private_key",
        "STORAGE_S3_ACCESS_KEY_ID_FILE": "/run/secrets/storage_s3_access_key_id",
        "STORAGE_S3_SECRET_ACCESS_KEY_FILE": "/run/secrets/storage_s3_secret_access_key",
    },
    "migrations": {
        "SECRET_KEY_FILE": "/run/secrets/secret_key",
        "DATABASE_URL_FILE": "/run/secrets/migration_database_url",
        "NATS_AUTH_TOKEN_FILE": "/run/secrets/nats_auth_token",
        "CACHE_REDIS_URL_FILE": "/run/secrets/cache_redis_url",
        "RATE_LIMIT_STORAGE_URI_FILE": "/run/secrets/rate_limit_storage_uri",
        "REVOCATION_REDIS_URL_FILE": "/run/secrets/revocation_redis_url",
        "MFA_TOTP_ENCRYPTION_KEYS_FILE": "/run/secrets/mfa_totp_encryption_keys",
        "SPOTIFY_TOKEN_SECRET_FILE": "/run/secrets/spotify_token_secret",
        "AUDIT_LOG_SECRET_FILE": "/run/secrets/audit_log_secret",
        "ELASTICSEARCH_PASSWORD_FILE": "/run/secrets/elasticsearch_password",
        "INTERNAL_AUTH_TOKEN_FILE": "/run/secrets/internal_auth_token",
        "INTERNAL_HMAC_SECRET_FILE": "/run/secrets/internal_hmac_secret",
        "SPICEDB_PRESHARED_KEY_FILE": "/run/secrets/spicedb_preshared_key",
        "TOKEN_HMAC_SECRET_FILE": "/run/secrets/token_hmac_secret",
        "IDEMPOTENCY_HMAC_SECRET_FILE": "/run/secrets/idempotency_hmac_secret",
        "WS_HUB_INTERNAL_SECRET_FILE": "/run/secrets/ws_hub_internal_secret",
    },
}
_SECRET_PLAINTEXT_ENVIRONMENT = (
    "SECRET_KEY",
    "DATABASE_URL",
    "NATS_AUTH_TOKEN",
    "CACHE_REDIS_URL",
    "RATE_LIMIT_STORAGE_URI",
    "REVOCATION_REDIS_URL",
    "MFA_TOTP_ENCRYPTION_KEYS",
    "VAPID_PRIVATE_KEY",
    "SPOTIFY_CLIENT_SECRET",
    "SPOTIFY_OAUTH_STATE_SECRET",
    "SPOTIFY_TOKEN_SECRET",
    "AUDIT_LOG_SECRET",
    "ELASTICSEARCH_PASSWORD",
    "INTERNAL_AUTH_TOKEN",
    "INTERNAL_HMAC_SECRET",
    "SPICEDB_PRESHARED_KEY",
    "TOKEN_HMAC_SECRET",
    "WS_HUB_INTERNAL_SECRET",
    "CSRF_HMAC_SECRET",
    "MFA_EMAIL_OTP_HMAC_KEYS",
    "MFA_EMAIL_DELIVERY_KEKS",
    "MFA_TRUSTED_DEVICE_HMAC_KEYS",
    "SMTP_PASSWORD",
    "STORAGE_S3_ACCESS_KEY_ID",
    "STORAGE_S3_SECRET_ACCESS_KEY",
)


def _secret_names(service: dict[str, Any]) -> set[str]:
    return {str(secret["source"]) for secret in service.get("secrets", [])}


def test_production_profile_renders_only_file_backed_secret_sources(
    tmp_path: Path,
) -> None:
    compose_source = (
        Path(__file__).resolve().parents[1] / "docker-compose.prod.yml"
    ).read_text(encoding="utf-8")
    for source_variable in _SECRET_SOURCE_VARIABLES.values():
        required_source = (
            f"file: ${{{source_variable}:?Set {source_variable} for production}}"
        )
        assert required_source in compose_source

    overrides = _production_secret_source_overrides(tmp_path)
    overrides["MFA_TOTP_ACTIVE_ENCRYPTION_KEY_ID"] = "synthetic-active-key-id"
    model = _rendered(
        tmp_path,
        "file-secrets",
        *_PRODUCTION_COMPOSE_FILES,
        profiles=("prod",),
        environment_overrides=overrides,
    )

    assert set(model["secrets"]) == set(_SECRET_SOURCE_VARIABLES)
    for secret_name, variable in _SECRET_SOURCE_VARIABLES.items():
        rendered = model["secrets"][secret_name]
        assert Path(rendered["file"]).resolve() == Path(overrides[variable]).resolve()
        assert rendered.get("external") is not True
        assert not {"uid", "gid", "mode"}.intersection(rendered)

    assert "synthetic compose contract fixture" not in json.dumps(model)

    services = model["services"]
    python_services = {"backend", "notifications-worker", "outbox-worker", "migrations"}
    for service_name, expected_secrets in _PRODUCTION_SERVICE_SECRETS.items():
        service = services[service_name]
        assert _secret_names(service) == expected_secrets
        if service_name in python_services:
            environment = service["environment"]
            assert environment["ENVIRONMENT"] == "production"
            assert str(environment["MINIO_SECURE"]).lower() == "true"
            assert environment["ELASTICSEARCH_URL"] == overrides["ELASTICSEARCH_URL"]
            assert environment["SPICEDB_ENDPOINT"] == overrides["SPICEDB_ENDPOINT"]
            assert str(environment["EVENT_FILE_SCANNER_ENABLED"]).lower() == "true"
            assert (
                environment["EVENT_FILE_SCANNER_HOST"]
                == (overrides["EVENT_FILE_SCANNER_HOST"])
            )
            assert str(environment["EVENT_FILE_SCANNER_PORT"]) == "3310"
            assert not set(_SECRET_PLAINTEXT_ENVIRONMENT).intersection(environment)

    for service_name, expected_environment in _SERVICE_FILE_ENVIRONMENT.items():
        environment = services[service_name]["environment"]
        for variable, path in expected_environment.items():
            assert environment[variable] == path
        for secret_variable in expected_environment:
            assert secret_variable.removesuffix("_FILE") not in environment

    backend_environment = services["backend"]["environment"]
    assert "VAPID_PRIVATE_KEY" not in backend_environment
    assert "SPOTIFY_CLIENT_SECRET" not in backend_environment
    notifications_environment = services["notifications-worker"]["environment"]
    assert "VAPID_PRIVATE_KEY" not in notifications_environment
    assert "SPOTIFY_CLIENT_SECRET" not in notifications_environment
    assert "SPOTIFY_CLIENT_SECRET_FILE" not in notifications_environment
    assert "SPOTIFY_CLIENT_ID" not in notifications_environment

    for service_name in (
        "backend",
        "notifications-worker",
        "outbox-worker",
        "migrations",
    ):
        environment = services[service_name]["environment"]
        assert "SPOTIFY_TOKEN_SECRET" not in environment
        assert environment["SPOTIFY_TOKEN_SECRET_FILE"] == (
            "/run/secrets/spotify_token_secret"
        )
    backend_environment = services["backend"]["environment"]
    assert "SPOTIFY_OAUTH_STATE_SECRET" not in backend_environment
    assert backend_environment["SPOTIFY_OAUTH_STATE_SECRET_FILE"] == (
        "/run/secrets/spotify_oauth_state_secret"
    )

    for service_name in ("backend", "migrations"):
        environment = services[service_name]["environment"]
        assert (
            environment["MFA_TOTP_ENCRYPTION_KEYS_FILE"]
            == "/run/secrets/mfa_totp_encryption_keys"
        )
        assert (
            environment["MFA_TOTP_ACTIVE_ENCRYPTION_KEY_ID"]
            == "synthetic-active-key-id"
        )
        assert "MFA_TOTP_ENCRYPTION_KEYS" not in environment
        assert "MFA_TOTP_ACTIVE_ENCRYPTION_KEY_ID_FILE" not in environment

    for service_name in ("notifications-worker", "outbox-worker"):
        environment = services[service_name]["environment"]
        assert "MFA_TOTP_ENCRYPTION_KEYS" not in environment
        assert "MFA_TOTP_ENCRYPTION_KEYS_FILE" not in environment
        assert "MFA_TOTP_ACTIVE_ENCRYPTION_KEY_ID" not in environment
        assert "MFA_TOTP_ACTIVE_ENCRYPTION_KEY_ID_FILE" not in environment

    postgres_environment = services["postgres"]["environment"]
    assert postgres_environment["POSTGRES_PASSWORD_FILE"] == (
        "/run/secrets/postgres_password"
    )


@pytest.mark.parametrize(
    "missing_variable",
    (
        *_PRODUCTION_SECRET_SOURCE_VARIABLES,
        "MFA_TOTP_ACTIVE_ENCRYPTION_KEY_ID",
        "MFA_EMAIL_OTP_ACTIVE_HMAC_KEY_ID",
        "MFA_EMAIL_DELIVERY_ACTIVE_KEK_ID",
        "MFA_TRUSTED_DEVICE_ACTIVE_HMAC_KEY_ID",
        "SMTP_HOST",
        "SMTP_USER",
        "MAIL_FROM",
        "ELASTICSEARCH_URL",
        "SPICEDB_ENDPOINT",
        "EVENT_FILE_SCANNER_HOST",
        "TRUSTED_PROXIES",
        "PUBLIC_HOSTNAME",
        "ACME_EMAIL",
        "MVP_TENANT_ID",
        "MVP_TENANT_NAME",
        "MVP_TENANT_SLUG",
        "GATEWAY_TRUSTED_PROXIES",
        "WS_HUB_TRUSTED_PROXIES",
    ),
)
def test_production_render_fails_when_required_secret_path_or_key_id_is_missing(
    tmp_path: Path, missing_variable: str
) -> None:
    overrides = _production_secret_source_overrides(tmp_path)
    overrides.pop(missing_variable, None)
    result = _compose_config_result(
        tmp_path,
        "missing-secret-input",
        *_PRODUCTION_COMPOSE_FILES,
        profiles=("prod",),
        environment_overrides=overrides,
        unset_environment=(missing_variable,),
    )

    assert result.returncode != 0
    assert missing_variable in result.stderr


def test_production_postgres_bootstrap_healthcheck_and_pgbouncer_dependencies(
    tmp_path: Path,
) -> None:
    """INFRA-005 & INFRA-007: secret-file postgres bootstrap, pgbouncer deps, /health/ready."""
    overrides = _production_secret_source_overrides(tmp_path)
    model = _rendered(
        tmp_path,
        "infra005-prod-bootstrap",
        *_PRODUCTION_COMPOSE_FILES,
        profiles=("prod",),
        environment_overrides=overrides,
    )
    services = model["services"]

    # INFRA-005: postgres healthcheck checks the prod superuser (university), not postgres.
    postgres_hc = " ".join(services["postgres"]["healthcheck"]["test"])
    assert "-U university" in postgres_hc
    assert "-d university" in postgres_hc

    # INFRA-005: postgres-databases-init uses file-backed password + university user.
    db_init = services["postgres-databases-init"]
    assert db_init["user"] == "999:999"
    assert db_init["environment"]["PGUSER"] == "university"
    assert "PGPASSWORD" not in db_init["environment"]
    assert db_init["environment"]["PGPASSWORD_FILE"] == "/run/secrets/postgres_password"
    assert _secret_names(db_init) == {"postgres_password"}
    assert "PGPASSWORD_FILE" in " ".join(db_init["command"])

    # INFRA-005: runtime Python services wait for PgBouncer readiness before starting.
    for service_name in ("backend", "notifications-worker", "outbox-worker"):
        depends_on = services[service_name]["depends_on"]
        assert depends_on["pgbouncer"]["condition"] == "service_healthy", service_name

    # INFRA-007: production backend healthcheck probes /health/ready (not /health/live).
    backend_hc = " ".join(services["backend"]["healthcheck"]["test"])
    assert "/health/ready" in backend_hc
    assert "/health/live" not in backend_hc


# The documented production command layers the Go overlay between the base and
# production files and the internal TLS overlay after them. The production overlay resets the names-only env_file
# allowlists, so each setting below must come from the overlay itself, either
# directly or through its *_FILE secret mount.
_DOCUMENTED_PRODUCTION_FILES = (
    "docker-compose.yml",
    "docker-compose.go.yml",
    "docker-compose.prod.yml",
    "docker-compose.prod-tls.yml",
)
_SETTINGS_DROPPED_WITH_ENV_FILE = (
    "CSRF_HMAC_SECRET",
    "MFA_EMAIL_OTP_HMAC_KEYS",
    "MFA_EMAIL_OTP_ACTIVE_HMAC_KEY_ID",
    "MFA_EMAIL_DELIVERY_KEKS",
    "MFA_EMAIL_DELIVERY_ACTIVE_KEK_ID",
    "MFA_TRUSTED_DEVICE_HMAC_KEYS",
    "MFA_TRUSTED_DEVICE_ACTIVE_HMAC_KEY_ID",
    "SMTP_HOST",
    "SMTP_PORT",
    "SMTP_SECURITY",
    "SMTP_USER",
    "SMTP_PASSWORD",
    "MAIL_FROM",
)
_SMTP_SETTINGS = frozenset(
    {
        "SMTP_HOST",
        "SMTP_PORT",
        "SMTP_SECURITY",
        "SMTP_USER",
        "SMTP_PASSWORD",
        "MAIL_FROM",
    }
)
# What each process reads: the API builds the CSRF middleware, issues email OTPs,
# signs trusted-device tokens and validates SMTP at startup; the outbox worker
# delivers MFA email with the delivery key ring only. The notification worker
# and migrations read none of these settings.
_REQUIRED_DROPPED_SETTINGS = {
    "backend": frozenset(_SETTINGS_DROPPED_WITH_ENV_FILE),
    "outbox-worker": _SMTP_SETTINGS | {"MFA_EMAIL_DELIVERY_KEKS"},
    "notifications-worker": frozenset(),
    "migrations": frozenset(),
}
_FILE_BACKED_DROPPED_SETTINGS = frozenset(
    {
        "CSRF_HMAC_SECRET",
        "MFA_EMAIL_OTP_HMAC_KEYS",
        "MFA_EMAIL_DELIVERY_KEKS",
        "MFA_TRUSTED_DEVICE_HMAC_KEYS",
        "SMTP_PASSWORD",
    }
)


def _dropped_setting_violations(model: dict[str, Any]) -> list[str]:
    violations: list[str] = []
    for service_name, required in _REQUIRED_DROPPED_SETTINGS.items():
        service = model["services"][service_name]
        environment = service.get("environment") or {}
        mounted = _secret_names(service)
        if service.get("env_file"):
            violations.append(f"{service_name}: inherits an env_file")
        for setting in _SETTINGS_DROPPED_WITH_ENV_FILE:
            file_variable = f"{setting}_FILE"
            secret_name = setting.lower()
            if setting not in required:
                if setting in environment or file_variable in environment:
                    violations.append(f"{service_name}: receives unused {setting}")
                continue
            if setting in _FILE_BACKED_DROPPED_SETTINGS:
                if setting in environment:
                    violations.append(f"{service_name}: {setting} is plaintext")
                if environment.get(file_variable) != f"/run/secrets/{secret_name}":
                    violations.append(f"{service_name}: {file_variable} is not mounted")
                if secret_name not in mounted:
                    violations.append(f"{service_name}: secret {secret_name} missing")
            elif str(environment.get(setting) or "").strip() == "":
                violations.append(f"{service_name}: {setting} is not provided")
    return violations


def _documented_production_model(
    tmp_path: Path,
) -> tuple[dict[str, Any], dict[str, str]]:
    overrides = _production_secret_source_overrides(tmp_path)
    model = _rendered(
        tmp_path,
        "prod-dropped-env-file-settings",
        *_DOCUMENTED_PRODUCTION_FILES,
        profiles=("prod",),
        environment_overrides=overrides,
    )
    return model, overrides


def test_production_stack_supplies_settings_the_env_file_reset_drops(
    tmp_path: Path,
) -> None:
    """CSRF, email OTP, trusted-device and SMTP settings survive the env_file reset."""
    model, overrides = _documented_production_model(tmp_path)

    assert _dropped_setting_violations(model) == []

    services = model["services"]
    backend_environment = services["backend"]["environment"]
    for key_id in (
        "MFA_EMAIL_OTP_ACTIVE_HMAC_KEY_ID",
        "MFA_EMAIL_DELIVERY_ACTIVE_KEK_ID",
        "MFA_TRUSTED_DEVICE_ACTIVE_HMAC_KEY_ID",
    ):
        assert backend_environment[key_id] == overrides[key_id]
        assert f"{key_id}_FILE" not in backend_environment
    for service_name in ("backend", "outbox-worker"):
        environment = services[service_name]["environment"]
        assert environment["SMTP_HOST"] == overrides["SMTP_HOST"]
        assert environment["SMTP_USER"] == overrides["SMTP_USER"]
        assert environment["MAIL_FROM"] == overrides["MAIL_FROM"]
        assert str(environment["SMTP_PORT"]) == "587"
        # Outside development the settings reject an unencrypted SMTP transport.
        assert environment["SMTP_SECURITY"] == "starttls"

    # The API startup check accepts the rendered SMTP endpoint.
    validate_api_smtp_configuration(
        environment="production",
        smtp_host=backend_environment["SMTP_HOST"],
        smtp_port=int(backend_environment["SMTP_PORT"]),
    )


def test_dropped_setting_checker_flags_a_production_api_without_csrf_key(
    tmp_path: Path,
) -> None:
    model, _ = _documented_production_model(tmp_path)
    broken = copy.deepcopy(model)
    del broken["services"]["backend"]["environment"]["CSRF_HMAC_SECRET_FILE"]
    broken["services"]["outbox-worker"]["environment"]["CSRF_HMAC_SECRET_FILE"] = (
        "/run/secrets/csrf_hmac_secret"
    )
    broken["services"]["notifications-worker"]["env_file"] = [
        "docker-compose.runtime-worker.allowlist"
    ]

    assert _dropped_setting_violations(broken) == [
        "backend: CSRF_HMAC_SECRET_FILE is not mounted",
        "outbox-worker: receives unused CSRF_HMAC_SECRET",
        "notifications-worker: inherits an env_file",
    ]
