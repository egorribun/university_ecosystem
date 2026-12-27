from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import MagicMock

from app.schemas.mappers.user_mapper import (
    map_user_orm_to_dict,
    map_user_orm_to_public_dict,
)


def test_map_user_orm_to_dict():
    """Verify map_user_orm_to_dict handles full user objects and missing optional fields."""
    user = MagicMock()
    user.id = 123
    user.email = "test@example.com"
    user.role = "student"
    user.group_id = 456
    user.is_active = True
    user.mfa_required = False
    user.mfa_default_method = None
    user.mfa_last_verified_at = None
    user.created_at = "2026-01-01T00:00:00Z"

    # 1. Profile, Edu, Prefs set
    user.profile = MagicMock(
        full_name="John Doe",
        avatar_url="avatar",
        cover_url="cover",
        about="about",
        telegram="tg",
        status="active",
        achievements="regional mathematics award",
        department="CS",
        position="junior",
    )
    user.education_path = MagicMock(
        institute="MIT",
        course=3,
        education_level="BSc",
        track="SE",
        program="Computer Science",
        record_book_number="R1234",
    )
    user.preferences = MagicMock(
        dnd_enabled=True,
        dnd_start="22:00",
        dnd_end="08:00",
        timezone="EST",
    )
    user.totp_enrollments = ["totp1"]
    user.mfa_challenges = ["chal1"]
    user.pending_email = "pending@example.com"
    user.recovery_codes = ["code1", "code2"]

    res = map_user_orm_to_dict(user)
    assert res["id"] == 123
    assert res["email"] == "test@example.com"
    assert res["full_name"] == "John Doe"
    assert res["avatar_url"] == "avatar"
    assert res["cover_url"] == "cover"
    assert res["about"] == "about"
    assert res["telegram"] == "tg"
    assert res["profile_status"] == "active"
    assert res["achievements"] == "regional mathematics award"
    assert res["profile_department"] == "CS"
    assert res["position"] == "junior"
    assert res["profile_detail"] == {
        "about": "about",
        "telegram": "tg",
        "status": "active",
        "achievements": "regional mathematics award",
        "department": "CS",
        "position": "junior",
    }
    assert res["education_path"] == {
        "institute": "MIT",
        "course": 3,
        "education_level": "BSc",
        "track": "SE",
        "program": "Computer Science",
        "record_book_number": "R1234",
    }
    assert res["institute"] == "MIT"
    assert res["dnd_enabled"] is True
    assert res["recovery_codes_left"] == 2

    # 2. None relations / defaults fallback
    user_none = MagicMock()
    user_none.id = 999
    user_none.profile = None
    user_none.education_path = None
    user_none.preferences = None
    user_none.totp_enrollments = []
    user_none.mfa_challenges = []
    user_none.pending_email = None
    user_none.recovery_codes = []

    res_none = map_user_orm_to_dict(user_none)
    assert res_none["id"] == 999
    assert res_none["full_name"] is None
    assert res_none["avatar_url"] is None
    assert res_none["cover_url"] is None
    assert res_none["about"] is None
    assert res_none["telegram"] is None
    assert res_none["profile_status"] is None
    assert res_none["achievements"] is None
    assert res_none["profile_department"] is None
    assert res_none["position"] is None
    assert res_none["profile_detail"] is None
    assert res_none["education_path"] is None
    assert res_none["institute"] is None
    assert res_none["dnd_enabled"] is False
    assert res_none["recovery_codes_left"] == 0


def test_map_user_orm_to_public_dict():
    """Verify map_user_orm_to_public_dict flattens user to safe public fields."""
    user = MagicMock()
    user.id = 123
    user.role = "student"
    user.group_id = 456
    user.is_active = True
    user.profile = MagicMock(
        full_name="John Doe",
        avatar_url="avatar",
        cover_url="cover",
        about="about",
        status="active",
        department="CS",
        position="junior",
    )
    user.education_path = MagicMock(
        institute="MIT",
        course=3,
    )

    res = map_user_orm_to_public_dict(user)
    assert res["id"] == 123
    assert res["role"] == "student"
    assert res["full_name"] == "John Doe"
    assert res["institute"] == "MIT"
    assert res["course"] == 3
    assert "education_path" not in res
    # Verify private/MFA fields are not present
    assert "email" not in res
    assert "mfa_required" not in res

    # Check defaults fallback
    user_none = MagicMock()
    user_none.id = 999
    user_none.profile = None
    user_none.education_path = None

    res_none = map_user_orm_to_public_dict(user_none)
    assert res_none["id"] == 999
    assert res_none["full_name"] is None
    assert res_none["institute"] is None


