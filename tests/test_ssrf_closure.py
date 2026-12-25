from __future__ import annotations

import socket
from ipaddress import IPv4Address
from unittest.mock import AsyncMock, patch

import pytest

from app.core.ssrf import (
    _check_resolved,
    validate_and_resolve,
    validate_public_https_url,
    validate_url_not_internal,
    validate_url_not_internal_async,
)


def _resolved(address: str, port: int = 80):
    return [
        (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (address, port))
    ]


def test_check_resolved_fails_closed_for_malformed_and_blocked_addresses():
    with pytest.raises(ValueError, match="not a valid IP"):
        _check_resolved("example.test", _resolved("not-an-ip"))
    with pytest.raises(ValueError, match="internal IP"):
        _check_resolved("example.test", _resolved("10.0.0.7"))


def test_sync_validation_accepts_public_ip_literal():
    assert (validate_url_not_internal("https://93.184.216.34/resource")) is None


@pytest.mark.asyncio
async def test_async_validation_resolves_public_hostname():
    loop = AsyncMock()
    loop.getaddrinfo.return_value = _resolved("93.184.216.34")
    with patch("app.core.ssrf.asyncio.get_running_loop", return_value=loop):
        await validate_url_not_internal_async("https://example.test")
    loop.getaddrinfo.assert_awaited_once_with("example.test", None)


def test_validate_and_resolve_accepts_literal_and_rejects_empty_hostname():
    assert validate_and_resolve("https://93.184.216.34/path") == [
        ("93.184.216.34", 443)
    ]
    assert validate_and_resolve("http://93.184.216.34:8080/path") == [
        ("93.184.216.34", 8080)
    ]
    with pytest.raises(ValueError, match="no hostname"):
        validate_and_resolve("not-a-url")


def test_validate_and_resolve_rejects_malformed_or_empty_dns_results():
    with patch(
        "app.core.ssrf.socket.getaddrinfo",
        return_value=_resolved("not-an-ip"),
    ):
        with pytest.raises(ValueError, match="unparseable"):
            validate_and_resolve("https://example.test")

    with patch("app.core.ssrf.socket.getaddrinfo", return_value=[]):
        with pytest.raises(ValueError, match="no valid addresses"):
            validate_and_resolve("https://example.test")


def test_validate_and_resolve_returns_all_safe_addresses():
    resolved = _resolved("93.184.216.34", 443) + _resolved("93.184.216.35", 444)
    with patch("app.core.ssrf.socket.getaddrinfo", return_value=resolved):
        assert validate_and_resolve("https://example.test") == [
            ("93.184.216.34", 443),
            ("93.184.216.35", 444),
        ]


_REFUSED_ADDRESSES = {
    "private": "10.1.2.3",
    "loopback": "127.0.0.2",
    "link-local": "169.254.169.254",
    "ipv6-link-local": "fe80::1",
    "ipv6-mapped": "::ffff:10.1.2.3",
    "6to4-private": "2002:0a01:0203::1",
    "unique-local-fd": "fd00::1",
    "unique-local-fc": "fc00::1",
    "carrier-grade-nat": "100.64.0.1",
    "multicast": "224.0.0.1",
    "ipv6-multicast": "ff02::1",
    "unspecified": str(IPv4Address(0)),
    "ipv6-unspecified": "::",
}


@pytest.mark.parametrize("address", _REFUSED_ADDRESSES.values(), ids=_REFUSED_ADDRESSES)
@pytest.mark.asyncio
async def test_every_entry_point_refuses_the_address_written_or_resolved(address):
    literal = f"[{address}]" if ":" in address else address
    loop = AsyncMock()
    loop.getaddrinfo.return_value = _resolved(address)

    with patch("app.core.ssrf.socket.getaddrinfo") as resolver:
        with pytest.raises(ValueError, match=r"private/reserved"):
            validate_public_https_url(f"https://{literal}/push")
        with pytest.raises(ValueError, match=r"^SSRF blocked"):
            validate_url_not_internal(f"https://{literal}/")
        with pytest.raises(ValueError, match=r"^SSRF blocked"):
            validate_and_resolve(f"https://{literal}/")
        with pytest.raises(ValueError, match=r"^SSRF blocked"):
            await validate_url_not_internal_async(f"https://{literal}/")
    resolver.assert_not_called()

    with patch("app.core.ssrf.socket.getaddrinfo", return_value=_resolved(address)):
        with pytest.raises(ValueError, match=r"resolves to internal IP"):
            validate_url_not_internal("https://example.test/")
        with pytest.raises(ValueError, match=r"resolves to internal IP"):
            validate_and_resolve("https://example.test/")
    with patch("app.core.ssrf.asyncio.get_running_loop", return_value=loop):
        with pytest.raises(ValueError, match=r"resolves to internal IP"):
            await validate_url_not_internal_async("https://example.test/")


@pytest.mark.parametrize(
    "url",
    [
        "http://example.test/push",
        "ftp://example.test/push",
        "file:///etc/hosts",
        "gopher://example.test/",
        "//example.test/push",
    ],
)
def test_a_push_endpoint_of_another_scheme_is_refused(url):
    with pytest.raises(ValueError, match=r"^URL must use https scheme$"):
        validate_public_https_url(url)


def test_one_private_answer_among_public_ones_refuses_the_host():
    answers = _resolved("93.184.216.34") + _resolved("10.1.2.3")

    with patch("app.core.ssrf.socket.getaddrinfo", return_value=answers):
        with pytest.raises(ValueError, match=r"internal IP 10\.1\.2\.3$"):
            validate_and_resolve("https://example.test/")
