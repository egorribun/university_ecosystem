"""Behavioural tests for Content Security Policy header generation."""

from __future__ import annotations

from app.core.policies.csp import ContentSecurityPolicy


def test_default_policy_generates_production_directives_with_nonce() -> None:
    policy = ContentSecurityPolicy().generate(nonce="n-123")

    assert policy == (
        "default-src 'self'; "
        "script-src 'self' 'nonce-n-123' 'strict-dynamic' 'report-sample'; "
        "style-src 'self' 'unsafe-inline'; "
        "img-src 'self' data: blob:; "
        "connect-src 'self'; "
        "font-src 'self' data:; "
        "object-src 'none'; "
        "base-uri 'self'; "
        "form-action 'self'; "
        "upgrade-insecure-requests; "
        "frame-ancestors 'self'; "
        "trusted-types app goog#html 'allow-duplicates'; "
        "require-trusted-types-for 'script'"
    )


def test_development_policy_includes_local_connect_origins_and_trusted_types() -> None:
    policy = ContentSecurityPolicy(is_development=True).generate()

    assert policy == (
        "default-src 'self' http://localhost:5173; "
        "script-src 'self' 'unsafe-inline' "
        "http://localhost:5173 ws://localhost:5173 'report-sample'; "
        "style-src 'self' 'unsafe-inline'; "
        "img-src 'self' data: blob:; "
        "connect-src 'self' http://127.0.0.1:8000 "
        "http://localhost:5173 http://localhost:8081 ws://localhost:5173; "
        "font-src 'self' data:; "
        "object-src 'none'; "
        "base-uri 'self'; "
        "form-action 'self'; "
        "frame-ancestors 'self'; "
        "trusted-types app goog#html 'allow-duplicates'; "
        "require-trusted-types-for 'script'"
    )


def test_report_only_mode_omits_require_trusted_types_directive() -> None:
    policy = ContentSecurityPolicy(report_only=True).generate(nonce="n-123")

    assert policy == (
        "default-src 'self'; "
        "script-src 'self' 'nonce-n-123' 'strict-dynamic' 'report-sample'; "
        "style-src 'self' 'unsafe-inline'; "
        "img-src 'self' data: blob:; "
        "connect-src 'self'; "
        "font-src 'self' data:; "
        "object-src 'none'; "
        "base-uri 'self'; "
        "form-action 'self'; "
        "upgrade-insecure-requests; "
        "frame-ancestors 'self'; "
        "trusted-types app goog#html 'allow-duplicates'"
    )


def test_connect_src_extra_merges_deduplicates_skips_empty_and_sorts() -> None:
    policy = ContentSecurityPolicy(
        connect_src_extra=[
            "https://api.example.test",
            "",
            "'self'",
            "https://api.example.test",
            "https://cdn.example.test",
        ]
    ).generate(nonce="n-1")

    assert (
        "connect-src 'self' https://api.example.test https://cdn.example.test"
        in policy.split("; ")
    )


def test_missing_nonce_removes_nonce_tokens_without_double_spaces() -> None:
    prod_policy = ContentSecurityPolicy().generate(nonce=None)
    assert "script-src 'self' 'strict-dynamic' 'report-sample'" in prod_policy.split(
        "; "
    )

    custom_policy = ContentSecurityPolicy(
        custom_policy="default-src 'self'; style-src 'self' {nonce}"
    ).generate(nonce=None)
    assert custom_policy == "default-src 'self'; style-src 'self'"


def test_custom_policy_normalizes_semicolons_and_ensures_default_src() -> None:
    spaced = ContentSecurityPolicy(
        custom_policy="  default-src 'self' ; ; script-src 'self'  "
    ).generate()
    assert spaced == "default-src 'self'; script-src 'self'"

    missing_default = ContentSecurityPolicy(
        custom_policy="script-src 'self'"
    ).generate()
    assert missing_default == "default-src 'self'; script-src 'self'"

    uppercase_default = ContentSecurityPolicy(
        custom_policy="DEFAULT-SRC 'none'; script-src 'self'"
    ).generate()
    assert uppercase_default == "DEFAULT-SRC 'none'; script-src 'self'"


def test_report_uri_appending_and_existing_directive_detection() -> None:
    appended = ContentSecurityPolicy(
        custom_policy="default-src 'self'; script-src 'self'",
        report_uri=" /csp-report ",
    ).generate()
    assert appended == "default-src 'self'; script-src 'self'; report-uri /csp-report"

    multi_target = ContentSecurityPolicy(
        custom_policy="default-src 'self'; report-uri /a /b",
        report_uri="/extra",
    ).generate()
    assert multi_target == "default-src 'self'; report-uri /a /b"

    mixed_case = ContentSecurityPolicy(
        custom_policy="default-src 'self'; Report-Uri /existing",
        report_uri="/extra",
    ).generate()
    assert mixed_case == "default-src 'self'; Report-Uri /existing"

    token_named_report_uri = ContentSecurityPolicy(
        custom_policy="default-src 'self'; report-to report-uri",
        report_uri="/csp-report",
    ).generate()
    assert (
        token_named_report_uri
        == "default-src 'self'; report-to report-uri; report-uri /csp-report"
    )


def test_default_policies_omit_unused_google_and_dompurify_news_tokens() -> None:
    from app.core.config.mixins.csp_settings import CspSettingsMixin

    unused_tokens = (
        "dompurify-news",
        "accounts.google.com",
        "fonts.googleapis.com",
        "fonts.gstatic.com",
    )
    for is_dev in (False, True):
        policy = ContentSecurityPolicy(is_development=is_dev).generate(nonce="n-1")
        for token in unused_tokens:
            assert token not in policy, f"Unexpected {token} in policy (dev={is_dev})"

    connect_sources = CspSettingsMixin().security_connect_src_values
    unused_push_hosts = (
        "fcm.googleapis.com",
        "fcmregistrations.googleapis.com",
        "push.services.mozilla.com",
        "push.apple.com",
    )
    for host in unused_push_hosts:
        assert not any(host in source for source in connect_sources), (
            f"Unexpected push endpoint {host} in security_connect_src_values"
        )
