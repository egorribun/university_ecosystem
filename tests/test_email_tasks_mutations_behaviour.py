"""Behaviour tests for email task language fallback, tenant scope, and errors."""

from __future__ import annotations

import logging
from types import TracebackType
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.core import config as app_config
from app.core import database as app_database
from app.core.localization import translate
from app.core.tenant import bypass_rls_ctx, tenant_id_ctx
from app.services import recipient_language as recipient_language_service
from app.tasks import email as email_tasks
from app.utils import email as email_utils


class _SessionContext:
    """Async context manager that lends an existing session without closing it."""

    def __init__(self, session: Any) -> None:
        self._session = session

    async def __aenter__(self) -> Any:
        return self._session

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> bool:
        return False


@pytest.mark.asyncio
async def test_lockout_alert_falls_back_to_russian_without_language_lookup_for_unknown_address(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    deliver = AsyncMock()
    account_languages_spy = AsyncMock(return_value={})
    monkeypatch.setattr(email_tasks, "_deliver_email_message", deliver)
    monkeypatch.setattr(
        app_database, "async_session", lambda: _SessionContext(db_session)
    )
    monkeypatch.setattr(
        recipient_language_service, "account_languages", account_languages_spy
    )

    await email_tasks.send_lockout_alert(
        "missing@example.com", full_name="Alex", locale="en"
    )

    account_languages_spy.assert_not_awaited()
    deliver.assert_awaited_once()
    message = deliver.await_args.kwargs["message"]
    assert message["To"] == "missing@example.com"
    assert message["Subject"] == translate("email.lockout.subject", locale="ru")
    assert message["Subject"] != translate("email.lockout.subject", locale="en")
    plain = message.get_body(preferencelist=("plain",)).get_content()
    html = message.get_body(preferencelist=("html",)).get_content()
    assert translate("email.lockout.plain", locale="ru") in plain
    assert translate("email.lockout.body", locale="ru") in html
    assert translate("email.lockout.body", locale="en") not in html
    assert "Alex" in html


@pytest.mark.asyncio
async def test_lockout_alert_falls_back_to_russian_and_logs_on_os_error(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    recipient = "missing@example.com"
    deliver = AsyncMock()
    log_spy = MagicMock(wraps=email_utils._log_event)
    monkeypatch.setattr(email_tasks, "_deliver_email_message", deliver)
    monkeypatch.setattr(email_utils, "_log_event", log_spy)
    monkeypatch.setattr(
        app_database, "async_session", lambda: _SessionContext(db_session)
    )
    monkeypatch.setattr(
        db_session, "scalar", AsyncMock(side_effect=OSError("socket dropped"))
    )
    caplog.set_level(logging.WARNING)

    await email_tasks.send_lockout_alert(recipient, full_name="Alex", locale="en")

    deliver.assert_awaited_once()
    message = deliver.await_args.kwargs["message"]
    assert message["To"] == recipient
    assert message["Subject"] == translate("email.lockout.subject", locale="ru")
    assert message["Subject"] != translate("email.lockout.subject", locale="en")
    plain = message.get_body(preferencelist=("plain",)).get_content()
    html = message.get_body(preferencelist=("html",)).get_content()
    assert translate("email.lockout.plain", locale="ru") in plain
    assert translate("email.lockout.body", locale="ru") in html
    assert translate("email.lockout.body", locale="en") not in html
    log_spy.assert_called_once_with(
        logging.WARNING,
        "auth.lockout_email.language_unknown",
        extra={"error_type": "OSError"},
    )
    warnings = [
        record
        for record in caplog.records
        if record.getMessage() == "auth.lockout_email.language_unknown"
    ]
    assert len(warnings) == 1
    assert warnings[0].levelno == logging.WARNING
    assert warnings[0].error_type == "OSError"
    assert recipient not in caplog.text
    assert recipient not in repr(warnings[0].__dict__)


@pytest.mark.asyncio
async def test_email_tasks_lookup_inside_maintenance_tenant_scope(
    db_session: AsyncSession,
    user_factory: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await user_factory(notification_language="en")
    await db_session.flush()
    deliver = AsyncMock()
    monkeypatch.setattr(email_tasks, "_deliver_email_message", deliver)
    monkeypatch.setattr(app_config.settings, "mvp_tenant_id", None)

    observed_sessions: list[tuple[str, bool]] = []
    observed_scalars: list[tuple[str, bool]] = []
    current_label = ""
    real_scalar = db_session.scalar

    def open_session() -> _SessionContext:
        observed_sessions.append((current_label, bypass_rls_ctx.get()))
        return _SessionContext(db_session)

    async def spy_scalar(*args: Any, **kwargs: Any) -> Any:
        observed_scalars.append((current_label, bypass_rls_ctx.get()))
        return await real_scalar(*args, **kwargs)

    monkeypatch.setattr(app_database, "async_session", open_session)
    monkeypatch.setattr(db_session, "scalar", spy_scalar)

    tenant_token = tenant_id_ctx.set("")
    bypass_token = bypass_rls_ctx.set(False)
    try:
        current_label = "lockout"
        await email_tasks.send_lockout_alert(user.email, full_name="Alex")
        assert bypass_rls_ctx.get() is False

        current_label = "mfa_reset"
        await email_tasks.send_mfa_reset_notice(user.email, str(user.id))
        assert bypass_rls_ctx.get() is False
    finally:
        bypass_rls_ctx.reset(bypass_token)
        tenant_id_ctx.reset(tenant_token)

    assert deliver.await_count == 2
    assert observed_sessions == [("lockout", True), ("mfa_reset", True)]
    assert observed_scalars == [("lockout", True), ("mfa_reset", True)]
