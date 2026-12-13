"""A JWT signing key that cannot be loaded keeps the instance out of rotation."""

from __future__ import annotations

import secrets
from typing import Any
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from app.api import health
from app.auth import security
from app.core.config.mixins.jwt_settings import JwtSettingsMixin


def _jwt_config(environment: str, key_path: str) -> Any:
    return type(
        "JwtReadinessConfig",
        (JwtSettingsMixin,),
        {
            "jwt_signing_keys": "",
            "jwt_active_kid": None,
            "algorithm": "RS256",
            "jwt_private_key_path": key_path,
            "secret_key": secrets.token_urlsafe(48),
            "environment": environment,
        },
    )()


def test_signing_key_is_available_when_the_key_file_loads(tmp_path) -> None:
    key_file = tmp_path / "jwt.pem"
    key_file.write_text("pem material", encoding="utf-8")

    with patch.object(security, "settings", _jwt_config("production", str(key_file))):
        assert security.jwt_signing_key_available() is True


def test_signing_key_is_unavailable_when_the_key_file_is_missing(tmp_path) -> None:
    config = _jwt_config("production", str(tmp_path / "missing.pem"))

    with patch.object(security, "settings", config):
        assert security.jwt_signing_key_available() is False


def test_signing_key_is_unavailable_when_the_active_kid_is_unknown(tmp_path) -> None:
    config = _jwt_config("production", str(tmp_path / "missing.pem"))
    config.jwt_signing_keys = f"primary:{secrets.token_urlsafe(32)}"
    config.jwt_active_kid = "rotated"

    with patch.object(security, "settings", config):
        assert security.jwt_signing_key_available() is False


def test_development_falls_back_to_the_local_secret(tmp_path) -> None:
    config = _jwt_config("development", str(tmp_path / "missing.pem"))

    with patch.object(security, "settings", config):
        assert security.jwt_signing_key_available() is True


@pytest.mark.asyncio
async def test_readiness_is_503_while_liveness_stays_up(monkeypatch) -> None:
    wait_db = AsyncMock()
    monkeypatch.setattr(health, "wait_db", wait_db)
    monkeypatch.setattr(health, "jwt_signing_key_available", lambda: False)
    health.reset_shutdown_flag()
    app = FastAPI()
    app.include_router(health.router)

    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        live = await client.get("/health/live")
        ready = await client.get("/health/ready")
        legacy_ready = await client.get("/ready")

    assert live.status_code == 200
    assert ready.status_code == 503
    assert ready.json()["detail"] == "JWT signing key unavailable"
    assert legacy_ready.status_code == 503
    wait_db.assert_not_awaited()


@pytest.mark.asyncio
async def test_readiness_checks_the_database_once_the_key_is_available(
    monkeypatch,
) -> None:
    wait_db = AsyncMock()
    monkeypatch.setattr(health, "wait_db", wait_db)
    monkeypatch.setattr(health, "jwt_signing_key_available", lambda: True)
    health.reset_shutdown_flag()

    assert await health.ready() == {"status": "ready"}
    wait_db.assert_awaited_once()
