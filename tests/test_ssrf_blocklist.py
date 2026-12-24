"""Tests for SSRF blocklist validation."""

from __future__ import annotations

from unittest.mock import patch

import pytest

from app.core.ssrf import (
    validate_and_resolve,
    validate_public_https_url,
    validate_url_not_internal,
    validate_url_not_internal_async,
)


class TestSSRFBlocklist:
    """Validates that internal/private IPs are blocked."""

    @pytest.mark.parametrize(
        "url",
        [
            "http://169.254.169.254/latest/meta-data/",  # AWS IMDS
            "http://127.0.0.1:8080/admin",
            "http://10.0.0.1/internal",
            "http://172.16.0.1/",
            "http://192.168.1.1/",
            "http://100.64.0.1/",
            "http://0.0.0.1/",
            "http://[::1]/",
            "http://[::ffff:127.0.0.1]/",
        ],
    )
    def test_blocks_internal_ips(self, url: str) -> None:
        with pytest.raises(ValueError, match="SSRF blocked"):
            validate_url_not_internal(url)

    @pytest.mark.parametrize(
        "url",
        [
            "https://api.openai.com/v1/embeddings",
            "https://api.spotify.com/v1/me",
            "https://api.pwnedpasswords.com/range/ABCDE",
        ],
    )
    def test_allows_public_urls(self, url: str) -> None:
        # Exercise the real address classifier without depending on live DNS.
        public_answer = [(2, 1, 6, "", ("93.184.216.34", 443))]
        with patch("app.core.ssrf.socket.getaddrinfo", return_value=public_answer):
            assert (validate_url_not_internal(url)) is None

    def test_rejects_empty_hostname(self) -> None:
        with pytest.raises(ValueError, match="no hostname"):
            validate_url_not_internal("not-a-url")

    def test_dns_failure_is_fail_closed(self) -> None:
        """DNS failure MUST raise ValueError (fail-closed).

        Previously this was fail-open (silently returned), allowing SSRF when
        an attacker controlled a hostname with intermittent DNS responses.
        """
        import socket

        with patch(
            "app.core.ssrf.socket.getaddrinfo",
            side_effect=socket.gaierror("Name resolution failed"),
        ):
            with pytest.raises(ValueError, match="DNS resolution failed"):
                validate_url_not_internal("https://attacker-controlled.example.com/")

    @pytest.mark.parametrize(
        "url",
        [
            "http://example.com/push",
            "https://127.0.0.1/push",
            "https://[::1]/push",
            "https://[::ffff:127.0.0.1]/push",
            "https://user%3Apassword@example.com/push",
        ],
    )
    def test_push_endpoint_requires_safe_https_url(self, url: str) -> None:
        with pytest.raises(ValueError):
            validate_public_https_url(url)

    def test_push_endpoint_accepts_provider_hostname(self) -> None:
        assert (
            validate_public_https_url("https://push.example.com/wpush/v2/token")
        ) is None

    @pytest.mark.parametrize(
        "url",
        [
            "",
            "https://:443/push",
            "https://example.com:bad/push",
            "https://example.com:65536/push",
            "https://localhost/push",
        ],
    )
    def test_public_https_url_rejects_malformed_and_local_urls(self, url: str) -> None:
        with pytest.raises(ValueError):
            validate_public_https_url(url)

    def test_public_https_url_rejects_out_of_range_parsed_port(self) -> None:
        from types import SimpleNamespace

        parsed = SimpleNamespace(
            scheme="https",
            netloc="push.example.com:0",
            username=None,
            password=None,
            hostname="push.example.com",
            port=0,
        )
        with patch("app.core.ssrf.urlparse", return_value=parsed):
            with pytest.raises(ValueError, match="invalid port"):
                validate_public_https_url("https://push.example.com:0/push")


