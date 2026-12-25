from __future__ import annotations

import uuid

import pytest

from app.models.enums import UserRole
from app.models.notifications import (
    Notification,
    NotificationDelivery,
    NotificationQueueJob,
    PushSubscription,
)
from app.models.users import (
    EducationPath,
    InviteCode,
    User,
    UserPreferences,
    UserProfile,
)


def test_user_constructor_materializes_nested_dicts_and_aliases():
    user = User(
        id=uuid.uuid4(),
        email="user@example.com",
        hashed_password="hash",  # pragma: allowlist secret
        role=UserRole.STUDENT,
        preferences={"timezone": "Europe/Moscow"},
        profile_detail={"full_name": "User"},
        education_path={"program": "Computer Science"},
        _allow_system_managed_assignment=True,
    )
    assert isinstance(user.preferences, UserPreferences)
    assert isinstance(user.profile, UserProfile)
    assert isinstance(user.education_path, EducationPath)
    assert user.profile.full_name == "User"
    assert user.education_path.program == "Computer Science"


def test_user_constructor_accepts_nested_objects_and_factory():
    preferences = UserPreferences(timezone="UTC")
    profile = UserProfile(full_name="Object")
    education = EducationPath(program="Physics")
    user = User(
        email="object@example.com",
        hashed_password="hash",  # pragma: allowlist secret
        preferences=preferences,
        profile=profile,
        education_path=education,
    )
    assert user.preferences is preferences
    assert user.profile is profile
    assert user.education_path is education

    created = User.create(
        email="factory@example.com",
        hashed_password="hash",  # pragma: allowlist secret
        role=UserRole.ADMIN,
        is_active=False,
        preferences={"dnd_enabled": True},
    )
    assert created.role == UserRole.ADMIN
    assert created.is_active is False
    assert created.preferences.dnd_enabled is True


def test_user_and_related_repr_are_pii_safe_and_stable():
    user_id = uuid.uuid4()
    user = User(
        id=user_id,
        email="private@example.com",
        hashed_password="hash",  # pragma: allowlist secret
    )
    assert "private@example.com" not in repr(user)
    assert str(user_id) in repr(user)

    prefs = UserPreferences(user_id=user_id, dnd_enabled=True)
    profile = UserProfile(user_id=user_id)
    education = EducationPath(user_id=user_id, program="Program")
    invite = InviteCode(id=user_id, code="INVITE", role="student", is_used=True)
    assert "dnd=True" in repr(prefs)
    assert str(user_id) in repr(profile)
    assert "Program" in repr(education)
    assert "INVITE" in repr(invite)


def test_system_managed_pop_argument_is_removed_from_other_models():
    invite = InviteCode(
        code="CODE", role="student", _allow_system_managed_assignment=True
    )
    assert invite.code == "CODE"


@pytest.mark.parametrize("flag", [{}, {"_allow_system_managed_assignment": True}])
@pytest.mark.parametrize(
    "model",
    [
        User,
        InviteCode,
        Notification,
        PushSubscription,
        NotificationQueueJob,
        NotificationDelivery,
    ],
)
def test_constructors_consume_the_system_managed_marker(model, flag):
    instance = model(id=uuid.UUID(int=1), **flag)

    assert instance.id == uuid.UUID(int=1)
    assert not hasattr(instance, "_allow_system_managed_assignment")


@pytest.mark.parametrize("alias", ["profile", "profile_detail"])
def test_user_takes_the_profile_under_either_name(alias):
    profile = UserProfile(full_name="Either")

    assert User(**{alias: profile}).profile is profile


def test_user_factory_passes_every_value_through():
    profile = UserProfile(full_name="Factory")
    education = EducationPath(program="Chemistry")

    user = User.create(
        email="new@example.com",
        hashed_password="hash",  # pragma: allowlist secret
        profile=profile,
        education_path=education,
    )

    assert user.email == "new@example.com"
    assert user.is_active is True
    assert user.profile is profile
    assert user.education_path is education


def test_push_subscription_repr_shows_only_the_start_of_the_endpoint():
    subscription = PushSubscription(endpoint="abcdefghij" * 3)

    assert "abcdefghijabcdefghij...'" in repr(subscription)
    assert "abcdefghijabcdefghija" not in repr(subscription)