def _account(**extra: object) -> SimpleNamespace:
    return SimpleNamespace(
        id="user-1",
        email="ada@example.com",
        role="student",
        group_id="group-7",
        is_active=True,
        mfa_required=True,
        mfa_default_method="totp",
        mfa_last_verified_at=datetime(2026, 1, 5, 6, 7, 8, tzinfo=UTC),
        **extra,
    )


def test_account_fields_dates_and_preferences_are_passed_on() -> None:
    preferences = SimpleNamespace(
        dnd_enabled=True, dnd_start="22:00", dnd_end="07:30", timezone="UTC"
    )
    user = _account(
        created_at=datetime(2026, 1, 2, tzinfo=UTC),
        email_verified_at=datetime(2026, 1, 3, tzinfo=UTC),
        email_mfa_enabled_at=datetime(2026, 1, 4, tzinfo=UTC),
        preferences=preferences,
        totp_enrollments=["enrollment"],
        pending_email="next@example.com",
    )

    result = map_user_orm_to_dict(user)

    for name in (
        "group_id",
        "mfa_required",
        "mfa_default_method",
        "mfa_last_verified_at",
        "created_at",
        "email_verified_at",
        "email_mfa_enabled_at",
        "totp_enrollments",
        "pending_email",
    ):
        assert result[name] == getattr(user, name)
    assert result["preferences"] is preferences
    assert (result["dnd_start"], result["dnd_end"], result["timezone"]) == (
        "22:00",
        "07:30",
        "UTC",
    )


def test_account_without_relations_or_optional_attributes_gets_empty_answers() -> None:
    result = map_user_orm_to_dict(_account())

    assert result["created_at"] is None
    assert result["email_verified_at"] is None
    assert result["email_mfa_enabled_at"] is None
    assert result["preferences"] is None
    assert result["timezone"] is None
    assert result["totp_enrollments"] == []
    assert result["pending_email"] is None
    assert result["recovery_codes_left"] == 0
    assert result["dnd_enabled"] is False


def _populated_user() -> SimpleNamespace:
    created = datetime(2026, 1, 2, 3, 4, 5, tzinfo=UTC)
    verified = datetime(2026, 1, 3, 4, 5, 6, tzinfo=UTC)
    email_mfa = datetime(2026, 1, 4, 5, 6, 7, tzinfo=UTC)
    mfa_last = datetime(2026, 1, 5, 6, 7, 8, tzinfo=UTC)
    profile = SimpleNamespace(
        full_name="Ada Lovelace",
        avatar_url="/static/avatars/ada.png",
        cover_url="/static/covers/ada.png",
        about="Analytical engine notes",
        telegram="ada_handle",
        status="active",
        achievements="First published algorithm",
        department="Mathematics",
        position="Researcher",
    )
    education_path = SimpleNamespace(
        institute="Applied Sciences",
        course=3,
        education_level="bachelor",
        track="systems",
        program="computer-science",
        record_book_number="RB-2026-01",
    )
    preferences = SimpleNamespace(
        dnd_enabled=True,
        dnd_start="22:00",
        dnd_end="07:30",
        timezone="UTC",
    )
    return SimpleNamespace(
        id="user-1",
        email="ada@example.com",
        role="student",
        group_id="group-7",
        is_active=True,
        mfa_required=True,
        mfa_default_method="totp",
        mfa_last_verified_at=mfa_last,
        created_at=created,
        email_verified_at=verified,
        email_mfa_enabled_at=email_mfa,
        profile=profile,
        education_path=education_path,
        preferences=preferences,
        totp_enrollments=["enroll-a"],
        pending_email="next@example.com",
        recovery_codes=["rc-1", "rc-2", "rc-3"],
    )


def _minimal_user() -> SimpleNamespace:
    return SimpleNamespace(
        id="user-2",
        email="minimal@example.com",
        role="teacher",
        group_id=None,
        is_active=False,
        mfa_required=False,
        mfa_default_method=None,
        mfa_last_verified_at=None,
    )


