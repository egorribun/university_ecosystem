"""Closure tests for successful compliance-service workflows."""

from __future__ import annotations

import secrets
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from fastapi import Request
from sqlalchemy import event, select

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
from tests.fixtures.auth.auth_fixtures import create_access_token
from tests.helpers.synthetic_credentials import make_test_totp_secret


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
async def test_delete_user_data_success_anonymizes_revokes_logs_and_refreshes():
    repo = _repo()
    user_id = uuid4()
    orm_user = SimpleNamespace(id=user_id, email="self@example.com", profile=None)
    updated = SimpleNamespace(email=f"deleted+{user_id}@deleted.example.com")
    repo.get_orm_for_anonymization.return_value = orm_user
    repo.get.return_value = updated
    service = UserComplianceService(_Uow(repo), audit=MagicMock())

    with (
        patch(
            "app.services.user.compliance_service.anonymize_user_data", new=AsyncMock()
        ) as anonymize,
        patch.object(service, "_revoke_user_sessions", new=AsyncMock()) as revoke,
        patch(
            "app.services.user.compliance_service.log_data_access", new=AsyncMock()
        ) as log,
    ):
        result = await service.delete_user_data(
            SimpleNamespace(id=user_id), _request(), confirm=True
        )

    assert result.deleted is True
    assert result.anonymized_email == updated.email
    anonymize.assert_awaited_once_with(orm_user)
    revoke.assert_awaited_once_with(user_id)
    repo.delete_sensitive_data.assert_awaited_once_with(
        user_id, original_email="self@example.com"
    )
    log.assert_awaited_once()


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
        await service.register_user(_user_create())

    hibp.assert_awaited_once_with("Password-123!")


@pytest.mark.asyncio
async def test_create_user_accepts_valid_invite_and_runs_hibp_check():
    repo = _repo()
    invite = SimpleNamespace(is_active=True, is_used=False, role="student")
    repo.get_invite_code.return_value = invite
    repo.create_with_invite.return_value = SimpleNamespace(id=uuid4())
    service = UserComplianceService(_Uow(repo), audit=MagicMock())
    admin = SimpleNamespace(role="admin")
    untrusted_avatar = "https://media.example.invalid/avatars/other-owner.png"
    untrusted_cover = "https://media.example.invalid/covers/other-owner.png"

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
                cover_url=untrusted_cover,
            ),
            _request(),
            admin,
        )

    repo.get_invite_code.assert_awaited_once_with("INVITE")
    hibp.assert_awaited_once_with("Password-123!")
    created_user = repo.create_with_invite.await_args.args[0]
    assert repo.create_with_invite.await_args.args[1] is invite
    assert "avatar_url" not in created_user
    assert "cover_url" not in created_user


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
    other_user.profile.cover_url = file_url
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
    assert other_profile is not None and other_profile.cover_url == file_url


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
        if re.search(r"\bavatar_url\b\s*=", where_clause) and re.search(
            r"\bcover_url\b\s*=", where_clause
        ):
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
async def test_export_user_data_serializes_all_sections_and_audits_access():
    repo = _repo()
    user_id = uuid4()
    now = datetime.now(UTC)
    session_id = uuid4()
    notification_id = uuid4()
    enrollment_id = uuid4()
    access_log_id = uuid4()
    db_user = SimpleNamespace(
        model_dump=lambda **_kwargs: {
            "id": user_id,
            "email": "student@example.com",
        },
    )
    repo.get.return_value = db_user
    repo.get_user_mfa_export_summary.return_value = (
        1,
        [
            {
                "id": enrollment_id,
                "label": "phone",
                "is_active": True,
                "confirmed_at": now,
                "revoked_at": None,
                "created_at": now,
            }
        ],
    )
    repo.get_user_sessions.return_value = [
        SimpleNamespace(
            id=session_id,
            created_at=now,
            expires_at=now,
            revoked_at=None,
            ip_address="127.0.0.1",
            user_agent="pytest",
            last_seen_at=now,
            mfa_completed_at=now,
        )
    ]
    repo.get_user_notifications.return_value = [
        SimpleNamespace(
            id=notification_id,
            title="Notice",
            body="Body",
            type="info",
            created_at=now,
            read_at=None,
        )
    ]
    repo.get_user_access_logs.return_value = [
        SimpleNamespace(
            id=access_log_id,
            resource_type="profile",
            resource_id=str(user_id),
            action="read",
            created_at=now,
            ip_address="127.0.0.1",
            user_agent="pytest",
            context={"source": "test"},
        )
    ]
    service = UserComplianceService(_Uow(repo), audit=MagicMock())

    with patch(
        "app.services.user.compliance_service.log_data_access", new=AsyncMock()
    ) as log:
        result = await service.export_user_data(SimpleNamespace(id=user_id), _request())

    assert result.profile["email"] == "student@example.com"
    assert result.sessions[0]["id"] == session_id
    assert result.notifications[0]["id"] == notification_id
    assert result.mfa_challenge_count == 1
    assert result.mfa_enrollments[0]["label"] == "phone"
    assert result.access_logs[0]["resource_type"] == "profile"
    repo.get_user_access_logs.assert_awaited_once_with(
        user_id, limit=200, before_dt=None, after_id=None
    )
    log.assert_awaited_once()


