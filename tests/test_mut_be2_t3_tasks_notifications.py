"""The reason a notification task gives when it has no usable tenant identity."""

from __future__ import annotations

import pytest

from app.tasks import notifications as notifications_tasks


@pytest.mark.parametrize(
    ("tenant_id", "error", "message"),
    [
        (None, RuntimeError, "Notification task requires a tenant identity"),
        ("not-a-uuid", ValueError, "Invalid notification task tenant identity"),
    ],
    ids=["missing", "malformed"],
)
def test_unusable_tenant_identity_is_rejected_with_its_reason(
    monkeypatch: pytest.MonkeyPatch,
    tenant_id: str | None,
    error: type[Exception],
    message: str,
) -> None:
    monkeypatch.setattr(notifications_tasks.settings, "mvp_tenant_id", None)

    with pytest.raises(error) as raised:
        notifications_tasks._resolve_notification_tenant(tenant_id)

    assert str(raised.value) == message
