"""SpiceDB client provider.

Provides two interfaces:
- ``get_spicedb_client()``: legacy synchronous authzed.Client, kept for any
  remaining sync callers (CLI, management commands).
- ``get_async_spicedb_channel()``: async-native grpc.aio.Channel for use in
  FastAPI route handlers and async services. Calling synchronous gRPC stubs
  inside the asyncio event loop blocks the entire process — this factory
  resolves that P0 issue (audit 2026-02-26).
"""

from __future__ import annotations

import asyncio
import os
import threading
from collections.abc import AsyncIterator, Awaitable, Callable, Sequence
from functools import lru_cache
from urllib.parse import urlparse

import grpc
from authzed.api.v1 import Client, InsecureClient

from app.core.config import settings
from app.core.logging import get_logger

logger = get_logger(__name__)


def _parse_endpoint(raw_endpoint: str) -> tuple[str, int, bool]:
    """Return (host, port, use_ssl) from a raw SpiceDB endpoint string."""
    if "://" not in raw_endpoint:
        parsed = urlparse(f"grpc://{raw_endpoint}")
        host: str = parsed.hostname or raw_endpoint
        port: int = parsed.port or 50051
    else:
        parsed = urlparse(raw_endpoint)
        host = parsed.hostname or "localhost"
        port = parsed.port or (443 if parsed.scheme == "https" else 50051)
    # A bare endpoint is read as ``grpc://``, which does not ask for TLS itself.
    use_ssl = parsed.scheme in ("https", "grpcs")

    allow_insecure = str(os.getenv("SPICEDB_INSECURE")).lower() == "true"
    # Force TLS unless explicitly opted out — plaintext transmits the PSK in clear.
    use_ssl = use_ssl or not allow_insecure
    return host, port, use_ssl


def _format_target(host: str, port: int) -> str:
    """Preserve IPv6 host boundaries in a gRPC host:port target."""
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    return f"{host}:{port}"


# ---------------------------------------------------------------------------
# Synchronous client (legacy, kept for CLI / management commands only)
# ---------------------------------------------------------------------------


class SpiceDBClient:
    """Synchronous SpiceDB client wrapper using authzed-python.

    DO NOT use inside async route handlers — use get_async_spicedb_channel().
    """

    def __init__(self) -> None:
        self.client: Client | None = None
        self._token = settings.spicedb_preshared_key
        self._endpoint = settings.spicedb_endpoint

    def _init_client(self) -> Client:
        if self.client:
            return self.client

        if not self._token:
            logger.warning(
                "SPICEDB_PRESHARED_KEY is not set. SpiceDB integration will fail."
            )

        host, port, use_ssl = _parse_endpoint(self._endpoint)
        target = _format_target(host, port)

        if use_ssl:
            from grpcutil import bearer_token_credentials

            logger.info("SpiceDB (sync): connecting with TLS to %s", target)
            self.client = Client(
                target=target,
                credentials=bearer_token_credentials(self._token),
            )
        else:
            logger.warning(
                "SpiceDB (sync): connecting WITHOUT TLS to %s. "
                "Only acceptable in local dev (SPICEDB_INSECURE=true).",
                target,
            )
            self.client = InsecureClient(target=target, token=self._token)
        return self.client

    def get_client(self) -> Client:
        return self._init_client()


@lru_cache
def get_spicedb_client() -> Client:
    """Singleton synchronous SpiceDB client — CLI / management use only."""
    return SpiceDBClient().get_client()


# ---------------------------------------------------------------------------
# Async channel factory (for use in FastAPI route handlers and async services)
# Audit 2026-02-26 — replaces the blocking sync gRPC call in rbac.py
# ---------------------------------------------------------------------------


class _BearerTokenMetadata:
    def __init__(self, token: str) -> None:
        self._token = token

    def _authorize(
        self, details: grpc.aio.ClientCallDetails
    ) -> grpc.aio.ClientCallDetails:
        # Keep duplicate and binary application metadata, without mutating the
        # caller's Metadata object. The channel's configured PSK owns auth.
        metadata = grpc.aio.Metadata(
            ("authorization", f"Bearer {self._token}"),
            *(item for item in (details.metadata or ()) if item[0] != "authorization"),
        )
        return details._replace(metadata=metadata)


class _UnaryBearerTokenInterceptor(
    _BearerTokenMetadata,
    grpc.aio.UnaryUnaryClientInterceptor,  # type: ignore[misc]  # grpcio has no py.typed marker.
):
    async def intercept_unary_unary[Request, Response](
        self,
        continuation: Callable[
            [grpc.aio.ClientCallDetails, Request],
            Awaitable[grpc.aio.UnaryUnaryCall[Request, Response]],
        ],
        client_call_details: grpc.aio.ClientCallDetails,
        request: Request,
    ) -> grpc.aio.UnaryUnaryCall[Request, Response]:
        return await continuation(self._authorize(client_call_details), request)


