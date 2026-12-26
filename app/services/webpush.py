from __future__ import annotations

import asyncio
import hmac
import http.client
import io
import ipaddress
import json
import logging
import re
import socket
import time
import uuid
from base64 import urlsafe_b64encode
from collections.abc import Callable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextvars import ContextVar, copy_context
from copy import deepcopy
from dataclasses import dataclass, field
from datetime import UTC, datetime
from functools import cache
from hashlib import sha256
from threading import Lock
from typing import (
    TYPE_CHECKING,
    Any,
    Final,
    Literal,
    cast,
)
from urllib.parse import urlparse
from weakref import ReferenceType, WeakKeyDictionary, ref

import requests
from pywebpush import WebPushException, webpush
from requests.adapters import HTTPAdapter
from sqlalchemy import and_, create_engine, delete, func, or_, update
from sqlalchemy.engine import URL, Engine, make_url
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import sessionmaker

from app.core.chat_notification_keys import CHAT_MESSAGE_NOTIFICATION_TYPE
from app.core.config import settings
from app.core.database import async_session
from app.core.localization import resolve_locale, translate
from app.core.logging import get_logger
from app.core.ssrf import (
    is_blocked_ip,
    validate_and_resolve,
    validate_public_https_url,
)
from app.models import PushSubscription

if TYPE_CHECKING:
    from ssl import SSLContext
    from typing import NotRequired, TypedDict

    from requests.adapters import _HostParams
    from sqlalchemy.orm import Session

    class _PinnedPoolKwargs(TypedDict):
        ssl_context: NotRequired[SSLContext]
        ca_certs: NotRequired[str]
        ca_cert_dir: NotRequired[str]
        cert_reqs: Literal["CERT_REQUIRED", "CERT_NONE"]
        cert_file: NotRequired[str]
        key_file: NotRequired[str]
        assert_hostname: str
        server_hostname: str


_WebPushErrorStage = Literal[
    "endpoint_url_validation",
    "endpoint_host_validation",
    "dns_resolution",
    "resolved_address_validation",
    "pinned_session_creation",
    "webpush_request",
]

logger = get_logger(__name__)
_URL_IN_ERROR_RE = re.compile(r"https?://[^\s<>\"']+", re.IGNORECASE)
_MISSING_BINDING_VERSION = object()

# Defer URL computation until first use so that importing this module
# does not immediately read settings or touch the database driver.
_sync_url_cache: URL | None = None


def _get_sync_url() -> URL:
    """Return the synchronous SQLAlchemy URL, computed lazily on first call."""
    global _sync_url_cache
    if _sync_url_cache is None:
        url = make_url(settings.database_url)
        if url.drivername.endswith("+asyncpg"):
            url = url.set(drivername="postgresql+psycopg")
        elif url.drivername.endswith("+aiosqlite"):
            url = url.set(drivername="sqlite")
        _sync_url_cache = url
    return _sync_url_cache


_sync_engine: Engine | None = None
_Session: sessionmaker[Session] | None = None
_sync_init_lock = Lock()


# One send, from the name lookup to the last header of the answer, ends within
# this. A per-wait timeout of the HTTP client bounds nothing of the kind: an
# answer sent one byte at a time keeps every single wait short. The limit is
# below _PUSH_CALL_TIMEOUT_SECONDS, so a send that has started ends by itself
# before its caller gives up.
_PUSH_SEND_DEADLINE_SECONDS = 10.0


class PushDeadlineExceeded(requests.exceptions.Timeout):
    """A send used up its time; ``request_sent`` says whether it may have arrived."""

    def __init__(self, *, request_sent: bool) -> None:
        super().__init__("push delivery deadline exceeded")
        self.request_sent = request_sent


@dataclass(slots=True)
class _SendDeadline:
    """The limit of one send, read by the transport before each of its waits."""

    ends_at: float
    request_sent: bool = False

    @property
    def expired(self) -> bool:
        return time.monotonic() >= self.ends_at

    def remaining(self) -> float:
        left = self.ends_at - time.monotonic()
        if left <= 0:
            raise TimeoutError("push delivery deadline exceeded")
        return left


_send_deadline: ContextVar[_SendDeadline] = ContextVar("webpush_send_deadline")


class _DeadlineReader(io.RawIOBase):
    """Read a socket so that all reads together stay within the deadline."""

    def __init__(self, sock: socket.socket, deadline: _SendDeadline) -> None:
        super().__init__()
        self._sock = sock
        self._deadline = deadline
        self._stream = sock.makefile("rb", buffering=0)

    def readable(self) -> bool:
        return True

    def readinto(self, buffer: Any) -> int | None:
        self._sock.settimeout(self._deadline.remaining())
        return self._stream.readinto(buffer)

    def close(self) -> None:
        self._stream.close()
        super().close()


class _DeadlineResponse(http.client.HTTPResponse):
    """An answer whose status line and headers are read within the deadline."""

    def __init__(self, sock: socket.socket, *args: Any, **kwargs: Any) -> None:
        super().__init__(sock, *args, **kwargs)
        self.fp.close()
        self.fp = io.BufferedReader(_DeadlineReader(sock, _send_deadline.get()))


if TYPE_CHECKING:

    class _ConnectionBase(http.client.HTTPConnection):
        def _new_conn(self) -> socket.socket: ...

else:
    _ConnectionBase = object


