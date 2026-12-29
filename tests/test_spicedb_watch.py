import asyncio
import re
import time
from pathlib import Path
from unittest.mock import ANY, AsyncMock, MagicMock, patch

import pytest
from structlog.testing import capture_logs

from app.core.spicedb_watch import (
    _INHERITING_TYPES,
    _invalidate_for_update,
    _watch_once,
    get_watch_task_age,
    start_permission_watch,
)


@pytest.mark.anyio
async def test_invalidate_for_update_full_pipeline():
    # Cache format: (user_id, resource_type, resource_id, permission, ...) -> (result, timestamp)
    cache = {
        ("user-1", "document", "doc-123", "read", "tenant-1", "campus-1"): (
            True,
            time.monotonic(),
        ),
        ("user-1", "document", "doc-123", "write", "tenant-1", "campus-1"): (
            False,
            time.monotonic(),
        ),
        ("user-2", "document", "doc-123", "read", "tenant-1", "campus-1"): (
            True,
            time.monotonic(),
        ),
        ("user-1", "folder", "fold-456", "read", "tenant-1", "campus-1"): (
            True,
            time.monotonic(),
        ),
    }

    # Mock relationship update object (user deletion triggers full revocation)
    from authzed.api.v1 import RelationshipUpdate

    mock_update = MagicMock()
    mock_update.operation = RelationshipUpdate.OPERATION_DELETE
    mock_update.relationship.resource.object_type = "document"
    mock_update.relationship.resource.object_id = "doc-123"
    mock_update.relationship.subject.object.object_type = "user"
    mock_update.relationship.subject.object.object_id = "user-1"

    mock_redis_cache = AsyncMock()
    mock_ws_client = AsyncMock()

    with (
        patch("app.deps.cache.get_cache", return_value=mock_redis_cache),
        patch("app.services.ws_hub_client._get_client", return_value=mock_ws_client),
    ):
        await _invalidate_for_update(mock_update, cache)

        # 1. Local cache check
        assert (
            "user-1",
            "document",
            "doc-123",
            "read",
            "tenant-1",
            "campus-1",
        ) not in cache
        assert (
            "user-1",
            "document",
            "doc-123",
            "write",
            "tenant-1",
            "campus-1",
        ) not in cache
        assert (
            "user-2",
            "document",
            "doc-123",
            "read",
            "tenant-1",
            "campus-1",
        ) in cache
        assert ("user-1", "folder", "fold-456", "read", "tenant-1", "campus-1") in cache

        # 2. Redis cache invalidation check
        mock_redis_cache.invalidate.assert_called_once_with(
            "auth:perms:user-1*", "auth:perms:user-1"
        )

        # 3. NATS disconnect control event check
        mock_ws_client.publish_control_event.assert_called_once_with(
            user_id="user-1",
            action="disconnect",
            reason="access_revoked",
        )

    # Should handle malformed update shapes gracefully
    malformed_update = MagicMock()
    del malformed_update.relationship
    # Should not raise exception
    await _invalidate_for_update(malformed_update, cache)


@pytest.mark.anyio
async def test_update_diagnostics_omit_object_identifiers():
    from authzed.api.v1 import RelationshipUpdate

    update = MagicMock(name="permission-update")
    update.operation = RelationshipUpdate.OPERATION_DELETE
    update.relationship.resource.object_type = "document"
    update.relationship.resource.object_id = "private-document"
    update.relationship.subject.object.object_type = "user"
    update.relationship.subject.object.object_id = "private-account"
    cache = {("private-account", "document", "private-document", "read"): (True, 0)}
    redis = AsyncMock()
    redis.invalidate.side_effect = ConnectionError("cache backend detail")
    ws_client = AsyncMock()
    ws_client.publish_control_event.side_effect = TimeoutError("broker detail")

    with (
        patch("app.deps.cache.get_cache", return_value=redis),
        patch("app.services.ws_hub_client._get_client", return_value=ws_client),
        capture_logs() as logs,
    ):
        await _invalidate_for_update(update, cache)
        await _invalidate_for_update({"object_id": "private-document"}, cache)

    assert cache == {}
    assert [(log["event"], log["log_level"]) for log in logs] == [
        ("SpiceDB Watch: evicted local cache entries", "debug"),
        ("SpiceDB Watch: failed to invalidate Redis authorization cache", "warning"),
        ("SpiceDB Watch: failed to publish NATS control disconnect event", "warning"),
        ("SpiceDB Watch: unrecognised update shape", "debug"),
    ]
    assert logs[0]["entry_count"] == 1
    assert logs[1]["error_type"] == "ConnectionError"
    assert logs[2]["error_type"] == "TimeoutError"
    assert logs[3]["update_type"] == "dict"
    rendered = repr(logs)
    for detail in (
        "private-account",
        "private-document",
        "cache backend detail",
        "broker detail",
        "exc_info",
    ):
        assert detail not in rendered


