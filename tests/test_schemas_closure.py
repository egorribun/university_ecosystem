"""Focused closure tests for schema validators and model flattening."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from app.models import User
from app.models.enums import UserRole
from app.schemas import schemas
from app.schemas.schedule import ScheduleCreate, ScheduleOut, ScheduleUpdate

USER_ID = uuid.UUID("019c1468-f495-7980-9ad0-d8f31705df79")
NOW = datetime(2026, 7, 23, 9, 0, tzinfo=UTC)


def _orm_user() -> SimpleNamespace:
    return SimpleNamespace(
        id=USER_ID,
        email="user@example.com",
        role=UserRole.STUDENT,
        group_id=None,
        is_active=True,
        mfa_required=False,
        mfa_default_method=None,
        mfa_last_verified_at=None,
        created_at=NOW,
        profile=None,
        education_path=None,
        preferences=None,
        totp_enrollments=[],
        mfa_challenges=[],
        pending_email=None,
        recovery_codes=[],
    )


def test_orm_model_from_orm_and_preference_validator_edges() -> None:
    group = schemas.GroupOut.from_orm(
        SimpleNamespace(id=USER_ID, name="Group", course=None, faculty=None)
    )
    assert group.id == USER_ID

    assert schemas.UserPreferencesBase(dnd_enabled=False).dnd_enabled is False
    with pytest.raises(ValidationError, match="times"):
        schemas.UserPreferencesBase(dnd_enabled=True)
    assert schemas.UserPreferencesBase(timezone=None).timezone is None
    assert schemas.UserPreferencesBase(timezone=" ").timezone is None
    assert (
        schemas.UserPreferencesBase(timezone="Europe/Berlin").timezone
        == "Europe/Berlin"
    )
    with pytest.raises(ValidationError, match="timezone"):
        schemas.UserPreferencesBase(timezone="Invalid/Zone")


def test_user_out_flattens_dict_and_orm_inputs() -> None:
    from_dict = schemas.UserOut.model_validate(
        {
            "id": USER_ID,
            "email": "dict@example.com",
            "is_active": True,
            "dnd_enabled": None,
        }
    )
    assert from_dict.dnd_enabled is False

    from_orm = schemas.UserOut.model_validate(_orm_user())
    assert from_orm.id == USER_ID
    assert from_orm.email == "user@example.com"


def test_user_out_preserves_email_verification_timestamp_from_orm() -> None:
    orm_user = _orm_user()
    orm_user.email_verified_at = NOW

    profile = schemas.UserOut.model_validate(orm_user)

    assert profile.email_verified_at == NOW


def test_user_out_preserves_email_mfa_timestamp_for_private_user_only() -> None:
    enabled_user = User(
        id=USER_ID,
        email="enabled@example.com",
        role=UserRole.STUDENT,
        is_active=True,
        mfa_required=True,
        mfa_default_method="email_otp",
        email_mfa_enabled_at=NOW,
    )
    enabled = schemas.UserOut.model_validate(enabled_user)
    assert enabled.email_mfa_enabled_at == NOW

    disabled_user = User(
        id=USER_ID,
        email="disabled@example.com",
        role=UserRole.STUDENT,
        is_active=True,
        mfa_required=False,
        email_mfa_enabled_at=None,
    )
    disabled = schemas.UserOut.model_validate(disabled_user)
    assert disabled.email_mfa_enabled_at is None

    public = schemas.UserPublicOut.model_validate(enabled_user)
    assert "email_mfa_enabled_at" not in public.model_dump()


def test_public_user_flattens_dict_and_orm_inputs() -> None:
    from_dict = schemas.UserPublicOut.model_validate({"id": USER_ID, "is_active": True})
    assert from_dict.id == USER_ID

    orm_user = _orm_user()
    from_orm = schemas.UserPublicOut.model_validate(orm_user)
    assert from_orm.id == USER_ID
    assert from_orm.role is UserRole.STUDENT


def test_story_expiration_validators_cover_create_and_update() -> None:
    valid = schemas.StoryCreate(
        title="Story",
        short_text="Text",
        published_at=NOW,
        expires_at=NOW + timedelta(hours=1),
    )
    assert valid.expires_at > valid.published_at
    with pytest.raises(ValidationError):
        schemas.StoryCreate(
            title="Story",
            short_text="Text",
            published_at=NOW,
            expires_at=NOW,
        )

    assert schemas.StoryUpdate().model_fields_set == set()
    assert schemas.StoryUpdate(published_at=NOW).published_at == NOW
    assert schemas.StoryUpdate(expires_at=NOW).expires_at == NOW
    assert schemas.StoryUpdate(published_at=None, expires_at=NOW).expires_at == NOW
    assert (
        schemas.StoryUpdate(
            published_at=NOW, expires_at=NOW + timedelta(hours=1)
        ).expires_at
        > NOW
    )
    with pytest.raises(ValidationError):
        schemas.StoryUpdate(published_at=NOW, expires_at=NOW)


def test_event_time_validators_cover_success_and_missing_end() -> None:
    valid_create = schemas.EventCreate(
        title="Event",
        starts_at=NOW,
        ends_at=NOW + timedelta(hours=1),
    )
    assert valid_create.ends_at > valid_create.starts_at
    with pytest.raises(ValidationError):
        schemas.EventCreate(title="Event", starts_at=NOW, ends_at=NOW)

    assert schemas.EventUpdate().model_fields_set == set()
    with pytest.raises(ValidationError):
        schemas.EventUpdate(starts_at=NOW)
    with pytest.raises(ValidationError):
        schemas.EventUpdate(starts_at=NOW, ends_at=None)
    with pytest.raises(ValidationError):
        schemas.EventUpdate(starts_at=NOW, ends_at=NOW)
    valid_update = schemas.EventUpdate(starts_at=NOW, ends_at=NOW + timedelta(hours=1))
    assert valid_update.ends_at > valid_update.starts_at


def _lesson(**changes):
    start = datetime(2026, 3, 2, 9, 0, tzinfo=UTC)
    values = {
        "group_id": uuid.UUID(int=1),
        "subject": "Physics",
        "weekday": "monday",
        "start_time": start,
        "end_time": start + timedelta(minutes=90),
    }
    return ScheduleCreate(**(values | changes))


@pytest.mark.parametrize(
    "changes",
    [
        {"subject": "s"},
        {"subject": "s" * 512},
        {"teacher": "", "room": "r" * 128, "lesson_type": "l" * 50},
        # Line breaks, leading spaces and non-ASCII text are stored as written.
        {
            "subject": "Математика 日本語\r\n Second",
            "teacher": "First\rSecond",
            "room": "First\n\tSecond",
        },
    ],
)
def test_lesson_text_is_accepted_up_to_its_limit(changes):
    lesson = _lesson(**changes)

    assert {name: getattr(lesson, name) for name in changes} == changes


@pytest.mark.parametrize(
    ("changes", "message"),
    [
        ({"subject": ""}, "subject must not be empty"),
        ({"subject": "s" * 513}, "subject must be at most 512 characters"),
        ({"teacher": "t" * 513}, "teacher must be at most 512 characters"),
        ({"room": "r" * 129}, "room must be at most 128 characters"),
        ({"lesson_type": "l" * 51}, "lesson_type must be at most 50 characters"),
        (
            {"weekday": "Monday"},
            "weekday must be one of ['friday', 'monday', 'saturday', "
            "'thursday', 'tuesday', 'wednesday']",
        ),
        ({"parity": "weekly"}, "parity must be one of ['both', 'even', 'odd']"),
        (
            {"end_time": datetime(2026, 3, 2, 9, 0, tzinfo=UTC)},
            "end_time must be strictly after start_time",
        ),
        (
            {"end_time": datetime(2026, 3, 2, 10, 0)},
            "start_time and end_time must both be timezone-aware or both be naive",
        ),
    ],
)
def test_a_refused_lesson_names_the_broken_rule(changes, message):
    with pytest.raises(ValidationError) as error:
        _lesson(**changes)

    assert [item["msg"] for item in error.value.errors()] == [f"Value error, {message}"]


WEEKDAY_ERROR = (
    "Value error, weekday must be one of "
    "['friday', 'monday', 'saturday', 'thursday', 'tuesday', 'wednesday']"
)


@pytest.mark.parametrize(
    "weekday",
    ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday"],
)
def test_schedule_create_accepts_monday_through_saturday(weekday: str) -> None:
    assert _lesson(weekday=weekday).weekday == weekday


def test_schedule_create_rejects_sunday() -> None:
    with pytest.raises(ValidationError) as error:
        _lesson(weekday="sunday")

    assert [item["msg"] for item in error.value.errors()] == [WEEKDAY_ERROR]


@pytest.mark.parametrize(
    "weekday",
    ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", None],
)
def test_schedule_update_accepts_monday_through_saturday_and_none(
    weekday: str | None,
) -> None:
    assert ScheduleUpdate(weekday=weekday).weekday == weekday


@pytest.mark.parametrize("weekday", ["sunday", "Monday"])
def test_schedule_update_rejects_invalid_weekday(weekday: str) -> None:
    with pytest.raises(ValidationError) as error:
        ScheduleUpdate(weekday=weekday)

    assert [item["msg"] for item in error.value.errors()] == [WEEKDAY_ERROR]


@pytest.mark.parametrize("schema", [ScheduleCreate, ScheduleUpdate])
def test_schedule_schemas_reject_non_string_weekday(
    schema: type[ScheduleCreate | ScheduleUpdate],
) -> None:
    with pytest.raises(ValidationError) as error:
        if schema is ScheduleCreate:
            _lesson(weekday=123)
        else:
            ScheduleUpdate(weekday=123)

    assert [item["type"] for item in error.value.errors()] == ["string_type"]


def test_a_stored_sunday_lesson_is_still_answered() -> None:
    # Only a write refuses Sunday: an answer built from an older row or from a
    # cached one must not fail the whole timetable.
    stored = _lesson().model_dump() | {"id": uuid.UUID(int=2), "weekday": "sunday"}

    assert ScheduleOut.model_validate(stored).weekday == "sunday"
