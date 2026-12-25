"""CWV envelope session binding, encoding and observation identity."""

from __future__ import annotations

from datetime import UTC, datetime
from types import SimpleNamespace

import pytest
from fastapi import HTTPException, Request, status

from app.api.cwv import _raise_contract_error, _verified_session_id
from app.services.cwv import (
    CwvEnvelopeError,
    CwvOriginError,
    CwvRumBinding,
    _b64url_encode,
    build_observation,
    issue_envelope,
    renew_envelope,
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


def test_a_rejected_origin_says_that_the_request_was_rejected() -> None:
    with pytest.raises(HTTPException) as caught:
        _raise_contract_error(CwvOriginError("foreign origin"))

    assert caught.value.status_code == status.HTTP_403_FORBIDDEN
    assert caught.value.detail == "CWV request rejected"