@pytest.mark.asyncio
async def test_export_user_data_does_not_overlap_queries_on_shared_session(
    user_factory, db_session
):
    user = await user_factory()
    user_id, session_id, notification_id = user.id, uuid4(), uuid4()
    now = datetime.now(UTC)
    db_session.add_all(
        [
            models.ActiveSession(
                id=session_id,
                user_id=user_id,
                jti=str(uuid4()),
                expires_at=now + timedelta(hours=1),
            ),
            models.Notification(
                id=notification_id,
                user_id=user_id,
                title="Export fixture",
                body="Persisted notification",
                created_at=now,
            ),
            models.DataAccessLog(
                actor_user_id=user_id,
                subject_user_id=user_id,
                resource_type="profile",
                resource_id=str(user_id),
                action="read",
                created_at=now,
            ),
        ]
    )
    await db_session.commit()
    db_session.expunge_all()

    service = UserComplianceService(uow_from_session(db_session), AuditService())
    request = Request(
        {"type": "http", "method": "GET", "path": "/users/me/export", "headers": []}
    )
    pending_queries = set()
    connections = set()
    max_pending_queries = 0

    def before_query(conn, cursor, statement, parameters, context, executemany):
        nonlocal max_pending_queries
        pending_queries.add(id(context))
        connections.add(id(conn.connection))
        max_pending_queries = max(max_pending_queries, len(pending_queries))

    def after_query(conn, cursor, statement, parameters, context, executemany):
        pending_queries.remove(id(context))

    # Observe real driver calls, including the profile read that establishes
    # the session's connection before the three export-section queries.
    engine = db_session.get_bind()
    event.listen(engine, "before_cursor_execute", before_query)
    event.listen(engine, "after_cursor_execute", after_query)
    try:
        result = await service.export_user_data(SimpleNamespace(id=user_id), request)
    finally:
        event.remove(engine, "before_cursor_execute", before_query)
        event.remove(engine, "after_cursor_execute", after_query)

    assert result.profile["id"] == user_id
    assert [item["id"] for item in result.sessions] == [session_id]
    assert [item["id"] for item in result.notifications] == [notification_id]
    assert [item["action"] for item in result.access_logs] == ["read"]
    assert result.access_logs[0]["resource_id"] == str(user_id)
    assert result.mfa_challenge_count == 0
    assert result.mfa_enrollments == []
    assert not pending_queries
    assert len(connections) == 1
    assert max_pending_queries == 1, (
        "Export submitted overlapping statements on the same session/connection"
    )


