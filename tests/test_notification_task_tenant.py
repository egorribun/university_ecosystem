from __future__ import annotations

import uuid

import pytest

from app.tasks import notifications as notifications_tasks


def test_resolve_notification_tenant_requires_identity_when_unconfigured(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(notifications_tasks.settings, "mvp_tenant_id", None)

    with pytest.raises(RuntimeError) as exc_info:
        notifications_tasks._resolve_notification_tenant(None)

    assert str(exc_info.value) == "Notification task requires a tenant identity"


def test_resolve_notification_tenant_rejects_malformed_uuid_with_exact_message(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(notifications_tasks.settings, "mvp_tenant_id", None)

    with pytest.raises(ValueError) as exc_info:
        notifications_tasks._resolve_notification_tenant("not-a-uuid")

    assert str(exc_info.value) == "Invalid notification task tenant identity"


def test_resolve_notification_tenant_rejects_mismatched_tenant_with_exact_message(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    configured = uuid.UUID("11111111-1111-4111-8111-111111111111")
    different = uuid.UUID("22222222-2222-4222-8222-222222222222")
    monkeypatch.setattr(notifications_tasks.settings, "mvp_tenant_id", configured)

    with pytest.raises(ValueError) as exc_info:
        notifications_tasks._resolve_notification_tenant(different)

    assert (
        str(exc_info.value)
        == "Notification task tenant differs from configured MVP tenant"
    )
