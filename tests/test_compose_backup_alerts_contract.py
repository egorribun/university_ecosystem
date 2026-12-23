"""E-mail alerting for the Compose backups (docker-compose.backup-alerts.yml)."""

from __future__ import annotations

import asyncio
import os
import re
import shutil
import uuid
from pathlib import Path
from typing import Any

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
OBSERVABILITY = ROOT / "infrastructure" / "observability"
ALERT_DIR = OBSERVABILITY / "grafana" / "backup-alerts"
OVERLAY = ROOT / "docker-compose.backup-alerts.yml"


def _compose(path: Path) -> dict[str, Any]:
    # Compose's `!reset` and `!override` tags have no PyYAML meaning; drop them.
    text = path.read_text(encoding="utf-8")
    loaded: dict[str, Any] = yaml.safe_load(
        text.replace("!override", "").replace("!reset", "")
    )
    return loaded


def _provisioning(name: str) -> dict[str, Any]:
    loaded: dict[str, Any] = yaml.safe_load(
        (ALERT_DIR / name).read_text(encoding="utf-8")
    )
    return loaded


def _rule() -> dict[str, Any]:
    (group,) = _provisioning("rules.yaml")["groups"]
    (rule,) = group["rules"]
    loaded: dict[str, Any] = rule
    return loaded


def _seconds(duration: str) -> int:
    match = re.fullmatch(r"(\d+)([smh])", duration)
    assert match is not None, duration
    return int(match[1]) * {"s": 1, "m": 60, "h": 3600}[match[2]]


# ------------------------------------------------------------------- overlay


def test_overlay_only_adds_the_mail_to_grafana_and_is_off_by_default() -> None:
    services = _compose(OVERLAY)["services"]
    assert set(services) == {"grafana"}
    grafana = services["grafana"]
    # No new network: the Grafana of the observability stack already has egress.
    assert set(grafana) == {
        "entrypoint",
        "environment",
        "volumes",
        "secrets",
        "security_opt",
        "cap_drop",
    }
    assert grafana["entrypoint"] == ["/bin/sh", "/backup-alerts/start.sh"]
    assert grafana["environment"]["BACKUP_ALERT_EMAIL"] == "${BACKUP_ALERT_EMAIL:-}"
    assert grafana["environment"]["BACKUP_ALERT_REPEAT_INTERVAL"] == (
        "${BACKUP_ALERT_REPEAT_INTERVAL:-12h}"
    )
    assert grafana["volumes"] == [
        "./infrastructure/observability/grafana/backup-alerts:/backup-alerts:ro"
    ]


def test_grafana_holding_the_password_is_hardened_like_the_backend() -> None:
    production = _compose(ROOT / "docker-compose.prod.yml")["services"]
    grafana = _compose(OVERLAY)["services"]["grafana"]
    for name in ("security_opt", "cap_drop"):
        assert grafana[name] == production["backend"][name], name
        assert grafana[name] == production["outbox-worker"][name], name


def test_overlay_reuses_the_mail_settings_and_secret_of_the_application() -> None:
    production = _compose(ROOT / "docker-compose.prod.yml")
    backend = production["services"]["backend"]["environment"]
    grafana = _compose(OVERLAY)["services"]["grafana"]
    for name in (
        "SMTP_HOST",
        "SMTP_PORT",
        "SMTP_SECURITY",
        "SMTP_USER",
        "MAIL_FROM",
        "SMTP_PASSWORD_FILE",
    ):
        assert grafana["environment"][name] == backend[name], name
    assert grafana["secrets"] == ["smtp_password"]
    assert "smtp_password" in production["secrets"]
    # The password reaches Grafana as a file only, never as a rendered value.
    assert not [
        name
        for name in grafana["environment"]
        if "PASSWORD" in name and name != "SMTP_PASSWORD_FILE"
    ]


# --------------------------------------------------------------- provisioning


def test_the_mail_goes_to_the_configured_address_with_repeat_and_resolved() -> None:
    (contact,) = _provisioning("rules.yaml")["contactPoints"]
    (receiver,) = contact["receivers"]
    assert receiver["type"] == "email"
    assert receiver["disableResolveMessage"] is False
    assert receiver["settings"]["addresses"] == "$BACKUP_ALERT_EMAIL"
    routing = _rule()["notification_settings"]
    assert routing["receiver"] == contact["name"]
    assert routing["repeat_interval"] == "$BACKUP_ALERT_REPEAT_INTERVAL"


