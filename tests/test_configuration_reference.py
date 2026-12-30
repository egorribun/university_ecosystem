"""Regression checks for the operator-facing configuration reference."""

from __future__ import annotations

import re
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _env_assignments() -> dict[str, list[int]]:
    assignments: defaultdict[str, list[int]] = defaultdict(list)
    pattern = re.compile(r"^\s*([A-Z][A-Z0-9_]*)=")
    for line_number, line in enumerate(
        (ROOT / ".env.example").read_text(encoding="utf-8").splitlines(),
        start=1,
    ):
        match = pattern.match(line)
        if match:
            assignments[match.group(1)].append(line_number)
    return dict(assignments)


def test_env_example_has_no_duplicate_assignments() -> None:
    duplicate_assignments = {
        key: lines for key, lines in _env_assignments().items() if len(lines) > 1
    }

    assert duplicate_assignments == {}


def test_configuration_reference_tracks_runtime_defaults_and_security_semantics() -> (
    None
):
    document = (ROOT / "CONFIGURATION.md").read_text(encoding="utf-8")

    rows = {
        match.group(1): line
        for line in document.splitlines()
        if (match := re.search(r"\|\s*`([A-Z][A-Z0-9_]+)`\s*\|", line))
    }
    expected_rows = {
        "ALGORITHM": "| `RS256` |",
        "MFA_CHALLENGE_TTL_SECONDS": "| `600`",
        "RATE_LIMIT_DEFAULT": "| `200/minute`",
        "SPICEDB_PRESHARED_KEY": "| `development-preshared-key`",
        "OUTBOX_BATCH_SIZE": "| `20`",
        "OUTBOX_POLL_INTERVAL_SECONDS": "| `5.0`",
        "SMTP_SECURITY": "| `none`",
        "SMTP_STARTTLS": "| `false`",
        "MFA_EMAIL_OTP_HMAC_KEYS": "| Empty locally",
        "MFA_EMAIL_DELIVERY_KEKS": "| Empty locally",
        "MFA_TRUSTED_DEVICE_HMAC_KEYS": "| Empty locally",
        "REVOCATION_REDIS_URL": "| Required outside development",
        "RATE_LIMIT_STORAGE_URI": "| `memory://`",
    }
    for variable, expected in expected_rows.items():
        assert variable in rows
        assert expected in rows[variable]

    assert (
        "backend also accepts it as an alias for `SERVICE_VERSION`"
        in rows["APP_VERSION"]
    )
    assert "Empty (backend, same as `SERVICE_VERSION`)" in rows["APP_VERSION"]
    assert "not through `Settings`" in rows["NATS_TASK_MAX_DELIVERIES"]

    assert "`HS256`" in document
    assert "development/testing only" in document
    assert "`NOTIFY_PROVIDER`" not in document
    assert "`RETENTION_LOGS_DAYS`" not in document
    assert "`RETENTION_CHATS_DAYS`" not in document


def test_configuration_reference_uses_full_admin_dlq_path() -> None:
    document = (ROOT / "CONFIGURATION.md").read_text(encoding="utf-8")
    rows = {
        match.group(1): line
        for line in document.splitlines()
        if (match := re.search(r"\|\s*`([A-Z][A-Z0-9_]+)`\s*\|", line))
    }

    assert "/api/v1/admin/dlq" in rows["NATS_TASK_MAX_DELIVERIES"]
    assert re.search(r"(?<!/api/v1)/admin/dlq\b", document) is None


def test_local_example_marks_mfa_ttl_as_an_explicit_override() -> None:
    example = (ROOT / ".env.example").read_text(encoding="utf-8")

    assert "# Local profile override: runtime default is 600 seconds." in example
    assert "MFA_CHALLENGE_TTL_SECONDS=300" in example


def test_file_scanner_environment_example_matches_supported_settings() -> None:
    from app.core.config import Settings

    example = (ROOT / ".env.example").read_text(encoding="utf-8")
    assignments = _env_assignments()

    assert "EVENT_FILE_SCANNER_ENABLED" in assignments
    assert "EVENT_FILE_SCANNER_ALLOW_ON_UNAVAILABLE" not in example
    assert Settings.model_fields["event_file_scanner_enabled"].default is False
    assert "event_file_scanner_allow_on_unavailable" not in Settings.model_fields


def _table_defaults(document: str) -> dict[str, list[str]]:
    defaults: defaultdict[str, list[str]] = defaultdict(list)
    for line in document.splitlines():
        match = re.match(r"^\|\s*`([A-Z][A-Z0-9_]+)`\s*\|", line)
        if match:
            default_cell = line.rstrip().removesuffix("|").rsplit("|", 1)[-1].strip()
            defaults[match.group(1)].append(default_cell)
    return dict(defaults)


