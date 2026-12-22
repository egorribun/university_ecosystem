"""Independent-review regressions for cache-free revocation and login races."""

from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException, Request

from tests.helpers.synthetic_credentials import make_test_password

if TYPE_CHECKING:
    from redis.asyncio import Redis
    from sqlalchemy.ext.asyncio import AsyncSession

    from app.models import ActiveSession, User
    from app.repositories.active_session_repository import ActiveSessionRepository
    from app.schemas.dtos import ActiveSessionDTO
    from app.services.auth_service import AuthService


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "operation",
    ["backend", "cleanup", "single", "others", "compliance", "password_reset"],
)
async def test_cache_free_security_revocation_always_writes_tombstones(
    db_session: AsyncSession,
    test_user: User,
    mock_global_redis: Redis[str],
    monkeypatch: pytest.MonkeyPatch,
    operation: str,
) -> None:
    from app.auth import redis_session
    from app.core.config import settings
    from app.models import ActiveSession, PasswordResetToken
    from app.repositories.auth_repository import AuthRepository
    from app.repositories.unit_of_work import uow_from_session
    from app.repositories.user_repository import UserRepository
    from app.services.auth_service import AuthService, _hash_token
    from app.services.session_cleanup import revoke_sessions_matching
    from app.services.session_service import SessionService

    monkeypatch.setattr(settings, "session_storage_backend", "memory")
    session = ActiveSession(
        user_id=test_user.id,
        jti=f"memory-{operation}",
        expires_at=datetime.now(UTC) + timedelta(hours=1),
    )
    db_session.add(session)
    reset_token = "one-time-reset-test-token"
    if operation == "password_reset":
        db_session.add(
            PasswordResetToken(
                user_id=test_user.id,
                token_hash=_hash_token(reset_token),
                expires_at=datetime.now(UTC) + timedelta(minutes=10),
            )
        )
    await db_session.commit()
    uow = uow_from_session(db_session)
    session_service = SessionService(uow)
    if operation == "backend":
        backend = await redis_session.get_session_backend()
        await backend.revoke_session(session.jti, session.expires_at)
        assert not await backend.is_session_valid(session.jti)
    elif operation == "cleanup":
        await revoke_sessions_matching(
            db=db_session, whereclause=ActiveSession.id == session.id
        )
    elif operation == "single":
        await session_service.revoke_session_by_id(session.id)
    elif operation == "others":
        await session_service.revoke_other_sessions(test_user.id, None)
    elif operation == "compliance":
        from app.services.user.compliance_service import UserComplianceService

        await UserComplianceService(uow, MagicMock())._revoke_user_sessions(
            test_user.id
        )
    else:
        service = AuthService(
            audit=MagicMock(),
            auth_repo=AuthRepository(db_session),
            user_repo=UserRepository(db_session),
            session_repo=uow.sessions,
            uow=uow,
        )
        request = Request(
            {
                "type": "http",
                "headers": [],
                "query_string": b"",
                "path": "/",
                "method": "POST",
            }
        )
        with (
            patch("app.auth.security.validate_password_hibp", AsyncMock()),
            patch(
                "app.services.auth_service.get_password_hash",
                AsyncMock(return_value="new-password-hash"),
            ),
        ):
            await service.perform_password_reset(
                reset_token, "new-password-123", request
            )
    assert await mock_global_redis.exists(f"revoked:jti:memory-{operation}") == 1


@pytest.mark.asyncio
async def test_cache_free_revocation_propagates_security_store_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.auth import redis_session
    from app.core.config import settings

    monkeypatch.setattr(settings, "session_storage_backend", "memory")
    backend = await redis_session.get_session_backend()
    with patch(
        "app.services.auth.redis_session.RedisSessionService.revoke_session",
        AsyncMock(side_effect=OSError("security store down")),
    ):
        with pytest.raises(OSError, match="security store down"):
            await backend.revoke_session("session")