def test_the_rule_covers_every_backup_alert_and_a_silent_agent() -> None:
    rule = _rule()
    query = rule["data"][0]
    datasources = yaml.safe_load(
        (OBSERVABILITY / "grafana/provisioning/datasources/datasources.yaml").read_text(
            encoding="utf-8"
        )
    )["datasources"]
    assert query["datasourceUid"] in {source["uid"] for source in datasources}
    expression = " ".join(query["model"]["expr"].split())

    (selector,) = re.findall(r'ALERTS\{alertname=~"([^"]+)"', expression)
    (group,) = yaml.safe_load(
        (OBSERVABILITY / "alerts/backup.yaml").read_text(encoding="utf-8")
    )["groups"]
    alerts = [entry for entry in group["rules"] if "alert" in entry]
    assert alerts
    assert all(re.fullmatch(selector, entry["alert"]) for entry in alerts)

    # A backup-agent that never ran, or is gone, has no series at all.
    assert "or absent_over_time(ue_backup_max_age_seconds[30m])" in expression
    assert "ue_backup_max_age_seconds" in (ROOT / "scripts/backup_agent.py").read_text(
        encoding="utf-8"
    )
    # The window bridges every restart and the wait for a missing agent, so one
    # incident is not reported as resolved and then as new again.
    (window,) = re.findall(r'alertstate="firing"\}\[(\w+)\]', expression)
    assert _seconds(window) > max(_seconds(entry["for"]) for entry in alerts)
    # An unreachable Prometheus leaves the backups unwatched.
    assert rule["execErrState"] == "Alerting"
    assert rule["noDataState"] == "OK"


def test_an_empty_address_removes_exactly_what_an_address_provisions() -> None:
    enabled = _provisioning("rules.yaml")
    disabled = _provisioning("disabled.yaml")
    assert set(disabled) == {"apiVersion", "deleteRules", "deleteContactPoints"}
    assert [entry["uid"] for entry in disabled["deleteRules"]] == [
        rule["uid"] for group in enabled["groups"] for rule in group["rules"]
    ]
    assert [entry["uid"] for entry in disabled["deleteContactPoints"]] == [
        receiver["uid"]
        for contact in enabled["contactPoints"]
        for receiver in contact["receivers"]
    ]


# --------------------------------------------------------------- start script


async def _execute(*command: str, env: dict[str, str]) -> tuple[int, str, str]:
    process = await asyncio.create_subprocess_exec(
        *command,
        env=env,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    # The timeout bounds a broken fixture; the script itself returns at once.
    stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=60)
    assert process.returncode is not None
    return process.returncode, stdout.decode(), stderr.decode()


def _start(
    tmp_path: Path, settings: dict[str, str], *, stored: str | None = "unused"
) -> tuple[tuple[int, str, str], Path, Path]:
    """Run start.sh with a stand-in for Grafana that records its environment."""
    git_sh = Path("C:/Program Files/Git/bin/sh.exe")
    shell = str(git_sh) if os.name == "nt" and git_sh.is_file() else shutil.which("sh")
    assert shell is not None, "POSIX shell is required for the start script"
    (tmp_path / "alerting").mkdir()
    record = tmp_path / "grafana-environment"
    grafana = tmp_path / "grafana"
    grafana.write_text(
        '#!/bin/sh\nenv > "$RECORD"\nprintf \'%s\\n\' "$@"\n',
        encoding="utf-8",
        newline="\n",
    )
    grafana.chmod(0o700)
    secret = tmp_path / "smtp_password"
    if stored is not None:
        secret.write_text(f"{stored}\n", encoding="utf-8", newline="\n")
    environment = {
        "PATH": os.environ["PATH"],
        "BACKUP_ALERT_SOURCE": ALERT_DIR.as_posix(),
        "GF_PATHS_PROVISIONING": tmp_path.as_posix(),
        "GRAFANA_RUN": grafana.as_posix(),
        "RECORD": record.as_posix(),
        "SMTP_PASSWORD_FILE": secret.as_posix(),
        **settings,
    }
    if "SYSTEMROOT" in os.environ:
        environment["SYSTEMROOT"] = os.environ["SYSTEMROOT"]
    script = (ALERT_DIR / "start.sh").as_posix()
    result = asyncio.run(_execute(shell, script, "--flag", env=environment))
    return result, record, tmp_path / "alerting" / "backup-alerts.yaml"


def _environment(record: Path) -> dict[str, str]:
    return dict(
        line.split("=", 1)
        for line in record.read_text(encoding="utf-8").splitlines()
        if "=" in line
    )


SETTINGS = {
    "BACKUP_ALERT_EMAIL": "ops@example.org",
    "SMTP_HOST": "smtp.example.org",
    "SMTP_PORT": "587",
    "SMTP_SECURITY": "starttls",
    "SMTP_USER": "mailer",
    "MAIL_FROM": "University <no-reply@example.org>",
    "BACKUP_ALERT_REPEAT_INTERVAL": "12h",
}


def test_an_empty_address_starts_grafana_without_mail(tmp_path: Path) -> None:
    (code, stdout, stderr), record, provisioned = _start(
        tmp_path, {**SETTINGS, "BACKUP_ALERT_EMAIL": ""}, stored=None
    )
    assert code == 0, stderr
    assert stdout.split() == ["--flag"]
    assert provisioned.read_bytes() == (ALERT_DIR / "disabled.yaml").read_bytes()
    assert not [name for name in _environment(record) if name.startswith("GF_SMTP")]


