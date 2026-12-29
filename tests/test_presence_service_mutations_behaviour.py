"""Behavioral unit tests for app/services/presence_service.py."""

from __future__ import annotations

import importlib.util
import uuid
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import fakeredis.aioredis
import pytest
import structlog
from redis.exceptions import ConnectionError as RedisConnectionError

from app.schemas.presence import HubPresenceChange
from app.services import presence_service

_FIXED_NOW_SECONDS = 1_000_000_000.5 + 3 / 4096
_FIXED_CUTOFF_MS = 1_000_000_000_500
_REDIS_TIME = (3661, 456789)
_REDIS_STAMP = datetime(1970, 1, 1, 1, 1, 1, 456789, tzinfo=UTC)
_LOCAL_NOW = datetime(2026, 5, 10, 12, 30, 0, 111222, tzinfo=UTC)


class _FakePipeline:
    """Minimal async Redis pipeline recording calls and lifecycle."""

    def __init__(
        self,
        results: list[Any],
        *,
        execute_error: BaseException | None = None,
        on_execute: Any = None,
    ) -> None:
        self._results = results
        self._execute_error = execute_error
        self._on_execute = on_execute
        self.zcount_calls: list[tuple[str, str, str]] = []
        self.time_called = 0
        self.entered = False
        self.exited = False

    async def __aenter__(self) -> _FakePipeline:
        self.entered = True
        return self

    async def __aexit__(self, *_exc: object) -> bool:
        self.exited = True
        return False

    def zcount(self, key: str, min_score: str, max_score: str) -> _FakePipeline:
        self.zcount_calls.append((key, min_score, max_score))
        return self

    def time(self) -> _FakePipeline:
        self.time_called += 1
        return self

    async def execute(self) -> list[Any]:
        if self._on_execute is not None:
            self._on_execute()
        if self._execute_error is not None:
            raise self._execute_error
        return list(self._results)


class _FakeClient:
    """Minimal async Redis client returning one recorded pipeline."""

    def __init__(self, pipe: _FakePipeline) -> None:
        self._pipe = pipe
        self.pipeline_transactions: list[bool | None] = []

    def pipeline(self, *, transaction: bool | None = None) -> _FakePipeline:
        self.pipeline_transactions.append(transaction)
        return self._pipe


class _FakeDb:
    """Minimal async database session recording commits."""

    def __init__(self, *, forbid_commit: bool = False, on_commit: Any = None) -> None:
        self._forbid_commit = forbid_commit
        self._on_commit = on_commit
        self.commit_count = 0

    async def commit(self) -> None:
        if self._forbid_commit:
            raise AssertionError("commit must not be called")
        if self._on_commit is not None:
            self._on_commit()
        self.commit_count += 1


def _install_client(monkeypatch: pytest.MonkeyPatch, client: _FakeClient) -> None:
    async def get_client() -> _FakeClient:
        return client

    monkeypatch.setattr("app.deps.cache.get_cache_client", get_client)


def _install_frozen_datetime(monkeypatch: pytest.MonkeyPatch) -> list[Any]:
    now_tz_args: list[Any] = []

    class _FrozenDateTime:
        @staticmethod
        def now(tz: Any = None) -> datetime:
            now_tz_args.append(tz)
            return _LOCAL_NOW

        @staticmethod
        def fromtimestamp(timestamp: float, tz: Any = None) -> datetime:
            return datetime.fromtimestamp(timestamp, tz)

    monkeypatch.setattr(presence_service, "datetime", _FrozenDateTime)
    return now_tz_args


def _outage_events(logs: list[Any]) -> list[tuple[str, str, Any]]:
    return [
        (line["log_level"], line["event"], line.get("error_type"))
        for line in logs
        if line["event"] == "presence_record_unavailable"
    ]


