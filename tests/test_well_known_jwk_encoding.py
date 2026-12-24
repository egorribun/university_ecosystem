"""Base64url encoding of the published public keys."""

from __future__ import annotations

from types import SimpleNamespace

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

from app.api import well_known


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
