"""Closure tests for successful compliance-service workflows."""

from __future__ import annotations

import secrets
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from sqlalchemy import event

from app import models
from app.core.exceptions.domain import (
    BusinessRuleViolation,
    EntityNotFound,
    PermissionDenied,
)
from app.repositories.unit_of_work import uow_from_session
from app.schemas import schemas
from app.services.audit_service import AuditService
from app.services.user.compliance_service import UserComplianceService


class _Uow:
    def __init__(self, repo):
        self.users = repo
        self.session = repo.db
        self.commit = AsyncMock()
        self.rollback = AsyncMock()

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return None


def _repo():
    repo = AsyncMock()
    repo.db = AsyncMock()
    return repo


def _request():
    request = MagicMock()
    request.client.host = "127.0.0.1"
    request.headers = {}
    return request


def _user_create(**overrides):
    values = {
        "email": "New.User@Example.com",
        "password": "Password-123!",  # pragma: allowlist secret
        "full_name": "New User",
    }
    values.update(overrides)
    return schemas.UserCreate(**values)


@pytest.mark.asyncio
async def test_register_user_runs_hibp_check_when_enabled():
    repo = _repo()
    repo.check_email_exists.return_value = False
    repo.create_with_invite.return_value = SimpleNamespace(id=uuid4())
    service = UserComplianceService(_Uow(repo), audit=MagicMock())

    with (
        patch.object(service, "_revoke_user_sessions", new=AsyncMock()),
        patch(
            "app.services.user.compliance_service.settings.password_hibp_check_enabled",
            True,
        ),
        patch(
            "app.services.user.compliance_service.validate_password_hibp",
            new=AsyncMock(),
        ) as hibp,
        patch(
            "app.services.user.compliance_service.get_password_hash",
            new=AsyncMock(return_value="hashed"),
        ),
    ):
        await service.register_user(
            _user_create(
                avatar_url="https://media.example.invalid/avatars/other-owner.png",
            )
        )

    hibp.assert_awaited_once_with("Password-123!")
    created_user = repo.create_with_invite.await_args.args[0]
    assert "avatar_url" not in created_user


@pytest.mark.asyncio
async def test_create_user_accepts_valid_invite_and_runs_hibp_check():
    repo = _repo()
    invite = SimpleNamespace(is_active=True, is_used=False, role="student")
    repo.get_invite_code.return_value = invite
    repo.create_with_invite.return_value = SimpleNamespace(id=uuid4())
    service = UserComplianceService(_Uow(repo), audit=MagicMock())
    admin = SimpleNamespace(role="admin")
    untrusted_avatar = "https://media.example.invalid/avatars/other-owner.png"

    with (
        patch(
            "app.services.user.admin_creation.settings.password_hibp_check_enabled",
            True,
        ),
        patch(
            "app.services.user.admin_creation.validate_password_hibp",
            new=AsyncMock(),
        ) as hibp,
        patch(
            "app.services.user.admin_creation.get_password_hash",
            new=AsyncMock(return_value="hashed"),
        ),
    ):
        await service.create_user(
            _user_create(
                invite_code="INVITE",
                avatar_url=untrusted_avatar,
            ),
            _request(),
            admin,
        )

    repo.get_invite_code.assert_awaited_once_with("INVITE")
    hibp.assert_awaited_once_with("Password-123!")
    created_user = repo.create_with_invite.await_args.args[0]
    assert repo.create_with_invite.await_args.args[1] is invite
    assert "avatar_url" not in created_user


@pytest.mark.asyncio
async def test_anonymization_retains_owned_media_referenced_by_another_profile(
    tmp_path, monkeypatch, user_factory, db_session
):
    import app.utils.files as file_utils
    from app.services.storage import StaticFSStorage

    owner = await user_factory()
    other_user = await user_factory()
    owner_id = owner.id
    other_user_id = other_user.id
    admin = await user_factory(role="admin")
    storage = StaticFSStorage(tmp_path, "/static")
    file_url = await storage.save_file(
        f"avatars/user_{owner_id}_avatar_{secrets.token_hex(16)}.png",
        b"synthetic profile image",
    )
    owner.profile.avatar_url = file_url
    other_user.profile.avatar_url = file_url
    await db_session.commit()
    monkeypatch.setattr(file_utils, "_get_storage_backend", lambda: storage)

    service = UserComplianceService(uow_from_session(db_session), AuditService())
    with patch.object(service, "_revoke_user_sessions", new=AsyncMock(return_value=0)):
        await service.admin_delete_user(owner_id, _request(), admin)

    assert await storage.exists(file_url)
    db_session.expire_all()
    owner_profile = await db_session.get(models.UserProfile, owner_id)
    other_profile = await db_session.get(models.UserProfile, other_user_id)
    assert owner_profile is not None and owner_profile.avatar_url is None
    assert other_profile is not None and other_profile.avatar_url == file_url


