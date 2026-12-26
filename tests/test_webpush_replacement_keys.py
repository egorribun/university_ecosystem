"""What a device that was offline still receives from its push service.

A push service holds undelivered messages and keeps only the newest one for
each ``Topic`` header value (RFC 8030, section 5.4).
"""

from __future__ import annotations

import json
import re
import uuid
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.core.chat_notification_keys import (
    CHAT_MESSAGE_NOTIFICATION_TYPE,
    CHAT_REPLY_NOTIFICATION_TYPE,
    chat_notification_url,
)
from app.core.config import settings
from app.core.notification_contract import (
    build_notification_metadata,
    infer_notification_topic,
)
from app.routers import notifications
from app.schemas.notifications import NotifyBody, PushTestRequest
from app.services import webpush as webpush_module
from tests.conftest import call_injected


class OfflineDevice:
    """The push service's queue for one subscription of an offline device."""

    def __init__(self) -> None:
        self.user_id = uuid.uuid4()
        self.headers: list[str] = []
        self._held: dict[str, str] = {}
        self.subscription = MagicMock()
        self.subscription.id = uuid.uuid4()
        self.subscription.user_id = self.user_id
        self.subscription.endpoint = "https://push.example.test/synthetic"
        self.subscription.p256dh = uuid.uuid4().hex
        self.subscription.auth = uuid.uuid4().hex
        self.subscription.user = None

    def accept(self, **request: Any) -> None:
        header = request["headers"]["Topic"]
        self.headers.append(header)
        self._held[header] = json.loads(request["data"])["title"]

    def push(
        self,
        title: str,
        notification_type: str,
        url: str,
        notification_id: uuid.UUID | None = None,
    ) -> None:
        topic = infer_notification_topic(notification_type)
        result = webpush_module.send_web_push(
            self.subscription,
            {
                "title": title,
                "url": url,
                "type": notification_type,
                "topic": topic,
                "data": build_notification_metadata(
                    notification_id=notification_id or uuid.uuid4(),
                    topic=topic,
                    notification_type=notification_type,
                    url=url,
                    recipient_user_id=self.user_id,
                ),
            },
        )
        assert result.status == "sent"

    def reconnect(self) -> list[str]:
        return sorted(self._held.values())


@pytest.fixture
def device(monkeypatch: pytest.MonkeyPatch) -> OfflineDevice:
    offline = OfflineDevice()
    monkeypatch.setattr(webpush_module, "validate_public_https_url", lambda _url: None)
    monkeypatch.setattr(
        webpush_module, "validate_and_resolve", lambda _url: [("93.184.216.34", 443)]
    )
    monkeypatch.setattr(
        webpush_module, "_create_pinned_webpush_session", lambda *_args: MagicMock()
    )
    monkeypatch.setattr(webpush_module, "webpush", offline.accept)
    return offline


def test_messages_of_two_chats_both_arrive(device: OfflineDevice) -> None:
    for name in ("chat A", "chat B"):
        url = chat_notification_url(uuid.uuid4())
        device.push(name, CHAT_MESSAGE_NOTIFICATION_TYPE, url)

    assert device.reconnect() == ["chat A", "chat B"]


def test_ordinary_messages_of_one_chat_collapse_and_keep_replies(
    device: OfflineDevice,
) -> None:
    url = chat_notification_url(uuid.uuid4())
    device.push("first reply", CHAT_REPLY_NOTIFICATION_TYPE, url)
    device.push("second reply", CHAT_REPLY_NOTIFICATION_TYPE, url)
    device.push("older message", CHAT_MESSAGE_NOTIFICATION_TYPE, url)
    device.push("newest message", CHAT_MESSAGE_NOTIFICATION_TYPE, url)

    assert device.reconnect() == ["first reply", "newest message", "second reply"]


@pytest.mark.parametrize(
    ("notification_type", "url"),
    [
        ("news.new", "/news/1"),
        ("news.comment", "/news/1"),
        ("events.new", "/events/1"),
        ("schedule.changed", "/schedule"),
        ("schedule.reminder", "/schedule"),
        ("system.message", "/"),
    ],
)
def test_separate_notifications_of_one_kind_all_arrive(
    device: OfflineDevice, notification_type: str, url: str
) -> None:
    device.push("first", notification_type, url)
    device.push("second", notification_type, url)

    assert device.reconnect() == ["first", "second"]


