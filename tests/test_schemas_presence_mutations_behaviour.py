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


@pytest.mark.parametrize(
    ("model_cls", "payload"),
    [
        (
            HubPresenceChange,
            {
                "user_id": str(uuid.UUID(int=1)),
                "session_ids": ["s"],
                "connected": True,
                "unexpected": "v",
            },
        ),
        (HubPresenceReport, {"changes": [], "unexpected": "v"}),
    ],
    ids=["change", "report"],
)
def test_hub_presence_models_reject_extra_fields(
    model_cls: type[HubPresenceChange | HubPresenceReport],
    payload: dict[str, object],
) -> None:
    with pytest.raises(ValidationError) as exc_info:
        model_cls.model_validate(payload)

    errors = exc_info.value.errors()
    assert len(errors) == 1
    assert errors[0]["type"] == "extra_forbidden"
    assert errors[0]["loc"] == ("unexpected",)
