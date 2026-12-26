"""Full coverage tests for app/utils/email.py.

Targets UNCOVERED branches not already addressed by:
  - tests/test_email_utils.py
  - tests/test_utils_email.py
  - tests/test_email_utilities.py

Specific coverage targets:
  - _log_event: disabled-logger fallback path
  - build_reset_email_content / build_lockout_email_content: HTML structure,
    locale, name-suffix logic, XSS-link safety, UTF-8 content
  - send_reset_email / send_lockout_email: smtp_starttls=True legacy fallback,
    lockout OSError catch, lockout STARTTLS with authenticated user in dev mode
"""

from __future__ import annotations

import logging
import smtplib
from contextlib import contextmanager
from email.message import EmailMessage
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

import app.utils.email as email_module
from app.utils.email import (
    RESET_TOKEN_EXPIRY_MINUTES,
    _log_event,
    _redact_sensitive_query,
    build_lockout_email_content,
    build_reset_email_content,
    send_lockout_email,
    send_reset_email,
)

# ---------------------------------------------------------------------------
# _log_event — disabled-logger fallback path
# ---------------------------------------------------------------------------


def test_log_event_uses_root_logger_when_module_logger_disabled(caplog):
    """When the module logger is disabled, _log_event routes to root logger."""
    import app.utils.email as email_mod

    original_disabled = email_mod.logger.disabled
    try:
        email_mod.logger.disabled = True
        with caplog.at_level(logging.WARNING, logger=""):
            _log_event(logging.WARNING, "test.disabled.logger.path")
        # ``LogRecord.message`` is a formatter-populated convenience field,
        # not part of the stdlib record contract.  ``getMessage()`` is stable
        # regardless of whether another handler formatted the record first.
        assert any(
            "test.disabled.logger.path" in r.getMessage() for r in caplog.records
        )
    finally:
        email_mod.logger.disabled = original_disabled


def test_log_event_uses_module_logger_when_enabled(caplog):
    """When module logger is active, _log_event uses it directly."""
    import app.utils.email as email_mod

    original_disabled = email_mod.logger.disabled
    try:
        email_mod.logger.disabled = False
        with caplog.at_level(logging.WARNING, logger="app.utils.email"):
            _log_event(logging.WARNING, "test.module.logger.path")
        assert any("test.module.logger.path" in r.getMessage() for r in caplog.records)
    finally:
        email_mod.logger.disabled = original_disabled


def test_log_event_preserves_redacted_payload_and_logging_contract(monkeypatch):
    """The stdlib bridge keeps the event name, redacts fields, and preserves context."""
    import app.utils.email as email_mod

    module_logger = MagicMock()
    module_logger.disabled = False
    get_logger = MagicMock(return_value=module_logger)
    monkeypatch.setattr(email_mod, "logger", module_logger)
    monkeypatch.setattr(email_mod, "is_logger_enabled", lambda *_args: True)
    real_logging = email_mod.logging

    class LoggingProxy:
        def getLogger(self, name=None):
            return get_logger(name)

        def __getattr__(self, name):
            return getattr(real_logging, name)

    monkeypatch.setattr(email_mod, "logging", LoggingProxy())

    redactor = MagicMock()

    def redact(_logger, _method_name, event):
        return {**event, "email": "[REDACTED]"}

    redactor.side_effect = redact
    monkeypatch.setattr(email_mod, "_redact_pii", redactor)

    error = ValueError("boom")
    extra = {"request_id": "req-42", "email": "student@example.org"}
    _log_event(
        logging.ERROR,
        "email.delivery.failed",
        extra=extra,
        exc_info=error,
    )

    get_logger.assert_called_once_with(email_mod.__name__)
    redactor.assert_called_once()
    assert redactor.call_args.args[0] is module_logger
    assert redactor.call_args.args[1] == "log"
    assert redactor.call_args.args[2]["event"] == "email.delivery.failed"
    assert redactor.call_args.args[2]["email"] == "student@example.org"
    assert extra == {"request_id": "req-42", "email": "student@example.org"}
    module_logger.log.assert_called_once_with(
        logging.ERROR,
        "email.delivery.failed",
        extra={"request_id": "req-42", "email": "[REDACTED]"},
        exc_info=error,
        stacklevel=3,
    )


