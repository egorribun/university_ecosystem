"""Focused branch tests for the decomposed user profile service."""

from __future__ import annotations

from datetime import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest

from app.core.constants import ANONYMIZED_USER_CREDENTIAL
from app.core.exceptions.domain import (
    BusinessRuleViolation,
    EntityNotFound,
    PermissionDenied,
)
from app.models.enums import UserRole
from app.schemas import schemas
from app.services.user.profile_service import UserProfileService

_ACTIVE_ACCOUNT_DIGEST = "stored-active-digest"


@pytest.fixture
def profile_service() -> UserProfileService:
    repo = MagicMock()
    repo.db = AsyncMock()
    repo.get = AsyncMock()
    repo.get_by_email = AsyncMock()
    repo.get_auth_by_email = AsyncMock()
    repo.get_orm_for_update_with_relations = AsyncMock()
    repo.list_users = AsyncMock()

    uow = MagicMock()
    uow.users = repo
    uow.commit = AsyncMock()
    uow.flush = AsyncMock()
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=None)
    return UserProfileService(uow, MagicMock(), AsyncMock())


@pytest.mark.asyncio
async def test_profile_lookup_delegates_to_repository(profile_service):
    profile_service.repo.get_auth_by_email.return_value = "auth-email"

    assert (
        await profile_service.get_auth_user_by_email("user@example.com") == "auth-email"
    )


@pytest.mark.asyncio
async def test_update_user_profile_raises_when_orm_user_is_missing(profile_service):
    profile_service.repo.get_orm_for_update_with_relations.return_value = None
    user_id = uuid4()
    data = MagicMock()
    data.model_dump.return_value = {}

    with pytest.raises(EntityNotFound):
        await profile_service.update_user_profile(user_id, data, MagicMock())


@pytest.mark.asyncio
async def test_update_user_profile_applies_non_email_fields(profile_service):
    user_id = uuid4()
    db_user = MagicMock()
    updated_user = SimpleNamespace(id=user_id)
    profile_service.repo.get_orm_for_update_with_relations.return_value = db_user
    profile_service.repo._to_dto.return_value = updated_user
    data = MagicMock()
    data.model_dump.return_value = {"full_name": "New Name"}

    with (
        patch(
            "app.services.user.profile_service.update_user_attributes"
        ) as update_attributes,
        patch(
            "app.services.user.profile_service.attach_pending_email",
            new=AsyncMock(return_value=updated_user),
        ),
    ):
        result = await profile_service.update_user_profile(
            SimpleNamespace(id=user_id), data, MagicMock()
        )

    assert result is updated_user
    update_attributes.assert_called_once_with(db_user, {"full_name": "New Name"})


@pytest.mark.asyncio
async def test_get_users_normalizes_whitespace_only_full_name(profile_service):
    profile_service.repo.list_users.return_value = []
    filters = SimpleNamespace(search=None, full_name="   ")

    result = await profile_service.get_users(None, filters)

    assert result == []
    assert filters.full_name is None
    profile_service.repo.list_users.assert_awaited_once_with(filters=filters)


@pytest.mark.asyncio
async def test_get_users_strips_non_empty_full_name(profile_service):
    profile_service.repo.list_users.return_value = []
    filters = SimpleNamespace(search=None, full_name="  Ada Lovelace  ")

    await profile_service.get_users(None, filters)

    assert filters.full_name == "Ada Lovelace"


@pytest.mark.asyncio
async def test_get_users_maps_legacy_search_to_full_name_for_non_admin(profile_service):
    profile_service.repo.list_users.return_value = []
    filters = SimpleNamespace(search="  Ada Lovelace  ", full_name=None)

    await profile_service.get_users(SimpleNamespace(role="student"), filters)

    assert filters.full_name == "Ada Lovelace"
    assert filters.search is None
    profile_service.repo.list_users.assert_awaited_once_with(filters=filters)


@pytest.mark.asyncio
async def test_get_users_denies_unfiltered_non_admin_requests(profile_service):
    with pytest.raises(PermissionDenied):
        await profile_service.get_users(
            SimpleNamespace(role="student"),
            SimpleNamespace(search=None, full_name=None),
        )


