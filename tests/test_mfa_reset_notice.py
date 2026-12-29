"""An administrator's reset of the second factor is told to the owner by mail."""

from __future__ import annotations

import argparse
import datetime as dt
import uuid
from types import SimpleNamespace, TracebackType
from unittest.mock import AsyncMock, MagicMock

import nats.errors
import pytest
from fastapi import Request
from sqlalchemy import update as sql_update
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.mfa.lifecycle import MfaResetStats
from app.core.localization import translate
from app.models import ActiveSession, Tenant, UserProfile
from app.repositories.unit_of_work import uow_from_session
from app.schemas.schemas import UserAdminUpdate
from app.services.user.profile_service import UserProfileService
from app.tasks import email as email_tasks
from app.utils import email as email_utils

_RU = (
    "Многофакторная аутентификация сброшена — Экосистема ГУУ",
    "Многофакторная аутентификация сброшена",
    "Администратор сбросил многофакторную аутентификацию вашей учетной записи: "
    "настроенные способы подтверждения удалены, а вы вышли из системы на всех "
    "устройствах.",
    "Если вы просили об этом, войдите и настройте защиту заново. Если нет, "
    "смените пароль и сообщите администратору.",
)
_EN = (
    "Multi-factor authentication was reset — GUU Ecosystem",
    "Multi-factor authentication was reset",
    "An administrator reset multi-factor authentication for your account: the "
    "verification methods you had set up were removed and you were signed out "
    "on all devices.",
    "If you asked for this, sign in and set it up again. If you did not expect "
    "it, change your password and tell an administrator.",
)


@pytest.fixture
def mail(monkeypatch: pytest.MonkeyPatch) -> AsyncMock:
    """The mail task's queueing call."""

    kick = AsyncMock()
    monkeypatch.setattr(email_tasks.send_mfa_reset_notice, "kick", kick)
    return kick


async def _account(
    db: AsyncSession,
    user_factory,
    *,
    language: str | None = None,
    full_name: str | None = "Ann Lee",
    **user_fields,
):
    user = await user_factory(**user_fields)
    profile = await db.get(UserProfile, user.id)
    if profile is None:
        db.add(UserProfile(user_id=user.id, full_name=full_name))
    else:
        profile.full_name = full_name
    if language is not None:
        now = dt.datetime.now(dt.UTC)
        db.add(
            ActiveSession(
                user_id=user.id,
                jti=str(uuid.uuid4()),
                accept_language=language,
                created_at=now,
                expires_at=now + dt.timedelta(hours=1),
            )
        )
    await db.commit()
    return user


@pytest.mark.parametrize(
    ("locale", "expected", "greeting"),
    [("ru", _RU, "Здравствуйте, Анна!"), ("en", _EN, "Hello, Анна!")],
)
def test_the_mail_says_what_happened_and_holds_no_link(
    locale: str, expected: tuple[str, str, str, str], greeting: str
) -> None:
    subject, heading, body, action = expected

    built_subject, plain, html = email_utils.build_mfa_reset_email_content(
        "Анна", locale=locale
    )

    assert built_subject == subject
    assert plain == f"{body}\n\n{action}"
    assert html == (
        '<div style="font-family:Onest,Arial,sans-serif">\n'
        f"  <h2>{heading}</h2>\n"
        f"  <p>{greeting}</p>\n"
        f"  <p>{body}</p>\n"
        f"  <p>{action}</p>\n"
        "</div>\n"
    )
    assert "http" not in plain + html
    assert "href" not in html


def test_the_mail_escapes_the_name_and_greets_without_one() -> None:
    _, _, named = email_utils.build_mfa_reset_email_content(
        "<a href=x>Ann</a>", locale="en"
    )
    _, _, unnamed = email_utils.build_mfa_reset_email_content(locale="en")

    assert "<p>Hello, &lt;a href=x&gt;Ann&lt;/a&gt;!</p>" in named
    assert "<a href" not in named
    assert "<p>Hello!</p>" in unnamed


def test_the_mail_without_a_locale_uses_the_default_one() -> None:
    assert email_utils.build_mfa_reset_email_content() == (
        email_utils.build_mfa_reset_email_content(locale="en")
    )


