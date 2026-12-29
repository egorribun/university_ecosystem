"""Tests for pagination offset bounds on the admin audit endpoint."""

from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
from dishka import AsyncContainer, Provider, Scope, make_async_container, provide
from dishka.integrations.fastapi import setup_dishka
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from app.api.admin.audit import router as audit_router
from app.api.deps import get_current_admin_user_from_dishka
from app.core.protocols import AsyncDatabaseSession
from app.services.audit_service import SecureAuditService


class _AuditTestProvider(Provider):
    scope = Scope.REQUEST

    def __init__(
        self,
        db: AsyncDatabaseSession,
        secure_audit: SecureAuditService,
    ) -> None:
        super().__init__()
        self._db = db
        self._secure_audit = secure_audit

    @provide
    def db(self) -> AsyncDatabaseSession:
        return self._db

    @provide
    def secure_audit(self) -> SecureAuditService:
        return self._secure_audit


def _build_app(db: MagicMock) -> tuple[FastAPI, AsyncContainer]:
    app = FastAPI()
    app.include_router(audit_router, prefix="/api/v1/admin")

    async def _admin_user() -> Any:
        return MagicMock()

    app.dependency_overrides[get_current_admin_user_from_dishka] = _admin_user
    container = make_async_container(_AuditTestProvider(db, MagicMock()))
    setup_dishka(container, app)
    return app, container


def _empty_audit_db() -> MagicMock:
    total_result = MagicMock()
    total_result.scalar_one.return_value = 0
    db = MagicMock()
    db.execute = AsyncMock(side_effect=[[], total_result])
    return db


@pytest.mark.parametrize("offset", [9_223_372_036_854_775_808, 100_001])
@pytest.mark.asyncio
async def test_list_audit_logs_rejects_offset_above_limit(offset: int) -> None:
    db = _empty_audit_db()
    app, container = _build_app(db)
    try:
        async with AsyncClient(
            transport=ASGITransport(app=app),
            base_url="http://testserver",
        ) as client:
            response = await client.get(
                "/api/v1/admin/audit",
                params={"offset": offset},
            )
    finally:
        await container.close()

    assert response.status_code == 422
    db.execute.assert_not_awaited()


@pytest.mark.asyncio
async def test_list_audit_logs_accepts_maximum_offset() -> None:
    db = _empty_audit_db()
    app, container = _build_app(db)
    try:
        async with AsyncClient(
            transport=ASGITransport(app=app),
            base_url="http://testserver",
        ) as client:
            response = await client.get(
                "/api/v1/admin/audit",
                params={"offset": 100_000},
            )
    finally:
        await container.close()

    assert response.status_code == 200
    assert response.json() == {"items": [], "total": 0}
    assert db.execute.await_count == 2
