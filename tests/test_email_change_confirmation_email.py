"""The email-change confirmation mail has its own template, not the reset one."""

from __future__ import annotations

import inspect
from typing import Any

import pytest

import app.tasks.email as email_tasks
from app.core.localization.dictionary import TRANSLATIONS
from app.utils import email as email_utils

_LINK = "https://portal.example.test/settings/email-confirm?token=abc-DEF_123"
_MAILED_LINK = "https://portal.example.test/settings/email-confirm#token=abc-DEF_123"
_EMAIL_CHANGE_KEYS = (
    "subject",
    "heading",
    "greeting",
    "instructions",
    "button",
    "ignore",
    "plain",
)


@pytest.mark.parametrize("key", _EMAIL_CHANGE_KEYS)
def test_every_email_change_text_exists_in_both_locales(key: str) -> None:
    entry = TRANSLATIONS[f"email.email_change.{key}"]
    assert entry["ru"].strip()
    assert entry["en"].strip()


@pytest.mark.parametrize(
    ("locale", "subject", "action", "reset_word"),
    [
        ("en", "Confirm your new email", "Confirm email", "reset"),
        ("ru", "Подтверждение нового email", "Подтвердить email", "Сброс"),
    ],
)
def test_content_asks_to_confirm_the_new_address(
    locale: str, subject: str, action: str, reset_word: str
) -> None:
    mail_subject, plain, html = email_utils.build_email_change_email_content(
        _LINK, "Ann <b>", locale=locale
    )

    assert subject in mail_subject
    assert action in html
    # The token travels in the fragment, which no server or proxy receives.
    assert _MAILED_LINK in plain
    assert f'href="{_MAILED_LINK}"' in html
    assert "?token=" not in plain + html
    assert str(email_utils.RESET_TOKEN_EXPIRY_MINUTES) in plain
    assert str(email_utils.RESET_TOKEN_EXPIRY_MINUTES) in html
    # The recipient's name is escaped, and nothing reads as a password reset.
    assert "Ann &lt;b&gt;" in html
    for text in (mail_subject, plain, html):
        assert reset_word.lower() not in text.lower()
        assert "password" not in text.lower()
        assert "парол" not in text.lower()


def test_content_without_a_name_has_no_name_suffix() -> None:
    _, _, html = email_utils.build_email_change_email_content(_LINK, locale="en")

    assert "Hello!" in html


def test_reset_content_is_unchanged() -> None:
    subject, plain, html = email_utils.build_reset_email_content(
        _LINK, "Ann", locale="en"
    )

    assert subject == "Password reset — GUU Ecosystem"
    assert "Reset password" in html
    assert plain.startswith("Password reset link: ")


def test_link_attribute_breakout_is_escaped_in_the_change_mail() -> None:
    hostile = 'https://x.test/"onmouseover="alert(1)'
    _, _, html = email_utils.build_email_change_email_content(hostile, locale="en")

    assert 'href="https://x.test/&quot;onmouseover=&quot;alert(1)"' in html


async def _deliver(
    monkeypatch: pytest.MonkeyPatch, **kwargs: Any
) -> tuple[str, dict[str, Any]]:
    captured: dict[str, Any] = {}

    async def capture(**delivery: Any) -> None:
        captured.update(delivery)

    monkeypatch.setattr(email_tasks, "_deliver_email_message", capture)
    outcome = await email_tasks._deliver_auth_email(
        "new@example.test", _LINK, "Ann", "en", False, **kwargs
    )
    return outcome, captured


@pytest.mark.asyncio
async def test_the_email_change_template_sends_the_confirmation_mail(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    outcome, delivery = await _deliver(monkeypatch, template="email_change")

    assert outcome == "sent"
    message = delivery["message"]
    assert message["Subject"] == "Confirm your new email — GUU Ecosystem"
    assert message["To"] == "new@example.test"
    assert _MAILED_LINK in message.get_body(preferencelist=("plain",)).get_content()
    assert delivery["fallback_event"] == "auth.email_change_email.fallback"
    assert delivery["insecure_event"] == "auth.email_change_email.insecure_smtp"
    assert delivery["error_event"] == "auth.email_change_email.error"
    assert delivery["fallback_fields"] == {"link": _LINK}


@pytest.mark.asyncio
async def test_the_default_template_is_still_the_password_reset_mail(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    outcome, delivery = await _deliver(monkeypatch)

    assert outcome == "sent"
    assert delivery["message"]["Subject"] == "Password reset — GUU Ecosystem"
    assert delivery["fallback_event"] == "password.reset_email.fallback"


@pytest.mark.asyncio
async def test_an_unknown_template_fails_instead_of_sending_a_reset_mail(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    outcome, delivery = await _deliver(monkeypatch, template="newsletter")

    assert outcome == "failed"
    assert delivery == {}


def test_the_task_accepts_the_template_as_a_keyword_with_a_reset_default() -> None:
    parameters = inspect.signature(email_tasks.send_auth_email).parameters

    assert parameters["template"].kind is inspect.Parameter.KEYWORD_ONLY
    assert parameters["template"].default == "reset"


@pytest.mark.asyncio
async def test_the_task_passes_its_template_to_delivery(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seen: list[tuple[Any, ...]] = []

    async def deliver(*args: Any) -> str:
        seen.append(args)
        return "sent"

    monkeypatch.setattr(email_tasks, "_deliver_auth_email", deliver)

    await email_tasks.send_auth_email(
        "new@example.test", _LINK, "Ann", "ru", template="email_change"
    )
    await email_tasks.send_auth_email("old@example.test", _LINK)

    assert seen == [
        ("new@example.test", _LINK, "Ann", "ru", False, "email_change"),
        ("old@example.test", _LINK, "", None, False, "reset"),
    ]