def test_log_event_routing_handles_disabled_and_missing_flags(monkeypatch):
    """Disabled or partially compatible loggers fall back to the root logger."""
    import app.utils.email as email_mod

    root_logger = MagicMock()
    module_logger = SimpleNamespace(disabled=True, log=MagicMock())

    def get_logger(name=None):
        return module_logger if name == email_mod.__name__ else root_logger

    monkeypatch.setattr(email_mod, "logger", module_logger)
    monkeypatch.setattr(email_mod, "is_logger_enabled", lambda *_args: True)
    real_logging = email_mod.logging

    class LoggingProxy:
        def getLogger(self, name=None):
            return get_logger(name)

        def __getattr__(self, name):
            return getattr(real_logging, name)

    monkeypatch.setattr(email_mod, "logging", LoggingProxy())
    monkeypatch.setattr(
        email_mod,
        "_redact_pii",
        lambda _logger, _method_name, event: dict(event),
    )

    _log_event(logging.WARNING, "disabled.logger")

    root_logger.log.assert_called_once()
    module_logger.log.assert_not_called()

    # A logger supplied by an integration may not expose ``disabled`` at all;
    # the documented default is enabled (False), so it should use the module
    # target rather than unexpectedly dropping into the root logger.
    missing_flag_logger = SimpleNamespace(log=MagicMock())
    monkeypatch.setattr(email_mod, "logger", missing_flag_logger)
    monkeypatch.setattr(
        email_mod,
        "logging",
        LoggingProxy(),
    )

    # The proxy's module logger now returns the logger without a ``disabled``
    # attribute, while unrelated pytest logging continues to use the stdlib.
    monkeypatch.setattr(
        email_mod.logging,
        "getLogger",
        lambda name=None: missing_flag_logger
        if name == email_mod.__name__
        else root_logger,
    )

    _log_event(logging.INFO, "missing.disabled.flag")

    missing_flag_logger.log.assert_called_once()


# ---------------------------------------------------------------------------
# build_reset_email_content — structural and content checks
# ---------------------------------------------------------------------------


def test_build_reset_email_content_html_structure():
    """HTML output must contain required structural tags."""
    link = "https://example.com/reset?token=xyz"
    _, _, html = build_reset_email_content(link, "Alice")

    assert "<div" in html
    assert "<h2>" in html
    assert "<p>" in html
    assert f'href="{link}"' in html


def test_build_reset_email_content_expiry_in_plain():
    """Plain text must reference the token expiry minutes."""
    link = "https://example.com/reset?token=xyz"
    _, plain, _ = build_reset_email_content(link)
    assert str(RESET_TOKEN_EXPIRY_MINUTES) in plain


def test_build_reset_email_content_name_suffix_with_name():
    """When full_name is provided, the greeting contains it."""
    link = "https://example.com/reset"
    _, _, html = build_reset_email_content(link, "Ivan Petrov")
    assert "Ivan Petrov" in html


def test_build_reset_email_content_name_suffix_empty():
    """When full_name is empty, HTML is still produced correctly."""
    link = "https://example.com/reset"
    _, _, html = build_reset_email_content(link, "")
    assert "<h2>" in html


def test_build_reset_email_content_locale_ru():
    """Russian locale produces non-empty strings without crashing."""
    subject, plain, html = build_reset_email_content(
        "https://example.com/reset", "Test", locale="ru"
    )
    assert isinstance(subject, str) and len(subject) > 0
    assert isinstance(plain, str) and len(plain) > 0
    assert isinstance(html, str) and len(html) > 0


def test_build_reset_email_content_link_verbatim():
    """The link URL must appear verbatim in the HTML (no double-encoding)."""
    link = "https://example.com/reset?token=abc123&locale=en"
    _, _, html = build_reset_email_content(link)
    assert link in html


def test_build_reset_email_content_utf8_in_name():
    """Names with non-ASCII characters are handled without encoding errors."""
    link = "https://example.com/reset"
    name = "Zoë 李"
    subject, plain, html = build_reset_email_content(link, name)
    assert name in html
    html_bytes = html.encode("utf-8")
    assert name.encode("utf-8") in html_bytes
    assert html_bytes.decode("utf-8") == html
    assert plain.encode("utf-8").decode("utf-8") == plain
    assert subject.encode("utf-8").decode("utf-8") == subject