@pytest.mark.asyncio
async def test_anonymization_deletes_unshared_media_only_after_commit(
    tmp_path, monkeypatch, user_factory, db_session
):
    import app.utils.files as file_utils
    from app.services.storage import StaticFSStorage

    owner = await user_factory()
    admin = await user_factory(role="admin")
    storage = StaticFSStorage(tmp_path, "/static")
    file_url = await storage.save_file(
        f"avatars/user_{owner.id}_avatar_{secrets.token_hex(16)}.png",
        b"synthetic profile image",
    )
    owner.profile.avatar_url = file_url
    await db_session.commit()
    monkeypatch.setattr(file_utils, "_get_storage_backend", lambda: storage)

    events = []
    original_delete = storage.delete_file

    async def record_delete(url):
        events.append("delete")
        await original_delete(url)

    def record_commit(_session):
        events.append("commit")

    monkeypatch.setattr(storage, "delete_file", record_delete)
    event.listen(db_session.sync_session, "after_commit", record_commit)
    try:
        service = UserComplianceService(uow_from_session(db_session), AuditService())
        with patch.object(
            service, "_revoke_user_sessions", new=AsyncMock(return_value=0)
        ):
            await service.admin_delete_user(owner.id, _request(), admin)
    finally:
        event.remove(db_session.sync_session, "after_commit", record_commit)

    assert events == ["commit", "delete"]
    assert not await storage.exists(file_url)


@pytest.mark.asyncio
async def test_anonymization_commit_failure_preserves_media_and_reference(
    tmp_path, monkeypatch, user_factory, db_session
):
    import app.utils.files as file_utils
    from app.services.storage import StaticFSStorage

    owner = await user_factory()
    owner_id = owner.id
    admin = await user_factory(role="admin")
    storage = StaticFSStorage(tmp_path, "/static")
    file_url = await storage.save_file(
        f"avatars/user_{owner_id}_avatar_{secrets.token_hex(16)}.png",
        b"synthetic profile image",
    )
    owner.profile.avatar_url = file_url
    await db_session.commit()
    monkeypatch.setattr(file_utils, "_get_storage_backend", lambda: storage)

    service = UserComplianceService(uow_from_session(db_session), AuditService())

    async def fail_commit():
        raise RuntimeError("synthetic commit failure")

    monkeypatch.setattr(service.uow, "commit", fail_commit)
    with patch.object(service, "_revoke_user_sessions", new=AsyncMock(return_value=0)):
        with pytest.raises(RuntimeError, match="synthetic commit failure"):
            await service.admin_delete_user(owner_id, _request(), admin)

    assert await storage.exists(file_url)
    db_session.expire_all()
    persisted_profile = await db_session.get(models.UserProfile, owner_id)
    assert persisted_profile is not None and persisted_profile.avatar_url == file_url


@pytest.mark.asyncio
async def test_anonymization_retains_owned_media_when_reference_query_fails(
    tmp_path, monkeypatch, user_factory, db_session
):
    import re

    from sqlalchemy.exc import SQLAlchemyError

    import app.utils.files as file_utils
    from app.services.storage import StaticFSStorage

    owner = await user_factory()
    admin = await user_factory(role="admin")
    storage = StaticFSStorage(tmp_path, "/static")
    file_url = await storage.save_file(
        f"avatars/user_{owner.id}_avatar_{secrets.token_hex(16)}.png",
        b"synthetic profile image",
    )
    owner.profile.avatar_url = file_url
    await db_session.commit()
    monkeypatch.setattr(file_utils, "_get_storage_backend", lambda: storage)

    service = UserComplianceService(uow_from_session(db_session), AuditService())
    failed_reference_queries = []

    # Inject at the real session's statement boundary; this is not a real
    # connection or network failure.
    def fail_profile_media_reference_query(
        _connection, _cursor, statement, _parameters, _context, _executemany
    ):
        normalized = " ".join(str(statement).lower().split())
        where_clause = normalized.partition(" where ")[2]
        if re.search(r"\bavatar_url\b\s*=", where_clause):
            failed_reference_queries.append(normalized)
            raise SQLAlchemyError("synthetic profile media reference lookup failure")

    engine = db_session.get_bind()
    event.listen(engine, "before_cursor_execute", fail_profile_media_reference_query)
    try:
        with patch.object(
            service, "_revoke_user_sessions", new=AsyncMock(return_value=0)
        ):
            await service.admin_delete_user(owner.id, _request(), admin)
    finally:
        event.remove(
            engine, "before_cursor_execute", fail_profile_media_reference_query
        )

    assert await storage.exists(file_url)
    assert len(failed_reference_queries) == 1, (
        "admin anonymization did not attempt the owner-media reference query"
    )


@pytest.mark.asyncio
async def test_admin_delete_user_rejects_non_admin():
    repo = _repo()
    service = UserComplianceService(_Uow(repo), audit=MagicMock())

    with pytest.raises(PermissionDenied):
        await service.admin_delete_user(
            uuid4(), _request(), SimpleNamespace(id=uuid4(), role="student")
        )


@pytest.mark.asyncio
async def test_admin_delete_user_rejects_missing_target():
    repo = _repo()
    repo.get_orm_for_anonymization.return_value = None
    service = UserComplianceService(_Uow(repo), audit=MagicMock())

    with pytest.raises(EntityNotFound):
        await service.admin_delete_user(
            uuid4(), _request(), SimpleNamespace(id=uuid4(), role="admin")
        )


@pytest.mark.asyncio
async def test_admin_delete_user_rejects_self_delete():
    repo = _repo()
    user_id = uuid4()
    repo.get_orm_for_anonymization.return_value = SimpleNamespace(id=user_id)
    service = UserComplianceService(_Uow(repo), audit=MagicMock())

    with pytest.raises(BusinessRuleViolation):
        await service.admin_delete_user(
            user_id, _request(), SimpleNamespace(id=user_id, role="admin")
        )