@pytest.fixture
def delivered(monkeypatch: pytest.MonkeyPatch) -> AsyncMock:
    """The SMTP handover of the mail worker."""

    deliver = AsyncMock()
    monkeypatch.setattr(email_tasks, "_deliver_email_message", deliver)
    return deliver


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("language", "written_in"),
    [("en", "en"), ("ru", "ru"), (None, "ru")],
    ids=["english", "russian", "unknown"],
)
async def test_the_worker_writes_in_the_owners_language(
    db_session, user_factory, delivered, language: str | None, written_in: str
) -> None:
    user = await _account(db_session, user_factory, language=language)
    # A reset ends every sign-in before the worker runs; the rows still count.
    await db_session.execute(
        sql_update(ActiveSession)
        .where(ActiveSession.user_id == user.id)
        .values(revoked_at=dt.datetime.now(dt.UTC))
    )
    await db_session.commit()

    await email_tasks.send_mfa_reset_notice(user.email, str(user.id))

    message = delivered.await_args.kwargs["message"]
    assert message["To"] == user.email
    assert message["Subject"] == translate("email.mfa_reset.subject", locale=written_in)
    assert "Ann Lee" in message.get_body(preferencelist=("html",)).get_content()


@pytest.mark.asyncio
async def test_the_worker_greets_an_owner_without_a_name(
    db_session, user_factory, delivered
) -> None:
    user = await _account(db_session, user_factory, language="en", full_name=None)

    await email_tasks.send_mfa_reset_notice(user.email, str(user.id))

    message = delivered.await_args.kwargs["message"]
    assert "<p>Hello!</p>" in message.get_body(preferencelist=("html",)).get_content()


@pytest.mark.asyncio
async def test_queueing_names_the_address_and_the_owner(mail) -> None:
    from app.services.mfa_reset_notice import queue_mfa_reset_notice

    user_id = uuid.uuid4()

    await queue_mfa_reset_notice(user_id=user_id, email="owner@example.test")

    mail.assert_awaited_once_with("owner@example.test", str(user_id))


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure",
    [OSError("down"), RuntimeError("down"), nats.errors.NoServersError()],
    ids=["network", "runtime", "broker"],
)
async def test_an_unreachable_queue_is_reported_and_not_raised(
    mail, monkeypatch, failure: Exception
) -> None:
    from app.services import mfa_reset_notice

    log = MagicMock()
    monkeypatch.setattr(mfa_reset_notice, "logger", log)
    mail.side_effect = failure
    user_id = uuid.uuid4()

    await mfa_reset_notice.queue_mfa_reset_notice(
        user_id=user_id, email="owner@example.test"
    )

    log.warning.assert_called_once_with(
        "mfa_reset_notice_not_queued",
        error_type=type(failure).__name__,
        user_id=str(user_id),
    )


@pytest.mark.asyncio
async def test_an_unexpected_queueing_error_is_not_swallowed(mail) -> None:
    from app.services.mfa_reset_notice import queue_mfa_reset_notice

    mail.side_effect = ValueError("programming error")

    with pytest.raises(ValueError, match="programming error"):
        await queue_mfa_reset_notice(user_id=uuid.uuid4(), email="owner@example.test")


async def _admin_update(db_session, user_id: uuid.UUID, update: UserAdminUpdate):
    service = UserProfileService(uow_from_session(db_session), MagicMock(), AsyncMock())
    request = Request(
        {
            "type": "http",
            "method": "PATCH",
            "path": f"/users/{user_id}",
            "query_string": b"",
            "headers": [],
        }
    )
    request.state.active_session = None
    return await service.admin_update_user(
        user_id, update, request, SimpleNamespace(id=uuid.uuid4(), role="admin")
    )


@pytest.mark.asyncio
async def test_an_admin_reset_mails_the_owner_once_after_the_commit(
    db_session, user_factory, mail, monkeypatch
) -> None:
    user = await _account(db_session, user_factory)
    steps: list[str] = []
    commit = db_session.commit

    async def _commit() -> None:
        await commit()
        steps.append("commit")

    async def _kick(*_args, **_kwargs) -> None:
        steps.append("mail")

    monkeypatch.setattr(db_session, "commit", _commit)
    mail.side_effect = _kick

    await _admin_update(db_session, user.id, UserAdminUpdate(reset_mfa=True))

    assert steps == ["commit", "mail"]
    mail.assert_awaited_once_with(user.email, str(user.id))


@pytest.mark.asyncio
async def test_an_admin_update_without_a_reset_sends_no_mail(
    db_session, user_factory, mail
) -> None:
    user = await _account(db_session, user_factory)

    await _admin_update(db_session, user.id, UserAdminUpdate(full_name="Ann Smith"))

    mail.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("failing", ["reset", "commit"])
async def test_an_admin_reset_that_fails_sends_no_mail(
    db_session, user_factory, mail, monkeypatch, failing: str
) -> None:
    from app.auth import mfa

    user = await _account(db_session, user_factory)
    refuse = AsyncMock(side_effect=RuntimeError("refused"))
    if failing == "reset":
        monkeypatch.setattr(mfa, "reset_user_mfa", refuse)
    else:
        monkeypatch.setattr(db_session, "commit", refuse)

    with pytest.raises(RuntimeError, match="refused"):
        await _admin_update(db_session, user.id, UserAdminUpdate(reset_mfa=True))

    mail.assert_not_awaited()


