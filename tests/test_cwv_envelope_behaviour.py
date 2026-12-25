"""CWV envelope session binding, encoding and observation identity."""

from __future__ import annotations

from dataclasses import replace
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from fastapi import HTTPException, Request, status

from app.api.cwv import _raise_contract_error, _verified_session_id
from app.services.cwv import (
    CwvConfigurationError,
    CwvEnvelopeError,
    CwvOriginError,
    CwvRumBinding,
    _b64url_encode,
    _sign_claims,
    build_observation,
    derive_route_group,
    ensure_allowed_origin,
    issue_envelope,
    renew_envelope,
    verify_envelope,
)

_ORIGIN = "https://campus.example.edu"
_NOW = datetime(2026, 8, 25, 12, 0, tzinfo=UTC)
_RELEASE_SHA = "a" * 40
_IMAGE_DIGEST = f"sha256:{'b' * 64}"


def _binding() -> CwvRumBinding:
    return CwvRumBinding(
        enabled=True,
        signing_secret="t" * 40,
        release_sha=_RELEASE_SHA,
        frontend_image_digest=_IMAGE_DIGEST,
        deployment_run_id=42,
        deployment_run_attempt=1,
        deployment_url=_ORIGIN,
        allowed_origins=(_ORIGIN,),
        envelope_ttl_seconds=300,
    )


def test_b64url_encode_preserves_trailing_x_character() -> None:
    assert _b64url_encode(b"\x00\x00\x17") == "AAAX"


def test_renew_envelope_rejects_mismatched_gateway_session_for_same_collector() -> None:
    binding = _binding()
    token, _ = issue_envelope(
        binding,
        origin=_ORIGIN,
        pathname="/dashboard",
        device_class="desktop",
        collector_principal_id="collector-one",
        gateway_session_id="session-one",
        now=_NOW,
        nonce_factory=lambda: "nonce_value_0001",
    )

    with pytest.raises(CwvEnvelopeError) as exc_info:
        renew_envelope(
            binding,
            token=token,
            origin=_ORIGIN,
            pathname="/dashboard",
            device_class="desktop",
            collector_principal_id="collector-one",
            gateway_session_id="session-two",
            now=_NOW,
            nonce_factory=lambda: "nonce_value_0002",
        )

    assert str(exc_info.value) == "CWV envelope session binding is invalid"


def test_build_observation_preserves_release_sha_and_image_digest() -> None:
    binding = _binding()
    token, _ = issue_envelope(
        binding,
        origin=_ORIGIN,
        pathname="/dashboard",
        device_class="desktop",
        collector_principal_id="collector-one",
        gateway_session_id="session-one",
        now=_NOW,
        nonce_factory=lambda: "nonce_value_0003",
    )

    observation = build_observation(
        binding,
        token=token,
        origin=_ORIGIN,
        collector_principal_id="collector-one",
        gateway_session_id="session-one",
        metric="LCP",
        value=1234.5,
        now=_NOW,
    )

    assert observation.release_sha == _RELEASE_SHA
    assert observation.frontend_image_digest == _IMAGE_DIGEST
    assert observation.metric == "LCP"
    assert observation.value == 1234.5


@pytest.mark.parametrize(
    "active_session",
    [
        None,
        SimpleNamespace(jti="   "),
        SimpleNamespace(jti=123),
    ],
)
def test_verified_session_id_rejects_missing_or_blank_jti_with_stable_detail(
    active_session: object | None,
) -> None:
    request = Request(
        {"type": "http", "method": "POST", "path": "/cwv/envelope", "headers": []}
    )
    if active_session is not None:
        request.state.active_session = active_session

    with pytest.raises(HTTPException) as caught:
        _verified_session_id(request)

    assert caught.value.status_code == status.HTTP_401_UNAUTHORIZED
    assert caught.value.detail == "Authenticated session required"


def _issue(
    binding: CwvRumBinding | None = None,
    *,
    pathname: str = "/dashboard",
    nonce: str = "nonce_value_0010",
    session: str = "session-one",
) -> str:
    token, _ = issue_envelope(
        binding or _binding(),
        origin=_ORIGIN,
        pathname=pathname,
        device_class="desktop",
        collector_principal_id="collector-one",
        gateway_session_id=session,
        now=_NOW,
        nonce_factory=lambda: nonce,
    )
    return token


@pytest.mark.parametrize(
    "allowed",
    [
        "http://campus.example.edu",
        "ftp://campus.example.edu",
        "https://",
        "https://someone@campus.example.edu",
        "https://campus.example.edu/path",
        "https://campus.example.edu?page=1",
        "https://campus.example.edu#top",
    ],
)
def test_only_a_bare_https_origin_can_be_configured(allowed: str) -> None:
    binding = replace(_binding(), allowed_origins=(allowed,))

    with pytest.raises(CwvConfigurationError) as caught:
        ensure_allowed_origin(binding, _ORIGIN)

    assert str(caught.value) == "CWV allowed origin must be an HTTPS origin"


@pytest.mark.parametrize(
    ("origin", "message"),
    [
        (None, "CWV request origin is required"),
        ("", "CWV request origin is required"),
        ("https://other.example.edu", "CWV request origin is not allowed"),
        ("http://campus.example.edu", "CWV request origin is not allowed"),
    ],
)
def test_a_refused_request_origin_is_named(origin: str | None, message: str) -> None:
    with pytest.raises(CwvOriginError) as caught:
        ensure_allowed_origin(_binding(), origin)

    assert str(caught.value) == message


