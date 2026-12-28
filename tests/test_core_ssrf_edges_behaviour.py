from __future__ import annotations

from unittest.mock import patch

import pytest

from app.core.ssrf import validate_public_https_url


@pytest.mark.parametrize("raw_url", ["", "   ", "\t\n", None, 123])
def test_validate_public_https_url_rejects_empty_or_non_string(raw_url: object) -> None:
    with pytest.raises(ValueError) as exc_info:
        validate_public_https_url(raw_url)
    assert str(exc_info.value) == "URL must not be empty"


@pytest.mark.parametrize(
    "url",
    [
        "http://example.test/push",
        "ftp://example.test/push",
        "ws://example.test/push",
        "example.test/push",
        "//example.test/push",
    ],
)
def test_validate_public_https_url_rejects_non_https_schemes(url: str) -> None:
    with pytest.raises(ValueError) as exc_info:
        validate_public_https_url(url)
    assert str(exc_info.value) == "URL must use https scheme"


def test_validate_public_https_url_accepts_uppercase_scheme_and_whitespace() -> None:
    assert validate_public_https_url("  HTTPS://Example.Test/push?a=1#frag  ") is None


def test_validate_public_https_url_rejects_missing_netloc() -> None:
    with pytest.raises(ValueError) as exc_info:
        validate_public_https_url("https:///push")
    assert str(exc_info.value) == "URL must include a host and no credentials"


@pytest.mark.parametrize(
    ("account", "marker"),
    [
        ("reader", None),
        (None, "entry"),
        ("reader", "entry"),
        ("reader", ""),
    ],
)
def test_validate_public_https_url_rejects_credentials(
    account: str | None,
    marker: str | None,
) -> None:
    if account is not None and marker is not None:
        userinfo = f"{account}:{marker}"
    elif account is not None:
        userinfo = account
    else:
        userinfo = f":{marker}"
    with pytest.raises(ValueError) as exc_info:
        validate_public_https_url(f"https://{userinfo}@example.test/push")
    assert str(exc_info.value) == "URL must include a host and no credentials"


@pytest.mark.parametrize("url", ["https://:443/push", "https://:/push"])
def test_validate_public_https_url_rejects_missing_hostname(url: str) -> None:
    with pytest.raises(ValueError) as exc_info:
        validate_public_https_url(url)
    assert str(exc_info.value) == "URL has no hostname"


@pytest.mark.parametrize(
    ("url", "has_cause"),
    [
        ("https://example.test:0/push", False),
        ("https://example.test:abc/push", True),
        ("https://example.test:65536/push", True),
        ("https://example.test:99999/push", True),
        ("https://example.test:-1/push", True),
    ],
)
def test_validate_public_https_url_rejects_invalid_ports(
    url: str,
    has_cause: bool,
) -> None:
    with pytest.raises(ValueError) as exc_info:
        validate_public_https_url(url)
    assert str(exc_info.value) == "URL has an invalid port"
    if has_cause:
        assert isinstance(exc_info.value.__cause__, ValueError)
    else:
        assert exc_info.value.__cause__ is None


@pytest.mark.parametrize(
    "url",
    [
        "https://example.test/push",
        "https://example.test:/push",
        "https://example.test:1/push",
        "https://example.test:443/push",
        "https://example.test:65535/push",
    ],
)
def test_validate_public_https_url_accepts_valid_ports(url: str) -> None:
    assert validate_public_https_url(url) is None


@pytest.mark.parametrize(
    "url",
    [
        "https://localhost/",
        "https://localhost./",
        "https://localhost.../",
        "https://LOCALHOST./",
        "https://localhost.localdomain/",
        "https://localhost.localdomain./",
        "https://LOCALHOST.LOCALDOMAIN./",
        "https://localhost.:443/push",
    ],
)
def test_validate_public_https_url_rejects_local_hostnames(url: str) -> None:
    with pytest.raises(ValueError) as exc_info:
        validate_public_https_url(url)
    assert str(exc_info.value) == "URL hostname is local"


@pytest.mark.parametrize(
    "url",
    [
        "https://localhostX/",
        "https://localhostx/",
        "https://localhost.localdomainX/",
        "https://localhost.localdomainx/",
        "https://sub.localhost.example.test/",
    ],
)
def test_validate_public_https_url_accepts_non_local_suffix_hostnames(url: str) -> None:
    assert validate_public_https_url(url) is None


@pytest.mark.parametrize(
    "url",
    [
        "https://93.184.216.34/push",
        "https://93.184.216.34:443/push",
        "https://93.184.216.34./push",
        "https://[2606:2800:220:1:248:1893:25c8:1946]/push",
        "https://[::ffff:93.184.216.34]/push",
    ],
)
def test_validate_public_https_url_accepts_public_ip_literals(url: str) -> None:
    with patch("app.core.ssrf.socket.getaddrinfo") as resolver:
        assert validate_public_https_url(url) is None
    resolver.assert_not_called()


@pytest.mark.parametrize(
    ("url", "expected_address"),
    [
        ("https://127.0.0.1/push", "127.0.0.1"),
        ("https://127.0.0.1./push", "127.0.0.1"),
        ("https://10.0.0.1/push", "10.0.0.1"),
        ("https://172.16.0.1/push", "172.16.0.1"),
        ("https://192.168.1.1/push", "192.168.1.1"),
        ("https://169.254.169.254/push", "169.254.169.254"),
        ("https://100.64.0.1/push", "100.64.0.1"),
        ("https://198.18.0.1/push", "198.18.0.1"),
        ("https://224.0.0.1/push", "224.0.0.1"),
        ("https://240.0.0.1/push", "240.0.0.1"),
        ("https://[::1]/push", "::1"),
        ("https://[::ffff:127.0.0.1]/push", "::ffff:127.0.0.1"),
        ("https://[fc00::1]/push", "fc00::1"),
        ("https://[fe80::1]/push", "fe80::1"),
        ("https://[fe80::1%eth0]/push", "fe80::1%eth0"),
        ("https://[fe80::1%X]/push", "fe80::1%x"),
        ("https://[fe80::1%X.]/push", "fe80::1%x"),
        ("https://[fec0::1]/push", "fec0::1"),
        ("https://[ff02::1]/push", "ff02::1"),
        ("https://[64:ff9b::1]/push", "64:ff9b::1"),
        ("https://[64:ff9b:1::1]/push", "64:ff9b:1::1"),
    ],
)
def test_validate_public_https_url_rejects_blocked_ip_literals(
    url: str,
    expected_address: str,
) -> None:
    with patch("app.core.ssrf.socket.getaddrinfo") as resolver:
        with pytest.raises(ValueError) as exc_info:
            validate_public_https_url(url)
    assert (
        str(exc_info.value)
        == f"URL resolves to a private/reserved address: {expected_address}"
    )
    resolver.assert_not_called()
