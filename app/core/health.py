"""
SpiceDB health check utility.

Provides reachability probes for SpiceDB gRPC connectivity.
"""

from __future__ import annotations

import asyncio
import time
from inspect import isawaitable


async def check_spicedb_health(timeout_s: float = 2.0) -> tuple[str, float]:
    """
    Perform a reachability probe for SpiceDB.

    Returns:
        tuple[status, latency_ms]
    """
    from app.core.spicedb import get_async_spicedb_channel

    start = time.perf_counter()
    channel_gen = get_async_spicedb_channel()
    try:
        channel = await anext(channel_gen)
        if channel is None:
            return "disabled", 0.0

        import grpc

        # Perform a low-level check (e.g. check channel state or hit local health if exists)
        # Authzed SpiceDB usually mirrors gRPC Health Checking Protocol
        # But for absolute perfection, we just check if we can at least ping the channel.
        # We'll use the 'experimental' watch or just check ready state to avoid side effects.
        try:
            await asyncio.wait_for(
                channel.channel_ready(),  # type: ignore[attr-defined]
                timeout=timeout_s,
            )
            status = "ok"
        except (TimeoutError, grpc.RpcError):
            status = "error"

        latency_ms = (time.perf_counter() - start) * 1000.0
        return status, latency_ms
    except (
        Exception
    ):  # RZ-22-01-JUSTIFIED: health probe — SpiceDB probe reports error for any failure
        latency_ms = (time.perf_counter() - start) * 1000.0
        return "error", latency_ms
    finally:
        aclose = getattr(channel_gen, "aclose", None)
        if callable(aclose):
            maybe_coro = aclose()
            if isawaitable(maybe_coro):
                await maybe_coro


__all__ = ["check_spicedb_health"]