def test_map_user_orm_to_dict_flattens_populated_relations() -> None:
    user = _populated_user()
    result = map_user_orm_to_dict(user)
    assert result == {
        "id": "user-1",
        "email": "ada@example.com",
        "role": "student",
        "group_id": "group-7",
        "is_active": True,
        "mfa_required": True,
        "mfa_default_method": "totp",
        "mfa_last_verified_at": user.mfa_last_verified_at,
        "created_at": user.created_at,
        "email_verified_at": user.email_verified_at,
        "email_mfa_enabled_at": user.email_mfa_enabled_at,
        "full_name": "Ada Lovelace",
        "avatar_url": "/static/avatars/ada.png",
        "cover_url": "/static/covers/ada.png",
        "about": "Analytical engine notes",
        "telegram": "ada_handle",
        "profile_status": "active",
        "achievements": "First published algorithm",
        "profile_department": "Mathematics",
        "position": "Researcher",
        "profile_detail": {
            "about": "Analytical engine notes",
            "telegram": "ada_handle",
            "status": "active",
            "achievements": "First published algorithm",
            "department": "Mathematics",
            "position": "Researcher",
        },
        "education_path": {
            "institute": "Applied Sciences",
            "course": 3,
            "education_level": "bachelor",
            "track": "systems",
            "program": "computer-science",
            "record_book_number": "RB-2026-01",
        },
        "institute": "Applied Sciences",
        "course": 3,
        "education_level": "bachelor",
        "track": "systems",
        "program": "computer-science",
        "record_book_number": "RB-2026-01",
        "preferences": user.preferences,
        "dnd_enabled": True,
        "dnd_start": "22:00",
        "dnd_end": "07:30",
        "timezone": "UTC",
        "totp_enrollments": ["enroll-a"],
        "pending_email": "next@example.com",
        "recovery_codes_left": 3,
    }


def test_map_user_orm_to_dict_defaults_missing_optional_attributes() -> None:
    result = map_user_orm_to_dict(_minimal_user())
    assert result == {
        "id": "user-2",
        "email": "minimal@example.com",
        "role": "teacher",
        "group_id": None,
        "is_active": False,
        "mfa_required": False,
        "mfa_default_method": None,
        "mfa_last_verified_at": None,
        "created_at": None,
        "email_verified_at": None,
        "email_mfa_enabled_at": None,
        "full_name": None,
        "avatar_url": None,
        "cover_url": None,
        "about": None,
        "telegram": None,
        "profile_status": None,
        "achievements": None,
        "profile_department": None,
        "position": None,
        "profile_detail": None,
        "education_path": None,
        "institute": None,
        "course": None,
        "education_level": None,
        "track": None,
        "program": None,
        "record_book_number": None,
        "preferences": None,
        "dnd_enabled": False,
        "dnd_start": None,
        "dnd_end": None,
        "timezone": None,
        "totp_enrollments": [],
        "pending_email": None,
        "recovery_codes_left": 0,
    }


def test_map_user_orm_to_public_dict_flattens_populated_relations() -> None:
    user = _populated_user()
    result = map_user_orm_to_public_dict(user)
    assert result == {
        "id": "user-1",
        "role": "student",
        "group_id": "group-7",
        "is_active": True,
        "full_name": "Ada Lovelace",
        "avatar_url": "/static/avatars/ada.png",
        "cover_url": "/static/covers/ada.png",
        "about": "Analytical engine notes",
        "profile_status": "active",
        "profile_department": "Mathematics",
        "position": "Researcher",
        "institute": "Applied Sciences",
        "course": 3,
    }


def test_map_user_orm_to_public_dict_defaults_missing_relations() -> None:
    result = map_user_orm_to_public_dict(_minimal_user())
    assert result == {
        "id": "user-2",
        "role": "teacher",
        "group_id": None,
        "is_active": False,
        "full_name": None,
        "avatar_url": None,
        "cover_url": None,
        "about": None,
        "profile_status": None,
        "profile_department": None,
        "position": None,
        "institute": None,
        "course": None,
    }


_ACCOUNT = {
    "id": 7,
    "role": "teacher",
    "group_id": 3,
    "is_active": True,
}
_PRIVATE_ACCOUNT = _ACCOUNT | {
    "email": "teacher@example.com",
    "mfa_required": True,
    "mfa_default_method": "totp",
    "mfa_last_verified_at": datetime(2026, 1, 2, tzinfo=UTC),
}
_PROFILE = {
    "full_name": "Anna Petrova",
    "avatar_url": "/static/avatar.png",
    "cover_url": "/static/cover.png",
    "about": "Lecturer",
    "telegram": "@anna",
    "status": "busy",
    "achievements": "olympiad",
    "department": "Mathematics",
    "position": "docent",
}
_EDUCATION = {
    "institute": "Informatics",
    "course": 2,
    "education_level": "bachelor",
    "track": "applied",
    "program": "Data",
    "record_book_number": "RB-5",
}
_PUBLIC_PROFILE_KEYS = {
    "full_name": "full_name",
    "avatar_url": "avatar_url",
    "cover_url": "cover_url",
    "about": "about",
    "profile_status": "status",
    "profile_department": "department",
    "position": "position",
}