@pytest.mark.asyncio
async def test_get_users_denies_whitespace_search_for_non_admin(profile_service):
    filters = SimpleNamespace(search="   ", full_name=None)

    with pytest.raises(PermissionDenied):
        await profile_service.get_users(SimpleNamespace(role="student"), filters)

    profile_service.repo.list_users.assert_not_awaited()


@pytest.mark.asyncio
async def test_get_users_allows_empty_name_for_admin(profile_service):
    profile_service.repo.list_users.return_value = []
    filters = SimpleNamespace(search=None, full_name=None)

    assert await profile_service.get_users(SimpleNamespace(role="admin"), filters) == []
    profile_service.repo.list_users.assert_awaited_once_with(filters=filters)


@pytest.mark.asyncio
async def test_admin_update_user_normalizes_email(profile_service, monkeypatch):
    target_id = uuid4()
    db_user = MagicMock()
    db_user.email = "previous@example.com"
    db_user.mfa_epoch = 2
    updated_user = SimpleNamespace(id=target_id)
    profile_service.repo.get_orm_for_update_with_relations.return_value = db_user
    profile_service.repo._to_dto.return_value = updated_user
    data = MagicMock()
    data.model_dump.return_value = {"email": "  USER@Example.COM  "}
    admin = SimpleNamespace(role="admin")

    update_attributes = MagicMock()
    monkeypatch.setattr(
        "app.services.user.profile_service.update_user_attributes", update_attributes
    )
    invalidate_links = AsyncMock()
    collect_revocations = AsyncMock(return_value=[])
    refresh_mfa = AsyncMock()
    monkeypatch.setattr(
        "app.services.user.profile_service.mfa.invalidate_email_change_tokens",
        invalidate_links,
    )
    monkeypatch.setattr(
        "app.services.user.profile_service.mfa.collect_mfa_session_revocations",
        collect_revocations,
    )
    monkeypatch.setattr(
        "app.services.user.profile_service.mfa.refresh_user_mfa_preferences",
        refresh_mfa,
    )

    result = await profile_service.admin_update_user(
        target_id, data, MagicMock(), admin
    )

    assert result is updated_user
    update_attributes.assert_called_once_with(db_user, {"email": "user@example.com"})
    profile_service.repo.add.assert_called_once_with(db_user)
    profile_service.uow.flush.assert_awaited_once()
    profile_service.uow.commit.assert_awaited_once()
    # A new address advances the epoch and revokes pending links and sessions.
    assert db_user.mfa_epoch == 3
    invalidate_links.assert_awaited_once_with(
        profile_service.repo.db, user_id=db_user.id
    )
    collect_revocations.assert_awaited_once_with(
        profile_service.repo.db, user_id=db_user.id
    )


@pytest.mark.asyncio
async def test_admin_update_user_raises_when_orm_user_is_missing(profile_service):
    profile_service.repo.get_orm_for_update_with_relations.return_value = None
    data = MagicMock()
    data.model_dump.return_value = {}

    with pytest.raises(EntityNotFound):
        await profile_service.admin_update_user(
            uuid4(), data, MagicMock(), SimpleNamespace(role="admin")
        )


