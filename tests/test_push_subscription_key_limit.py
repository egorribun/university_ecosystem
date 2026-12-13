"""Push key limits match the varchar(200) columns instead of overflowing them."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from app.models.notifications import PushSubscription
from app.schemas.notifications import PushSubscriptionKeys


def test_schema_limit_equals_the_column_width() -> None:
    assert PushSubscription.__table__.c.p256dh.type.length == 200
    assert PushSubscription.__table__.c.auth.type.length == 200


@pytest.mark.parametrize("field", ["p256dh", "auth"])
def test_key_longer_than_the_column_is_rejected(field: str) -> None:
    payload = {"p256dh": "p" * 87, "auth": "a" * 22}
    payload[field] = "k" * 201

    with pytest.raises(ValidationError, match="maximum length"):
        PushSubscriptionKeys.model_validate(payload)


def test_key_at_the_column_width_is_accepted() -> None:
    keys = PushSubscriptionKeys.model_validate({"p256dh": "p" * 200, "auth": "a" * 200})

    assert (len(keys.p256dh), len(keys.auth)) == (200, 200)
