from __future__ import annotations

from unittest.mock import AsyncMock

import pytest

from app.core.nats_broker import NatsTaskBroker


async def test_nats_task_enqueue_still_rejects_unsupported_payload_objects() -> None:
    broker = NatsTaskBroker()
    jetstream = AsyncMock()
    broker._js = jetstream

    with pytest.raises(TypeError):
        await broker.enqueue("test.unsupported", object())

    jetstream.publish.assert_not_awaited()