@pytest.mark.anyio
async def test_watch_once_insecure():
    mock_channel = AsyncMock()
    mock_stub = MagicMock()

    # Mock response generator for stub.Watch
    from authzed.api.v1 import RelationshipUpdate

    mock_response = MagicMock()
    mock_update = MagicMock()
    mock_update.operation = RelationshipUpdate.OPERATION_DELETE
    mock_update.relationship.resource.object_type = "document"
    mock_update.relationship.resource.object_id = "doc-789"
    mock_update.relationship.subject.object.object_type = "user"
    mock_update.relationship.subject.object.object_id = "user-abc"
    mock_response.updates = [mock_update]

    async def mock_watch_stream(*args, **kwargs):
        yield mock_response

    mock_stub.Watch = mock_watch_stream

    # Setup cache
    cache = {("user-abc", "document", "doc-789", "read"): (True, time.monotonic())}

    with patch("grpc.aio.insecure_channel", return_value=mock_channel) as mock_insecure:
        with patch("authzed.api.v1.WatchServiceStub", return_value=mock_stub):
            with patch("app.auth.rbac._permission_cache", cache):
                await _watch_once(
                    token="key", host="localhost", port=50051, use_ssl=False
                )

                mock_insecure.assert_called_once_with(
                    "localhost:50051", options=None, interceptors=ANY
                )
                assert ("user-abc", "document", "doc-789", "read") not in cache
                mock_channel.close.assert_called_once()


@pytest.mark.anyio
async def test_watch_once_secure():
    mock_channel = AsyncMock()
    mock_stub = MagicMock()

    async def empty_generator(*args, **kwargs):
        if False:
            yield

    mock_stub.Watch = empty_generator

    with patch("grpc.aio.secure_channel", return_value=mock_channel) as mock_secure:
        with patch(
            "grpcutil.bearer_token_credentials", return_value=MagicMock()
        ) as mock_creds:
            with patch("authzed.api.v1.WatchServiceStub", return_value=mock_stub):
                await _watch_once(
                    token="secret-token", host="localhost", port=50051, use_ssl=True
                )

                mock_secure.assert_called_once()
                mock_creds.assert_called_once_with("secret-token")
                mock_channel.close.assert_called_once()


@pytest.mark.anyio
async def test_start_permission_watch_disabled(caplog):
    # If spicedb_endpoint is not set, start_permission_watch returns early
    with (
        patch("app.core.spicedb_watch.settings") as mock_settings,
        patch(
            "app.core.spicedb_watch._watch_once", new_callable=AsyncMock
        ) as watch_once,
        patch("app.core.spicedb_watch.logger.info") as info,
    ):
        mock_settings.spicedb_endpoint = ""
        mock_settings.spicedb_preshared_key = ""

        assert (await start_permission_watch()) is None

    watch_once.assert_not_awaited()
    info.assert_called_once_with("SpiceDB Watch: disabled (no endpoint/key configured)")


@pytest.mark.anyio
async def test_start_permission_watch_loop():
    # Setup config
    with patch("app.core.spicedb_watch.settings") as mock_settings:
        mock_settings.spicedb_endpoint = "localhost:50051"
        mock_settings.spicedb_preshared_key = "secret"

        # Mock cache to clear
        cache = {("user", "doc", "1", "read"): (True, time.monotonic())}

        # _watch_once fails on first call, raises CancelledError on second call
        call_count = 0

        async def mock_watch(*args, **kwargs):
            nonlocal call_count
            call_count += 1
            if call_count == 1:
                raise ValueError("connection error")
            raise asyncio.CancelledError()

        with patch("app.core.spicedb_watch._watch_once", side_effect=mock_watch):
            with patch("app.auth.rbac._permission_cache", cache):
                with (
                    patch("asyncio.sleep", new_callable=AsyncMock) as mock_sleep,
                    capture_logs() as logs,
                ):
                    await start_permission_watch()
                    warnings = [log for log in logs if log["log_level"] == "warning"]
                    assert warnings == [
                        {
                            "event": "SpiceDB Watch: stream error, reconnecting",
                            "error_type": "ValueError",
                            "retry_delay_seconds": 1.0,
                            "log_level": "warning",
                        }
                    ]

                    # On connection error, cache should be cleared
                    assert len(cache) == 0
                    # Reconnect backoff sleep was called
                    mock_sleep.assert_called_once_with(1.0)


def test_get_watch_task_age():
    # Empty cache
    with patch("app.auth.rbac._permission_cache", {}):
        assert get_watch_task_age() is None

    # Cache with entries
    now = time.monotonic()
    cache = {
        ("user1", "resource", "1", "perm"): (True, now - 10.0),
        ("user2", "resource", "2", "perm"): (True, now - 5.0),
    }
    with patch("app.auth.rbac._permission_cache", cache):
        age = get_watch_task_age()
        assert age is not None
        # Age should correspond to oldest timestamp (now - 10.0) -> approx 10 seconds
        assert 9.0 <= age <= 11.0


