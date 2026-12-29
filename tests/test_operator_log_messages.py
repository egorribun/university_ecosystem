"""Failure logs keep a safe cause that an operator can act on."""

from unittest.mock import MagicMock

from app.api import well_known


def test_unreadable_signing_key_is_reported_by_error_type(monkeypatch):
    logger = MagicMock()
    monkeypatch.setattr(well_known, "_logger", logger)

    result = well_known._get_jwk_from_pem(
        "key-one", "-----BEGIN PUBLIC KEY-----\nbroken\n", "RS256"
    )

    assert result is None
    logger.warning.assert_called_once_with(
        "Failed to generate JWK for kid %s: %s", "key-one", "ValueError"
    )
