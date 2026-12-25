"""Behavior and failure-path tests for user compliance services.

AsyncMock repo + fake-UoW harness (mirrors tests/test_audit_service.py style)
targeting the previously-uncovered branches: register_user invite validation
(L249-264) + generic-exception rollback wrap (L291-301), create_user permission
/ invite branches (L312-320) and the IntegrityError email-vs-other split
(L336-341), plus export/delete guard clauses (L103, 207, 213).
"""

from __future__ import annotations

import sqlite3
import uuid
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from sqlalchemy.exc import IntegrityError, StatementError

from app.core.exceptions.domain import (
    BusinessRuleViolation,
    EntityAlreadyExists,
    EntityNotFound,
    PermissionDenied,
)
from app.models.enums import UserRole
from app.schemas import schemas
from app.services.user import compliance_service as compliance_module
from app.services.user.compliance_service import UserComplianceService
from tests.helpers.log_events import captured_log_events


class _FakeUoW:
    """Minimal async-context UoW double exposing the repo + commit/rollback."""

    def __init__(self, repo: AsyncMock) -> None:
        self.users = repo
        self.session = repo.db
        self.commit = AsyncMock()
        self.rollback = AsyncMock()

    async def __aenter__(self) -> _FakeUoW:
        return self

    async def __aexit__(self, *exc) -> None:
        return None


@pytest.fixture
def repo() -> AsyncMock:
    mock = AsyncMock()
    mock.db = AsyncMock()
    return mock


@pytest.fixture
def svc(repo: AsyncMock) -> UserComplianceService:
    return UserComplianceService(_FakeUoW(repo), audit=MagicMock())  # type: ignore[arg-type]


@pytest.fixture
def fast_hash(monkeypatch: pytest.MonkeyPatch) -> None:
    from app.services.user import admin_creation

    monkeypatch.setattr(
        compliance_module, "get_password_hash", AsyncMock(return_value="hashed")
    )
    monkeypatch.setattr(
        compliance_module.settings, "password_hibp_check_enabled", False
    )
    monkeypatch.setattr(
        admin_creation, "get_password_hash", AsyncMock(return_value="hashed")
    )
    monkeypatch.setattr(admin_creation.settings, "password_hibp_check_enabled", False)


def _user_create(**overrides) -> schemas.UserCreate:
    defaults = {
        "email": "New.User@Example.com",
        "password": "Password-123!",  # pragma: allowlist secret
        "full_name": "New User",
    }
    defaults.update(overrides)
    return schemas.UserCreate(**defaults)


def _request() -> MagicMock:
    request = MagicMock()
    request.client.host = "127.0.0.1"
    request.headers = {}
    return request


# ---------------------------------------------------------------------------
# export_user_data / delete_user_data guard clauses
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_export_user_data_missing_user_raises(svc, repo):
    repo.get.return_value = None
    user = MagicMock(id=uuid.uuid4())
    with pytest.raises(EntityNotFound):
        await svc.export_user_data(user, request=_request())


@pytest.mark.asyncio
async def test_delete_user_data_requires_confirmation(svc):
    user = MagicMock(id=uuid.uuid4())
    with pytest.raises(BusinessRuleViolation):
        await svc.delete_user_data(user, request=_request(), confirm=False)


@pytest.mark.asyncio
async def test_delete_user_data_missing_user_raises(svc, repo):
    repo.get_orm_for_anonymization.return_value = None
    user = MagicMock(id=uuid.uuid4())
    with pytest.raises(EntityNotFound):
        await svc.delete_user_data(user, request=_request(), confirm=True)


# ---------------------------------------------------------------------------
# register_user — invite-code validation (L249-264)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "code_obj",
    [
        None,
        MagicMock(role="student", is_active=True, is_used=False),  # wrong role
        MagicMock(role="teacher", is_active=False, is_used=False),  # inactive
        MagicMock(role="teacher", is_active=True, is_used=True),  # already used
    ],
)
async def test_register_user_rejects_invalid_invite(svc, repo, fast_hash, code_obj):
    repo.check_email_exists.return_value = False
    repo.get_invite_code.return_value = code_obj

    user_in = _user_create(role=UserRole.TEACHER, invite_code="CODE-1")
    with pytest.raises(BusinessRuleViolation):
        await svc.register_user(user_in)
    repo.create_with_invite.assert_not_awaited()


@pytest.mark.asyncio
async def test_register_user_duplicate_email_raises(svc, repo, fast_hash):
    repo.check_email_exists.return_value = True
    with pytest.raises(EntityAlreadyExists):
        await svc.register_user(_user_create())