@pytest.mark.asyncio
async def test_login_paused_after_old_password_validation_cannot_mint_after_change(
    db_session: AsyncSession, test_user: User, mock_global_redis: Redis[str]
) -> None:
    import asyncio

    from fastapi import BackgroundTasks, HTTPException, Response

    from app.auth.schemas import PendingMfaResponse
    from app.auth.security import get_password_hash
    from app.core.protocols import AsyncDatabaseSession
    from app.models import ActiveSession
    from app.repositories.auth_repository import AuthRepository
    from app.repositories.unit_of_work import uow_from_session
    from app.repositories.user_repository import UserRepository
    from app.schemas.dtos import UserAuthDTO, UserDTO
    from app.schemas.schemas import TokenWithProfile, UserPasswordChangeIn
    from app.services.auth.credential_validator import CredentialValidator
    from app.services.auth.lockout import LockoutService
    from app.services.auth.login_service import LoginService
    from app.services.auth.login_session_manager import LoginSessionManager
    from app.services.auth.mfa_coordinator import MfaCoordinator
    from app.services.auth.redis_session import RedisSessionService
    from app.services.auth_service import AuthService
    from app.services.session_service import SessionService
    from app.services.user.profile_service import UserProfileService

    old_password = make_test_password(length=27)
    new_password = make_test_password(length=27, excluding=(old_password,))
    test_user.hashed_password = await get_password_hash(old_password)
    test_user.mfa_epoch = 0
    stale_mfa = datetime.now(UTC) - timedelta(days=1)
    current = ActiveSession(
        user_id=test_user.id,
        jti="preserved-change-session",
        expires_at=datetime.now(UTC) + timedelta(hours=1),
        mfa_epoch=0,
        mfa_verified_at=stale_mfa,
    )
    db_session.add(current)
    await db_session.commit()
    uow = uow_from_session(db_session)
    repo = UserRepository(db_session)

    class _RepositoryProfileService(UserProfileService):
        def __init__(self, user_repository: UserRepository) -> None:
            self._user_repository = user_repository

        async def get_auth_user_by_email(self, email: str) -> UserAuthDTO | None:
            return await self._user_repository.get_auth_by_email(email)

    class _NoLockoutService(LockoutService):
        def __init__(self, session: AsyncDatabaseSession) -> None:
            self.db = session

        async def get_active_lockout(
            self, email: str, client_ip: str | None, device: object = None
        ) -> datetime | None:
            return None

        async def clear_failed_attempts(self, email: str, client_ip: str | None) -> int:
            return 0

    redis_service = RedisSessionService()
    manager = LoginSessionManager(
        SessionService(uow), redis_service, MagicMock(), MagicMock()
    )
    validator = CredentialValidator(
        uow,
        repo,
        _RepositoryProfileService(repo),
        _NoLockoutService(db_session),
        MagicMock(),
        manager,
    )
    credentials_verified = asyncio.Event()
    resume_login = asyncio.Event()

    async def pause_after_validation(**_kwargs: object) -> None:
        credentials_verified.set()
        await resume_login.wait()
        return None

    class _PausingMfaCoordinator(MfaCoordinator):
        def __init__(
            self,
            auth_repository: AuthRepository,
            pause: Callable[..., Awaitable[None]],
        ) -> None:
            self.repo = auth_repository
            self._pause = pause

        async def check_and_issue_challenges(
            self,
            user: User | UserAuthDTO | UserDTO,
            request: Request,
            response: Response,
            locale: str,
            trust_device: bool = False,
        ) -> PendingMfaResponse | None:
            await self._pause(
                user=user,
                request=request,
                response=response,
                locale=locale,
                trust_device=trust_device,
            )
            return None

    coordinator = _PausingMfaCoordinator(
        AuthRepository(db_session), pause_after_validation
    )
    login = LoginService(validator, coordinator, manager, db_session)
    request = Request(
        {
            "type": "http",
            "headers": [],
            "query_string": b"",
            "path": "/",
            "method": "POST",
        }
    )
    request.state.active_session = current
    await redis_service.create_session(
        current.jti, test_user.id, None, stale_mfa, session_id=current.id, mfa_epoch=0
    )
    pending_login = asyncio.create_task(
        login.perform_login(
            test_user.email, old_password, request, Response(), BackgroundTasks()
        )
    )
    await asyncio.wait_for(credentials_verified.wait(), timeout=5)
    auth = AuthService(MagicMock(), AuthRepository(db_session), repo, uow.sessions, uow)
    try:
        with patch("app.services.auth_service.validate_password_hibp", AsyncMock()):
            assert await auth.change_password(
                test_user,
                UserPasswordChangeIn(
                    current_password=old_password, new_password=new_password
                ),
                request,
            ) == (True, 0)
    finally:
        resume_login.set()
    with pytest.raises(HTTPException) as rejected:
        await pending_login
    assert rejected.value.status_code == 401
    assert test_user.mfa_epoch == 1
    assert current.mfa_epoch == 1
    assert current.revoked_at is None
    assert current.mfa_verified_at == stale_mfa
    assert await mock_global_redis.exists("session:v2:preserved-change-session") == 0
    assert await mock_global_redis.exists("revoked:jti:preserved-change-session") == 0

    # A fresh validation using the new password can still create a session.
    result = await login.perform_login(
        test_user.email, new_password, request, Response(), BackgroundTasks()
    )
    assert isinstance(result, TokenWithProfile)
    assert result.user.id == test_user.id