class _DeadlineWaits(_ConnectionBase):
    """Give each wait of a connection only the time that the send has left."""

    response_class = _DeadlineResponse

    def _new_conn(self) -> socket.socket:
        deadline = _send_deadline.get()
        self.timeout = deadline.remaining()
        sock = super()._new_conn()
        # The TLS handshake that follows runs under this limit. It is never
        # zero, which would make the socket non-blocking.
        sock.settimeout(max(deadline.ends_at - time.monotonic(), 0.001))
        return sock

    def send(self, data: Any) -> None:
        if self.sock is not None:
            self.sock.settimeout(_send_deadline.get().remaining())
        super().send(data)

    def getresponse(self) -> http.client.HTTPResponse:
        # The whole request is out: the provider may act on it from here on.
        _send_deadline.get().request_sent = True
        return super().getresponse()


@cache
def _deadline_pool_class(pool_class: Any) -> Any:
    """A pool class of the HTTP library of requests, with connections on time."""
    connection_class = type(
        "_DeadlineConnection", (_DeadlineWaits, pool_class.ConnectionCls), {}
    )
    return type("_DeadlinePool", (pool_class,), {"ConnectionCls": connection_class})


class _DeadlineAdapter(HTTPAdapter):
    """An HTTP adapter whose connections stop at the deadline of the send."""

    def init_poolmanager(self, *args: Any, **kwargs: Any) -> None:
        super().init_poolmanager(*args, **kwargs)
        self.poolmanager.pool_classes_by_scheme = {
            scheme: _deadline_pool_class(pool_class)
            for scheme, pool_class in self.poolmanager.pool_classes_by_scheme.items()
        }


class _PinnedHTTPSAdapter(_DeadlineAdapter):
    """Route one HTTPS origin to an address validated immediately beforehand."""

    def __init__(
        self,
        *,
        hostname: str,
        host_header: str,
        resolved_ip: str,
        resolved_port: int,
    ) -> None:
        self._hostname = hostname
        self._host_header = host_header
        self._resolved_ip = resolved_ip
        self._resolved_port = resolved_port
        super().__init__(max_retries=0)

    def build_connection_pool_key_attributes(
        self, request: Any, verify: Any, cert: Any = None
    ) -> tuple[_HostParams, _PinnedPoolKwargs]:
        """Pin the socket address without changing the provider's TLS identity."""
        parsed = urlparse(request.url)
        if (
            parsed.scheme.lower() != "https"
            or parsed.hostname != self._hostname
            or (parsed.port or 443) != self._resolved_port
            or parsed.username is not None
            or parsed.password is not None
        ):
            raise ValueError("Request does not match the pinned HTTPS origin")
        if verify is False:
            raise ValueError("Pinned HTTPS delivery requires TLS verification")
        host_params, pool_kwargs = super().build_connection_pool_key_attributes(
            request, verify, cert
        )
        host_params["host"] = self._resolved_ip
        host_params["port"] = self._resolved_port
        pinned_kwargs: _PinnedPoolKwargs = {
            **pool_kwargs,
            "assert_hostname": self._hostname,
            "server_hostname": self._hostname,
        }
        return host_params, pinned_kwargs

    def add_headers(self, request: Any, **kwargs: Any) -> None:
        """Keep the provider Host header while the socket targets the pinned IP."""
        super().add_headers(request, **kwargs)  # type: ignore[no-untyped-call]
        request.headers["Host"] = self._host_header


class _NoRedirectWebPushSession(requests.Session):
    """A short-lived session: no redirects, one deadline and no answer body."""

    def __init__(self) -> None:
        super().__init__()
        # Environment proxies can resolve the hostname outside this adapter.
        self.trust_env = False
        # The monotonic time by which the send must be over, for a caller whose
        # earlier work (the name lookup) already counts against the limit.
        self.ends_at: float | None = None
        self.mount("http://", _DeadlineAdapter(max_retries=0))
        self.mount("https://", _DeadlineAdapter(max_retries=0))

    def get_redirect_target(self, resp: requests.Response) -> None:
        """Report no redirect: requests reads the body of one to prepare it."""

    def request(  # type: ignore[override]
        self, method: Any, url: Any, **kwargs: Any
    ) -> requests.Response:
        # pywebpush delegates to requests.Session.post(), whose default is to
        # follow redirects.  A redirect would create a new, unvalidated target.
        kwargs["allow_redirects"] = False
        # The status line answers the question, so the body is never read.
        kwargs["stream"] = True
        started = time.monotonic()
        ends_at = started + _PUSH_SEND_DEADLINE_SECONDS
        given = kwargs.get("timeout")
        if isinstance(given, int | float):
            ends_at = min(ends_at, started + given)
        if self.ends_at is not None:
            ends_at = min(ends_at, self.ends_at)
        if ends_at <= started:
            raise PushDeadlineExceeded(request_sent=False)
        kwargs["timeout"] = ends_at - started
        deadline = _SendDeadline(ends_at)
        token = _send_deadline.set(deadline)
        try:
            response = super().request(method, url, **kwargs)
        except requests.exceptions.RequestException as exc:
            # An expired deadline can arrive in another shape, for example as a
            # broken connection while the request was still going out.
            if isinstance(exc, requests.exceptions.Timeout) or deadline.expired:
                raise PushDeadlineExceeded(request_sent=deadline.request_sent) from exc
            raise
        finally:
            _send_deadline.reset(token)
        if response.raw is not None:
            response.close()
            response.raw = io.BytesIO()
        return response


class _PinnedWebPushSession(_NoRedirectWebPushSession):
    """A short-lived pywebpush session with pinned DNS and no redirects."""

    def __init__(
        self,
        *,
        hostname: str,
        host_header: str,
        resolved_ip: str,
        resolved_port: int,
    ) -> None:
        super().__init__()
        self.mount(
            "https://",
            _PinnedHTTPSAdapter(
                hostname=hostname,
                host_header=host_header,
                resolved_ip=resolved_ip,
                resolved_port=resolved_port,
            ),
        )