@pytest.mark.asyncio
async def test_register_user_success_with_valid_invite(svc, repo, fast_hash):
    repo.check_email_exists.return_value = False
    valid_code = MagicMock(role="teacher", is_active=True, is_used=False)
    repo.get_invite_code.return_value = valid_code
    created = MagicMock()
    repo.create_with_invite.return_value = created

    user_in = _user_create(role=UserRole.TEACHER, invite_code="CODE-OK")
    result = await svc.register_user(user_in)

    assert result is created
    repo.create_with_invite.assert_awaited_once()
    call_args = repo.create_with_invite.await_args.args
    user_data = call_args[0]
    # Email normalized, password replaced by hash, role threaded through.
    assert user_data["email"] == "new.user@example.com"
    assert user_data["hashed_password"] == "hashed"  # pragma: allowlist secret
    assert user_data["role"] == "teacher"
    assert user_data["mfa_required"] is False
    assert user_data["mfa_default_method"] is None
    assert "email_verified_at" not in user_data
    assert "password" not in user_data
    assert call_args[1] is valid_code


@pytest.mark.asyncio
async def test_register_user_wraps_generic_failure(svc, repo, fast_hash):
    repo.check_email_exists.return_value = False
    repo.create_with_invite.side_effect = RuntimeError("db down")

    with pytest.raises(BusinessRuleViolation):
        await svc.register_user(_user_create())
    svc.uow.rollback.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.usefixtures("preserve_logging_configuration")
async def test_register_user_failure_log_omits_exception_data(
    svc, repo, fast_hash, caplog, monkeypatch
):
    import json
    import logging

    import app.core.logging as logging_module

    synthetic_hash = f"synthetic-hash-{uuid.uuid4().hex}"
    synthetic_email = f"registration-{uuid.uuid4().hex}@example.com"
    failure = StatementError(
        "synthetic database failure",
        "INSERT INTO users (email, hashed_password) VALUES (:email, :hashed_password)",
        {"email": synthetic_email, "hashed_password": synthetic_hash},
        RuntimeError("synthetic database failure"),
    )
    repo.check_email_exists.return_value = False
    repo.create_with_invite.side_effect = failure
    monkeypatch.setattr(
        compliance_module,
        "get_password_hash",
        AsyncMock(return_value=synthetic_hash),
    )
    monkeypatch.setattr(logging_module, "_configured", False)
    logging_module.configure_logging(level=logging.ERROR, json_output=True)
    monkeypatch.setattr(
        compliance_module,
        "logger",
        logging_module.get_logger("app.services.user.compliance_service"),
    )
    caplog.clear()

    with caplog.at_level(logging.ERROR):
        with pytest.raises(BusinessRuleViolation) as raised:
            await svc.register_user(_user_create(email=synthetic_email))

    assert raised.value.__cause__ is failure
    svc.uow.rollback.assert_awaited_once()
    rendered = caplog.text.strip()
    records = [json.loads(line) for line in rendered.splitlines() if line.strip()]
    event = next(
        record
        for record in records
        if record.get("message") == "user_registration_failed"
    )
    assert event["exception_type"] == "StatementError"
    for forbidden in (
        synthetic_hash,
        synthetic_email,
        "synthetic database failure",
        "INSERT INTO users",
        "Traceback",
    ):
        assert forbidden not in rendered


# ---------------------------------------------------------------------------
# create_user — admin guard + invite branches + IntegrityError split
# ---------------------------------------------------------------------------


def _admin() -> MagicMock:
    admin = MagicMock()
    admin.role = "admin"
    return admin


@pytest.mark.asyncio
async def test_create_user_requires_admin(svc, fast_hash):
    student = MagicMock()
    student.role = "student"
    with pytest.raises(PermissionDenied):
        await svc.create_user(_user_create(), request=_request(), current_user=student)


@pytest.mark.asyncio
async def test_create_user_unknown_invite_code_rejected(svc, repo, fast_hash):
    repo.get_invite_code.return_value = None
    data = _user_create(invite_code="MISSING")
    with pytest.raises(BusinessRuleViolation):
        await svc.create_user(data, request=_request(), current_user=_admin())


@pytest.mark.asyncio
async def test_create_user_teacher_requires_invite(svc, repo, fast_hash):
    data = _user_create(role=UserRole.TEACHER)
    with pytest.raises(BusinessRuleViolation):
        await svc.create_user(data, request=_request(), current_user=_admin())


@pytest.mark.asyncio
async def test_create_user_success(svc, repo, fast_hash):
    created = MagicMock()
    repo.create_with_invite.return_value = created
    result = await svc.create_user(
        _user_create(), request=_request(), current_user=_admin()
    )
    assert result is created
    repo.create_with_invite.assert_awaited_once()