@pytest.mark.asyncio
async def test_admin_update_user_rejects_erased_user_group_update(
    profile_service, monkeypatch
):
    target_id = uuid4()
    db_user = SimpleNamespace(
        id=target_id,
        email=f"deleted+{target_id}@deleted.example.com",
        role=UserRole.STUDENT,
        group_id=uuid4(),
        is_active=False,
        hashed_password=ANONYMIZED_USER_CREDENTIAL,
        profile=SimpleNamespace(status="deleted"),
    )
    profile_service.repo.get_orm_for_update_with_relations.return_value = db_user
    profile_service.repo._to_dto.return_value = SimpleNamespace(id=target_id)
    data = MagicMock()
    data.model_dump.return_value = {"group_id": uuid4()}
    sync_group = AsyncMock()
    monkeypatch.setattr(
        "app.services.user.profile_service.sync_group_participant", sync_group
    )

    with pytest.raises(EntityNotFound):
        await profile_service.admin_update_user(
            target_id, data, MagicMock(), SimpleNamespace(role="admin")
        )

    sync_group.assert_not_awaited()
    profile_service.repo.add.assert_not_called()
    profile_service.uow.flush.assert_not_awaited()
    profile_service.uow.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_admin_update_user_rejects_profileless_erased_user(
    profile_service, monkeypatch
) -> None:
    target_id = uuid4()
    db_user = SimpleNamespace(
        id=target_id,
        email=f"deleted+{target_id}@deleted.example.com",
        role=UserRole.STUDENT,
        group_id=uuid4(),
        is_active=False,
        hashed_password=ANONYMIZED_USER_CREDENTIAL,
        profile=None,
    )
    profile_service.repo.get_orm_for_update_with_relations.return_value = db_user
    profile_service.repo._to_dto.return_value = SimpleNamespace(id=target_id)
    data = MagicMock()
    data.model_dump.return_value = {"group_id": uuid4()}
    sync_group = AsyncMock()
    monkeypatch.setattr(
        "app.services.user.profile_service.sync_group_participant", sync_group
    )

    with pytest.raises(EntityNotFound):
        await profile_service.admin_update_user(
            target_id, data, MagicMock(), SimpleNamespace(role="admin")
        )

    sync_group.assert_not_awaited()
    profile_service.repo.add.assert_not_called()
    profile_service.uow.flush.assert_not_awaited()
    profile_service.uow.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_admin_update_user_allows_inactive_non_erased_user_with_deleted_status(
    profile_service, monkeypatch
) -> None:
    target_id = uuid4()
    old_group_id = uuid4()
    new_group_id = uuid4()
    db_user = SimpleNamespace(
        id=target_id,
        email="member@example.com",
        role=UserRole.STUDENT,
        group_id=old_group_id,
        is_active=False,
        hashed_password=_ACTIVE_ACCOUNT_DIGEST,
        profile=SimpleNamespace(status="deleted"),
    )
    updated_user = SimpleNamespace(id=target_id, group_id=new_group_id)
    profile_service.repo.get_orm_for_update_with_relations.return_value = db_user
    profile_service.repo._to_dto.return_value = updated_user
    data = MagicMock()
    data.model_dump.return_value = {"group_id": new_group_id}
    sync_group = AsyncMock()
    monkeypatch.setattr(
        "app.services.user.profile_service.sync_group_participant", sync_group
    )

    result = await profile_service.admin_update_user(
        target_id, data, MagicMock(), SimpleNamespace(role="admin")
    )

    assert result is updated_user
    assert db_user.group_id == new_group_id
    profile_service.uow.flush.assert_awaited_once()
    profile_service.uow.commit.assert_awaited_once()
    sync_group.assert_awaited_once_with(target_id, old_group_id, new_group_id)


@pytest.mark.asyncio
async def test_admin_update_user_rejects_erased_user_email_update(
    profile_service, monkeypatch
):
    target_id = uuid4()
    db_user = SimpleNamespace(
        id=target_id,
        email=f"deleted+{target_id}@deleted.example.com",
        role=UserRole.STUDENT,
        group_id=None,
        is_active=False,
        hashed_password=ANONYMIZED_USER_CREDENTIAL,
        mfa_epoch=1,
        mfa_default_method=None,
        email_verified_at=None,
        email_mfa_enabled_at=None,
        profile=SimpleNamespace(status="deleted"),
    )
    profile_service.repo.get_orm_for_update_with_relations.return_value = db_user
    profile_service.repo._to_dto.return_value = SimpleNamespace(id=target_id)
    data = MagicMock()
    data.model_dump.return_value = {"email": "restored@example.com"}
    monkeypatch.setattr(
        "app.services.user.profile_service.mfa.invalidate_email_change_tokens",
        AsyncMock(),
    )
    monkeypatch.setattr(
        "app.services.user.profile_service.mfa.collect_mfa_session_revocations",
        AsyncMock(return_value=[]),
    )
    monkeypatch.setattr(
        "app.services.user.profile_service.mfa.refresh_user_mfa_preferences",
        AsyncMock(),
    )
    monkeypatch.setattr(
        "app.services.user.profile_service.sync_group_participant",
        AsyncMock(),
    )

    with pytest.raises(EntityNotFound):
        await profile_service.admin_update_user(
            target_id, data, MagicMock(), SimpleNamespace(role="admin")
        )

    profile_service.repo.add.assert_not_called()
    profile_service.uow.flush.assert_not_awaited()
    profile_service.uow.commit.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("is_active", "profile"),
    [
        (False, SimpleNamespace(status=None)),
        (True, None),
    ],
)
async def test_admin_update_user_allows_non_erased_inactive_and_profileless_users(
    profile_service, monkeypatch, is_active, profile
):
    target_id = uuid4()
    old_group_id = uuid4()
    new_group_id = uuid4()
    db_user = SimpleNamespace(
        id=target_id,
        email="member@example.com",
        role=UserRole.STUDENT,
        group_id=old_group_id,
        is_active=is_active,
        hashed_password=_ACTIVE_ACCOUNT_DIGEST,
        profile=profile,
    )
    updated_user = SimpleNamespace(id=target_id, group_id=new_group_id)
    profile_service.repo.get_orm_for_update_with_relations.return_value = db_user
    profile_service.repo._to_dto.return_value = updated_user
    data = MagicMock()
    data.model_dump.return_value = {"group_id": new_group_id}
    sync_group = AsyncMock()
    monkeypatch.setattr(
        "app.services.user.profile_service.sync_group_participant", sync_group
    )

    result = await profile_service.admin_update_user(
        target_id, data, MagicMock(), SimpleNamespace(role="admin")
    )

    assert result is updated_user
    assert db_user.group_id == new_group_id
    profile_service.uow.flush.assert_awaited_once()
    profile_service.uow.commit.assert_awaited_once()
    sync_group.assert_awaited_once_with(target_id, old_group_id, new_group_id)


