"""Ownership and canonical topic-preference contracts for push subscriptions.

ADR-041: ``UserPushTopic`` is the canonical per-user preference.  No record
means the default (all topics), an explicit ``[]`` record opts out of every
topic, and a list restricts delivery to those topics.  ``POST /push/subscribe``
binds a (possibly transferred) endpoint to the *caller's* preference; only a
non-empty topic list updates it.  A transfer never reads or alters the
previous owner's preference.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from typing import Any
from unittest.mock import patch

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.security import get_password_hash
from app.models import Notification, PushSubscription, UserPushTopic
from app.routers import notifications
from app.services.notifications import create_notifications_for_users
from app.services.push_topics import (
    filter_user_ids_by_topic,
    resolve_subscription_topics_for_user,
)

_TEST_PASSWORD = "TestPassword123!"  # pragma: allowlist secret
NEWS = "news.published"
EVENTS = "events.published"
SYSTEM = "system.release"


async def _login(client: AsyncClient, email: str) -> dict[str, str]:
    resp = await client.post(
        "/auth/login",
        data={"username": email, "password": _TEST_PASSWORD},
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert resp.status_code == 200, resp.text
    token = resp.cookies.get("access_token_v2") or client.cookies.get("access_token_v2")
    assert token
    client.cookies.delete("access_token_v2")
    csrf_refresh = await client.get("/auth/csrf-cookie")
    assert csrf_refresh.status_code == 200
    return {"Authorization": f"Bearer {token}", "X-Query-Budget": "15"}


def _payload(endpoint: str, **extra: Any) -> dict[str, Any]:
    return {
        "endpoint": endpoint,
        "keys": {"p256dh": "test_p256dh_key_for_push", "auth": "test_auth_key"},
        **extra,
    }


def _endpoint() -> str:
    return f"https://push.example.com/{uuid.uuid4().hex}"


async def _user(user_factory: Any) -> Any:
    hashed = await get_password_hash(_TEST_PASSWORD)
    return await user_factory(hashed_password=hashed, is_active=True)


async def _record(db: AsyncSession, user_id: uuid.UUID) -> list[str] | None:
    row = (
        await db.execute(
            select(UserPushTopic)
            .where(UserPushTopic.user_id == user_id)
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()
    return None if row is None else list(row.topics)


async def _subscription(db: AsyncSession, endpoint: str) -> PushSubscription:
    return (
        await db.execute(
            select(PushSubscription)
            .where(PushSubscription.endpoint == endpoint)
            .execution_options(populate_existing=True)
        )
    ).scalar_one()


async def _set_record(db: AsyncSession, user_id: uuid.UUID, topics: list[str]) -> None:
    db.add(UserPushTopic(user_id=user_id, topics=topics))
    await db.commit()


# ---------------------------------------------------------------------------
# Service: resolve_subscription_topics_for_user
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_resolve_omitted_without_record_returns_default_and_writes_nothing(
    db_session: AsyncSession, user_factory: Any
) -> None:
    user = await user_factory()

    topics = await resolve_subscription_topics_for_user(
        db_session, user_id=user.id, requested_topics=None
    )

    assert topics == []
    assert await _record(db_session, user.id) is None


@pytest.mark.asyncio
@pytest.mark.parametrize("requested", [None, []], ids=["omitted", "empty"])
async def test_resolve_follows_the_canonical_record_without_rewriting_it(
    db_session: AsyncSession, user_factory: Any, requested: list[str] | None
) -> None:
    user = await user_factory()
    await _set_record(db_session, user.id, [EVENTS, "unknown-topic"])

    topics = await resolve_subscription_topics_for_user(
        db_session, user_id=user.id, requested_topics=requested
    )

    assert topics == [EVENTS]
    assert await _record(db_session, user.id) == [EVENTS, "unknown-topic"]


@pytest.mark.asyncio
async def test_resolve_keeps_an_explicit_opt_out_record(
    db_session: AsyncSession, user_factory: Any
) -> None:
    user = await user_factory()
    await _set_record(db_session, user.id, [])

    topics = await resolve_subscription_topics_for_user(
        db_session, user_id=user.id, requested_topics=[]
    )

    assert topics == []
    assert await _record(db_session, user.id) == []


@pytest.mark.asyncio
async def test_resolve_explicit_list_updates_only_the_owner_and_mirrors_devices(
    db_session: AsyncSession, user_factory: Any, push_subscription_factory: Any
) -> None:
    owner = await user_factory()
    other = await user_factory()
    first = await push_subscription_factory(user=owner, topics=[SYSTEM])
    second = await push_subscription_factory(user=owner, topics=[])
    foreign = await push_subscription_factory(user=other, topics=[SYSTEM])
    await _set_record(db_session, other.id, [SYSTEM])

    topics = await resolve_subscription_topics_for_user(
        db_session, user_id=owner.id, requested_topics=[NEWS]
    )
    await db_session.commit()

    assert topics == [NEWS]
    assert await _record(db_session, owner.id) == [NEWS]
    assert (await _subscription(db_session, first.endpoint)).topics == [NEWS]
    assert (await _subscription(db_session, second.endpoint)).topics == [NEWS]
    assert (await _subscription(db_session, foreign.endpoint)).topics == [SYSTEM]
    assert await _record(db_session, other.id) == [SYSTEM]


# ---------------------------------------------------------------------------
# Router: endpoint transfer and preference preservation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("extra", [{}, {"topics": []}], ids=["omitted", "empty"])
async def test_transfer_binds_endpoint_to_the_new_owner_preferences(
    async_client: AsyncClient,
    db_session: AsyncSession,
    user_factory: Any,
    push_subscription_factory: Any,
    extra: dict[str, Any],
) -> None:
    previous = await _user(user_factory)
    caller = await _user(user_factory)
    endpoint = _endpoint()
    await push_subscription_factory(user=previous, endpoint=endpoint, topics=[NEWS])
    await _set_record(db_session, previous.id, [NEWS])
    await _set_record(db_session, caller.id, [EVENTS])

    headers = await _login(async_client, caller.email)
    resp = await async_client.post(
        "/push/subscribe", json=_payload(endpoint, **extra), headers=headers
    )

    assert resp.status_code == 200, resp.text
    assert resp.json()["topics"] == [EVENTS]
    row = await _subscription(db_session, endpoint)
    assert row.user_id == caller.id
    assert row.topics == [EVENTS]
    assert await _record(db_session, previous.id) == [NEWS]
    assert await _record(db_session, caller.id) == [EVENTS]


@pytest.mark.asyncio
async def test_transfer_to_owner_without_record_uses_the_default(
    async_client: AsyncClient,
    db_session: AsyncSession,
    user_factory: Any,
    push_subscription_factory: Any,
) -> None:
    previous = await _user(user_factory)
    caller = await _user(user_factory)
    endpoint = _endpoint()
    await push_subscription_factory(user=previous, endpoint=endpoint, topics=[NEWS])
    await _set_record(db_session, previous.id, [NEWS])

    headers = await _login(async_client, caller.email)
    resp = await async_client.post(
        "/push/subscribe", json=_payload(endpoint), headers=headers
    )

    assert resp.status_code == 200, resp.text
    assert resp.json()["topics"] == []
    assert (await _subscription(db_session, endpoint)).topics == []
    assert await _record(db_session, caller.id) is None
    assert await _record(db_session, previous.id) == [NEWS]
    topics = await async_client.get("/push/topics", headers=headers)
    assert topics.json()["has_preferences"] is False


@pytest.mark.asyncio
async def test_transfer_with_explicit_topics_leaves_previous_owner_untouched(
    async_client: AsyncClient,
    db_session: AsyncSession,
    user_factory: Any,
    push_subscription_factory: Any,
) -> None:
    previous = await _user(user_factory)
    caller = await _user(user_factory)
    moved = _endpoint()
    kept = _endpoint()
    await push_subscription_factory(
        user=previous, endpoint=moved, topics=[NEWS, EVENTS]
    )
    await push_subscription_factory(user=previous, endpoint=kept, topics=[NEWS, EVENTS])
    await _set_record(db_session, previous.id, [NEWS, EVENTS])

    headers = await _login(async_client, caller.email)
    resp = await async_client.post(
        "/push/subscribe", json=_payload(moved, topics=[SYSTEM]), headers=headers
    )

    assert resp.status_code == 200, resp.text
    assert await _record(db_session, caller.id) == [SYSTEM]
    assert await _record(db_session, previous.id) == [NEWS, EVENTS]
    assert (await _subscription(db_session, kept)).topics == [NEWS, EVENTS]
    assert (await _subscription(db_session, moved)).topics == [SYSTEM]


@pytest.mark.asyncio
async def test_new_endpoint_without_topics_copies_the_callers_preference(
    async_client: AsyncClient, db_session: AsyncSession, user_factory: Any
) -> None:
    caller = await _user(user_factory)
    await _set_record(db_session, caller.id, [SYSTEM])
    endpoint = _endpoint()

    headers = await _login(async_client, caller.email)
    resp = await async_client.post(
        "/push/subscribe", json=_payload(endpoint), headers=headers
    )

    assert resp.status_code == 200, resp.text
    assert (await _subscription(db_session, endpoint)).topics == [SYSTEM]
    assert await _record(db_session, caller.id) == [SYSTEM]


@pytest.mark.asyncio
@pytest.mark.parametrize("extra", [{}, {"topics": []}], ids=["omitted", "empty"])
async def test_resubscribe_preserves_an_explicit_opt_out(
    async_client: AsyncClient,
    db_session: AsyncSession,
    user_factory: Any,
    push_subscription_factory: Any,
    extra: dict[str, Any],
) -> None:
    caller = await _user(user_factory)
    endpoint = _endpoint()
    await push_subscription_factory(user=caller, endpoint=endpoint, topics=[])
    headers = await _login(async_client, caller.email)
    opt_out = await async_client.patch(
        "/push/subscribe/topics",
        json={"endpoint": endpoint, "topics": []},
        headers=headers,
    )
    assert opt_out.status_code == 200, opt_out.text

    resp = await async_client.post(
        "/push/subscribe", json=_payload(endpoint, **extra), headers=headers
    )

    assert resp.status_code == 200, resp.text
    assert await _record(db_session, caller.id) == []
    topics = await async_client.get("/push/topics", headers=headers)
    assert topics.json() | {"allowed": None, "updated_at": None} == {
        "allowed": None,
        "topics": [],
        "has_preferences": True,
        "updated_at": None,
        "device_fingerprints": [sha256(endpoint.encode()).hexdigest()[:12]],
    }
    assert (
        await filter_user_ids_by_topic(db_session, user_ids=[caller.id], topic=NEWS)
        == []
    )


@pytest.mark.asyncio
async def test_unsubscribing_the_last_device_keeps_the_preference(
    async_client: AsyncClient,
    db_session: AsyncSession,
    user_factory: Any,
    push_subscription_factory: Any,
) -> None:
    caller = await _user(user_factory)
    endpoint = _endpoint()
    await push_subscription_factory(user=caller, endpoint=endpoint, topics=[])
    await _set_record(db_session, caller.id, [])

    headers = await _login(async_client, caller.email)
    resp = await async_client.post(
        "/push/unsubscribe", json={"endpoint": endpoint}, headers=headers
    )

    assert resp.json() == {"ok": True, "removed": True}
    assert await _record(db_session, caller.id) == []


@pytest.mark.asyncio
async def test_explicit_topics_are_mirrored_to_every_owner_device(
    async_client: AsyncClient,
    db_session: AsyncSession,
    user_factory: Any,
    push_subscription_factory: Any,
) -> None:
    caller = await _user(user_factory)
    other_device = _endpoint()
    await push_subscription_factory(user=caller, endpoint=other_device, topics=[])
    endpoint = _endpoint()

    headers = await _login(async_client, caller.email)
    resp = await async_client.post(
        "/push/subscribe", json=_payload(endpoint, topics=[NEWS]), headers=headers
    )

    assert resp.status_code == 200, resp.text
    assert resp.json()["topics"] == [NEWS]
    assert await _record(db_session, caller.id) == [NEWS]
    assert (await _subscription(db_session, other_device)).topics == [NEWS]


@pytest.mark.asyncio
async def test_unknown_only_topics_are_treated_as_omitted(
    async_client: AsyncClient, db_session: AsyncSession, user_factory: Any
) -> None:
    caller = await _user(user_factory)
    await _set_record(db_session, caller.id, [EVENTS])
    endpoint = _endpoint()

    headers = await _login(async_client, caller.email)
    resp = await async_client.post(
        "/push/subscribe",
        json=_payload(endpoint, topics=["legacy-unknown"]),
        headers=headers,
    )

    assert resp.status_code == 200, resp.text
    assert await _record(db_session, caller.id) == [EVENTS]
    assert (await _subscription(db_session, endpoint)).topics == [EVENTS]


@pytest.mark.asyncio
async def test_get_topics_reports_when_the_preference_was_updated(
    async_client: AsyncClient, db_session: AsyncSession, user_factory: Any
) -> None:
    caller = await _user(user_factory)
    await _set_record(db_session, caller.id, [NEWS])

    headers = await _login(async_client, caller.email)
    resp = await async_client.get("/push/topics", headers=headers)

    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["topics"] == [NEWS]
    assert body["updated_at"] is not None


@pytest.mark.asyncio
async def test_get_topics_names_the_callers_registered_devices(
    async_client: AsyncClient, user_factory: Any, push_subscription_factory: Any
) -> None:
    caller = await _user(user_factory)
    other = await _user(user_factory)
    endpoints = [_endpoint(), _endpoint()]
    for endpoint in endpoints:
        await push_subscription_factory(user=caller, endpoint=endpoint)
    await push_subscription_factory(user=other, endpoint=_endpoint())

    headers = await _login(async_client, caller.email)
    resp = await async_client.get("/push/topics", headers=headers)

    assert resp.status_code == 200, resp.text
    # The browser finds itself by the same digest of its own endpoint.
    assert resp.json()["device_fingerprints"] == sorted(
        sha256(endpoint.encode()).hexdigest()[:12] for endpoint in endpoints
    )
    assert not any(endpoint in resp.text for endpoint in endpoints)
    # The service worker and the browser must not answer from a stored copy.
    assert resp.headers["cache-control"] == "private, no-store"


# ---------------------------------------------------------------------------
# Router: at most ten devices per account
# ---------------------------------------------------------------------------


def _day(number: int) -> datetime:
    return datetime(2026, 1, 1, tzinfo=UTC) + timedelta(days=number)


async def _endpoints(db: AsyncSession, user_id: uuid.UUID) -> set[str]:
    return set(
        await db.scalars(
            select(PushSubscription.endpoint).where(PushSubscription.user_id == user_id)
        )
    )


@pytest.mark.asyncio
async def test_an_eleventh_device_replaces_the_one_not_used_the_longest(
    async_client: AsyncClient,
    db_session: AsyncSession,
    user_factory: Any,
    push_subscription_factory: Any,
) -> None:
    user = await _user(user_factory)
    other = await _user(user_factory)
    foreign = await push_subscription_factory(user=other, last_seen_at=_day(0))
    # Stored first but used recently, so it stays.
    veteran = await push_subscription_factory(
        user=user, created_at=_day(0), last_seen_at=_day(90)
    )
    # Never used after it was stored: its storing day counts.
    never_seen = await push_subscription_factory(
        user=user, created_at=_day(20), last_seen_at=None
    )
    # Stored late but silent the longest.
    silent = await push_subscription_factory(
        user=user, created_at=_day(50), last_seen_at=_day(10)
    )
    rest = [
        await push_subscription_factory(user=user, last_seen_at=_day(30 + number))
        for number in range(7)
    ]
    endpoint = _endpoint()

    headers = await _login(async_client, user.email)
    with patch.object(notifications, "logger") as logger:
        resp = await async_client.post(
            "/push/subscribe", json=_payload(endpoint), headers=headers
        )

    assert resp.status_code == 200, resp.text
    logger.info.assert_any_call(
        "push.subscribe.devices_replaced", extra={"user_id": user.id, "replaced": 1}
    )
    assert await _endpoints(db_session, user.id) == {
        endpoint,
        veteran.endpoint,
        never_seen.endpoint,
        *(device.endpoint for device in rest),
    }
    assert silent.endpoint not in await _endpoints(db_session, user.id)
    assert await _endpoints(db_session, other.id) == {foreign.endpoint}


@pytest.mark.asyncio
async def test_registering_a_known_device_again_trims_to_ten_and_keeps_it(
    async_client: AsyncClient,
    db_session: AsyncSession,
    user_factory: Any,
    push_subscription_factory: Any,
) -> None:
    user = await _user(user_factory)
    devices = [
        await push_subscription_factory(user=user, last_seen_at=_day(number))
        for number in range(12)
    ]
    returning = devices[0].endpoint

    headers = await _login(async_client, user.email)
    resp = await async_client.post(
        "/push/subscribe", json=_payload(returning), headers=headers
    )

    assert resp.status_code == 200, resp.text
    assert await _endpoints(db_session, user.id) == {
        returning,
        *(device.endpoint for device in devices[3:]),
    }


# ---------------------------------------------------------------------------
# Router: account-level topic updates without a subscription endpoint
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_patch_topics_without_subscription_persists_and_filters_in_app_bell(
    async_client: AsyncClient, db_session: AsyncSession, user_factory: Any
) -> None:
    caller = await _user(user_factory)
    headers = await _login(async_client, caller.email)

    resp = await async_client.patch(
        "/push/subscribe/topics", json={"topics": [EVENTS]}, headers=headers
    )
    assert resp.status_code == 204, resp.text
    assert resp.content == b""

    topics_resp = await async_client.get("/push/topics", headers=headers)
    assert topics_resp.status_code == 200, topics_resp.text
    body = topics_resp.json()
    assert body["has_preferences"] is True
    assert body["topics"] == [EVENTS]
    assert body["updated_at"] is not None
    assert body["device_fingerprints"] == []

    news_created = await create_notifications_for_users(
        db_session,
        title="News update",
        body="Body",
        user_ids=[caller.id],
        topic=NEWS,
    )
    await db_session.commit()
    assert news_created == 0
    news_resp = await async_client.get("/notifications", headers=headers)
    assert news_resp.status_code == 200, news_resp.text
    assert news_resp.json()["items"] == []

    events_created = await create_notifications_for_users(
        db_session,
        title="Event update",
        body="Body",
        user_ids=[caller.id],
        topic=EVENTS,
    )
    await db_session.commit()
    assert events_created == 1
    events_resp = await async_client.get("/notifications", headers=headers)
    assert events_resp.status_code == 200, events_resp.text
    assert [item["title"] for item in events_resp.json()["items"]] == ["Event update"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "payload",
    [{"topics": []}, {"endpoint": None, "topics": []}],
    ids=["omitted-endpoint", "null-endpoint"],
)
async def test_patch_topics_without_subscription_preserves_empty_opt_out_and_default_semantics(
    async_client: AsyncClient,
    db_session: AsyncSession,
    user_factory: Any,
    payload: dict[str, Any],
) -> None:
    caller = await _user(user_factory)
    default_user = await user_factory()
    headers = await _login(async_client, caller.email)

    resp = await async_client.patch(
        "/push/subscribe/topics", json=payload, headers=headers
    )
    assert resp.status_code == 204, resp.text

    topics_resp = await async_client.get("/push/topics", headers=headers)
    assert topics_resp.status_code == 200, topics_resp.text
    body = topics_resp.json()
    assert body["has_preferences"] is True
    assert body["topics"] == []
    assert await _record(db_session, default_user.id) is None

    created = await create_notifications_for_users(
        db_session,
        title="Event update",
        body="Body",
        user_ids=[caller.id, default_user.id],
        topic=EVENTS,
    )
    await db_session.commit()
    assert created == 1
    recipients = (
        await db_session.scalars(
            select(Notification.user_id).where(
                Notification.user_id.in_([caller.id, default_user.id])
            )
        )
    ).all()
    assert recipients == [default_user.id]


@pytest.mark.asyncio
async def test_patch_topics_without_endpoint_mirrors_all_caller_devices_only(
    async_client: AsyncClient,
    db_session: AsyncSession,
    user_factory: Any,
    push_subscription_factory: Any,
) -> None:
    caller = await _user(user_factory)
    other = await _user(user_factory)
    device_one = await push_subscription_factory(user=caller, topics=[SYSTEM])
    device_two = await push_subscription_factory(user=caller, topics=[])
    foreign_device = await push_subscription_factory(user=other, topics=[SYSTEM])
    await _set_record(db_session, other.id, [SYSTEM])

    headers = await _login(async_client, caller.email)
    resp = await async_client.patch(
        "/push/subscribe/topics", json={"topics": [NEWS]}, headers=headers
    )
    assert resp.status_code == 204, resp.text

    assert await _record(db_session, caller.id) == [NEWS]
    assert (await _subscription(db_session, device_one.endpoint)).topics == [NEWS]
    assert (await _subscription(db_session, device_two.endpoint)).topics == [NEWS]
    assert await _record(db_session, other.id) == [SYSTEM]
    assert (await _subscription(db_session, foreign_device.endpoint)).topics == [SYSTEM]


@pytest.mark.asyncio
async def test_patch_topics_with_foreign_endpoint_still_returns_404_without_mutating_preferences(
    async_client: AsyncClient,
    db_session: AsyncSession,
    user_factory: Any,
    push_subscription_factory: Any,
) -> None:
    caller = await _user(user_factory)
    other = await _user(user_factory)
    other_device = await push_subscription_factory(user=other, topics=[SYSTEM])
    await _set_record(db_session, other.id, [SYSTEM])

    headers = await _login(async_client, caller.email)
    resp = await async_client.patch(
        "/push/subscribe/topics",
        json={"endpoint": other_device.endpoint, "topics": [NEWS]},
        headers=headers,
    )
    assert resp.status_code == 404, resp.text
    assert resp.json()["code"] == "subscription_not_found"
    assert await _record(db_session, caller.id) is None
    assert await _record(db_session, other.id) == [SYSTEM]
    assert (await _subscription(db_session, other_device.endpoint)).topics == [SYSTEM]