@pytest.mark.asyncio
async def test_create_user_integrity_error_on_email(svc, repo, fast_hash):
    repo.create_with_invite.side_effect = IntegrityError(
        "INSERT", {}, Exception("duplicate key value violates users_email_key")
    )
    with pytest.raises(EntityAlreadyExists):
        await svc.create_user(_user_create(), request=_request(), current_user=_admin())
    svc.uow.rollback.assert_awaited_once()


@pytest.mark.asyncio
async def test_create_user_integrity_error_other_constraint(svc, repo, fast_hash):
    repo.create_with_invite.side_effect = IntegrityError(
        "INSERT", {}, Exception("foreign key constraint groups_fk failed")
    )
    with pytest.raises(BusinessRuleViolation):
        await svc.create_user(_user_create(), request=_request(), current_user=_admin())
    svc.uow.rollback.assert_awaited_once()


@pytest.mark.asyncio
async def test_register_user_releases_the_tenant_lookup_before_password_work(
    svc, repo, monkeypatch: pytest.MonkeyPatch
):
    events: list[str] = []

    async def tenant(_session):
        events.append("tenant")

    async def record(name: str):
        events.append(name)

    monkeypatch.setattr("app.core.tenant.require_mvp_tenant", tenant)
    monkeypatch.setattr(compliance_module.settings, "password_hibp_check_enabled", True)
    monkeypatch.setattr(
        compliance_module, "validate_password_hibp", lambda _p: record("hibp")
    )
    monkeypatch.setattr(
        compliance_module, "get_password_hash", lambda _p: record("hash")
    )

    async def commit():
        await record("commit")

    svc.uow.commit.side_effect = commit
    repo.check_email_exists.return_value = False

    await svc.register_user(_user_create())

    assert events[:4] == ["tenant", "commit", "hibp", "hash"]


@pytest.mark.asyncio
async def test_register_user_persists_resolved_mvp_tenant_id(
    svc, repo, fast_hash, monkeypatch: pytest.MonkeyPatch
):
    tenant_id = uuid.uuid4()
    monkeypatch.setattr(
        "app.core.tenant.require_mvp_tenant", AsyncMock(return_value=tenant_id)
    )
    repo.check_email_exists.return_value = False
    created = MagicMock()
    repo.create_with_invite.return_value = created

    result = await svc.register_user(_user_create())

    assert result is created
    user_data = repo.create_with_invite.await_args.args[0]
    assert user_data["tenant_id"] == tenant_id


# ---------------------------------------------------------------------------
# refusals, audit records and helpers
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "actor",
    [SimpleNamespace(role="student", id=uuid.uuid4()), SimpleNamespace(role="student")],
    ids=["known", "without-id"],
)
async def test_a_refused_admin_creation_is_audited(svc, actor):
    request = _request()

    with pytest.raises(PermissionDenied):
        await svc.create_user(_user_create(), request=request, current_user=actor)

    svc.audit.log.assert_called_once_with(
        "access.denied",
        request=request,
        user_id=getattr(actor, "id", None),
        reason="permission_denied",
        action="admin.user.create",
    )


@pytest.mark.asyncio
async def test_an_admin_creation_is_audited_with_its_request(svc, repo, fast_hash):
    request = _request()

    await svc.create_user(_user_create(), request=request, current_user=_admin())

    assert svc.audit.log.call_args.args[:2] == ("admin.user.create", request)


@pytest.mark.asyncio
async def test_registration_resolves_the_tenant_on_its_own_session(
    svc, repo, fast_hash, monkeypatch: pytest.MonkeyPatch
):
    tenant = AsyncMock(return_value=None)
    monkeypatch.setattr("app.core.tenant.require_mvp_tenant", tenant)
    repo.check_email_exists.return_value = False

    await svc.register_user(_user_create())

    tenant.assert_awaited_once_with(svc.uow.session)
    user_data, invite = repo.create_with_invite.await_args.args
    assert user_data["role"] == "student"
    assert invite is None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "overrides",
    [{"role": UserRole.SUPERUSER}, {"group_id": uuid.uuid4()}],
    ids=["role", "unknown-group"],
)
async def test_registration_refuses_what_cannot_be_self_registered(
    svc, repo, fast_hash, overrides
):
    repo.registration_group_exists.return_value = False
    repo.check_email_exists.return_value = False

    with pytest.raises(BusinessRuleViolation) as refused:
        await svc.register_user(_user_create(**overrides))

    assert refused.value.message == "errors.users.create_failed"
    repo.create_with_invite.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure",
    [IntegrityError("INSERT", {}, Exception("other constraint")), RuntimeError("x")],
    ids=["constraint", "unexpected"],
)
async def test_a_failed_registration_is_reported_by_its_failure_type(
    svc, repo, fast_hash, failure
):
    repo.check_email_exists.return_value = False
    repo.create_with_invite.side_effect = failure

    with captured_log_events(compliance_module) as events:
        with pytest.raises(BusinessRuleViolation) as refused:
            await svc.register_user(_user_create())

    assert refused.value.message == "errors.users.create_failed"
    assert events == [
        {
            "event": "user_registration_failed",
            "log_level": "error",
            "exception_type": type(failure).__name__,
        }
    ]


