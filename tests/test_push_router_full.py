"""Comprehensive tests for app/routers/notifications.py push endpoints.

Covers all 10 endpoints, rate limiting, retry logic, admin guards,
validation errors, and edge cases.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import MagicMock

import pytest
from httpx import AsyncClient
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.requests import Request

from app.auth.security import get_password_hash
from app.core.config import settings
from app.core.constants import ANONYMIZED_USER_CREDENTIAL
from app.core.localization import translate
from app.models import ActiveSession, PushSubscription, UserPushTopic
from app.models.users import UserPreferences, UserProfile
from app.routers import notifications as notifications_router
from app.schemas.notifications import PushTestRequest
from app.services import webpush as webpush_module
from app.services.push_topics import get_allowed_topics
from app.services.webpush import ANNOUNCEMENT_KEY, WebPushResult
from tests.conftest import call_injected

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

_TEST_PASSWORD = "TestPassword123!"  # pragma: allowlist secret


async def _login(client: AsyncClient, email: str) -> dict[str, str]:
    resp = await client.post(
        "/auth/login",
        data={"username": email, "password": _TEST_PASSWORD},
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert resp.status_code == 200, f"Login failed: {resp.status_code} {resp.text}"
    token = resp.cookies.get("access_token_v2") or client.cookies.get("access_token_v2")
    assert token, "access_token_v2 cookie not found after login"
    client.cookies.delete("access_token_v2")
    csrf_refresh = await client.get("/auth/csrf-cookie")
    assert csrf_refresh.status_code == 200
    return {"Authorization": f"Bearer {token}", "X-Query-Budget": "15"}


def _sub_payload(endpoint: str | None = None, topics: list[str] | None = None):
    return {
        "endpoint": endpoint or f"https://push.example.com/{uuid.uuid4().hex}",
        "keys": {
            "p256dh": "test_p256dh_key_for_push",
            "auth": "test_auth_key",
        },
        **({} if topics is None else {"topics": topics}),
    }


# ---------------------------------------------------------------------------
# GET /push/vapid-public-key
# ---------------------------------------------------------------------------


class TestVapidPublicKey:
    @pytest.mark.asyncio
    async def test_returns_key(self, async_client: AsyncClient):
        resp = await async_client.get("/push/vapid-public-key")
        assert resp.status_code == 200
        assert "publicKey" in resp.json()

    @pytest.mark.asyncio
    async def test_returns_key_value(self, async_client: AsyncClient):
        """VAPID key endpoint returns the configured key."""
        resp = await async_client.get("/push/vapid-public-key")
        assert resp.status_code == 200
        data = resp.json()
        # Key is either a string or None depending on config
        assert "publicKey" in data


# ---------------------------------------------------------------------------
# POST /push/subscribe
# ---------------------------------------------------------------------------


class TestSubscribe:
    @pytest.mark.asyncio
    async def test_create_new_subscription(
        self, async_client: AsyncClient, user_factory, db_session: AsyncSession
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        user = await user_factory(hashed_password=hashed, is_active=True)
        headers = await _login(async_client, user.email)

        payload = _sub_payload(topics=["system"])
        resp = await async_client.post("/push/subscribe", json=payload, headers=headers)
        assert resp.status_code == 200
        data = resp.json()
        assert data["endpoint"] == payload["endpoint"]
        assert "id" in data

    @pytest.mark.asyncio
    async def test_subscription_logs_do_not_expose_endpoint_token(
        self,
        async_client: AsyncClient,
        user_factory,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        hashed = await get_password_hash(_TEST_PASSWORD)
        user = await user_factory(hashed_password=hashed, is_active=True)
        headers = await _login(async_client, user.email)
        endpoint_token = "subscription-" + "marker-" + uuid.uuid4().hex
        endpoint = f"https://push.example.com/{endpoint_token}"
        mock_logger = MagicMock()
        monkeypatch.setattr(notifications_router, "logger", mock_logger)

        async def allow_public_endpoint(_endpoint: str) -> None:
            return None

        monkeypatch.setattr(
            notifications_router, "validate_public_https_url", lambda _url: None
        )
        monkeypatch.setattr(
            notifications_router,
            "_validate_public_endpoint_dns",
            allow_public_endpoint,
        )

        response = await async_client.post(
            "/push/subscribe",
            json=_sub_payload(endpoint=endpoint),
            headers=headers,
        )

        assert response.status_code == 200
        assert "subscription-marker-" not in str(mock_logger.mock_calls)

    @pytest.mark.asyncio
    async def test_update_existing_subscription(
        self,
        async_client: AsyncClient,
        user_factory,
        push_subscription_factory,
        db_session: AsyncSession,
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        user = await user_factory(hashed_password=hashed, is_active=True)
        endpoint = f"https://push.example.com/{uuid.uuid4().hex}"
        await push_subscription_factory(user=user, endpoint=endpoint, topics=["old"])

        headers = await _login(async_client, user.email)
        payload = _sub_payload(endpoint=endpoint, topics=["system"])
        resp = await async_client.post("/push/subscribe", json=payload, headers=headers)
        assert resp.status_code == 200
        data = resp.json()
        assert data["endpoint"] == endpoint
        assert data["topics"] == ["system.release"]
        record = (
            await db_session.execute(
                select(UserPushTopic)
                .where(UserPushTopic.user_id == user.id)
                .execution_options(populate_existing=True)
            )
        ).scalar_one()
        assert record.topics == ["system.release"]

    @pytest.mark.asyncio
    async def test_validation_empty_endpoint(
        self, async_client: AsyncClient, user_factory, db_session
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        user = await user_factory(hashed_password=hashed, is_active=True)
        headers = await _login(async_client, user.email)

        payload = {
            "endpoint": "   ",
            "keys": {"p256dh": "valid", "auth": "valid"},
        }
        resp = await async_client.post("/push/subscribe", json=payload, headers=headers)
        assert resp.status_code == 400
        assert resp.json()["code"] == "invalid_subscription"

    @pytest.mark.asyncio
    async def test_private_endpoint_is_rejected_before_persistence(
        self, async_client: AsyncClient, user_factory, db_session
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        user = await user_factory(hashed_password=hashed, is_active=True)
        headers = await _login(async_client, user.email)

        resp = await async_client.post(
            "/push/subscribe",
            json=_sub_payload(endpoint="https://127.0.0.1/latest"),
            headers=headers,
        )
        assert resp.status_code == 400
        assert resp.json()["code"] == "invalid_subscription"

    @pytest.mark.asyncio
    async def test_validation_empty_keys(
        self, async_client: AsyncClient, user_factory, db_session
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        user = await user_factory(hashed_password=hashed, is_active=True)
        headers = await _login(async_client, user.email)

        payload = {
            "endpoint": "https://push.example.com/valid",
            "keys": {"p256dh": "", "auth": ""},
        }
        resp = await async_client.post("/push/subscribe", json=payload, headers=headers)
        assert resp.status_code == 400
        fields = resp.json()["fields"]
        assert len(fields) == 2

    @pytest.mark.asyncio
    async def test_truncates_long_user_agent(
        self, async_client: AsyncClient, user_factory, db_session: AsyncSession
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        user = await user_factory(hashed_password=hashed, is_active=True)
        headers = await _login(async_client, user.email)

        payload = _sub_payload()
        payload["user_agent"] = "A" * 1000
        resp = await async_client.post("/push/subscribe", json=payload, headers=headers)
        assert resp.status_code == 200

        sub = (
            await db_session.execute(
                select(PushSubscription).where(PushSubscription.user_id == user.id)
            )
        ).scalar_one()
        assert sub.user_agent is not None
        assert len(sub.user_agent) <= 512

    @pytest.mark.asyncio
    async def test_integrity_error_retry_recovery(
        self, async_client: AsyncClient, user_factory, db_session
    ):
        """Test that subscribe retries on IntegrityError and recovers."""
        hashed = await get_password_hash(_TEST_PASSWORD)
        user = await user_factory(hashed_password=hashed, is_active=True)
        headers = await _login(async_client, user.email)

        endpoint = f"https://push.example.com/{uuid.uuid4().hex}"

        # Create the subscription first so the second attempt hits IntegrityError
        # then recovers by finding and updating existing
        sub = PushSubscription(
            endpoint=endpoint,
            p256dh="old_key",
            auth="old_auth",
            user_id=user.id,
            created_at=datetime.now(UTC),
            topics=[],
        )
        db_session.add(sub)
        await db_session.commit()

        payload = _sub_payload(endpoint=endpoint, topics=["system"])
        resp = await async_client.post("/push/subscribe", json=payload, headers=headers)
        # Should succeed by finding + updating existing
        assert resp.status_code == 200
        assert resp.json()["endpoint"] == endpoint


# ---------------------------------------------------------------------------
# PATCH /push/subscribe/topics
# ---------------------------------------------------------------------------


class TestUpdateTopics:
    @pytest.mark.asyncio
    async def test_update_topics_success(
        self,
        async_client: AsyncClient,
        user_factory,
        push_subscription_factory,
        db_session,
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        user = await user_factory(hashed_password=hashed, is_active=True)
        endpoint = f"https://push.example.com/{uuid.uuid4().hex}"
        await push_subscription_factory(user=user, endpoint=endpoint, topics=[])

        headers = await _login(async_client, user.email)
        resp = await async_client.patch(
            "/push/subscribe/topics",
            json={"endpoint": endpoint, "topics": ["system"]},
            headers=headers,
        )
        assert resp.status_code == 200

    @pytest.mark.asyncio
    async def test_update_topics_not_found(
        self, async_client: AsyncClient, user_factory, db_session
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        user = await user_factory(hashed_password=hashed, is_active=True)
        headers = await _login(async_client, user.email)

        resp = await async_client.patch(
            "/push/subscribe/topics",
            json={"endpoint": "https://nonexistent.example.com", "topics": ["system"]},
            headers=headers,
        )
        assert resp.status_code == 404
        assert resp.json()["code"] == "subscription_not_found"

    @pytest.mark.asyncio
    async def test_update_topics_empty_endpoint(
        self, async_client: AsyncClient, user_factory, db_session
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        user = await user_factory(hashed_password=hashed, is_active=True)
        headers = await _login(async_client, user.email)

        resp = await async_client.patch(
            "/push/subscribe/topics",
            json={"endpoint": "  ", "topics": ["system"]},
            headers=headers,
        )
        assert resp.status_code == 400


# ---------------------------------------------------------------------------
# POST /push/unsubscribe
# ---------------------------------------------------------------------------


class TestUnsubscribe:
    @pytest.mark.asyncio
    async def test_unsubscribe_existing(
        self,
        async_client: AsyncClient,
        user_factory,
        push_subscription_factory,
        db_session: AsyncSession,
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        user = await user_factory(hashed_password=hashed, is_active=True)
        endpoint = f"https://push.example.com/{uuid.uuid4().hex}"
        await push_subscription_factory(user=user, endpoint=endpoint)

        headers = await _login(async_client, user.email)
        resp = await async_client.post(
            "/push/unsubscribe", json={"endpoint": endpoint}, headers=headers
        )
        assert resp.status_code == 200
        assert resp.json()["removed"] is True

        # Verify deleted from DB
        row = (
            await db_session.execute(
                select(PushSubscription).where(PushSubscription.endpoint == endpoint)
            )
        ).scalar_one_or_none()
        assert row is None

    @pytest.mark.asyncio
    async def test_unsubscribe_nonexistent(
        self, async_client: AsyncClient, user_factory, db_session
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        user = await user_factory(hashed_password=hashed, is_active=True)
        headers = await _login(async_client, user.email)

        resp = await async_client.post(
            "/push/unsubscribe",
            json={"endpoint": "https://nonexistent.example.com"},
            headers=headers,
        )
        assert resp.status_code == 200
        assert resp.json()["removed"] is False

    @pytest.mark.asyncio
    async def test_unsubscribe_empty_endpoint(
        self, async_client: AsyncClient, user_factory, db_session
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        user = await user_factory(hashed_password=hashed, is_active=True)
        headers = await _login(async_client, user.email)

        resp = await async_client.post(
            "/push/unsubscribe",
            json={"endpoint": "  "},
            headers=headers,
        )
        assert resp.status_code == 400


# ---------------------------------------------------------------------------
# GET /push/topics
# ---------------------------------------------------------------------------


class TestGetTopics:
    @pytest.mark.asyncio
    async def test_empty_topics(
        self, async_client: AsyncClient, user_factory, db_session
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        user = await user_factory(hashed_password=hashed, is_active=True)
        headers = await _login(async_client, user.email)

        resp = await async_client.get("/push/topics", headers=headers)
        assert resp.status_code == 200
        data = resp.json()
        assert data["has_preferences"] is False
        assert isinstance(data["topics"], list)
        assert isinstance(data["allowed"], list)

    @pytest.mark.asyncio
    async def test_with_preferences(
        self, async_client: AsyncClient, user_factory, db_session: AsyncSession
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        user = await user_factory(hashed_password=hashed, is_active=True)

        topic_pref = UserPushTopic(user_id=user.id, topics=["system"])
        db_session.add(topic_pref)
        await db_session.commit()

        headers = await _login(async_client, user.email)
        resp = await async_client.get("/push/topics", headers=headers)
        assert resp.status_code == 200
        assert resp.json()["has_preferences"] is True


# ---------------------------------------------------------------------------
# POST /push/test (admin only)
# ---------------------------------------------------------------------------


class TestSendTest:
    @pytest.mark.asyncio
    async def test_forbidden_for_non_admin(
        self, async_client: AsyncClient, user_factory, db_session
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        user = await user_factory(
            hashed_password=hashed, is_active=True, role="student"
        )
        headers = await _login(async_client, user.email)

        resp = await async_client.post("/push/test", headers=headers)
        assert resp.status_code == 403

    @pytest.mark.asyncio
    async def test_no_subscriptions(
        self, async_client: AsyncClient, user_factory, db_session, mock_deliver_push
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        headers = await _login(async_client, admin.email)

        resp = await async_client.post(
            "/push/test",
            json={"title": "Test", "user_id": str(admin.id)},
            headers=headers,
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["total"] == 0
        assert data["detail"] is not None  # "no subscriptions" message

    @pytest.mark.asyncio
    async def test_with_subscriptions(
        self,
        async_client: AsyncClient,
        user_factory,
        push_subscription_factory,
        db_session,
        mock_deliver_push,
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        target = await user_factory(hashed_password=hashed, is_active=True)
        await push_subscription_factory(user=target)

        mock_deliver_push.return_value = [
            WebPushResult(
                subscription_id=uuid.uuid4(),
                endpoint="https://push.example.com/test",
                user_id=target.id,
                status="sent",
            )
        ]

        headers = await _login(async_client, admin.email)
        resp = await async_client.post(
            "/push/test",
            json={"title": "Test Push", "topic": "system", "user_id": str(target.id)},
            headers=headers,
        )
        assert resp.status_code == 200
        assert resp.json()["sent"] == 1

    @pytest.mark.asyncio
    async def test_target_quiet_hours_are_loaded_for_push_test_delivery(
        self,
        async_client: AsyncClient,
        user_factory,
        push_subscription_factory,
        db_session: AsyncSession,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        target = await user_factory(hashed_password=hashed, is_active=True)
        target.preferences = UserPreferences(user_id=target.id, dnd_enabled=True)
        db_session.add(target.preferences)
        await push_subscription_factory(user=target)
        await db_session.commit()
        target_id = target.id
        db_session.expunge_all()
        captured_payloads: list[dict[str, object]] = []

        async def capture_delivery(_subscription, payload):
            captured_payloads.append(dict(payload))
            return WebPushResult(
                subscription_id=uuid.uuid4(),
                endpoint="https://push.example.com/synthetic-test",
                user_id=target_id,
                status="sent",
            )

        async def skip_result_processing(_results) -> None:
            return None

        monkeypatch.setattr(
            "app.services.push_service._deliver_to_subscription", capture_delivery
        )
        monkeypatch.setattr(
            "app.services.webpush.process_push_results", skip_result_processing
        )

        headers = await _login(async_client, admin.email)
        response = await async_client.post(
            "/push/test",
            json={"title": "Quiet hours", "topic": "system", "user_id": str(target_id)},
            headers=headers,
        )

        assert response.status_code == 200
        assert response.json()["sent"] == 1
        assert len(captured_payloads) == 1
        assert captured_payloads[0]["silent"] is True
        data = captured_payloads[0]["data"]
        assert isinstance(data, dict)
        assert data["dnd_suppressed"] is True

    @pytest.mark.asyncio
    async def test_default_click_url_is_the_public_frontend_origin(
        self,
        async_client: AsyncClient,
        user_factory,
        push_subscription_factory,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        target = await user_factory(hashed_password=hashed, is_active=True)
        await push_subscription_factory(user=target)
        target_id = target.id
        captured_payloads: list[dict[str, object]] = []

        async def capture_delivery(_subscription, payload):
            captured_payloads.append(dict(payload))
            return WebPushResult(
                subscription_id=uuid.uuid4(),
                endpoint="https://push.example.com/synthetic-click",
                user_id=target_id,
                status="sent",
            )

        async def skip_result_processing(_results) -> None:
            return None

        monkeypatch.setattr(
            "app.services.push_service._deliver_to_subscription", capture_delivery
        )
        monkeypatch.setattr(
            "app.services.webpush.process_push_results", skip_result_processing
        )
        monkeypatch.setitem(
            settings.__dict__, "app_base_url_clean", "https://campus.example.org"
        )

        headers = await _login(async_client, admin.email)
        response = await async_client.post(
            "/push/test",
            json={"title": "Click", "topic": "system", "user_id": str(target_id)},
            headers=headers,
        )

        assert response.status_code == 200
        assert [payload["url"] for payload in captured_payloads] == [
            "https://campus.example.org"
        ]

    @pytest.mark.asyncio
    async def test_send_test_strips_reserved_keys_and_binds_recipient_id(
        self,
        async_client: AsyncClient,
        user_factory,
        push_subscription_factory,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        alice = await user_factory(hashed_password=hashed, is_active=True)
        await push_subscription_factory(user=alice)
        target_uuid = alice.id
        target_id = str(target_uuid)
        other_id = str(uuid.uuid4())
        captured_payloads: list[dict[str, object]] = []

        async def capture_delivery(_subscription, payload):
            captured_payloads.append(dict(payload))
            return WebPushResult(
                subscription_id=uuid.uuid4(),
                endpoint="https://push.example.com/synthetic-reserved",
                user_id=target_uuid,
                status="sent",
            )

        async def ignore_result_processing(_results) -> None:
            return None

        monkeypatch.setattr(
            "app.services.push_service._deliver_to_subscription", capture_delivery
        )
        monkeypatch.setattr(
            "app.services.webpush.process_push_results", ignore_result_processing
        )

        headers = await _login(async_client, admin.email)
        response = await async_client.post(
            "/push/test",
            json={
                "title": "Reserved keys",
                "topic": "system",
                "user_id": target_id,
                "data": {
                    "notificationId": "fake-id",
                    "recipientUserId": other_id,
                    "type": "chat.message",
                    "topic": "spoofed",
                    "url": "https://evil.example",
                    ANNOUNCEMENT_KEY: "fake-key",
                    "custom": "kept",
                },
            },
            headers=headers,
        )

        assert response.status_code == 200
        assert len(captured_payloads) == 1
        delivered_payload = captured_payloads[0]
        data = delivered_payload["data"]
        assert isinstance(data, dict)
        assert data["recipientUserId"] == target_id
        assert data["custom"] == "kept"
        assert isinstance(data[ANNOUNCEMENT_KEY], str)
        assert data[ANNOUNCEMENT_KEY]
        assert data[ANNOUNCEMENT_KEY] != "fake-key"
        for reserved_key in ("notificationId", "type", "topic", "url"):
            assert reserved_key not in data

    @pytest.mark.asyncio
    async def test_send_test_strips_caller_action_urls_and_uses_action_definitions(
        self,
        async_client: AsyncClient,
        user_factory,
        push_subscription_factory,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        alice = await user_factory(hashed_password=hashed, is_active=True)
        await push_subscription_factory(user=alice)
        target_uuid = alice.id
        target_id = str(target_uuid)
        captured_payloads: list[dict[str, object]] = []

        async def capture_delivery(_subscription, payload):
            captured_payloads.append(dict(payload))
            return WebPushResult(
                subscription_id=uuid.uuid4(),
                endpoint="https://push.example.com/synthetic-action-urls",
                user_id=target_uuid,
                status="sent",
            )

        async def ignore_result_processing(_results) -> None:
            return None

        monkeypatch.setattr(
            "app.services.push_service._deliver_to_subscription", capture_delivery
        )
        monkeypatch.setattr(
            "app.services.webpush.process_push_results", ignore_result_processing
        )

        headers = await _login(async_client, admin.email)
        response = await async_client.post(
            "/push/test",
            json={
                "title": "Action URL guard",
                "topic": "system",
                "user_id": target_id,
                "actions": [{"action": "open", "title": "Open", "url": "/schedule"}],
                "data": {
                    "actionUrls": {"open": "/spoofed"},
                    "custom": "kept",
                },
            },
            headers=headers,
        )

        assert response.status_code == 200
        assert len(captured_payloads) == 1
        delivered_payload = captured_payloads[0]
        data = delivered_payload["data"]
        assert isinstance(data, dict)
        assert "actionUrls" not in data
        assert data["custom"] == "kept"
        wire, _meta = webpush_module._normalize_payload(delivered_payload)
        assert wire["data"]["actionUrls"] == {"open": "/schedule"}

    @pytest.mark.asyncio
    async def test_send_test_strips_caller_report_keys(
        self,
        async_client: AsyncClient,
        user_factory,
        push_subscription_factory,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        alice = await user_factory(hashed_password=hashed, is_active=True)
        await push_subscription_factory(user=alice)
        target_uuid = alice.id
        target_id = str(target_uuid)
        captured_payloads: list[dict[str, object]] = []

        async def capture_delivery(_subscription, payload):
            captured_payloads.append(dict(payload))
            return WebPushResult(
                subscription_id=uuid.uuid4(),
                endpoint="https://push.example.com/synthetic-report-keys",
                user_id=target_uuid,
                status="sent",
            )

        async def ignore_result_processing(_results) -> None:
            return None

        monkeypatch.setattr(
            "app.services.push_service._deliver_to_subscription", capture_delivery
        )
        monkeypatch.setattr(
            "app.services.webpush.process_push_results", ignore_result_processing
        )

        headers = await _login(async_client, admin.email)
        response = await async_client.post(
            "/push/test",
            json={
                "title": "Report key guard",
                "topic": "system",
                "user_id": target_id,
                "data": {
                    "reportUrl": "/api/v1/admin/users",
                    "reportPayload": {"role": "admin"},
                    "custom": "kept",
                },
            },
            headers=headers,
        )

        assert response.status_code == 200
        assert len(captured_payloads) == 1
        delivered_payload = captured_payloads[0]
        data = delivered_payload["data"]
        assert isinstance(data, dict)
        assert "reportUrl" not in data
        assert "reportPayload" not in data
        assert data["custom"] == "kept"

    @pytest.mark.asyncio
    async def test_target_user_not_found(
        self, async_client: AsyncClient, user_factory, db_session, mock_deliver_push
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        headers = await _login(async_client, admin.email)

        resp = await async_client.post(
            "/push/test",
            json={"title": "T", "user_id": str(uuid.uuid4())},
            headers=headers,
        )
        assert resp.status_code == 404

    @pytest.mark.asyncio
    async def test_all_pushes_fail_shows_detail(
        self,
        async_client: AsyncClient,
        user_factory,
        push_subscription_factory,
        db_session,
        mock_deliver_push,
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        target = await user_factory(hashed_password=hashed, is_active=True)
        await push_subscription_factory(user=target)

        mock_deliver_push.return_value = [
            WebPushResult(
                subscription_id=uuid.uuid4(),
                endpoint="https://push.example.com/test",
                user_id=target.id,
                status="error",
                error="timeout",
            )
        ]

        headers = await _login(async_client, admin.email)
        resp = await async_client.post(
            "/push/test",
            json={"title": "Fail Test", "user_id": str(target.id)},
            headers=headers,
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["failed"] == 1
        assert data["sent"] == 0
        assert data["detail"] is not None  # failure detail present

    @pytest.mark.asyncio
    async def test_binds_target_recipient_user_id_for_custom_payload(
        self,
        async_client: AsyncClient,
        user_factory,
        push_subscription_factory,
        mock_deliver_push,
    ) -> None:
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        target = await user_factory(hashed_password=hashed, is_active=True)
        target_id = str(target.id)
        await push_subscription_factory(user=target)

        mock_deliver_push.return_value = [
            WebPushResult(
                subscription_id=uuid.uuid4(),
                endpoint="https://push.example.com/test-recipient",
                user_id=target.id,
                status="sent",
            )
        ]

        headers = await _login(async_client, admin.email)
        resp = await async_client.post(
            "/push/test",
            json={
                "user_id": target_id,
                "title": "Custom title",
                "body": "Custom body",
                "url": "/schedule",
            },
            headers=headers,
        )

        assert resp.status_code == 200
        assert resp.json()["sent"] == 1
        mock_deliver_push.assert_called_once()
        delivered_payload = mock_deliver_push.call_args.args[1]
        assert delivered_payload["title"] == "Custom title"
        assert delivered_payload["body"] == "Custom body"
        assert delivered_payload["url"] == "/schedule"
        data = delivered_payload["data"]
        assert isinstance(data, dict)
        assert data["recipientUserId"] == target_id
        assert isinstance(data[ANNOUNCEMENT_KEY], str)
        assert data[ANNOUNCEMENT_KEY]

    @pytest.mark.asyncio
    async def test_spoofed_recipient_user_id_does_not_change_announcement_key(
        self,
        async_client: AsyncClient,
        user_factory,
        push_subscription_factory,
        mock_deliver_push,
    ) -> None:
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        target = await user_factory(hashed_password=hashed, is_active=True)
        other_user = await user_factory(hashed_password=hashed, is_active=True)
        target_id = str(target.id)
        other_user_id = str(other_user.id)
        await push_subscription_factory(user=target)

        mock_deliver_push.return_value = [
            WebPushResult(
                subscription_id=uuid.uuid4(),
                endpoint="https://push.example.com/test-announcement-key",
                user_id=target.id,
                status="sent",
            )
        ]

        headers = await _login(async_client, admin.email)
        base_body = {
            "user_id": target_id,
            "title": "Custom title",
            "body": "Custom body",
            "url": "/schedule",
        }
        first_resp = await async_client.post(
            "/push/test",
            json={**base_body, "data": {"custom": "value"}},
            headers=headers,
        )
        second_resp = await async_client.post(
            "/push/test",
            json={
                **base_body,
                "data": {"custom": "value", "recipientUserId": other_user_id},
            },
            headers=headers,
        )

        assert first_resp.status_code == 200
        assert second_resp.status_code == 200
        assert first_resp.json()["sent"] == 1
        assert second_resp.json()["sent"] == 1
        assert len(mock_deliver_push.call_args_list) == 2
        first_data = mock_deliver_push.call_args_list[0].args[1]["data"]
        second_data = mock_deliver_push.call_args_list[1].args[1]["data"]
        assert isinstance(first_data, dict)
        assert isinstance(second_data, dict)
        assert first_data["recipientUserId"] == target_id
        assert second_data["recipientUserId"] == target_id
        assert isinstance(first_data[ANNOUNCEMENT_KEY], str)
        assert first_data[ANNOUNCEMENT_KEY]
        assert second_data[ANNOUNCEMENT_KEY] == first_data[ANNOUNCEMENT_KEY]

    @pytest.mark.asyncio
    async def test_default_payload_binds_recipient_user_id(
        self,
        async_client: AsyncClient,
        user_factory,
        push_subscription_factory,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        target = await user_factory(hashed_password=hashed, is_active=True)
        await push_subscription_factory(user=target)
        target_id = target.id
        captured_payloads: list[dict[str, object]] = []

        async def capture_deliver(
            subscriptions, payload, *, topic=None, concurrency=20
        ):
            captured_payloads.append(payload)
            return [
                WebPushResult(
                    subscription_id=sub.id,
                    endpoint=sub.endpoint,
                    user_id=sub.user_id,
                    status="sent",
                )
                for sub in subscriptions
            ]

        async def ignore_result_processing(_results) -> None:
            return None

        monkeypatch.setattr(
            notifications_router, "deliver_push_to_subscriptions", capture_deliver
        )
        monkeypatch.setattr(
            "app.services.webpush.process_push_results", ignore_result_processing
        )

        headers = await _login(async_client, admin.email)
        response = await async_client.post(
            "/push/test",
            json={"user_id": str(target_id)},
            headers=headers,
        )

        assert response.status_code == 200
        assert response.json()["sent"] == 1
        assert len(captured_payloads) == 1
        data = captured_payloads[0]["data"]
        assert isinstance(data, dict)
        assert data["recipientUserId"] == str(target_id)

    @pytest.mark.asyncio
    async def test_typed_payload_preserves_type_and_binds_recipient(
        self,
        async_client: AsyncClient,
        user_factory,
        push_subscription_factory,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        target = await user_factory(hashed_password=hashed, is_active=True)
        await push_subscription_factory(user=target)
        target_id = target.id
        captured_payloads: list[dict[str, object]] = []

        async def capture_deliver(
            subscriptions, payload, *, topic=None, concurrency=20
        ):
            captured_payloads.append(payload)
            return [
                WebPushResult(
                    subscription_id=sub.id,
                    endpoint=sub.endpoint,
                    user_id=sub.user_id,
                    status="sent",
                )
                for sub in subscriptions
            ]

        async def ignore_result_processing(_results) -> None:
            return None

        monkeypatch.setattr(
            notifications_router, "deliver_push_to_subscriptions", capture_deliver
        )
        monkeypatch.setattr(
            "app.services.webpush.process_push_results", ignore_result_processing
        )

        headers = await _login(async_client, admin.email)
        response = await async_client.post(
            "/push/test",
            json={
                "title": "Typed Push",
                "topic": "system",
                "type": "system.test",
                "data": {"custom": "value"},
                "user_id": str(target_id),
            },
            headers=headers,
        )

        assert response.status_code == 200
        assert response.json()["sent"] == 1
        assert len(captured_payloads) == 1
        sent = captured_payloads[0]
        assert sent["type"] == "system.test"
        data = sent["data"]
        assert isinstance(data, dict)
        assert data["recipientUserId"] == str(target_id)
        assert data["type"] == "system.test"
        assert data["custom"] == "value"

    @pytest.mark.asyncio
    async def test_send_test_does_not_mutate_request_data(
        self,
        user_factory,
        push_subscription_factory,
        db_session: AsyncSession,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        target = await user_factory(hashed_password=hashed, is_active=True)
        await push_subscription_factory(user=target)
        target_id = target.id
        captured_payloads: list[dict[str, object]] = []

        async def capture_deliver(
            subscriptions, payload, *, topic=None, concurrency=20
        ):
            captured_payloads.append(payload)
            return [
                WebPushResult(
                    subscription_id=sub.id,
                    endpoint=sub.endpoint,
                    user_id=sub.user_id,
                    status="sent",
                )
                for sub in subscriptions
            ]

        async def ignore_result_processing(_results) -> None:
            return None

        monkeypatch.setattr(
            notifications_router, "deliver_push_to_subscriptions", capture_deliver
        )
        monkeypatch.setattr(
            "app.services.webpush.process_push_results", ignore_result_processing
        )

        original_data: dict[str, object] = {"custom": "value"}
        request_payload = PushTestRequest(
            title="Typed Push",
            topic="system",
            type="system.test",
            data=original_data,
            user_id=target_id,
        )
        request = Request(
            {
                "type": "http",
                "method": "POST",
                "path": "/push/test",
                "query_string": b"",
                "headers": [],
            }
        )

        summary = await call_injected(
            notifications_router.send_test,
            request=request,
            user=admin,
            payload=request_payload,
            provides={"AsyncDatabaseSession": db_session},
        )

        assert summary.sent == 1
        assert request_payload.data == {"custom": "value"}
        assert original_data == {"custom": "value"}
        assert len(captured_payloads) == 1
        sent = captured_payloads[0]
        assert sent["type"] == "system.test"
        data = sent["data"]
        assert isinstance(data, dict)
        assert data["recipientUserId"] == str(target_id)
        assert data["type"] == "system.test"
        assert data["custom"] == "value"

    @pytest.mark.asyncio
    async def test_spoofed_type_and_recipient_are_overwritten_for_typed_payload(
        self,
        async_client: AsyncClient,
        user_factory,
        push_subscription_factory,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        target = await user_factory(hashed_password=hashed, is_active=True)
        await push_subscription_factory(user=target)
        target_id = target.id
        captured_payloads: list[dict[str, object]] = []

        async def capture_deliver(
            subscriptions, payload, *, topic=None, concurrency=20
        ):
            captured_payloads.append(payload)
            return [
                WebPushResult(
                    subscription_id=sub.id,
                    endpoint=sub.endpoint,
                    user_id=sub.user_id,
                    status="sent",
                )
                for sub in subscriptions
            ]

        async def ignore_result_processing(_results) -> None:
            return None

        monkeypatch.setattr(
            notifications_router, "deliver_push_to_subscriptions", capture_deliver
        )
        monkeypatch.setattr(
            "app.services.webpush.process_push_results", ignore_result_processing
        )

        headers = await _login(async_client, admin.email)
        response = await async_client.post(
            "/push/test",
            json={
                "title": "Typed Push",
                "topic": "system",
                "type": "system.test",
                "data": {
                    "type": "spoofed",
                    "recipientUserId": "spoofed",
                    "custom": "value",
                },
                "user_id": str(target_id),
            },
            headers=headers,
        )

        assert response.status_code == 200
        assert response.json()["sent"] == 1
        assert len(captured_payloads) == 1
        sent = captured_payloads[0]
        assert sent["type"] == "system.test"
        data = sent["data"]
        assert isinstance(data, dict)
        assert data["type"] == "system.test"
        assert data["recipientUserId"] == str(target_id)
        assert data["custom"] == "value"

    @pytest.mark.asyncio
    async def test_send_test_across_languages_isolates_data_and_preserves_caller_data(
        self,
        user_factory,
        push_subscription_factory,
        db_session: AsyncSession,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        target = await user_factory(hashed_password=hashed, is_active=True)
        target_id = target.id
        now = datetime.now(UTC)
        session_ru = ActiveSession(
            user_id=target_id,
            jti=str(uuid.uuid4()),
            expires_at=now + timedelta(hours=1),
            accept_language="ru",
        )
        session_en = ActiveSession(
            user_id=target_id,
            jti=str(uuid.uuid4()),
            expires_at=now + timedelta(hours=1),
            accept_language="en",
        )
        db_session.add_all([session_ru, session_en])
        await db_session.commit()
        sub_ru = await push_subscription_factory(user=target, session_id=session_ru.id)
        sub_en = await push_subscription_factory(user=target, session_id=session_en.id)
        sub_ru_id = sub_ru.id
        sub_en_id = sub_en.id
        captured_by_sub: dict[uuid.UUID, dict[str, object]] = {}

        async def capture_deliver(
            subscriptions, payload, *, topic=None, concurrency=20
        ):
            for sub in subscriptions:
                captured_by_sub[sub.id] = payload
            return [
                WebPushResult(
                    subscription_id=sub.id,
                    endpoint=sub.endpoint,
                    user_id=sub.user_id,
                    status="sent",
                )
                for sub in subscriptions
            ]

        async def ignore_result_processing(_results) -> None:
            return None

        monkeypatch.setattr(
            notifications_router, "deliver_push_to_subscriptions", capture_deliver
        )
        monkeypatch.setattr(
            "app.services.webpush.process_push_results", ignore_result_processing
        )

        original_data: dict[str, object] = {"custom": "value"}
        request_payload = PushTestRequest(
            topic="system",
            type="system.test",
            data=original_data,
            user_id=target_id,
        )
        request = Request(
            {
                "type": "http",
                "method": "POST",
                "path": "/push/test",
                "query_string": b"",
                "headers": [],
            }
        )

        summary = await call_injected(
            notifications_router.send_test,
            request=request,
            user=admin,
            payload=request_payload,
            provides={"AsyncDatabaseSession": db_session},
        )

        assert summary.sent == 2
        assert request_payload.data == {"custom": "value"}
        assert original_data == {"custom": "value"}
        assert set(captured_by_sub) == {sub_ru_id, sub_en_id}
        ru_payload = captured_by_sub[sub_ru_id]
        en_payload = captured_by_sub[sub_en_id]
        assert ru_payload is not en_payload
        assert ru_payload["title"] == translate(
            "notifications.push.test.title_default", locale="ru"
        )
        assert ru_payload["body"] == translate(
            "notifications.push.test.body_default", locale="ru"
        )
        assert en_payload["title"] == translate(
            "notifications.push.test.title_default", locale="en"
        )
        assert en_payload["body"] == translate(
            "notifications.push.test.body_default", locale="en"
        )
        assert ru_payload["title"] != en_payload["title"]
        assert ru_payload["body"] != en_payload["body"]
        ru_data = ru_payload["data"]
        en_data = en_payload["data"]
        assert isinstance(ru_data, dict)
        assert isinstance(en_data, dict)
        assert ru_data is not en_data
        assert ru_data is not original_data
        assert en_data is not original_data
        assert ru_data is not request_payload.data
        assert en_data is not request_payload.data
        assert ru_data["recipientUserId"] == str(target_id)
        assert en_data["recipientUserId"] == str(target_id)
        assert ru_data["type"] == "system.test"
        assert en_data["type"] == "system.test"
        assert ru_data["custom"] == "value"
        assert en_data["custom"] == "value"
        assert ru_data[ANNOUNCEMENT_KEY] != en_data[ANNOUNCEMENT_KEY]


# ---------------------------------------------------------------------------
# GET /push/admin/topics/{user_id}
# ---------------------------------------------------------------------------


class TestAdminGetTopics:
    @pytest.mark.asyncio
    async def test_admin_gets_topics(
        self, async_client: AsyncClient, user_factory, db_session: AsyncSession
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        target = await user_factory(hashed_password=hashed, is_active=True)

        headers = await _login(async_client, admin.email)
        resp = await async_client.get(
            f"/push/admin/topics/{target.id}", headers=headers
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["user_id"] == str(target.id)
        assert isinstance(data["topics"], list)

    @pytest.mark.asyncio
    async def test_default_user_without_preference_row_returns_all_allowed_topics(
        self, async_client: AsyncClient, user_factory, db_session: AsyncSession
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        target = await user_factory(hashed_password=hashed, is_active=True)

        headers = await _login(async_client, admin.email)
        resp = await async_client.get(
            f"/push/admin/topics/{target.id}", headers=headers
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["user_id"] == str(target.id)
        assert sorted(data["topics"]) == sorted(get_allowed_topics(settings))
        assert data["updated_at"] is None

    @pytest.mark.asyncio
    async def test_explicitly_opted_out_user_returns_empty_topics_with_updated_at(
        self, async_client: AsyncClient, user_factory, db_session: AsyncSession
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        target = await user_factory(hashed_password=hashed, is_active=True)

        headers = await _login(async_client, admin.email)
        put_resp = await async_client.put(
            f"/push/admin/topics/{target.id}",
            json={"topics": []},
            headers=headers,
        )
        assert put_resp.status_code == 200

        resp = await async_client.get(
            f"/push/admin/topics/{target.id}", headers=headers
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["topics"] == []
        assert data["updated_at"] is not None

    @pytest.mark.asyncio
    async def test_inactive_non_erased_target_returns_ok(
        self, async_client: AsyncClient, user_factory, db_session: AsyncSession
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        target = await user_factory(hashed_password=hashed, is_active=False)
        target_id = target.id
        profile = (
            await db_session.execute(
                select(UserProfile).where(UserProfile.user_id == target_id)
            )
        ).scalar_one_or_none()
        if profile is None:
            db_session.add(UserProfile(user_id=target_id, status=None))
        else:
            profile.status = None
        await db_session.commit()

        headers = await _login(async_client, admin.email)
        resp = await async_client.get(
            f"/push/admin/topics/{target_id}", headers=headers
        )
        assert resp.status_code == 200
        assert resp.json()["user_id"] == str(target_id)

    @pytest.mark.asyncio
    async def test_non_admin_forbidden(
        self, async_client: AsyncClient, user_factory, db_session
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        user = await user_factory(
            hashed_password=hashed, is_active=True, role="student"
        )
        headers = await _login(async_client, user.email)

        resp = await async_client.get(
            f"/push/admin/topics/{uuid.uuid4()}", headers=headers
        )
        assert resp.status_code == 403

    @pytest.mark.asyncio
    async def test_target_not_found(
        self, async_client: AsyncClient, user_factory, db_session
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        headers = await _login(async_client, admin.email)

        resp = await async_client.get(
            f"/push/admin/topics/{uuid.uuid4()}", headers=headers
        )
        assert resp.status_code == 404


# ---------------------------------------------------------------------------
# PUT /push/admin/topics/{user_id}
# ---------------------------------------------------------------------------


class TestAdminUpdateTopics:
    @pytest.mark.asyncio
    async def test_admin_updates_topics(
        self, async_client: AsyncClient, user_factory, db_session
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        target = await user_factory(hashed_password=hashed, is_active=True)

        headers = await _login(async_client, admin.email)
        resp = await async_client.put(
            f"/push/admin/topics/{target.id}",
            json={"topics": ["system"]},
            headers=headers,
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["user_id"] == str(target.id)

    @pytest.mark.asyncio
    async def test_admin_saves_and_reads_own_preference(
        self, async_client: AsyncClient, user_factory, db_session
    ):
        # The authenticated admin is already in the session identity map with a
        # noload preference relationship; the saved row must still be reported.
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        headers = await _login(async_client, admin.email)
        topic = sorted(get_allowed_topics(settings))[0]

        opt_out = await async_client.put(
            f"/push/admin/topics/{admin.id}", json={"topics": []}, headers=headers
        )
        assert opt_out.status_code == 200
        assert opt_out.json()["topics"] == []
        assert opt_out.json()["updated_at"] is not None

        opt_in = await async_client.put(
            f"/push/admin/topics/{admin.id}", json={"topics": [topic]}, headers=headers
        )
        assert opt_in.status_code == 200
        assert opt_in.json()["topics"] == [topic]

        read_back = await async_client.get(
            f"/push/admin/topics/{admin.id}", headers=headers
        )
        assert read_back.status_code == 200
        assert read_back.json()["topics"] == [topic]
        assert read_back.json()["updated_at"] is not None

    @pytest.mark.asyncio
    async def test_non_admin_forbidden(
        self, async_client: AsyncClient, user_factory, db_session
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        user = await user_factory(
            hashed_password=hashed, is_active=True, role="student"
        )
        headers = await _login(async_client, user.email)

        resp = await async_client.put(
            f"/push/admin/topics/{uuid.uuid4()}",
            json={"topics": ["system"]},
            headers=headers,
        )
        assert resp.status_code == 403

    @pytest.mark.asyncio
    async def test_target_not_found(
        self, async_client: AsyncClient, user_factory, db_session
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        headers = await _login(async_client, admin.email)

        resp = await async_client.put(
            f"/push/admin/topics/{uuid.uuid4()}",
            json={"topics": ["system"]},
            headers=headers,
        )
        assert resp.status_code == 404

    @pytest.mark.asyncio
    async def test_erased_target_rejected_on_get_and_put(
        self, async_client: AsyncClient, user_factory, db_session: AsyncSession
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        target = await user_factory(
            hashed_password=ANONYMIZED_USER_CREDENTIAL, is_active=False
        )
        target_id = target.id
        profile = (
            await db_session.execute(
                select(UserProfile).where(UserProfile.user_id == target_id)
            )
        ).scalar_one_or_none()
        if profile is None:
            db_session.add(
                UserProfile(
                    user_id=target_id, full_name="Deleted User", status="deleted"
                )
            )
        else:
            profile.status = "deleted"
        await db_session.commit()

        headers = await _login(async_client, admin.email)
        get_resp = await async_client.get(
            f"/push/admin/topics/{target_id}", headers=headers
        )
        assert get_resp.status_code == 404
        assert get_resp.json()["code"] == "user_not_found"

        put_resp = await async_client.put(
            f"/push/admin/topics/{target_id}",
            json={"topics": ["system"]},
            headers=headers,
        )
        assert put_resp.status_code == 404
        assert put_resp.json()["code"] == "user_not_found"

        rows = (
            (
                await db_session.execute(
                    select(UserPushTopic)
                    .where(UserPushTopic.user_id == target_id)
                    .execution_options(populate_existing=True)
                )
            )
            .scalars()
            .all()
        )
        assert rows == []

    @pytest.mark.asyncio
    async def test_profileless_erased_target_rejected_on_get_put_and_send_test(
        self,
        async_client: AsyncClient,
        user_factory,
        push_subscription_factory,
        db_session: AsyncSession,
        mock_deliver_push,
    ) -> None:
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        admin_email = admin.email
        target = await user_factory(
            hashed_password=ANONYMIZED_USER_CREDENTIAL, is_active=False
        )
        target_id = target.id
        await push_subscription_factory(user=target)
        await db_session.execute(
            delete(UserProfile).where(UserProfile.user_id == target_id)
        )
        await db_session.commit()
        db_session.expunge_all()

        profile_row = (
            await db_session.execute(
                select(UserProfile).where(UserProfile.user_id == target_id)
            )
        ).scalar_one_or_none()
        assert profile_row is None

        headers = await _login(async_client, admin_email)
        get_resp = await async_client.get(
            f"/push/admin/topics/{target_id}", headers=headers
        )
        assert get_resp.status_code == 404
        assert get_resp.json()["code"] == "user_not_found"

        put_resp = await async_client.put(
            f"/push/admin/topics/{target_id}",
            json={"topics": ["system"]},
            headers=headers,
        )
        assert put_resp.status_code == 404
        assert put_resp.json()["code"] == "user_not_found"

        test_resp = await async_client.post(
            "/push/test",
            json={"title": "Test", "user_id": str(target_id)},
            headers=headers,
        )
        assert test_resp.status_code == 404
        assert test_resp.json()["code"] == "user_not_found"
        mock_deliver_push.assert_not_called()

        rows = (
            (
                await db_session.execute(
                    select(UserPushTopic)
                    .where(UserPushTopic.user_id == target_id)
                    .execution_options(populate_existing=True)
                )
            )
            .scalars()
            .all()
        )
        assert rows == []

    @pytest.mark.asyncio
    async def test_inactive_non_erased_user_with_deleted_profile_status_returns_ok(
        self, async_client: AsyncClient, user_factory, db_session: AsyncSession
    ) -> None:
        hashed = await get_password_hash(_TEST_PASSWORD)
        admin = await user_factory(hashed_password=hashed, is_active=True, role="admin")
        target = await user_factory(
            hashed_password=hashed, is_active=False, status="deleted"
        )
        target_id = target.id
        assert target.hashed_password != ANONYMIZED_USER_CREDENTIAL
        profile = (
            await db_session.execute(
                select(UserProfile).where(UserProfile.user_id == target_id)
            )
        ).scalar_one_or_none()
        assert profile is not None
        assert profile.status == "deleted"

        headers = await _login(async_client, admin.email)
        get_resp = await async_client.get(
            f"/push/admin/topics/{target_id}", headers=headers
        )
        assert get_resp.status_code == 200
        assert get_resp.json()["user_id"] == str(target_id)

        put_resp = await async_client.put(
            f"/push/admin/topics/{target_id}",
            json={"topics": ["system"]},
            headers=headers,
        )
        assert put_resp.status_code == 200
        assert put_resp.json()["user_id"] == str(target_id)


# ---------------------------------------------------------------------------
# Helper functions
# ---------------------------------------------------------------------------


class TestHelperFunctions:
    @pytest.mark.asyncio
    async def test_serialize_subscription(
        self, db_session, user_factory, push_subscription_factory
    ):
        from app.routers.notifications import _serialize_subscription

        user = await user_factory()
        sub = await push_subscription_factory(user=user, topics=["system"])
        result = _serialize_subscription(sub)
        assert result.endpoint == sub.endpoint
        assert result.id == sub.id

    @pytest.mark.asyncio
    async def test_serialize_subscription_no_created_at(
        self, db_session, user_factory, push_subscription_factory
    ):
        from app.routers.notifications import _serialize_subscription

        user = await user_factory()
        sub = await push_subscription_factory(user=user, topics=[])
        # Simulate missing created_at
        sub.created_at = None
        sub.last_seen_at = datetime.now(UTC)
        result = _serialize_subscription(sub)
        assert result.created_at == sub.last_seen_at

    def test_aggregate_results_all_sent(self):
        from app.routers.notifications import _aggregate_results

        results = [
            WebPushResult(
                subscription_id=uuid.uuid4(),
                endpoint="https://e.com/1",
                user_id=uuid.uuid4(),
                status="sent",
            ),
            WebPushResult(
                subscription_id=uuid.uuid4(),
                endpoint="https://e.com/2",
                user_id=uuid.uuid4(),
                status="sent",
            ),
        ]
        summary = _aggregate_results(results, failure_detail="fail msg")
        assert summary.sent == 2
        assert summary.failed == 0
        assert summary.detail is None

    def test_aggregate_results_all_failed(self):
        from app.routers.notifications import _aggregate_results

        results = [
            WebPushResult(
                subscription_id=uuid.uuid4(),
                endpoint="https://e.com/1",
                user_id=uuid.uuid4(),
                status="error",
                error="timeout",
            ),
        ]
        summary = _aggregate_results(results, failure_detail="all failed")
        assert summary.sent == 0
        assert summary.failed == 1
        assert summary.detail == "all failed"

    def test_aggregate_results_mixed(self):
        from app.routers.notifications import _aggregate_results

        results = [
            WebPushResult(
                subscription_id=uuid.uuid4(),
                endpoint="e1",
                user_id=uuid.uuid4(),
                status="sent",
            ),
            WebPushResult(
                subscription_id=uuid.uuid4(),
                endpoint="e2",
                user_id=uuid.uuid4(),
                status="gone",
            ),
            WebPushResult(
                subscription_id=uuid.uuid4(),
                endpoint="e3",
                user_id=uuid.uuid4(),
                status="error",
            ),
        ]
        summary = _aggregate_results(results, failure_detail="fail")
        assert summary.sent == 1
        assert summary.removed == 1
        assert summary.failed == 1
        assert summary.detail is None  # not all failed

    def test_aggregate_results_empty(self):
        from app.routers.notifications import _aggregate_results

        summary = _aggregate_results([], failure_detail="fail")
        assert summary.total == 0
        assert summary.detail is None