def test_env_example_omits_unconsumed_spicedb_settings() -> None:
    assignments = _env_assignments()

    assert not {
        "SPICEDB_HOST",
        "SPICEDB_PORT",
        "SPICEDB_PG_SSLMODE",
    }.intersection(assignments)


def test_configuration_reference_omits_dead_gin_mode() -> None:
    document = (ROOT / "CONFIGURATION.md").read_text(encoding="utf-8")

    assert "`GIN_MODE`" not in document


def test_required_variables_have_single_non_placeholder_rows() -> None:
    document = (ROOT / "CONFIGURATION.md").read_text(encoding="utf-8")
    all_defaults = _table_defaults(document)
    required_section = re.split(
        r"\n(?:---|## )",
        document.split("## 🔴 Required Variables\n", 1)[1],
        maxsplit=1,
    )[0]
    required_defaults = _table_defaults(required_section)

    assert required_defaults.get("ENVIRONMENT") == ["Required (no default)"]
    assert "`development`" not in all_defaults.get("ENVIRONMENT", [])

    for variable in (
        "ENVIRONMENT",
        "DATABASE_URL",
        "SECRET_KEY",
        "AUDIT_LOG_SECRET",
        "INTERNAL_HMAC_SECRET",
        "TOKEN_HMAC_SECRET",
    ):
        defaults = all_defaults.get(variable, [])
        assert len(defaults) == 1, f"{variable} rows: {defaults}"
        assert defaults[0] not in ("", "-"), f"{variable} has placeholder default"

    assert "### `app/core/config/integrations.py`" not in document


def test_configuration_reference_documents_fp_prefix_only_binding() -> None:
    document = (ROOT / "CONFIGURATION.md").read_text(encoding="utf-8")
    go_section = document.split(
        "### Go services (gateway, ws-hub, file-processor)\n", 1
    )[1]
    intro = " ".join(go_section.split("\n| Variable |", 1)[0].split())

    assert "bindConfigEnvironment" in intro
    assert "falls back to the" not in intro.lower()
    assert "bound unprefixed name" not in intro.lower()
    assert re.search(r"only\s+`?FP_`?-prefixed", intro, flags=re.IGNORECASE)
    assert re.search(r"\bunprefixed\b", intro, flags=re.IGNORECASE)
    assert re.search(
        r"\b(?:ignored?|does not read|never reads|not read)\b",
        intro,
        flags=re.IGNORECASE,
    )


def test_configuration_reference_documents_otel_insecure_and_ssr_proxy_vars() -> None:
    document = (ROOT / "CONFIGURATION.md").read_text(encoding="utf-8")
    all_defaults = _table_defaults(document)
    expected_vars = (
        "OTEL_EXPORTER_OTLP_INSECURE",
        "SSR_MTLS_ENABLED",
        "SSR_BACKEND_ORIGIN",
        "SSR_PROXY_LISTEN_ADDR",
        "SSR_SPIFFE_TRUST_DOMAIN",
        "SSR_SPIFFE_ID",
        "SSR_BACKEND_SPIFFE_ID",
    )

    for variable in expected_vars:
        defaults = all_defaults.get(variable, [])
        assert defaults, f"missing row for {variable}"
        assert all(value not in ("", "-") for value in defaults), (
            f"{variable} has placeholder default: {defaults}"
        )

    assert any(
        "`127.0.0.1:18000`" in value for value in all_defaults["SSR_PROXY_LISTEN_ADDR"]
    )


def test_env_example_omits_legacy_minio_keys_and_fixes_database_url_sync_comment() -> (
    None
):
    assignments = _env_assignments()
    assert "MINIO_ACCESS_KEY" not in assignments
    assert "MINIO_SECRET_KEY" not in assignments

    lines = (ROOT / ".env.example").read_text(encoding="utf-8").splitlines()
    target_indices = [
        index
        for index, line in enumerate(lines)
        if line.startswith("# DATABASE_URL_SYNC=")
    ]
    assert len(target_indices) == 1
    comment_lines: list[str] = []
    for line in reversed(lines[: target_indices[0]]):
        if not line.lstrip().startswith("#"):
            break
        comment_lines.append(line)
    comment_block = " ".join(reversed(comment_lines))

    assert "For migrations (uses psycopg sync driver, role ue_migrator):" not in (
        comment_block
    )
    assert re.search(r"\bMIGRATION_DATABASE_URL\b", comment_block)
    assert re.search(r"\bDATABASE_URL\b", comment_block)
    lowered = comment_block.lower()
    assert (
        "tests/chaos/test_resilience.py" in comment_block
        or "not for migrations" in lowered
        or "not used for migrations" in lowered
        or "not used by migrations" in lowered
        or "not used by alembic" in lowered
        or "does not use database_url_sync" in lowered
    )
