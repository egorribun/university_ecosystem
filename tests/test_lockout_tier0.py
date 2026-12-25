"""Behavioral Tier0 tests for lockout policy boundaries."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import pytest

from tests.helpers.async_events import wait_for_task_event

_CLIENT_IP = "192.0.2.1"


def _attempt(attempted_at: datetime) -> SimpleNamespace:
    return SimpleNamespace(attempted_at=attempted_at)


def test_lockout_rules_discard_invalid_entries_and_sort_thresholds(monkeypatch) -> None:
    from app.core.config import settings
    from app.services.auth.lockout import LockoutService

    monkeypatch.setattr(
        settings.security,
        "auth_lockout_thresholds",
        "bad, 5:20, 2:x, 0:3, 2:10, :4",
    )

    service = LockoutService(AsyncMock())

    assert service._lockout_rules() == [(2, 10), (5, 20)]
    assert service._max_lockout_threshold() == 5


def test_lockout_rules_accept_sequence_settings(monkeypatch) -> None:
    from app.core.config import settings
    from app.services.auth.lockout import LockoutService

    monkeypatch.setattr(settings.security, "auth_lockout_thresholds", ["", 3, "4:8"])

    service = LockoutService(AsyncMock())

    assert service._lockout_rules() == [(4, 8)]


@pytest.mark.parametrize(
    ("raw", "rules"),
    [
        ("1:1", [(1, 1)]),
        ("3:300,,5:100", [(3, 300), (5, 100)]),
        ("5:100,3:300", [(3, 300), (5, 100)]),
        ("2:0,0:2", []),
    ],
    ids=["smallest-rule", "empty-entry-skipped", "threshold-order", "zero-values"],
)
def test_lockout_rules_keep_every_usable_entry(monkeypatch, raw, rules) -> None:
    from app.core.config import settings
    from app.services.auth.lockout import LockoutService

    monkeypatch.setattr(settings.security, "auth_lockout_thresholds", raw)

    assert LockoutService(AsyncMock())._lockout_rules() == rules


def test_deadlines_are_reported_in_utc_whatever_the_host_zone(monkeypatch) -> None:
    from app.core.config import settings
    from app.services.auth.lockout import LockoutService

    class HostZoned(datetime):
        """A timestamp read on a host seven hours ahead of UTC."""

        def astimezone(self, tz=None):
            return super().astimezone(tz or timezone(timedelta(hours=7)))

    monkeypatch.setattr(settings.security, "auth_lockout_thresholds", "1:30")
    newest = HostZoned(2026, 7, 23, 11, 59, 59, tzinfo=UTC)

    lock_until = LockoutService(AsyncMock())._calculate_lock_until(
        [_attempt(newest)], datetime(2026, 7, 23, 12, tzinfo=UTC)
    )

    assert lock_until == newest + timedelta(seconds=30)
    assert lock_until.utcoffset() == timedelta(0)


@pytest.mark.parametrize(
    ("rules", "deadline"),
    [
        ("2:10,3:20", datetime(2026, 7, 23, 12, 0, 19, tzinfo=UTC)),
        ("2:300,3:20", datetime(2026, 7, 23, 12, 4, 59, tzinfo=UTC)),
    ],
)
def test_calculate_lock_until_normalizes_naive_time_and_keeps_longest_window(
    monkeypatch, rules, deadline
) -> None:
    from app.core.config import settings
    from app.services.auth.lockout import LockoutService

    monkeypatch.setattr(settings.security, "auth_lockout_thresholds", rules)
    service = LockoutService(AsyncMock())
    now = datetime(2026, 7, 23, 12, tzinfo=UTC)

    lock_until = service._calculate_lock_until(
        [
            _attempt(datetime(2026, 7, 23, 11, 59, 55)),
            _attempt(datetime(2026, 7, 23, 11, 59, 58)),
            _attempt(datetime(2026, 7, 23, 11, 59, 59)),
        ],
        now,
    )

    assert lock_until == deadline


def test_calculate_lock_until_skips_unmet_and_expired_rules(monkeypatch) -> None:
    from app.core.config import settings
    from app.services.auth.lockout import LockoutService

    monkeypatch.setattr(settings.security, "auth_lockout_thresholds", "2:10")
    service = LockoutService(AsyncMock())
    now = datetime(2026, 7, 23, 12, tzinfo=UTC)

    assert (
        service._calculate_lock_until(
            [_attempt(datetime(2026, 7, 23, 11, 59, 59))],
            now,
        )
        is None
    )
    assert (
        service._calculate_lock_until(
            [
                _attempt(now - timedelta(seconds=20)),
                _attempt(now - timedelta(seconds=19)),
            ],
            now,
        )
        is None
    )


def test_calculate_lock_until_anchors_on_newest_attempt_closing_oldest_bypass(
    monkeypatch,
) -> None:
    """An old failure in the 24h window must not disable lockouts for fresh bursts."""
    from app.core.config import settings
    from app.services.auth.lockout import LockoutService

    monkeypatch.setattr(
        settings.security, "auth_lockout_thresholds", "5:30,8:300,10:3600"
    )
    service = LockoutService(AsyncMock())
    now = datetime(2026, 7, 23, 14, 0, 0, tzinfo=UTC)

    # 1 stale failure 2 hours ago + 4 fresh failures right now = 5 failures total
    attempts = [
        _attempt(now - timedelta(hours=2)),
        _attempt(now - timedelta(seconds=3)),
        _attempt(now - timedelta(seconds=2)),
        _attempt(now - timedelta(seconds=1)),
        _attempt(now),
    ]
    assert service._calculate_lock_until(attempts, now) == now + timedelta(seconds=30)

    # 9 failures 2 hours ago + 1 new failure right now = 10 failures total -> full 3600s lock
    burst_after_expiry = [
        *[_attempt(now - timedelta(hours=2) + timedelta(seconds=i)) for i in range(9)],
        _attempt(now),
    ]
    assert service._calculate_lock_until(burst_after_expiry, now) == now + timedelta(
        seconds=3600
    )


@pytest.mark.asyncio
async def test_prune_stale_attempts_flushes_transaction(monkeypatch) -> None:
    from app.core.config import settings
    from app.services.auth.lockout import LockoutService

    monkeypatch.setattr(settings.security, "auth_lockout_thresholds", "2:10")
    monkeypatch.setattr(settings.security, "auth_lockout_history_minutes", 5)
    db = AsyncMock()
    service = LockoutService(db)
    service.repo.prune_stale_failed_attempts = AsyncMock()

    await service._prune_stale_attempts("stale@example.com")

    service.repo.prune_stale_failed_attempts.assert_awaited_once()
    db.flush.assert_awaited_once()


@pytest.mark.asyncio
async def test_fetch_recent_attempts_clamps_limit_and_reverses_db_order(
    monkeypatch,
) -> None:
    from app.core.config import settings
    from app.services.auth.lockout import LockoutService

    monkeypatch.setattr(settings.security, "auth_lockout_thresholds", "2:10")
    service = LockoutService(AsyncMock())
    first = _attempt(datetime.now(UTC) - timedelta(seconds=2))
    second = _attempt(datetime.now(UTC) - timedelta(seconds=1))
    service.repo.get_failed_attempts = AsyncMock(return_value=[first, second])

    attempts = await service._fetch_recent_attempts(
        "ordered@example.com", 0, source=_CLIENT_IP
    )

    assert attempts == [second, first]
    service.repo.get_failed_attempts.assert_awaited_once_with(
        "ordered@example.com", 1, source=_CLIENT_IP
    )
    service.repo.get_failed_attempts.reset_mock()

    await service._fetch_recent_attempts("ordered@example.com", 2, source=_CLIENT_IP)

    service.repo.get_failed_attempts.assert_awaited_once_with(
        "ordered@example.com", 2, source=_CLIENT_IP
    )


@pytest.mark.asyncio
async def test_prune_stale_attempts_skips_when_history_is_disabled(monkeypatch) -> None:
    from app.core.config import settings
    from app.services.auth.lockout import LockoutService

    monkeypatch.setattr(settings.security, "auth_lockout_thresholds", "2:10")
    monkeypatch.setattr(settings.security, "auth_lockout_history_minutes", 0)
    service = LockoutService(AsyncMock())
    service.repo.prune_stale_failed_attempts = AsyncMock()

    await service._prune_stale_attempts("no-history@example.com")

    service.repo.prune_stale_failed_attempts.assert_not_awaited()


@pytest.mark.asyncio
async def test_get_active_lockout_prunes_and_reads_recent_attempts(monkeypatch) -> None:
    from app.core.config import settings
    from app.services.auth.lockout import LockoutService

    monkeypatch.setattr(settings.security, "auth_lockout_thresholds", "1:10")
    monkeypatch.setattr(settings.security, "auth_lockout_account_thresholds", "")
    service = LockoutService(AsyncMock())
    service._prune_stale_attempts = AsyncMock()
    service._fetch_recent_attempts = AsyncMock(
        return_value=[_attempt(datetime.now(UTC))]
    )

    lock_until = await service.get_active_lockout("active@example.com", _CLIENT_IP)

    assert lock_until is not None
    service._prune_stale_attempts.assert_awaited_once_with("active@example.com")
    service._fetch_recent_attempts.assert_awaited_once_with(
        "active@example.com", 1, source=_CLIENT_IP
    )


@pytest.mark.asyncio
async def test_get_active_lockout_without_rules_does_not_query_repository(
    monkeypatch,
) -> None:
    from app.core.config import settings
    from app.services.auth.lockout import LockoutService

    monkeypatch.setattr(settings.security, "auth_lockout_thresholds", "invalid")
    monkeypatch.setattr(settings.security, "auth_lockout_account_thresholds", "")
    service = LockoutService(AsyncMock())
    service.repo.get_failed_attempts = AsyncMock()

    assert await service.get_active_lockout("no-rules@example.com", _CLIENT_IP) is None
    assert service._max_lockout_threshold() == 0
    service.repo.get_failed_attempts.assert_not_awaited()


def test_expired_lockout_message_returns_base_without_retry(monkeypatch) -> None:
    from app.core.config import settings
    from app.services.auth.lockout import LockoutService

    monkeypatch.setattr(settings.security, "auth_lockout_thresholds", "2:10")
    service = LockoutService(AsyncMock())

    with patch(
        "app.services.auth.lockout.translate", return_value="Account locked"
    ) as translate:
        detail, retry_after = service.get_lockout_message(
            "en", datetime.now(UTC) - timedelta(seconds=1)
        )

    assert detail == "Account locked"
    assert retry_after == 0
    translate.assert_called_once_with("errors.auth.account_locked", locale="en")


@pytest.mark.parametrize(
    ("locale", "seconds", "expected"),
    [
        ("en", 0, "1 second"),
        ("en", 1, "1 second"),
        ("en", 2, "2 seconds"),
        ("en", 60, "1 minute"),
        ("en", 61, "2 minutes"),
        ("en", 3600, "1 hour"),
        ("en", 3601, "2 hours"),
        ("ru", 11, "11 секунд"),
        ("ru", 21, "21 секунду"),
        ("ru", 22, "22 секунды"),
        ("ru", 25, "25 секунд"),
        ("ru", 4, "4 секунды"),
        ("ru", 14, "14 секунд"),
        ("ru", 111 * 3600, "111 часов"),
    ],
)
def test_format_duration_covers_english_and_russian_plural_rules(
    locale: str, seconds: int, expected: str, monkeypatch
) -> None:
    from app.core.config import settings
    from app.services.auth.lockout import LockoutService

    monkeypatch.setattr(settings.security, "auth_lockout_thresholds", "2:10")
    service = LockoutService(AsyncMock())

    assert service.format_duration(locale, seconds) == expected

    assert service._pluralize_en(1, "days") == "days"
    assert service._pluralize_ru(1, "days") == "days"


def test_the_lockout_message_names_the_time_left_in_the_request_language(
    monkeypatch,
) -> None:
    from app.core.localization import translate
    from app.services.auth import lockout

    now = datetime(2026, 7, 23, 12, tzinfo=UTC)

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2026, 7, 23, 12, tzinfo=UTC)

    monkeypatch.setattr(lockout, "datetime", Clock)
    service = lockout.LockoutService(AsyncMock())

    for locale, seconds, duration in (("en", 1, "1 second"), ("ru", 90, "2 минуты")):
        detail, retry_after = service.get_lockout_message(
            locale, now + timedelta(seconds=seconds)
        )
        assert retry_after == seconds
        assert detail == " ".join(
            (
                translate("errors.auth.account_locked", locale=locale),
                translate(
                    "errors.auth.account_locked_retry",
                    locale=locale,
                    duration=duration,
                ),
            )
        )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "operation",
    [
        lambda service, email: service.claim_owner_alert(email, uuid4()),
        lambda service, email: service.release_owner_alert(email),
        lambda service, email: service.clear_failed_attempts(email, _CLIENT_IP),
    ],
    ids=["claim", "release", "clear"],
)
async def test_every_change_to_the_history_locks_that_email_first(operation) -> None:
    from app.services.auth.lockout import LockoutService

    calls = AsyncMock()
    service = LockoutService(calls.db)
    service._is_postgresql = True
    service.repo = calls.repo
    calls.repo.get_failed_attempts.return_value = []

    await operation(service, "locked@example.com")

    calls.db.execute.assert_awaited_once()
    assert calls.db.execute.await_args.args[1] == {"email": "locked@example.com"}
    # The lock is the first statement: nothing is read or written before it.
    assert calls.mock_calls[0][0] == "db.execute"


def test_active_lockout_message_includes_retry_details(monkeypatch) -> None:
    from app.core.config import settings
    from app.services.auth.lockout import LockoutService

    monkeypatch.setattr(settings.security, "auth_lockout_thresholds", "2:10")
    service = LockoutService(AsyncMock())

    with patch(
        "app.services.auth.lockout.translate",
        side_effect=["Account locked", "Try again in 2 minutes"],
    ) as translate:
        detail, retry_after = service.get_lockout_message(
            "en", datetime.now(UTC) + timedelta(seconds=61)
        )

    assert detail == "Account locked Try again in 2 minutes"
    assert retry_after >= 1
    assert translate.call_count == 2


@pytest.mark.asyncio
async def test_register_failed_attempt_uses_postgres_advisory_lock(monkeypatch) -> None:
    from sqlalchemy.dialects import postgresql
    from sqlalchemy.sql.elements import TextClause

    from app.core.config import settings
    from app.services.auth.lockout import LockoutService

    monkeypatch.setattr(settings.security, "auth_lockout_thresholds", "1:30")
    monkeypatch.setattr(settings.security, "auth_lockout_account_thresholds", "")
    db = AsyncMock()
    service = LockoutService(db)
    service._is_postgresql = True
    service._prune_stale_attempts = AsyncMock()
    service._fetch_recent_attempts = AsyncMock(return_value=[])
    attempt = _attempt(datetime.now(UTC))
    service.repo.create_failed_attempt = AsyncMock(return_value=attempt)

    email = "postgres@example.com"
    lock_until, triggered, count = await service.register_failed_attempt(
        email, None, _CLIENT_IP
    )

    assert lock_until is not None
    assert triggered is True
    assert count == 1
    db.execute.assert_awaited_once()
    execute_call = db.execute.await_args
    assert execute_call is not None
    assert len(execute_call.args) == 2, "postgres_advisory_lock_binding_argument_count"
    statement, parameters = execute_call.args
    assert isinstance(statement, TextClause), "postgres_advisory_lock_text_clause"
    compiled = statement.compile(dialect=postgresql.dialect())
    assert set(compiled.params) == {"email"}, "postgres_advisory_lock_named_bind"
    assert str(statement).lower().startswith("select pg_advisory_xact_lock(")
    assert parameters == {"email": email}, "postgres_advisory_lock_email_binding"
    db.flush.assert_awaited_once()
    db.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_register_failed_attempt_skips_postgres_lock_for_sqlite(
    monkeypatch,
) -> None:
    from app.core.config import settings
    from app.services.auth.lockout import LockoutService

    monkeypatch.setattr(settings.security, "auth_lockout_thresholds", "1:30")
    monkeypatch.setattr(settings.security, "auth_lockout_account_thresholds", "")
    db = AsyncMock()
    service = LockoutService(db)
    service._is_postgresql = False
    service._prune_stale_attempts = AsyncMock()
    service._fetch_recent_attempts = AsyncMock(return_value=[])
    service.repo.create_failed_attempt = AsyncMock(
        return_value=_attempt(datetime.now(UTC))
    )

    await service.register_failed_attempt("sqlite@example.com", None, _CLIENT_IP)

    db.execute.assert_not_awaited()
    db.flush.assert_awaited_once()
    db.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_clear_failed_attempts_commits_and_returns_count(monkeypatch) -> None:
    from app.core.config import settings
    from app.services.auth.lockout import LockoutService

    monkeypatch.setattr(settings.security, "auth_lockout_thresholds", "2:10")
    db = AsyncMock()
    service = LockoutService(db)
    service.repo.clear_failed_attempts = AsyncMock(return_value=4)

    count = await service.clear_failed_attempts("clear@example.com", _CLIENT_IP)

    assert count == 4
    service.repo.clear_failed_attempts.assert_awaited_once_with(
        "clear@example.com", source=_CLIENT_IP
    )
    db.commit.assert_awaited_once()


class _FakePostgresLockoutSession:
    def __init__(self, advisory_lock: asyncio.Lock) -> None:
        self.advisory_lock = advisory_lock
        self.has_lock = False

    async def execute(self, statement, _parameters=None) -> None:
        assert "pg_advisory_xact_lock" in str(statement)
        await self.advisory_lock.acquire()
        self.has_lock = True

    async def flush(self) -> None:
        return None

    async def commit(self) -> None:
        if self.has_lock:
            self.advisory_lock.release()
            self.has_lock = False


class _InterleavedLockoutRepository:
    def __init__(self) -> None:
        self.rows: list[tuple[str, SimpleNamespace]] = []
        self.insert_started = asyncio.Event()
        self.allow_insert = asyncio.Event()
        self.clear_started = asyncio.Event()

    async def prune_stale_failed_attempts(self, _email, _cutoff) -> None:
        return None

    async def get_failed_attempts(self, email: str, limit: int, *, source: str):
        assert source == _CLIENT_IP
        matches = [attempt for row_email, attempt in self.rows if row_email == email]
        return sorted(matches, key=lambda item: item.attempted_at, reverse=True)[:limit]

    async def create_failed_attempt(
        self, *, email: str, user_id, ip_address: str
    ) -> SimpleNamespace:
        self.insert_started.set()
        await self.allow_insert.wait()
        attempt = _attempt(datetime.now(UTC))
        self.rows.append((email, attempt))
        return attempt

    async def clear_failed_attempts(self, email: str, *, source: str) -> int:
        assert source == _CLIENT_IP
        self.clear_started.set()
        before = len(self.rows)
        self.rows = [
            (row_email, row) for row_email, row in self.rows if row_email != email
        ]
        return before - len(self.rows)


@pytest.mark.asyncio
async def test_successful_clear_serializes_after_inflight_failed_attempt(
    monkeypatch,
) -> None:
    """A success clear must not miss a failed attempt already in its locked insert."""
    from app.core.config import settings
    from app.services.auth.lockout import LockoutService

    monkeypatch.setattr(settings.security, "auth_lockout_thresholds", "1:30")
    monkeypatch.setattr(settings.security, "auth_lockout_account_thresholds", "")
    monkeypatch.setattr(settings.security, "auth_lockout_history_minutes", 0)
    advisory_lock = asyncio.Lock()
    repository = _InterleavedLockoutRepository()

    failed_service = LockoutService(_FakePostgresLockoutSession(advisory_lock))
    failed_service._is_postgresql = True
    failed_service.repo = repository
    clear_service = LockoutService(_FakePostgresLockoutSession(advisory_lock))
    clear_service._is_postgresql = True
    clear_service.repo = repository

    async with asyncio.TaskGroup() as tasks:
        failed_attempt = tasks.create_task(
            failed_service.register_failed_attempt("race@example.com", None, _CLIENT_IP)
        )
        try:
            await wait_for_task_event(failed_attempt, repository.insert_started)
            successful_clear = tasks.create_task(
                clear_service.clear_failed_attempts("race@example.com", _CLIENT_IP)
            )
            await asyncio.sleep(0)
            assert repository.clear_started.is_set() is False
            assert successful_clear.done() is False
        finally:
            repository.allow_insert.set()

    assert successful_clear.result() == 1
    assert repository.rows == []


@pytest.mark.parametrize(
    ("client_ip", "source"),
    [
        (None, "unknown"),
        ("", "unknown"),
        ("not-an-address", "unknown"),
        (" 192.0.2.1 ", "192.0.2.1"),
        ("::ffff:192.0.2.1", "192.0.2.1"),
        ("2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"),
    ],
)
def test_the_source_of_a_failure(client_ip, source) -> None:
    from app.services.auth.lockout import lockout_source

    assert lockout_source(client_ip) == source


def _failure(email: str, source: str, age_seconds: int = 0):
    from app.models import FailedLoginAttempt

    return FailedLoginAttempt(
        email=email,
        ip_address=source,
        attempted_at=datetime.now(UTC) - timedelta(seconds=age_seconds),
    )


@pytest.mark.parametrize(
    ("source_rules", "account_rules", "counted"),
    [
        ("3:60", "10:30", 3 + 2),
        ("30:60", "4:30", 3 + 2),
        ("", "4:30", 3 + 2),
        ("1:60", "4:30", 1 + 1),
        ("3:60", "1:30", 1 + 1),
        ("3:60", "", 0),
    ],
    ids=[
        "source-rule-caps",
        "account-rule-caps",
        "no-source-rule",
        "one-per-source",
        "cap-never-zero",
        "no-account-rule",
    ],
)
async def test_one_source_adds_only_a_capped_share_to_the_account(
    db_session, monkeypatch, source_rules, account_rules, counted
) -> None:
    from app.core.config import settings
    from app.services.auth.lockout import OWNER_ALERT_MARKER, LockoutService

    monkeypatch.setattr(settings.security, "auth_lockout_thresholds", source_rules)
    monkeypatch.setattr(
        settings.security, "auth_lockout_account_thresholds", account_rules
    )
    email = f"{uuid4().hex}@example.com"
    other = f"{uuid4().hex}@example.com"
    db_session.add_all(
        [_failure(email, "192.0.2.1") for _ in range(9)]
        + [_failure(email, "192.0.2.2") for _ in range(2)]
        + [_failure(email, OWNER_ALERT_MARKER), _failure(other, "192.0.2.3")]
    )
    await db_session.commit()

    summary = await LockoutService(db_session)._account_summary(email)

    assert summary.counted == counted


async def test_a_locked_address_stays_locked_and_the_others_do_not_wait(
    db_session, monkeypatch
) -> None:
    from app.core.config import settings
    from app.services.auth.lockout import LockoutService

    monkeypatch.setattr(settings.security, "auth_lockout_thresholds", "2:600")
    monkeypatch.setattr(settings.security, "auth_lockout_account_thresholds", "50:600")
    monkeypatch.setattr(settings.security, "auth_lockout_history_minutes", 60)
    email = f"{uuid4().hex}@example.com"
    other = f"{uuid4().hex}@example.com"
    service = LockoutService(db_session)

    first = await service.register_failed_attempt(email, None, "192.0.2.1")
    second = await service.register_failed_attempt(email, None, "192.0.2.1")
    third = await service.register_failed_attempt(email, None, "192.0.2.1")

    assert first == (None, False, 1)
    assert second[1:] == (True, 2)
    assert third == (second[0], False, 2)
    assert await service.get_active_lockout(email, "192.0.2.1") == second[0]
    assert await service.get_active_lockout(email, "192.0.2.2") is None
    assert await service.get_active_lockout(other, "192.0.2.1") is None
    assert await service.clear_failed_attempts(email, "192.0.2.2") == 0
    assert await service.clear_failed_attempts(email, "192.0.2.1") == 2
    assert await service.get_active_lockout(email, "192.0.2.1") is None


async def test_failures_older_than_the_history_are_forgotten(
    db_session, monkeypatch
) -> None:
    from app.core.config import settings
    from app.services.auth.lockout import LockoutService

    monkeypatch.setattr(settings.security, "auth_lockout_history_minutes", 1)
    email = f"{uuid4().hex}@example.com"
    db_session.add_all(
        [_failure(email, "192.0.2.1", 90), _failure(email, "192.0.2.2", 30)]
    )
    await db_session.commit()
    service = LockoutService(db_session)

    await service._prune_stale_attempts(email)

    left = await service.repo.get_failed_attempts(email, 10)
    assert [row.ip_address for row in left] == ["192.0.2.2"]


async def test_the_owner_is_alerted_once_a_day_and_again_after_a_release(
    db_session, user_factory
) -> None:
    from app.services.auth.lockout import OWNER_ALERT_MARKER, LockoutService

    user = await user_factory()
    email, user_id = user.email, user.id
    service = LockoutService(db_session)

    assert await service.claim_owner_alert(email, user_id) is True
    assert await service.claim_owner_alert(email, user_id) is False
    [mark] = await service.repo.get_failed_attempts(email, 5)
    assert (mark.ip_address, mark.user_id) == (OWNER_ALERT_MARKER, user_id)

    mark.attempted_at = datetime.now(UTC) - timedelta(hours=23, minutes=59)
    await db_session.commit()
    assert await service.claim_owner_alert(email, user_id) is False

    await service.release_owner_alert(email)
    assert await service.claim_owner_alert(email, user_id) is True
    db_session.add(_failure(email, "192.0.2.1"))
    [mark] = await service.repo.get_failed_attempts(email, 5, source=OWNER_ALERT_MARKER)
    mark.attempted_at = datetime.now(UTC) - timedelta(hours=24, seconds=1)
    await db_session.commit()
    assert await service.claim_owner_alert(email, user_id) is True


@pytest.mark.parametrize(
    ("seconds_left", "remaining"), [(90, 90), (0.5, 1), (0, 0), (-5, 0)]
)
def test_the_message_counts_whole_seconds_left(
    monkeypatch, seconds_left, remaining
) -> None:
    from app.services.auth import lockout

    class Frozen(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2026, 7, 23, 12, tzinfo=tz)

    monkeypatch.setattr(lockout, "datetime", Frozen)
    deadline = datetime(2026, 7, 23, 12, tzinfo=UTC) + timedelta(seconds=seconds_left)

    message, left = lockout.LockoutService(AsyncMock()).get_lockout_message(
        "en", deadline
    )

    assert left == remaining
    assert message.startswith(
        lockout.translate("errors.auth.account_locked", locale="en")
    )
    assert message.endswith(("minutes.", "second.")) is bool(remaining)
