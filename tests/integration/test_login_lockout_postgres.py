"""Parallel login guesses on the real PostgreSQL per-email lock (ADR-063)."""

from __future__ import annotations

import asyncio
import json
import signal
from collections.abc import AsyncIterator, Iterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from fastapi import BackgroundTasks, HTTPException, Request
from sqlalchemy import create_engine, event, select, text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app.core.config import settings
from app.core.localization import translate
from app.models import FailedLoginAttempt, KnownLoginDevice
from app.models import auth as auth_models
from app.repositories.unit_of_work import uow_from_session
from app.services.auth import credential_validator, known_devices, lockout
from app.services.auth.credential_validator import CredentialValidator
from app.services.auth.known_devices import DeviceClaim, KnownDevices
from app.services.auth.lockout import OWNER_ALERT_MARKER, LockoutService
from tests.fixtures import owned_baseline_postgres as owned
from tests.helpers.owned_migrations import upgrade_to_head
from tests.helpers.synthetic_credentials import make_test_password

initialize_database_for_tests = owned.initialize_database_for_tests
prepare_database = owned.prepare_database
clean_database = owned.clean_database
default_database_guard = owned.default_database_guard
owned_baseline_server = owned.owned_baseline_server

pytestmark = [
    pytest.mark.integration,
    # One worker, so the module starts one owned PostgreSQL container.
    pytest.mark.xdist_group("login_lockout_postgres"),
    pytest.mark.timeout(
        300, method="signal" if hasattr(signal, "SIGALRM") else "thread"
    ),
]

# Inside the monthly partitions that the baseline migration creates.
_NOW = datetime(2027, 3, 10, 12, 0, tzinfo=UTC)
_ATTACKER_IP = "198.51.100.20"
_LOCK_SQL = text(
    "SELECT pg_advisory_xact_lock(hashtext(:email), hashtext(reverse(:email)))"
)
_WAITING_SQL = text(
    "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted"
)
# Transaction locks have no database of their own, so the waiting backend names it.
_ROW_WAITING_SQL = text(
    "SELECT count(*) FROM pg_locks JOIN pg_stat_activity USING (pid) "
    "WHERE locktype = 'transactionid' AND NOT granted "
    "AND datname = current_database()"
)


class _FrozenClock(datetime):
    @classmethod
    def now(cls, tz=None):
        return _NOW.astimezone(tz) if tz else _NOW.replace(tzinfo=None)


@pytest.fixture(autouse=True)
def lockout_policy(monkeypatch: pytest.MonkeyPatch) -> None:
    for module in (lockout, auth_models, credential_validator, known_devices):
        monkeypatch.setattr(module, "datetime", _FrozenClock)
    monkeypatch.setattr(settings, "auth_lockout_thresholds", "5:30,8:300,10:3600")
    monkeypatch.setattr(
        settings, "auth_lockout_account_thresholds", "20:10,40:30,80:60"
    )
    monkeypatch.setattr(settings, "auth_lockout_history_minutes", 1_440)
    # The service takes the advisory lock only for a PostgreSQL URL.
    monkeypatch.setattr(settings, "database_url", "postgresql+asyncpg://owned/lockout")


@asynccontextmanager
async def _database(request: pytest.FixtureRequest) -> AsyncIterator[SimpleNamespace]:
    server = request.getfixturevalue("owned_baseline_server")
    with owned.committed_baseline(server) as baseline:
        # The known devices need the table that a later revision adds.
        await asyncio.to_thread(upgrade_to_head, baseline)
        tenant, user_id = uuid4(), uuid4()
        email = f"lockout-{uuid4().hex}@example.test"
        admin = create_engine(
            baseline.url, poolclass=NullPool, connect_args={"connect_timeout": 5}
        )
        try:
            with admin.begin() as connection:
                connection.execute(
                    text("INSERT INTO tenants (id,name,slug) VALUES (:id,:name,:slug)"),
                    {"id": tenant, "name": "Lockout", "slug": uuid4().hex},
                )
                connection.execute(
                    text(
                        "INSERT INTO users (id,email,hashed_password,tenant_id,role,"
                        "is_active,email_verified_at) VALUES (:id,:email,:credential,"
                        ":tenant,'student',true,:verified)"
                    ),
                    {
                        "id": user_id,
                        "email": email,
                        "credential": f"!{uuid4()}",
                        "tenant": tenant,
                        "verified": _NOW,
                    },
                )
        finally:
            admin.dispose()

        engine = create_async_engine(
            baseline.url.set(drivername="postgresql+asyncpg", query={}),
            poolclass=NullPool,
            hide_parameters=True,
            connect_args={
                "timeout": 5,
                "command_timeout": 65,
                "server_settings": {
                    "lock_timeout": "60s",
                    "statement_timeout": "60s",
                    "idle_in_transaction_session_timeout": "60s",
                },
            },
        )
        try:
            yield SimpleNamespace(
                engine=engine,
                sessions=async_sessionmaker(engine, expire_on_commit=False),
                email=email,
                user_id=user_id,
                tenant_id=tenant,
            )
        finally:
            await engine.dispose()