@pytest.mark.asyncio
async def test_late_password_rehash_cannot_restore_prechange_password(
    db_session: AsyncSession, test_user: User
) -> None:
    import asyncio

    from argon2 import PasswordHasher
    from fastapi import BackgroundTasks, HTTPException

    from app.auth.security import get_password_hash, verify_password
    from app.core.protocols import AsyncDatabaseSession
    from app.repositories.auth_repository import AuthRepository
    from app.repositories.unit_of_work import uow_from_session
    from app.repositories.user_repository import UserRepository
    from app.schemas.dtos import UserAuthDTO
    from app.schemas.schemas import UserPasswordChangeIn
    from app.services.auth.credential_validator import CredentialValidator
    from app.services.auth.lockout import LockoutService
    from app.services.auth_service import AuthService
    from app.services.user.profile_service import UserProfileService

    old_password = make_test_password(length=27)
    new_password = make_test_password(length=27, excluding=(old_password,))
    # Older Argon2id parameters, so that the accepted login upgrades the hash.
    test_user.hashed_password = PasswordHasher(
        time_cost=1, memory_cost=8_192, parallelism=1
    ).hash(old_password)
    test_user.mfa_epoch = 0
    await db_session.commit()
    uow = uow_from_session(db_session)
    repo = UserRepository(db_session)

    class _RepositoryProfileService(UserProfileService):
        def __init__(self, user_repository: UserRepository) -> None:
            self._user_repository = user_repository

        async def get_auth_user_by_email(self, email: str) -> UserAuthDTO | None:
            return await self._user_repository.get_auth_by_email(email)

    class _NoLockoutService(LockoutService):
        def __init__(self, session: AsyncDatabaseSession) -> None:
            self.db = session

        async def get_active_lockout(
            self, email: str, client_ip: str | None, device: object = None
        ) -> datetime | None:
            return None

        async def clear_failed_attempts(self, email: str, client_ip: str | None) -> int:
            return 0

    session_manager = MagicMock()
    session_manager.extract_client_info.return_value = ("192.0.2.1", "pytest")
    validator = CredentialValidator(
        uow,
        repo,
        _RepositoryProfileService(repo),
        _NoLockoutService(db_session),
        MagicMock(),
        session_manager,
    )
    request = Request(
        {
            "type": "http",
            "headers": [],
            "query_string": b"",
            "path": "/",
            "method": "POST",
        }
    )
    request.state.active_session = None
    credentials_verified = asyncio.Event()
    resume_rehash = asyncio.Event()

    async def hash_then_pause(password: str, *, validate_policy: bool) -> str:
        upgraded = await get_password_hash(password, validate_policy=validate_policy)
        credentials_verified.set()
        await resume_rehash.wait()
        return upgraded

    with patch(
        "app.services.auth.credential_validator.get_password_hash",
        hash_then_pause,
    ):
        pending = asyncio.create_task(
            validator.validate_credentials(
                test_user.email, old_password, request, "en", BackgroundTasks()
            )
        )
        await asyncio.wait_for(credentials_verified.wait(), timeout=5)
        try:
            auth = AuthService(
                MagicMock(), AuthRepository(db_session), repo, uow.sessions, uow
            )
            with patch("app.services.auth_service.validate_password_hibp", AsyncMock()):
                await auth.change_password(
                    test_user,
                    UserPasswordChangeIn(
                        current_password=old_password, new_password=new_password
                    ),
                    request,
                )
        finally:
            resume_rehash.set()
        with pytest.raises(HTTPException) as rejected:
            await pending
    assert rejected.value.status_code == 401
    await db_session.refresh(test_user)
    assert await verify_password(new_password, test_user.hashed_password)
    assert not await verify_password(old_password, test_user.hashed_password)
    assert test_user.mfa_epoch == 1


@pytest.mark.asyncio
async def test_password_repository_rejects_stale_hash_and_rehash_preserves_epoch(
    db_session: AsyncSession, test_user: User
) -> None:
    from app.repositories.user_repository import UserRepository

    old_hash = test_user.hashed_password
    upgraded_hash = uuid4().hex
    stale_rehash = uuid4().hex
    stale_password_hash = uuid4().hex
    test_user.mfa_epoch = 4
    await db_session.commit()
    repo = UserRepository(db_session)
    assert (
        await repo.rehash_password_if_current(
            test_user.id, expected_hash=old_hash, new_hash=upgraded_hash
        )
        is True
    )
    assert test_user.mfa_epoch == 4
    assert (
        await repo.rehash_password_if_current(
            test_user.id, expected_hash=old_hash, new_hash=stale_rehash
        )
        is False
    )
    assert (
        await repo.change_password_if_current(
            test_user.id, expected_hash=old_hash, new_hash=stale_password_hash
        )
        is None
    )
    assert test_user.hashed_password == upgraded_hash
    assert test_user.mfa_epoch == 4


