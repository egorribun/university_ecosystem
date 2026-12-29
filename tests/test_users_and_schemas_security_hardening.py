"""TDD regression tests for user, schema and auth security fixes.

Covers:
- allowlist defense-in-depth blocking created_at/sensitive mass assignment
- SecureBaseModel preserves password whitespace asymmetrically
- _enforce_profile_cache_integrity handles OverflowError, bool, non-finite floats
- admin_update_user email change clears verification & email MFA, handles IntegrityError
- admin create_user propagates tenant_id, validates & consumes invite codes, normalizes email
- confirm_email_change flushes DB before Redis revocation and aligns User -> Token lock order
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from fastapi import HTTPException, Request
from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

import app.models as models
from app.api import users as users_api
from app.auth import mfa
from app.core.exceptions.domain import BusinessRuleViolation, EntityAlreadyExists
from app.models.enums import UserRole
from app.repositories.active_session_repository import ActiveSessionRepository
from app.repositories.auth_repository import AuthRepository
from app.repositories.unit_of_work import uow_from_session
from app.repositories.user_repository import UserRepository
from app.schemas import schemas
from app.services.auth_service import AuthService, _hash_token
from app.services.user.logic import update_user_attributes
from app.services.user.profile_service import UserProfileService
from tests.conftest import call_injected


def _http_request(
    *, method: str = "GET", path: str = "/", headers: dict[str, str] | None = None
) -> Request:
    request = Request(
        {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": method,
            "scheme": "http",
            "path": path,
            "raw_path": path.encode("ascii"),
            "query_string": b"",
            "root_path": "",
            "headers": [
                (k.lower().encode("latin-1"), v.encode("latin-1"))
                for k, v in (headers or {}).items()
            ],
            "client": ("127.0.0.1", 50000),
            "server": ("testserver", 80),
        }
    )
    request.state.active_session = SimpleNamespace(signing_key="secret")
    return request


def _signed_envelope(expires_at: object) -> str:
    payload = {"version": 1, "expiresAt": expires_at, "data": {"ok": True}}
    payload_json = json.dumps(payload, separators=(",", ":"))
    digest = hmac.new(b"secret", payload_json.encode(), hashlib.sha256).digest()
    return json.dumps(
        {**payload, "signature": base64.b64encode(digest).decode("ascii")}
    )


def test_be_api_001_update_user_attributes_blocks_created_at_and_unlisted_fields() -> (
    None
):
    original_created_at = datetime(2024, 1, 1, tzinfo=UTC)
    original_tenant_id = uuid4()
    original_hash = "keep"
    mutated_hash = "pwned"
    user = SimpleNamespace(
        id=uuid4(),
        created_at=original_created_at,
        tenant_id=original_tenant_id,
        hashed_password=original_hash,
        preferences=None,
        profile=None,
        education_path=None,
    )

    update_user_attributes(
        user,
        {
            "created_at": None,
            "tenant_id": uuid4(),
            "hashed_password": mutated_hash,
            "full_name": "Allowed Name",
            "preferences": {"timezone": "UTC", "user_id": uuid4()},
            "profile": {"about": "Bio", "user_id": uuid4()},
        },
    )

    assert user.created_at == original_created_at
    assert user.tenant_id == original_tenant_id
    assert user.hashed_password == original_hash
    assert user.profile.full_name == "Allowed Name"
    assert user.profile.about == "Bio"
    assert user.profile.user_id == user.id
    assert user.preferences.timezone == "UTC"
    assert user.preferences.user_id == user.id


@pytest.mark.asyncio
async def test_be_api_001_update_user_profile_excludes_created_at() -> None:
    original_created_at = datetime(2024, 1, 1, tzinfo=UTC)
    user_id = uuid4()
    db_user = SimpleNamespace(
        id=user_id,
        created_at=original_created_at,
        role=UserRole.STUDENT,
        email="student@example.com",
        preferences=None,
        profile=None,
        education_path=None,
    )
    repo = MagicMock()
    repo.db = AsyncMock()
    repo.get_orm_for_update_with_relations = AsyncMock(return_value=db_user)
    repo._to_dto.return_value = SimpleNamespace(id=user_id)
    uow = MagicMock()
    uow.users = repo
    uow.commit = AsyncMock()
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=None)
    service = UserProfileService(uow, MagicMock(), AsyncMock())

    update_model = schemas.UserProfileUpdate.model_construct(
        full_name="Updated",
        created_at=None,
        _fields_set={"full_name", "created_at"},
    )
    with patch(
        "app.services.user.profile_service.attach_pending_email",
        new=AsyncMock(return_value=SimpleNamespace(id=user_id)),
    ):
        await service.update_user_profile(
            SimpleNamespace(id=user_id), update_model, _http_request()
        )

    assert db_user.created_at == original_created_at
    assert db_user.profile.full_name == "Updated"


@pytest.mark.parametrize(
    "payload",
    [
        {"created_at": None},
        {"created_at": "2026-01-01T00:00:00Z"},
        {"full_name": "Allowed", "created_at": None},
        {"unknown_field": "x"},
        {"role": "admin"},
        {"preferences": {"created_at": None}},
        {"preferences": {"created_at": "2026-01-01T00:00:00Z"}},
        {"preferences": {"timezone": "UTC", "unknown_pref": True}},
    ],
)
def test_be_api_001_user_profile_update_rejects_created_at_and_extra_keys(
    payload: dict[str, object],
) -> None:
    with pytest.raises(ValidationError):
        schemas.UserProfileUpdate.model_validate(payload)


def test_be_api_001_user_profile_update_allows_valid_inputs_and_user_out_keeps_orm_prefs() -> (
    None
):
    valid = schemas.UserProfileUpdate.model_validate(
        {"preferences": {"timezone": "UTC", "dnd_enabled": False}}
    )
    assert valid.preferences is not None
    assert valid.preferences.timezone == "UTC"

    none_prefs = schemas.UserProfileUpdate.model_validate({"preferences": None})
    assert none_prefs.preferences is None

    from_attrs = schemas.UserProfileUpdate.model_validate(
        SimpleNamespace(full_name="Attr User")
    )
    assert from_attrs.full_name == "Attr User"

    pref_model = schemas.UserPreferencesBase(timezone="UTC")
    with_model_prefs = schemas.UserProfileUpdate(preferences=pref_model)
    assert with_model_prefs.preferences is not None
    assert with_model_prefs.preferences.timezone == "UTC"

    user_id = uuid4()
    orm_prefs = models.UserPreferences(
        user_id=user_id,
        dnd_enabled=False,
        timezone="UTC",
    )
    orm_user = SimpleNamespace(
        id=user_id,
        email="orm@example.com",
        role=UserRole.STUDENT,
        group_id=None,
        is_active=True,
        mfa_required=False,
        mfa_default_method=None,
        mfa_last_verified_at=None,
        created_at=datetime(2026, 1, 1, tzinfo=UTC),
        email_verified_at=None,
        email_mfa_enabled_at=None,
        profile=None,
        education_path=None,
        preferences=orm_prefs,
        totp_enrollments=[],
        pending_email=None,
        recovery_codes=[],
    )
    serialized = schemas.UserOut.model_validate(orm_user)
    assert serialized.preferences is not None
    assert serialized.preferences.timezone == "UTC"


def test_be_api_002_password_fields_preserve_leading_and_trailing_whitespace() -> None:
    created = schemas.UserCreate(
        email="  alice@example.com  ",
        password="  pass phrase  ",
        full_name="  Alice  ",
    )
    assert created.email == "alice@example.com"
    assert created.full_name == "Alice"
    assert created.password == "  pass phrase  "

    reset = schemas.ResetPasswordIn(token="  tok  ", password="  reset pass  ")
    assert reset.token == "tok"
    assert reset.password == "  reset pass  "

    email_change = schemas.UserEmailChangeIn(
        email="  bob@example.com  ", password="  cur pass  "
    )
    assert email_change.password == "  cur pass  "

    pw_change = schemas.UserPasswordChangeIn(
        current_password="  old pass  ", new_password="  new pass 123  "
    )
    assert pw_change.current_password == "  old pass  "
    assert pw_change.new_password == "  new pass 123  "


@pytest.mark.parametrize(
    "bad_expires_at", [1e30, True, False, float("inf"), float("nan")]
)
def test_be_api_010_profile_cache_envelope_rejects_overflow_bool_and_nonfinite(
    bad_expires_at: object,
) -> None:
    request = _http_request(
        headers={users_api.PROFILE_CACHE_HEADER: _signed_envelope(bad_expires_at)}
    )
    with pytest.raises(HTTPException) as exc:
        users_api._enforce_profile_cache_integrity(request)
    assert exc.value.status_code == 400


@pytest.mark.asyncio
async def test_sec_006_be_svc_002_admin_email_change_clears_verification_and_email_mfa(
    db_session, test_user, mock_global_redis
) -> None:
    now = datetime.now(UTC)
    test_user.email_verified_at = now
    test_user.email_mfa_enabled_at = now
    test_user.mfa_default_method = mfa.MFA_METHOD_EMAIL_OTP
    test_user.mfa_required = True
    db_session.add(
        models.MfaChallenge(
            user_id=test_user.id,
            challenge_type=mfa.MFA_METHOD_EMAIL_OTP,
            flow="login",
            session_identifier="sess-1",
            client_fingerprint="fp-1",
            method=mfa.MFA_METHOD_EMAIL_OTP,
            token_digest=hashlib.sha256(secrets.token_bytes(16)).hexdigest(),
            token_key_id="k1",
            recipient_digest=hashlib.sha256(b"recipient").hexdigest(),
            expires_at=now + timedelta(minutes=10),
        )
    )
    db_session.add(
        models.TrustedDevice(
            user_id=test_user.id,
            token_hash=hashlib.sha256(b"trusted-device").hexdigest(),
            token_key_id="k1",
            binding_digest=hashlib.sha256(b"binding").hexdigest(),
            expires_at=now + timedelta(days=7),
        )
    )
    await db_session.commit()

    service = UserProfileService(uow_from_session(db_session), MagicMock(), AsyncMock())
    new_email = f"admin-changed-{uuid4().hex}@example.net"
    await service.admin_update_user(
        test_user.id,
        schemas.UserAdminUpdate(email=new_email),
        _http_request(method="PATCH", path=f"/users/{test_user.id}"),
        SimpleNamespace(id=uuid4(), role="admin"),
    )

    await db_session.refresh(test_user)
    assert test_user.email == new_email
    assert test_user.email_verified_at is None
    assert test_user.email_mfa_enabled_at is None
    assert test_user.mfa_default_method is None
    remaining_challenges = (
        await db_session.scalars(
            select(models.MfaChallenge).where(
                models.MfaChallenge.user_id == test_user.id
            )
        )
    ).all()
    remaining_devices = (
        await db_session.scalars(
            select(models.TrustedDevice).where(
                models.TrustedDevice.user_id == test_user.id
            )
        )
    ).all()
    assert remaining_challenges == []
    assert remaining_devices == []


@pytest.mark.asyncio
async def test_be_svc_002_admin_update_user_maps_integrity_errors() -> None:
    user_id = uuid4()
    db_user = SimpleNamespace(
        id=user_id,
        email="old@example.com",
        role=UserRole.STUDENT,
        group_id=None,
        is_active=True,
    )
    repo = MagicMock()
    repo.db = AsyncMock()
    repo.get_orm_for_update_with_relations = AsyncMock(return_value=db_user)
    uow = MagicMock()
    uow.users = repo
    uow.rollback = AsyncMock()
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=None)
    service = UserProfileService(uow, MagicMock(), AsyncMock())

    uow.flush = AsyncMock(
        side_effect=IntegrityError("UPDATE", {}, Exception("ux_users_lower_email"))
    )
    with pytest.raises(EntityAlreadyExists):
        await service.admin_update_user(
            user_id,
            schemas.UserAdminUpdate(email="dup@example.com"),
            _http_request(),
            SimpleNamespace(id=uuid4(), role="admin"),
        )
    uow.rollback.assert_awaited_once()

    # Without a driver error the message of the failure itself is read.
    uow.rollback.reset_mock()
    uow.flush = AsyncMock(
        side_effect=IntegrityError("UPDATE users SET EMAIL=?", {}, None)
    )
    with pytest.raises(EntityAlreadyExists):
        await service.admin_update_user(
            user_id,
            schemas.UserAdminUpdate(email="dup@example.com"),
            _http_request(),
            SimpleNamespace(id=uuid4(), role="admin"),
        )
    uow.rollback.assert_awaited_once()

    uow.rollback.reset_mock()
    uow.flush = AsyncMock(
        side_effect=IntegrityError("UPDATE", {}, Exception("fk_users_group_id"))
    )
    with pytest.raises(BusinessRuleViolation):
        await service.admin_update_user(
            user_id,
            schemas.UserAdminUpdate(group_id=uuid4()),
            _http_request(),
            SimpleNamespace(id=uuid4(), role="admin"),
        )
    uow.rollback.assert_awaited_once()


@pytest.mark.asyncio
async def test_be_svc_001_admin_create_user_sets_tenant_normalizes_email_and_consumes_invite(
    db_session, monkeypatch
) -> None:
    from app.core.config import settings
    from app.core.tenant import set_current_tenant, tenant_id_ctx
    from app.models.tenant import Tenant
    from app.services.user.admin_creation import create_admin_user
    from app.services.user.compliance_service import UserComplianceService

    tenant_id = uuid4()
    db_session.add(
        Tenant(
            id=tenant_id,
            name="Test Tenant",
            slug=f"t-{tenant_id.hex[:8]}",
            is_active=True,
        )
    )
    await db_session.commit()
    monkeypatch.setattr(settings, "mvp_tenant_id", tenant_id)
    monkeypatch.setattr(settings, "password_hibp_check_enabled", False)
    tenant_token = set_current_tenant(tenant_id)
    try:
        invite = models.InviteCode(
            code=f"TEACH-{uuid4().hex[:8]}",
            role=UserRole.TEACHER.value,
            is_active=True,
            is_used=False,
        )
        db_session.add(invite)
        await db_session.commit()

        uow = uow_from_session(db_session)
        compliance = UserComplianceService(uow, MagicMock())
        admin = SimpleNamespace(id=uuid4(), role=UserRole.ADMIN)
        sample_credential = f"TestCred-{uuid4().hex[:8]}A1!"
        payload = schemas.UserCreate(
            email=f"  Teacher.{uuid4().hex[:6]}@Example.COM  ",
            password=sample_credential,
            role=UserRole.TEACHER,
            invite_code=invite.code,
        )

        with patch.object(users_api, "sync_group_participant", AsyncMock()):
            created = await call_injected(
                users_api.create_user,
                data=payload,
                request=_http_request(method="POST", path="/users"),
                user=admin,
                provides={"UserComplianceService": compliance},
            )

        assert created.email == payload.email.strip().lower()
        db_row = await db_session.get(models.User, created.id)
        assert db_row is not None
        assert db_row.tenant_id == tenant_id
        await db_session.refresh(invite)
        assert invite.is_used is True

        # Reusing the same invite code must fail
        second_payload = schemas.UserCreate(
            email=f"second-{uuid4().hex[:6]}@example.com",
            password=sample_credential,
            role=UserRole.TEACHER,
            invite_code=invite.code,
        )
        with pytest.raises(BusinessRuleViolation):
            await create_admin_user(
                uow, MagicMock(), second_payload, _http_request(), admin
            )
    finally:
        tenant_id_ctx.reset(tenant_token)


@pytest.mark.asyncio
async def test_be_svc_001_admin_create_user_all_branches(monkeypatch) -> None:
    from app.core.config import settings
    from app.core.exceptions.domain import PermissionDenied
    from app.services.user.admin_creation import create_admin_user

    uow = MagicMock()
    uow.session = AsyncMock()
    uow.commit = AsyncMock()
    uow.rollback = AsyncMock()
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=None)
    uow.users = MagicMock()
    uow.users.get_invite_code = AsyncMock(return_value=None)
    uow.users.create_with_invite = AsyncMock()
    audit = MagicMock()
    admin = SimpleNamespace(id=uuid4(), role=UserRole.ADMIN)
    sample_credential = f"TestCred-{uuid4().hex[:8]}A1!"
    student_payload = schemas.UserCreate(
        email="student@example.com",
        password=sample_credential,
        role=UserRole.STUDENT,
    )

    # Non-admin denied
    with pytest.raises(PermissionDenied):
        await create_admin_user(
            uow,
            audit,
            student_payload,
            _http_request(),
            SimpleNamespace(id=uuid4(), role=UserRole.STUDENT),
        )

    monkeypatch.setattr(
        "app.services.user.admin_creation.require_mvp_tenant",
        AsyncMock(return_value=None),
    )
    monkeypatch.setattr(settings, "password_hibp_check_enabled", True)
    hibp_mock = AsyncMock()
    monkeypatch.setattr(
        "app.services.user.admin_creation.validate_password_hibp", hibp_mock
    )
    monkeypatch.setattr(
        "app.services.user.admin_creation.get_password_hash",
        AsyncMock(return_value="argon2-hash"),
    )

    # Teacher without invite code -> BusinessRuleViolation
    teacher_no_invite = schemas.UserCreate(
        email="t@example.com", password=sample_credential, role=UserRole.TEACHER
    )
    with pytest.raises(BusinessRuleViolation) as refused:
        await create_admin_user(uow, audit, teacher_no_invite, _http_request(), admin)
    assert refused.value.message == "errors.users.invite_code_required"
    hibp_mock.assert_awaited_once()

    # Student without tenant_id succeeds
    created_dto = SimpleNamespace(id=uuid4(), email="student@example.com")
    uow.users.create_with_invite.return_value = created_dto
    result = await create_admin_user(
        uow, audit, student_payload, _http_request(), admin
    )
    assert result is created_dto
    assert "tenant_id" not in uow.users.create_with_invite.await_args.args[0]

    # Duplicate email IntegrityError -> EntityAlreadyExists, however it is named
    for cause in (
        "ux_users_lower_email",
        'violates unique constraint "users_email_key"',
        "UNIQUE constraint failed: users.EMAIL",
    ):
        uow.users.create_with_invite.side_effect = IntegrityError(
            "INSERT", {}, Exception(cause)
        )
        with pytest.raises(EntityAlreadyExists):
            await create_admin_user(uow, audit, student_payload, _http_request(), admin)

    # Other IntegrityError -> BusinessRuleViolation
    uow.users.create_with_invite.side_effect = IntegrityError(
        "INSERT", {}, Exception("fk_group_id")
    )
    with pytest.raises(BusinessRuleViolation) as refused:
        await create_admin_user(uow, audit, student_payload, _http_request(), admin)
    assert refused.value.message == "errors.users.create_failed"


@pytest.mark.asyncio
async def test_be_svc_007_confirm_email_change_locked_all_branches(monkeypatch) -> None:
    from app.core.exceptions.domain import EntityNotFound
    from app.services.auth.email_change import confirm_email_change_locked

    user_id = uuid4()
    db_user = SimpleNamespace(
        id=user_id,
        email="old@example.com",
        email_verified_at=None,
        email_mfa_enabled_at=datetime.now(UTC),
        mfa_epoch=1,
        mfa_default_method=mfa.MFA_METHOD_EMAIL_OTP,
    )
    auth_service = MagicMock()
    auth_service.audit = MagicMock()
    auth_service.uow = MagicMock()
    auth_service.uow.flush = AsyncMock()
    auth_service.uow.commit = AsyncMock()
    auth_service.uow.rollback = AsyncMock()
    auth_service.uow.__aenter__ = AsyncMock(return_value=auth_service.uow)
    auth_service.uow.__aexit__ = AsyncMock(return_value=None)
    auth_service.auth_repo = MagicMock()
    auth_service.auth_repo.db = AsyncMock()
    auth_service.user_repo = MagicMock()
    auth_service.user_repo.check_email_exists = AsyncMock(return_value=False)

    # 1. Missing user -> EntityNotFound
    auth_service.user_repo.get_orm_for_update = AsyncMock(return_value=None)
    with pytest.raises(EntityNotFound):
        await confirm_email_change_locked(auth_service, db_user, "tok", _http_request())

    # 2. Missing token -> 400
    auth_service.user_repo.get_orm_for_update = AsyncMock(return_value=db_user)
    auth_service.auth_repo.get_valid_email_change_token = AsyncMock(return_value=None)
    with pytest.raises(HTTPException) as exc:
        await confirm_email_change_locked(auth_service, db_user, "tok", _http_request())
    assert exc.value.status_code == 400

    # 3. Naive expired token -> 400
    expired_record = SimpleNamespace(
        id=uuid4(),
        user_id=user_id,
        used=False,
        new_email="new@example.com",
        expires_at=datetime.now(UTC).replace(tzinfo=None) - timedelta(minutes=5),
    )
    auth_service.auth_repo.get_valid_email_change_token = AsyncMock(
        return_value=expired_record
    )
    with pytest.raises(HTTPException) as exc:
        await confirm_email_change_locked(auth_service, db_user, "tok", _http_request())
    assert exc.value.status_code == 400

    # 4. Pre-check email conflict -> 400
    valid_record = SimpleNamespace(
        id=uuid4(),
        user_id=user_id,
        used=False,
        new_email="taken@example.com",
        expires_at=datetime.now(UTC) + timedelta(minutes=10),
    )
    auth_service.auth_repo.get_valid_email_change_token = AsyncMock(
        return_value=valid_record
    )
    auth_service.user_repo.check_email_exists = AsyncMock(return_value=True)
    with (
        patch("app.services.auth.email_change.attach_pending_email", new=AsyncMock()),
        pytest.raises(HTTPException) as exc,
    ):
        await confirm_email_change_locked(auth_service, db_user, "tok", _http_request())
    assert exc.value.status_code == 400

    # 5. Happy path with email_otp default method cleared and user is db_user
    auth_service.user_repo.check_email_exists = AsyncMock(return_value=False)
    with (
        patch(
            "app.services.auth.email_change.refresh_user_mfa_preferences",
            new=AsyncMock(),
        ),
        patch(
            "app.services.auth.email_change.collect_mfa_session_revocations",
            new=AsyncMock(return_value=[]),
        ),
        patch(
            "app.services.auth.email_change.publish_mfa_session_revocations",
            new=AsyncMock(),
        ),
        patch(
            "app.services.auth.email_change.ensure_mfa_relationships_loaded",
            new=AsyncMock(),
        ),
        patch("app.services.auth.email_change.attach_pending_email", new=AsyncMock()),
    ):
        confirmed = await confirm_email_change_locked(
            auth_service, db_user, "tok", _http_request()
        )
    assert confirmed is db_user
    assert db_user.email == "taken@example.com"
    assert db_user.mfa_default_method is None

    # 6. Happy path when caller passes a DTO (user is not db_user) and default method is not email_otp
    db_user.mfa_default_method = "totp"
    caller_dto = SimpleNamespace(id=user_id, email="old@example.com")
    with (
        patch(
            "app.services.auth.email_change.refresh_user_mfa_preferences",
            new=AsyncMock(),
        ),
        patch(
            "app.services.auth.email_change.collect_mfa_session_revocations",
            new=AsyncMock(return_value=[]),
        ),
        patch(
            "app.services.auth.email_change.publish_mfa_session_revocations",
            new=AsyncMock(),
        ),
        patch(
            "app.services.auth.email_change.ensure_mfa_relationships_loaded",
            new=AsyncMock(),
        ),
        patch(
            "app.services.auth.email_change.attach_pending_email", new=AsyncMock()
        ) as attach_mock,
    ):
        confirmed2 = await confirm_email_change_locked(
            auth_service, caller_dto, "tok", _http_request()
        )
    assert confirmed2 is db_user
    assert attach_mock.await_count == 2


@pytest.mark.asyncio
async def test_be_svc_007_confirm_email_change_flushes_before_redis_revocation_and_locks_user_first(
    db_session, test_user, user_factory, mock_global_redis, monkeypatch
) -> None:
    other = await user_factory(email=f"taken-{uuid4().hex}@example.net", is_active=True)
    token_plain = secrets.token_urlsafe(32)
    db_session.add(
        models.EmailChangeToken(
            user_id=test_user.id,
            new_email=other.email,
            token_hash=_hash_token(token_plain),
            expires_at=datetime.now(UTC) + timedelta(hours=1),
            used=False,
        )
    )
    await db_session.commit()

    uow = uow_from_session(db_session)
    auth_repo = AuthRepository(db_session)
    user_repo = UserRepository(db_session)
    auth_service = AuthService(
        audit=MagicMock(),
        auth_repo=auth_repo,
        user_repo=user_repo,
        session_repo=ActiveSessionRepository(db_session),
        uow=uow,
    )

    call_order: list[str] = []
    real_lock_user = user_repo.get_orm_for_update
    real_get_token = auth_repo.get_valid_email_change_token

    async def tracked_lock_user(uid):
        call_order.append("lock_user")
        return await real_lock_user(uid)

    async def tracked_get_token(token_hash, *, with_for_update: bool = False):
        if with_for_update:
            call_order.append("lock_token")
        return await real_get_token(token_hash, with_for_update=with_for_update)

    monkeypatch.setattr(user_repo, "get_orm_for_update", tracked_lock_user)
    monkeypatch.setattr(auth_repo, "get_valid_email_change_token", tracked_get_token)
    monkeypatch.setattr(user_repo, "check_email_exists", AsyncMock(return_value=False))

    publish_mock = AsyncMock()
    with (
        patch(
            "app.services.auth.email_change.publish_mfa_session_revocations",
            publish_mock,
        ),
        pytest.raises(HTTPException) as exc,
    ):
        await call_injected(
            users_api.verify_email_change,
            payload=schemas.UserEmailConfirmIn(token=token_plain),
            request=_http_request(method="POST", path="/users/me/email/confirm"),
            user=test_user,
            provides={"AuthService": auth_service, "AsyncDatabaseSession": db_session},
        )

    assert exc.value.status_code == 400
    assert call_order == ["lock_user", "lock_token"]
    publish_mock.assert_not_awaited()


# (model, column, field of the create payload)
_STORED_ACCOUNT_TEXTS = [
    (models.UserProfile, "full_name", "full_name"),
    (models.UserProfile, "about", "about"),
    (models.UserProfile, "telegram", "telegram"),
    (models.UserProfile, "status", "profile_status"),
    (models.UserProfile, "department", "profile_department"),
    (models.UserProfile, "position", "position"),
    (models.UserProfile, "achievements", "achievements"),
    (models.EducationPath, "institute", "institute"),
    (models.EducationPath, "course", "course"),
    (models.EducationPath, "education_level", "education_level"),
    (models.EducationPath, "track", "track"),
    (models.EducationPath, "program", "program"),
    (models.EducationPath, "record_book_number", "record_book_number"),
]


def _new_account(**values: str) -> schemas.UserCreate:
    return schemas.UserCreate(
        email="new-account@example.net", password=secrets.token_urlsafe(16), **values
    )


def _only_error(build: Callable[[], object]) -> tuple[str, tuple[int | str, ...]]:
    with pytest.raises(ValidationError) as exc:
        build()
    [error] = exc.value.errors()
    return error["type"], error["loc"]


@pytest.mark.parametrize(("model", "column", "field"), _STORED_ACCOUNT_TEXTS)
def test_new_account_text_is_limited_to_its_column(
    model: type[models.UserProfile] | type[models.EducationPath],
    column: str,
    field: str,
) -> None:
    limit = model.__table__.c[column].type.length

    assert getattr(_new_account(**{field: "x" * limit}), field) == "x" * limit
    assert _only_error(lambda: _new_account(**{field: "x" * (limit + 1)})) == (
        "string_too_long",
        (field,),
    )


def test_admin_update_limits_the_name_to_its_column() -> None:
    limit = models.UserProfile.__table__.c.full_name.type.length

    assert schemas.UserAdminUpdate(full_name=None).full_name is None
    assert schemas.UserAdminUpdate(full_name="x" * limit).full_name == "x" * limit
    assert limit == 256
    with pytest.raises(ValidationError) as exc_info:
        schemas.UserAdminUpdate(full_name="x" * (limit + 1))
    [error] = exc_info.value.errors()
    assert error["type"] == "string_too_long"
    assert error["loc"] == ("full_name",)
    assert error["msg"] == "String should have at most 256 characters"
    assert error["ctx"] == {"max_length": 256}


def test_new_account_time_zone_follows_the_profile_rule() -> None:
    assert _new_account(timezone=" Europe/Moscow ").timezone == "Europe/Moscow"
    assert _new_account(timezone=" ").timezone is None
    assert _only_error(lambda: _new_account(timezone="Mars/Phobos")) == (
        "timezone.invalid",
        ("timezone",),
    )
    # The column holds 64 characters; a longer name never reaches the zone files.
    assert _only_error(lambda: _new_account(timezone="x" * 65)) == (
        "string_too_long",
        ("timezone",),
    )
