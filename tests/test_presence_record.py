"""Presence as ws-hub records it (docs/adr/ADR-067, contracts/redis-keys.md)."""

from __future__ import annotations

import hashlib
import hmac
import json
import time
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from typing import Any

import fakeredis.aioredis
import httpx
import pytest
import pytest_asyncio
import structlog
from redis.exceptions import ConnectionError as RedisConnectionError

import app.models as models
from app.api.ws.presence import build_presence_map
from app.core.config import settings
from app.core.internal_access import InternalAccessMiddleware
from app.core.nats_broker import broker
from app.models.chat import Message, chat_participants
from app.repositories.chat_repository import ChatRepository
from app.repositories.session_repository import SessionRepository
from app.services import presence_service
from tests.fixtures.auth.auth_fixtures import create_access_token

# What ws-hub writes and calls, spelled out: services/ws-hub/pkg/hub/presence.go.
_USER_KEY = "presence:user:"
_SUBJECT = "ws_hub.presence"
_CALLBACK = "/api/v1/chat/presence-changes"
_SIGNING_KEY = "presence-contract-signing-key-0123456789"


@pytest_asyncio.fixture
async def record(monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[Any]:
    """The cache Redis that the hub and the backend share."""
    client = fakeredis.aioredis.FakeRedis(decode_responses=True)

    async def get_client() -> Any:
        return client

    monkeypatch.setattr("app.deps.cache.get_cache_client", get_client)
    yield client
    await client.aclose()


@pytest.fixture
def published(monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, dict[str, Any]]]:
    events: list[tuple[str, dict[str, Any]]] = []

    async def publish_core(subject: str, payload: dict[str, Any], **_: Any) -> None:
        events.append((subject, payload))

    monkeypatch.setattr(broker, "publish_core", publish_core)
    from app.services import ws_hub_client

    monkeypatch.setattr(ws_hub_client, "_client", None)
    monkeypatch.setattr(settings, "ws_hub_internal_secret", _SIGNING_KEY)
    return events


async def _entry(record: Any, user_id: uuid.UUID, seconds: float, hub: str) -> None:
    await record.zadd(f"{_USER_KEY}{user_id}", {hub: (time.time() + seconds) * 1000})


async def _chat(db_session: Any, *members: models.User) -> uuid.UUID:
    chat = models.Chat()
    db_session.add(chat)
    await db_session.flush()
    await db_session.execute(
        chat_participants.insert(),
        [{"chat_id": chat.id, "user_id": member.id} for member in members],
    )
    await db_session.commit()
    return chat.id


async def _session(db_session: Any, user: models.User) -> models.ActiveSession:
    long_ago = datetime.now(UTC) - timedelta(days=2)
    session = models.ActiveSession(
        user_id=user.id,
        jti=str(uuid.uuid4()),
        signing_key="presence-test-session-signing-key",
        created_at=long_ago,
        last_seen_at=long_ago,
        expires_at=datetime.now(UTC) + timedelta(days=1),
    )
    db_session.add(session)
    await db_session.commit()
    return session


async def _last_seen(db_session: Any, session: models.ActiveSession) -> datetime:
    await db_session.refresh(session)
    seen = session.last_seen_at
    return seen if seen.tzinfo else seen.replace(tzinfo=UTC)


@pytest.mark.asyncio
async def test_rest_presence_comes_from_the_record(
    record: Any, db_session: Any
) -> None:
    on_two_replicas, expired, never = (uuid.uuid4() for _ in range(3))
    await _entry(record, on_two_replicas, 60, "hub-a")
    await _entry(record, on_two_replicas, -5, "hub-b")
    await _entry(record, expired, -5, "hub-a")

    presence = await build_presence_map(
        [on_two_replicas, expired, never], db=db_session
    )

    assert {user_id: status.active for user_id, status in presence.items()} == {
        on_two_replicas: True,
        expired: False,
        never: False,
    }


