from __future__ import annotations

import logging
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any, NoReturn

import nats.errors
from fastapi import BackgroundTasks, Request, status

from app.auth.security import (
    argon2_hasher,
    get_password_hash,
    verify_dummy_password,
    verify_password,
)
from app.core import metrics
from app.core.logging import get_logger

if TYPE_CHECKING:
    from app.repositories.unit_of_work import UnitOfWork
    from app.repositories.user_repository import UserRepository
    from app.schemas.dtos import UserAuthDTO
    from app.services.audit_service import AuditService
    from app.services.auth.lockout import LockoutService
    from app.services.auth.login_session_manager import LoginSessionManager
    from app.services.user.profile_service import UserProfileService

logger = get_logger(__name__)


class CredentialValidator:
    def __init__(
        self,
        uow: UnitOfWork,
        user_repo: UserRepository,
        profile_service: UserProfileService,
        lockout_service: LockoutService,
        audit: AuditService,
        session_manager: LoginSessionManager,
    ) -> None:
        self.uow = uow
        self.user_repo = user_repo
        self.profile_service = profile_service
        self.lockout_service = lockout_service
        self.audit = audit
        self.session_manager = session_manager

    async def validate_credentials(
        self,
        email: str,
        password: str,
        request: Request,
        locale: str,
        bg_tasks: BackgroundTasks,
    ) -> UserAuthDTO:
        """
        Validates credentials and returns the User object.
        Raises HTTPException if validation fails or account is locked.
        """
        normalized_email = email.strip().lower()
        # The trusted-proxy resolver's address; the lockout is per source.
        client_ip, _ = self.session_manager.extract_client_info(request)

        # locale from request ignores user preferences initially for lockout checks
        user = await self.profile_service.get_auth_user_by_email(normalized_email)

        # 1. Check Lockout
        lock_until = await self.lockout_service.get_active_lockout(
            normalized_email, client_ip
        )
        if lock_until:
            self._raise_locked(user, request, locale, lock_until)

        # Password hashing waits for a bounded CPU slot. End the lookup
        # transaction first, persisting only the stale-attempt prune, so queued
        # logins do not hold pooled connections or prune row locks while they
        # wait. Holding them exhausted the per-worker pool under concurrent
        # logins (QueuePool timeout, then a 502 at the gateway).
        await self.uow.commit()

        if not user:
            # Equalise timing with the known-user path (no account enumeration).
            await verify_dummy_password(password)
            await self._handle_invalid_user(normalized_email, request, locale, bg_tasks)

        verified = await verify_password(password, str(user.hashed_password))

        if not verified:
            from app.core.localization import resolve_locale

            user_locale = resolve_locale(request=request, user=user)
            await self._handle_invalid_password(
                user, normalized_email, request, user_locale, bg_tasks
            )

        # Failures recorded while this login waited for its hash slot may have
        # activated the lockout (ADR-063). Re-read it under the per-email lock in
        # the transaction that clears the history, so a concurrent success can
        # neither bypass that lockout nor erase the failures that triggered it.
        lock_until = await self.lockout_service.get_active_lockout(
            normalized_email, client_ip
        )
        if lock_until:
            # Release the per-email lock before answering, as a failure does.
            await self.uow.commit()
            self._raise_locked(user, request, locale, lock_until)

        cleared = await self.lockout_service.clear_failed_attempts(
            normalized_email, client_ip
        )
        if cleared > 0:
            self.audit.log(
                "auth.login.unlocked",
                request,
                user_id=user.id,
                reason="successful_login",
            )

        # Only an accepted login upgrades its hash. Under a lock the correct
        # password must cost what a wrong one costs and change nothing.
        await self._upgrade_password_hash(user, password, locale)

        return user

    async def _upgrade_password_hash(
        self, user: UserAuthDTO, password: str, locale: str
    ) -> None:
        """Rehash a verified password whose Argon2id parameters are outdated."""
        current_hash = str(user.hashed_password)
        if not (
            current_hash.startswith("$argon2id$")
            and argon2_hasher.check_needs_rehash(current_hash)
        ):
            return
        new_hash = await get_password_hash(password, validate_policy=False)
        upgraded = await self.user_repo.rehash_password_if_current(
            user.id, expected_hash=current_hash, new_hash=new_hash
        )
        if not upgraded:
            # A password change/reset won the account lock after credential
            # verification. Never restore the old credential through rehash.
            from app.api.validation import raise_unauthorized

            raise_unauthorized(locale, "errors.auth.credentials_invalid")
        await self.uow.commit()

    def _raise_locked(
        self,
        user: UserAuthDTO | None,
        request: Request,
        locale: str,
        lock_until: datetime,
    ) -> NoReturn:
        """Reject a login with the uniform request-locale 423 lockout response."""
        _detail, retry_after = self.lockout_service.get_lockout_message(
            locale, lock_until
        )
        self.audit.log(
            "auth.login.failure",
            request,
            level=logging.WARNING,
            user_id=user.id if user else None,
            reason="locked",
            extra={"lock_until": lock_until.isoformat()},
        )
        metrics.record_login_failure(reason="locked")
        from app.api.validation import raise_http_error

        duration_text = self.lockout_service.format_duration(
            locale, int((lock_until - datetime.now(UTC)).total_seconds())
        )
        raise_http_error(
            status.HTTP_423_LOCKED,
            "errors.auth.account_locked",
            locale,
            headers={"Retry-After": str(retry_after)},
            duration=duration_text,
        )

    async def _handle_invalid_user(
        self,
        email: str,
        request: Request,
        locale: str,
        bg_tasks: BackgroundTasks,
    ) -> NoReturn:
        client_ip, _ = self.session_manager.extract_client_info(request)
        lock_until, triggered, _ = await self.lockout_service.register_failed_attempt(
            email, None, client_ip
        )
        if lock_until and not triggered:
            # Decided under a lock: answered, audited and counted exactly as the
            # correct password is at this moment (ADR-063).
            self._raise_locked(None, request, locale, lock_until)
        self.audit.log(
            "auth.login.failure",
            request,
            level=logging.WARNING,
            reason="invalid_credentials",
        )
        metrics.record_login_failure(reason="invalid_credentials")

        if lock_until:
            duration_text = self.lockout_service.format_duration(
                locale, int((lock_until - datetime.now(UTC)).total_seconds())
            )
            _detail, retry_after = self.lockout_service.get_lockout_message(
                locale, lock_until
            )
            self.audit.log(
                "auth.login.locked",
                request,
                level=logging.WARNING,
                reason="lockout",
                until=lock_until.isoformat(),
            )
            # This email is only an unverified login identifier, not a trusted
            # account address; notifying it would let attackers send arbitrary
            # lockout messages by submitting nonexistent accounts.
            from app.api.validation import raise_http_error

            raise_http_error(
                status.HTTP_423_LOCKED,
                "errors.auth.account_locked",
                locale,
                headers={"Retry-After": str(retry_after)},
                duration=duration_text,
            )

        from app.api.validation import raise_unauthorized

        raise_unauthorized(
            locale,
            "errors.auth.credentials_invalid",
            headers={"WWW-Authenticate": "Bearer"},
        )

    async def _handle_invalid_password(
        self,
        user: Any,
        email: str,
        request: Request,
        locale: str,
        bg_tasks: BackgroundTasks,
    ) -> NoReturn:
        client_ip, user_agent = self.session_manager.extract_client_info(request)
        (
            lock_until,
            triggered,
            attempts,
        ) = await self.lockout_service.register_failed_attempt(
            email, user.id, client_ip
        )
        if lock_until and not triggered:
            # Decided under a lock: answered, audited and counted exactly as the
            # correct password is at this moment (ADR-063).
            from app.core.localization import resolve_locale

            self._raise_locked(
                user, request, resolve_locale(request=request), lock_until
            )
        self.audit.log(
            "auth.login.failure",
            request,
            level=logging.WARNING,
            user_id=user.id,
            reason="invalid_credentials",
        )
        metrics.record_login_failure(reason="invalid_credentials")
        bg_tasks.add_task(
            self.session_manager.record_login_history_bg,
            user.id,
            client_ip,
            user_agent,
            "failure",
        )

        if lock_until:
            duration_text = self.lockout_service.format_duration(
                locale, int((lock_until - datetime.now(UTC)).total_seconds())
            )
            _detail, retry_after = self.lockout_service.get_lockout_message(
                locale, lock_until
            )
            self.audit.log(
                "auth.login.locked",
                request,
                level=logging.WARNING,
                user_id=user.id,
                reason="lockout",
                until=lock_until.isoformat(),
            )
            # Do not send a security notification to an address the account has
            # not proven it controls.
            if getattr(user, "email_verified_at", None) is not None:
                await self._alert_owner_once(user, email, lock_until, attempts, locale)
            from app.api.validation import raise_http_error

            raise_http_error(
                status.HTTP_423_LOCKED,
                "errors.auth.account_locked",
                locale,
                headers={"Retry-After": str(retry_after)},
                duration=duration_text,
            )

        from app.api.validation import raise_unauthorized

        raise_unauthorized(
            locale,
            "errors.auth.credentials_invalid",
            headers={"WWW-Authenticate": "Bearer"},
        )

    async def _alert_owner_once(
        self,
        user: Any,
        email: str,
        lock_until: datetime,
        attempts: int,
        locale: str,
    ) -> None:
        """E-mail the owner unless one was already sent in the cooldown period."""
        if not await self.lockout_service.claim_owner_alert(email, user.id):
            return
        queued = False
        try:
            await self._trigger_lockout_alert(
                email, user.full_name or "", lock_until, attempts, locale
            )
            queued = True
        except (OSError, RuntimeError, nats.errors.Error) as exc:
            # The broker is unavailable (RuntimeError: JetStream is not ready).
            # The login keeps its ordinary answer: a different one would show
            # which accounts are sent e-mail.
            logger.warning("lockout_alert_not_queued", error_type=type(exc).__name__)
        finally:
            if not queued:
                await self.lockout_service.release_owner_alert(email)

    async def _trigger_lockout_alert(
        self,
        email: str,
        full_name: str,
        lock_until: datetime,
        attempts: int,
        locale: str,
    ) -> None:
        from app.tasks.email import send_lockout_alert

        await send_lockout_alert.kick(email, full_name, locale)
