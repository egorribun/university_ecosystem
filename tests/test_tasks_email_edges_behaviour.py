"""Boundary tests for email delivery defaults, outcomes, and owner languages."""

from __future__ import annotations

import logging
import secrets
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from email.message import EmailMessage
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import aiosmtplib
import pytest
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.core.db.base import Base
from app.models import ActiveSession, Group, Tenant, User, UserProfile
from app.tasks import email as email_tasks

_LOCKOUT_SUBJECT_RU = "Неудачные попытки входа — Экосистема ГУУ"
_LOCKOUT_SUBJECT_EN = "Failed sign-in attempts — GUU Ecosystem"
_MFA_RESET_SUBJECT_RU = "Многофакторная аутентификация сброшена — Экосистема ГУУ"
_DEFAULT_FROM = "no-reply@example.com"


class _FakeSmtpClient:
    def __init__(self, failure: Exception | None = None) -> None:
        self.sent: list[EmailMessage] = []
        self._failure = failure
        self.transport: SimpleNamespace | None = SimpleNamespace(abort=MagicMock())
        self.close = MagicMock()

    async def connect(self) -> None:
        return None

    async def login(self, _user: str, _password: str) -> None:
        return None

    async def send_message(self, message: EmailMessage) -> None:
        if self._failure is not None:
            raise self._failure
        self.sent.append(message)


def _configure_smtp(
    monkeypatch: pytest.MonkeyPatch,
    *,
    mail_from: str = "",
    failure: Exception | None = None,
) -> _FakeSmtpClient:
    settings = SimpleNamespace(
        smtp_host="smtp.example.test",
        smtp_port=587,
        smtp_user="",
        smtp_password=secrets.token_urlsafe(24),
        smtp_security="starttls",
        smtp_starttls=False,
        mail_from=mail_from,
        is_development=False,
        environment="production",
        mvp_tenant_id=None,
    )
    client = _FakeSmtpClient(failure=failure)
    monkeypatch.setattr("app.core.config.settings", settings)
    monkeypatch.setattr(email_tasks.aiosmtplib, "SMTP", MagicMock(return_value=client))
    return client


async def _run_lockout_alert(
    to_email: str, full_name: str = "", locale: str | None = None
) -> None:
    fn = getattr(
        email_tasks.send_lockout_alert, "__wrapped__", email_tasks.send_lockout_alert
    )
    await fn(to_email, full_name, locale)


async def _run_mfa_reset_notice(to_email: str, user_id: str) -> None:
    fn = getattr(
        email_tasks.send_mfa_reset_notice,
        "__wrapped__",
        email_tasks.send_mfa_reset_notice,
    )
    await fn(to_email, user_id)


@asynccontextmanager
async def _sqlite_sessions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> AsyncIterator[async_sessionmaker[AsyncSession]]:
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'mail.db'}")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(
                lambda sync_conn: Base.metadata.create_all(
                    sync_conn,
                    tables=[
                        Tenant.__table__,
                        Group.__table__,
                        User.__table__,
                        UserProfile.__table__,
                        ActiveSession.__table__,
                    ],
                )
            )
        session_factory = async_sessionmaker(engine, expire_on_commit=False)
        monkeypatch.setattr("app.core.database.async_session", session_factory)
        yield session_factory
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_default_from_header_and_sent_outcome(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = _configure_smtp(monkeypatch, mail_from="")

    outcome = await email_tasks._deliver_notice(
        "alice@example.test",
        ("Notice subject", "Notice plain", "<p>Notice html</p>"),
        "auth.lockout_email",
    )

    assert outcome == "sent"
    assert len(client.sent) == 1
    assert client.sent[0]["From"] == _DEFAULT_FROM
    assert client.sent[0]["To"] == "alice@example.test"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure",
    [OSError("network down"), aiosmtplib.SMTPException("relay refused")],
    ids=["os-error", "smtp-error"],
)
async def test_smtp_failure_returns_failed_and_raises_delivery_error(
    monkeypatch: pytest.MonkeyPatch,
    failure: Exception,
) -> None:
    _configure_smtp(monkeypatch, mail_from="", failure=failure)
    monkeypatch.setattr(
        email_tasks, "_language_of_address", AsyncMock(return_value="ru")
    )
    monkeypatch.setattr(
        email_tasks, "_account_owner", AsyncMock(return_value=("Ann Lee", "ru"))
    )

    outcome = await email_tasks._deliver_notice(
        "alice@example.test",
        ("Notice subject", "Notice plain", "<p>Notice html</p>"),
        "auth.lockout_email",
    )
    assert outcome == "failed"

    with pytest.raises(email_tasks.EmailDeliveryError):
        await _run_lockout_alert("alice@example.test", "Alice")

    with pytest.raises(email_tasks.EmailDeliveryError):
        await _run_mfa_reset_notice(
            "alice@example.test", "00000000-0000-0000-0000-000000000001"
        )