class TestValidateAndResolve:
    """Tests for DNS-rebinding-safe resolve function."""

    def test_returns_resolved_addrs_for_ip_literal(self) -> None:
        addrs = validate_and_resolve("https://93.184.216.34:443/path")
        assert len(addrs) >= 1
        assert addrs[0] == ("93.184.216.34", 443)

    def test_blocks_internal_ip_literal(self) -> None:
        with pytest.raises(ValueError, match="SSRF blocked"):
            validate_and_resolve("http://127.0.0.1:8080/")

    def test_dns_failure_raises(self) -> None:
        import socket

        with patch(
            "app.core.ssrf.socket.getaddrinfo",
            side_effect=socket.gaierror("Name resolution failed"),
        ):
            with pytest.raises(ValueError, match="DNS resolution failed"):
                validate_and_resolve("https://nonexistent.example.com/")

    def test_blocks_dns_resolving_to_internal(self) -> None:
        """Hostname that resolves to a private IP must be blocked."""
        mock_result = [(2, 1, 6, "", ("10.0.0.1", 443))]
        with patch("app.core.ssrf.socket.getaddrinfo", return_value=mock_result):
            with pytest.raises(ValueError, match="resolves to internal IP"):
                validate_and_resolve("https://evil.attacker.com/")

    def test_returns_port_from_url(self) -> None:
        mock_result = [(2, 1, 6, "", ("93.184.216.34", 8080))]
        with patch("app.core.ssrf.socket.getaddrinfo", return_value=mock_result):
            addrs = validate_and_resolve("http://example.com:8080/")
            assert addrs[0][1] == 8080

    def test_default_https_port(self) -> None:
        mock_result = [(2, 1, 6, "", ("93.184.216.34", 443))]
        with patch("app.core.ssrf.socket.getaddrinfo", return_value=mock_result):
            addrs = validate_and_resolve("https://example.com/")
            assert addrs[0][1] == 443


class TestAsyncSSRFValidation:
    """Tests for async SSRF validation."""

    @pytest.mark.asyncio
    async def test_blocks_internal_ips(self) -> None:
        with pytest.raises(ValueError, match="SSRF blocked"):
            await validate_url_not_internal_async("http://169.254.169.254/")

    @pytest.mark.asyncio
    async def test_allows_public_ips(self) -> None:
        assert (await validate_url_not_internal_async("http://93.184.216.34/")) is None

    @pytest.mark.asyncio
    async def test_dns_failure_is_fail_closed(self) -> None:
        import socket

        with patch("app.core.ssrf.asyncio.get_running_loop") as mock_loop:
            mock_loop.return_value.getaddrinfo = _make_async_raiser(
                socket.gaierror("DNS failed")
            )
            with pytest.raises(ValueError, match="DNS resolution failed"):
                await validate_url_not_internal_async(
                    "https://nonexistent.example.com/"
                )

    @pytest.mark.asyncio
    async def test_rejects_empty_hostname(self) -> None:
        with pytest.raises(ValueError, match="no hostname"):
            await validate_url_not_internal_async("not-a-url")


def _make_async_raiser(exc: Exception):
    """Create an async callable that raises *exc*."""

    async def _raise(*args, **kwargs):
        raise exc

    return _raise


