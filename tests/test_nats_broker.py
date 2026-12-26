import asyncio
import contextlib
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from dishka import Provider, Scope, make_async_container, provide
from dishka.integrations.base import FromDishka

from app.core.nats_broker import NatsTaskBroker


@pytest.mark.anyio
async def test_nats_broker_connection_success():
    broker = NatsTaskBroker()
    mock_nc = AsyncMock()
    mock_nc.is_connected = True
    mock_js = AsyncMock()
    mock_nc.jetstream = MagicMock(return_value=mock_js)

    legacy_connect = AsyncMock(return_value=mock_nc)
    with (
        patch("app.core.nats_broker.nats.connect", new=legacy_connect),
        patch("app.core.nats_broker.NATS", return_value=mock_nc) as client_factory,
    ):
        await broker.connect()

        # Both source versions use the same controlled client.
        assert client_factory.call_count + legacy_connect.await_count == 1
        assert mock_nc.connect.await_count + legacy_connect.await_count == 1
        assert broker._nc is mock_nc
        assert broker._js is mock_js
        assert broker.is_connected is True

        # Idempotence: a second call is a no-op.
        await broker.connect()
        assert client_factory.call_count + legacy_connect.await_count == 1


@pytest.mark.anyio
async def test_nats_broker_connection_failure():
    broker = NatsTaskBroker()

    mock_nc = AsyncMock()
    mock_nc.connect.side_effect = ConnectionError("NATS connect error")

    async def legacy_connect_impl(*args: object, **kwargs: object) -> AsyncMock:
        await mock_nc.connect(*args, **kwargs)
        return mock_nc

    legacy_connect = AsyncMock(side_effect=legacy_connect_impl)
    with (
        patch("app.core.nats_broker.nats.connect", new=legacy_connect),
        patch("app.core.nats_broker.NATS", return_value=mock_nc) as client_factory,
    ):
        with pytest.raises(ConnectionError, match="NATS connect error"):
            await broker.connect()

        assert client_factory.call_count + legacy_connect.await_count == 1
        mock_nc.close.assert_awaited_once()
        assert broker._nc is None
        assert broker._js is None
        assert broker.is_connected is False


@pytest.mark.anyio
async def test_nats_broker_close():
    broker = NatsTaskBroker()
    mock_nc = AsyncMock()
    mock_nc.is_connected = True
    broker._nc = mock_nc
    broker._js = AsyncMock()

    await broker.close()
    mock_nc.close.assert_awaited_once()
    assert broker._nc is None
    assert broker._js is None


@pytest.mark.anyio
async def test_nats_broker_task_decorator():
    broker = NatsTaskBroker()

    @broker.task(name="test.my_task")
    async def dummy_task(x, y=1):
        return x + y

    # Test decorator registration
    assert "test.my_task" in broker._tasks
    assert broker._tasks["test.my_task"] is dummy_task.__wrapped__

    # Direct invocation runs function synchronously/normally
    import inspect

    assert inspect.iscoroutinefunction(dummy_task)
    result = await dummy_task(5, y=10)
    assert result == 15


@pytest.mark.anyio
async def test_nats_broker_enqueue_and_publish():
    broker = NatsTaskBroker()
    mock_js = AsyncMock()
    broker._js = mock_js

    # Test publish
    payload = {"event": "test"}
    await broker.publish("events.test", payload)
    mock_js.publish.assert_called_once()
    args, _ = mock_js.publish.call_args
    assert args[0] == "events.test"
    assert json.loads(args[1].decode()) == payload

    # Test enqueue
    mock_js.publish.reset_mock()
    task_id = await broker.enqueue("test.my_task", 5, y=10)
    assert task_id is not None
    mock_js.publish.assert_called_once()
    args, _ = mock_js.publish.call_args
    assert args[0] == "tasks.test.my_task"
    parsed_payload = json.loads(args[1].decode())
    assert parsed_payload["id"] == task_id
    assert parsed_payload["name"] == "test.my_task"
    assert parsed_payload["args"] == [5]
    assert parsed_payload["kwargs"] == {"y": 10}


@pytest.mark.anyio
async def test_nats_broker_publish_serializes_uuids_and_datetimes_via_json_codec():
    """NatsTaskBroker.publish must serialize UUID and datetime payloads."""
    from datetime import UTC, datetime
    from uuid import uuid4

    broker = NatsTaskBroker()
    mock_js = AsyncMock()
    broker._js = mock_js

    uid = uuid4()
    when = datetime(2026, 7, 1, 9, 0, 0, tzinfo=UTC)
    await broker.publish("events.uuid", {"id": uid, "occurred_at": when})

    mock_js.publish.assert_awaited_once()
    subject, body = mock_js.publish.call_args.args
    assert subject == "events.uuid"
    parsed = json.loads(body.decode("utf-8"))
    assert parsed["id"] == str(uid)
    assert parsed["occurred_at"] == when.isoformat()


