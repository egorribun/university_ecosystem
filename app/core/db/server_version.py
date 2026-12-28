"""The database server that a migration run needs."""

from __future__ import annotations

from sqlalchemy.engine.interfaces import Dialect

# News and event search needs ``ALTER COLUMN ... SET EXPRESSION``.
MINIMUM_POSTGRESQL = (17,)


def require_supported_server(dialect: Dialect) -> None:
    """Refuse an older PostgreSQL server before a migration run changes anything."""
    version = dialect.server_version_info
    if dialect.name != "postgresql" or version is None:
        return
    if version < MINIMUM_POSTGRESQL:
        running = ".".join(str(part) for part in version)
        raise RuntimeError(
            f"PostgreSQL 17 or newer is required, this server runs {running}; "
            "upgrade the server, then run the migration again"
        )
