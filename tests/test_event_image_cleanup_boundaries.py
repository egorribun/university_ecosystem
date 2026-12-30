from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from types import TracebackType
from unittest.mock import AsyncMock, MagicMock

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.tenant import (
    bypass_rls_ctx,
    get_bypass_rls,
    get_current_tenant,
    set_bypass_rls,
)
from app.models import Event
from app.services import event_image_cleanup
from app.services.event_image_cleanup import (
    EVENT_IMAGE_PREFIX,
    cleanup_orphan_event_images,
)
from app.services.storage import StoredObject
from tests.helpers.log_events import captured_log_events

NOW = datetime(2030, 6, 15, 12, 0, tzinfo=UTC)


def _key(extension: str = "jpg") -> str:
    return f"{EVENT_IMAGE_PREFIX}event_{uuid.uuid4()}_{uuid.uuid4().hex}.{extension}"


class _RecordingBackend:
    def __init__(self, objects: list[StoredObject]) -> None:
        self._objects = objects
        self.deleted: list[str] = []

    async def list_objects(
        self, prefix: str, *, limit: int, start_after: str | None = None
    ) -> list[StoredObject]:
        if limit <= 0:
            return []
        items = self._objects
        if start_after is not None:
            items = [obj for obj in items if obj.key > start_after]
        return items[:limit]

    async def delete_file(self, file_url: str) -> None:
        self.deleted.append(file_url)


class _SessionContext:
    def __init__(self, session: AsyncMock) -> None:
        self._session = session

    async def __aenter__(self) -> AsyncMock:
        return self._session

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> bool:
        return False


@pytest.mark.asyncio
async def test_cleanup_preserves_existing_bypass_rls_and_forwards_retention(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    orphan = _key()
    three_hours_old = NOW - timedelta(hours=3)
    backend = _RecordingBackend([StoredObject(orphan, three_hours_old)])
    observed: list[tuple[str, bool]] = []

    found = MagicMock()
    found.__aiter__.return_value = []
    found.close = AsyncMock()

    async def _search(*_args: object, **_kwargs: object) -> MagicMock:
        observed.append((get_current_tenant(), get_bypass_rls()))
        return found

    session = AsyncMock()
    session.stream_scalars = AsyncMock(side_effect=_search)
    session.get_bind = MagicMock()
    session.get_bind.return_value.dialect.name = "sqlite"
    # The one visible event.
    session.scalar = AsyncMock(return_value=uuid.uuid4())
    monkeypatch.setattr(settings, "mvp_tenant_id", uuid.uuid4())
    monkeypatch.setattr(settings, "event_image_orphan_retention_hours", 24)
    monkeypatch.setattr(
        event_image_cleanup,
        "async_session",
        lambda: _SessionContext(session),
    )

    token = set_bypass_rls(True)
    try:
        deleted = await cleanup_orphan_event_images(
            backend=backend,
            now=NOW,
            retention=timedelta(hours=2),
        )
        assert deleted == 1
        assert backend.deleted == [orphan]
        assert observed == [("", True), ("", True)]
        assert (get_current_tenant(), get_bypass_rls()) == ("", True)
    finally:
        bypass_rls_ctx.reset(token)


@pytest.mark.asyncio
async def test_cleanup_handles_exact_cutoff_basename_refs_and_multiple_orphans(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    referenced_key = _key("png")
    referenced_name = referenced_key.removeprefix(EVENT_IMAGE_PREFIX)
    orphan_at_cutoff = _key("jpg")
    second_orphan = _key("webp")
    retention = timedelta(hours=12)
    cutoff = NOW - retention

    db_session.add(
        Event(
            title="Referenced by filename only",
            starts_at=NOW + timedelta(days=1),
            ends_at=NOW + timedelta(days=1, hours=2),
            image_url=f"/uploads/{referenced_name}",
        )
    )
    await db_session.commit()

    backend = _RecordingBackend(
        [
            StoredObject(referenced_key, cutoff - timedelta(hours=1)),
            StoredObject(orphan_at_cutoff, cutoff),
            StoredObject(second_orphan, cutoff - timedelta(minutes=1)),
        ]
    )

    with captured_log_events(event_image_cleanup) as events:
        deleted = await cleanup_orphan_event_images(
            db=db_session,
            backend=backend,
            now=NOW,
            retention=retention,
        )

    assert deleted == 2
    assert backend.deleted == [orphan_at_cutoff, second_orphan]
    assert [(e["event"], e["log_level"], e["count"]) for e in events] == [
        ("event_image_orphans_removed", "info", 2)
    ]