async def _seed(db, source: str, attempted_at: datetime, count: int) -> None:
    async with db.sessions() as session:
        session.add_all(
            [
                FailedLoginAttempt(
                    email=db.email,
                    user_id=db.user_id,
                    ip_address=source,
                    attempted_at=attempted_at,
                )
                for _ in range(count)
            ]
        )
        await session.commit()


async def _stored_sources(db) -> list[str]:
    async with db.sessions() as session:
        rows = await session.scalars(
            select(FailedLoginAttempt.ip_address).where(
                FailedLoginAttempt.email == db.email
            )
        )
        return sorted(rows.all())


async def _wait_for_queue(db, size: int) -> None:
    async with asyncio.timeout(30):
        while True:
            async with db.engine.connect() as connection:
                if await connection.scalar(_WAITING_SQL) == size:
                    return
            await asyncio.sleep(0.05)


@asynccontextmanager
async def _held_lock(db) -> AsyncIterator[None]:
    """Make every lockout decision of the email queue until the block ends."""
    async with db.engine.connect() as blocker, blocker.begin():
        await blocker.execute(_LOCK_SQL, {"email": db.email})
        yield


async def _guess(db, address: str, password: str) -> Any:
    user = SimpleNamespace(
        id=db.user_id,
        hashed_password=f"!{uuid4()}",
        email_verified_at=_NOW,
        full_name="Owner",
        tenant_id=db.tenant_id,
        mfa_epoch=0,
    )
    session_manager = MagicMock()
    session_manager.extract_client_info.return_value = (address, "pytest")
    request = Request(
        {
            "type": "http",
            "headers": [(b"accept-language", b"en")],
            "query_string": b"",
            "path": "/auth/login",
            "method": "POST",
        }
    )
    async with db.sessions() as session:
        validator = CredentialValidator(
            uow_from_session(session),
            MagicMock(),
            SimpleNamespace(get_auth_user_by_email=AsyncMock(return_value=user)),
            LockoutService(session),
            MagicMock(),
            session_manager,
        )
        try:
            await validator.validate_credentials(
                db.email, password, request, "en", BackgroundTasks()
            )
        except HTTPException as error:
            return error.status_code, error.detail, error.headers
        return "signed in"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "correct_at", [1, 2, 4, None], ids=["first", "middle", "last", "none"]
)
@pytest.mark.parametrize("scenario", ["source_lock", "account_delay"])
async def test_queued_guesses_record_one_failure_and_answer_alike(
    request: pytest.FixtureRequest,
    monkeypatch: pytest.MonkeyPatch,
    scenario: str,
    correct_at: int | None,
) -> None:
    # All five pass the first lockout read, then queue for the lock in this order.
    # The first is wrong and starts the lock.
    correct = make_test_password()
    passwords: list[str] = []
    for position in range(5):
        passwords.append(
            correct
            if position == correct_at
            else make_test_password(excluding=(correct, *passwords))
        )

    async with _database(request) as db:
        if scenario == "source_lock":
            addresses, duration, prior = [_ATTACKER_IP] * 5, 30, 4
            await _seed(db, _ATTACKER_IP, _NOW, 4)
        else:
            addresses = [f"203.0.113.{index}" for index in range(1, 6)]
            duration, prior = 10, 20
            for index in range(1, 5):
                await _seed(db, f"192.0.2.{index}", _NOW - timedelta(seconds=11), 5)

        entered = 0
        all_entered = asyncio.Event()
        turns = {password: asyncio.Event() for password in passwords}

        async def gated_verify(password: str, _encoded: str) -> bool:
            nonlocal entered
            entered += 1
            if entered == len(passwords):
                all_entered.set()
            await asyncio.wait_for(turns[password].wait(), 60)
            return password == correct

        monkeypatch.setattr(credential_validator, "verify_password", gated_verify)
        with patch("app.tasks.email.send_lockout_alert.kick", new=AsyncMock()) as mail:
            async with asyncio.timeout(120), asyncio.TaskGroup() as group:
                guesses = [
                    group.create_task(_guess(db, address, password))
                    for address, password in zip(addresses, passwords, strict=True)
                ]
                await asyncio.wait_for(all_entered.wait(), 60)
                async with _held_lock(db):
                    for queued, password in enumerate(passwords, start=1):
                        turns[password].set()
                        await _wait_for_queue(db, queued)
        sources = await _stored_sources(db)

    locked = (
        423,
        translate("errors.auth.account_locked", locale="en"),
        {"Retry-After": str(duration)},
    )
    assert [guess.result() for guess in guesses] == [locked] * 5
    # One recorded failure, plus the marker of the one e-mail.
    assert len(sources) == prior + 2
    assert sources.count(OWNER_ALERT_MARKER) == 1
    mail.assert_awaited_once()


