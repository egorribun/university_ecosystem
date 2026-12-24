"""Mutation-killing behavioral tests for app.api.well_known."""

from __future__ import annotations

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

from app.api import well_known


def test_to_base64url_preserves_trailing_x_and_strips_padding() -> None:
    assert well_known._to_base64url(b"\x00\x00\x17") == "AAAX"
    assert well_known._to_base64url(b"\x00") == "AA"


def test_get_jwk_from_pem_encodes_eight_bit_exponent_without_leading_zero() -> None:
    base_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    modulus = base_key.public_key().public_numbers().n
    public_key = rsa.RSAPublicNumbers(e=251, n=modulus).public_key()
    pem_text = public_key.public_bytes(
        serialization.Encoding.PEM,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    ).decode("ascii")

    jwk = well_known._get_jwk_from_pem("kid-exp-251", pem_text, "RS256")

    assert jwk is not None
    assert jwk.kid == "kid-exp-251"
    assert jwk.alg == "RS256"
    assert jwk.e == "-w"