# ---------------------------------------------------------------------------
# build_lockout_email_content — structural checks
# ---------------------------------------------------------------------------


def test_build_lockout_email_content_html_structure():
    """HTML output must have standard div/h2/p structure."""
    _, _, html = build_lockout_email_content("Bob")
    assert "<div" in html
    assert "<h2>" in html
    assert "<p>" in html


def test_build_lockout_email_content_locale_ru():
    """Russian locale variant is produced without error."""
    subject, plain, html = build_lockout_email_content("Anna", locale="ru")
    assert isinstance(subject, str) and len(subject) > 0
    assert isinstance(plain, str) and len(plain) > 0
    assert isinstance(html, str) and len(html) > 0


def test_build_lockout_email_content_name_suffix_empty():
    """Empty name produces valid output."""
    subject, _plain, html = build_lockout_email_content("")
    assert isinstance(subject, str)
    assert isinstance(html, str)


def test_build_lockout_email_content_utf8_name():
    """Non-ASCII names encode cleanly."""
    name = "İpek Şahin"
    subject, plain, html = build_lockout_email_content(name)
    assert name in html
    html_bytes = html.encode("utf-8")
    assert name.encode("utf-8") in html_bytes
    assert html_bytes.decode("utf-8") == html
    assert plain.encode("utf-8").decode("utf-8") == plain
    assert subject.encode("utf-8").decode("utf-8") == subject


# ---------------------------------------------------------------------------
# _redact_sensitive_query — edge cases not covered by existing tests
# ---------------------------------------------------------------------------


def test_redact_preserves_fragment():
    """URL fragments (#) are preserved after redaction."""
    url = "https://example.com/reset?token=secret#section1"
    result = _redact_sensitive_query(url)
    assert "secret" not in result
    assert "section1" in result


def test_redact_blank_token_value():
    """A token with an empty value still produces a token= key."""
    url = "https://example.com/reset?token="
    result = _redact_sensitive_query(url)
    assert "token=" in result


def test_redact_case_insensitive_key():
    """Token key comparison is case-insensitive (key.lower())."""
    url = "https://example.com/reset?TOKEN=secret123"
    result = _redact_sensitive_query(url)
    assert "secret123" not in result


def test_redact_empty_url_returns_string():
    """Empty string input produces a string output (no exception)."""
    result = _redact_sensitive_query("")
    assert isinstance(result, str)


# ---------------------------------------------------------------------------
# send_reset_email — smtp_starttls=True legacy resolution path
# ---------------------------------------------------------------------------


@patch("app.utils.email.settings")
@patch("app.utils.email.smtplib.SMTP")
@patch("app.utils.email.ssl.create_default_context")
def test_send_reset_email_starttls_via_smtp_starttls_bool(
    mock_ssl, mock_smtp_cls, mock_settings
):
    """When smtp_security is empty but smtp_starttls=True, uses STARTTLS path."""
    mock_settings.smtp_host = "smtp.example.com"
    mock_settings.smtp_port = 587
    mock_settings.smtp_user = ""
    mock_settings.smtp_password = ""
    mock_settings.mail_from = "no-reply@example.com"
    mock_settings.smtp_security = ""  # empty — resolved from smtp_starttls
    mock_settings.smtp_starttls = True
    mock_settings.is_development = False

    mock_smtp = MagicMock()
    mock_smtp_cls.return_value.__enter__ = MagicMock(return_value=mock_smtp)
    mock_smtp_cls.return_value.__exit__ = MagicMock(return_value=False)

    send_reset_email("user@example.com", "https://example.com/reset")

    mock_smtp.starttls.assert_called_once()
    mock_smtp.send_message.assert_called_once()