@pytest.mark.asyncio
async def test_an_admin_reset_stands_when_the_mail_cannot_be_queued(
    db_session, user_factory, mail
) -> None:
    user = await _account(db_session, user_factory, mfa_required=True)
    mail.side_effect = OSError("queue down")

    updated = await _admin_update(db_session, user.id, UserAdminUpdate(reset_mfa=True))

    assert updated.id == user.id
    await db_session.rollback()
    await db_session.refresh(user)
    assert user.mfa_required is False


class _SessionContext:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def __aenter__(self) -> AsyncSession:
        return self._session

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> bool:
        return False


async def _command_account(db_session, user_factory, monkeypatch, *, stats):
    """An account of one tenant, with the command running on the test session."""

    from app.management import reset_mfa

    tenant = Tenant(name="Campus", slug=f"campus-{uuid.uuid4().hex[:8]}")
    db_session.add(tenant)
    await db_session.flush()
    user = await _account(db_session, user_factory, language="ru", tenant_id=tenant.id)
    monkeypatch.setattr(reset_mfa, "async_session", lambda: _SessionContext(db_session))
    monkeypatch.setattr(reset_mfa, "create_notifications_for_users", AsyncMock())
    monkeypatch.setattr(reset_mfa.mfa, "publish_mfa_session_revocations", AsyncMock())
    monkeypatch.setattr(reset_mfa.mfa, "reset_user_mfa", AsyncMock(return_value=stats))
    return user


def _changed() -> MfaResetStats:
    return MfaResetStats(totp_deleted=1, fields_cleared=True, session_revocations=[])


@pytest.mark.asyncio
async def test_the_command_mails_the_owner_after_the_commit(
    db_session, user_factory, mail, monkeypatch
) -> None:
    from app.management import reset_mfa

    user = await _command_account(
        db_session, user_factory, monkeypatch, stats=_changed()
    )
    email, user_id = user.email, user.id
    steps: list[str] = []
    commit = db_session.commit

    async def _commit() -> None:
        await commit()
        steps.append("commit")

    async def _kick(*_args, **_kwargs) -> None:
        steps.append("mail")

    monkeypatch.setattr(db_session, "commit", _commit)
    mail.side_effect = _kick

    await reset_mfa._reset_user_mfa(user_id=user_id, email=None, notify=True)

    assert steps == ["commit", "mail"]
    mail.assert_awaited_once_with(email, str(user_id))


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("notify", "stats"),
    [(False, _changed()), (True, MfaResetStats(session_revocations=[]))],
    ids=["no-notify", "nothing-to-reset"],
)
async def test_the_command_sends_no_mail_when_it_notifies_nobody(
    db_session, user_factory, mail, monkeypatch, notify: bool, stats: MfaResetStats
) -> None:
    from app.management import reset_mfa

    user = await _command_account(db_session, user_factory, monkeypatch, stats=stats)

    await reset_mfa._reset_user_mfa(user_id=user.id, email=None, notify=notify)

    mail.assert_not_awaited()


@pytest.mark.asyncio
async def test_a_command_reset_that_fails_sends_no_mail(
    db_session, user_factory, mail, monkeypatch
) -> None:
    from app.management import reset_mfa

    user = await _command_account(
        db_session, user_factory, monkeypatch, stats=_changed()
    )
    monkeypatch.setattr(
        db_session, "commit", AsyncMock(side_effect=RuntimeError("refused"))
    )

    with pytest.raises(RuntimeError, match="refused"):
        await reset_mfa._reset_user_mfa(user_id=user.id, email=None, notify=True)

    mail.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", [None, ValueError("User not found")])
async def test_the_command_closes_the_queue_connection(
    monkeypatch, outcome: ValueError | None
) -> None:
    from app.core.nats_broker import broker
    from app.management import reset_mfa

    close = AsyncMock()
    monkeypatch.setattr(broker, "close", close)
    reset = AsyncMock(return_value=(SimpleNamespace(id=1), MfaResetStats()))
    if outcome is not None:
        reset.side_effect = outcome
    monkeypatch.setattr(reset_mfa, "_reset_user_mfa", reset)
    arguments = argparse.Namespace(email="owner@example.test")

    if outcome is None:
        await reset_mfa._async_main(arguments)
    else:
        with pytest.raises(ValueError, match="User not found"):
            await reset_mfa._async_main(arguments)

    close.assert_awaited_once_with()