@pytest.mark.asyncio
async def test_export_user_data_includes_persisted_mfa_summary_without_secrets(
    user_factory, db_session
):
    user = await user_factory()
    other_user = await user_factory()
    user_id = user.id
    now = datetime.now(UTC)
    enrollment_secret = make_test_totp_secret()
    other_enrollment_secret = secrets.token_urlsafe(24)
    enrollment_id = uuid4()
    revoked_enrollment_id = uuid4()
    revoked_enrollment_secret = secrets.token_urlsafe(24)
    revoked_enrollment_created_at = now - timedelta(days=2)
    revoked_enrollment_revoked_at = now - timedelta(days=1)
    expired_token_digest = secrets.token_hex(32)
    expired_otp_digest = secrets.token_hex(32)
    expired_recipient_digest = secrets.token_hex(32)
    token_digest = "a" * 64
    otp_digest = "b" * 64
    recipient_digest = "r" * 64
    db_session.add_all(
        [
            models.MfaTotpEnrollment(
                id=enrollment_id,
                user_id=user_id,
                secret=enrollment_secret,
                label="phone",
                is_active=True,
                confirmed_at=now,
                created_at=now,
            ),
            models.MfaTotpEnrollment(
                id=revoked_enrollment_id,
                user_id=user_id,
                secret=revoked_enrollment_secret,
                label="retired phone",
                is_active=False,
                confirmed_at=revoked_enrollment_created_at,
                revoked_at=revoked_enrollment_revoked_at,
                created_at=revoked_enrollment_created_at,
            ),
            models.MfaChallenge(
                user_id=user_id,
                challenge_type="email_otp",
                flow="login",
                session_identifier="export-fixture",
                client_fingerprint="f" * 64,
                method="email_otp",
                token_digest=token_digest,
                token_key_id="test-key",
                recipient_digest=recipient_digest,
                otp_digest=otp_digest,
                otp_key_id="test-key",
                expires_at=now + timedelta(minutes=5),
            ),
            # Recently expired records remain exportable during the retention window.
            models.MfaChallenge(
                user_id=user_id,
                challenge_type="email_otp",
                flow="login",
                session_identifier="expired-export-fixture",
                client_fingerprint="h" * 64,
                method="email_otp",
                token_digest=expired_token_digest,
                token_key_id="test-key",
                recipient_digest=expired_recipient_digest,
                otp_digest=expired_otp_digest,
                otp_key_id="test-key",
                created_at=now - timedelta(days=2),
                expires_at=now - timedelta(days=1),
            ),
            models.MfaTotpEnrollment(
                user_id=other_user.id,
                secret=other_enrollment_secret,
                label="other phone",
                is_active=True,
                confirmed_at=now,
                created_at=now,
            ),
            models.MfaChallenge(
                user_id=other_user.id,
                challenge_type="email_otp",
                flow="login",
                session_identifier="other-export-fixture",
                client_fingerprint="g" * 64,
                method="email_otp",
                token_digest="c" * 64,
                token_key_id="test-key",
                recipient_digest="s" * 64,
                otp_digest="d" * 64,
                otp_key_id="test-key",
                expires_at=now + timedelta(minutes=5),
            ),
        ]
    )
    await db_session.commit()
    db_session.expunge_all()

    service = UserComplianceService(uow_from_session(db_session), AuditService())
    request = Request(
        {"type": "http", "method": "GET", "path": "/users/me/export", "headers": []}
    )

    result = await service.export_user_data(SimpleNamespace(id=user_id), request)

    assert result.mfa_challenge_count == 2
    assert result.mfa_enrollments == [
        {
            "id": revoked_enrollment_id,
            "label": "retired phone",
            "is_active": False,
            "confirmed_at": revoked_enrollment_created_at.replace(tzinfo=None),
            "revoked_at": revoked_enrollment_revoked_at.replace(tzinfo=None),
            "created_at": revoked_enrollment_created_at.replace(tzinfo=None),
        },
        {
            "id": enrollment_id,
            "label": "phone",
            "is_active": True,
            "confirmed_at": now.replace(tzinfo=None),
            "revoked_at": None,
            "created_at": now.replace(tzinfo=None),
        },
    ]
    exported_json = result.model_dump_json()
    assert enrollment_secret not in exported_json
    assert token_digest not in exported_json
    assert otp_digest not in exported_json
    assert recipient_digest not in exported_json
    assert revoked_enrollment_secret not in exported_json
    assert expired_token_digest not in exported_json
    assert expired_otp_digest not in exported_json
    assert expired_recipient_digest not in exported_json
    assert other_enrollment_secret not in exported_json
    assert '"secret"' not in exported_json
    assert '"token_digest"' not in exported_json
    assert '"otp_digest"' not in exported_json
    # Export order remains deterministic when enrollment timestamps tie.
    same_created_at = now - timedelta(days=3)
    same_time_ids = sorted((uuid4(), uuid4()))
    same_time_user = await user_factory()
    db_session.add_all(
        [
            models.MfaTotpEnrollment(
                id=same_time_ids[1],
                user_id=same_time_user.id,
                secret=secrets.token_urlsafe(24),
                label="later id",
                is_active=True,
                confirmed_at=same_created_at,
                created_at=same_created_at,
            ),
            models.MfaTotpEnrollment(
                id=same_time_ids[0],
                user_id=same_time_user.id,
                secret=secrets.token_urlsafe(24),
                label="earlier id",
                is_active=True,
                confirmed_at=same_created_at,
                created_at=same_created_at,
            ),
        ]
    )
    await db_session.commit()
    db_session.expunge_all()

    same_time_result = await service.export_user_data(
        SimpleNamespace(id=same_time_user.id), request
    )

    assert [item["id"] for item in same_time_result.mfa_enrollments] == same_time_ids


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


