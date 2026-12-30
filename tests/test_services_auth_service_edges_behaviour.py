"""Behaviour tests for the active-account guard in ``perform_password_reset``."""

from __future__ import annotations

import hashlib
import hmac
import logging
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace, TracebackType

import pytest
from fastapi import HTTPException
from sqlalchemy.sql.dml import Delete
from sqlalchemy.sql.elements import BooleanClauseList
from starlette.requests import Request

import app.auth.security as security_module
import app.services.auth_service as auth_module
from app.services.auth_service import AuthService
from tests.helpers.synthetic_credentials import make_test_password


@dataclass(frozen=True)
class _AuditEntry:
    event: str
    request: Request | None
    user_id: uuid.UUID | None
    level: int
    reason: str | None
    extra: dict[str, int] | None


class _RecordingAudit:
    def __init__(self, steps: list[str]) -> None:
        self._steps = steps
        self.entries: list[_AuditEntry] = []

    def log(
        self,
        event: str,
        request: Request | None = None,
        user_id: uuid.UUID | None = None,
        level: int = logging.INFO,
        reason: str | None = None,
        extra: dict[str, int] | None = None,
    ) -> None:
        self._steps.append(f"audit.log:{event}")
        self.entries.append(
            _AuditEntry(
                event=event,
                request=request,
                user_id=user_id,
                level=level,
                reason=reason,
                extra=extra,
            )
        )


class _FakeDb:
    def __init__(self, steps: list[str]) -> None:
        self._steps = steps
        self.statements: list[Delete] = []

    async def execute(self, statement: Delete) -> None:
        self._steps.append(f"db.delete:{statement.table.name}")
        self.statements.append(statement)


class _FakeAuthRepo:
    def __init__(
        self,
        db: _FakeDb,
        records: list[SimpleNamespace | None],
        steps: list[str],
    ) -> None:
        self.db = db
        self._records = list(records)
        self._steps = steps
        self.lookup_calls: list[tuple[str, bool]] = []
        self.marked_used_ids: list[int] = []
        self.invalidated_user_ids: list[uuid.UUID] = []

    async def get_valid_password_reset_token(
        self, token_hash: str, *, with_for_update: bool = False
    ) -> SimpleNamespace | None:
        mode = "locked" if with_for_update else "unlocked"
        self._steps.append(f"token.read:{mode}")
        self.lookup_calls.append((token_hash, with_for_update))
        return self._records.pop(0) if self._records else None

    async def mark_password_reset_token_used(self, record_id: int) -> None:
        self._steps.append("token.mark_used")
        self.marked_used_ids.append(record_id)

    async def invalidate_all_user_password_reset_tokens(
        self, user_id: uuid.UUID
    ) -> None:
        self._steps.append("token.invalidate_all")
        self.invalidated_user_ids.append(user_id)


class _FakeUserRepo:
    def __init__(self, account: SimpleNamespace | None, steps: list[str]) -> None:
        self._account = account
        self._steps = steps
        self.get_calls: list[tuple[uuid.UUID, bool]] = []
        self.update_calls: list[tuple[uuid.UUID, dict[str, str | int]]] = []

    async def get(
        self, user_id: uuid.UUID, *, with_for_update: bool = False
    ) -> SimpleNamespace | None:
        mode = "locked" if with_for_update else "unlocked"
        self._steps.append(f"user.read:{mode}")
        self.get_calls.append((user_id, with_for_update))
        return self._account

    async def update(self, user_id: uuid.UUID, values: dict[str, str | int]) -> None:
        self._steps.append("user.update")
        self.update_calls.append((user_id, values))


class _FakeSessionRepo:
    pass


class _FakeUoW:
    def __init__(self, steps: list[str]) -> None:
        self._steps = steps
        self.events: list[str] = []

    async def __aenter__(self) -> _FakeUoW:
        self._steps.append("uow.enter")
        self.events.append("enter")
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        self._steps.append("uow.exit")
        self.events.append("exit")

    async def commit(self) -> None:
        self._steps.append("uow.commit")
        self.events.append("commit")

    async def rollback(self) -> None:
        self._steps.append("uow.rollback")
        self.events.append("rollback")


@dataclass(frozen=True)
class _ResetHarness:
    service: AuthService
    audit: _RecordingAudit
    db: _FakeDb
    auth_repo: _FakeAuthRepo
    user_repo: _FakeUserRepo
    uow: _FakeUoW
    steps: list[str]
    hibp_calls: list[tuple[str, str | None]]
    hash_calls: list[tuple[str, str | None]]
    revoke_calls: list[tuple[_FakeDb, BooleanClauseList, bool]]
    expected_digest: str
    expected_hash: str