@patch("app.utils.email.settings")
@patch("app.utils.email.smtplib.SMTP")
@patch("app.utils.email.ssl.create_default_context")
def test_send_reset_email_plain_smtp_when_smtp_starttls_false(
    mock_ssl, mock_smtp_cls, mock_settings
):
    """When smtp_security is empty and smtp_starttls=False, uses plain SMTP."""
    mock_settings.smtp_host = "mail.example.com"
    mock_settings.smtp_port = 25
    mock_settings.smtp_user = ""
    mock_settings.smtp_password = ""
    mock_settings.mail_from = "no-reply@example.com"
    mock_settings.smtp_security = ""  # empty → "none"
    mock_settings.smtp_starttls = False
    mock_settings.is_development = False

    mock_smtp = MagicMock()
    mock_smtp_cls.return_value.__enter__ = MagicMock(return_value=mock_smtp)
    mock_smtp_cls.return_value.__exit__ = MagicMock(return_value=False)

    send_reset_email("user@example.com", "https://example.com/reset")

    mock_smtp.starttls.assert_not_called()
    mock_smtp.send_message.assert_called_once()


# ---------------------------------------------------------------------------
# send_reset_email — EmailMessage header correctness
# ---------------------------------------------------------------------------


@patch("app.utils.email.settings")
@patch("app.utils.email.smtplib.SMTP")
@patch("app.utils.email.ssl.create_default_context")
def test_send_reset_email_message_headers(mock_ssl, mock_smtp_cls, mock_settings):
    """Verify Subject, From and To headers are correctly set on the sent message."""
    mock_settings.smtp_host = "mail.example.com"
    mock_settings.smtp_port = 25
    mock_settings.smtp_user = ""
    mock_settings.smtp_password = ""
    mock_settings.mail_from = "noreply@university.edu"
    mock_settings.smtp_security = "none"
    mock_settings.smtp_starttls = False
    mock_settings.is_development = False

    captured: list[EmailMessage] = []
    mock_smtp = MagicMock()

    def capture_send(msg):
        captured.append(msg)

    mock_smtp.send_message.side_effect = capture_send
    mock_smtp_cls.return_value.__enter__ = MagicMock(return_value=mock_smtp)
    mock_smtp_cls.return_value.__exit__ = MagicMock(return_value=False)

    send_reset_email("student@uni.edu", "https://example.com/reset", "Jane")

    assert len(captured) == 1
    msg = captured[0]
    assert msg["To"] == "student@uni.edu"
    assert msg["From"] == "noreply@university.edu"
    assert isinstance(msg["Subject"], str) and len(msg["Subject"]) > 0


# ---------------------------------------------------------------------------
# send_lockout_email — uncovered exception and auth paths
# ---------------------------------------------------------------------------


@patch("app.utils.email.settings")
@patch("app.utils.email.smtplib.SMTP")
@patch("app.utils.email.ssl.create_default_context")
def test_send_lockout_email_catches_os_error(
    mock_ssl, mock_smtp_cls, mock_settings, caplog
):
    """OSError during lockout email SMTP connection is caught and logged."""
    mock_settings.smtp_host = "mail.example.com"
    mock_settings.smtp_port = 25
    mock_settings.smtp_user = ""
    mock_settings.smtp_password = ""
    mock_settings.mail_from = "no-reply@example.com"
    mock_settings.smtp_security = "none"
    mock_settings.smtp_starttls = False
    mock_settings.is_development = False

    mock_smtp_cls.side_effect = OSError("connection refused")

    with caplog.at_level(logging.ERROR, logger=""):
        send_lockout_email("user@example.com", "Bob")

    assert any("auth.lockout_email.error" in r.msg for r in caplog.records)


@patch("app.utils.email.settings")
@patch("app.utils.email.smtplib.SMTP")
@patch("app.utils.email.ssl.create_default_context")
def test_send_lockout_email_starttls_with_user_dev(
    mock_ssl, mock_smtp_cls, mock_settings
):
    """Lockout email over STARTTLS with user credentials in dev mode calls login."""
    mock_settings.smtp_host = "smtp.example.com"
    mock_settings.smtp_port = 587
    mock_settings.smtp_user = "devuser"
    mock_settings.smtp_password = "devpass"  # pragma: allowlist secret
    mock_settings.mail_from = "no-reply@example.com"
    mock_settings.smtp_security = "starttls"
    mock_settings.smtp_starttls = False
    mock_settings.is_development = True

    mock_smtp = MagicMock()
    mock_smtp_cls.return_value.__enter__ = MagicMock(return_value=mock_smtp)
    mock_smtp_cls.return_value.__exit__ = MagicMock(return_value=False)

    send_lockout_email("user@example.com", "Carol")

    mock_smtp.starttls.assert_called_once()
    mock_smtp.login.assert_called_once_with("devuser", "devpass")
    mock_smtp.send_message.assert_called_once()