@pytest.mark.asyncio
async def test_export_user_data_includes_all_owner_sessions_and_notifications(
    user_factory, db_session
) -> None:
    owner = await user_factory()
    unrelated = await user_factory()
    owner_id = owner.id
    unrelated_id = unrelated.id
    now = datetime.now(UTC)

    owner_sessions = [
        models.ActiveSession(
            id=uuid4(),
            user_id=owner_id,
            jti=str(uuid4()),
            created_at=now - timedelta(seconds=index),
            expires_at=now + timedelta(days=30),
        )
        for index in range(51)
    ]
    unrelated_sessions = [
        models.ActiveSession(
            id=uuid4(),
            user_id=unrelated_id,
            jti=str(uuid4()),
            created_at=now + timedelta(seconds=index + 1),
            expires_at=now + timedelta(days=30),
        )
        for index in range(2)
    ]
    owner_notifications = [
        models.Notification(
            id=uuid4(),
            user_id=owner_id,
            title=f"Owner export notice {index}",
            body=f"Owner body {index}",
            type="info",
            created_at=now - timedelta(seconds=index),
        )
        for index in range(101)
    ]
    unrelated_notifications = [
        models.Notification(
            id=uuid4(),
            user_id=unrelated_id,
            title=f"Unrelated export notice {index}",
            body=f"Unrelated body {index}",
            type="info",
            created_at=now + timedelta(seconds=index + 1),
        )
        for index in range(2)
    ]
    db_session.add_all(
        [
            *owner_sessions,
            *unrelated_sessions,
            *owner_notifications,
            *unrelated_notifications,
        ]
    )
    await db_session.commit()
    db_session.expunge_all()

    service = UserComplianceService(uow_from_session(db_session), AuditService())
    request = Request(
        {"type": "http", "method": "GET", "path": "/users/me/export", "headers": []}
    )

    result = await service.export_user_data(SimpleNamespace(id=owner_id), request)

    exported_session_ids = [item["id"] for item in result.sessions]
    expected_session_ids = [item.id for item in owner_sessions]
    assert exported_session_ids == expected_session_ids
    assert len(set(exported_session_ids)) == len(expected_session_ids)

    exported_notification_ids = [item["id"] for item in result.notifications]
    expected_notification_ids = [item.id for item in owner_notifications]
    assert exported_notification_ids == expected_notification_ids
    assert len(set(exported_notification_ids)) == len(expected_notification_ids)


