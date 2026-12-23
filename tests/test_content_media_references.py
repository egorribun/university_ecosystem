"""References that keep an event image, and the record of a failed check."""

from __future__ import annotations

import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.services import content_media
from app.services.storage import StaticFSStorage
from tests.test_event_news_image_ownership import _persist_event


@pytest.fixture
def backend(tmp_path, monkeypatch: pytest.MonkeyPatch) -> StaticFSStorage:
    backend = StaticFSStorage(base_dir=tmp_path, base_url="/static")
    monkeypatch.setattr(content_media, "_get_storage_backend", lambda: backend)
    monkeypatch.setattr(backend, "delete_file", AsyncMock())
    return backend


def _image_url(event_id: uuid.UUID) -> str:
    return f"/static/tmp/event_images/event_{event_id}_{'a' * 32}.jpg"


@pytest.mark.asyncio
@pytest.mark.parametrize("suffix", ["?a=1?b=2", "#a#b"], ids=["query", "fragment"])
async def test_decorated_reference_to_the_same_file_keeps_the_image(
    backend: StaticFSStorage, db_session, user_factory, suffix: str
) -> None:
    owner = await _persist_event(db_session, await user_factory())
    other = await _persist_event(db_session, await user_factory())
    url = _image_url(owner.id)
    other.image_url = f"/static/alias/{url.rsplit('/', 1)[-1]}{suffix}"
    await db_session.commit()

    removed = await content_media.delete_unreferenced_owned_event_image(
        url, event_id=owner.id, db_session=db_session
    )

    assert removed is False
    backend.delete_file.assert_not_awaited()


@pytest.mark.asyncio
async def test_failed_reference_check_keeps_the_image_and_names_the_error(
    backend: StaticFSStorage, monkeypatch: pytest.MonkeyPatch
) -> None:
    event_id = uuid.uuid4()
    warning = MagicMock()
    monkeypatch.setattr(content_media.logger, "warning", warning)
    session = SimpleNamespace(
        get_bind=lambda: SimpleNamespace(dialect=SimpleNamespace(name="sqlite")),
        execute=AsyncMock(side_effect=RuntimeError("boom")),
    )

    removed = await content_media.delete_unreferenced_owned_event_image(
        _image_url(event_id), event_id=event_id, db_session=session
    )

    assert removed is False
    backend.delete_file.assert_not_awaited()
    warning.assert_called_once_with(
        "event_image_reference_check_failed", error_type="RuntimeError"
    )
