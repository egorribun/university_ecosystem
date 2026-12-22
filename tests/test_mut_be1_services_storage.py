"""Behaviour tests for surviving mutants in ``app.services.storage``."""

from __future__ import annotations

import asyncio
import contextvars
from collections.abc import Callable

import pytest

from app.services.storage import S3Storage


@pytest.mark.asyncio
async def test_probe_bucket_enforces_read_timeout_when_head_bucket_stalls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    loop = asyncio.get_running_loop()
    real_call_at = loop.call_at
    now = loop.time()
    scheduled: list[
        tuple[float, asyncio.TimerHandle, Callable[..., object], tuple[object, ...]]
    ] = []

    def fake_time() -> float:
        return now

    def tracking_call_at(
        when: float,
        callback: Callable[..., object],
        *args: object,
        context: contextvars.Context | None = None,
    ) -> asyncio.TimerHandle:
        handle = real_call_at(when, callback, *args, context=context)
        scheduled.append((when, handle, callback, args))
        return handle

    monkeypatch.setattr(loop, "time", fake_time)
    monkeypatch.setattr(loop, "call_at", tracking_call_at)

    class _StallingS3Client:
        async def head_bucket(self, *, Bucket: str) -> None:
            nonlocal now
            assert Bucket == "uploads"
            now += 15.0
            for when, handle, callback, args in list(scheduled):
                if when <= now and not handle.cancelled():
                    handle.cancel()
                    callback(*args)
            gate: asyncio.Future[None] = loop.create_future()

            def finish_gate() -> None:
                if not gate.done():
                    gate.set_result(None)

            loop.call_soon(finish_gate)
            await gate

    backend = S3Storage(bucket="uploads", client=_StallingS3Client())

    with pytest.raises(TimeoutError):
        await backend.probe_bucket()