def _build_request(accept_language: str) -> Request:
    return Request(
        {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.3"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "https",
            "server": ("portal.example.edu", 443),
            "client": ("127.0.0.1", 12345),
            "root_path": "",
            "path": "/api/v1/users/password/reset",
            "raw_path": b"/api/v1/users/password/reset",
            "query_string": b"",
            "headers": [(b"accept-language", accept_language.encode("latin-1"))],
        }
    )


def _build_harness(
    monkeypatch: pytest.MonkeyPatch,
    *,
    reset_link_value: str,
    records: list[SimpleNamespace | None],
    account: SimpleNamespace | None,
    revoked_count: int = 0,
) -> _ResetHarness:
    signing_key = uuid.uuid4().hex
    fallback_key = uuid.uuid4().hex
    expected_digest = hmac.new(
        signing_key.encode("utf-8"),
        reset_link_value.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    expected_hash = f"hashed-value-{uuid.uuid4().hex}"

    monkeypatch.setattr(
        auth_module,
        "settings",
        SimpleNamespace(
            token_hmac_secret=signing_key,
            environment="testing",
            secret_key=fallback_key,
        ),
    )

    steps: list[str] = []
    hibp_calls: list[tuple[str, str | None]] = []
    hash_calls: list[tuple[str, str | None]] = []
    revoke_calls: list[tuple[_FakeDb, BooleanClauseList, bool]] = []

    async def _fake_hibp(password: str, *, locale: str | None = None) -> None:
        hibp_calls.append((password, locale))
        steps.append("password.hibp")

    async def _fake_hash(password: str, *, locale: str | None = None) -> str:
        hash_calls.append((password, locale))
        steps.append("password.hash")
        return expected_hash

    async def _fake_revoke(
        *,
        db: _FakeDb,
        whereclause: BooleanClauseList,
        lock_rows: bool = False,
    ) -> int:
        revoke_calls.append((db, whereclause, lock_rows))
        steps.append("sessions.revoke")
        return revoked_count

    monkeypatch.setattr(security_module, "validate_password_hibp", _fake_hibp)
    monkeypatch.setattr(auth_module, "get_password_hash", _fake_hash)
    monkeypatch.setattr(auth_module, "revoke_sessions_matching", _fake_revoke)

    audit = _RecordingAudit(steps)
    db = _FakeDb(steps)
    auth_repo = _FakeAuthRepo(db, records, steps)
    user_repo = _FakeUserRepo(account, steps)
    uow = _FakeUoW(steps)
    service = AuthService(
        audit=audit,
        auth_repo=auth_repo,
        user_repo=user_repo,
        session_repo=_FakeSessionRepo(),
        uow=uow,
    )
    return _ResetHarness(
        service=service,
        audit=audit,
        db=db,
        auth_repo=auth_repo,
        user_repo=user_repo,
        uow=uow,
        steps=steps,
        hibp_calls=hibp_calls,
        hash_calls=hash_calls,
        revoke_calls=revoke_calls,
        expected_digest=expected_digest,
        expected_hash=expected_hash,
    )


@pytest.mark.parametrize(
    ("account_kind", "initial_epoch", "accept_language", "revoked_count"),
    [
        ("omitted_active", 0, "en", 2),
        ("explicit_active", 4, "ru", 3),
    ],
    ids=[
        "missing-is-active-defaults-true",
        "explicit-is-active-true",
    ],
)
async def test_password_reset_accepts_default_active_and_active_accounts(
    monkeypatch: pytest.MonkeyPatch,
    account_kind: str,
    initial_epoch: int,
    accept_language: str,
    revoked_count: int,
) -> None:
    user_id = uuid.uuid4()
    record = SimpleNamespace(
        id=19,
        user_id=user_id,
        expires_at=datetime.now(UTC) + timedelta(minutes=10),
    )
    if account_kind == "omitted_active":
        account = SimpleNamespace(id=user_id, mfa_epoch=initial_epoch)
    else:
        account = SimpleNamespace(id=user_id, is_active=True, mfa_epoch=initial_epoch)

    reset_link_value = f"reset-link-{uuid.uuid4().hex}"
    new_password = make_test_password()
    request = _build_request(accept_language)
    harness = _build_harness(
        monkeypatch,
        reset_link_value=reset_link_value,
        records=[record, record],
        account=account,
        revoked_count=revoked_count,
    )

    await harness.service.perform_password_reset(
        reset_link_value, new_password, request
    )

    next_epoch = initial_epoch + 1
    assert harness.auth_repo.lookup_calls == [
        (harness.expected_digest, False),
        (harness.expected_digest, True),
    ]
    assert harness.user_repo.get_calls == [(user_id, True)]
    assert harness.hibp_calls == [(new_password, accept_language)]
    assert harness.hash_calls == [(new_password, accept_language)]
    assert harness.user_repo.update_calls == [
        (
            user_id,
            {"hashed_password": harness.expected_hash, "mfa_epoch": next_epoch},
        )
    ]
    assert len(harness.db.statements) == 3
    assert all(isinstance(stmt, Delete) for stmt in harness.db.statements)
    assert [stmt.table.name for stmt in harness.db.statements] == [
        "mfa_challenges",
        "trusted_devices",
        "mfa_totp_enrollments",
    ]
    assert [list(stmt.compile().params.values()) for stmt in harness.db.statements] == [
        [user_id],
        [user_id],
        [user_id],
    ]

    assert len(harness.revoke_calls) == 1
    revoke_db, whereclause, lock_rows = harness.revoke_calls[0]
    assert revoke_db is harness.db
    assert lock_rows is True
    assert isinstance(whereclause, BooleanClauseList)
    assert list(whereclause.compile().params.values()) == [user_id]

    assert harness.auth_repo.marked_used_ids == [19]
    assert harness.auth_repo.invalidated_user_ids == [user_id]
    assert harness.uow.events == ["enter", "commit", "exit"]
    assert harness.audit.entries == [
        _AuditEntry(
            event="password.reset.completed",
            request=request,
            user_id=user_id,
            level=logging.INFO,
            reason="completed",
            extra={"revoked_sessions": revoked_count, "mfa_epoch": next_epoch},
        )
    ]
    user_locked_idx = harness.steps.index("user.read:locked")
    token_locked_idx = harness.steps.index("token.read:locked")
    commit_idx = harness.steps.index("uow.commit")
    assert user_locked_idx < token_locked_idx
    assert token_locked_idx < harness.steps.index("sessions.revoke")
    assert token_locked_idx < harness.steps.index("token.mark_used")
    assert token_locked_idx < harness.steps.index("token.invalidate_all")
    for step in (
        "user.update",
        "db.delete:mfa_challenges",
        "db.delete:trusted_devices",
        "db.delete:mfa_totp_enrollments",
        "sessions.revoke",
        "token.mark_used",
        "token.invalidate_all",
    ):
        assert harness.steps.index(step) < commit_idx
    assert commit_idx < harness.steps.index("audit.log:password.reset.completed")


@pytest.mark.parametrize(
    ("account_kind", "accept_language", "expected_detail"),
    [
        ("missing", "en", "Invalid link"),
        ("missing", "ru", "Недействительная ссылка"),
        ("inactive", "en", "Invalid link"),
        ("inactive", "ru", "Недействительная ссылка"),
        ("null_active", "en", "Invalid link"),
    ],
    ids=[
        "missing-user-en",
        "missing-user-ru",
        "inactive-user-en",
        "inactive-user-ru",
        "null-is-active-en",
    ],
)
async def test_password_reset_rejects_missing_and_inactive_accounts(
    monkeypatch: pytest.MonkeyPatch,
    account_kind: str,
    accept_language: str,
    expected_detail: str,
) -> None:
    user_id = uuid.uuid4()
    record = SimpleNamespace(
        id=23,
        user_id=user_id,
        expires_at=datetime.now(UTC) + timedelta(minutes=10),
    )
    account: SimpleNamespace | None
    if account_kind == "missing":
        account = None
    elif account_kind == "inactive":
        account = SimpleNamespace(id=user_id, is_active=False, mfa_epoch=2)
    else:
        account = SimpleNamespace(id=user_id, is_active=None, mfa_epoch=2)

    reset_link_value = f"reset-link-{uuid.uuid4().hex}"
    new_password = make_test_password()
    request = _build_request(accept_language)
    harness = _build_harness(
        monkeypatch,
        reset_link_value=reset_link_value,
        records=[record, record],
        account=account,
    )

    with pytest.raises(HTTPException) as exc_info:
        await harness.service.perform_password_reset(
            reset_link_value, new_password, request
        )

    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == expected_detail
    assert harness.auth_repo.lookup_calls == [(harness.expected_digest, False)]
    assert harness.user_repo.get_calls == [(user_id, True)]
    assert harness.hibp_calls == []
    assert harness.hash_calls == []
    assert harness.user_repo.update_calls == []
    assert harness.db.statements == []
    assert harness.revoke_calls == []
    assert harness.auth_repo.marked_used_ids == []
    assert harness.auth_repo.invalidated_user_ids == []
    assert harness.uow.events == []
    assert harness.audit.entries == [
        _AuditEntry(
            event="password.reset.failed",
            request=request,
            user_id=user_id,
            level=logging.WARNING,
            reason="user_inactive",
            extra=None,
        )
    ]
    assert harness.steps == [
        "token.read:unlocked",
        "user.read:locked",
        "audit.log:password.reset.failed",
    ]