class _StreamBearerTokenInterceptor(
    _BearerTokenMetadata,
    grpc.aio.UnaryStreamClientInterceptor,  # type: ignore[misc]  # grpcio has no py.typed marker.
):
    async def intercept_unary_stream[Request, Response](
        self,
        continuation: Callable[
            [grpc.aio.ClientCallDetails, Request],
            Awaitable[grpc.aio.UnaryStreamCall[Request, Response]],
        ],
        client_call_details: grpc.aio.ClientCallDetails,
        request: Request,
    ) -> grpc.aio.UnaryStreamCall[Request, Response]:
        return await continuation(self._authorize(client_call_details), request)


def create_async_spicedb_channel(
    target: str,
    token: str,
    *,
    use_ssl: bool,
    options: Sequence[tuple[str, int]] | None = None,
) -> grpc.aio.Channel:
    """Authenticate unary and server-streaming RPCs on either transport.

    Plaintext is only selected after the existing explicit dev-mode opt-in.
    Call credentials require TLS or a local-only transport, so remote dev
    services need metadata interceptors. Keep the interceptor kinds separate:
    grpc.aio registers only the first matching kind of each instance.
    """
    if use_ssl:
        from grpcutil import bearer_token_credentials

        return grpc.aio.secure_channel(
            target, bearer_token_credentials(token), options=options
        )
    return grpc.aio.insecure_channel(
        target,
        options=options,
        interceptors=[
            _UnaryBearerTokenInterceptor(token),
            _StreamBearerTokenInterceptor(token),
        ],
    )


_global_channel: grpc.aio.Channel | None = None
# _global_channel_lock must be initialised lazily — asyncio.Lock
# created at module-import time binds to the importing thread's event loop and
# raises "attached to a different loop" in test suites that spin up their own
# loops.  Lazy init mirrors the pattern used for _registry_lock in
# circuit_breaker.py.
_global_channel_lock: asyncio.Lock | None = None
_global_channel_alloc_lock = threading.Lock()


def _get_channel_lock() -> asyncio.Lock:
    global _global_channel_lock
    if _global_channel_lock is None:
        with _global_channel_alloc_lock:
            if _global_channel_lock is None:
                _global_channel_lock = asyncio.Lock()  # Lazy creation
    return _global_channel_lock


async def acquire_shared_spicedb_channel() -> grpc.aio.Channel:
    """Return the process-wide grpc.aio.Channel, opening it on first use.

    Request authorisation (``SpiceDBProvider``), the ``/healthz`` diagnostics
    probe (through ``get_async_spicedb_channel``) and non-request code such as
    the relationship writers and backfill scripts, which cannot use Dishka
    scopes, share this one channel. The permission Watch stream is the
    exception: it opens a channel of its own per stream.

    Whichever caller comes first opens the channel; nothing warms it at
    startup, so the first authorised request opens it itself unless a probe or
    writer ran earlier. Callers only borrow it. In the API process the lifespan
    shutdown closes it through ``close_global_spicedb_channel`` after the Dishka
    container; the backfill scripts close it themselves. The standalone
    ``app.worker`` does not acquire it today and does not close it.
    """
    global _global_channel

    # Acquire the lock only for channel initialisation; release it
    # before the channel is handed out so the lock is never held by callers.
    if _global_channel is None:
        async with _get_channel_lock():
            if _global_channel is None:
                host, port, use_ssl = _parse_endpoint(settings.spicedb_endpoint)
                target = _format_target(host, port)
                token = settings.spicedb_preshared_key

                _KEEPALIVE_OPTIONS = [
                    ("grpc.keepalive_time_ms", 10_000),
                    ("grpc.keepalive_timeout_ms", 5_000),
                    ("grpc.keepalive_permit_without_calls", 1),
                    ("grpc.max_reconnect_backoff_ms", 5_000),
                    ("grpc.http2.min_time_between_pings_ms", 10_000),
                ]

                _global_channel = create_async_spicedb_channel(
                    target, token, use_ssl=use_ssl, options=_KEEPALIVE_OPTIONS
                )

                logger.info(
                    "SpiceDB shared channel opened: %s (ssl=%s)", target, use_ssl
                )

    channel = _global_channel
    if channel is None:
        raise RuntimeError("SpiceDB async channel is unavailable")
    return channel


async def get_async_spicedb_channel() -> AsyncIterator[object]:
    """Yield an async-native grpc.aio.Channel for the duration of a request.

    The channel is yielded from a global singleton to properly utilize HTTP/2
    multiplexing across all requests and avoid connection thrashing.
    """
    # The lock is released inside acquire_shared_spicedb_channel before the
    # yield, so no lock is held during request processing.
    yield await acquire_shared_spicedb_channel()


async def close_global_spicedb_channel() -> None:
    """Close the shared SpiceDB async channel. Must be called during app shutdown.

    Safe to call repeatedly: a second call finds no channel and does nothing.
    The shared reference is dropped before the close is awaited, so a failing
    ``close()`` propagates its error but never leaves a closed channel for later
    callers; the next acquire opens a fresh one.
    """
    global _global_channel
    # Hold the lock across the detach and the close so a concurrent
    # acquire_shared_spicedb_channel() waits instead of seeing a half-closed channel.
    async with _get_channel_lock():
        channel = _global_channel
        if channel is not None:
            _global_channel = None
            await channel.close()
            logger.info("SpiceDB shared channel closed")