@patch("app.utils.email.settings")
@patch("app.utils.email.smtplib.SMTP_SSL")
@patch("app.utils.email.ssl.create_default_context")
def test_send_lockout_email_ssl_catches_smtp_exception(
    mock_ssl, mock_smtp_ssl_cls, mock_settings, caplog
):
    """SMTPException during SSL lockout email is caught and logged."""
    mock_settings.smtp_host = "smtp.example.com"
    mock_settings.smtp_port = 465
    mock_settings.smtp_user = ""
    mock_settings.smtp_password = ""
    mock_settings.mail_from = "no-reply@example.com"
    mock_settings.smtp_security = "ssl"
    mock_settings.smtp_starttls = False
    mock_settings.is_development = False

    mock_smtp_ssl_cls.side_effect = smtplib.SMTPException("auth failed")

    with caplog.at_level(logging.ERROR, logger=""):
        send_lockout_email("user@example.com", "Dave")

    assert any("auth.lockout_email.error" in r.msg for r in caplog.records)


@patch("app.utils.email.settings")
@patch("app.utils.email.smtplib.SMTP")
@patch("app.utils.email.ssl.create_default_context")
def test_send_lockout_email_starttls_via_smtp_starttls_bool(
    mock_ssl, mock_smtp_cls, mock_settings
):
    """Lockout email resolves STARTTLS path from smtp_starttls=True flag."""
    mock_settings.smtp_host = "smtp.example.com"
    mock_settings.smtp_port = 587
    mock_settings.smtp_user = ""
    mock_settings.smtp_password = ""
    mock_settings.mail_from = "no-reply@example.com"
    mock_settings.smtp_security = ""  # empty — resolved from smtp_starttls
    mock_settings.smtp_starttls = True
    mock_settings.is_development = False

    mock_smtp = MagicMock()
    mock_smtp_cls.return_value.__enter__ = MagicMock(return_value=mock_smtp)
    mock_smtp_cls.return_value.__exit__ = MagicMock(return_value=False)

    send_lockout_email("user@example.com")

    mock_smtp.starttls.assert_called_once()
    mock_smtp.send_message.assert_called_once()


# ---------------------------------------------------------------------------
# send_lockout_email — message header correctness
# ---------------------------------------------------------------------------


@patch("app.utils.email.settings")
@patch("app.utils.email.smtplib.SMTP")
@patch("app.utils.email.ssl.create_default_context")
def test_send_lockout_email_message_headers(mock_ssl, mock_smtp_cls, mock_settings):
    """Verify Subject, From and To are correctly set on lockout email."""
    mock_settings.smtp_host = "mail.example.com"
    mock_settings.smtp_port = 25
    mock_settings.smtp_user = ""
    mock_settings.smtp_password = ""
    mock_settings.mail_from = "security@university.edu"
    mock_settings.smtp_security = "none"
    mock_settings.smtp_starttls = False
    mock_settings.is_development = False

    captured: list[EmailMessage] = []
    mock_smtp = MagicMock()

    def capture_send(msg):
        captured.append(msg)

    mock_smtp.send_message.side_effect = capture_send
    mock_smtp_cls.return_value.__enter__ = MagicMock(return_value=mock_smtp)
    mock_smtp_cls.return_value.__exit__ = MagicMock(return_value=False)

    send_lockout_email("locked@uni.edu", "Eve")

    assert len(captured) == 1
    msg = captured[0]
    assert msg["To"] == "locked@uni.edu"
    assert msg["From"] == "security@university.edu"
    assert isinstance(msg["Subject"], str) and len(msg["Subject"]) > 0


# ---------------------------------------------------------------------------
# Transport error — link redaction in error log
# ---------------------------------------------------------------------------


