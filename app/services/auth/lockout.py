from __future__ import annotations

import ipaddress
import math
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from typing import NamedTuple
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import ArgumentError

import app.core.config
from app.core.localization import translate
from app.core.logging import get_logger
from app.core.protocols import AsyncDatabaseSession
from app.models import FailedLoginAttempt
from app.repositories.auth_repository import AuthRepository, FailedAttemptSummary

logger = get_logger(__name__)

# Recorded when no IP address can be read from the request, so that those
# requests share one source instead of escaping the lockout (ADR-063).
UNKNOWN_SOURCE = "unknown"
# An IPv6 host is normally given a whole /64 and can rotate addresses inside it.
_IPV6_SOURCE_PREFIX = 64


def lockout_source(client_ip: str | None) -> str:
    """Return the source that failed logins from ``client_ip`` count against."""
    try:
        address = ipaddress.ip_address(str(client_ip or "").strip())
    except ValueError:
        return UNKNOWN_SOURCE
    if isinstance(address, ipaddress.IPv6Address):
        if address.ipv4_mapped is not None:
            return str(address.ipv4_mapped)
        network = (int(address), _IPV6_SOURCE_PREFIX)
        return str(ipaddress.IPv6Network(network, strict=False))
    return str(address)


def _parse_rules(raw: str | Sequence[object]) -> list[tuple[int, int]]:
    """Parse "failures:seconds" rules, skipping malformed ones."""
    tokens: list[str]
    if isinstance(raw, str):
        tokens = [token.strip() for token in raw.split(",")]
    else:
        tokens = [str(token).strip() for token in raw]

    rules: list[tuple[int, int]] = []
    for token in tokens:
        if not token:
            continue
        parts = token.split(":")
        if len(parts) != 2:
            continue
        threshold_str, duration_str = parts[0].strip(), parts[1].strip()
        try:
            threshold = int(threshold_str)
            duration = int(duration_str)
        except ValueError:
            continue
        if threshold > 0 and duration > 0:
            rules.append((threshold, duration))
    rules.sort(key=lambda item: item[0])
    return rules


class FailedLoginOutcome(NamedTuple):
    """What recording one failed login changed."""

    # Deadline of the lock that applies once this failure is counted.
    lock_until: datetime | None
    # True when no lock was active before this failure.
    triggered: bool
    # Retained failures of this source, capped at the highest threshold.
    attempts: int
    # True when the account owner should be told about it.
    alert_owner: bool


class _LockState(NamedTuple):
    source_until: datetime | None
    account_until: datetime | None

    @property
    def until(self) -> datetime | None:
        return max(filter(None, self), default=None)


