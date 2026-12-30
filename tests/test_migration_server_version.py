"""A migration run refuses an older PostgreSQL server before it starts."""

from __future__ import annotations

import re
from types import SimpleNamespace
from typing import cast

import pytest
from sqlalchemy.engine.interfaces import Dialect

from app.core.db.server_version import require_supported_server


def _dialect(name: str, version: tuple[int, ...] | None) -> Dialect:
    return cast(Dialect, SimpleNamespace(name=name, server_version_info=version))


@pytest.mark.parametrize("version", [(16, 4), (15, 9), (9, 6, 24)])
def test_an_older_postgresql_server_is_refused(version: tuple[int, ...]) -> None:
    running = ".".join(str(part) for part in version)

    with pytest.raises(
        RuntimeError,
        match=(
            rf"17 or newer .* runs {re.escape(running)}; "
            "upgrade the server, then run the migration again"
        ),
    ):
        require_supported_server(_dialect("postgresql", version))


@pytest.mark.parametrize(
    ("name", "version"),
    [
        ("postgresql", (17,)),
        ("postgresql", (17, 0)),
        ("postgresql", (18,)),
        ("postgresql", None),
        ("sqlite", (3, 45, 1)),
    ],
)
def test_other_servers_are_accepted(name: str, version: tuple[int, ...] | None) -> None:
    require_supported_server(_dialect(name, version))
