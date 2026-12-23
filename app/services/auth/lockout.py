from __future__ import annotations

import ipaddress
import math
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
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
from app.services.auth.known_devices import DeviceClaim, KnownDevices

logger = get_logger(__name__)

# Recorded when no IP address can be read from the request, so that those
# requests share one source instead of escaping the lockout (ADR-063).
UNKNOWN_SOURCE = "unknown"
# An IPv6 host is normally given a whole /64 and can rotate addresses inside it.
_IPV6_SOURCE_PREFIX = 64
# Stored in place of a source on the row that remembers an account's last lockout
# e-mail. No address maps to it, and no rule counts it.
OWNER_ALERT_MARKER = "owner-alert"
# At most one lockout e-mail per account in this period, from any addresses.
_OWNER_ALERT_COOLDOWN = timedelta(hours=24)


def lockout_source(client_ip: str | None) -> str:
    """Return the source that failed logins from ``client_ip`` count against."""
    try:
        address = ipaddress.ip_address(str(client_ip).strip())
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
    values: Sequence[object] = raw.split(",") if isinstance(raw, str) else raw
    tokens = [str(value).strip() for value in values]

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
    return sorted(rules)


class LockoutService:
    def __init__(self, db: AsyncDatabaseSession) -> None:
        self.db = db
        self.repo = AuthRepository(db)
        self.devices = KnownDevices(db)
        # Detect PostgreSQL dialect from the database URL at construction time.
        # AsyncSession.bind was removed in SQLAlchemy 2.0; we must not access it.
        try:
            url = make_url(app.core.config.settings.database_url)
            self._is_postgresql = url.get_backend_name() == "postgresql"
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
        self, email: str, limit: int, *, source: str
    ) -> list[FailedLoginAttempt]:
        attempts = await self.repo.get_failed_attempts(
            email, max(limit, 1), source=source
        )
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
            return FailedAttemptSummary(0, None)
        cap = account_rules[0][0] - 1
        source_rules = self._lockout_rules()
        if source_rules:
            cap = min(cap, source_rules[0][0])
        cap = max(cap, 1)
        return await self.repo.summarize_failed_attempts(
            email, source_cap=cap, ignored_source=OWNER_ALERT_MARKER
        )

    async def _known_mark(self, device: DeviceClaim | None) -> UUID | None:
        """Return the live mark of a device that has signed in to the account."""
        return await self.devices.find(device) if device else None

    async def _delay_summary(
        self, email: str, mark: UUID | None
    ) -> FailedAttemptSummary:
        """Summarize the failures that delay this caller: none for a known device."""
        if mark:
            return FailedAttemptSummary(0, None)
        return await self._account_summary(email)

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
        total = len(attempts)
        lock_until: datetime | None = None
        for threshold, seconds in self._lockout_rules():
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

    def _active_lock_until(
        self,
        attempts: Sequence[FailedLoginAttempt],
        summary: FailedAttemptSummary,
        now: datetime,
    ) -> datetime | None:
        """Return the later of the source lock and the account delay."""
        deadlines = (
            self._calculate_lock_until(attempts, now),
            self._calculate_account_lock_until(summary, now),
        )
        return max(filter(None, deadlines), default=None)

    async def get_active_lockout(
        self,
        email: str,
        client_ip: str | None,
        device: DeviceClaim | None = None,
    ) -> datetime | None:
        """Return the deadline that rejects this email from this address now.

        A device that has signed in to the account does not wait for the
        account-wide delay; the lock of its own address applies to it.
        """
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
        summary = await self._delay_summary(email, await self._known_mark(device))
        # Read operation must not commit — caller manages transaction lifecycle
        return self._active_lock_until(attempts, summary, datetime.now(UTC))

    async def register_failed_attempt(
        self,
        email: str,
        user_id: UUID | None,
        client_ip: str | None,
        device: DeviceClaim | None = None,
    ) -> tuple[datetime | None, bool, int]:
        """Record a failed login attempt, atomically with per-email serialization.

        Returns the deadline of the lock that answers this failure, whether this
        failure started it, and the retained failures of this source.

        A failure that finds a lock already active records nothing and returns
        that lock's deadline, which is what a correct password is told at the
        same moment. Parallel guesses therefore cannot be told apart, add no
        rows and do not extend the lock.

        Uses a PostgreSQL advisory transaction lock keyed on the email hash to
        prevent race conditions in concurrent login scenarios. The advisory lock
        is automatically released when the transaction commits.
        """
        source = lockout_source(client_ip)
        limit = max(self._max_lockout_threshold(), 1)

        # Serialize all operations for this email within the transaction.
        # pg_advisory_xact_lock() is PostgreSQL-specific; skip on SQLite (used in tests).
        # AsyncSession.bind was removed in SQLAlchemy 2.0. Dialect is detected
        # from the database URL string at service construction time (_is_postgresql).
        await self._acquire_email_transaction_lock(email)

        await self._prune_stale_attempts(email)
        existing = await self._fetch_recent_attempts(email, limit, source=source)
        # Read under the lock: a mark that reached its limit meanwhile is gone.
        mark = await self._known_mark(device)
        summary = await self._delay_summary(email, mark)
        # Read the clock after the per-email lock: a failure that waited for it
        # must see the lock that another failure started meanwhile.
        now = datetime.now(UTC)
        active = self._active_lock_until(existing, summary, now)
        if active:
            await self.db.commit()  # Advisory lock released automatically on commit
            return active, False, len(existing)

        attempt = await self.repo.create_failed_attempt(
            email=email, user_id=user_id, ip_address=source
        )
        await self.db.flush()
        if mark:
            await self.devices.count_failure(mark)
        updated = ([*existing, attempt])[-limit:]
        summary = await self._delay_summary(email, mark)
        lock_until = self._active_lock_until(updated, summary, now)
        await self.db.commit()
        return lock_until, lock_until is not None, len(updated)

    async def claim_owner_alert(self, email: str, user_id: UUID) -> bool:
        """Reserve this account's lockout e-mail for the cooldown period.

        False when one was already claimed within it, by any address or
        instance. The first claim of a period always succeeds.
        """
        await self._acquire_email_transaction_lock(email)
        since = datetime.now(UTC) - _OWNER_ALERT_COOLDOWN
        latest = await self.repo.get_failed_attempts(
            email, 1, source=OWNER_ALERT_MARKER
        )
        claimed = (
            not latest or self._normalize_timestamp(latest[0].attempted_at) <= since
        )
        if claimed:
            await self.repo.create_failed_attempt(
                email=email, user_id=user_id, ip_address=OWNER_ALERT_MARKER
            )
        await self.db.commit()
        return claimed

    async def release_owner_alert(self, email: str) -> None:
        """Undo a claim whose e-mail was not queued, so the next lock sends it."""
        await self._acquire_email_transaction_lock(email)
        await self.repo.clear_failed_attempts(email, source=OWNER_ALERT_MARKER)
        await self.db.commit()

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
        clamped = max(seconds, 1)
        if clamped < 60:
            value, unit = clamped, "seconds"
        elif clamped < 3600:
            value, unit = math.ceil(clamped / 60), "minutes"
        else:
            value, unit = math.ceil(clamped / 3600), "hours"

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
        if value % 100 // 10 == 1:  # the teens take the "many" form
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
        remaining_seconds = math.ceil((lock_until - now).total_seconds())
        if remaining_seconds <= 0:
            return base, 0
        duration_text = self.format_duration(locale, remaining_seconds)
        retry_text = translate(
            "errors.auth.account_locked_retry",
            locale=locale,
            duration=duration_text,
        )
        return f"{base} {retry_text}".strip(), remaining_seconds