@pytest.mark.asyncio
async def test_export_user_data_includes_all_owner_access_logs_over_page_limit(
    user_factory, db_session
):
    owner = await user_factory()
    unrelated = await user_factory()
    owner_id = owner.id
    unrelated_id = unrelated.id
    shared_timestamp = datetime.now(UTC)

    owner_logs = [
        models.DataAccessLog(
            id=uuid4(),
            actor_user_id=owner_id,
            subject_user_id=owner_id,
            resource_type="profile",
            resource_id=f"owner-access-log-{index:04d}",
            action="read",
            created_at=shared_timestamp,
        )
        for index in range(2001)
    ]
    unrelated_logs = [
        models.DataAccessLog(
            id=uuid4(),
            actor_user_id=unrelated_id,
            subject_user_id=unrelated_id,
            resource_type="profile",
            resource_id=f"unrelated-access-log-{index}",
            action="read",
            created_at=shared_timestamp + timedelta(seconds=index + 1),
        )
        for index in range(3)
    ]
    db_session.add_all([*owner_logs, *unrelated_logs])
    await db_session.commit()
    db_session.expunge_all()

    service = UserComplianceService(uow_from_session(db_session), AuditService())
    request = Request(
        {"type": "http", "method": "GET", "path": "/users/me/export", "headers": []}
    )

    result = await service.export_user_data(SimpleNamespace(id=owner_id), request)

    expected_resource_ids = [
        item.resource_id
        for item in sorted(owner_logs, key=lambda item: item.id, reverse=True)
    ]
    exported_resource_ids = [item["resource_id"] for item in result.access_logs]
    assert exported_resource_ids == expected_resource_ids
    assert len(exported_resource_ids) == 2001
    assert len(set(exported_resource_ids)) == 2001
    assert not any(item.startswith("unrelated-") for item in exported_resource_ids)


@pytest.mark.asyncio
async def test_export_leaves_out_what_identifies_other_people(
    async_client, user_factory, db_session
):
    """Being looked up is the person's data; who looked, and from where, is not."""
    viewer = await user_factory(full_name="Export Viewer")
    person = await user_factory(full_name="Quillon Exportee")
    person_id = person.id
    viewer_token, _ = await create_access_token(str(viewer.id), db_session)
    person_token, _ = await create_access_token(str(person_id), db_session)

    def signed_in(token: str, browser: str) -> dict[str, str]:
        return {"Authorization": f"Bearer {token}", "User-Agent": browser}

    looked_up = await async_client.get(
        "/users",
        params={"full_name": "Quillon"},
        headers=signed_in(viewer_token, "ViewerBrowser/7.7"),
    )
    assert looked_up.status_code == 200, looked_up.text
    assert [item["id"] for item in looked_up.json()] == [str(person_id)]
    own = await async_client.get(
        "/users/me", headers=signed_in(person_token, "OwnBrowser/1.0")
    )
    assert own.status_code == 200, own.text
    # A row whose actor account is gone, one from another active account with
    # context, and one own row carrying context.
    db_session.add_all(
        [
            models.DataAccessLog(
                actor_user_id=None,
                subject_user_id=person_id,
                resource_type="profile",
                resource_id=str(person_id),
                action="export",
                ip_address="198.51.100.77",
                user_agent="GoneBrowser/1.0",
                context={"operator": "removed account"},
            ),
            models.DataAccessLog(
                actor_user_id=viewer.id,
                subject_user_id=person_id,
                resource_type="profile",
                resource_id=str(person_id),
                action="support_view",
                ip_address="198.51.100.88",
                user_agent="SupportBrowser/2.0",
                context={"reason": "support check"},
                signature="sig-other-actor",
            ),
            models.DataAccessLog(
                actor_user_id=person_id,
                subject_user_id=person_id,
                resource_type="profile",
                resource_id=str(person_id),
                action="self_check",
                ip_address="198.51.100.10",
                user_agent="OwnBrowser/1.0",
                context={"note": "self check"},
                signature="sig-own-actor",
            ),
        ]
    )
    await db_session.commit()

    first_export = await async_client.post(
        "/users/me/export", headers=signed_in(person_token, "OwnBrowser/1.0")
    )
    assert first_export.status_code == 200, first_export.text
    # The export writes its own event after reading, so a second one lists it.
    exported = await async_client.post(
        "/users/me/export", headers=signed_in(person_token, "OwnBrowser/1.0")
    )

    assert exported.status_code == 200, exported.text
    rows = exported.json()["access_logs"]
    own_rows = [row for row in rows if row["user_agent"] is not None]
    other_rows = [row for row in rows if row["user_agent"] is None]
    assert {row["user_agent"] for row in own_rows} == {"OwnBrowser/1.0"}
    assert sorted(row["action"] for row in own_rows) == [
        "export",
        "read",
        "self_check",
    ]
    assert all(row["ip_address"] for row in own_rows)
    self_check_row = next(row for row in own_rows if row["action"] == "self_check")
    assert self_check_row["context"] == {"note": "self check"}
    assert self_check_row["ip_address"] == "198.51.100.10"
    assert sorted(row["action"] for row in other_rows) == [
        "export",
        "read",
        "support_view",
    ]
    for row in other_rows:
        assert row["ip_address"] is None
        assert row["context"] is None
        assert row["resource_type"] == "profile"
        assert row["resource_id"] == str(person_id)
        assert row["created_at"]
    for leaked in (
        "ViewerBrowser/7.7",
        "SupportBrowser/2.0",
        "GoneBrowser/1.0",
        "198.51.100.88",
        "198.51.100.77",
        "support check",
        "removed account",
        "sig-other-actor",
        "sig-own-actor",
        str(viewer.id),
    ):
        assert leaked not in exported.text
    # Only the answer is trimmed; the audit rows keep what they recorded.
    stored = (
        await db_session.execute(
            select(
                models.DataAccessLog.actor_user_id,
                models.DataAccessLog.ip_address,
                models.DataAccessLog.user_agent,
                models.DataAccessLog.context,
                models.DataAccessLog.signature,
            ).where(models.DataAccessLog.subject_user_id == person_id)
        )
    ).all()
    stored_by_agent = {row.user_agent: row for row in stored}
    assert {
        "ViewerBrowser/7.7",
        "SupportBrowser/2.0",
        "GoneBrowser/1.0",
    } <= stored_by_agent.keys()
    assert stored_by_agent["SupportBrowser/2.0"].actor_user_id == viewer.id
    assert stored_by_agent["SupportBrowser/2.0"].ip_address == "198.51.100.88"
    assert stored_by_agent["SupportBrowser/2.0"].context == {"reason": "support check"}
    assert stored_by_agent["SupportBrowser/2.0"].signature == "sig-other-actor"
    assert stored_by_agent["GoneBrowser/1.0"].actor_user_id is None
    assert stored_by_agent["GoneBrowser/1.0"].ip_address == "198.51.100.77"
    assert stored_by_agent["GoneBrowser/1.0"].context == {"operator": "removed account"}


