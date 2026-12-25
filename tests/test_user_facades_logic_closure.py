"""Closure tests for user facade delegation and nested user-data logic."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest

from app import models
from app.services.user.logic import (
    anonymize_user_data,
    update_user_attributes,
)
from app.services.user_service import UserService


def _facade() -> UserService:
    uow = MagicMock()
    uow.users = MagicMock()
    service = UserService(uow, MagicMock(), MagicMock())
    service.profile_service = MagicMock()
    service.profile_service.get_user_by_id = AsyncMock(return_value="by-id")
    service.profile_service.get_user_by_email = AsyncMock(return_value="by-email")
    service.profile_service.get_auth_user_by_email = AsyncMock(
        return_value="auth-email"
    )
    service.profile_service.get_auth_user_by_id = AsyncMock(return_value="auth-id")
    service.compliance_service.delete_user_data = AsyncMock(return_value="deleted")
    return service


@pytest.mark.asyncio
async def test_user_service_delegates_remaining_profile_and_compliance_calls():
    service = _facade()
    user_id = uuid4()
    request = MagicMock()

    assert await service.get_user_by_id(user_id) == "by-id"
    assert await service.get_user_by_email("user@example.com") == "by-email"
    assert await service.get_auth_user_by_email("user@example.com") == "auth-email"
    assert await service.get_auth_user_by_id(user_id) == "auth-id"
    assert await service.delete_user_data("user", request, confirm=True) == "deleted"


@pytest.mark.asyncio
async def test_user_service_delegates_admin_media_and_registration_calls():
    service = _facade()
    request = MagicMock()
    current_user = MagicMock()
    data = MagicMock()
    file = MagicMock()

    service.profile_service.get_users = AsyncMock(return_value=["listed"])
    service.profile_service.admin_update_user = AsyncMock(return_value="admin-updated")
    service.compliance_service.admin_delete_user = AsyncMock(
        return_value={"deleted": True}
    )
    service.compliance_service.export_user_data = AsyncMock(return_value="export")
    service.compliance_service.register_user = AsyncMock(return_value="registered")
    service.compliance_service.create_user = AsyncMock(return_value="created")
    service.media_service.delete_avatar = AsyncMock(return_value="avatar-deleted")
    service.media_service.delete_cover = AsyncMock(return_value="cover-deleted")
    service.media_service.upload_avatar = AsyncMock(return_value="avatar-uploaded")
    service.media_service.upload_cover = AsyncMock(return_value="cover-uploaded")

    user_id = uuid4()
    assert await service.get_users(request, current_user, data) == ["listed"]
    assert (
        await service.admin_update_user(user_id, data, request, current_user)
        == "admin-updated"
    )
    assert await service.admin_delete_user(user_id, request, current_user) == {
        "deleted": True
    }
    assert await service.delete_avatar(current_user) == "avatar-deleted"
    assert await service.delete_cover(current_user) == "cover-deleted"
    assert await service.export_user_data(current_user, request) == "export"
    assert await service.register_user(data) == "registered"
    assert await service.create_user(data, request, current_user) == "created"
    assert await service.upload_avatar(current_user, file) == "avatar-uploaded"
    assert await service.upload_cover(current_user, file) == "cover-uploaded"

    service.profile_service.get_users.assert_awaited_once_with(
        request, current_user, data
    )
    service.profile_service.admin_update_user.assert_awaited_once_with(
        user_id, data, request, current_user
    )
    service.compliance_service.admin_delete_user.assert_awaited_once_with(
        user_id, request, current_user
    )
    service.compliance_service.export_user_data.assert_awaited_once_with(
        current_user, request
    )
    service.compliance_service.register_user.assert_awaited_once_with(data)
    service.compliance_service.create_user.assert_awaited_once_with(
        data, request, current_user
    )
    service.media_service.delete_avatar.assert_awaited_once_with(current_user)
    service.media_service.delete_cover.assert_awaited_once_with(current_user)
    service.media_service.upload_avatar.assert_awaited_once_with(current_user, file)
    service.media_service.upload_cover.assert_awaited_once_with(current_user, file)


def test_update_user_attributes_creates_all_nested_relations_and_handles_direct_fields():
    user = SimpleNamespace(
        id=uuid4(), preferences=None, profile=None, education_path=None
    )

    update_user_attributes(
        user,
        {
            "preferences": {"dnd_enabled": True},
            "timezone": "Europe/Moscow",
            "full_name": "New Name",
            "profile": {"about": "Bio"},
            "institute": "MIT",
            "is_active": False,
        },
    )

    assert user.preferences.dnd_enabled is True
    assert user.preferences.timezone == "Europe/Moscow"
    assert user.profile.full_name == "New Name"
    assert user.profile.about == "Bio"
    assert user.education_path.institute == "MIT"
    assert user.is_active is False


def test_update_user_attributes_creates_missing_scalar_preference_and_profile():
    preferences_user = SimpleNamespace(
        id=uuid4(), preferences=None, profile=object(), education_path=None
    )
    update_user_attributes(preferences_user, {"timezone": "UTC"})
    assert preferences_user.preferences.timezone == "UTC"

    profile_user = SimpleNamespace(
        id=uuid4(), preferences=None, profile=None, education_path=None
    )
    update_user_attributes(profile_user, {"profile": {"about": "Bio"}})
    assert profile_user.profile.about == "Bio"


def test_update_user_attributes_reuses_existing_nested_relations():
    user = SimpleNamespace(
        id=uuid4(),
        preferences=SimpleNamespace(timezone="UTC"),
        profile=SimpleNamespace(full_name="Old"),
        education_path=SimpleNamespace(course=1),
    )

    update_user_attributes(
        user,
        {
            "preferences": {"dnd_enabled": True},
            "full_name": "New",
            "course": 2,
        },
    )

    assert user.preferences.timezone == "UTC"
    assert user.preferences.dnd_enabled is True
    assert user.profile.full_name == "New"
    assert user.education_path.course == 2


@pytest.mark.asyncio
async def test_anonymize_user_data_clears_relations_without_storage_io():
    user_id = uuid4()
    user = SimpleNamespace(
        mfa_epoch=0,
        id=user_id,
        email="user@example.com",
        hashed_password="hash",  # pragma: allowlist secret
        is_active=True,
        mfa_required=True,
        mfa_default_method="totp",
        mfa_last_verified_at=object(),
        profile=SimpleNamespace(
            avatar_url=f"/static/avatars/user_{user_id}_avatar_{'a' * 32}.png",
            cover_url=f"/static/covers/user_{user_id}_cover_{'b' * 32}.png",
            full_name="User",
            about="About",
            telegram="@user",
            achievements=["A"],
            position="Student",
            department="CS",
            status="active",
        ),
        education_path=SimpleNamespace(
            institute="MIT",
            course="3",
            education_level="bachelor",
            track="AI",
            program="CS",
            record_book_number="42",
        ),
        preferences=SimpleNamespace(dnd_enabled=True, timezone="UTC"),
    )

    with patch("app.services.user.logic.delete_static_file", new=AsyncMock()) as delete:
        anonymized = await anonymize_user_data(user)

    assert anonymized == f"deleted+{user.id}@deleted.example.com"
    delete.assert_not_awaited()
    assert user.profile.status == "deleted"
    assert user.education_path is None
    assert user.preferences.dnd_enabled is False


@pytest.mark.asyncio
async def test_anonymize_user_data_creates_profile_when_missing():
    user = SimpleNamespace(
        mfa_epoch=0,
        id=uuid4(),
        profile=None,
        education_path=None,
        preferences=None,
    )

    result = await anonymize_user_data(user)

    assert result.startswith("deleted+")
    assert user.profile.status == "deleted"


@pytest.mark.asyncio
async def test_anonymize_user_data_skips_falsy_placeholder_profile():
    class FalsyProfile(SimpleNamespace):
        def __bool__(self):
            return False

    user = SimpleNamespace(
        mfa_epoch=0,
        id=uuid4(),
        profile=None,
        education_path=None,
        preferences=None,
    )

    with patch(
        "app.services.user.logic.models.UserProfile",
        return_value=FalsyProfile(status="deleted"),
    ):
        result = await anonymize_user_data(user)

    assert result.startswith("deleted+")
    assert user.profile.status == "deleted"


@pytest.mark.asyncio
async def test_anonymize_user_data_handles_profile_without_media_urls():
    user = SimpleNamespace(
        mfa_epoch=0,
        id=uuid4(),
        email="user@example.com",
        hashed_password="hash",  # pragma: allowlist secret
        is_active=True,
        mfa_required=True,
        mfa_default_method=None,
        mfa_last_verified_at=None,
        profile=SimpleNamespace(
            avatar_url=None,
            cover_url=None,
            full_name="User",
            status="active",
        ),
        education_path=None,
        preferences=None,
    )

    with patch("app.services.user.logic.delete_static_file", new=AsyncMock()) as delete:
        await anonymize_user_data(user)

    delete.assert_not_awaited()


_PROFILE_FIELDS = (
    "full_name",
    "avatar_url",
    "cover_url",
    "about",
    "telegram",
    "status",
    "achievements",
    "position",
    "department",
)
_DETAIL_FIELDS = (
    "about",
    "telegram",
    "status",
    "achievements",
    "department",
    "position",
)


def _bare_user() -> SimpleNamespace:
    return SimpleNamespace(
        id=uuid4(), preferences=None, profile=None, education_path=None
    )


@pytest.mark.parametrize(
    ("field", "data"),
    [(name, {name: "value"}) for name in _PROFILE_FIELDS]
    + [(name, {"profile": {name: "value"}}) for name in _PROFILE_FIELDS]
    + [(name, {"profile_detail": {name: "value"}}) for name in _DETAIL_FIELDS],
)
def test_every_profile_field_reaches_the_profile_of_the_user(field, data):
    user = _bare_user()

    update_user_attributes(user, data)

    assert getattr(user.profile, field) == "value"
    assert user.profile.user_id == user.id


@pytest.mark.parametrize(
    ("relation", "data"),
    [
        ("preferences", {"timezone": "UTC"}),
        ("preferences", {"preferences": {"timezone": "UTC"}}),
        ("education_path", {"institute": "Management"}),
        ("education_path", {"education_path": {"institute": "Management"}}),
    ],
)
def test_a_created_relation_belongs_to_the_user(relation, data):
    user = _bare_user()

    update_user_attributes(user, data)

    assert getattr(user, relation).user_id == user.id


@pytest.mark.asyncio
async def test_anonymizing_empties_every_personal_field():
    from app.models import UserProfile

    user = SimpleNamespace(
        id=uuid4(),
        mfa_epoch=4,
        profile=UserProfile(**{name: "1" for name in _PROFILE_FIELDS}),
        education_path=SimpleNamespace(institute="Management"),
        preferences=None,
    )

    await anonymize_user_data(user)

    assert user.profile.full_name == "Deleted User"
    assert user.profile.status == "deleted"
    for name in _PROFILE_FIELDS:
        if name not in ("full_name", "status"):
            assert getattr(user.profile, name) is None, name
    # The education record is an orphan now and is deleted with the flush.
    assert user.education_path is None
    assert user.mfa_epoch == 5


@pytest.mark.asyncio
async def test_anonymizing_an_account_without_a_profile_leaves_a_placeholder():
    user = SimpleNamespace(
        id=uuid4(), mfa_epoch=None, profile=None, education_path=None, preferences=None
    )

    await anonymize_user_data(user)

    assert user.profile.user_id == user.id
    assert user.profile.full_name == "Deleted User"
    assert user.profile.status == "deleted"
    assert user.mfa_epoch == 1


_PREFERENCE_FIELDS = {
    "dnd_enabled": True,
    "dnd_start": "22:00",
    "dnd_end": "07:00",
    "timezone": "Europe/Moscow",
}
_EDUCATION_FIELDS = (
    "institute",
    "course",
    "education_level",
    "track",
    "program",
    "record_book_number",
)


def _blank_user() -> models.User:
    return models.User(id=uuid4(), email="someone@example.com")


@pytest.mark.parametrize("field", _PROFILE_FIELDS)
def test_a_profile_field_creates_the_profile_of_that_user(field: str) -> None:
    for data in ({field: "new"}, {"profile": {field: "new"}}):
        user = _blank_user()

        update_user_attributes(user, data)

        assert user.profile.user_id == user.id
        assert getattr(user.profile, field) == "new"


@pytest.mark.parametrize("field", _DETAIL_FIELDS)
def test_profile_detail_sets_its_fields(field: str) -> None:
    user = _blank_user()

    update_user_attributes(user, {"profile_detail": {field: "new"}})

    assert user.profile.user_id == user.id
    assert getattr(user.profile, field) == "new"


def test_profile_detail_leaves_other_profile_fields_alone() -> None:
    user = _blank_user()

    update_user_attributes(user, {"profile_detail": {"full_name": "Intruder"}})

    assert user.profile.full_name is None


@pytest.mark.parametrize(("field", "value"), list(_PREFERENCE_FIELDS.items()))
def test_a_preference_creates_the_preferences_of_that_user(
    field: str, value: object
) -> None:
    for data in ({field: value}, {"preferences": {field: value}}):
        user = _blank_user()

        update_user_attributes(user, data)

        assert user.preferences.user_id == user.id
        assert getattr(user.preferences, field) == value


@pytest.mark.parametrize("field", _EDUCATION_FIELDS)
def test_an_education_field_creates_the_path_of_that_user(field: str) -> None:
    for data in ({field: "2"}, {"education_path": {field: "2"}}):
        user = _blank_user()

        update_user_attributes(user, data)

        assert user.education_path.user_id == user.id
        assert getattr(user.education_path, field) == "2"


def test_an_empty_education_path_removes_the_stored_one() -> None:
    user = _blank_user()
    update_user_attributes(user, {"course": "2"})

    update_user_attributes(user, {"education_path": None})

    assert user.education_path is None


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("email", "other@example.com"),
        ("role", "teacher"),
        ("group_id", uuid4()),
        ("is_active", False),
    ],
)
def test_the_listed_account_fields_are_written(field: str, value: object) -> None:
    user = _blank_user()

    update_user_attributes(user, {field: value})

    assert getattr(user, field) == value


def test_unlisted_input_changes_nothing() -> None:
    user = _blank_user()

    update_user_attributes(
        user,
        {
            "hashed_password": uuid4().hex,
            "mfa_epoch": 9,
            "preferences": {"unknown": 1},
            "profile": {"unknown": 1},
            "profile_detail": "text",
            "education_path": {"unknown": 1},
        },
    )

    assert user.hashed_password is None
    assert user.mfa_epoch is None
    assert not hasattr(user.preferences, "unknown")
    assert not hasattr(user.profile, "unknown")
    assert not hasattr(user.education_path, "unknown")