def _create_pinned_webpush_session(
    endpoint: str, resolved_address: tuple[str, int]
) -> _PinnedWebPushSession:
    """Create a session bound to one address returned by validate_and_resolve."""
    parsed = urlparse(endpoint)
    hostname = parsed.hostname
    if not hostname or not parsed.netloc:
        raise ValueError("URL has no hostname")
    if parsed.scheme.lower() != "https" or parsed.username or parsed.password:
        raise ValueError("URL must use https scheme and no credentials")
    host_header = hostname
    # ``urlparse`` strips the brackets from an IPv6 literal, so a colon in the
    # hostname always means IPv6 and always needs re-bracketing here.  The
    # "already bracketed" guard this replaces could never be false and so only
    # produced an equivalent mutant against the 100% gate (run 35517610350).
    if ":" in host_header:
        host_header = f"[{host_header}]"
    if parsed.port is not None and parsed.port != 443:
        host_header = f"{host_header}:{parsed.port}"
    resolved_ip, resolved_port = resolved_address
    return _PinnedWebPushSession(
        hostname=hostname,
        host_header=host_header,
        resolved_ip=resolved_ip,
        resolved_port=resolved_port,
    )


def _reject_non_global_endpoint_host(endpoint: str) -> None:
    """Reject IP literals that are not globally routable unicast addresses."""
    hostname = urlparse(endpoint).hostname
    if not hostname:
        return
    try:
        address = ipaddress.ip_address(hostname)
    except ValueError:
        return
    if not address.is_global or is_blocked_ip(address):
        raise ValueError("URL host must be a globally routable address")


def _reject_non_global_resolved_addresses(
    addresses: Sequence[tuple[str, int] | str],
) -> None:
    """Reject DNS answers that are not globally routable before opening a socket."""
    for resolved in addresses:
        if isinstance(resolved, str):
            raw_address = resolved
        elif isinstance(resolved, tuple) and resolved and isinstance(resolved[0], str):
            raw_address = resolved[0]
        else:
            raise ValueError("DNS resolver returned an invalid address")
        try:
            address = ipaddress.ip_address(raw_address)
        except (TypeError, ValueError) as exc:
            raise ValueError("DNS resolver returned an invalid address") from exc
        if not address.is_global or is_blocked_ip(address):
            if address.is_unspecified:
                raise ValueError("URL resolved to an unspecified address")
            raise ValueError("URL resolved to a non-global address")


async def _validate_public_endpoint_dns(endpoint: str) -> None:
    """Resolve a push endpoint once and reject every non-global DNS answer."""
    parsed = urlparse(endpoint)
    hostname = parsed.hostname
    if not hostname:
        raise ValueError("URL has no hostname")

    _reject_non_global_endpoint_host(endpoint)
    try:
        ipaddress.ip_address(hostname)
    except ValueError:
        pass
    else:
        return

    port = parsed.port or 443
    loop = asyncio.get_running_loop()
    try:
        resolved = await loop.getaddrinfo(
            hostname,
            port,
            type=socket.SOCK_STREAM,
            proto=socket.IPPROTO_TCP,
        )
    except socket.gaierror as exc:
        raise ValueError(f"DNS resolution failed for {hostname}") from exc

    if not resolved:
        raise ValueError("DNS resolver returned no addresses")

    addresses: list[str] = []
    for result in resolved:
        if not isinstance(result, tuple) or len(result) != 5:
            raise ValueError("DNS resolver returned an invalid address")
        sockaddr = result[4]
        if (
            not isinstance(sockaddr, tuple)
            or len(sockaddr) < 2
            or not isinstance(sockaddr[0], str)
        ):
            raise ValueError("DNS resolver returned an invalid address")
        addresses.append(sockaddr[0])

    _reject_non_global_resolved_addresses(addresses)


def _initialize_sync_resources() -> None:
    global _sync_engine, _Session
    if _Session is not None:
        return
    # _get_sync_url resolves the URL lazily so that no engine is
    # created at module import time (avoids side-effects during test collection).
    engine = create_engine(
        str(_get_sync_url()), pool_pre_ping=True, future=True, hide_parameters=True
    )
    _sync_engine = engine
    _Session = sessionmaker(bind=engine, autocommit=False, autoflush=False)


def _ensure_sync_sessionmaker() -> sessionmaker[Session]:
    if _Session is None:
        with _sync_init_lock:
            if _Session is None:
                _initialize_sync_resources()
    return cast("sessionmaker[Session]", _Session)


async def _ensure_async_sessionmaker() -> sessionmaker[Session]:
    if _Session is None:
        await asyncio.to_thread(_ensure_sync_sessionmaker)
    return cast("sessionmaker[Session]", _Session)


def cleanup() -> None:
    """Dispose of cached synchronous engine resources and the push threads."""

    global _sync_engine, _Session, _push_executor

    with _push_executor_lock:
        executor, _push_executor = _push_executor, None
    if executor is not None:
        # A send under way ends by its own deadline; do not wait for it here.
        executor.shutdown(wait=False)

    engine: Engine | None = None
    with _sync_init_lock:
        if _Session is None and _sync_engine is None:
            return
        engine = _sync_engine
        _sync_engine = None
        _Session = None

    if engine is not None:
        try:
            engine.dispose()
        except (OSError, ConnectionError):
            # Narrowed — engine dispose during shutdown.
            logger.exception("Failed to dispose webpush engine")


_OPTION_KEYS: set[str] = {
    "actions",
    "badge",
    "body",
    "dir",
    "icon",
    "image",
    "lang",
    "renotify",
    "requireInteraction",
    "silent",
    "tag",
    "timestamp",
    "vibrate",
}
_META_KEYS: set[str] = {"ttl", "topic", "urgency"}
_WEBPUSH_TOPIC_HEADER_PATTERN = re.compile(r"[A-Za-z0-9_-]{1,32}")