@pytest.mark.asyncio
async def test_many_people_are_read_in_one_round_trip(
    record: Any, db_session: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    people = [uuid.uuid4() for _ in range(40)]
    round_trips: list[int] = []
    pipeline = record.pipeline

    def counted(*args: Any, **kwargs: Any) -> Any:
        pipe = pipeline(*args, **kwargs)
        execute = pipe.execute

        async def run(*run_args: Any, **run_kwargs: Any) -> Any:
            round_trips.append(len(pipe.command_stack))
            return await execute(*run_args, **run_kwargs)

        pipe.execute = run
        return pipe

    monkeypatch.setattr(record, "pipeline", counted)
    await _entry(record, people[7], 60, "hub-a")

    presence = await build_presence_map(people + people, db=db_session)

    assert round_trips == [40]
    assert [user_id for user_id, status in presence.items() if status.active] == [
        people[7]
    ]


@pytest.mark.asyncio
async def test_without_redis_everybody_is_offline_and_one_line_is_logged(
    db_session: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def unreachable() -> Any:
        raise RedisConnectionError("scripted outage")

    monkeypatch.setattr("app.deps.cache.get_cache_client", unreachable)
    monkeypatch.setattr(presence_service, "_record_available", True)
    user_id = uuid.uuid4()

    with structlog.testing.capture_logs() as logs:
        first = await build_presence_map([user_id], db=db_session)
        second = await build_presence_map([user_id], db=db_session)

    assert first[user_id].active is False
    assert second[user_id].active is False
    outages = [line for line in logs if line["event"] == "presence_record_unavailable"]
    assert len(outages) == 1
    assert str(user_id) not in repr(outages)


@pytest.mark.asyncio
async def test_the_return_of_the_record_is_logged_once_and_rearms_the_warning(
    record: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    reachable = False

    async def sometimes() -> Any:
        if not reachable:
            raise RedisConnectionError("scripted outage")
        return record

    monkeypatch.setattr("app.deps.cache.get_cache_client", sometimes)
    monkeypatch.setattr(presence_service, "_record_available", True)
    user_id = uuid.uuid4()
    await _entry(record, user_id, 60, "hub-a")

    with structlog.testing.capture_logs() as logs:
        during = [await presence_service.is_online(user_id) for _ in range(2)]
        reachable = True
        after = [await presence_service.is_online(user_id) for _ in range(2)]
        reachable = False
        await presence_service.is_online(user_id)

    assert (during, after) == ([False, False], [True, True])
    assert [
        (line["log_level"], line["event"])
        for line in logs
        if line["event"].startswith("presence_record_")
    ] == [
        ("warning", "presence_record_unavailable"),
        ("info", "presence_record_available"),
        ("warning", "presence_record_unavailable"),
    ]


@pytest.mark.asyncio
async def test_a_batch_of_audiences_holds_only_people_sharing_a_chat(
    db_session: Any, user_factory: Any
) -> None:
    anna, boris, clara, dmitri, stranger = [await user_factory() for _ in range(5)]
    await _chat(db_session, anna, boris)
    await _chat(db_session, anna, boris, clara)
    await _chat(db_session, dmitri, clara)
    people = [anna.id, boris.id, clara.id, dmitri.id, stranger.id]
    repository = ChatRepository(db_session)

    audiences = await repository.get_presence_audiences(people)

    assert {person: sorted(viewers) for person, viewers in audiences.items()} == {
        anna.id: sorted([boris.id, clara.id]),
        boris.id: sorted([anna.id, clara.id]),
        clara.id: sorted([anna.id, boris.id, dmitri.id]),
        dmitri.id: [clara.id],
    }


@pytest.mark.asyncio
async def test_a_removed_member_leaves_the_audience_at_once(
    db_session: Any, user_factory: Any
) -> None:
    owner, removed, observer = [await user_factory() for _ in range(3)]
    chat_id = await _chat(db_session, owner, removed, observer)
    repository = ChatRepository(db_session)
    people = [owner.id, removed.id, observer.id]
    before = await repository.get_presence_audiences(people)
    assert sorted(before[owner.id]) == sorted([removed.id, observer.id])

    assert await repository.remove_participant(chat_id, removed.id) == 1
    await db_session.commit()

    assert await repository.get_presence_audiences(people) == {
        owner.id: [observer.id],
        observer.id: [owner.id],
    }


@pytest.mark.asyncio
async def test_a_batch_of_audiences_is_capped_for_each_person(
    db_session: Any, user_factory: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    members = [await user_factory() for _ in range(5)]
    await _chat(db_session, *members)
    monkeypatch.setattr(ChatRepository, "_PRESENCE_AUDIENCE_LIMIT", 3)

    audiences = await ChatRepository(db_session).get_presence_audiences(
        [member.id for member in members]
    )

    assert {len(viewers) for viewers in audiences.values()} == {3}
    for user_id, viewers in audiences.items():
        assert user_id not in viewers


@pytest.mark.asyncio
async def test_a_sent_message_says_that_its_sender_is_online(
    record: Any, async_client: Any, db_session: Any, user_factory: Any
) -> None:
    anna, boris = await user_factory(), await user_factory()
    chat_id = await _chat(db_session, anna, boris)
    await _entry(record, anna.id, 60, "hub-a")
    token, _session = await create_access_token(str(anna.id), db_session)

    sent = await async_client.post(
        f"/chats/{chat_id}/messages",
        data={"content": "Hello"},
        headers={"Authorization": f"Bearer {token}"},
    )

    assert sent.status_code == 200, sent.text
    assert sent.json()["sender_presence"]["active"] is True


@pytest.mark.asyncio
async def test_history_shows_no_status_of_a_person_who_left_the_chat(
    record: Any, async_client: Any, db_session: Any, user_factory: Any
) -> None:
    anna, boris, gone = [await user_factory() for _ in range(3)]
    chat_id = await _chat(db_session, anna, boris, gone)
    db_session.add_all(
        Message(chat_id=chat_id, sender_id=member.id, content="Hello")
        for member in (boris, gone)
    )
    await db_session.commit()
    await ChatRepository(db_session).remove_participant(chat_id, gone.id)
    await db_session.commit()
    await _entry(record, boris.id, 60, "hub-a")
    await _entry(record, gone.id, 60, "hub-a")
    token, _session = await create_access_token(str(anna.id), db_session)

    history = await async_client.get(
        f"/chats/{chat_id}/messages",
        headers={"Authorization": f"Bearer {token}", "X-Query-Budget": "20"},
    )

    assert history.status_code == 200, history.text
    shown = {
        item["sender_id"]: item["sender_presence"] for item in history.json()["items"]
    }
    assert shown[str(boris.id)]["active"] is True
    assert shown[str(gone.id)] is None


@pytest_asyncio.fixture
async def hub(app: Any, prepare_database: Any) -> AsyncIterator[httpx.AsyncClient]:
    """ws-hub as the backend sees it: inside the network, no cookie, no CSRF.

    Test settings carry no internal token, so the development address list
    admits it; the token is checked in test_chat_rate_limit_buckets.
    """
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app, client=("127.0.0.1", 40000)),
        base_url="http://testserver",
    ) as client:
        yield client


def _change(
    user: models.User, *sessions: models.ActiveSession, connected: bool
) -> dict[str, Any]:
    return {
        "user_id": str(user.id),
        "session_ids": [session.jti for session in sessions],
        "connected": connected,
    }


def _verified(payload: dict[str, Any]) -> dict[str, Any]:
    signed = json.dumps(payload["data"], sort_keys=True, separators=(",", ":"))
    expected = hmac.new(
        _SIGNING_KEY.encode(), signed.encode(), hashlib.sha256
    ).hexdigest()
    assert payload["signature"] == expected
    return payload["data"]


@pytest.mark.asyncio
async def test_a_person_removed_from_a_chat_is_no_longer_told(
    hub: httpx.AsyncClient,
    record: Any,
    published: list[tuple[str, dict[str, Any]]],
    db_session: Any,
    user_factory: Any,
) -> None:
    anna, boris, clara = [await user_factory() for _ in range(3)]
    chat_id = await _chat(db_session, anna, boris, clara)
    session = await _session(db_session, anna)
    await _entry(record, anna.id, 60, "hub-a")
    await ChatRepository(db_session).remove_participant(chat_id, clara.id)
    await db_session.commit()

    response = await hub.post(
        _CALLBACK, json={"changes": [_change(anna, session, connected=True)]}
    )

    assert response.status_code == 204, response.text
    [(_, payload)] = published
    assert _verified(payload)["audience"] == [str(boris.id)]


@pytest.mark.asyncio
async def test_an_event_carries_the_time_of_its_record_read(
    hub: httpx.AsyncClient,
    record: Any,
    published: list[tuple[str, dict[str, Any]]],
    db_session: Any,
    user_factory: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """ws-hub drops an event older than one it has sent, so the stamp has to say
    how fresh the record read was, not when the report arrived."""
    anna, boris = [await user_factory() for _ in range(2)]
    await _chat(db_session, anna, boris)
    session = await _session(db_session, anna)
    await _entry(record, anna.id, 60, "hub-a")
    touch = SessionRepository.touch_by_jtis
    between: list[datetime] = []

    async def held_up(self: Any, *args: Any) -> Any:
        # Another replica's report runs as a whole while this one waits here.
        other = await hub.post(
            _CALLBACK, json={"changes": [_change(anna, connected=True)]}
        )
        assert other.status_code == 204, other.text
        seconds, microseconds = await record.time()
        between.append(
            datetime.fromtimestamp(seconds, UTC).replace(microsecond=microseconds)
        )
        return await touch(self, *args)

    monkeypatch.setattr(SessionRepository, "touch_by_jtis", held_up)

    response = await hub.post(
        _CALLBACK, json={"changes": [_change(anna, session, connected=True)]}
    )

    assert response.status_code == 204, response.text
    other_event, held_event = [_verified(payload) for _, payload in published]
    assert datetime.fromisoformat(other_event["last_seen"]) <= between[0]
    assert datetime.fromisoformat(held_event["last_seen"]) >= between[0]


@pytest.mark.asyncio
async def test_a_connection_is_announced_to_the_people_who_share_a_chat(
    hub: httpx.AsyncClient,
    record: Any,
    published: list[tuple[str, dict[str, Any]]],
    db_session: Any,
    user_factory: Any,
) -> None:
    anna, boris, clara, stranger = [await user_factory() for _ in range(4)]
    await _chat(db_session, anna, boris)
    await _chat(db_session, anna, clara)
    await _chat(db_session, stranger, clara)
    session = await _session(db_session, anna)
    await _entry(record, anna.id, 60, "hub-a")
    before = datetime.now(UTC) - timedelta(seconds=1)

    response = await hub.post(
        _CALLBACK, json={"changes": [_change(anna, session, connected=True)]}
    )

    assert response.status_code == 204, response.text
    assert await _last_seen(db_session, session) >= before
    [(subject, payload)] = published
    assert subject == _SUBJECT
    data = _verified(payload)
    assert data["user_id"] == str(anna.id)
    assert data["active"] is True
    assert datetime.fromisoformat(data["last_seen"]) >= before
    assert sorted(data["audience"]) == sorted([str(boris.id), str(clara.id)])
    assert set(data) == {"user_id", "active", "last_seen", "audience"}


@pytest.mark.asyncio
async def test_offline_is_announced_only_when_no_connection_is_left(
    hub: httpx.AsyncClient,
    record: Any,
    published: list[tuple[str, dict[str, Any]]],
    db_session: Any,
    user_factory: Any,
) -> None:
    anna, boris = [await user_factory() for _ in range(2)]
    await _chat(db_session, anna, boris)
    session = await _session(db_session, anna)
    await _entry(record, anna.id, 60, "hub-b")
    one_device = {"changes": [_change(anna, session, connected=False)]}
    before = datetime.now(UTC) - timedelta(seconds=1)

    assert (await hub.post(_CALLBACK, json=one_device)).status_code == 204
    assert published == []
    assert await _last_seen(db_session, session) >= before

    await record.delete(f"{_USER_KEY}{anna.id}")
    assert (await hub.post(_CALLBACK, json=one_device)).status_code == 204

    [(_, payload)] = published
    data = _verified(payload)
    assert (data["user_id"], data["active"]) == (str(anna.id), False)
    assert data["audience"] == [str(boris.id)]


@pytest.mark.asyncio
async def test_one_report_covers_several_people(
    hub: httpx.AsyncClient,
    record: Any,
    published: list[tuple[str, dict[str, Any]]],
    db_session: Any,
    user_factory: Any,
) -> None:
    anna, boris, alone = [await user_factory() for _ in range(3)]
    await _chat(db_session, anna, boris)
    await _entry(record, anna.id, 60, "hub-a")
    await _entry(record, alone.id, 60, "hub-a")

    response = await hub.post(
        _CALLBACK,
        json={
            "changes": [
                _change(anna, connected=False),
                _change(anna, connected=True),
                _change(boris, connected=False),
                _change(alone, connected=True),
            ]
        },
    )

    assert response.status_code == 204
    events = {
        data["user_id"]: data["active"]
        for data in (_verified(payload) for _, payload in published)
    }
    # Nobody shares a chat with "alone", so there is nobody to tell.
    assert events == {str(anna.id): True, str(boris.id): False}
    assert len(published) == 2


@pytest.mark.asyncio
async def test_a_report_without_redis_keeps_last_seen_and_announces_nothing(
    hub: httpx.AsyncClient,
    published: list[tuple[str, dict[str, Any]]],
    db_session: Any,
    user_factory: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def unreachable() -> Any:
        raise RedisConnectionError("scripted outage")

    anna, boris = [await user_factory() for _ in range(2)]
    await _chat(db_session, anna, boris)
    session = await _session(db_session, anna)
    monkeypatch.setattr("app.deps.cache.get_cache_client", unreachable)
    before = datetime.now(UTC) - timedelta(seconds=1)

    response = await hub.post(
        _CALLBACK, json={"changes": [_change(anna, session, connected=True)]}
    )

    assert response.status_code == 204
    assert published == []
    assert await _last_seen(db_session, session) >= before


@pytest.mark.asyncio
async def test_presence_reports_are_closed_to_outsiders(
    app: Any, prepare_database: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        InternalAccessMiddleware, "_is_allowed_ip_from_scope", lambda *_: False
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app, client=("203.0.113.9", 40000)),
        base_url="http://testserver",
    ) as outsider:
        response = await outsider.post(_CALLBACK, json={"changes": []})

    assert response.status_code == 403
    assert response.json()["detail"] == "Internal API access denied"


@pytest.mark.asyncio
async def test_the_presence_report_is_not_part_of_the_public_schema(
    hub: httpx.AsyncClient,
) -> None:
    schema = (await hub.get("/api/openapi.json")).json()

    assert _CALLBACK not in schema["paths"]
    assert (await hub.post(_CALLBACK, json={"changes": []})).status_code == 204
