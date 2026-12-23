"""Failure logs keep a safe cause that an operator can act on."""

from pathlib import Path
from unittest.mock import MagicMock

from app.api import well_known
from app.management import normalize_static


def test_failed_rename_rollback_names_the_files_and_the_cause(
    tmp_path: Path, monkeypatch
):
    logger = MagicMock()
    monkeypatch.setattr(normalize_static, "logger", logger)

    def deny(*_args):
        raise PermissionError(13, "Permission denied", str(tmp_path / "secret"))

    monkeypatch.setattr(normalize_static.os, "replace", deny)
    directory = tmp_path / "avatars"

    normalize_static._rollback_renames(
        [(directory / "Old Name.png", directory / "old_name.png")]
    )

    logger.error.assert_called_once_with(
        "Failed to roll back rename %s/%s -> %s: %s (%s)",
        "avatars",
        "old_name.png",
        "Old Name.png",
        "PermissionError",
        "EACCES",
    )


def test_failed_rename_rollback_without_an_error_number(tmp_path: Path, monkeypatch):
    logger = MagicMock()
    monkeypatch.setattr(normalize_static, "logger", logger)
    monkeypatch.setattr(normalize_static.os, "replace", MagicMock(side_effect=OSError))

    normalize_static._rollback_renames([(tmp_path / "a", tmp_path / "b")])

    assert logger.error.call_args.args[-2:] == ("OSError", "unknown")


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