@pytest.mark.asyncio
async def test_password_rehash_is_scoped_to_target_with_shared_hash(
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    from sqlalchemy import select

    from app.core.database import async_session
    from app.models import User
    from app.repositories.user_repository import UserRepository

    target = await user_factory(mfa_epoch=4)
    shared_hash = target.hashed_password
    other = await user_factory(hashed_password=shared_hash, mfa_epoch=9)
    target_id, other_id = target.id, other.id
    upgraded_hash = uuid4().hex

    async with async_session() as writer:
        repo = UserRepository(writer)
        assert (
            await repo.rehash_password_if_current(
                target_id, expected_hash=shared_hash, new_hash=upgraded_hash
            )
            is True
        )
        await writer.commit()

    async with async_session() as reader:
        rows = await reader.execute(
            select(User.id, User.hashed_password, User.mfa_epoch).where(
                User.id.in_((target_id, other_id))
            )
        )
        assert {row.id: (row.hashed_password, row.mfa_epoch) for row in rows} == {
            target_id: (upgraded_hash, 4),
            other_id: (shared_hash, 9),
        }


@pytest.mark.asyncio
@pytest.mark.parametrize("cache_mode", ["disabled", "unavailable"])
async def test_optional_metadata_invalidation_does_not_require_cache(
    cache_mode: str,
) -> None:
    from app.services.auth.redis_session import RedisSessionService

    service = RedisSessionService()
    if cache_mode == "disabled":
        service.redis_url = ""
    with patch(
        "app.services.auth.redis_session._get_shared_client",
        AsyncMock(side_effect=OSError("cache unavailable")),
    ) as client:
        await service.invalidate_session_cache("preserved")
    if cache_mode == "disabled":
        client.assert_not_awaited()
    else:
        client.assert_awaited_once()


@pytest.mark.asyncio
async def test_cache_free_validity_check_fails_closed_when_revocation_store_is_down(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.auth import redis_session
    from app.core.config import settings

    monkeypatch.setattr(settings, "session_storage_backend", "memory")
    backend = await redis_session.get_session_backend()
    with patch.object(
        redis_session,
        "get_revocation_redis_client",
        AsyncMock(side_effect=OSError("revocation unavailable")),
    ):
        with pytest.raises(OSError, match="revocation unavailable"):
            await backend.is_session_valid("session")


@pytest.mark.asyncio
@pytest.mark.parametrize("cache_state", ["miss", "hit"])
@pytest.mark.parametrize("failure_stage", ["client_initialization", "exists"])
async def test_current_user_fails_closed_when_durable_revocation_is_unavailable(
    db_session: AsyncSession,
    test_user: User,
    mock_global_redis: Redis[str],
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    cache_state: str,
    failure_stage: str,
) -> None:
    import logging

    from fastapi import status
    from redis.exceptions import RedisError

    from app.api.deps import auth as auth_deps
    from app.auth.revocation import revoke_with_tombstone
    from app.services.auth.redis_session import RedisSessionService
    from tests.fixtures.auth.auth_fixtures import create_access_token

    caplog.set_level(logging.DEBUG)
    user_id = test_user.id
    user_email = test_user.email
    token, session = await create_access_token(str(user_id), db_session)
    tombstone_key = f"revoked:jti:{session.jti}"

    # Model the failure window where the durable tombstone succeeds but the DB
    # transaction that would set revoked_at fails and is rolled back.
    await revoke_with_tombstone(
        None,
        session_key=f"session:v2:{session.jti}",
        jti=session.jti,
        expires_at=session.expires_at,
        revocation_redis_client=mock_global_redis,
    )
    session.revoked_at = datetime.now(UTC)
    await db_session.flush()
    with (
        patch.object(
            db_session,
            "commit",
            AsyncMock(side_effect=RuntimeError("simulated database commit failure")),
        ),
        pytest.raises(RuntimeError, match="simulated database commit failure"),
    ):
        await db_session.commit()
    await db_session.rollback()
    await db_session.refresh(session)

    assert await mock_global_redis.exists(tombstone_key) == 1
    assert session.revoked_at is None

    failure_marker = f"redis-error-{uuid4().hex}-{user_email}"
    revocation_client = AsyncMock()
    if failure_stage == "client_initialization":
        client_factory = AsyncMock(side_effect=RuntimeError(failure_marker))
    else:
        revocation_client.exists.side_effect = RedisError(failure_marker)
        client_factory = AsyncMock(return_value=revocation_client)
    monkeypatch.setattr(auth_deps, "get_revocation_redis_client", client_factory)

    redis_service = RedisSessionService(redis_url="redis://metadata-cache")
    cache_value = (
        {
            "user_id": str(user_id),
            "session_id": str(session.id),
            "is_active": True,
        }
        if cache_state == "hit"
        else None
    )
    redis_service.get_session = AsyncMock(return_value=cache_value)
    redis_service.update_last_seen = AsyncMock()
    redis_service.create_session = AsyncMock()

    request = Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/protected",
            "query_string": b"",
            "headers": [],
        }
    )
    db_get = AsyncMock(wraps=db_session.get)
    db_execute = AsyncMock(wraps=db_session.execute)
    monkeypatch.setattr(db_session, "get", db_get)
    monkeypatch.setattr(db_session, "execute", db_execute)
    with pytest.raises(HTTPException) as rejected:
        await auth_deps._resolve_current_user(request, token, db_session, redis_service)

    assert rejected.value.status_code == status.HTTP_503_SERVICE_UNAVAILABLE
    assert rejected.value.detail == {
        "error": "session_verification_unavailable",
        "message": "Session verification temporarily unavailable",
    }
    assert failure_marker not in caplog.text
    assert user_email not in caplog.text
    client_factory.assert_awaited_once_with()
    if failure_stage == "exists":
        revocation_client.exists.assert_awaited_once_with(tombstone_key)
    redis_service.get_session.assert_not_awaited()
    db_get.assert_not_awaited()
    db_execute.assert_not_awaited()
    assert session.revoked_at is None


@pytest.mark.asyncio
async def test_optional_current_user_propagates_revocation_store_unavailable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from fastapi import status

    from app.api.deps import auth as auth_deps

    request = Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/optional-protected",
            "query_string": b"",
            "headers": [],
        }
    )
    db = AsyncMock()
    unavailable = HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail={
            "error": "session_verification_unavailable",
            "message": "Session verification temporarily unavailable",
        },
    )
    resolver = AsyncMock(side_effect=unavailable)
    monkeypatch.setattr(auth_deps, "get_current_user", resolver)

    with pytest.raises(HTTPException) as rejected:
        await auth_deps.get_current_user_optional(request, "token", db)

    assert rejected.value.status_code == status.HTTP_503_SERVICE_UNAVAILABLE
    assert rejected.value.detail == unavailable.detail
    resolver.assert_awaited_once_with(request, "token", db)