@pytest.mark.anyio
async def test_permission_grant_touch_evicts_caches_without_disconnecting_user():
    """OPERATION_TOUCH/CREATE grants must NOT disconnect user WebSockets."""
    from authzed.api.v1 import RelationshipUpdate

    cache = {
        ("user-1", "chat", "chat-1", "read", "tenant-1", "campus-1"): (
            False,
            time.monotonic(),
        ),
    }
    mock_update = MagicMock()
    mock_update.operation = RelationshipUpdate.OPERATION_TOUCH
    mock_update.relationship.resource.object_type = "chat"
    mock_update.relationship.resource.object_id = "chat-1"
    mock_update.relationship.subject.object.object_type = "user"
    mock_update.relationship.subject.object.object_id = "user-1"

    mock_redis_cache = AsyncMock()
    mock_ws_client = AsyncMock()

    with (
        patch("app.deps.cache.get_cache", return_value=mock_redis_cache),
        patch("app.services.ws_hub_client._get_client", return_value=mock_ws_client),
    ):
        await _invalidate_for_update(mock_update, cache)

    assert cache == {}
    mock_redis_cache.invalidate.assert_awaited_once_with(
        "auth:perms:user-1*", "auth:perms:user-1"
    )
    mock_ws_client.publish_control_event.assert_not_awaited()


@pytest.mark.anyio
async def test_non_user_subject_delete_evicts_resource_caches_without_disconnect():
    """Deleting a non-user subject (e.g. group) must not emit WS disconnect."""
    from authzed.api.v1 import RelationshipUpdate

    cache = {
        ("user-1", "chat", "chat-9", "read"): (True, time.monotonic()),
        ("user-2", "chat", "chat-9", "read"): (True, time.monotonic()),
        ("user-1", "chat", "chat-other", "read"): (True, time.monotonic()),
    }
    mock_update = MagicMock()
    mock_update.operation = RelationshipUpdate.OPERATION_DELETE
    mock_update.relationship.resource.object_type = "chat"
    mock_update.relationship.resource.object_id = "chat-9"
    mock_update.relationship.subject.object.object_type = "group"
    mock_update.relationship.subject.object.object_id = "group-42"

    mock_redis_cache = AsyncMock()
    mock_ws_client = AsyncMock()

    with (
        patch("app.deps.cache.get_cache", return_value=mock_redis_cache),
        patch("app.services.ws_hub_client._get_client", return_value=mock_ws_client),
    ):
        await _invalidate_for_update(mock_update, cache)

    assert ("user-1", "chat", "chat-9", "read") not in cache
    assert ("user-2", "chat", "chat-9", "read") not in cache
    assert ("user-1", "chat", "chat-other", "read") in cache
    mock_redis_cache.invalidate.assert_awaited_once_with("auth:perms:*:chat-9")
    mock_ws_client.publish_control_event.assert_not_awaited()


def _inheriting_types_of_the_schema() -> dict[str, set[str]]:
    source = (Path(__file__).resolve().parents[1] / "schema.zed").read_text(
        encoding="utf-8"
    )
    children: dict[str, set[str]] = {}
    for name, body in re.findall(r"definition (\w+) \{(.*?)\}", source, re.DOTALL):
        for subject in re.findall(r"relation \w+: (\w+)", body):
            if subject != "user":
                children.setdefault(subject, set()).add(name)

    def reach(name: str) -> set[str]:
        found = set(children.get(name, ()))
        for child in children.get(name, ()):
            found |= reach(child)
        return found

    return {name: reach(name) for name in children}


def test_the_inheriting_types_follow_the_schema():
    assert {
        name: set(types) for name, types in _INHERITING_TYPES.items()
    } == _inheriting_types_of_the_schema()


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("resource", "subject", "evicted"),
    [
        (
            ("semester", "current"),
            ("user", "u1"),
            {("u1", "event", "e1"), ("u1", "group", "g1")},
        ),
        (
            ("course", "c1"),
            ("campus", "x"),
            {("u1", "group", "g1"), ("u2", "group", "g1")},
        ),
    ],
    ids=["a-parent-grant-of-one-user", "a-structural-edge"],
)
async def test_a_change_on_a_parent_drops_what_is_inherited_from_it(
    resource, subject, evicted
):
    cached = [
        (user, kind, ident)
        for user in ("u1", "u2")
        for kind, ident in (("event", "e1"), ("group", "g1"), ("tenant", "t1"))
    ]
    if resource[0] == "course":
        cached = [key for key in cached if key[1] != "event"]
    cache = {(*key, "view", "", ""): (True, time.monotonic()) for key in cached}
    update = MagicMock()
    update.operation = 2  # OPERATION_TOUCH: no disconnect event
    update.relationship.resource.object_type = resource[0]
    update.relationship.resource.object_id = resource[1]
    update.relationship.subject.object.object_type = subject[0]
    update.relationship.subject.object.object_id = subject[1]

    with patch("app.deps.cache.get_cache", return_value=AsyncMock()):
        await _invalidate_for_update(update, cache)

    assert {key[:3] for key in cache} == set(cached) - evicted
