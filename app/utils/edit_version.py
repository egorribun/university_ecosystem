"""Optimistic locking for records that two people can edit at once.

The *edit version* of a record is a hash of the fields an editor can change. It
is computed from the stored values, so it needs no column: background writes
(embeddings, the search vector), likes, comments, registrations and attached
files leave it unchanged. A form sends the version it was filled from as
``If-Match``, and the service compares it with the row it has locked.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Iterable, Mapping
from datetime import UTC, datetime
from typing import Any

from app.core.exceptions.domain import EditConflict


def _comparable(value: Any) -> Any:
    if isinstance(value, datetime):
        # Stored instants are UTC; SQLite returns them without the zone.
        aware = value if value.tzinfo else value.replace(tzinfo=UTC)
        return aware.astimezone(UTC).isoformat()
    if isinstance(value, str):
        # Response schemas and DTOs strip surrounding whitespace and rows do not,
        # yet one row must give one version from either side.
        return value.strip()
    return value


def edit_version(record: object, fields: Iterable[str]) -> str:
    """Return the version of the editable ``fields`` of ``record``."""
    values = {name: _comparable(getattr(record, name)) for name in fields}
    payload = json.dumps(values, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _names_version(if_match: str, version: str) -> bool:
    """RFC 9110 If-Match: strong comparison, or ``*`` for whatever is current."""
    current = f'"{version}"'
    return any(item.strip() in ("*", current) for item in if_match.split(","))


def edit_needs_write(
    record: object,
    fields: Iterable[str],
    updates: Mapping[str, Any],
    if_match: str | None,
) -> bool:
    """Check the precondition of an edit against the locked ``record``.

    ``True`` means ``updates`` may be applied. ``False`` means the edit names an
    older version but the record already holds every value it asks for (the same
    save sent again after its answer was lost), so there is nothing to write.
    Anything else raises :class:`EditConflict`. An edit without ``If-Match`` asks
    for no precondition and is applied.
    """
    if if_match is None or _names_version(if_match, edit_version(record, fields)):
        return True
    if all(
        _comparable(getattr(record, name)) == _comparable(value)
        for name, value in updates.items()
    ):
        return False
    raise EditConflict