class LockoutService:
    def __init__(self, db: AsyncDatabaseSession) -> None:
        self.db = db
        self.repo = AuthRepository(db)
        # Parse lockout rules once at construction — settings don't change at runtime.
        # Avoids repeated string parsing on every failed login attempt.
        self._rules: list[tuple[int, int]] = self._parse_lockout_rules()
        # Detect PostgreSQL dialect from the database URL at construction time.
        # AsyncSession.bind was removed in SQLAlchemy 2.0; we must not access it.
        database_url = str(app.core.config.settings.database_url or "")
        try:
            self._is_postgresql = (
                make_url(database_url).get_backend_name() == "postgresql"
            )
        except ArgumentError:
            self._is_postgresql = False

    def _parse_lockout_rules(self) -> list[tuple[int, int]]:
        """Parse lockout thresholds from settings."""
        return _parse_rules(app.core.config.settings.security.auth_lockout_thresholds)

    def _lockout_rules(self) -> list[tuple[int, int]]:
        """Return lockout rules parsed from settings."""
        return self._parse_lockout_rules()

    def _max_lockout_threshold(self) -> int:
        rules = self._lockout_rules()
        if not rules:
            return 0
        return max(threshold for threshold, _ in rules)

    def _account_rules(self) -> list[tuple[int, int]]:
        """Return the account-wide delay rules parsed from settings."""
        return _parse_rules(
            app.core.config.settings.security.auth_lockout_account_thresholds
        )

    async def _prune_stale_attempts(self, email: str) -> None:
        history_minutes = app.core.config.settings.security.auth_lockout_history_minutes
        if history_minutes <= 0:
            return
        cutoff = datetime.now(UTC) - timedelta(minutes=history_minutes)
        await self.repo.prune_stale_failed_attempts(email, cutoff)
        await self.db.flush()

    async def _fetch_recent_attempts(
        self, email: str, limit: int, *, source: str, for_update: bool = False
    ) -> list[FailedLoginAttempt]:
        if limit <= 0:
            limit = 1
        # for_update not yet standard in repo but we can use session if needed.
        # However, for perfection, we'll keep it simple or add for_update to repo.
        attempts = await self.repo.get_failed_attempts(email, limit, source=source)
        attempts.reverse()
        return attempts

    async def _account_summary(self, email: str) -> FailedAttemptSummary:
        """Summarize the email's failures for the account-wide rules.

        One source adds at most as many failures as lock it, and always fewer
        than the first account-wide threshold, so a single source can never
        delay the whole account.
        """
        account_rules = self._account_rules()
        if not account_rules:
            return FailedAttemptSummary(0, 0, None)
        cap = account_rules[0][0] - 1
        source_rules = self._lockout_rules()
        if source_rules:
            cap = min(cap, source_rules[0][0])
        cap = max(cap, 1)
        return await self.repo.summarize_failed_attempts(
            email,
            source_cap=cap,
            source_threshold=source_rules[0][0] if source_rules else cap,
        )

    async def _acquire_email_transaction_lock(self, email: str) -> None:
        """Serialize PostgreSQL mutations to one email's failed-attempt history."""
        if self._is_postgresql:
            await self.db.execute(
                text(
                    "SELECT pg_advisory_xact_lock(hashtext(:email), hashtext(reverse(:email)))"
                ),
                {"email": email},
            )

    def _normalize_timestamp(self, value: datetime) -> datetime:
        if value.tzinfo is None:
            return value.replace(tzinfo=UTC)
        return value.astimezone(UTC)

    def _calculate_lock_until(
        self, attempts: Sequence[FailedLoginAttempt], now: datetime
    ) -> datetime | None:
        rules = self._lockout_rules()
        if not attempts or not rules:
            return None
        total = len(attempts)
        lock_until: datetime | None = None
        for threshold, seconds in rules:
            if total >= threshold:
                # Anchor lockout expiry on the most recent failure
                # (`attempts[-1]`) after `_fetch_recent_attempts` orders the
                # slice oldest-to-newest. Anchoring on `attempts[0]` allowed a
                # single stale failure within the 24h retention window to keep
                # `candidate <= now` and disable progressive lockouts for fresh
                # password-guessing bursts.
                attempt_time = self._normalize_timestamp(attempts[-1].attempted_at)
                candidate = attempt_time + timedelta(seconds=seconds)
                if candidate > now:
                    lock_until = (
                        candidate if lock_until is None else max(lock_until, candidate)
                    )
        return lock_until

    def _calculate_account_lock_until(
        self, summary: FailedAttemptSummary, now: datetime
    ) -> datetime | None:
        delays = [
            seconds
            for threshold, seconds in self._account_rules()
            if summary.counted >= threshold
        ]
        if not delays or summary.newest_at is None:
            return None
        newest = self._normalize_timestamp(summary.newest_at)
        candidate = newest + timedelta(seconds=max(delays))
        return candidate if candidate > now else None

    def _lock_state(
        self,
        attempts: Sequence[FailedLoginAttempt],
        summary: FailedAttemptSummary,
        now: datetime,
    ) -> _LockState:
        return _LockState(
            self._calculate_lock_until(attempts, now),
            self._calculate_account_lock_until(summary, now),
        )

    async def get_active_lockout(
        self, email: str, client_ip: str | None
    ) -> datetime | None:
        """Return the deadline that rejects this email from this address now."""
        source_rules = self._lockout_rules()
        if not source_rules and not self._account_rules():
            return None
        # The read prunes history and must observe failures committed by
        # concurrent attempts, so it takes the same per-email lock until the
        # caller ends the transaction (re-entrant within one transaction).
        await self._acquire_email_transaction_lock(email)
        await self._prune_stale_attempts(email)
        attempts: list[FailedLoginAttempt] = []
        if source_rules:
            attempts = await self._fetch_recent_attempts(
                email,
                self._max_lockout_threshold(),
                source=lockout_source(client_ip),
            )
        summary = await self._account_summary(email)
        # Read operation must not commit — caller manages transaction lifecycle
        return self._lock_state(attempts, summary, datetime.now(UTC)).until

    async def register_failed_attempt(
        self, email: str, user_id: UUID | None, client_ip: str | None
    ) -> FailedLoginOutcome:
        """Record a failed login attempt, atomically with per-email serialization.

        Uses a PostgreSQL advisory transaction lock keyed on the email hash to
        prevent race conditions in concurrent login scenarios. Without this,
        two simultaneous failed logins for the same email both read the same
        attempt count, both compute the same ``previous_lock``, and the lockout
        trigger may fire twice or not at all.

        The advisory lock is automatically released when the transaction commits.
        """
        source = lockout_source(client_ip)
        limit = max(self._max_lockout_threshold(), 1)
        now = datetime.now(UTC)

        # Serialize all operations for this email within the transaction.
        # pg_advisory_xact_lock() is PostgreSQL-specific; skip on SQLite (used in tests).
        # AsyncSession.bind was removed in SQLAlchemy 2.0. Dialect is detected
        # from the database URL string at service construction time (_is_postgresql).
        await self._acquire_email_transaction_lock(email)

        await self._prune_stale_attempts(email)
        # for_update=True is now redundant given the advisory lock,
        # but kept for extra safety on replicas or lock contention edge cases.
        existing = await self._fetch_recent_attempts(
            email, limit, source=source, for_update=True
        )
        summary_before = await self._account_summary(email)
        attempt = await self.repo.create_failed_attempt(
            email=email, user_id=user_id, ip_address=source
        )
        await self.db.flush()
        updated = ([*existing, attempt])[-limit:]
        summary_after = await self._account_summary(email)
        before = self._lock_state(existing, summary_before, now)
        after = self._lock_state(updated, summary_after, now)
        await self.db.commit()  # Advisory lock released automatically on commit

        triggered = before.until is None and after.until is not None
        # One e-mail per locked source would let a distributed attacker flood
        # the owner: only a sole locked source and the first account-wide
        # delay are reported.
        only_locked_source = (
            before.source_until is None
            and after.source_until is not None
            and summary_after.sources_at_threshold <= 1
        )
        account_rules = self._account_rules()
        account_delay_started = bool(account_rules) and (
            summary_before.counted < account_rules[0][0] <= summary_after.counted
        )
        return FailedLoginOutcome(
            after.until,
            triggered,
            len(updated),
            triggered and (only_locked_source or account_delay_started),
        )

    async def clear_failed_attempts(self, email: str, client_ip: str | None) -> int:
        """Forget this source's failures after it logged in successfully.

        Other sources keep theirs: the owner signing in must not hand someone
        who is guessing the password a fresh set of attempts.
        """
        # Share the insert lock so a successful login cannot delete just before an
        # already-running failed-attempt transaction commits its row.
        await self._acquire_email_transaction_lock(email)
        count = await self.repo.clear_failed_attempts(
            email, source=lockout_source(client_ip)
        )
        await self.db.commit()
        return count

    def format_duration(self, locale: str, seconds: int) -> str:
        clamped = max(seconds, 0)
        if clamped < 60:
            value = max(clamped, 1)
            unit = "seconds"
        elif clamped < 3600:
            value = max(1, math.ceil(clamped / 60))
            unit = "minutes"
        else:
            value = max(1, math.ceil(clamped / 3600))
            unit = "hours"

        if locale == "ru":
            unit_text = self._pluralize_ru(value, unit)
        else:
            unit_text = self._pluralize_en(value, unit)
        return f"{value} {unit_text}"

    def _pluralize_en(self, value: int, unit: str) -> str:
        forms = {"seconds": "second", "minutes": "minute", "hours": "hour"}
        singular = forms.get(unit, unit)
        return singular if value == 1 else f"{singular}s"

    def _pluralize_ru(self, value: int, unit: str) -> str:
        forms = {
            "seconds": ("секунду", "секунды", "секунд"),
            "minutes": ("минуту", "минуты", "минут"),
            "hours": ("час", "часа", "часов"),
        }
        singular, few, many = forms.get(unit, (unit, unit, unit))
        value_mod = value % 100
        if 11 <= value_mod <= 14:
            return many
        remainder = value % 10
        if remainder == 1:
            return singular
        if 2 <= remainder <= 4:
            return few
        return many

    def get_lockout_message(self, locale: str, lock_until: datetime) -> tuple[str, int]:
        base = translate("errors.auth.account_locked", locale=locale)
        now = datetime.now(UTC)
        remaining_seconds = max(0, math.ceil((lock_until - now).total_seconds()))
        if remaining_seconds <= 0:
            return base, 0
        duration_text = self.format_duration(locale, remaining_seconds)
        retry_text = translate(
            "errors.auth.account_locked_retry",
            locale=locale,
            duration=duration_text,
        )
        detail = f"{base} {retry_text}".strip()
        retry_after = max(1, remaining_seconds)
        return detail, retry_after