@pytest.mark.parametrize(
    ("change", "message"),
    [
        ({"enabled": False}, "CWV RUM is disabled"),
        ({"deployment_run_id": 0}, "CWV deployment run binding is invalid"),
        ({"deployment_run_attempt": 0}, "CWV deployment run binding is invalid"),
        ({"allowed_origins": ()}, "CWV allowed origin list is empty"),
    ],
)
def test_an_unusable_binding_is_named(change: dict, message: str) -> None:
    with pytest.raises(CwvConfigurationError) as caught:
        ensure_allowed_origin(replace(_binding(), **change), _ORIGIN)

    assert str(caught.value) == message


@pytest.mark.parametrize(
    ("pathname", "group"),
    [
        ("/", "core"),
        ("/dashboard/", "core"),
        ("/schedule?next=/map", "core"),
        ("/login#form", "auth"),
        ("/news?page=2", "content"),
        ("/events/42", "content"),
        ("/map", "map_activity"),
        ("/activity", "map_activity"),
        ("/messenger", "messenger_profile_settings_admin"),
        ("/profile", "messenger_profile_settings_admin"),
        ("/settings", "messenger_profile_settings_admin"),
        ("/admin/users", "messenger_profile_settings_admin"),
    ],
)
def test_every_certified_route_has_its_group(pathname: str, group: str) -> None:
    assert derive_route_group(pathname) == group


@pytest.mark.parametrize("pathname", ["/unknown", "/newsX", "/map-old"])
def test_a_route_outside_the_allowlist_is_refused(pathname: str) -> None:
    with pytest.raises(CwvEnvelopeError):
        derive_route_group(pathname)


def test_issued_claims_carry_the_route_and_a_navigation_identity_of_its_own() -> None:
    binding = _binding()
    first = verify_envelope(binding, _issue(pathname="/news"), now=_NOW)
    other_nonce = verify_envelope(binding, _issue(nonce="nonce_value_0011"), now=_NOW)
    other_session = verify_envelope(binding, _issue(session="session-two"), now=_NOW)

    assert (first.route_group, first.device_class) == ("content", "desktop")
    assert (
        len(
            {
                first.navigation_id,
                other_nonce.navigation_id,
                other_session.navigation_id,
            }
        )
        == 3
    )


def test_an_unknown_device_class_is_refused_by_name() -> None:
    with pytest.raises(CwvEnvelopeError) as caught:
        issue_envelope(
            _binding(),
            origin=_ORIGIN,
            pathname="/dashboard",
            device_class="tablet",
            collector_principal_id="collector-one",
            gateway_session_id="session-one",
            now=_NOW,
        )

    assert str(caught.value) == "CWV device class is invalid"


@pytest.mark.parametrize("offset", [-30, 0, 300])
def test_an_envelope_is_valid_from_thirty_seconds_early_to_its_expiry(
    offset: int,
) -> None:
    claims = verify_envelope(_binding(), _issue(), now=_NOW + timedelta(seconds=offset))

    assert claims.nonce == "nonce_value_0010"


@pytest.mark.parametrize("offset", [-31, 301])
def test_an_envelope_outside_its_window_is_refused(offset: int) -> None:
    with pytest.raises(CwvEnvelopeError) as caught:
        verify_envelope(_binding(), _issue(), now=_NOW + timedelta(seconds=offset))

    assert str(caught.value) == "CWV envelope expired or is not yet valid"


@pytest.mark.parametrize(
    ("change", "message"),
    [
        ({"deployment_run_id": 43}, "CWV envelope deployment binding is invalid"),
        ({"deployment_run_attempt": 2}, "CWV envelope deployment binding is invalid"),
        ({"envelope_ttl_seconds": 299}, "CWV envelope lifetime is invalid"),
        ({"signing_secret": "u" * 40}, "CWV envelope signature is invalid"),
    ],
)
def test_an_envelope_of_another_deployment_is_refused(
    change: dict, message: str
) -> None:
    token = _issue()

    with pytest.raises(CwvEnvelopeError) as caught:
        verify_envelope(replace(_binding(), **change), token, now=_NOW)

    assert str(caught.value) == message


@pytest.mark.parametrize(
    "claim",
    ["device_class", "nonce", "collector_id", "session_id", "navigation_id"],
)
def test_a_correctly_signed_envelope_with_a_bad_claim_is_refused(claim: str) -> None:
    binding = _binding()
    good = verify_envelope(binding, _issue(), now=_NOW)
    forged = _sign_claims(binding, replace(good, **{claim: "short"}))

    with pytest.raises(CwvEnvelopeError) as caught:
        verify_envelope(binding, forged, now=_NOW)

    assert str(caught.value) == "CWV envelope claims are invalid"


def test_renewal_keeps_the_navigation_and_refuses_another_route() -> None:
    binding = _binding()
    token = _issue()
    common = {
        "token": token,
        "origin": _ORIGIN,
        "device_class": "desktop",
        "collector_principal_id": "collector-one",
        "gateway_session_id": "session-one",
        "now": _NOW,
        "nonce_factory": lambda: "nonce_value_0012",
    }

    renewed, _ = renew_envelope(binding, pathname="/schedule", **common)
    with pytest.raises(CwvEnvelopeError) as caught:
        renew_envelope(binding, pathname="/news", **common)

    before = verify_envelope(binding, token, now=_NOW)
    after = verify_envelope(binding, renewed, now=_NOW)
    assert (after.route_group, after.navigation_id) == ("core", before.navigation_id)
    assert str(caught.value) == "CWV envelope navigation binding is invalid"


def test_a_rejected_origin_says_that_the_request_was_rejected() -> None:
    with pytest.raises(HTTPException) as caught:
        _raise_contract_error(CwvOriginError("foreign origin"))

    assert caught.value.status_code == status.HTTP_403_FORBIDDEN
    assert caught.value.detail == "CWV request rejected"
