"""Behavioural tests for rate-limit parsing, client IP resolution, and user bucketing."""

from __future__ import annotations

import ipaddress
import uuid

import pytest
from starlette.requests import Request
from starlette.types import Message, Scope

from app.auth.security import _mint_pure_jwt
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


def _set_trusted_proxies(
    monkeypatch: pytest.MonkeyPatch,
    proxies: list[
        str
        | ipaddress.IPv4Network
        | ipaddress.IPv6Network
        | ipaddress.IPv4Address
        | ipaddress.IPv6Address
    ],
) -> None:
    monkeypatch.setattr(settings, "trusted_proxies_list", proxies)


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("10/s", (10, 1)),
        ("5/hs", (5, 3600)),
        ("2/ds", (2, 86400)),
        ("10/30", (10, 30)),
        ("1/1", (1, 1)),
        ("4 per minute", (4, 60)),
        ("3 hours", (3, 3600)),
    ],
)
def test_parse_rate_limit_accepts_units_plurals_and_numeric_seconds(
    raw: str, expected: tuple[int, int]
) -> None:
    assert rl_utils.parse_rate_limit(raw, fallback=(99, 600)) == expected


@pytest.mark.parametrize(
    "raw",
    [None, "", "   ", "bad", "10/a/b", "5/0", "0/10", "-1/10", "5/-1", "x/minute"],
)
def test_parse_rate_limit_returns_fallback_for_invalid_or_non_positive_values(
    raw: str | None,
) -> None:
    assert rl_utils.parse_rate_limit(raw, fallback=(7, 120)) == (7, 120)


