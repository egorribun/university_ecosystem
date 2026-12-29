"""Behaviour tests for ws-hub presence report schema bounds."""

from __future__ import annotations

import uuid

import pytest
from pydantic import ValidationError

from app.schemas.presence import HubPresenceChange, HubPresenceReport


def _change(index: int) -> HubPresenceChange:
    return HubPresenceChange(
        user_id=uuid.UUID(int=index + 1),
        session_ids=[f"session-{index}"],
        connected=True,
    )


def test_hub_presence_report_enforces_exact_500_change_limit() -> None:
    report = HubPresenceReport(changes=[_change(index) for index in range(500)])
    assert len(report.changes) == 500

    with pytest.raises(ValidationError) as exc_info:
        HubPresenceReport(changes=[_change(index) for index in range(501)])

    errors = exc_info.value.errors()
    assert len(errors) == 1
    assert errors[0]["type"] == "too_long"
    assert errors[0]["loc"] == ("changes",)
    assert errors[0]["ctx"]["max_length"] == 500


def test_hub_presence_models_reject_extra_fields() -> None:
    with pytest.raises(ValidationError) as change_exc:
        HubPresenceChange.model_validate(
            {
                "user_id": str(uuid.uuid4()),
                "session_ids": ["session-1"],
                "connected": True,
                "unexpected": "value",
            }
        )

    change_errors = change_exc.value.errors()
    assert len(change_errors) == 1
    assert change_errors[0]["type"] == "extra_forbidden"
    assert change_errors[0]["loc"] == ("unexpected",)

    with pytest.raises(ValidationError) as report_exc:
        HubPresenceReport.model_validate(
            {
                "changes": [],
                "unexpected": "value",
            }
        )

    report_errors = report_exc.value.errors()
    assert len(report_errors) == 1
    assert report_errors[0]["type"] == "extra_forbidden"
    assert report_errors[0]["loc"] == ("unexpected",)