@pytest.mark.asyncio
async def test_claims_queued_on_one_account_send_one_email(
    request: pytest.FixtureRequest,
) -> None:
    async with _database(request) as db:

        async def claim() -> bool:
            async with db.sessions() as session:
                return await LockoutService(session).claim_owner_alert(
                    db.email, db.user_id
                )

        async with asyncio.timeout(120), asyncio.TaskGroup() as group:
            async with _held_lock(db):
                claims = [group.create_task(claim()) for _ in range(6)]
                await _wait_for_queue(db, 6)
        sources = await _stored_sources(db)

    assert sorted(task.result() for task in claims) == [False] * 5 + [True]
    assert sources == [OWNER_ALERT_MARKER]


def _nodes(node: dict[str, Any]) -> Iterator[dict[str, Any]]:
    yield node
    for child in node.get("Plans", ()):
        yield from _nodes(child)


@pytest.mark.asyncio
async def test_lockout_reads_of_one_email_use_an_index(
    request: pytest.FixtureRequest,
) -> None:
    partition = f"failed_login_attempts_{_NOW:%Y_%m}"
    async with _database(request) as db:
        await _seed(db, _ATTACKER_IP, _NOW, 200)
        async with db.sessions() as session:
            await session.execute(
                text(
                    "INSERT INTO failed_login_attempts (id,email,ip_address,attempted_at) "
                    "SELECT gen_random_uuid(), 'other-' || n || '@example.test', "
                    "'192.0.2.1', :now FROM generate_series(1, 20000) AS n"
                ),
                {"now": _NOW},
            )
            await session.execute(text("ANALYZE failed_login_attempts"))
            await session.commit()

        reads: list[tuple[str, Any]] = []

        def capture(_connection, _cursor, statement, parameters, _context, _many):
            if statement.lstrip().startswith("SELECT") and (
                "failed_login_attempts" in statement
            ):
                reads.append((statement, parameters))

        event.listen(db.engine.sync_engine, "before_cursor_execute", capture)
        try:
            async with db.sessions() as session:
                await LockoutService(session).get_active_lockout(db.email, _ATTACKER_IP)
                await session.commit()
        finally:
            event.remove(db.engine.sync_engine, "before_cursor_execute", capture)

        # The source's newest failures and the account-wide summary.
        assert len(reads) == 2
        async with db.engine.connect() as connection:
            for statement, parameters in reads:
                result = await connection.exec_driver_sql(
                    f"EXPLAIN (FORMAT JSON) {statement}", parameters
                )
                plan = result.scalar_one()
                root = (json.loads(plan) if isinstance(plan, str) else plan)[0]["Plan"]
                scans = [
                    node
                    for node in _nodes(root)
                    if node.get("Relation Name") == partition
                ]
                assert scans, root
                assert all(node["Node Type"] != "Seq Scan" for node in scans), root
                assert any("Index Name" in node for node in _nodes(root)), root


_ROW_LOCK_WAITERS_SQL = text(
    "SELECT count(*) FROM pg_stat_activity "
    "WHERE datname = current_database() AND wait_event_type = 'Lock'"
)


async def _marks(db) -> dict[str, int]:
    """Stored hash of each mark of the account, with its failures."""
    async with db.sessions() as session:
        rows = await session.execute(
            select(KnownLoginDevice.token_hash, KnownLoginDevice.failed_attempts).where(
                KnownLoginDevice.user_id == db.user_id
            )
        )
        return dict(rows.tuples().all())


