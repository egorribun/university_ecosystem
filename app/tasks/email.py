from __future__ import annotations

import asyncio
import base64
import contextlib
import hmac
import inspect
import json
import logging
import ssl
import uuid
from datetime import UTC, datetime
from email.message import EmailMessage
from typing import Any, Literal, cast

import aiosmtplib
from cryptography.fernet import Fernet
from sqlalchemy import func, select
from sqlalchemy.exc import SQLAlchemyError

from app.core.nats_broker import broker
from app.core.tenant import maintenance_tenant_scope
from app.utils import email as email_utils

_AUTH_EMAIL_KEY_CONTEXT = b"university-ecosystem:auth-email-delivery:v1"
_AUTH_EMAIL_LEGACY_KIND = "auth-email-legacy-v1"


class EmailDeliveryError(RuntimeError):
    """A queued email was not delivered, so the broker must retry or dead-letter it.

    The message names neither the recipient nor a link: the broker, the dead-letter
    queue and error reporters record it as is.
    """

    def __init__(self) -> None:
        super().__init__("Email delivery failed")


class AuthEmailPayloadError(ValueError):
    """An auth task cannot be protected without changing its delivery semantics."""

    def __init__(self) -> None:
        super().__init__("Authentication email payload protection failed")


def _auth_email_cipher(secret: str) -> Fernet:
    # The reset-token HMAC key is already required outside development.
    # Derive a separate encryption key rather than using that key directly.
    key = hmac.digest(secret.encode("utf-8"), _AUTH_EMAIL_KEY_CONTEXT, "sha256")
    return Fernet(base64.urlsafe_b64encode(key))


def seal_auth_email_link(link: str, expires_at: datetime, secret: str) -> str:
    """Protect a queued auth link and its actual database expiry together."""
    envelope = json.dumps({"link": link, "expires_at": expires_at.isoformat()})
    return _auth_email_cipher(secret).encrypt(envelope.encode("utf-8")).decode("ascii")


def _read_auth_email_link(
    envelope: str, secret: str
) -> tuple[str, datetime | None, bool | None]:
    """Authenticate the format without imposing delivery-time expiry at storage."""
    data = json.loads(_auth_email_cipher(secret).decrypt(envelope.encode("ascii")))
    if not isinstance(data, dict):
        raise ValueError("Invalid auth email envelope")
    link = data.get("link")
    if not isinstance(link, str):
        raise ValueError
    if data.get("kind") == _AUTH_EMAIL_LEGACY_KIND:
        if set(data) != {"kind", "link", "encrypted_link_present"}:
            raise ValueError("Invalid legacy auth email envelope")
        flag_present = data["encrypted_link_present"]
        if type(flag_present) is not bool:
            raise ValueError("Invalid legacy auth email marker")
        return link, None, flag_present
    raw_expiry = data.get("expires_at")
    if not isinstance(raw_expiry, str):
        raise ValueError
    expires_at = datetime.fromisoformat(raw_expiry)
    if expires_at.tzinfo is None:
        raise ValueError
    return link, expires_at, None


def _open_auth_email_link(envelope: str, secret: str) -> str:
    link, expires_at, _ = _read_auth_email_link(envelope, secret)
    if expires_at is not None and expires_at <= datetime.now(UTC):
        raise ValueError("Auth email link expired")
    return link