class TestSSRFErrorDetailsAndBoundaries:
    """Validates exact error details, port bounds, and host normalization."""

    @pytest.mark.parametrize(
        ("url", "expected_message"),
        [
            ("", "URL must not be empty"),
            ("   ", "URL must not be empty"),
            ("http://example.com/push", "URL must use https scheme"),
            (
                "https://alice@example.com/push",
                "URL must include a host and no credentials",
            ),
            ("https://:443/push", "URL has no hostname"),
            ("https://example.com:bad/push", "URL has an invalid port"),
            ("https://localhost/push", "URL hostname is local"),
            ("https://localhost./push", "URL hostname is local"),
            ("https://localhost.localdomain/push", "URL hostname is local"),
        ],
    )
    def test_public_https_url_exact_error_messages(
        self, url: str, expected_message: str
    ) -> None:
        with pytest.raises(ValueError) as exc_info:
            validate_public_https_url(url)
        assert str(exc_info.value) == expected_message

    @pytest.mark.parametrize(
        "url",
        [
            "https://push.example.com:1/push",
            "https://push.example.com:65535/push",
        ],
    )
    def test_public_https_url_allows_valid_port_boundaries(self, url: str) -> None:
        assert validate_public_https_url(url) is None

    def test_public_https_url_rejects_parsed_port_above_max(self) -> None:
        from types import SimpleNamespace

        parsed = SimpleNamespace(
            scheme="https",
            netloc="push.example.com:65536",
            username=None,
            password=None,
            hostname="push.example.com",
            port=65536,
        )
        with patch("app.core.ssrf.urlparse", return_value=parsed):
            with pytest.raises(ValueError) as exc_info:
                validate_public_https_url("https://push.example.com:65536/push")
        assert str(exc_info.value) == "URL has an invalid port"

    def test_public_https_url_only_strips_trailing_dots_from_hostname(self) -> None:
        from types import SimpleNamespace

        parsed = SimpleNamespace(
            scheme="https",
            netloc="localhostX",
            username=None,
            password=None,
            hostname="localhostX",
            port=None,
        )
        with patch("app.core.ssrf.urlparse", return_value=parsed):
            assert validate_public_https_url("https://localhostX/push") is None

    def test_check_resolved_reports_offending_address_value(self) -> None:
        import socket

        from app.core.ssrf import _check_resolved

        resolved = [
            (
                socket.AF_INET,
                socket.SOCK_STREAM,
                socket.IPPROTO_TCP,
                "",
                ("bad-ip", 443),
            )
        ]
        with pytest.raises(ValueError) as exc_info:
            _check_resolved("example.test", resolved)
        message = str(exc_info.value)
        assert "'bad-ip'" in message
        assert "not a valid IP" in message

    def test_validate_url_not_internal_exact_messages(self) -> None:
        import socket

        with pytest.raises(ValueError) as exc_info:
            validate_url_not_internal("not-a-url")
        assert str(exc_info.value) == "URL has no hostname"

        resolved = [
            (
                socket.AF_INET,
                socket.SOCK_STREAM,
                socket.IPPROTO_TCP,
                "",
                ("10.0.0.1", 443),
            )
        ]
        with patch("app.core.ssrf.socket.getaddrinfo", return_value=resolved):
            with pytest.raises(ValueError) as exc_info:
                validate_url_not_internal("https://example.test/")
        assert (
            str(exc_info.value)
            == "SSRF blocked: example.test resolves to internal IP 10.0.0.1"
        )

    @pytest.mark.asyncio
    async def test_validate_url_not_internal_async_exact_messages(self) -> None:
        import socket

        with pytest.raises(ValueError) as exc_info:
            await validate_url_not_internal_async("not-a-url")
        assert str(exc_info.value) == "URL has no hostname"

        resolved = [
            (
                socket.AF_INET,
                socket.SOCK_STREAM,
                socket.IPPROTO_TCP,
                "",
                ("10.0.0.1", 443),
            )
        ]

        async def _fake_getaddrinfo(*args: object, **kwargs: object):
            return resolved

        with patch("app.core.ssrf.asyncio.get_running_loop") as mock_loop:
            mock_loop.return_value.getaddrinfo = _fake_getaddrinfo
            with pytest.raises(ValueError) as exc_info:
                await validate_url_not_internal_async("https://example.test/")
        assert (
            str(exc_info.value)
            == "SSRF blocked: example.test resolves to internal IP 10.0.0.1"
        )

    def test_validate_and_resolve_default_http_port_and_empty_host_message(
        self,
    ) -> None:
        assert validate_and_resolve("http://93.184.216.34/path") == [
            ("93.184.216.34", 80)
        ]
        with pytest.raises(ValueError) as exc_info:
            validate_and_resolve("not-a-url")
        assert str(exc_info.value) == "URL has no hostname"