def test_resolve_client_ip_accepts_networks_addresses_host_bits_and_ignores_invalid_entries(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _set_trusted_proxies(
        monkeypatch,
        [
            ipaddress.ip_network("192.0.2.0/24"),
            ipaddress.ip_address("198.51.100.9"),
            "10.0.0.1/24",
            "2001:db8::1",
            "  ",
            "not-an-address",
        ],
    )
    via_network = _make_request(
        client_host="192.0.2.55",
        headers=[(b"x-forwarded-for", b"203.0.113.1")],
    )
    assert rl_utils.resolve_client_ip(via_network) == "203.0.113.1"

    via_address_obj = _make_request(
        client_host="198.51.100.9",
        headers=[(b"x-forwarded-for", b"203.0.113.2")],
    )
    assert rl_utils.resolve_client_ip(via_address_obj) == "203.0.113.2"

    via_host_bits = _make_request(
        client_host="10.0.0.99",
        headers=[(b"x-forwarded-for", b"203.0.113.3")],
    )
    assert rl_utils.resolve_client_ip(via_host_bits) == "203.0.113.3"

    via_ipv6_host = _make_request(
        client_host="2001:db8::1",
        headers=[(b"x-forwarded-for", b"203.0.113.4")],
    )
    assert rl_utils.resolve_client_ip(via_ipv6_host) == "203.0.113.4"


def test_resolve_client_ip_ignores_headers_from_untrusted_or_missing_peer(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _set_trusted_proxies(monkeypatch, ["10.0.0.1/24"])

    untrusted = _make_request(
        client_host="203.0.113.5",
        headers=[(b"x-forwarded-for", b"198.51.100.9")],
    )
    assert rl_utils.resolve_client_ip(untrusted) == "203.0.113.5"

    missing_client = _make_request(
        client_host=None,
        headers=[(b"x-forwarded-for", b"198.51.100.9")],
    )
    assert rl_utils.resolve_client_ip(missing_client) == "unknown"


def test_resolve_client_ip_walks_x_forwarded_for_and_handles_all_trusted(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _set_trusted_proxies(monkeypatch, ["10.0.0.1/24"])

    mixed = _make_request(
        client_host="10.0.0.5",
        headers=[(b"x-forwarded-for", b"203.0.113.5, X198.51.100.10, 10.0.0.2")],
    )
    assert rl_utils.resolve_client_ip(mixed) == "203.0.113.5"

    all_trusted = _make_request(
        client_host="10.0.0.5",
        headers=[(b"x-forwarded-for", b"10.0.0.1, 10.0.0.2")],
    )
    resolved_all = rl_utils.resolve_client_ip(all_trusted)
    assert type(resolved_all) is str
    assert resolved_all == "10.0.0.1"

    single_trusted = _make_request(
        client_host="10.0.0.5",
        headers=[(b"x-forwarded-for", b"10.0.0.1")],
    )
    assert rl_utils.resolve_client_ip(single_trusted) == "10.0.0.1"


def test_resolve_client_ip_parses_rfc7239_forwarded_hops_and_ports(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _set_trusted_proxies(monkeypatch, ["10.0.0.0/24"])

    compact = _make_request(
        client_host="10.0.0.1",
        headers=[(b"forwarded", b"for=198.51.100.1,for=10.0.0.2")],
    )
    assert rl_utils.resolve_client_ip(compact) == "198.51.100.1"

    quoted_ipv6 = _make_request(
        client_host="10.0.0.1",
        headers=[(b"forwarded", b'for="[2001:db8::4]:443";proto=https')],
    )
    assert rl_utils.resolve_client_ip(quoted_ipv6) == "2001:db8::4"

    ipv4_port = _make_request(
        client_host="10.0.0.1",
        headers=[(b"forwarded", b"for=198.51.100.2:8080;proto=http")],
    )
    assert rl_utils.resolve_client_ip(ipv4_port) == "198.51.100.2"

    all_trusted = _make_request(
        client_host="10.0.0.1",
        headers=[(b"forwarded", b"for=10.0.0.3, for=10.0.0.2")],
    )
    assert rl_utils.resolve_client_ip(all_trusted) == "10.0.0.3"

    single_trusted = _make_request(
        client_host="10.0.0.1",
        headers=[(b"forwarded", b"for=10.0.0.3")],
    )
    assert rl_utils.resolve_client_ip(single_trusted) == "10.0.0.3"


def test_resolve_client_ip_uses_first_closing_bracket_for_ipv6_hops(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _set_trusted_proxies(monkeypatch, ["10.0.0.0/24"])

    double_bracket = _make_request(
        client_host="10.0.0.1",
        headers=[(b"forwarded", b'for="[2001:db8::1]]:8080"')],
    )
    assert rl_utils.resolve_client_ip(double_bracket) == "2001:db8::1"

    ipv4_port = _make_request(
        client_host="10.0.0.1",
        headers=[(b"x-forwarded-for", b"198.51.100.7:8443")],
    )
    assert rl_utils.resolve_client_ip(ipv4_port) == "198.51.100.7"

    bare_ipv6 = _make_request(
        client_host="10.0.0.1",
        headers=[(b"x-forwarded-for", b"2001:db8::9")],
    )
    assert rl_utils.resolve_client_ip(bare_ipv6) == "2001:db8::9"


def test_compose_identifier_trims_namespace_and_defaults_blank_identity() -> None:
    assert rl_utils.compose_identifier("auth", "   ") == "auth:unknown"
    assert rl_utils.compose_identifier("   ", "user-1") == "user-1"
    assert rl_utils.compose_identifier(" auth ", " user-1 ") == "auth:user-1"


def test_extract_user_id_for_ratelimit_accepts_access_tokens_and_rejects_others(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "algorithm", "HS256")
    monkeypatch.setattr(
        settings, "jwt_signing_keys", ["rl-kid:unit-test-hmac-signing-value-32chars"]
    )
    user_id = uuid.uuid4()
    access_token = _mint_pure_jwt(user_id)
    non_access_token = _mint_pure_jwt(user_id, extra_claims={"purpose": "mfa_step_up"})

    via_header = _make_request(
        headers=[(b"authorization", f"Bearer {access_token}".encode("ascii"))]
    )
    assert rl_utils.extract_user_id_for_ratelimit(via_header) == str(user_id)

    via_cookie = _make_request(
        headers=[(b"cookie", f"access_token_v2={access_token}".encode("ascii"))]
    )
    assert rl_utils.extract_user_id_for_ratelimit(via_cookie) == str(user_id)

    rejected_purpose = _make_request(
        headers=[(b"authorization", f"Bearer {non_access_token}".encode("ascii"))]
    )
    assert rl_utils.extract_user_id_for_ratelimit(rejected_purpose) is None

    non_uuid_token = _mint_pure_jwt("not-a-uuid")
    rejected_sub = _make_request(
        headers=[(b"authorization", f"Bearer {non_uuid_token}".encode("ascii"))]
    )
    assert rl_utils.extract_user_id_for_ratelimit(rejected_sub) is None

    invalid = _make_request(headers=[(b"authorization", b"Bearer invalid-token")])
    assert rl_utils.extract_user_id_for_ratelimit(invalid) is None

    anonymous = _make_request()
    assert rl_utils.extract_user_id_for_ratelimit(anonymous) is None