@patch("app.utils.email.settings")
@patch("app.utils.email.smtplib.SMTP_SSL")
@patch("app.utils.email.ssl.create_default_context")
def test_send_reset_email_error_redacts_token_in_log(
    mock_ssl, mock_smtp_ssl_cls, mock_settings, caplog
):
    """On SMTP error, the raw token must not appear in the log output."""
    mock_settings.smtp_host = "smtp.example.com"
    mock_settings.smtp_port = 465
    mock_settings.smtp_user = ""
    mock_settings.smtp_password = ""
    mock_settings.mail_from = "no-reply@example.com"
    mock_settings.smtp_security = "ssl"
    mock_settings.smtp_starttls = False
    mock_settings.is_development = False

    mock_smtp_ssl_cls.side_effect = OSError("network unreachable")
    secret_token = "supersecrettoken99"  # pragma: allowlist secret

    with caplog.at_level(logging.ERROR, logger=""):
        send_reset_email(
            "user@example.com",
            f"https://example.com/reset?token={secret_token}",
        )

    error_records = [r for r in caplog.records if "reset_email.error" in r.msg]
    assert len(error_records) > 0

    all_log_text = " ".join(
        str(getattr(r, "link", "")) + r.getMessage() for r in caplog.records
    )
    assert secret_token not in all_log_text


# Exact behaviour of the three mail builders and senders.


def _marked_translate(key: str, *, locale: str, **values: object) -> str:
    rest = ",".join(f"{name}={value}" for name, value in sorted(values.items()))
    return f"{key}|{locale}|{rest}"


_BUTTON_STYLE = (
    "display:inline-block;padding:10px 16px;background:#1d5fff;"
    "color:#fff;border-radius:8px;text-decoration:none"
)


@pytest.mark.parametrize("locale", ["en", "ru"])
@pytest.mark.parametrize(("name", "suffix"), [("", ""), ("A <b>", ", A &lt;b&gt;")])
@pytest.mark.parametrize(
    ("builder", "prefix", "link", "mailed"),
    [
        (
            email_module.build_reset_email_content,
            "email.reset",
            "https://app.test/reset#token=synthetic",
            "https://app.test/reset#token=synthetic",
        ),
        (
            email_module.build_email_change_email_content,
            "email.email_change",
            "https://app.test/change?token=synthetic",
            "https://app.test/change#token=synthetic",
        ),
    ],
)
def test_link_mail_is_built_from_the_catalogue_in_the_requested_locale(
    builder, prefix: str, link: str, mailed: str, name: str, suffix: str, locale: str
) -> None:
    arguments = (link, name) if name else (link,)
    with patch.object(email_module, "translate", _marked_translate):
        subject, plain, html = builder(*arguments, locale=locale)

    assert subject == f"{prefix}.subject|{locale}|"
    assert plain == f"{prefix}.plain|{locale}|link={mailed},minutes=45"
    assert html == (
        '<div style="font-family:Onest,Arial,sans-serif">\n'
        f"  <h2>{prefix}.heading|{locale}|</h2>\n"
        f"  <p>{prefix}.greeting|{locale}|name={suffix}</p>\n"
        f"  <p>{prefix}.instructions|{locale}|minutes=45</p>\n"
        f'  <p><a href="{mailed}" style="{_BUTTON_STYLE}">'
        f"{prefix}.button|{locale}|</a></p>\n"
        f"  <p>{prefix}.ignore|{locale}|</p>\n"
        "</div>\n"
    )


def test_a_link_cannot_break_out_of_the_button_attribute() -> None:
    with patch.object(email_module, "translate", _marked_translate):
        _subject, _plain, html = email_module.build_reset_email_content(
            "https://app.test/?a=\"'<x>&b=1", locale="en"
        )

    assert 'href="https://app.test/?a=&quot;&#x27;&lt;x&gt;&b=1"' in html