def test_retry_of_one_notification_does_not_pile_up(device: OfflineDevice) -> None:
    notification_id = uuid.uuid4()
    for _attempt in range(2):
        device.push("once", "news.new", "/news/1", notification_id)

    assert device.reconnect() == ["once"]


def test_header_is_valid_and_hides_chat_and_recipient(
    device: OfflineDevice, monkeypatch: pytest.MonkeyPatch
) -> None:
    chat_id = uuid.uuid4()
    url = chat_notification_url(chat_id)
    device.push("one", CHAT_MESSAGE_NOTIFICATION_TYPE, url)
    first_recipient, device.user_id = device.user_id, uuid.uuid4()
    device.push("other recipient", CHAT_MESSAGE_NOTIFICATION_TYPE, url)
    device.user_id = first_recipient
    monkeypatch.setattr(settings, "secret_key", uuid.uuid4().hex)
    device.push("other server key", CHAT_MESSAGE_NOTIFICATION_TYPE, url)

    assert len(set(device.headers)) == 3
    for header in device.headers:
        assert re.fullmatch(r"[A-Za-z0-9_-]{1,32}", header)
        for identifier in (chat_id, first_recipient):
            assert identifier.hex[:8] not in header


def test_production_worker_without_the_jwt_key_file_still_sends(
    device: OfflineDevice, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Only the API process mounts the JWT signing key; workers send the pushes."""
    monkeypatch.setattr(settings, "environment", "production")
    monkeypatch.setattr(settings, "algorithm", "RS256")
    monkeypatch.setattr(settings, "jwt_signing_keys", None)
    monkeypatch.setattr(settings, "jwt_private_key_path", str(tmp_path / "absent.pem"))
    # Drop what an earlier test may have derived from a readable key.
    monkeypatch.setitem(settings.__dict__, "_jwt_registry_cache", {})
    monkeypatch.delitem(settings.__dict__, "SECRET_KEY", raising=False)

    device.push("from a worker", "news.new", "/news/1")

    assert device.reconnect() == ["from a worker"]


async def _announce(
    device: OfflineDevice, endpoint: str, announcement: dict[str, Any]
) -> None:
    """Run an admin push endpoint and hand what it sends to the device."""
    rows = MagicMock()
    rows.scalars.return_value.all.return_value = [device.subscription]
    empty = MagicMock()
    empty.scalars.return_value.all.return_value = []
    db = AsyncMock()
    db.get.return_value = MagicMock(id=device.user_id)
    db.execute.side_effect = [rows, empty]
    deliver = AsyncMock(return_value=[])
    request = MagicMock()
    request.client.host = "127.0.0.1"
    body: dict[str, Any] = (
        {"data": NotifyBody(**announcement)}
        if endpoint == "broadcast"
        else {"payload": PushTestRequest(**announcement)}
    )
    with (
        patch.object(notifications, "enforce_rate_limit", new=AsyncMock()),
        patch.object(notifications, "deliver_push_to_subscriptions", new=deliver),
    ):
        await call_injected(
            getattr(notifications, endpoint),
            request=request,
            user=MagicMock(id=uuid.uuid4()),
            provides={"AsyncDatabaseSession": db},
            **body,
        )
    sent = deliver.await_args_list[0].args[1]
    assert webpush_module.send_web_push(device.subscription, sent).status == "sent"


@pytest.mark.parametrize("endpoint", ["broadcast", "send_test"])
async def test_two_announcements_arrive_and_a_resend_replaces_itself(
    device: OfflineDevice, endpoint: str
) -> None:
    for title in ("first", "second", "first"):
        await _announce(device, endpoint, {"title": title, "topic": "system"})

    assert device.reconnect() == ["first", "second"]
    assert device.headers[0] == device.headers[2]
    for header in device.headers:
        assert re.fullmatch(r"_[A-Za-z0-9_-]{31}", header)


async def test_announcement_header_differs_between_recipients(
    device: OfflineDevice,
) -> None:
    await _announce(device, "broadcast", {"title": "one", "topic": "system"})
    device.user_id = device.subscription.user_id = uuid.uuid4()
    await _announce(device, "broadcast", {"title": "one", "topic": "system"})

    assert device.headers[0] != device.headers[1]
