"""Conformance to the analytics protocol and user ID extraction."""

import uuid
from typing import Any

import pytest

from app.core.protocols import UserAnalyticsServiceProtocol, extract_user_id


def test_user_analytics_protocol_runtime_checkable_conformance() -> None:
    from app.services.user.analytics_service import UserAnalyticsService

    class CompleteAnalytics:
        async def get_attendance_stats(
            self,
            *,
            user_id: uuid.UUID | str,
            period_days: int,
            period_key: str | None = None,
            cache: Any | None = None,
            skip_cache: bool = False,
        ) -> dict[str, Any]:
            return {"kind": "attendance", "skip_cache": skip_cache}

        async def get_grade_stats(
            self,
            *,
            user_id: uuid.UUID | str,
            period_days: int,
            period_key: str | None = None,
            cache: Any | None = None,
            skip_cache: bool = False,
        ) -> dict[str, Any]:
            return {"kind": "grades", "skip_cache": skip_cache}

        async def get_participation_stats(
            self,
            *,
            user_id: uuid.UUID | str,
            period_days: int,
            period_key: str | None = None,
            cache: Any | None = None,
            skip_cache: bool = False,
        ) -> dict[str, Any]:
            return {"kind": "participation", "skip_cache": skip_cache}

    class IncompleteAnalytics:
        async def get_attendance_stats(
            self,
            *,
            user_id: uuid.UUID | str,
            period_days: int,
            period_key: str | None = None,
            cache: Any | None = None,
            skip_cache: bool = False,
        ) -> dict[str, Any]:
            return {}

        async def get_grade_stats(
            self,
            *,
            user_id: uuid.UUID | str,
            period_days: int,
            period_key: str | None = None,
            cache: Any | None = None,
            skip_cache: bool = False,
        ) -> dict[str, Any]:
            return {}

    assert issubclass(UserAnalyticsService, UserAnalyticsServiceProtocol)
    assert isinstance(UserAnalyticsService(db=object()), UserAnalyticsServiceProtocol)
    assert isinstance(CompleteAnalytics(), UserAnalyticsServiceProtocol)
    assert not isinstance(IncompleteAnalytics(), UserAnalyticsServiceProtocol)


def test_extract_user_id_accepts_uuid_formats_and_objects() -> None:
    expected = uuid.UUID("00000000-0000-0000-0000-0000000000ab")

    class UserWithId:
        def __init__(self, user_id: uuid.UUID) -> None:
            self.id = user_id

    assert extract_user_id(expected) is expected
    assert extract_user_id("00000000-0000-0000-0000-0000000000ab") == expected
    assert extract_user_id("00000000-0000-0000-0000-0000000000AB") == expected
    assert extract_user_id("{00000000-0000-0000-0000-0000000000ab}") == expected
    assert extract_user_id("000000000000000000000000000000ab") == expected
    assert extract_user_id(UserWithId(expected)) is expected


@pytest.mark.parametrize(
    ("raw_value", "expected_message"),
    [
        ("not-a-uuid", "extract_user_id: 'not-a-uuid' is not a valid UUID string"),
        ("", "extract_user_id: '' is not a valid UUID string"),
        ("caf\u00e9", "extract_user_id: 'caf\u00e9' is not a valid UUID string"),
    ],
)
def test_extract_user_id_rejects_invalid_strings(
    raw_value: str, expected_message: str
) -> None:
    with pytest.raises(ValueError) as exc_info:
        extract_user_id(raw_value)

    assert str(exc_info.value) == expected_message
    assert isinstance(exc_info.value.__cause__, ValueError)
