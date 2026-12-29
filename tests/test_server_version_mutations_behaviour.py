"""Behavioral mutation tests for PostgreSQL minimum version checks."""

from __future__ import annotations

from types import SimpleNamespace
from typing import cast

import pytest
from sqlalchemy.engine.interfaces import Dialect

from app.core.db.server_version import require_supported_server


def _dialect(name: str, version: tuple[int, ...] | None) -> Dialect:
    return cast(Dialect, SimpleNamespace(name=name, server_version_info=version))


def test_require_supported_server_accepts_exact_minimum_tuple_and_reports_full_message() -> (
    None
):
    require_supported_server(_dialect("postgresql", (17,)))

    with pytest.raises(RuntimeError) as exc_info:
        require_supported_server(_dialect("postgresql", (16, 4)))

    assert (
        str(exc_info.value)
        == "PostgreSQL 17 or newer is required, this server runs 16.4; "
        "upgrade the server, then run the migration again"
    )