def _full_user(preferences: SimpleNamespace) -> SimpleNamespace:
    return SimpleNamespace(
        **_PRIVATE_ACCOUNT,
        created_at=datetime(2025, 9, 1, tzinfo=UTC),
        email_verified_at=datetime(2025, 9, 2, tzinfo=UTC),
        email_mfa_enabled_at=datetime(2025, 9, 3, tzinfo=UTC),
        profile=SimpleNamespace(**_PROFILE),
        education_path=SimpleNamespace(**_EDUCATION),
        preferences=preferences,
        totp_enrollments=["enrollment"],
        pending_email="next@example.com",
        recovery_codes=["first", "second", "third"],
    )


def test_private_mapping_flattens_every_related_value() -> None:
    preferences = SimpleNamespace(
        dnd_enabled=True, dnd_start="22:00", dnd_end="07:00", timezone="Europe/Moscow"
    )
    flat_profile = {
        "full_name": "Anna Petrova",
        "avatar_url": "/static/avatar.png",
        "cover_url": "/static/cover.png",
        "about": "Lecturer",
        "telegram": "@anna",
        "profile_status": "busy",
        "achievements": "olympiad",
        "profile_department": "Mathematics",
        "position": "docent",
    }

    assert map_user_orm_to_dict(_full_user(preferences)) == {
        **_PRIVATE_ACCOUNT,
        **flat_profile,
        **_EDUCATION,
        "created_at": datetime(2025, 9, 1, tzinfo=UTC),
        "email_verified_at": datetime(2025, 9, 2, tzinfo=UTC),
        "email_mfa_enabled_at": datetime(2025, 9, 3, tzinfo=UTC),
        "profile_detail": {
            key: _PROFILE[key]
            for key in (
                "about",
                "telegram",
                "status",
                "achievements",
                "department",
                "position",
            )
        },
        "education_path": _EDUCATION,
        "preferences": preferences,
        "dnd_enabled": True,
        "dnd_start": "22:00",
        "dnd_end": "07:00",
        "timezone": "Europe/Moscow",
        "totp_enrollments": ["enrollment"],
        "pending_email": "next@example.com",
        "recovery_codes_left": 3,
    }


def test_private_mapping_of_an_account_without_related_records() -> None:
    profile_keys = (
        "full_name",
        "avatar_url",
        "cover_url",
        "about",
        "telegram",
        "profile_status",
        "achievements",
        "profile_department",
        "position",
    )

    assert map_user_orm_to_dict(SimpleNamespace(**_PRIVATE_ACCOUNT)) == {
        **_PRIVATE_ACCOUNT,
        **dict.fromkeys(profile_keys),
        **dict.fromkeys(_EDUCATION),
        "created_at": None,
        "email_verified_at": None,
        "email_mfa_enabled_at": None,
        "profile_detail": None,
        "education_path": None,
        "preferences": None,
        "dnd_enabled": False,
        "dnd_start": None,
        "dnd_end": None,
        "timezone": None,
        "totp_enrollments": [],
        "pending_email": None,
        "recovery_codes_left": 0,
    }


def test_private_mapping_of_related_records_that_lack_the_values() -> None:
    user = SimpleNamespace(
        **_PRIVATE_ACCOUNT,
        profile=SimpleNamespace(),
        education_path=SimpleNamespace(),
        preferences=SimpleNamespace(),
    )

    mapped = map_user_orm_to_dict(user)

    assert mapped["profile_detail"] == dict.fromkeys(
        ("about", "telegram", "status", "achievements", "department", "position")
    )
    assert mapped["education_path"] == dict.fromkeys(_EDUCATION)
    assert mapped["dnd_enabled"] is False
    assert [mapped[key] for key in ("dnd_start", "dnd_end", "timezone")] == [
        None,
        None,
        None,
    ]


def test_public_mapping_carries_only_the_public_values() -> None:
    preferences = SimpleNamespace(dnd_enabled=True)

    assert map_user_orm_to_public_dict(_full_user(preferences)) == {
        **_ACCOUNT,
        **{out: _PROFILE[source] for out, source in _PUBLIC_PROFILE_KEYS.items()},
        "institute": "Informatics",
        "course": 2,
    }


def test_public_mapping_of_an_account_without_related_records() -> None:
    assert map_user_orm_to_public_dict(SimpleNamespace(**_ACCOUNT)) == {
        **_ACCOUNT,
        **dict.fromkeys(_PUBLIC_PROFILE_KEYS),
        "institute": None,
        "course": None,
    }