@pytest.mark.asyncio
async def test_admin_update_user_denies_non_admin(profile_service):
    with pytest.raises(PermissionDenied):
        await profile_service.admin_update_user(
            uuid4(), MagicMock(), MagicMock(), SimpleNamespace(role="student")
        )


@pytest.mark.asyncio
async def test_admin_update_user_resets_mfa_and_notifies_target(profile_service):
    user_id = uuid4()
    db_user = MagicMock()
    updated_user = SimpleNamespace(id=user_id, email="owner@example.test")
    profile_service.repo.get_orm_for_update_with_relations.return_value = db_user
    profile_service.repo._to_dto.return_value = updated_user
    data = MagicMock()
    data.model_dump.return_value = {"reset_mfa": True}
    request = MagicMock()

    with (
        patch(
            "app.services.user.profile_service.mfa.reset_user_mfa",
            new=AsyncMock(),
        ) as reset_mfa,
        patch("app.services.user.profile_service.resolve_locale", return_value="en"),
        patch(
            "app.services.user.profile_service.translate",
            side_effect=lambda key, locale: key,
        ),
    ):
        result = await profile_service.admin_update_user(
            str(user_id), data, request, SimpleNamespace(role="admin")
        )

    assert result is updated_user
    reset_mfa.assert_awaited_once_with(profile_service.repo.db, user=db_user)
    profile_service.audit.log.assert_any_call(
        "users.mfa.reset", request, user_id=user_id, reason="admin_reset"
    )
    profile_service.notifications.send_security_notification.assert_awaited_once_with(
        user_ids=[user_id],
        title="notifications.mfa.reset.title",
        body="notifications.mfa.reset.body",
        title_translations={
            "en": "notifications.mfa.reset.title",
            "ru": "notifications.mfa.reset.title",
        },
        body_translations={
            "en": "notifications.mfa.reset.body",
            "ru": "notifications.mfa.reset.body",
        },
    )