@pytest.mark.parametrize("locale", ["en", "ru"])
@pytest.mark.parametrize(("name", "suffix"), [("", ""), ("A <b>", ", A &lt;b&gt;")])
def test_lockout_mail_is_built_from_the_catalogue_in_the_requested_locale(
    name: str, suffix: str, locale: str
) -> None:
    arguments = (name,) if name else ()
    with patch.object(email_module, "translate", _marked_translate):
        subject, plain, html = email_module.build_lockout_email_content(
            *arguments, locale=locale
        )

    assert subject == f"email.lockout.subject|{locale}|"
    assert plain == f"email.lockout.plain|{locale}|"
    assert html == (
        '<div style="font-family:Onest,Arial,sans-serif">\n'
        f"  <h2>email.lockout.heading|{locale}|</h2>\n"
        f"  <p>email.lockout.greeting|{locale}|name={suffix}</p>\n"
        f"  <p>email.lockout.body|{locale}|</p>\n"
        f"  <p>email.lockout.action|{locale}|</p>\n"
        "</div>\n"
    )


@pytest.mark.parametrize(
    ("url", "redacted"),
    [
        ("", "[redacted]"),
        ("http://[broken", "[redacted]"),
        (
            "https://app.test/r?token=a&x=1#code=b&y=2",
            "https://app.test/r?token=%2A%2A%2Aredacted%2A%2A%2A&x=1"
            "#code=%2A%2A%2Aredacted%2A%2A%2A&y=2",
        ),
        ("https://app.test/r#section", "https://app.test/r#section"),
    ],
)
def test_credentials_are_removed_from_a_logged_link(url: str, redacted: str) -> None:
    assert email_module._redact_sensitive_query(url) == redacted


def _smtp_settings(**overrides: object) -> SimpleNamespace:
    values: dict[str, object] = {
        "smtp_host": "smtp.app.test",
        "smtp_port": "2525",
        "smtp_user": "mailer",
        "smtp_password": None,
        "mail_from": None,
        "smtp_security": "starttls",
        "smtp_starttls": False,
        "is_development": False,
        "environment": "production",
    }
    return SimpleNamespace(**(values | overrides))


_LINK = "https://app.test/reset?token=synthetic"


def _send(kind: str, *, full_name: str = "Anna", locale: str = "ru") -> None:
    if kind == "reset":
        email_module.send_reset_email("to@app.test", _LINK, full_name, locale=locale)
    else:
        email_module.send_lockout_email("to@app.test", full_name, locale=locale)


@contextmanager
def _transport(**overrides: object):
    context = object()
    with (
        patch.object(email_module, "settings", _smtp_settings(**overrides)),
        patch.object(email_module.ssl, "create_default_context", return_value=context),
        patch.object(email_module.smtplib, "SMTP") as plain,
        patch.object(email_module.smtplib, "SMTP_SSL") as secure,
        patch.object(email_module, "_log_event") as log,
    ):
        yield SimpleNamespace(plain=plain, secure=secure, context=context, log=log)


def _sent_message(factory: MagicMock) -> EmailMessage:
    session = factory.return_value.__enter__.return_value
    (message,), _kwargs = session.send_message.call_args
    return message


@pytest.mark.parametrize("kind", ["reset", "lockout"])
def test_a_mail_carries_both_bodies_and_canonical_headers(kind: str) -> None:
    builder = (
        email_module.build_reset_email_content
        if kind == "reset"
        else email_module.build_lockout_email_content
    )
    arguments = (_LINK, "Anna") if kind == "reset" else ("Anna",)
    subject, plain, html = builder(*arguments, locale="ru")

    with _transport() as transport:
        _send(kind)

    message = _sent_message(transport.plain)
    assert message.keys()[:3] == ["Subject", "From", "To"]
    assert message["Subject"] == subject
    assert message["From"] == "no-reply@example.com"
    assert message["To"] == "to@app.test"
    plain_part, html_part = message.iter_parts()
    assert plain_part.get_content().strip() == plain.strip()
    assert html_part["Content-Type"].startswith("text/html")
    assert html_part.get_content().strip() == html.strip()