async def _remember(db, claim: DeviceClaim) -> str:
    """Sign a device in and return the token its cookie received."""
    response = MagicMock()
    async with db.sessions() as session:
        await KnownDevices(session).remember(claim, response)
    return response.set_cookie.call_args.args[1]


@pytest.mark.asyncio
async def test_two_parallel_sign_ins_keep_five_marks_and_drop_the_oldest(
    request: pytest.FixtureRequest,
) -> None:
    async with _database(request) as db:
        claim = DeviceClaim("", db.user_id, db.tenant_id, 0)
        async with db.sessions() as session:
            session.add_all(
                [
                    KnownLoginDevice(
                        user_id=db.user_id,
                        token_hash=f"old-{age}",
                        expires_at=_NOW + timedelta(days=1),
                        created_at=_NOW - timedelta(days=age),
                    )
                    for age in range(1, 6)
                ]
            )
            await session.commit()

        async with asyncio.timeout(120), asyncio.TaskGroup() as group:
            async with db.engine.connect() as blocker, blocker.begin():
                await blocker.execute(
                    text("SELECT id FROM users WHERE id = :id FOR UPDATE"),
                    {"id": db.user_id},
                )
                sign_ins = [group.create_task(_remember(db, claim)) for _ in range(2)]
                while await blocker.scalar(_ROW_LOCK_WAITERS_SQL) != 2:
                    await blocker.execute(text("SELECT pg_stat_clear_snapshot()"))
                    await asyncio.sleep(0.05)
        marks = await _marks(db)

    assert len(marks) == 5
    assert {name for name in marks if name.startswith("old-")} == {
        "old-1",
        "old-2",
        "old-3",
    }
    assert sign_ins[0].result() != sign_ins[1].result()


@pytest.mark.asyncio
async def test_a_known_device_skips_the_account_delay_until_its_tenth_failure(
    request: pytest.FixtureRequest,
) -> None:
    async with _database(request) as db:
        claim = DeviceClaim("", db.user_id, db.tenant_id, 0)
        device = claim._replace(token=await _remember(db, claim))
        for index in range(1, 5):
            await _seed(db, f"192.0.2.{index}", _NOW, 5)

        async with db.sessions() as session:
            service = LockoutService(session)
            assert await service.get_active_lockout(db.email, _ATTACKER_IP, None)
            assert not await service.get_active_lockout(db.email, _ATTACKER_IP, device)
            await session.commit()

        answers = []
        for index in range(1, 12):
            async with db.sessions() as session:
                lock_until, _, _ = await LockoutService(
                    session
                ).register_failed_attempt(
                    db.email, db.user_id, f"203.0.113.{index}", device
                )
            answers.append(lock_until is not None)
        marks = await _marks(db)

    assert answers == [False] * 10 + [True]
    assert marks == {}


@pytest.mark.asyncio
async def test_deleting_the_account_row_removes_its_marks(
    request: pytest.FixtureRequest,
) -> None:
    async with _database(request) as db:
        await _remember(db, DeviceClaim("", db.user_id, db.tenant_id, 0))
        assert len(await _marks(db)) == 1

        async with db.sessions() as session:
            await session.execute(
                text("DELETE FROM users WHERE id = :id"), {"id": db.user_id}
            )
            await session.commit()

        assert await _marks(db) == {}


@pytest.mark.asyncio
async def test_sign_ins_of_one_account_take_turns_on_its_row(
    request: pytest.FixtureRequest,
) -> None:
    async with _database(request) as db:
        claim = DeviceClaim("", db.user_id, db.tenant_id, 0)
        async with db.engine.connect() as blocker:
            async with blocker.begin():
                # This lock lets the new mark's foreign key through, so only the
                # sign-in's own lock on the account row has to wait for it.
                await blocker.execute(
                    text("SELECT id FROM users WHERE id = :id FOR NO KEY UPDATE"),
                    {"id": db.user_id},
                )
                sign_in = asyncio.create_task(_remember(db, claim))
                async with asyncio.timeout(30):
                    while not sign_in.done():
                        async with db.engine.connect() as connection:
                            if await connection.scalar(_ROW_WAITING_SQL):
                                break
                        await asyncio.sleep(0.05)
                waited = not sign_in.done()
            await sign_in

        assert waited
        assert len(await _marks(db)) == 1