_DEFAULT_TTL_SECONDS = 60 * 60  # 1 hour
_TTL_BY_URGENCY: dict[str, int] = {
    "high": 5 * 60,
    "normal": 60 * 60,
    "low": 12 * 60 * 60,
    "very-low": 24 * 60 * 60,
}

_RATE_LIMIT_WINDOW_SECONDS = 60

# RED-07 (audit 2026-03-14): Cap concurrent push threads to prevent thread-pool
# exhaustion under high notification load.  Python's default ThreadPoolExecutor
# has min(32, os.cpu_count()+4) workers; saturating it with slow push vendors
# blocks all asyncio.to_thread calls across the application.
_PUSH_CONCURRENT_LIMIT = 30
_push_semaphores: WeakKeyDictionary[
    asyncio.AbstractEventLoop, ReferenceType[asyncio.Semaphore]
] = WeakKeyDictionary()
_push_semaphores_lock = Lock()


def _get_push_semaphore() -> asyncio.Semaphore:
    """Return the push semaphore owned by the current event loop.

    Semaphore instances bind to their loop once contended. Keep both the loop
    key and semaphore value weakly reachable: a semaphore strongly references
    its bound loop, so a strong value in a WeakKeyDictionary would retain it.
    """
    loop = asyncio.get_running_loop()
    with _push_semaphores_lock:
        semaphore_ref = _push_semaphores.get(loop)
        semaphore = semaphore_ref() if semaphore_ref is not None else None
        if semaphore is None:
            semaphore = asyncio.Semaphore(_PUSH_CONCURRENT_LIMIT)
            _push_semaphores[loop] = ref(semaphore)
        return semaphore


# Sends wait on threads of their own, as many as may run at once: an endpoint
# that is slow to answer delays other pushes only, never the other work that the
# default thread pool of the process serves.
_PUSH_THREADS = _PUSH_CONCURRENT_LIMIT
_push_executor: ThreadPoolExecutor | None = None
_push_executor_lock = Lock()


def _get_push_executor() -> ThreadPoolExecutor:
    global _push_executor
    with _push_executor_lock:
        if _push_executor is None:
            _push_executor = ThreadPoolExecutor(
                max_workers=_PUSH_THREADS, thread_name_prefix="web-push"
            )
        return _push_executor


def json_dumps(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False)


def _mask_endpoint(endpoint: str | None) -> str | None:
    if not endpoint:
        return None
    value = endpoint.strip()
    if not value:
        return None
    digest = sha256(value.encode("utf-8")).hexdigest()[:10]
    try:
        parsed = urlparse(value)
    except ValueError:
        parsed = None
    if parsed and parsed.scheme and parsed.hostname:
        # Keep credentials out of logs even for legacy or malformed rows.  The
        # endpoint path and userinfo can both contain bearer-like secrets.
        hostname = parsed.hostname
        if ":" in hostname:
            hostname = f"[{hostname}]"
        return f"{parsed.scheme}://{hostname}/…#{digest}"
    return f"…#{digest}"


def _redact_urls_in_error(message: str) -> str:
    """Remove bearer-like URL paths before errors reach logs or delivery rows."""
    return _URL_IN_ERROR_RE.sub(
        lambda match: _mask_endpoint(match.group(0)) or "[redacted URL]", message
    )


def _log_event(event: str, *, level: int = logging.INFO, **fields: Any) -> None:
    extra = {key: value for key, value in fields.items() if value is not None}
    if "endpoint" in extra:
        extra["endpoint"] = _mask_endpoint(str(extra["endpoint"]))
    extra["event"] = event
    logger.log(level, "webpush.%s", event, extra=extra)


def _sanitize_vibrate(raw: Any) -> list[int]:
    if not isinstance(raw, list | tuple):
        return []
    cleaned: list[int] = []
    for item in raw:
        if isinstance(item, int | float):
            cleaned.append(int(item))
    return cleaned


@dataclass(slots=True)
class WebPushResult:
    subscription_id: uuid.UUID
    endpoint: str
    user_id: uuid.UUID | None
    status: Literal["sent", "gone", "error"]
    status_code: int | None = None
    error: str | None = None
    # Internal database generation observed before the provider request.
    _binding_version: int | None = field(default=None, repr=False, compare=False)
    # The request went out and no answer was read in time: the provider may have
    # delivered it, so repeating the send could show the notification twice.
    outcome_unknown: bool = False


def _prepare_actions(raw_actions: Any) -> tuple[list[dict[str, str]], dict[str, str]]:
    actions: list[dict[str, str]] = []
    action_urls: dict[str, str] = {}
    if not isinstance(raw_actions, list):
        return actions, action_urls
    for item in raw_actions:
        if not isinstance(item, dict):
            continue
        action = str(item.get("action") or "").strip()
        title = str(item.get("title") or "").strip()
        if not action or not title:
            continue
        prepared: dict[str, str] = {"action": action, "title": title}
        icon = item.get("icon")
        if isinstance(icon, str) and icon.strip():
            prepared["icon"] = icon.strip()
        actions.append(prepared)
        url = item.get("url")
        if isinstance(url, str) and url.strip():
            action_urls[action] = url.strip()
    return actions, action_urls