@pytest.mark.asyncio
async def test_export_omits_account_session_and_audit_secrets(
    async_client, user_factory, db_session
):
    person = await user_factory(full_name="Secret Guard")
    person_id = person.id
    person_email = person.email
    person_hashed_password = person.hashed_password
    person_token, _ = await create_access_token(str(person_id), db_session)
    now = datetime.now(UTC)

    extra_jti = str(uuid4())
    extra_signing_key = secrets.token_urlsafe(32)
    extra_fingerprint = secrets.token_hex(32)
    recovery_hash = secrets.token_hex(32)
    email_token_hash = secrets.token_hex(32)
    audit_signature = secrets.token_hex(32)

    extra_session = models.ActiveSession(
        user_id=person_id,
        jti=extra_jti,
        signing_key=extra_signing_key,
        fingerprint_hash=extra_fingerprint,
        expires_at=now + timedelta(hours=1),
    )
    db_session.add_all(
        [
            extra_session,
            models.RecoveryCode(user_id=person_id, code_hash=recovery_hash),
            models.EmailChangeToken(
                user_id=person_id,
                new_email="pending-export@example.com",
                token_hash=email_token_hash,
                expires_at=now + timedelta(hours=1),
            ),
            models.DataAccessLog(
                actor_user_id=person_id,
                subject_user_id=person_id,
                resource_type="profile",
                resource_id=str(person_id),
                action="read",
                signature=audit_signature,
            ),
        ]
    )
    await db_session.commit()
    extra_session_id = str(extra_session.id)

    exported = await async_client.post(
        "/users/me/export",
        headers={"Authorization": f"Bearer {person_token}"},
    )

    assert exported.status_code == 200, exported.text
    body = exported.text
    assert person_email in body
    assert extra_session_id in body
    for forbidden in (
        person_hashed_password,
        extra_jti,
        extra_signing_key,
        extra_fingerprint,
        recovery_hash,
        email_token_hash,
        audit_signature,
        '"hashed_password"',
        '"signing_key"',
        '"fingerprint_hash"',
        '"code_hash"',
        '"token_hash"',
        '"signature"',
    ):
        assert forbidden not in body