@pytest.mark.asyncio
async def test_admin_reset_returns_fresh_mfa_dto_and_commits_notification_first(
    profile_service,
) -> None:
    user_id = uuid4()
    db_user = SimpleNamespace(
        id=user_id,
        group_id=None,
        is_active=True,
        profile=None,
        mfa_required=True,
        mfa_default_method="totp",
        email_mfa_enabled_at=MagicMock(),
        email="owner@example.test",
    )
    profile_service.repo.get_orm_for_update_with_relations.return_value = db_user
    profile_service.repo._to_dto.side_effect = lambda user: SimpleNamespace(
        id=user.id,
        mfa_required=user.mfa_required,
        mfa_default_method=user.mfa_default_method,
        email_mfa_enabled_at=user.email_mfa_enabled_at,
        email=user.email,
    )
    data = MagicMock()
    data.model_dump.return_value = {"reset_mfa": True}
    events: list[str] = []
    pending = [MagicMock()]
    stats = SimpleNamespace(session_revocations=pending)

    async def reset(_db, **kwargs):
        events.append("reset")
        reset_user = kwargs.get("user")
        if reset_user is not None:
            reset_user.mfa_required = False
            reset_user.mfa_default_method = None
            reset_user.email_mfa_enabled_at = None
        return stats

    async def notify(**_kwargs):
        events.append("notification")
        return 1

    async def commit():
        events.append("commit")

    async def publish(_pending):
        events.append("publish")

    profile_service.uow.commit.side_effect = commit
    profile_service.notifications.send_security_notification.side_effect = notify
    with (
        patch(
            "app.services.user.profile_service.mfa.reset_user_mfa",
            new=AsyncMock(side_effect=reset),
        ) as reset_mfa,
        patch(
            "app.services.user.profile_service.mfa.publish_mfa_session_revocations",
            new=AsyncMock(side_effect=publish),
        ),
        patch("app.services.user.profile_service.resolve_locale", return_value="en"),
        patch(
            "app.services.user.profile_service.translate",
            side_effect=lambda key, locale: key,
        ),
    ):
        result = await profile_service.admin_update_user(
            user_id, data, MagicMock(), SimpleNamespace(role="admin")
        )

    assert result.mfa_required is False
    assert result.mfa_default_method is None
    assert result.email_mfa_enabled_at is None
    reset_mfa.assert_awaited_once_with(profile_service.repo.db, user=db_user)
    assert events == ["reset", "notification", "publish", "commit"]


@pytest.mark.asyncio
async def test_admin_reset_commit_failure_rolls_back_retaining_redis_revocation(
    profile_service,
) -> None:
    user_id = uuid4()
    db_user = SimpleNamespace(id=user_id, group_id=None, is_active=True, profile=None)
    updated_user = SimpleNamespace(id=user_id)
    profile_service.repo.get_orm_for_update_with_relations.return_value = db_user
    profile_service.repo._to_dto.return_value = updated_user
    data = MagicMock()
    data.model_dump.return_value = {"reset_mfa": True}
    stats = SimpleNamespace(session_revocations=[MagicMock()])
    profile_service.uow.commit.side_effect = RuntimeError("commit failed")
    profile_service.uow.rollback = AsyncMock()

    async def exit_uow(exc_type, _exc, _tb):
        if exc_type is not None:
            await profile_service.uow.rollback()
        return False

    profile_service.uow.__aexit__.side_effect = exit_uow
    with (
        patch(
            "app.services.user.profile_service.mfa.reset_user_mfa",
            new=AsyncMock(return_value=stats),
        ),
        patch(
            "app.services.user.profile_service.mfa.publish_mfa_session_revocations",
            new=AsyncMock(),
        ) as publish,
        patch("app.services.user.profile_service.resolve_locale", return_value="en"),
        patch(
            "app.services.user.profile_service.translate",
            side_effect=lambda key, locale: key,
        ),
        pytest.raises(RuntimeError, match="commit failed"),
    ):
        await profile_service.admin_update_user(
            user_id, data, MagicMock(), SimpleNamespace(role="admin")
        )

    profile_service.notifications.send_security_notification.assert_awaited_once()
    profile_service.uow.rollback.assert_awaited_once()
    publish.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("role", "field", "value", "has_cursor"),
    [
        ("student", "full_name", "A", False),
        ("teacher", "full_name", " 你 ", True),
        ("student", "search", " я ", True),
        ("teacher", "search", "B", False),
    ],
)
async def test_get_users_denies_one_character_non_admin_queries(
    profile_service, role, field, value, has_cursor
):
    filters = schemas.UserSearchFilter(
        **{field: value, "after_id": uuid4() if has_cursor else None}
    )

    with pytest.raises(PermissionDenied):
        await profile_service.get_users(SimpleNamespace(role=role), filters)

    profile_service.repo.list_users.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("role", "field", "has_cursor"),
    [
        ("student", "full_name", False),
        ("student", "search", True),
        ("teacher", "full_name", True),
        ("teacher", "search", False),
    ],
)
async def test_get_users_allows_two_character_query_and_preserves_cursor(
    profile_service, role, field, has_cursor
):
    cursor = uuid4() if has_cursor else None
    filters = schemas.UserSearchFilter(**{field: " Ni ", "after_id": cursor})
    profile_service.repo.list_users.return_value = []

    result = await profile_service.get_users(SimpleNamespace(role=role), filters)

    assert result == []
    assert filters.full_name == "Ni"
    assert filters.search is None
    assert filters.after_id == cursor
    profile_service.repo.list_users.assert_awaited_once_with(filters=filters)