@pytest.mark.asyncio
async def test_fresh_module_logs_first_outage_as_warning(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    source_path = Path(presence_service.__file__)
    spec = importlib.util.spec_from_file_location("presence_service_fresh", source_path)
    assert spec is not None and spec.loader is not None
    fresh = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(fresh)

    async def unreachable() -> Any:
        raise RedisConnectionError("down")

    monkeypatch.setattr("app.deps.cache.get_cache_client", unreachable)

    with structlog.testing.capture_logs() as logs:
        online = await fresh.online_users([uuid.uuid4()])

    assert online == set()
    assert _outage_events(logs) == [
        ("warning", "presence_record_unavailable", "ConnectionError")
    ]


@pytest.mark.asyncio
async def test_read_uses_one_second_timeout_wrapping_client_and_pipeline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_id = uuid.uuid4()
    timeout_delays: list[float | None] = []
    client_in_timeout: list[bool] = []
    execute_in_timeout: list[bool] = []
    active = False
    entered = 0
    exited = 0

    class _TimeoutCtx:
        def __init__(self, delay: float | None) -> None:
            timeout_delays.append(delay)

        async def __aenter__(self) -> _TimeoutCtx:
            nonlocal active, entered
            active = True
            entered += 1
            return self

        async def __aexit__(self, *_exc: object) -> bool:
            nonlocal active, exited
            active = False
            exited += 1
            return False

    pipe = _FakePipeline(
        [1],
        on_execute=lambda: execute_in_timeout.append(active),
    )
    client = _FakeClient(pipe)

    async def get_client() -> _FakeClient:
        client_in_timeout.append(active)
        return client

    monkeypatch.setattr("app.deps.cache.get_cache_client", get_client)
    monkeypatch.setattr(
        presence_service, "asyncio", SimpleNamespace(timeout=_TimeoutCtx)
    )
    monkeypatch.setattr(presence_service, "_record_available", True)

    online = await presence_service.online_users([user_id])

    assert online == {user_id}
    assert timeout_delays == [1.0]
    assert client_in_timeout == [True]
    assert execute_in_timeout == [True]
    assert (active, entered, exited) == (False, 1, 1)


@pytest.mark.asyncio
async def test_online_users_uses_exclusive_millisecond_cutoff(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = fakeredis.aioredis.FakeRedis(decode_responses=True)
    try:
        before_cutoff, at_cutoff, after_cutoff, far_future = (
            uuid.uuid4() for _ in range(4)
        )
        await client.zadd(
            f"presence:user:{before_cutoff}", {"hub": _FIXED_CUTOFF_MS - 1}
        )
        await client.zadd(f"presence:user:{at_cutoff}", {"hub": _FIXED_CUTOFF_MS})
        await client.zadd(
            f"presence:user:{after_cutoff}", {"hub": _FIXED_CUTOFF_MS + 1}
        )
        await client.zadd(f"presence:user:{far_future}", {"hub": 10**15})

        recorded_zcount: list[tuple[str, str, str]] = []
        real_pipeline = client.pipeline

        def spy_pipeline(*args: Any, **kwargs: Any) -> Any:
            pipe = real_pipeline(*args, **kwargs)
            real_zcount = pipe.zcount

            def spy_zcount(key: str, min_score: str, max_score: str) -> Any:
                recorded_zcount.append((key, min_score, max_score))
                return real_zcount(key, min_score, max_score)

            pipe.zcount = spy_zcount
            return pipe

        async def get_client() -> Any:
            return client

        monkeypatch.setattr("app.deps.cache.get_cache_client", get_client)
        monkeypatch.setattr(client, "pipeline", spy_pipeline)
        monkeypatch.setattr(
            presence_service, "time", SimpleNamespace(time=lambda: _FIXED_NOW_SECONDS)
        )
        monkeypatch.setattr(presence_service, "_record_available", True)

        people = [before_cutoff, at_cutoff, after_cutoff, far_future]
        online = await presence_service.online_users(people)

        assert online == {after_cutoff, far_future}
        assert recorded_zcount == [
            (f"presence:user:{uid}", f"({_FIXED_CUTOFF_MS}", "+inf") for uid in people
        ]
    finally:
        await client.aclose()


@pytest.mark.asyncio
async def test_user_on_multiple_live_hubs_is_online(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = fakeredis.aioredis.FakeRedis(decode_responses=True)
    try:
        user_id = uuid.uuid4()
        await client.zadd(
            f"presence:user:{user_id}",
            {"hub-a": 1_000_000_005_000, "hub-b": 1_000_000_010_000},
        )

        async def get_client() -> Any:
            return client

        monkeypatch.setattr("app.deps.cache.get_cache_client", get_client)
        monkeypatch.setattr(
            presence_service, "time", SimpleNamespace(time=lambda: 1_000_000_000.0)
        )
        monkeypatch.setattr(presence_service, "_record_available", True)

        assert await presence_service.online_users([user_id]) == {user_id}
        assert await presence_service.is_online(user_id) is True
    finally:
        await client.aclose()


@pytest.mark.asyncio
async def test_online_users_deduplicates_preserving_order_without_transaction(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    users = [uuid.UUID(int=index) for index in range(1, 9)]
    stream = (users[index] for index in (0, 1, 0, 2, 3, 1, 4, 5, 6, 7))
    pipe = _FakePipeline([0, 1, 0, 2, 0, 0, 1, 0])
    client = _FakeClient(pipe)
    _install_client(monkeypatch, client)
    monkeypatch.setattr(presence_service, "_record_available", True)
    monkeypatch.setattr(
        presence_service, "time", SimpleNamespace(time=lambda: _FIXED_NOW_SECONDS)
    )

    online = await presence_service.online_users(stream)

    assert online == {users[1], users[3], users[6]}
    assert client.pipeline_transactions == [False]
    assert pipe.entered is True
    assert pipe.exited is True
    assert pipe.time_called == 0
    assert pipe.zcount_calls == [
        (f"presence:user:{uid}", f"({_FIXED_CUTOFF_MS}", "+inf") for uid in users
    ]


@pytest.mark.asyncio
async def test_online_users_empty_iterable_returns_empty_set(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pipe = _FakePipeline([])
    client = _FakeClient(pipe)
    _install_client(monkeypatch, client)
    monkeypatch.setattr(presence_service, "_record_available", True)

    online = await presence_service.online_users([])

    assert online == set()
    assert client.pipeline_transactions == [False]
    assert pipe.zcount_calls == []
    assert pipe.time_called == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("error", "expected_name"),
    [
        (RedisConnectionError("internal-error-detail"), "ConnectionError"),
        (OSError("internal-error-detail"), "OSError"),
        (TimeoutError("internal-error-detail"), "TimeoutError"),
        (RuntimeError("internal-error-detail"), "RuntimeError"),
    ],
)
async def test_read_failure_types_log_exact_error_type_and_return_empty(
    monkeypatch: pytest.MonkeyPatch,
    error: BaseException,
    expected_name: str,
) -> None:
    user_id = uuid.uuid4()

    async def failing_client() -> Any:
        raise error

    monkeypatch.setattr("app.deps.cache.get_cache_client", failing_client)
    monkeypatch.setattr(presence_service, "_record_available", True)

    with structlog.testing.capture_logs() as logs:
        online = await presence_service.online_users([user_id])

    assert online == set()
    assert _outage_events(logs) == [
        ("warning", "presence_record_unavailable", expected_name)
    ]
    assert "internal-error-detail" not in repr(logs)
    assert str(user_id) not in repr(logs)


@pytest.mark.asyncio
async def test_pipeline_execute_failure_returns_empty_and_logs_warning(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pipe = _FakePipeline([], execute_error=OSError("pipe dropped"))
    _install_client(monkeypatch, _FakeClient(pipe))
    monkeypatch.setattr(presence_service, "_record_available", True)

    with structlog.testing.capture_logs() as logs:
        online = await presence_service.online_users([uuid.uuid4()])

    assert online == set()
    assert _outage_events(logs) == [
        ("warning", "presence_record_unavailable", "OSError")
    ]


@pytest.mark.asyncio
async def test_unexpected_error_propagates_without_marking_outage(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_id = uuid.uuid4()

    async def broken_client() -> Any:
        raise ValueError("unexpected bug")

    monkeypatch.setattr("app.deps.cache.get_cache_client", broken_client)
    monkeypatch.setattr(presence_service, "_record_available", True)

    with structlog.testing.capture_logs() as first_logs:
        with pytest.raises(ValueError, match="unexpected bug"):
            await presence_service.online_users([user_id])

    assert _outage_events(first_logs) == []

    async def missing_backend() -> Any:
        raise RuntimeError("no redis")

    monkeypatch.setattr("app.deps.cache.get_cache_client", missing_backend)

    with structlog.testing.capture_logs() as second_logs:
        online = await presence_service.online_users([user_id])

    assert online == set()
    assert _outage_events(second_logs) == [
        ("warning", "presence_record_unavailable", "RuntimeError")
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("counts", "expected_error"),
    [
        ([1], r"^zip\(\) argument 2 is shorter than argument 1$"),
        ([1, 0, 1], r"^zip\(\) argument 2 is longer than argument 1$"),
    ],
)
async def test_mismatched_pipeline_count_length_raises_value_error(
    monkeypatch: pytest.MonkeyPatch,
    counts: list[int],
    expected_error: str,
) -> None:
    pipe = _FakePipeline(counts)
    _install_client(monkeypatch, _FakeClient(pipe))
    monkeypatch.setattr(presence_service, "_record_available", True)

    with pytest.raises(ValueError, match=expected_error):
        await presence_service.online_users([uuid.uuid4(), uuid.uuid4()])


@pytest.mark.asyncio
async def test_apply_hub_report_flattens_sessions_and_commits_first(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_a, user_b, user_c, viewer = (uuid.uuid4() for _ in range(4))
    order: list[str] = []
    touch_calls: list[tuple[Any, list[str], datetime]] = []
    audience_calls: list[tuple[Any, list[uuid.UUID]]] = []
    published: list[tuple[uuid.UUID, bool, datetime, list[uuid.UUID]]] = []

    class _FakeSessionRepo:
        def __init__(self, session: Any) -> None:
            self._session = session

        async def touch_by_jtis(self, jtis: list[str], seen_at: datetime) -> None:
            order.append("touch_by_jtis")
            touch_calls.append((self._session, jtis, seen_at))

    class _FakeChatRepo:
        def __init__(self, session: Any) -> None:
            self._session = session

        async def get_presence_audiences(
            self, user_ids: list[uuid.UUID]
        ) -> dict[uuid.UUID, list[uuid.UUID]]:
            order.append("get_presence_audiences")
            audience_calls.append((self._session, user_ids))
            return {user_a: [viewer]}

    async def fake_publish(
        user_id: uuid.UUID,
        active: bool,
        last_seen: datetime,
        audience: list[uuid.UUID],
    ) -> None:
        order.append("publish")
        published.append((user_id, active, last_seen, audience))

    db = _FakeDb(on_commit=lambda: order.append("commit"))
    pipe = _FakePipeline(
        [1, 0, 1, _REDIS_TIME],
        on_execute=lambda: order.append("pipeline_execute"),
    )
    _install_client(monkeypatch, _FakeClient(pipe))
    now_tz_args = _install_frozen_datetime(monkeypatch)
    monkeypatch.setattr(presence_service, "SessionRepository", _FakeSessionRepo)
    monkeypatch.setattr(presence_service, "ChatRepository", _FakeChatRepo)
    monkeypatch.setattr(presence_service, "publish_ws_hub_presence", fake_publish)
    monkeypatch.setattr(presence_service, "_record_available", True)

    changes = [
        HubPresenceChange(
            user_id=user_a, session_ids=["jti-1", "jti-2"], connected=True
        ),
        HubPresenceChange(user_id=user_b, session_ids=[], connected=False),
        HubPresenceChange(user_id=user_c, session_ids=["jti-3"], connected=True),
    ]

    await presence_service.apply_hub_report(cast(Any, db), changes)

    assert order == [
        "touch_by_jtis",
        "commit",
        "pipeline_execute",
        "get_presence_audiences",
        "publish",
    ]
    assert now_tz_args and now_tz_args[0] is UTC
    assert all(tz is UTC for tz in now_tz_args)
    assert touch_calls == [(db, ["jti-1", "jti-2", "jti-3"], _LOCAL_NOW)]
    assert db.commit_count == 1
    assert audience_calls == [(db, [user_a, user_b, user_c])]
    assert published == [(user_a, True, _REDIS_STAMP, [viewer])]


@pytest.mark.asyncio
async def test_apply_hub_report_without_session_ids_does_not_touch_or_commit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_a, viewer = uuid.uuid4(), uuid.uuid4()
    published: list[tuple[uuid.UUID, bool, datetime, list[uuid.UUID]]] = []

    class _ForbiddenSessionRepo:
        def __init__(self, _session: Any) -> None:
            raise AssertionError("SessionRepository must not be used without sessions")

    class _FakeChatRepo:
        def __init__(self, _session: Any) -> None:
            pass

        async def get_presence_audiences(
            self, _user_ids: list[uuid.UUID]
        ) -> dict[uuid.UUID, list[uuid.UUID]]:
            return {user_a: [viewer]}

    async def fake_publish(
        user_id: uuid.UUID,
        active: bool,
        last_seen: datetime,
        audience: list[uuid.UUID],
    ) -> None:
        published.append((user_id, active, last_seen, audience))

    db = _FakeDb(forbid_commit=True)
    pipe = _FakePipeline([1, _REDIS_TIME])
    _install_client(monkeypatch, _FakeClient(pipe))
    _install_frozen_datetime(monkeypatch)
    monkeypatch.setattr(presence_service, "SessionRepository", _ForbiddenSessionRepo)
    monkeypatch.setattr(presence_service, "ChatRepository", _FakeChatRepo)
    monkeypatch.setattr(presence_service, "publish_ws_hub_presence", fake_publish)
    monkeypatch.setattr(presence_service, "_record_available", True)

    await presence_service.apply_hub_report(
        cast(Any, db),
        [HubPresenceChange(user_id=user_a, session_ids=[], connected=True)],
    )

    assert db.commit_count == 0
    assert published == [(user_a, True, _REDIS_STAMP, [viewer])]


@pytest.mark.asyncio
async def test_apply_hub_report_with_no_changes_makes_no_calls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fail(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("no dependency may be called for an empty report")

    async def async_fail(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("no async dependency may be called for an empty report")

    monkeypatch.setattr(presence_service, "SessionRepository", fail)
    monkeypatch.setattr(presence_service, "ChatRepository", fail)
    monkeypatch.setattr(presence_service, "publish_ws_hub_presence", async_fail)
    monkeypatch.setattr("app.deps.cache.get_cache_client", async_fail)

    db = _FakeDb(forbid_commit=True)
    await presence_service.apply_hub_report(cast(Any, db), [])
    assert db.commit_count == 0


@pytest.mark.asyncio
async def test_apply_hub_report_uses_redis_time_stamp_and_transaction(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_a, viewer = uuid.uuid4(), uuid.uuid4()
    published: list[tuple[uuid.UUID, bool, datetime, list[uuid.UUID]]] = []

    class _FakeChatRepo:
        def __init__(self, _session: Any) -> None:
            pass

        async def get_presence_audiences(
            self, _user_ids: list[uuid.UUID]
        ) -> dict[uuid.UUID, list[uuid.UUID]]:
            return {user_a: [viewer]}

    async def fake_publish(
        user_id: uuid.UUID,
        active: bool,
        last_seen: datetime,
        audience: list[uuid.UUID],
    ) -> None:
        published.append((user_id, active, last_seen, audience))

    pipe = _FakePipeline([1, _REDIS_TIME])
    client = _FakeClient(pipe)
    _install_client(monkeypatch, client)
    _install_frozen_datetime(monkeypatch)
    monkeypatch.setattr(presence_service, "ChatRepository", _FakeChatRepo)
    monkeypatch.setattr(presence_service, "publish_ws_hub_presence", fake_publish)
    monkeypatch.setattr(presence_service, "_record_available", True)

    await presence_service.apply_hub_report(
        cast(Any, _FakeDb(forbid_commit=True)),
        [HubPresenceChange(user_id=user_a, session_ids=[], connected=True)],
    )

    assert client.pipeline_transactions == [True]
    assert pipe.entered is True
    assert pipe.exited is True
    assert pipe.time_called == 1
    assert published == [(user_a, True, _REDIS_STAMP, [viewer])]
    assert published[0][2].tzinfo == UTC


@pytest.mark.asyncio
async def test_apply_hub_report_keeps_connected_true_when_later_change_is_false(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_a, viewer = uuid.uuid4(), uuid.uuid4()
    audience_calls: list[tuple[Any, list[uuid.UUID]]] = []
    published: list[tuple[uuid.UUID, bool, datetime, list[uuid.UUID]]] = []

    class _FakeChatRepo:
        def __init__(self, session: Any) -> None:
            self._session = session

        async def get_presence_audiences(
            self, user_ids: list[uuid.UUID]
        ) -> dict[uuid.UUID, list[uuid.UUID]]:
            audience_calls.append((self._session, user_ids))
            return {user_a: [viewer]}

    async def fake_publish(
        user_id: uuid.UUID,
        active: bool,
        last_seen: datetime,
        audience: list[uuid.UUID],
    ) -> None:
        published.append((user_id, active, last_seen, audience))

    db = _FakeDb(forbid_commit=True)
    pipe = _FakePipeline([1, _REDIS_TIME])
    _install_client(monkeypatch, _FakeClient(pipe))
    monkeypatch.setattr(presence_service, "ChatRepository", _FakeChatRepo)
    monkeypatch.setattr(presence_service, "publish_ws_hub_presence", fake_publish)
    monkeypatch.setattr(presence_service, "_record_available", True)

    await presence_service.apply_hub_report(
        cast(Any, db),
        [
            HubPresenceChange(user_id=user_a, session_ids=[], connected=True),
            HubPresenceChange(user_id=user_a, session_ids=[], connected=False),
        ],
    )

    assert len(pipe.zcount_calls) == 1
    assert audience_calls == [(db, [user_a])]
    assert published == [(user_a, True, _REDIS_STAMP, [viewer])]


@pytest.mark.asyncio
async def test_apply_hub_report_announces_offline_when_connected_user_left_record(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_a, viewer = uuid.uuid4(), uuid.uuid4()
    audience_calls: list[tuple[Any, list[uuid.UUID]]] = []
    published: list[tuple[uuid.UUID, bool, datetime, list[uuid.UUID]]] = []

    class _FakeChatRepo:
        def __init__(self, session: Any) -> None:
            self._session = session

        async def get_presence_audiences(
            self, user_ids: list[uuid.UUID]
        ) -> dict[uuid.UUID, list[uuid.UUID]]:
            audience_calls.append((self._session, user_ids))
            return {user_a: [viewer]}

    async def fake_publish(
        user_id: uuid.UUID,
        active: bool,
        last_seen: datetime,
        audience: list[uuid.UUID],
    ) -> None:
        published.append((user_id, active, last_seen, audience))

    db = _FakeDb(forbid_commit=True)
    pipe = _FakePipeline([0, _REDIS_TIME])
    _install_client(monkeypatch, _FakeClient(pipe))
    monkeypatch.setattr(presence_service, "ChatRepository", _FakeChatRepo)
    monkeypatch.setattr(presence_service, "publish_ws_hub_presence", fake_publish)
    monkeypatch.setattr(presence_service, "_record_available", True)

    await presence_service.apply_hub_report(
        cast(Any, db),
        [HubPresenceChange(user_id=user_a, session_ids=[], connected=True)],
    )

    assert audience_calls == [(db, [user_a])]
    assert published == [(user_a, False, _REDIS_STAMP, [viewer])]


@pytest.mark.asyncio
async def test_apply_hub_report_queries_audiences_only_for_announced_users(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    still_online, went_offline, came_online, viewer_a, viewer_b = (
        uuid.uuid4() for _ in range(5)
    )
    audience_calls: list[tuple[Any, list[uuid.UUID]]] = []
    published: list[tuple[uuid.UUID, bool, datetime, list[uuid.UUID]]] = []

    class _FakeChatRepo:
        def __init__(self, session: Any) -> None:
            self._session = session

        async def get_presence_audiences(
            self, user_ids: list[uuid.UUID]
        ) -> dict[uuid.UUID, list[uuid.UUID]]:
            audience_calls.append((self._session, user_ids))
            return {went_offline: [viewer_a], came_online: [viewer_b]}

    async def fake_publish(
        user_id: uuid.UUID,
        active: bool,
        last_seen: datetime,
        audience: list[uuid.UUID],
    ) -> None:
        published.append((user_id, active, last_seen, audience))

    db = _FakeDb(forbid_commit=True)
    pipe = _FakePipeline([2, 0, 1, _REDIS_TIME])
    _install_client(monkeypatch, _FakeClient(pipe))
    monkeypatch.setattr(presence_service, "ChatRepository", _FakeChatRepo)
    monkeypatch.setattr(presence_service, "publish_ws_hub_presence", fake_publish)
    monkeypatch.setattr(presence_service, "_record_available", True)

    await presence_service.apply_hub_report(
        cast(Any, db),
        [
            HubPresenceChange(user_id=still_online, session_ids=[], connected=False),
            HubPresenceChange(user_id=went_offline, session_ids=[], connected=False),
            HubPresenceChange(user_id=came_online, session_ids=[], connected=True),
        ],
    )

    assert audience_calls == [(db, [went_offline, came_online])]
    assert published == [
        (went_offline, False, _REDIS_STAMP, [viewer_a]),
        (came_online, True, _REDIS_STAMP, [viewer_b]),
    ]


@pytest.mark.asyncio
async def test_apply_hub_report_with_remaining_live_hub_does_not_query_audiences(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fail(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("audiences must not be queried when nothing is announced")

    async def async_fail(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("nothing must be published when nothing is announced")

    pipe = _FakePipeline([2, _REDIS_TIME])
    _install_client(monkeypatch, _FakeClient(pipe))
    monkeypatch.setattr(presence_service, "ChatRepository", fail)
    monkeypatch.setattr(presence_service, "publish_ws_hub_presence", async_fail)
    monkeypatch.setattr(presence_service, "_record_available", True)

    await presence_service.apply_hub_report(
        cast(Any, _FakeDb(forbid_commit=True)),
        [HubPresenceChange(user_id=uuid.uuid4(), session_ids=[], connected=False)],
    )