@pytest.mark.asyncio
@pytest.mark.parametrize("target_hash_is_current", [True, False])
async def test_password_change_compare_and_swap_is_scoped_to_target_user(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    target_hash_is_current: bool,
) -> None:
    from app.auth.security import get_password_hash
    from app.repositories.user_repository import UserRepository

    shared_hash = await get_password_hash("Shared-test-password-123!")
    replacement_hash = await get_password_hash("Replacement-test-password-456!")
    target_hash = (
        shared_hash
        if target_hash_is_current
        else await get_password_hash("Already-changed-test-password-789!")
    )
    target = await user_factory(
        email="cas-target@example.com", hashed_password=target_hash, mfa_epoch=4
    )
    other = await user_factory(
        email="cas-other@example.com", hashed_password=shared_hash, mfa_epoch=9
    )
    repository = UserRepository(db_session)

    epoch = await repository.change_password_if_current(
        target.id, expected_hash=shared_hash, new_hash=replacement_hash
    )
    await db_session.flush()
    await db_session.refresh(target)
    await db_session.refresh(other)

    assert epoch == (5 if target_hash_is_current else None)
    assert target.hashed_password == (
        replacement_hash if target_hash_is_current else target_hash
    )
    assert target.mfa_epoch == (5 if target_hash_is_current else 4)
    assert other.hashed_password == shared_hash
    assert other.mfa_epoch == 9


def _request_with_active_session(active_session: ActiveSession) -> Request:
    request = Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/auth/password/change",
            "query_string": b"",
            "headers": [(b"accept-language", b"ru")],
        }
    )
    request.state.active_session = active_session
    return request


async def _create_active_session(
    repository: ActiveSessionRepository, *, user_id: UUID, jti: str, now: datetime
) -> ActiveSessionDTO:
    return await repository.create(
        {
            "user_id": user_id,
            "jti": jti,
            "created_at": now,
            "expires_at": now + timedelta(hours=1),
            "last_seen_at": now,
            "ip_address": "192.0.2.10",
            "user_agent": "pytest",
            "mfa_epoch": 0,
        }
    )


def _password_change_service(db_session: AsyncSession) -> AuthService:
    from app.repositories.auth_repository import AuthRepository
    from app.repositories.unit_of_work import uow_from_session
    from app.repositories.user_repository import UserRepository
    from app.services.auth_service import AuthService

    uow = uow_from_session(db_session)
    return AuthService(
        audit=MagicMock(),
        auth_repo=AuthRepository(db_session),
        user_repo=UserRepository(db_session),
        session_repo=uow.sessions,
        uow=uow,
    )


async def _password_change_case(
    db_session: AsyncSession,
    test_user: User,
    user_factory: Callable[..., Awaitable[User]],
) -> tuple[ActiveSession, ActiveSession, ActiveSession, AuthService, Request]:
    from app.models import ActiveSession
    from app.repositories.unit_of_work import uow_from_session

    now = datetime.now(UTC)
    test_user.mfa_epoch = 0
    foreign_user = await user_factory()
    await db_session.commit()
    uow = uow_from_session(db_session)
    current_dto = await _create_active_session(
        uow.sessions, user_id=test_user.id, jti=str(uuid4()), now=now
    )
    sibling_dto = await _create_active_session(
        uow.sessions, user_id=test_user.id, jti=str(uuid4()), now=now
    )
    foreign_dto = await _create_active_session(
        uow.sessions,
        user_id=foreign_user.id,
        jti=str(uuid4()),
        now=now,
    )
    await db_session.commit()
    current = await db_session.get(ActiveSession, current_dto.id)
    sibling = await db_session.get(ActiveSession, sibling_dto.id)
    foreign = await db_session.get(ActiveSession, foreign_dto.id)
    assert current is not None
    assert sibling is not None
    assert foreign is not None
    return (
        current,
        sibling,
        foreign,
        _password_change_service(db_session),
        _request_with_active_session(current),
    )