@pytest.mark.asyncio
async def test_get_users_validates_effective_name_before_legacy_alias(profile_service):
    filters = schemas.UserSearchFilter(full_name=" A ", search="Alice")

    with pytest.raises(PermissionDenied):
        await profile_service.get_users(SimpleNamespace(role="student"), filters)

    profile_service.repo.list_users.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("full_name", "search"),
    [(" Ni ", "A"), ("  ", " Ni ")],
)
async def test_get_users_preserves_name_precedence_and_legacy_fallback(
    profile_service, full_name, search
):
    cursor = uuid4()
    filters = schemas.UserSearchFilter(
        full_name=full_name, search=search, after_id=cursor
    )
    profile_service.repo.list_users.return_value = []

    assert (
        await profile_service.get_users(SimpleNamespace(role="student"), filters) == []
    )

    assert filters.full_name == "Ni"
    assert filters.search is None
    assert filters.after_id == cursor
    profile_service.repo.list_users.assert_awaited_once_with(filters=filters)


@pytest.mark.asyncio
@pytest.mark.parametrize("field", ["full_name", "search"])
async def test_get_users_preserves_one_character_admin_search(profile_service, field):
    cursor = uuid4()
    filters = schemas.UserSearchFilter(**{field: " A ", "after_id": cursor})
    profile_service.repo.list_users.return_value = []

    assert await profile_service.get_users(SimpleNamespace(role="admin"), filters) == []

    assert filters.full_name == "A"
    assert filters.search is None
    assert filters.after_id == cursor
    profile_service.repo.list_users.assert_awaited_once_with(filters=filters)


@pytest.mark.asyncio
async def test_get_users_preserves_internal_one_character_search(profile_service):
    filters = schemas.UserSearchFilter(full_name=" A ")
    profile_service.repo.list_users.return_value = []

    assert await profile_service.get_users(None, filters) == []

    assert filters.full_name == "A"
    profile_service.repo.list_users.assert_awaited_once_with(filters=filters)


@pytest.mark.parametrize("module", ["profile_service", "admin_creation"])
@pytest.mark.parametrize(
    ("cause", "email_conflict"),
    [
        ('violates unique constraint "ux_users_lower_email"', True),
        ('violates unique constraint "users_email_key"', True),
        ("UNIQUE constraint failed: users.EMAIL", True),
        ('violates unique constraint "users_phone_key"', False),
        (None, True),
    ],
)
def test_only_a_clash_on_the_address_counts_as_an_email_conflict(
    module: str, cause: str | None, email_conflict: bool
) -> None:
    from sqlalchemy.exc import IntegrityError

    from app.services.user import admin_creation, profile_service

    check = (
        profile_service._is_email_uniqueness_violation
        if module == "profile_service"
        else admin_creation._is_email_conflict
    )
    # The statement names the email column whatever the constraint was.
    error = IntegrityError(
        "INSERT INTO users (email, phone) VALUES (?, ?)",
        {},
        Exception(cause) if cause else None,
    )

    assert check(error) is email_conflict