@pytest.mark.parametrize("kind", ["reset", "lockout"])
@pytest.mark.parametrize(
    ("overrides", "secured", "upgraded"),
    [
        ({"smtp_security": "ssl"}, True, False),
        ({"smtp_security": "SSL"}, True, False),
        ({"smtp_security": "starttls"}, False, True),
        ({"smtp_security": None, "smtp_starttls": True}, False, True),
        ({"smtp_security": None, "smtp_user": None}, False, False),
        ({"smtp_security": "none", "is_development": True}, False, False),
    ],
)
def test_the_configured_transport_is_used(
    kind: str, overrides: dict[str, object], secured: bool, upgraded: bool
) -> None:
    with _transport(**overrides) as transport:
        _send(kind)

    used, unused = (
        (transport.secure, transport.plain)
        if secured
        else (transport.plain, transport.secure)
    )
    if secured:
        used.assert_called_once_with(
            "smtp.app.test", 2525, context=transport.context, timeout=10
        )
    else:
        used.assert_called_once_with("smtp.app.test", 2525, timeout=10)
    unused.assert_not_called()
    session = used.return_value.__enter__.return_value
    steps = [name for name, _args, _kwargs in session.method_calls]
    expected = ["ehlo", "starttls", "ehlo"] if upgraded else []
    if overrides.get("smtp_user", "mailer"):
        expected.append("login")
        session.login.assert_called_once_with("mailer", "")
    assert steps == [*expected, "send_message"]
    if upgraded:
        session.starttls.assert_called_once_with(context=transport.context)


@pytest.mark.parametrize(
    ("kind", "event"),
    [
        ("reset", "password.reset_email.insecure_smtp"),
        ("lockout", "auth.lockout_email.insecure_smtp"),
    ],
)
def test_credentials_are_never_sent_over_an_unprotected_connection(
    kind: str, event: str
) -> None:
    with _transport(smtp_security=None) as transport:
        _send(kind)

    transport.plain.assert_not_called()
    transport.secure.assert_not_called()
    transport.log.assert_called_once_with(
        logging.ERROR,
        event,
        extra={
            "email": "to@app.test",
            "smtp_security": "none",
            "environment": "production",
        },
    )


@pytest.mark.parametrize("missing", ["smtp_host", "smtp_port"])
@pytest.mark.parametrize("kind", ["reset", "lockout"])
def test_an_unconfigured_server_only_records_the_fallback(
    kind: str, missing: str
) -> None:
    with _transport(**{missing: None}) as transport:
        _send(kind)

    transport.plain.assert_not_called()
    transport.secure.assert_not_called()
    if kind == "reset":
        transport.log.assert_called_once_with(
            logging.WARNING,
            "password.reset_email.fallback",
            extra={
                "email": "to@app.test",
                "link": email_module._redact_sensitive_query(_LINK),
            },
        )
    else:
        transport.log.assert_called_once_with(
            logging.WARNING,
            "auth.lockout_email.fallback",
            extra={"email": "to@app.test"},
        )


@pytest.mark.parametrize("kind", ["reset", "lockout"])
def test_a_refused_connection_is_logged_with_its_cause(kind: str) -> None:
    with _transport() as transport:
        transport.plain.side_effect = OSError("refused")
        _send(kind)

    if kind == "reset":
        event = "password.reset_email.error"
        extra = {
            "email": "to@app.test",
            "link": email_module._redact_sensitive_query(_LINK),
        }
    else:
        event = "auth.lockout_email.error"
        extra = {"email": "to@app.test"}
    transport.log.assert_called_once_with(
        logging.ERROR, event, extra=extra, exc_info=True
    )


@pytest.mark.parametrize(
    "builder",
    ["build_reset_email_content", "build_lockout_email_content"],
)
def test_a_sender_without_a_name_greets_without_a_suffix(builder: str) -> None:
    with (
        _transport(),
        patch.object(
            email_module, builder, wraps=getattr(email_module, builder)
        ) as build,
    ):
        if builder == "build_reset_email_content":
            email_module.send_reset_email("to@app.test", _LINK)
            build.assert_called_once_with(_LINK, "", locale=None)
        else:
            email_module.send_lockout_email("to@app.test")
            build.assert_called_once_with("", locale=None)


def test_the_log_record_keeps_extra_fields_and_the_exception(caplog) -> None:
    failure = OSError("refused")
    with caplog.at_level(logging.ERROR):
        email_module._log_event(
            logging.ERROR, "synthetic.event", extra={"step": "send"}, exc_info=failure
        )

    (record,) = [r for r in caplog.records if r.msg == "synthetic.event"]
    assert record.step == "send"
    assert record.exc_info[1] is failure
    assert not hasattr(record, "EVENT")