@pytest.mark.asyncio
async def test_mfa_reset_notice_defaults_missing_owner_language_to_russian(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _configure_smtp(monkeypatch, mail_from="")

    async with _sqlite_sessions(tmp_path, monkeypatch) as session_factory:
        async with session_factory() as session:
            user = User(
                email="ann.lee@example.test",
                hashed_password="!",
                notification_language=None,
            )
            session.add(user)
            await session.flush()
            session.add(UserProfile(user_id=user.id, full_name="Ann Lee"))
            user_id = str(user.id)
            user_email = user.email
            await session.commit()

        assert await email_tasks._account_owner(user_id) == ("Ann Lee", "ru")

        await _run_mfa_reset_notice(user_email, user_id)

    assert len(client.sent) == 1
    message = client.sent[0]
    assert message["From"] == _DEFAULT_FROM
    assert message["To"] == "ann.lee@example.test"
    assert message["Subject"] == _MFA_RESET_SUBJECT_RU
    html_part = message.get_body(preferencelist=("html",))
    assert html_part is not None
    assert "Ann Lee" in html_part.get_content()


@pytest.mark.asyncio
async def test_lockout_language_lookup_matches_case_insensitively_and_defaults_to_ru(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _configure_smtp(monkeypatch, mail_from="")

    async with _sqlite_sessions(tmp_path, monkeypatch) as session_factory:
        async with session_factory() as session:
            session.add_all(
                [
                    User(
                        email="Alice.Student@Example.Test",
                        hashed_password="!",
                        notification_language="en",
                    ),
                    User(
                        email="bob.student@example.test",
                        hashed_password="!",
                        notification_language="en",
                    ),
                    User(
                        email="carol.student@example.test",
                        hashed_password="!",
                        notification_language=None,
                    ),
                ]
            )
            await session.commit()

        assert (
            await email_tasks._language_of_address("alice.student@example.test") == "en"
        )
        assert (
            await email_tasks._language_of_address("BOB.STUDENT@EXAMPLE.TEST") == "en"
        )
        assert await email_tasks._language_of_address("missing@example.test") == "ru"
        assert (
            await email_tasks._language_of_address("carol.student@example.test") == "ru"
        )

        # The account's language wins over the ignored legacy locale argument.
        await _run_lockout_alert("alice.student@example.test", "Alice", "ru")
        await _run_lockout_alert("BOB.STUDENT@EXAMPLE.TEST", "Bob", "ru")
        await _run_lockout_alert("carol.student@example.test", "Carol", "en")
        await _run_lockout_alert("missing@example.test", "Unknown", "en")

    assert [(msg["From"], msg["To"], msg["Subject"]) for msg in client.sent] == [
        (_DEFAULT_FROM, "alice.student@example.test", _LOCKOUT_SUBJECT_EN),
        (_DEFAULT_FROM, "BOB.STUDENT@EXAMPLE.TEST", _LOCKOUT_SUBJECT_EN),
        (_DEFAULT_FROM, "carol.student@example.test", _LOCKOUT_SUBJECT_RU),
        (_DEFAULT_FROM, "missing@example.test", _LOCKOUT_SUBJECT_RU),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("failure", "error_name"),
    [
        (OperationalError("SELECT 1", {}, Exception("db down")), "OperationalError"),
        (OSError("connection lost"), "OSError"),
    ],
    ids=["sqlalchemy-error", "os-error"],
)
async def test_lockout_language_lookup_error_defaults_to_ru_and_warns(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    failure: Exception,
    error_name: str,
) -> None:
    client = _configure_smtp(monkeypatch, mail_from="")

    @asynccontextmanager
    async def _failing_session() -> AsyncIterator[SimpleNamespace]:
        yield SimpleNamespace(scalar=AsyncMock(side_effect=failure))

    monkeypatch.setattr("app.core.database.async_session", _failing_session)

    with caplog.at_level(logging.WARNING):
        language = await email_tasks._language_of_address("alice@example.test")
        await _run_lockout_alert("alice@example.test", "Alice", "en")

    assert language == "ru"
    warnings = [
        record
        for record in caplog.records
        if record.getMessage() == "auth.lockout_email.language_unknown"
    ]
    assert len(warnings) == 2
    assert all(record.levelno == logging.WARNING for record in warnings)
    assert all(getattr(record, "error_type", None) == error_name for record in warnings)

    assert len(client.sent) == 1
    assert client.sent[0]["From"] == _DEFAULT_FROM
    assert client.sent[0]["Subject"] == _LOCKOUT_SUBJECT_RU