@pytest.mark.asyncio
async def test_update_user_profile_rejects_clearing_dnd_start_while_enabled(
    profile_service,
) -> None:
    user_id = uuid4()
    preferences = SimpleNamespace(
        dnd_enabled=True,
        dnd_start=time(22, 0),
        dnd_end=time(7, 0),
        timezone="UTC",
    )
    db_user = SimpleNamespace(
        id=user_id,
        preferences=preferences,
        profile=None,
        education_path=None,
    )
    updated_user = SimpleNamespace(id=user_id)
    profile_service.repo.get_orm_for_update_with_relations.return_value = db_user
    profile_service.repo._to_dto.return_value = updated_user
    data = schemas.UserProfileUpdate(dnd_start=None)

    with (
        patch(
            "app.services.user.profile_service.attach_pending_email",
            new=AsyncMock(return_value=updated_user),
        ),
        pytest.raises(BusinessRuleViolation) as exc_info,
    ):
        await profile_service.update_user_profile(
            SimpleNamespace(id=user_id), data, MagicMock()
        )

    assert exc_info.value.message == "validation.dnd.times_required"
    assert preferences.dnd_enabled is True
    assert preferences.dnd_start == time(22, 0)
    assert preferences.dnd_end == time(7, 0)
    profile_service.repo.add.assert_not_called()
    profile_service.uow.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_update_user_profile_rejects_clearing_dnd_end_while_enabled(
    profile_service,
) -> None:
    user_id = uuid4()
    preferences = SimpleNamespace(
        dnd_enabled=True,
        dnd_start=time(22, 0),
        dnd_end=time(7, 0),
        timezone="UTC",
    )
    db_user = SimpleNamespace(
        id=user_id,
        preferences=preferences,
        profile=None,
        education_path=None,
    )
    updated_user = SimpleNamespace(id=user_id)
    profile_service.repo.get_orm_for_update_with_relations.return_value = db_user
    profile_service.repo._to_dto.return_value = updated_user
    data = schemas.UserProfileUpdate(dnd_end=None)

    with (
        patch(
            "app.services.user.profile_service.attach_pending_email",
            new=AsyncMock(return_value=updated_user),
        ),
        pytest.raises(BusinessRuleViolation) as exc_info,
    ):
        await profile_service.update_user_profile(
            SimpleNamespace(id=user_id), data, MagicMock()
        )

    assert exc_info.value.message == "validation.dnd.times_required"
    assert preferences.dnd_enabled is True
    assert preferences.dnd_start == time(22, 0)
    assert preferences.dnd_end == time(7, 0)
    profile_service.repo.add.assert_not_called()
    profile_service.uow.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_update_user_profile_rejects_nested_clearing_dnd_start_while_enabled(
    profile_service,
) -> None:
    user_id = uuid4()
    preferences = SimpleNamespace(
        dnd_enabled=True,
        dnd_start=time(22, 0),
        dnd_end=time(7, 0),
        timezone="UTC",
    )
    db_user = SimpleNamespace(
        id=user_id,
        preferences=preferences,
        profile=None,
        education_path=None,
    )
    updated_user = SimpleNamespace(id=user_id)
    profile_service.repo.get_orm_for_update_with_relations.return_value = db_user
    profile_service.repo._to_dto.return_value = updated_user
    data = schemas.UserProfileUpdate(
        preferences=schemas.UserPreferencesBase(dnd_start=None)
    )

    with (
        patch(
            "app.services.user.profile_service.attach_pending_email",
            new=AsyncMock(return_value=updated_user),
        ),
        pytest.raises(BusinessRuleViolation) as exc_info,
    ):
        await profile_service.update_user_profile(
            SimpleNamespace(id=user_id), data, MagicMock()
        )

    assert exc_info.value.message == "validation.dnd.times_required"
    assert preferences.dnd_enabled is True
    assert preferences.dnd_start == time(22, 0)
    assert preferences.dnd_end == time(7, 0)
    profile_service.repo.add.assert_not_called()
    profile_service.uow.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_update_user_profile_allows_clearing_dnd_start_when_disabling(
    profile_service,
) -> None:
    user_id = uuid4()
    preferences = SimpleNamespace(
        dnd_enabled=True,
        dnd_start=time(22, 0),
        dnd_end=time(7, 0),
        timezone="UTC",
    )
    db_user = SimpleNamespace(
        id=user_id,
        preferences=preferences,
        profile=None,
        education_path=None,
    )
    updated_user = SimpleNamespace(id=user_id)
    profile_service.repo.get_orm_for_update_with_relations.return_value = db_user
    profile_service.repo._to_dto.return_value = updated_user
    data = schemas.UserProfileUpdate(dnd_enabled=False, dnd_start=None)

    with patch(
        "app.services.user.profile_service.attach_pending_email",
        new=AsyncMock(return_value=updated_user),
    ):
        result = await profile_service.update_user_profile(
            SimpleNamespace(id=user_id), data, MagicMock()
        )

    assert result is updated_user
    assert preferences.dnd_enabled is False
    assert preferences.dnd_start is None
    assert preferences.dnd_end == time(7, 0)
    profile_service.repo.add.assert_called_once_with(db_user)
    profile_service.uow.commit.assert_awaited_once()