def _normalize_payload(
    raw: Mapping[str, Any] | None,
    *,
    locale: str | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    if not isinstance(raw, Mapping):
        raw = {}
    payload_options: dict[str, Any]
    payload_data: dict[str, Any]
    if isinstance(raw.get("options"), Mapping):
        payload_options = {
            key: deepcopy(value)
            for key, value in raw["options"].items()
            if value is not None
        }
    else:
        payload_options = {}
    if isinstance(raw.get("data"), Mapping):
        payload_data = {key: deepcopy(value) for key, value in raw["data"].items()}
    else:
        payload_data = {}
    meta: dict[str, Any] = {}
    raw_meta = raw.get("_meta")
    meta_source = raw_meta if isinstance(raw_meta, Mapping) else {}
    for key in _META_KEYS:
        value = meta_source.get(key)
        if value is None and key in raw and raw.get(key) is not None:
            value = raw.get(key)
        if value is None:
            continue
        if key == "ttl":
            try:
                meta[key] = int(value)
            except (TypeError, ValueError):
                continue
        else:
            meta[key] = value
    if not payload_options:
        actions, action_urls = _prepare_actions(raw.get("actions"))
        if actions:
            payload_options["actions"] = actions
            if action_urls:
                payload_data.setdefault("actionUrls", action_urls)
        for key in _OPTION_KEYS - {"actions", "vibrate", "body"}:
            if key not in raw:
                continue
            value = raw.get(key)
            if value is None:
                continue
            payload_options[key] = value
        vibrate = _sanitize_vibrate(raw.get("vibrate"))
        if vibrate:
            payload_options["vibrate"] = vibrate
        body_value = raw.get("body")
        payload_options.setdefault("body", str(body_value or ""))
    else:
        meta_from_options = {
            key: payload_options.pop(key)
            for key in list(payload_options)
            if key in _META_KEYS
        }
        for key, value in meta_from_options.items():
            if value is None or key in meta:
                continue
            if key == "ttl":
                try:
                    meta[key] = int(value)
                except (TypeError, ValueError):
                    continue
            else:
                meta[key] = value
        actions, action_urls = _prepare_actions(payload_options.get("actions"))
        if actions:
            payload_options["actions"] = actions
            if action_urls:
                payload_data.setdefault("actionUrls", action_urls)
        else:
            payload_options.pop("actions", None)
        if "vibrate" in payload_options:
            vibrate = _sanitize_vibrate(payload_options.get("vibrate"))
            if vibrate:
                payload_options["vibrate"] = vibrate
            else:
                payload_options.pop("vibrate", None)
        if "body" in payload_options:
            payload_options["body"] = str(payload_options["body"] or "")
    for flag in ("renotify", "requireInteraction", "silent"):
        if flag in payload_options:
            payload_options[flag] = bool(payload_options[flag])
    if "timestamp" in payload_options:
        try:
            payload_options["timestamp"] = int(payload_options["timestamp"])
        except (TypeError, ValueError):
            payload_options.pop("timestamp", None)
    if "body" not in payload_options:
        payload_options["body"] = ""
    cleaned_options: dict[str, Any] = {}
    for key, value in payload_options.items():
        if key not in _OPTION_KEYS:
            continue
        cleaned_options[key] = value
    payload_options = cleaned_options
    for string_key in ("badge", "icon", "image", "tag", "dir", "lang"):
        if string_key in payload_options:
            payload_options[string_key] = str(payload_options[string_key])
    url = raw.get("url")
    if isinstance(url, str) and url.strip():
        payload_data.setdefault("url", url.strip())
    if "type" in raw and raw.get("type") is not None:
        payload_data.setdefault("type", str(raw.get("type")))
    topic = meta.get("topic")
    if topic and isinstance(topic, str):
        payload_data.setdefault("topic", topic)
    title_value = raw.get("title")
    title = (
        str(title_value)
        if title_value not in (None, "")
        else translate("notifications.default_title", locale=locale)
    )
    payload = {
        "title": title,
        "options": payload_options,
        "data": payload_data,
    }
    return payload, meta


def _resolve_ttl(meta: Mapping[str, Any]) -> int:
    raw_ttl = meta.get("ttl")
    ttl_value: int | None = None
    if isinstance(raw_ttl, int):
        ttl_value = raw_ttl
    elif raw_ttl is not None:
        try:
            ttl_value = int(raw_ttl)
        except (TypeError, ValueError):
            ttl_value = None
    if ttl_value is not None and ttl_value > 0:
        return ttl_value
    urgency = str(meta.get("urgency") or "").strip().lower()
    mapped_ttl = _TTL_BY_URGENCY.get(urgency)
    if mapped_ttl is not None and mapped_ttl > 0:
        return mapped_ttl
    return _DEFAULT_TTL_SECONDS


_SUBSCRIPTION_AGE_LIMITS = ((10, "lt_10s"), (60, "lt_60s"), (600, "lt_600s"))


def _subscription_age_class(created_at: object, now: datetime) -> str:
    """Bucket a subscription's age at a provider response; never log the time.

    Live acceptance uses the bucket to tell a provider that revokes a fresh
    registration from one that expires an old one.
    """
    if not isinstance(created_at, datetime):
        return "unknown"
    if created_at.tzinfo is None:
        created_at = created_at.replace(tzinfo=UTC)
    age = (now - created_at).total_seconds()
    if age < 0:
        return "unknown"
    for limit, name in _SUBSCRIPTION_AGE_LIMITS:
        if age < limit:
            return name
    return "ge_600s"


def _webpush_topic_header(topic: str) -> str:
    """Encode a replacement key without changing the application topic."""
    # Reserve the underscore prefix for hashed values so a literal valid
    # topic cannot alias a differently named encoded topic.
    if not topic.startswith("_") and _WEBPUSH_TOPIC_HEADER_PATTERN.fullmatch(topic):
        return topic
    digest = sha256(topic.encode("utf-8", errors="surrogatepass")).digest()
    return "_" + urlsafe_b64encode(digest).decode("ascii")[:31]


_TOPIC_KEY_PURPOSE: Final = b"ue-webpush-topic-v1"
# Payload data field naming one administrator announcement, which has no
# stored notification of its own.
ANNOUNCEMENT_KEY: Final = "announcementKey"


def _webpush_replacement_header(
    topic: str, data: Mapping[str, Any], recipient: object
) -> str:
    """Name what an undelivered message may be replaced by (RFC 8030, 5.4).

    A stored notification replaces only itself, so a retry does not pile up;
    ordinary messages of one chat also replace each other. An announcement is
    replaced only by a resend of the same announcement. The value is keyed
    per recipient: the push service can neither guess a chat from it nor link
    two recipients of the same chat.
    """
    notification_id = data.get("notificationId")
    announcement = data.get(ANNOUNCEMENT_KEY)
    if notification_id:
        notification_type = data.get("type")
        subject = (
            data.get("url")
            if notification_type == CHAT_MESSAGE_NOTIFICATION_TYPE
            else notification_id
        )
        material = json.dumps(
            [topic, data.get("recipientUserId"), notification_type, subject]
        )
    elif announcement:
        material = json.dumps([topic, str(recipient), "announcement", announcement])
    else:
        return _webpush_topic_header(topic)
    # The symmetric secret_key, which every worker has. settings.SECRET_KEY
    # is the JWT signing key, whose file only the API process mounts.
    key = hmac.digest(settings.secret_key.encode(), _TOPIC_KEY_PURPOSE, "sha256")
    digest = hmac.digest(key, material.encode(), "sha256")
    return "_" + urlsafe_b64encode(digest).decode("ascii")[:31]


def send_web_push(sub: PushSubscription, data: dict[str, Any]) -> WebPushResult:
    user = getattr(sub, "user", None)
    locale = resolve_locale(user=user)
    normalized_payload, meta = _normalize_payload(data, locale=locale)
    ttl = _resolve_ttl(meta)
    headers: dict[str, str | int | float] = {"TTL": str(ttl)}
    urgency = meta.get("urgency")
    if urgency:
        headers["Urgency"] = str(urgency)
    topic = meta.get("topic")
    if topic:
        headers["Topic"] = _webpush_replacement_header(
            str(topic), normalized_payload["data"], getattr(sub, "user_id", None)
        )
    stored_endpoint = str(sub.endpoint)
    endpoint = stored_endpoint.strip()
    # Capture the generation and the exact values submitted to the provider
    # together.  Never infer a binding from the row after the request returns.
    subscription_id = sub.id
    created_at = getattr(sub, "created_at", None)
    user_id = getattr(sub, "user_id", None)
    raw_binding_version = getattr(sub, "binding_version", _MISSING_BINDING_VERSION)
    if raw_binding_version is None:
        binding_version: int | None = 0
    elif type(raw_binding_version) is int:
        binding_version = raw_binding_version
    else:
        # A missing or malformed field is not a loaded legacy NULL.
        binding_version = None
    subscription_info = {
        "endpoint": endpoint,
        "keys": {"p256dh": sub.p256dh, "auth": sub.auth},
    }
    session: _NoRedirectWebPushSession | None = None
    error_stage: _WebPushErrorStage = "endpoint_url_validation"
    started = time.monotonic()
    try:
        validate_public_https_url(endpoint)
        error_stage = "endpoint_host_validation"
        _reject_non_global_endpoint_host(endpoint)
        # Resolve immediately before delivery and bind the transport to the
        # returned address.  Never fall back to requests' resolver after this
        # check: a failed/empty lookup could otherwise be rebound to a private
        # target between validation and connection.
        error_stage = "dns_resolution"
        resolved_addresses = validate_and_resolve(endpoint)
        error_stage = "resolved_address_validation"
        if not isinstance(resolved_addresses, list):
            # The resolver contract is a list.  Treat an invalid result as a
            # failure rather than accidentally taking the unvalidated
            # no-address fallback path.
            raise ValueError("DNS resolver returned an invalid address list")
        if not resolved_addresses:
            raise ValueError("DNS resolver returned no addresses")
        _reject_non_global_resolved_addresses(resolved_addresses)
        error_stage = "pinned_session_creation"
        session = _create_pinned_webpush_session(endpoint, resolved_addresses[0])
        if session is not None:
            # The lookup above spent a part of the same limit.
            session.ends_at = started + _PUSH_SEND_DEADLINE_SECONDS
        error_stage = "webpush_request"
        response = webpush(
            subscription_info=subscription_info,
            data=json_dumps(normalized_payload),
            vapid_private_key=settings.VAPID_PRIVATE_KEY,
            vapid_claims={"sub": settings.WEBPUSH_SUBJECT},
            headers=headers,
            timeout=_PUSH_CALL_TIMEOUT_SECONDS,
            ttl=ttl,
            requests_session=session,
        )
    except WebPushException as exc:
        status_code = getattr(getattr(exc, "response", None), "status_code", None)
        # The exception includes the provider body. Never retain it in delivery details.
        message = str(exc)
        safe_detail = "push provider rejected delivery" if message else None
        message_without_urls = _URL_IN_ERROR_RE.sub("", message)
        gone = status_code in (404, 410) or bool(
            re.match(
                r"^\s*(?:WebPushException:\s*)?(?:HTTP\s+)?(?:404|410)\b",
                message_without_urls,
                re.I,
            )
        )
        if gone:
            _log_event(
                "send",
                user_id=user_id,
                endpoint=sub.endpoint,
                status="gone",
                status_code=status_code,
                error_stage=error_stage,
                subscription_age=_subscription_age_class(created_at, datetime.now(UTC)),
            )
            return WebPushResult(
                subscription_id=subscription_id,
                endpoint=stored_endpoint,
                user_id=uuid.UUID(str(user_id)) if user_id else None,
                status="gone",
                status_code=status_code,
                error=safe_detail,
                _binding_version=binding_version,
            )
        _log_event(
            "send",
            user_id=user_id,
            endpoint=sub.endpoint,
            status="error",
            status_code=status_code,
            error_stage=error_stage,
        )
        return WebPushResult(
            subscription_id=subscription_id,
            endpoint=stored_endpoint,
            user_id=uuid.UUID(str(user_id)) if user_id else None,
            status="error",
            status_code=status_code,
            error=safe_detail,
            _binding_version=binding_version,
        )
    except (ConnectionError, TimeoutError, OSError, ValueError) as exc:
        # Narrowed — WebPush send errors (HTTP/crypto/network).
        safe_message = _redact_urls_in_error(str(exc))
        _log_event(
            "send",
            level=logging.ERROR,
            user_id=user_id,
            endpoint=sub.endpoint,
            status="error",
            error_type=type(exc).__name__,
            error_stage=error_stage,
        )
        logger.error(
            "webpush.send",
            extra={
                "user_id": user_id,
                "endpoint": _mask_endpoint(str(sub.endpoint)),
                "error_type": type(exc).__name__,
                "error_stage": error_stage,
                "error": safe_message,
            },
        )
        return WebPushResult(
            subscription_id=subscription_id,
            endpoint=stored_endpoint,
            user_id=uuid.UUID(str(user_id)) if user_id else None,
            status="error",
            error=safe_message,
            _binding_version=binding_version,
            outcome_unknown=(
                isinstance(exc, PushDeadlineExceeded) and exc.request_sent
            ),
        )
    finally:
        if session is not None:
            session.close()

    status_code = None
    if isinstance(response, requests.Response):
        # requests stores this as a plain instance field. Avoid triggering a
        # descriptor on response-shaped test doubles after provider acceptance.
        response_code = vars(response).get("status_code")
        if type(response_code) is int and 100 <= response_code <= 599:
            status_code = response_code
    _log_event(
        "send",
        user_id=user_id,
        endpoint=sub.endpoint,
        status="sent",
        status_code=status_code,
    )
    return WebPushResult(
        subscription_id=subscription_id,
        endpoint=stored_endpoint,
        user_id=uuid.UUID(str(user_id)) if user_id else None,
        status="sent",
        status_code=status_code,
        _binding_version=binding_version,
    )


_PUSH_CALL_TIMEOUT_SECONDS = 15.0


async def _run_on_push_thread(
    send: Callable[[PushSubscription, dict[str, Any]], WebPushResult],
    sub: PushSubscription,
    data: dict[str, Any],
) -> WebPushResult:
    return await asyncio.get_running_loop().run_in_executor(
        _get_push_executor(), copy_context().run, send, sub, data
    )


async def send_in_push_slot(
    send: Callable[[PushSubscription, dict[str, Any]], WebPushResult],
    sub: PushSubscription,
    data: dict[str, Any],
    slot_acquired: asyncio.Event | None = None,
) -> WebPushResult:
    """Run one blocking delivery while retaining its concurrency permit."""
    async with _get_push_semaphore():
        if slot_acquired is not None:
            slot_acquired.set()
        return await _run_on_push_thread(send, sub, data)


def _retrieve_push_task_exception(task: asyncio.Task[WebPushResult]) -> None:
    """Retrieve failures from a worker that outlived its cancelled caller."""
    if not task.cancelled():
        task.exception()


async def _send_push_async(
    sub: PushSubscription, prepared: dict[str, Any]
) -> WebPushResult:
    """Async wrapper for send_web_push with concurrency limit and bounded wait.

    RED-07 (audit 2026-03-14): Semaphore prevents thread-pool exhaustion;
    asyncio.timeout bounds the wait for a slot. A started sync worker cannot be
    cancelled: it ends by the deadline of the send, and its background task
    retains the semaphore slot until the thread finishes.
    """
    slot_acquired = asyncio.Event()
    worker = asyncio.create_task(
        send_in_push_slot(send_web_push, sub, prepared, slot_acquired)
    )
    worker.add_done_callback(_retrieve_push_task_exception)
    try:
        try:
            async with asyncio.timeout(_PUSH_CALL_TIMEOUT_SECONDS):
                return await asyncio.shield(worker)
        except TimeoutError:
            if not slot_acquired.is_set():
                raise
        # The send got its slot late and is under way. It ends by its own
        # deadline, so wait for it: reported as failed, it would be sent again.
        async with asyncio.timeout(_PUSH_CALL_TIMEOUT_SECONDS):
            return await asyncio.shield(worker)
    except TimeoutError:
        if not slot_acquired.is_set():
            worker.cancel()
            await asyncio.gather(worker, return_exceptions=True)

        import uuid as _uuid

        user_id = getattr(sub, "user_id", None)
        _log_event(
            "send",
            level=logging.WARNING,
            user_id=user_id,
            endpoint=sub.endpoint,
            status="error",
            error="push_timeout",
        )
        return WebPushResult(
            subscription_id=sub.id,
            endpoint=str(sub.endpoint),
            user_id=_uuid.UUID(str(user_id)) if user_id else None,
            status="error",
            error="push delivery timed out",
        )
    except asyncio.CancelledError:
        if not slot_acquired.is_set():
            worker.cancel()
            await asyncio.gather(worker, return_exceptions=True)
        raise


def _is_postgres_deadlock(error: DBAPIError) -> bool:
    """Recognize only a live PostgreSQL deadlock, never a lost connection."""
    if error.connection_invalidated:
        return False
    code = getattr(error.orig, "sqlstate", None)
    if code is None:
        code = getattr(error.orig, "pgcode", None)
    return code == "40P01"


def coalesce_push_results(results: Sequence[object]) -> list[WebPushResult]:
    """Return one deterministic result per subscription.

    A retry, overlapping broadcast, or a provider adapter can report the same
    subscription more than once.  Cleanup is idempotent at the database level,
    but collapsing here keeps response aggregates and metrics truthful and
    prevents a later ``sent`` result from reviving a terminal ``gone`` result.
    ``gone`` wins over ``sent``, which wins over transient ``error``.
    """

    priority = {"error": 0, "sent": 1, "gone": 2}
    selected: dict[uuid.UUID, WebPushResult] = {}
    order: list[uuid.UUID] = []
    for result in results:
        if not isinstance(result, WebPushResult):
            continue
        # Keep the runtime boundary defensive: provider adapters and tests may
        # deserialize UUIDs as strings even though the typed dataclass carries
        # ``uuid.UUID``.  Widen before validation so strict mypy does not mark
        # the defensive branch unreachable while production callers retain the
        # strongly typed contract.
        raw_subscription_id: object = result.subscription_id
        subscription_id = raw_subscription_id
        if not isinstance(subscription_id, uuid.UUID):
            try:
                subscription_id = uuid.UUID(str(subscription_id))
            except (AttributeError, TypeError, ValueError):
                continue
        # Runtime data may come from third-party adapters, so avoid trusting an
        # invalid status even though the dataclass annotation is Literal-based.
        raw_status = result.status
        status = (
            raw_status
            if isinstance(raw_status, str) and raw_status in priority
            else "error"
        )
        if status != raw_status:
            result = WebPushResult(
                subscription_id=subscription_id,
                endpoint=result.endpoint,
                user_id=result.user_id,
                status="error",
                status_code=result.status_code,
                error=result.error or "invalid push result status",
                _binding_version=result._binding_version,
                outcome_unknown=result.outcome_unknown,
            )
        elif result.subscription_id != subscription_id:
            result = WebPushResult(
                subscription_id=subscription_id,
                endpoint=result.endpoint,
                user_id=result.user_id,
                status=result.status,
                status_code=result.status_code,
                error=result.error,
                _binding_version=result._binding_version,
                outcome_unknown=result.outcome_unknown,
            )
        previous = selected.get(subscription_id)
        if previous is None:
            order.append(subscription_id)
            selected[subscription_id] = result
            continue
        previous_raw_status = previous.status
        previous_status = (
            previous_raw_status
            if isinstance(previous_raw_status, str) and previous_raw_status in priority
            else "error"
        )
        if priority[status] > priority[previous_status]:
            selected[subscription_id] = result
    return [selected[subscription_id] for subscription_id in order]


async def process_push_results(results: list[WebPushResult]) -> None:
    # Aggregate reporting remains per subscription ID, but durable changes
    # must retain separate results for each binding of that ID.
    bindings: dict[tuple[int, uuid.UUID, str], list[WebPushResult]] = {}
    for raw_result in cast(Sequence[object], results):
        if not isinstance(raw_result, WebPushResult):
            continue
        result = raw_result
        version = result._binding_version
        if (
            type(version) is not int
            or version < 0
            or version > 2**63 - 1
            or not isinstance(result.user_id, uuid.UUID)
            or not isinstance(result.endpoint, str)
        ):
            # A legacy or malformed result cannot safely change durable state.
            continue
        key = (version, result.user_id, result.endpoint)
        bindings.setdefault(key, []).append(result)
    canonical_results = [
        result for group in bindings.values() for result in coalesce_push_results(group)
    ]
    gone_results = [r for r in canonical_results if r.status == "gone"]
    sent_results = [r for r in canonical_results if r.status == "sent"]

    if not gone_results and not sent_results:
        return

    # A competing topic update can deadlock with a batch of subscription rows.
    # Retry only the rolled-back, idempotent database work, never the send.
    attempt = 0
    while True:
        try:
            await _apply_push_result_side_effects(gone_results, sent_results)
            return
        except DBAPIError as exc:
            attempt += 1
            if not _is_postgres_deadlock(exc) or attempt >= 3:
                raise
            await asyncio.sleep(0.05 * attempt)


async def _apply_push_result_side_effects(
    gone_results: list[WebPushResult], sent_results: list[WebPushResult]
) -> None:
    async with async_session() as session:
        # Five parameters per row; bounded chunks also work with SQLite's
        # conservative parameter limit.  All chunks share one transaction.
        for offset in range(0, len(gone_results), 150):
            batch = gone_results[offset : offset + 150]
            await session.execute(
                delete(PushSubscription).where(
                    or_(
                        *(
                            and_(
                                PushSubscription.id == result.subscription_id,
                                PushSubscription.endpoint == result.endpoint,
                                PushSubscription.user_id == result.user_id,
                                func.coalesce(PushSubscription.binding_version, 0)
                                == result._binding_version,
                            )
                            for result in batch
                        )
                    )
                )
            )
        for offset in range(0, len(sent_results), 150):
            batch = sent_results[offset : offset + 150]
            await session.execute(
                update(PushSubscription)
                .where(
                    or_(
                        *(
                            and_(
                                PushSubscription.id == result.subscription_id,
                                PushSubscription.endpoint == result.endpoint,
                                PushSubscription.user_id == result.user_id,
                                func.coalesce(PushSubscription.binding_version, 0)
                                == result._binding_version,
                            )
                            for result in batch
                        )
                    )
                )
                .values(last_seen_at=datetime.now(UTC))
            )
        await session.commit()
