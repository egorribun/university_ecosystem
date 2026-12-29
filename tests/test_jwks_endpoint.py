"""Unit tests for the JWKS endpoint."""

from __future__ import annotations

import base64
import json
from types import SimpleNamespace
from unittest.mock import patch

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec, rsa

from app.api import well_known


def generate_rsa_pem() -> str:
    private_key = rsa.generate_private_key(
        public_exponent=65537,
        key_size=2048,
    )
    return private_key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.TraditionalOpenSSL,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("utf-8")


def generate_rsa_pems() -> tuple[str, str, rsa.RSAPublicKey]:
    private_key = rsa.generate_private_key(
        public_exponent=65537,
        key_size=2048,
    )
    private_pem = private_key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("utf-8")
    public_pem = (
        private_key.public_key()
        .public_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PublicFormat.SubjectPublicKeyInfo,
        )
        .decode("utf-8")
    )
    return private_pem, public_pem, private_key.public_key()


def _b64url_integer(number: int) -> str:
    value = number.to_bytes((number.bit_length() + 7) // 8, byteorder="big")
    return base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")


class TestGetJwks:
    async def test_returns_all_registered_keys(self, root_client) -> None:
        """Every key in the signing registry must appear in the response."""
        pem_a = generate_rsa_pem()
        pem_b = generate_rsa_pem()
        fake_registry = {"kid-a": pem_a, "kid-b": pem_b}
        with patch("app.api.well_known.settings") as mock_settings:
            mock_settings.jwt_signing_key_registry = fake_registry
            mock_settings.jwt_signing_active_kid = "kid-a"
            mock_settings.algorithm = "RS256"
            response = await root_client.get("/.well-known/jwks.json")

        assert response.status_code == 200
        data = response.json()
        kids = {k["kid"] for k in data["keys"]}
        assert kids == {"kid-a", "kid-b"}

    async def test_publishes_all_keys_regardless_of_active_kid_position(
        self, root_client
    ) -> None:
        """All registered keys are emitted regardless of active kid position."""
        pem_old = generate_rsa_pem()
        pem_primary = generate_rsa_pem()
        fake_registry = {"kid-old": pem_old, "kid-primary": pem_primary}
        with patch("app.api.well_known.settings") as mock_settings:
            mock_settings.jwt_signing_key_registry = fake_registry
            mock_settings.jwt_signing_active_kid = "kid-primary"
            mock_settings.algorithm = "RS256"
            response = await root_client.get("/.well-known/jwks.json")

        assert response.status_code == 200
        keys = response.json()["keys"]
        assert len(keys) == 2
        assert {key["kid"] for key in keys} == {"kid-old", "kid-primary"}

    async def test_key_metadata_fields(self, root_client) -> None:
        """Each key entry must have the correct RFC 7517 fields (no raw secret)."""
        pem = generate_rsa_pem()

        with patch("app.api.well_known.settings") as mock_settings:
            mock_settings.jwt_signing_key_registry = {"k1": pem}
            mock_settings.jwt_signing_active_kid = "k1"
            mock_settings.algorithm = "RS256"
            response = await root_client.get("/.well-known/jwks.json")

        key = response.json()["keys"][0]
        assert key["kty"] == "RSA"
        assert key["use"] == "sig"
        assert key["alg"] == "RS256"
        assert key["kid"] == "k1"
        # Raw secret must NEVER appear in the response.
        assert "d" not in key
        assert "p" not in key
        assert "password" not in str(response.json())

    async def test_public_only_retained_key_is_published_with_active_signer(
        self, root_client
    ) -> None:
        old_private, old_public, old_public_key = generate_rsa_pems()
        new_private, _, new_public_key = generate_rsa_pems()
        ec_private_key = ec.generate_private_key(ec.SECP256R1())
        ec_private = ec_private_key.private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.PKCS8,
            encryption_algorithm=serialization.NoEncryption(),
        ).decode("utf-8")
        ec_public = (
            ec_private_key.public_key()
            .public_bytes(
                encoding=serialization.Encoding.PEM,
                format=serialization.PublicFormat.SubjectPublicKeyInfo,
            )
            .decode("utf-8")
        )
        malformed_pem = (
            "-----BEGIN RSA PUBLIC KEY-----\nmalformed\n-----END RSA PUBLIC KEY-----"
        )
        fake_registry = {
            "old": old_public,
            "new": new_private,
            "ec-public": ec_public,
            "ec-private": ec_private,
            "malformed": malformed_pem,
        }

        with patch("app.api.well_known.settings") as mock_settings:
            mock_settings.jwt_signing_key_registry = fake_registry
            mock_settings.jwt_signing_active_kid = "new"
            mock_settings.algorithm = "RS256"
            response = await root_client.get("/.well-known/jwks.json")

        assert response.status_code == 200
        data = response.json()
        by_kid = {key["kid"]: key for key in data["keys"]}
        assert set(by_kid) == {"old", "new"}

        for kid, public_key in (
            ("old", old_public_key),
            ("new", new_public_key),
        ):
            jwk = by_kid[kid]
            numbers = public_key.public_numbers()
            assert jwk["n"] == _b64url_integer(numbers.n)
            assert jwk["e"] == _b64url_integer(numbers.e)
            assert set(jwk) == {"kty", "use", "kid", "alg", "n", "e"}
            assert not ({"d", "p", "q", "dp", "dq", "qi"} & set(jwk))

        serialized = json.dumps(data, sort_keys=True)
        assert all(
            private_pem not in serialized
            for private_pem in (old_private, new_private, ec_private)
        )

    async def test_non_rs256_algorithm(self, root_client) -> None:
        """When algorithm is not RS256, return empty keys list."""
        with patch("app.api.well_known.settings") as mock_settings:
            mock_settings.algorithm = "HS256"
            response = await root_client.get("/.well-known/jwks.json")
        assert response.status_code == 200
        assert response.json() == {"keys": []}

    async def test_invalid_pem_structure(self, root_client) -> None:
        """When PEM secret does not start with -----BEGIN, it is skipped."""
        fake_registry = {"kid-a": "not-a-pem"}
        with patch("app.api.well_known.settings") as mock_settings:
            mock_settings.jwt_signing_key_registry = fake_registry
            mock_settings.algorithm = "RS256"
            response = await root_client.get("/.well-known/jwks.json")
        assert response.status_code == 200
        assert response.json() == {"keys": []}

    async def test_not_rsa_private_key(self, root_client) -> None:
        """When PEM is valid but loads as non-RSA key, it is skipped."""
        pem_content = "-----BEGIN PRIVATE KEY-----"  # pragma: allowlist secret
        fake_registry = {"kid-a": pem_content}
        with (
            patch("app.api.well_known.settings") as mock_settings,
            patch(
                "cryptography.hazmat.primitives.serialization.load_pem_private_key"
            ) as mock_load,
        ):
            mock_settings.jwt_signing_key_registry = fake_registry
            mock_settings.algorithm = "RS256"
            # Return a non-RSA private key (e.g., mock object)
            mock_load.return_value = "not-rsa-key"
            response = await root_client.get("/.well-known/jwks.json")
        assert response.status_code == 200
        assert response.json() == {"keys": []}

    async def test_jwk_generation_exception_logged(self, root_client) -> None:
        """Exceptions in JWK generation are caught, logged, and the key is skipped."""
        pem_content = "-----BEGIN PRIVATE KEY-----"  # pragma: allowlist secret
        fake_registry = {"kid-a": pem_content}
        with (
            patch("app.api.well_known.settings") as mock_settings,
            patch(
                "cryptography.hazmat.primitives.serialization.load_pem_private_key"
            ) as mock_load,
            patch(
                "cryptography.hazmat.primitives.serialization.load_pem_public_key"
            ) as mock_load_public,
            patch("app.api.well_known._logger") as mock_logger,
        ):
            mock_settings.jwt_signing_key_registry = fake_registry
            mock_settings.algorithm = "RS256"
            mock_load.side_effect = RuntimeError("boom")
            response = await root_client.get("/.well-known/jwks.json")
        assert response.status_code == 200
        assert response.json() == {"keys": []}
        mock_load_public.assert_not_called()
        mock_logger.warning.assert_called_once_with(
            "Failed to generate JWK for kid %s: %s", "kid-a", "RuntimeError"
        )


async def test_exponent_with_its_top_bit_set_has_no_leading_zero_octet() -> None:
    """RFC 7518 wants the shortest octet string for the exponent: 251 is one byte."""
    modulus = (
        rsa.generate_private_key(public_exponent=65537, key_size=2048)
        .public_key()
        .public_numbers()
        .n
    )
    public_pem = (
        rsa.RSAPublicNumbers(e=251, n=modulus)
        .public_key()
        .public_bytes(
            serialization.Encoding.PEM,
            serialization.PublicFormat.SubjectPublicKeyInfo,
        )
        .decode("ascii")
    )

    published = await well_known.get_jwks(
        SimpleNamespace(
            algorithm="RS256", jwt_signing_key_registry={"small-exponent": public_pem}
        )
    )

    assert [(key.kid, key.e) for key in published.keys] == [("small-exponent", "-w")]
