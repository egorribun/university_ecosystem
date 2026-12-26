"""Behavioural tests for CSP settings policy assembly and dev overrides."""

from __future__ import annotations

from app.core.config.mixins.csp_settings import CspSettingsMixin


class _CspSettings(CspSettingsMixin):
    """Minimal concrete settings wrapper exposing optional runtime flags."""

    def __init__(
        self,
        *,
        is_development: bool = False,
        security_connect_src_extra: str | list[str] = "",
        security_csp_report_uri: str = "",
        security_csp: str = "",
        frontend_origins_list: list[str] | None = None,
    ) -> None:
        self.is_development = is_development
        self.security_connect_src_extra = security_connect_src_extra
        self.security_csp_report_uri = security_csp_report_uri
        self.security_csp = security_csp
        if frontend_origins_list is not None:
            self.frontend_origins_list = frontend_origins_list


def _directive_tokens(policy: str, name: str) -> list[str]:
    prefix = f"{name} "
    for directive in policy.split("; "):
        if directive.startswith(prefix):
            return directive.removeprefix(prefix).split()
    raise AssertionError(f"directive {name!r} missing from {policy!r}")


def test_bare_mixin_defaults_to_production_policy() -> None:
    policy = CspSettingsMixin().build_csp_policy(nonce="n-1", report_only=False)

    assert "'nonce-n-1'" in _directive_tokens(policy, "script-src")
    assert "upgrade-insecure-requests" in policy.split("; ")
    assert "require-trusted-types-for 'script'" in policy.split("; ")
    connect_tokens = _directive_tokens(policy, "connect-src")
    assert "http://localhost:5173" not in connect_tokens
    assert "http://127.0.0.1:5173" not in connect_tokens


def test_development_policy_adds_loopback_origins_without_frontend_origins_attr() -> (
    None
):
    settings = _CspSettings(
        is_development=True,
        security_connect_src_extra="https://api.example.test",
    )
    policy = settings.build_csp_policy(nonce=None, report_only=False)

    assert "'unsafe-inline'" in _directive_tokens(policy, "script-src")
    assert "upgrade-insecure-requests" not in policy.split("; ")
    assert _directive_tokens(policy, "connect-src") == [
        "'self'",
        "http://127.0.0.1:5173",
        "http://127.0.0.1:8000",
        "http://127.0.0.1:8081",
        "http://localhost:5173",
        "http://localhost:8081",
        "https://api.example.test",
        "ws://127.0.0.1:5173",
        "ws://localhost:5173",
    ]


def test_development_frontend_origins_trim_deduplicate_and_derive_ws_origins() -> None:
    settings = _CspSettings(
        is_development=True,
        security_connect_src_extra="https://api.example.test",
        frontend_origins_list=[
            "/",
            "https://example.test/X",
            "https://app.example.test/",
            "HTTPS://APP.EXAMPLE.TEST",
            "https://Api.Example.Test",
            "http://LOCALHOST:5173",
            "http:///missing-host",
            "https://portal.example.test",
            "https://PORTAL.EXAMPLE.TEST",
        ],
    )
    policy = settings.build_csp_policy(nonce=None, report_only=False)
    connect_tokens = _directive_tokens(policy, "connect-src")

    assert connect_tokens == [
        "'self'",
        "http:///missing-host",
        "http://127.0.0.1:5173",
        "http://127.0.0.1:8000",
        "http://127.0.0.1:8081",
        "http://localhost:5173",
        "http://localhost:8081",
        "https://api.example.test",
        "https://app.example.test",
        "https://example.test/X",
        "https://portal.example.test",
        "ws://127.0.0.1:5173",
        "ws://localhost:5173",
        "wss://Api.Example.Test",
        "wss://app.example.test",
        "wss://example.test",
        "wss://portal.example.test",
    ]
    assert "HTTPS://APP.EXAMPLE.TEST" not in connect_tokens
    assert "https://Api.Example.Test" not in connect_tokens
    assert "ws://LOCALHOST:5173" not in connect_tokens
    assert "wss://PORTAL.EXAMPLE.TEST" not in connect_tokens
    assert "ws://" not in connect_tokens
    assert "XXXX" not in policy


def test_build_csp_policy_forwards_report_only_report_uri_and_custom_policy() -> None:
    report_only_settings = _CspSettings(security_csp_report_uri="/csp-report")
    report_only_policy = report_only_settings.build_csp_policy(
        nonce="n-2",
        report_only=True,
    )
    assert "require-trusted-types-for 'script'" not in report_only_policy.split("; ")
    assert report_only_policy.endswith("; report-uri /csp-report")

    custom_settings = _CspSettings(security_csp="default-src 'none'; script-src 'self'")
    assert (
        custom_settings.build_csp_policy(nonce=None, report_only=False)
        == "default-src 'none'; script-src 'self'"
    )
