"""Web-push delivery, cleanup, and failure-mode runtime contracts."""

from __future__ import annotations

import uuid
from unittest.mock import MagicMock, patch

from pywebpush import WebPushException

from app.services import webpush


def test_normalize_actions_without_urls_in_both_input_shapes() -> None:
    action = {"action": "open", "title": "Open"}
    top_level, _ = webpush._normalize_payload({"actions": [action]})
    nested, _ = webpush._normalize_payload({"options": {"actions": [action]}})

    assert top_level["options"]["actions"] == [action]
    assert nested["options"]["actions"] == [action]
    assert "actionUrls" not in top_level["data"]
    assert "actionUrls" not in nested["data"]


def test_empty_webpush_error_message_is_not_misclassified_as_gone() -> None:
    class EmptyMessageWebPushError(WebPushException):
        def __str__(self) -> str:
            return ""

    subscription = MagicMock(
        id=uuid.uuid4(),
        endpoint="https://push.example.com/subscription",
        p256dh="key",
        auth="auth",
        user_id=None,
        user=None,
    )
    settings = MagicMock(
        VAPID_PRIVATE_KEY="private-key",  # pragma: allowlist secret
        WEBPUSH_SUBJECT="mailto:admin@example.com",
    )
    with (
        patch.object(webpush, "settings", settings),
        patch.object(webpush, "validate_public_https_url"),
        patch.object(
            webpush, "validate_and_resolve", return_value=[("93.184.216.34", 443)]
        ),
        patch.object(
            webpush,
            "webpush",
            side_effect=EmptyMessageWebPushError(""),
        ),
    ):
        result = webpush.send_web_push(subscription, {"title": "Hello"})

    assert result.status == "error"
    assert result.error is None
