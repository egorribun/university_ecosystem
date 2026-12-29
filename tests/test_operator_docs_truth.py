"""Operator documents stay aligned with code, charts, Compose files, and scripts."""

from __future__ import annotations

import json
import re
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]


def _read(relative: str) -> str:
    return (ROOT / relative).read_text(encoding="utf-8")


def _collapse(text: str) -> str:
    return " ".join(text.split())


def _load_compose(relative: str) -> dict:
    raw = _read(relative).replace("!override", "").replace("!reset", "")
    return yaml.safe_load(raw)


def _markdown_section(relative: str, heading: str) -> str:
    lines = _read(relative).splitlines()
    start = next(index for index, line in enumerate(lines) if line.strip() == heading)
    level = len(lines[start]) - len(lines[start].lstrip("#"))
    body: list[str] = []
    for line in lines[start + 1 :]:
        if line.startswith("#"):
            current = len(line) - len(line.lstrip("#"))
            if current <= level:
                break
        body.append(line)
    return _collapse("\n".join(body))


def test_deploy_guides_match_jwt_key_startup_and_jwks_consumers() -> None:
    jwt_settings = _read("app/core/config/mixins/jwt_settings.py")
    health = _read("app/api/health.py")
    go_compose = _load_compose("docker-compose.go.yml")["services"]

    assert "Failed to load JWT_PRIVATE_KEY_PATH" in jwt_settings
    assert "JWT signing key unavailable" in health
    assert "503" in health
    assert "JWKS_ENDPOINT" in go_compose["gateway"]["environment"]
    assert "JWKS_URL" in go_compose["ws-hub"]["environment"]
    assert any(
        "jwt_rs256.pub.pem" in str(vol)
        for vol in go_compose["file-processor"].get("volumes", [])
    )
    assert not any(
        "jwt_rs256.pub.pem" in str(vol)
        for vol in go_compose["gateway"].get("volumes", [])
    )
    assert not any(
        "jwt_rs256.pub.pem" in str(vol)
        for vol in go_compose["ws-hub"].get("volumes", [])
    )

    for relative in ("docs/DEPLOY.md", "docs/DEPLOY.en.md"):
        text = _collapse(_read(relative))
        assert "not detected at startup" not in text, relative
        assert "every authenticated request then returns 500" not in text, relative
        assert "при старте не обнаруживается" not in text, relative
        assert "каждый аутентифицированный запрос тогда возвращает 500" not in text, (
            relative
        )
        assert "gateway, ws-hub, and file-processor read the matching" not in text, (
            relative
        )
        assert "gateway, ws-hub и file-processor читают парный" not in text, relative
        assert "/.well-known/jwks.json" in text, relative


def test_deploy_guides_keep_notifications_worker_note_in_matching_section() -> None:
    en_env = _markdown_section("docs/DEPLOY.en.md", "## Environment variables")
    en_worker = _markdown_section("docs/DEPLOY.en.md", "## Notifications worker")
    ru_worker = _markdown_section("docs/DEPLOY.md", "## Notifications worker")

    assert "notificationsWorker" not in en_env
    assert "notificationsWorker" in en_worker
    assert "notifications-database-url" in en_worker
    assert "notificationsWorker" in ru_worker
    assert "notifications-database-url" in ru_worker


def test_deploy_guides_match_web_vitals_vapid_staging_and_rate_limit_dbs() -> None:
    web_vitals = _read("frontend/src/app/webVitals.ts")
    logger = _read("frontend/src/app/logger.ts")
    schema = json.loads(_read("charts/university-ecosystem/values.schema.json"))
    validate = _read("charts/university-ecosystem/templates/validate-config.yaml")
    base_compose = _load_compose("docker-compose.yml")["services"]
    go_compose = _load_compose("docker-compose.go.yml")["services"]

    assert 'env.DEV || env.MODE === "test"' in web_vitals
    assert "logDebug" in web_vitals
    assert "import.meta.env.DEV" in logger
    assert schema["properties"]["webPush"]["properties"]["publicKey"]["pattern"] == (
        "^$|^B[A-Za-z0-9_-]{86}=?$"
    )
    assert (
        'if or (eq $environment "production") (eq $environment "staging")' in validate
    )
    assert "/1" in str(base_compose["backend"]["environment"]["RATE_LIMIT_STORAGE_URI"])
    assert "/3" in str(go_compose["gateway"]["environment"]["REDIS_URL"])

    for relative in ("docs/DEPLOY.md", "docs/DEPLOY.en.md"):
        text = _collapse(_read(relative))
        assert "metrics go to the console when no endpoint is set" not in text, relative
        assert "без эндпоинта метрики пишутся в консоль" not in text, relative
        assert "refuses anything but a whole public key" not in text, relative
        assert "отклоняет всё, кроме целого публичного ключа" not in text, relative
        assert re.search(
            r"In staging and production, set `applicationSecrets\.existingSecret`|В staging и production обязательно задайте `applicationSecrets\.existingSecret`",
            text,
        ), relative
        assert re.search(
            r"Staging and production rendering reject plaintext S3|Staging/production-render отклоняет plaintext S3",
            text,
        ), relative
        assert "RATE_LIMIT_STORAGE_URI" in text, relative
        assert "DB 1" in text, relative
        assert "DB 3" in text, relative