def prepare_auth_email_payload(
    payload: dict[str, Any],
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Return protected storage/wire data and its original logical hash input."""
    try:
        # Import lazily: AuthService imports this task module.
        from app.services.auth_service import _token_hmac_secret

        if set(payload) != {"args", "kwargs"}:
            raise ValueError
        args = payload["args"]
        kwargs = payload["kwargs"]
        if not isinstance(args, list) or not isinstance(kwargs, dict):
            raise ValueError("Invalid auth email task arguments")
        # Binding enforces required arguments, keyword names, duplicates and the
        # four positional slots without changing defaults or argument placement.
        bound = inspect.signature(send_auth_email).bind(*args, **kwargs)
        link = bound.arguments["link"]
        encrypted_link = bound.arguments.get("encrypted_link", False)
        if not isinstance(link, str) or type(encrypted_link) is not bool:
            raise ValueError("Invalid auth email link or encryption marker")

        safe_args = list(args)
        safe_kwargs = dict(kwargs)
        logical_args = list(args)
        logical_kwargs = dict(kwargs)
        secret = _token_hmac_secret()
        if encrypted_link:
            original_link, _, flag_present = _read_auth_email_link(link, secret)
            if flag_present is not None:
                # Only authenticated legacy metadata can restore the old hash.
                if len(logical_args) >= 2:
                    logical_args[1] = original_link
                else:
                    logical_kwargs["link"] = original_link
                if flag_present:
                    logical_kwargs["encrypted_link"] = False
                else:
                    logical_kwargs.pop("encrypted_link")
            # Native envelopes, including expired ones, retain their exact bytes.
        else:
            legacy = json.dumps(
                {
                    "kind": _AUTH_EMAIL_LEGACY_KIND,
                    "link": link,
                    "encrypted_link_present": "encrypted_link" in kwargs,
                }
            )
            protected_link = (
                _auth_email_cipher(secret).encrypt(legacy.encode()).decode()
            )
            if len(safe_args) >= 2:
                safe_args[1] = protected_link
            else:
                safe_kwargs["link"] = protected_link
            safe_kwargs["encrypted_link"] = True
        return (
            {"args": safe_args, "kwargs": safe_kwargs},
            {"args": logical_args, "kwargs": logical_kwargs},
        )
    except Exception:  # RZ-22-01-JUSTIFIED: fail-closed task protection
        raise AuthEmailPayloadError() from None


async def _deliver_email_message(
    *,
    to_email: str,
    message: EmailMessage,
    insecure_event: str,
    fallback_event: str,
    error_event: str,
    fallback_fields: dict[str, object] | None = None,
    error_fields: dict[str, object] | None = None,
) -> None:
    """Send email without leaving blocking SMTP work past task cancellation.

    A delivery that did not happen raises :class:`EmailDeliveryError`: an SMTP
    failure, an insecure authenticated transport, or missing SMTP settings outside
    development. Returning normally would ack the task, and the broker's retry and
    dead-letter path only ever sees raised errors. Development without SMTP
    settings only logs the message instead.
    """
    from app.core.config import settings

    host = settings.smtp_host or ""
    port = int(settings.smtp_port or 0)
    user = settings.smtp_user or ""
    password = settings.smtp_password or ""
    security = (
        settings.smtp_security or ("starttls" if settings.smtp_starttls else "none")
    ).lower()

    if user and security == "none" and not settings.is_development:
        email_utils._log_event(
            logging.ERROR,
            insecure_event,
            extra={
                "email": to_email,
                "smtp_security": security,
                "environment": settings.environment,
            },
        )
        raise EmailDeliveryError

    if not host or not port:
        if not settings.is_development:
            email_utils._log_event(
                logging.ERROR,
                error_event,
                extra={"email": to_email, "error_type": "SmtpNotConfigured"},
            )
            raise EmailDeliveryError
        extra: dict[str, object] = {"email": to_email}
        if fallback_fields:
            extra.update(fallback_fields)
            if "link" in extra:
                extra["link"] = email_utils._redact_sensitive_query(str(extra["link"]))
        email_utils._log_event(logging.WARNING, fallback_event, extra=extra)
        return

    client = aiosmtplib.SMTP(
        hostname=host,
        port=port,
        timeout=10,
        use_tls=security == "ssl",
        start_tls=security == "starttls",
        tls_context=ssl.create_default_context() if security != "none" else None,
    )
    try:
        try:
            await client.connect()
            if user:
                await client.login(user, password)
            await client.send_message(message)
        except BaseException:  # RZ-22-01-JUSTIFIED: abort queued SMTP bytes.
            # Abort is cleanup and must not replace the delivery error/cancellation.
            if client.transport is not None:
                with contextlib.suppress(
                    Exception
                ):  # RZ-22-01-JUSTIFIED: best-effort cleanup — preserve delivery error/cancellation
                    cast(asyncio.Transport, client.transport).abort()
            # Preserve cancellation/SMTP failure if synchronous close also fails.
            with contextlib.suppress(
                Exception
            ):  # RZ-22-01-JUSTIFIED: best-effort cleanup — preserve delivery error/cancellation
                client.close()
            raise
        else:
            client.close()
    except (OSError, aiosmtplib.SMTPException) as exc:
        extra = {"email": to_email}
        if error_fields:
            extra.update(error_fields)
            if "link" in extra:
                extra["link"] = email_utils._redact_sensitive_query(str(extra["link"]))
        # SMTP exception text and traceback frames can contain recipient data.
        extra["error_type"] = type(exc).__name__
        if isinstance(exc, aiosmtplib.SMTPResponseException):
            extra["smtp_status"] = exc.code
        email_utils._log_event(logging.ERROR, error_event, extra=extra, exc_info=False)
        raise EmailDeliveryError from None


async def _deliver_auth_email(
    to_email: str,
    link: str,
    full_name: str,
    locale: str | None,
    encrypted_link: bool,
    template: str = "reset",
) -> Literal["sent", "failed", "cancelled"]:
    """Keep decrypted data out of traceback frames reported by the worker."""
    try:
        from app.core.config import settings

        # An unknown template fails the delivery; it never falls back to another
        # mail, so a confirmation link cannot go out worded as a reset.
        if template == "reset":
            build_content = email_utils.build_reset_email_content
            events = "password.reset_email"
        elif template == "email_change":
            build_content = email_utils.build_email_change_email_content
            events = "auth.email_change_email"
        else:
            raise ValueError
        if encrypted_link:
            # Import lazily: AuthService itself imports this task.
            from app.services.auth_service import _token_hmac_secret

            link = _open_auth_email_link(link, _token_hmac_secret())
        message = EmailMessage()
        subject, plain, html = build_content(link, full_name, locale=locale)
        message["Subject"] = subject
        message["From"] = settings.mail_from or "no-reply@example.com"
        message["To"] = to_email
        message.set_content(plain)
        message.add_alternative(html, subtype="html")
        await _deliver_email_message(
            to_email=to_email,
            message=message,
            insecure_event=f"{events}.insecure_smtp",
            fallback_event=f"{events}.fallback",
            error_event=f"{events}.error",
            fallback_fields={"link": link},
            error_fields={"link": link},
        )
    except asyncio.CancelledError:
        return "cancelled"
    except Exception:  # RZ-22-01-JUSTIFIED: fail closed without leaking auth links
        return "failed"
    return "sent"


@broker.task()
async def send_auth_email(
    to_email: str,
    link: str,
    full_name: str = "",
    locale: str | None = None,
    *,
    encrypted_link: bool = False,
    template: Literal["reset", "email_change"] = "reset",
) -> None:
    """Distributed task for sending authentication-related emails."""
    try:
        outcome = await _deliver_auth_email(
            to_email, link, full_name, locale, encrypted_link, template
        )
    finally:
        # Observability captures frame locals even when PII defaults are off.
        # Do not leave legacy plaintext or identity fields on this frame.
        to_email = ""
        link = ""
        full_name = ""
        locale = None
    # Raise only after the helper returns: no plaintext frame or chained cause
    # is retained in the traceback that the broker reports to its sinks.
    if outcome == "cancelled":
        raise asyncio.CancelledError
    if outcome != "sent":
        raise RuntimeError("Authentication email delivery failed") from None


async def _deliver_notice(
    to_email: str, content: tuple[str, str, str], event: str
) -> Literal["sent", "failed"]:
    """Keep the recipient out of the traceback frames reported by the worker."""
    from app.core.config import settings

    message = EmailMessage()
    subject, plain, html = content
    message["Subject"] = subject
    message["From"] = settings.mail_from or "no-reply@example.com"
    message["To"] = to_email
    message.set_content(plain)
    message.add_alternative(html, subtype="html")
    try:
        await _deliver_email_message(
            to_email=to_email,
            message=message,
            insecure_event=f"{event}.insecure_smtp",
            fallback_event=f"{event}.fallback",
            error_event=f"{event}.error",
        )
    except EmailDeliveryError:
        return "failed"
    return "sent"


async def _account_owner(user_id: str) -> tuple[str, str]:
    """Return the owner's name and language; the latter as for a push."""
    from app.core.database import async_session
    from app.models import UserProfile
    from app.services.recipient_language import account_languages

    owner = uuid.UUID(user_id)
    with maintenance_tenant_scope():
        async with async_session() as db:
            languages = await account_languages(db, [owner])
            name = await db.scalar(
                select(UserProfile.full_name).where(UserProfile.user_id == owner)
            )
    # A push of an unknown language carries the stored Russian text.
    return name or "", languages.get(owner, "ru")


async def _language_of_address(address: str) -> str:
    """The language of the account that has ``address``; Russian where unknown."""
    from app.core.database import async_session
    from app.models import User
    from app.services.recipient_language import account_languages

    try:
        with maintenance_tenant_scope():
            async with async_session() as db:
                owner = await db.scalar(
                    select(User.id).where(func.lower(User.email) == address.lower())
                )
                if owner is None:
                    return "ru"
                return (await account_languages(db, [owner])).get(owner, "ru")
    except (OSError, SQLAlchemyError) as exc:
        # The warning about the lock matters more than its language. The error
        # is not passed on: its trace would hold the address.
        email_utils._log_event(
            logging.WARNING,
            "auth.lockout_email.language_unknown",
            extra={"error_type": type(exc).__name__},
        )
        return "ru"


@broker.task()
async def send_lockout_alert(
    to_email: str,
    full_name: str = "",
    locale: str | None = None,
) -> None:
    """Distributed task for sending lockout alert emails.

    The mail takes the language of the account that has the address. The
    signature stays that of the previous release, so that its workers accept
    this release's jobs and this one accepts theirs. ``locale`` is what those
    sent, the language of the failed attempt, and is not used.
    """
    try:
        locale = await _language_of_address(to_email)
        outcome = await _deliver_notice(
            to_email,
            email_utils.build_lockout_email_content(full_name, locale=locale),
            "auth.lockout_email",
        )
    finally:
        # Observability captures frame locals even when PII defaults are off.
        to_email = ""
        full_name = ""
        locale = None
    # Raise only after the helper returned, from a frame that holds no recipient.
    if outcome != "sent":
        raise EmailDeliveryError


@broker.task()
async def send_mfa_reset_notice(to_email: str, user_id: str) -> None:
    """Tell an owner, in their language, that their second factor was reset."""
    try:
        full_name, locale = await _account_owner(user_id)
        outcome = await _deliver_notice(
            to_email,
            email_utils.build_mfa_reset_email_content(full_name, locale=locale),
            "auth.mfa_reset_email",
        )
    finally:
        # Observability captures frame locals even when PII defaults are off.
        to_email = ""
        full_name = ""
        locale = ""
    # Raise only after the helper returned, from a frame that holds no recipient.
    if outcome != "sent":
        raise EmailDeliveryError