def test_an_address_provisions_the_mail_without_exposing_the_password(
    tmp_path: Path,
) -> None:
    sentinel = uuid.uuid4().hex
    (code, stdout, stderr), record, provisioned = _start(
        tmp_path, SETTINGS, stored=sentinel
    )
    assert code == 0, stderr
    assert provisioned.read_bytes() == (ALERT_DIR / "rules.yaml").read_bytes()
    environment = _environment(record)
    assert environment["GF_SMTP_ENABLED"] == "true"
    assert environment["GF_SMTP_HOST"] == "smtp.example.org:587"
    assert environment["GF_SMTP_STARTTLS_POLICY"] == "MandatoryStartTLS"
    assert environment["GF_SMTP_FROM_ADDRESS"] == "no-reply@example.org"
    assert environment["GF_SMTP_USER"] == "mailer"
    # Grafana reads the file itself.
    assert environment["GF_SMTP_PASSWORD"].startswith("$__file{")
    assert environment["GF_SMTP_PASSWORD"].endswith("/smtp_password}")
    assert sentinel not in record.read_text(encoding="utf-8")
    assert sentinel not in stdout + stderr
    assert "GF_SMTP_SKIP_VERIFY" not in environment


@pytest.mark.parametrize("interval", ["30s", "90m", "1h30m", "1d", "1w"])
def test_a_repeat_interval_grafana_accepts_starts(
    tmp_path: Path, interval: str
) -> None:
    changes = {"BACKUP_ALERT_REPEAT_INTERVAL": interval}
    (code, _, stderr), _, provisioned = _start(tmp_path, {**SETTINGS, **changes})
    assert code == 0, stderr
    assert provisioned.read_bytes() == (ALERT_DIR / "rules.yaml").read_bytes()


def test_a_sender_without_a_display_name_is_kept(tmp_path: Path) -> None:
    changes = {"MAIL_FROM": "no-reply@example.org"}
    (code, _, stderr), record, _ = _start(tmp_path, {**SETTINGS, **changes})
    assert code == 0, stderr
    assert _environment(record)["GF_SMTP_FROM_ADDRESS"] == "no-reply@example.org"


@pytest.mark.parametrize(
    ("changes", "policy"),
    [
        ({"SMTP_SECURITY": "SSL", "SMTP_PORT": "465"}, "NoStartTLS"),
        ({"SMTP_SECURITY": "none", "SMTP_PORT": "25"}, "NoStartTLS"),
        ({"SMTP_SECURITY": ""}, "MandatoryStartTLS"),
        (
            {"BACKUP_ALERT_EMAIL": "ops@example.org;a.b@example.org,c@host"},
            "MandatoryStartTLS",
        ),
    ],
)
def test_the_application_tls_mode_is_kept(
    tmp_path: Path, changes: dict[str, str], policy: str
) -> None:
    (code, _, stderr), record, _ = _start(tmp_path, {**SETTINGS, **changes})
    assert code == 0, stderr
    assert _environment(record)["GF_SMTP_STARTTLS_POLICY"] == policy


@pytest.mark.parametrize(
    ("changes", "stored", "message"),
    [
        ({"BACKUP_ALERT_EMAIL": "ops"}, "x", "BACKUP_ALERT_EMAIL"),
        ({"BACKUP_ALERT_EMAIL": "ops@"}, "x", "BACKUP_ALERT_EMAIL"),
        ({"BACKUP_ALERT_EMAIL": "a@b@c"}, "x", "BACKUP_ALERT_EMAIL"),
        ({"BACKUP_ALERT_EMAIL": "Ops <ops@example.org>"}, "x", "BACKUP_ALERT_EMAIL"),
        ({"BACKUP_ALERT_EMAIL": "ops@exa\tmple.org"}, "x", "BACKUP_ALERT_EMAIL"),
        ({"BACKUP_ALERT_EMAIL": "ops@example.org\n"}, "x", "BACKUP_ALERT_EMAIL"),
        *[
            (
                {"BACKUP_ALERT_REPEAT_INTERVAL": value},
                "x",
                "BACKUP_ALERT_REPEAT_INTERVAL",
            )
            for value in ("", "12", "0h", "1.5h", "30m1h", "12h\n1h", "daily")
        ],
        ({"SMTP_HOST": ""}, "x", "SMTP_HOST"),
        ({"MAIL_FROM": ""}, "x", "MAIL_FROM"),
        ({"SMTP_SECURITY": "tls"}, "x", "SMTP_SECURITY"),
        # Implicit TLS is only spoken on port 465.
        ({"SMTP_SECURITY": "ssl"}, "x", "SMTP_PORT=465"),
        ({}, None, "UID 472"),
    ],
)
def test_a_setting_that_cannot_work_stops_the_start(
    tmp_path: Path, changes: dict[str, str], stored: str | None, message: str
) -> None:
    (code, _, stderr), record, provisioned = _start(
        tmp_path, {**SETTINGS, **changes}, stored=stored
    )
    assert code != 0
    assert message in stderr
    assert not record.exists()
    assert not provisioned.exists()
