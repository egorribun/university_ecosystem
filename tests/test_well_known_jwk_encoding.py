"""Base64url encoding of the published public keys."""

from __future__ import annotations

from types import SimpleNamespace

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

from app.api import well_known
from tests.helpers.log_events import captured_log_events


async def test_jwks_encodes_an_eight_bit_exponent_without_leading_zero_or_padding() -> (
    None
):
    base_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    modulus = base_key.public_key().public_numbers().n
    public_key = rsa.RSAPublicNumbers(e=251, n=modulus).public_key()
    pem_text = public_key.public_bytes(
        serialization.Encoding.PEM,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    ).decode("ascii")
    settings = SimpleNamespace(
        algorithm="RS256", jwt_signing_key_registry={"kid-exp-251": pem_text}
    )

    jwks = await well_known.get_jwks(s=settings)

    assert [(key.kid, key.alg, key.e) for key in jwks.keys] == [
        ("kid-exp-251", "RS256", "-w")
    ]


def test_base64url_drops_only_the_padding() -> None:
    assert well_known._to_base64url(bytes([0, 0, 23])) == "AAAX"
    assert well_known._to_base64url(bytes([251])) == "-w"


def test_a_private_key_publishes_its_public_half_without_leading_zeros() -> None:
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem_text = private_key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode("ascii")

    jwk = well_known._get_jwk_from_pem("current", pem_text, "RS256")

    modulus = private_key.public_key().public_numbers().n
    assert jwk is not None
    assert (jwk.kty, jwk.use, jwk.kid, jwk.alg, jwk.e) == (
        "RSA",
        "sig",
        "current",
        "RS256",
        "AQAB",
    )
    assert jwk.n == well_known._to_base64url(modulus.to_bytes(256, "big"))


def test_an_unreadable_key_is_skipped_and_reported_by_kid_and_class(
    monkeypatch,
) -> None:
    broken = "-----BEGIN PUBLIC KEY-----\nnot a key\n-----END PUBLIC KEY-----\n"

    sink = SimpleNamespace(logger=None)

    with captured_log_events(sink) as events:
        monkeypatch.setattr(well_known, "_logger", sink.logger)
        jwk = well_known._get_jwk_from_pem("broken-kid", broken, "RS256")

    assert jwk is None
    assert [
        (event["log_level"], event["event"], event["positional_args"])
        for event in events
    ] == [
        (
            "warning",
            "Failed to generate JWK for kid %s: %s",
            ("broken-kid", "ValueError"),
        )
    ]