def _driver_error(**attributes: object) -> Exception:
    error = Exception("duplicate")
    for name, value in attributes.items():
        setattr(error, name, value)
    return error


@pytest.mark.parametrize(
    "original",
    [
        _driver_error(sqlstate="23505"),
        sqlite3.IntegrityError("UNIQUE constraint failed: users.email"),
    ],
    ids=["no-constraint-name", "no-error-code"],
)
def test_an_error_without_driver_details_is_no_email_conflict(original):
    error = IntegrityError("INSERT", {}, original)

    assert compliance_module._is_registration_email_conflict(error) is False


def test_a_cycle_of_causes_is_walked_once():
    conflict = _driver_error(
        sqlstate="23505", constraint_name="users_email_key", table_name="users"
    )
    visits = []

    class Looping(Exception):
        @property
        def __cause__(self):
            visits.append(self)
            # A walk that does not notice the cycle reaches the conflict here.
            return self if len(visits) < 3 else conflict

    error = IntegrityError("INSERT", {}, Looping())

    assert compliance_module._is_registration_email_conflict(error) is False


@pytest.mark.asyncio
async def test_export_pages_continue_after_the_last_row_of_the_page():
    rows = [
        SimpleNamespace(
            id=uuid.UUID(int=n), created_at=datetime(2026, 1, n, tzinfo=UTC)
        )
        for n in (3, 2, 1)
    ]
    fetch = AsyncMock(side_effect=[rows[:2], rows[2:]])

    collected = await compliance_module._collect_export_pages(fetch, 2)

    assert collected == rows
    assert [call.args for call in fetch.await_args_list] == [
        (None, None),
        (rows[1].created_at, rows[1].id),
    ]


@pytest.mark.asyncio
async def test_collect_export_pages_advances_keyset_cursor_until_short_page():
    from datetime import UTC, datetime, timedelta
    from types import SimpleNamespace

    from app.services.user.compliance_service import _collect_export_pages

    base = datetime(2030, 1, 1, tzinfo=UTC)
    items = [
        SimpleNamespace(
            id=uuid.UUID(int=index), created_at=base + timedelta(minutes=index)
        )
        for index in range(1, 5)
    ]
    calls: list[tuple[datetime | None, uuid.UUID | None]] = []

    async def fetch_page(
        before_dt: datetime | None, after_id: uuid.UUID | None
    ) -> list[SimpleNamespace]:
        calls.append((before_dt, after_id))
        if before_dt is None and after_id is None:
            return items[:2]
        if (before_dt, after_id) == (items[1].created_at, items[1].id):
            return items[2:4]
        if (before_dt, after_id) == (items[3].created_at, items[3].id):
            return []
        raise AssertionError(f"unexpected cursor: {(before_dt, after_id)!r}")

    collected = await _collect_export_pages(fetch_page, page_size=2)
    assert collected == items
    assert calls == [
        (None, None),
        (items[1].created_at, items[1].id),
        (items[3].created_at, items[3].id),
    ]

    empty_calls: list[tuple[datetime | None, uuid.UUID | None]] = []

    async def fetch_empty(
        before_dt: datetime | None, after_id: uuid.UUID | None
    ) -> list[SimpleNamespace]:
        empty_calls.append((before_dt, after_id))
        return []

    assert await _collect_export_pages(fetch_empty, page_size=2) == []
    assert empty_calls == [(None, None)]

    partial_calls: list[tuple[datetime | None, uuid.UUID | None]] = []

    async def fetch_partial(
        before_dt: datetime | None, after_id: uuid.UUID | None
    ) -> list[SimpleNamespace]:
        partial_calls.append((before_dt, after_id))
        return items[:1]

    assert await _collect_export_pages(fetch_partial, page_size=2) == items[:1]
    assert partial_calls == [(None, None)]
