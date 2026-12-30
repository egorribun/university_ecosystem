"""Edge-case behavioural tests for client IP resolution."""

from __future__ import annotations

import pytest
from starlette.requests import Request
from starlette.types import Message, Scope

from app.core.config import settings
from app.core.ratelimit import utils as rl_utils


def _make_request(
    *,
    client_host: str | None = "127.0.0.1",
    headers: list[tuple[bytes, bytes]] | None = None,
) -> Request:
    scope: Scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "GET",
        "scheme": "https",
        "path": "/api/v1/items",
        "raw_path": b"/api/v1/items",
        "query_string": b"",
        "headers": headers or [],
        "server": ("app.example.test", 443),
        "client": (client_host, 50000) if client_host is not None else None,
    }

    async def _receive() -> Message:
        return {"type": "http.request", "body": b"", "more_body": False}

    return Request(scope, _receive)


def test_resolve_client_ip_normalizes_untrusted_and_missing_peer_hosts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "trusted_proxies_list", ["10.0.0.0/8"])

    ipv6_peer = _make_request(
        client_host="2001:0db8:0000:0000::1",
        headers=[(b"x-forwarded-for", b"198.51.100.9")],
    )
    assert rl_utils.resolve_client_ip(ipv6_peer) == "2001:db8::1"

    padded_ipv4_peer = _make_request(
        client_host="  203.0.113.5  ",
        headers=[(b"x-forwarded-for", b"198.51.100.9")],
    )
    assert rl_utils.resolve_client_ip(padded_ipv4_peer) == "203.0.113.5"

    non_ip_peer = _make_request(
        client_host="unknown-peer",
        headers=[(b"x-forwarded-for", b"198.51.100.9")],
    )
    assert rl_utils.resolve_client_ip(non_ip_peer) == "unknown-peer"

    missing_peer = _make_request(
        client_host=None,
        headers=[(b"x-forwarded-for", b"198.51.100.9")],
    )
    assert rl_utils.resolve_client_ip(missing_peer) == "unknown"


def test_resolve_client_ip_falls_back_to_canonical_trusted_peer_host(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "trusted_proxies_list", ["::1"])

    no_headers = _make_request(client_host="0:0:0:0:0:0:0:1")
    assert rl_utils.resolve_client_ip(no_headers) == "::1"

    invalid_headers = _make_request(
        client_host="0:0:0:0:0:0:0:1",
        headers=[
            (b"x-forwarded-for", b"garbage"),
            (b"forwarded", b"proto=https"),
        ],
    )
    assert rl_utils.resolve_client_ip(invalid_headers) == "::1"

    invalid_forwarded_ip = _make_request(
        client_host="0:0:0:0:0:0:0:1",
        headers=[(b"forwarded", b"for=not-an-ip;proto=https")],
    )
    assert rl_utils.resolve_client_ip(invalid_forwarded_ip) == "::1"


def test_resolve_client_ip_reads_repeated_forwarded_headers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "trusted_proxies_list", ["10.0.0.0/8"])

    repeated_xff = _make_request(
        client_host="10.0.0.1",
        headers=[
            (b"x-forwarded-for", b"198.51.100.10"),
            (b"x-forwarded-for", b"203.0.113.25, 10.0.0.2"),
        ],
    )
    assert rl_utils.resolve_client_ip(repeated_xff) == "203.0.113.25"

    xff_trusted_tail = _make_request(
        client_host="10.0.0.1",
        headers=[
            (b"x-forwarded-for", b"198.51.100.11, 203.0.113.30"),
            (b"x-forwarded-for", b"10.0.0.3"),
        ],
    )
    assert rl_utils.resolve_client_ip(xff_trusted_tail) == "203.0.113.30"

    repeated_forwarded = _make_request(
        client_host="10.0.0.1",
        headers=[
            (b"forwarded", b"for=198.51.100.40;proto=https"),
            (b"forwarded", b"for=203.0.113.45, for=10.0.0.2"),
        ],
    )
    assert rl_utils.resolve_client_ip(repeated_forwarded) == "203.0.113.45"

    forwarded_trusted_tail = _make_request(
        client_host="10.0.0.1",
        headers=[
            (b"forwarded", b"for=198.51.100.50, for=203.0.113.55"),
            (b"forwarded", b"for=10.0.0.4"),
        ],
    )
    assert rl_utils.resolve_client_ip(forwarded_trusted_tail) == "203.0.113.55"

    invalid_xff_valid_forwarded = _make_request(
        client_host="10.0.0.1",
        headers=[
            (b"x-forwarded-for", b"garbage"),
            (b"forwarded", b'for="[2001:0db8::7]:8443";proto=https'),
        ],
    )
    assert rl_utils.resolve_client_ip(invalid_xff_valid_forwarded) == "2001:db8::7"

    xff_precedence = _make_request(
        client_host="10.0.0.1",
        headers=[
            (b"x-forwarded-for", b"203.0.113.60"),
            (b"forwarded", b"for=198.51.100.60"),
        ],
    )
    assert rl_utils.resolve_client_ip(xff_precedence) == "203.0.113.60"