@pytest.mark.anyio
async def test_nats_broker_publish_core():
    broker = NatsTaskBroker()

    # If not connected, publish_core should return early and not crash or connect
    with patch.object(broker, "connect", AsyncMock()) as mock_connect:
        await broker.publish_core("chat.message", {"msg": "hello"})
        mock_connect.assert_not_called()

    # If connected, call publish on client
    mock_nc = AsyncMock()
    mock_nc.is_connected = True
    broker._nc = mock_nc

    await broker.publish_core("chat.message", {"msg": "hello"})
    mock_nc.publish.assert_called_once()
    args, _ = mock_nc.publish.call_args
    assert args[0] == "chat.message"
    assert b"hello" in args[1]

    # Test nats.errors.Error (e.g., ConnectionClosedError) is caught gracefully
    import nats.errors

    mock_nc.publish.side_effect = nats.errors.ConnectionClosedError()
    await broker.publish_core("chat.message", {"msg": "hello"})  # Should not raise


@pytest.mark.anyio
async def test_nats_broker_run_worker(monkeypatch: pytest.MonkeyPatch):
    broker = NatsTaskBroker()
    mock_js = AsyncMock()
    broker._js = mock_js

    # Mock task to run
    task_called_with = None

    @broker.task(name="test.run_worker_task")
    async def my_worker_task(val):
        nonlocal task_called_with
        task_called_with = val

    # Setup subscription mock
    mock_sub = AsyncMock()
    mock_js.pull_subscribe.return_value = mock_sub

    # Mock messages to fetch
    # Message 1: invalid json
    msg1 = AsyncMock()
    msg1.data = b"invalid json"

    # Message 2: valid payload with non-existing task
    msg2 = AsyncMock()
    msg2.metadata = SimpleNamespace(num_delivered=1)
    msg2.data = json.dumps(
        {
            "id": "123",
            "name": "non_existing_task",
            "args": [],
            "kwargs": {},
            "trace_context": {},
        }
    ).encode()

    # Message 3: valid payload with existing task
    msg3 = AsyncMock()
    msg3.data = json.dumps(
        {
            "id": "456",
            "name": "test.run_worker_task",
            "args": [100],
            "kwargs": {},
            "trace_context": {},
        }
    ).encode()

    # Mock fetch to return batches, then raise CancelledError to stop the loop
    loop_count = 0

    async def mock_fetch(batch_size, timeout=5):
        nonlocal loop_count
        loop_count += 1
        if loop_count == 1:
            return [msg1, msg2, msg3]
        raise asyncio.CancelledError()

    mock_sub.fetch = mock_fetch

    # Mock set_app container
    mock_app = MagicMock()
    mock_app.state = MagicMock()
    # Dishka container mock
    mock_container = MagicMock()
    async_context = AsyncMock()
    mock_container.return_value = async_context
    mock_app.state.dishka_container = mock_container
    monkeypatch.setattr("app.core.nats_broker._app", mock_app)

    # Patch wrap_injection to just return the handler unmodified for testing simplicity
    with patch("dishka.integrations.base.wrap_injection", lambda func, **kwargs: func):
        try:
            await broker.run_worker()
        except asyncio.CancelledError:
            pass

        # Verification:
        # msg1 should have been acked (invalid json)
        msg1.ack.assert_called_once()
        # An unknown task stays recoverable for mixed-version deployments.
        msg2.nak.assert_awaited_once_with(delay=5.0)
        msg2.term.assert_not_awaited()
        # msg3 should have been executed and acked
        assert task_called_with == 100
        msg3.ack.assert_called_once()


@pytest.mark.anyio
async def test_worker_injects_an_awaited_dependency_into_an_async_task(
    monkeypatch: pytest.MonkeyPatch,
):
    """The application container is async: a task gets the object, not a coroutine."""

    class Greeting:
        pass

    class GreetingProvider(Provider):
        @provide(scope=Scope.REQUEST)
        async def greeting(self) -> Greeting:
            return Greeting()

    broker = NatsTaskBroker()
    broker._js = AsyncMock()
    received: list[tuple[int, object]] = []

    @broker.task(name="test.injected_task")
    async def injected_task(value: int, greeting: FromDishka[Greeting]):
        received.append((value, greeting))

    message = AsyncMock()
    message.metadata = SimpleNamespace(num_delivered=1)
    message.data = json.dumps(
        {
            "id": "789",
            "name": "test.injected_task",
            "args": [7],
            "kwargs": {},
            "trace_context": {},
        }
    ).encode()

    subscription = AsyncMock()
    subscription.fetch.side_effect = [[message], asyncio.CancelledError()]
    broker._js.pull_subscribe.return_value = subscription

    container = make_async_container(GreetingProvider())
    app = SimpleNamespace(state=SimpleNamespace(dishka_container=container))
    monkeypatch.setattr("app.core.nats_broker._app", app)
    try:
        with contextlib.suppress(asyncio.CancelledError):
            await broker.run_worker()
    finally:
        await container.close()

    assert [value for value, _ in received] == [7]
    assert isinstance(received[0][1], Greeting)
    message.ack.assert_awaited_once()