@pytest.mark.asyncio
async def test_password_change_persists_current_epoch_and_revokes_only_owned_sibling(
    db_session: AsyncSession,
    test_user: User,
    user_factory: Callable[..., Awaitable[User]],
    mock_global_redis: Redis[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.auth.security import get_password_hash, verify_password
    from app.core.config import settings
    from app.core.database import async_session
    from app.models import ActiveSession, User
    from app.repositories.unit_of_work import uow_from_session
    from app.schemas.schemas import UserPasswordChangeIn
    from app.services.auth.redis_session import RedisSessionService

    now = datetime.now(UTC)
    current_password = f"Old!{uuid4().hex}aA9"
    replacement_password = f"New!{uuid4().hex}bB8"
    user_id = test_user.id
    test_user.hashed_password = await get_password_hash(current_password)
    test_user.mfa_epoch = 0
    foreign_user = await user_factory()
    await db_session.commit()

    uow = uow_from_session(db_session)
    current_dto = await _create_active_session(
        uow.sessions, user_id=user_id, jti=str(uuid4()), now=now
    )
    sibling_dto = await _create_active_session(
        uow.sessions, user_id=user_id, jti=str(uuid4()), now=now
    )
    foreign_dto = await _create_active_session(
        uow.sessions, user_id=foreign_user.id, jti=str(uuid4()), now=now
    )
    await db_session.commit()
    current = await db_session.get(ActiveSession, current_dto.id)
    assert current is not None

    monkeypatch.setattr(settings, "session_storage_backend", "memory")
    monkeypatch.setattr(settings, "cache_redis_url", "redis://localhost:6379/0")
    session_cache = RedisSessionService(redis_url="redis://localhost:6379/0")
    await session_cache.create_session(
        current.jti,
        user_id,
        fingerprint=None,
        mfa_verified_at=None,
        session_id=current.id,
        mfa_epoch=0,
    )
    cached_current = await session_cache.get_session(current.jti)
    assert cached_current is not None
    assert cached_current["mfa_epoch"] == 0

    request = _request_with_active_session(current)
    service = _password_change_service(db_session)
    with patch("app.services.auth_service.validate_password_hibp", AsyncMock()):
        result = await service.change_password(
            test_user,
            UserPasswordChangeIn(
                current_password=current_password, new_password=replacement_password
            ),
            request,
        )

    assert result == (True, 1)
    async with async_session() as reader:
        current_row = await reader.get(ActiveSession, current_dto.id)
        sibling_row = await reader.get(ActiveSession, sibling_dto.id)
        foreign_row = await reader.get(ActiveSession, foreign_dto.id)
        persisted_user = await reader.get(User, user_id)

    assert current_row is not None
    assert current_row.mfa_epoch == 1
    assert current_row.revoked_at is None
    assert current.mfa_epoch == 1
    assert sibling_row is not None
    assert sibling_row.revoked_at is not None
    assert foreign_row is not None
    assert foreign_row.revoked_at is None
    assert await mock_global_redis.exists(f"revoked:jti:{current.jti}") == 0
    assert await mock_global_redis.exists(f"revoked:jti:{sibling_dto.jti}") == 1
    assert await mock_global_redis.exists(f"revoked:jti:{foreign_dto.jti}") == 0
    assert await session_cache.get_session(current.jti) is None
    assert persisted_user is not None
    assert await verify_password(replacement_password, persisted_user.hashed_password)
    assert not await verify_password(current_password, persisted_user.hashed_password)


@pytest.mark.asyncio
async def test_password_change_without_current_session_revokes_all_owned_sessions(
    db_session: AsyncSession,
    test_user: User,
    user_factory: Callable[..., Awaitable[User]],
    mock_global_redis: Redis[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core.config import settings
    from app.schemas.schemas import UserPasswordChangeIn

    monkeypatch.setattr(settings, "session_storage_backend", "memory")
    monkeypatch.setattr(settings, "cache_redis_url", "redis://localhost:6379/0")
    current, sibling, foreign, service, _ = await _password_change_case(
        db_session, test_user, user_factory
    )
    request = Request(
        {
            "type": "http",
            "headers": [],
            "query_string": b"",
            "path": "/api/v1/users/me/password",
            "method": "POST",
        }
    )
    current_password = make_test_password(length=27)
    payload = UserPasswordChangeIn(
        current_password=current_password,
        new_password=make_test_password(length=27, excluding=(current_password,)),
    )
    with (
        patch(
            "app.services.auth_service.verify_password",
            AsyncMock(side_effect=[True, False]),
        ),
        patch("app.services.auth_service.validate_password_hibp", AsyncMock()),
        patch(
            "app.services.auth_service.get_password_hash",
            AsyncMock(return_value=f"test-hash-{uuid4().hex}"),
        ),
    ):
        assert await service.change_password(test_user, payload, request) == (True, 2)

    await db_session.refresh(test_user)
    await db_session.refresh(current)
    await db_session.refresh(sibling)
    await db_session.refresh(foreign)
    assert test_user.mfa_epoch == 1
    assert current.revoked_at is not None
    assert sibling.revoked_at is not None
    assert foreign.revoked_at is None
    assert await mock_global_redis.exists(f"revoked:jti:{current.jti}") == 1
    assert await mock_global_redis.exists(f"revoked:jti:{sibling.jti}") == 1
    assert await mock_global_redis.exists(f"revoked:jti:{foreign.jti}") == 0


@pytest.mark.asyncio
async def test_password_change_tombstone_failure_rolls_back_password_and_sessions(
    db_session: AsyncSession,
    test_user: User,
    user_factory: Callable[..., Awaitable[User]],
    mock_global_redis: Redis[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core.config import settings
    from app.schemas.schemas import UserPasswordChangeIn
    from app.services.auth.redis_session import RedisSessionService

    monkeypatch.setattr(settings, "session_storage_backend", "memory")
    monkeypatch.setattr(settings, "cache_redis_url", "redis://localhost:6379/0")
    current, sibling, foreign, service, request = await _password_change_case(
        db_session, test_user, user_factory
    )
    old_hash = test_user.hashed_password
    current_password = make_test_password(length=27)
    payload = UserPasswordChangeIn(
        current_password=current_password,
        new_password=make_test_password(length=27, excluding=(current_password,)),
    )
    cache = RedisSessionService(redis_url="redis://localhost:6379/0")
    await cache.create_session(
        current.jti,
        test_user.id,
        fingerprint=None,
        mfa_verified_at=None,
        session_id=current.id,
        mfa_epoch=0,
    )
    commits = 0
    real_commit = db_session.commit

    async def count_commit() -> None:
        nonlocal commits
        commits += 1
        await real_commit()

    monkeypatch.setattr(db_session, "commit", count_commit)
    with (
        patch(
            "app.services.auth_service.verify_password",
            AsyncMock(side_effect=[True, False]),
        ),
        patch("app.services.auth_service.validate_password_hibp", AsyncMock()),
        patch(
            "app.services.auth_service.get_password_hash",
            AsyncMock(return_value=f"test-hash-{uuid4().hex}"),
        ),
        patch(
            "app.services.auth.redis_session.get_revocation_redis_client",
            AsyncMock(side_effect=OSError("revocation store unavailable")),
        ),
        pytest.raises(OSError, match="revocation store unavailable"),
    ):
        await service.change_password(test_user, payload, request)

    assert commits == 0
    await db_session.refresh(test_user)
    await db_session.refresh(current)
    await db_session.refresh(sibling)
    await db_session.refresh(foreign)
    assert test_user.hashed_password == old_hash
    assert test_user.mfa_epoch == 0
    assert current.mfa_epoch == 0
    assert current.revoked_at is None
    assert sibling.revoked_at is None
    assert foreign.revoked_at is None
    assert await mock_global_redis.exists(f"revoked:jti:{sibling.jti}") == 0
    assert await cache.get_session(current.jti) is not None


@pytest.mark.asyncio
async def test_password_change_commit_failure_rolls_back_rows_after_tombstone(
    db_session: AsyncSession,
    test_user: User,
    user_factory: Callable[..., Awaitable[User]],
    mock_global_redis: Redis[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core.config import settings
    from app.schemas.schemas import UserPasswordChangeIn
    from app.services.auth.redis_session import RedisSessionService

    monkeypatch.setattr(settings, "session_storage_backend", "memory")
    monkeypatch.setattr(settings, "cache_redis_url", "redis://localhost:6379/0")
    current, sibling, foreign, service, request = await _password_change_case(
        db_session, test_user, user_factory
    )
    current_jti = current.jti
    sibling_jti = sibling.jti
    foreign_jti = foreign.jti
    old_hash = test_user.hashed_password
    current_password = make_test_password(length=27)
    payload = UserPasswordChangeIn(
        current_password=current_password,
        new_password=make_test_password(length=27, excluding=(current_password,)),
    )
    cache = RedisSessionService(redis_url="redis://localhost:6379/0")
    await cache.create_session(
        current_jti,
        test_user.id,
        fingerprint=None,
        mfa_verified_at=None,
        session_id=current.id,
        mfa_epoch=0,
    )
    published: list[tuple[str, str]] = []
    real_publish = mock_global_redis.publish

    async def observe_publish(channel: str, message: str) -> int:
        published.append((channel, message))
        return await real_publish(channel, message)

    monkeypatch.setattr(mock_global_redis, "publish", observe_publish)
    before_commit: list[tuple[int, int, int, tuple[tuple[str, str], ...]]] = []

    async def fail_commit() -> None:
        before_commit.append(
            (
                await mock_global_redis.exists(f"revoked:jti:{current_jti}"),
                await mock_global_redis.exists(f"revoked:jti:{sibling_jti}"),
                await mock_global_redis.exists(f"revoked:jti:{foreign_jti}"),
                tuple(published),
            )
        )
        raise RuntimeError("simulated database commit failure")

    monkeypatch.setattr(db_session, "commit", fail_commit)
    with (
        patch(
            "app.services.auth_service.verify_password",
            AsyncMock(side_effect=[True, False]),
        ),
        patch("app.services.auth_service.validate_password_hibp", AsyncMock()),
        patch(
            "app.services.auth_service.get_password_hash",
            AsyncMock(return_value=f"test-hash-{uuid4().hex}"),
        ),
        pytest.raises(RuntimeError, match="simulated database commit failure"),
    ):
        await service.change_password(test_user, payload, request)

    expected_publish = ("session:revocations", sibling_jti)
    assert published == [expected_publish]
    assert before_commit == [(0, 1, 0, (expected_publish,))]
    assert await mock_global_redis.exists(f"revoked:jti:{sibling_jti}") == 1
    assert await mock_global_redis.exists(f"revoked:jti:{current_jti}") == 0
    assert await mock_global_redis.exists(f"revoked:jti:{foreign_jti}") == 0
    await db_session.refresh(test_user)
    await db_session.refresh(current)
    await db_session.refresh(sibling)
    await db_session.refresh(foreign)
    assert test_user.hashed_password == old_hash
    assert test_user.mfa_epoch == 0
    assert current.mfa_epoch == 0
    assert current.revoked_at is None
    assert sibling.revoked_at is None
    assert foreign.revoked_at is None
    cached_current = await cache.get_session(current_jti)
    assert cached_current is not None
    assert cached_current["mfa_epoch"] == 0


@pytest.mark.asyncio
async def test_password_change_pubsub_failure_keeps_durable_sibling_revocation(
    db_session: AsyncSession,
    test_user: User,
    user_factory: Callable[..., Awaitable[User]],
    mock_global_redis: Redis[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core.config import settings
    from app.schemas.schemas import UserPasswordChangeIn
    from app.services.auth.redis_session import RedisSessionService

    monkeypatch.setattr(settings, "session_storage_backend", "memory")
    monkeypatch.setattr(settings, "cache_redis_url", "redis://localhost:6379/0")
    current, sibling, foreign, service, request = await _password_change_case(
        db_session, test_user, user_factory
    )
    cache = RedisSessionService(redis_url="redis://localhost:6379/0")
    await cache.create_session(
        current.jti,
        test_user.id,
        fingerprint=None,
        mfa_verified_at=None,
        session_id=current.id,
        mfa_epoch=0,
    )
    current_password = make_test_password(length=27)
    payload = UserPasswordChangeIn(
        current_password=current_password,
        new_password=make_test_password(length=27, excluding=(current_password,)),
    )
    publish_observations: list[tuple[str, str, int]] = []

    async def fail_publish(channel: str, message: str) -> int:
        tombstone_exists = await mock_global_redis.exists(f"revoked:jti:{sibling.jti}")
        publish_observations.append((channel, message, tombstone_exists))
        raise OSError("pubsub unavailable")

    monkeypatch.setattr(mock_global_redis, "publish", fail_publish)
    with (
        patch(
            "app.services.auth_service.verify_password",
            AsyncMock(side_effect=[True, False]),
        ),
        patch("app.services.auth_service.validate_password_hibp", AsyncMock()),
        patch(
            "app.services.auth_service.get_password_hash",
            AsyncMock(return_value=f"test-hash-{uuid4().hex}"),
        ),
    ):
        assert await service.change_password(test_user, payload, request) == (True, 1)

    await db_session.refresh(test_user)
    await db_session.refresh(current)
    await db_session.refresh(sibling)
    await db_session.refresh(foreign)
    assert publish_observations == [("session:revocations", sibling.jti, 1)]
    assert test_user.mfa_epoch == 1
    assert current.mfa_epoch == 1
    assert current.revoked_at is None
    assert sibling.revoked_at is not None
    assert foreign.revoked_at is None
    assert await mock_global_redis.exists(f"revoked:jti:{sibling.jti}") == 1
    assert await mock_global_redis.exists(f"revoked:jti:{current.jti}") == 0
    assert await mock_global_redis.exists(f"revoked:jti:{foreign.jti}") == 0
    assert await cache.get_session(current.jti) is None


@pytest.mark.asyncio
async def test_password_change_stale_compare_and_swap_keeps_winner_and_sessions(
    db_session: AsyncSession, test_user: User, mock_global_redis: Redis[str]
) -> None:
    from app.auth.security import get_password_hash, verify_password
    from app.core.database import async_session
    from app.core.localization import translate
    from app.models import ActiveSession, User
    from app.repositories.unit_of_work import uow_from_session
    from app.schemas.dtos import UserAuthDTO
    from app.schemas.schemas import UserPasswordChangeIn

    now = datetime.now(UTC)
    current_password = f"Old!{uuid4().hex}cC7"
    winner_password = f"Winner!{uuid4().hex}dD6"
    losing_password = f"Loser!{uuid4().hex}eE5"
    user_id = test_user.id
    test_user.hashed_password = await get_password_hash(current_password)
    test_user.mfa_epoch = 0
    await db_session.commit()

    uow = uow_from_session(db_session)
    current_dto = await _create_active_session(
        uow.sessions, user_id=user_id, jti=str(uuid4()), now=now
    )
    await db_session.commit()
    current = await db_session.get(ActiveSession, current_dto.id)
    assert current is not None
    request = _request_with_active_session(current)
    service = _password_change_service(db_session)
    stale_user = UserAuthDTO.model_validate(test_user)

    with patch("app.services.auth_service.validate_password_hibp", AsyncMock()):
        winner_result = await service.change_password(
            test_user,
            UserPasswordChangeIn(
                current_password=current_password, new_password=winner_password
            ),
            request,
        )
    assert winner_result == (True, 0)

    with patch("app.services.auth_service.validate_password_hibp", AsyncMock()):
        with pytest.raises(HTTPException) as rejected:
            await service.change_password(
                stale_user,
                UserPasswordChangeIn(
                    current_password=current_password, new_password=losing_password
                ),
                request,
            )

    assert rejected.value.status_code == 401
    assert rejected.value.detail == translate(
        "errors.auth.credentials_invalid", locale="ru"
    )
    async with async_session() as reader:
        persisted_user = await reader.get(User, user_id)
        persisted_session = await reader.get(ActiveSession, current_dto.id)
    assert persisted_user is not None
    assert await verify_password(winner_password, persisted_user.hashed_password)
    assert not await verify_password(losing_password, persisted_user.hashed_password)
    assert persisted_user.mfa_epoch == 1
    assert persisted_session is not None
    assert persisted_session.mfa_epoch == 1
    assert persisted_session.revoked_at is None
