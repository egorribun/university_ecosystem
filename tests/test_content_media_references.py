"""References that keep an event image, and the record of a failed check."""

from __future__ import annotations

import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.models import News
from app.services import content_media
from app.services.content_media import (
    _owned_event_image_storage,
    delete_unreferenced_owned_event_image,
)
from app.services.storage import S3Storage, StaticFSStorage
from tests.helpers.log_events import captured_log_events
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
        scalar=AsyncMock(side_effect=RuntimeError("boom")),
    )

    removed = await content_media.delete_unreferenced_owned_event_image(
        _image_url(event_id), event_id=event_id, db_session=session
    )

    assert removed is False
    backend.delete_file.assert_not_awaited()
    warning.assert_called_once_with(
        "event_image_reference_check_failed", error_type="RuntimeError"
    )


EVENT_ID = uuid.UUID("33333333-3333-4333-8333-333333333333")
FILENAME = f"event_{EVENT_ID}_{'a' * 32}.jpg"
CANONICAL_KEY = f"tmp/event_images/{FILENAME}"
STATIC_URL = f"/static/{CANONICAL_KEY}"
S3_BASE_URL = "https://cdn.example.com/media"
S3_URL = f"{S3_BASE_URL}/{CANONICAL_KEY}"


def test_owned_event_image_storage_requires_exact_prefix_and_depth(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    backend = StaticFSStorage(base_dir=tmp_path, base_url="/static")
    monkeypatch.setattr(content_media, "_get_storage_backend", lambda: backend)

    assert _owned_event_image_storage(STATIC_URL, EVENT_ID) == (backend, CANONICAL_KEY)
    assert (
        _owned_event_image_storage(f"/static/other/event_images/{FILENAME}", EVENT_ID)
        is None
    )
    assert (
        _owned_event_image_storage(
            f"/static/tmp/event_images/nested/{FILENAME}", EVENT_ID
        )
        is None
    )


async def _decide(db_session, user_factory, backend, shown: str) -> tuple[bool, str]:
    """Whether the replaced picture goes while a news item shows ``shown``."""
    owner = await _persist_event(db_session, await user_factory())
    name = f"event_{owner.id}_{'a' * 32}.jpg"
    url = "/".join((backend.base_url, "tmp", "event_images", name))
    db_session.add(News(title="News", content=f"![poster]({shown.format(name=name)})"))
    await db_session.commit()

    with captured_log_events(content_media) as events:
        deleted = await delete_unreferenced_owned_event_image(
            url, event_id=owner.id, db_session=db_session
        )

    assert events == []
    return deleted, url


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "shown",
    [
        "/static/tmp/event_images/{name}",
        "/static/alias/{name}",
        "/static/{name}?a=1?b=2",
        "/static/{name}#a#b",
        "/static/other/copy-{name}",
        "/static/archive/{name}.backup",
        "https://unconfigured.example.test/uploads/{name}",
    ],
)
async def test_an_image_that_a_news_item_mentions_is_kept(
    backend: StaticFSStorage, db_session, user_factory, shown: str
) -> None:
    deleted, _url = await _decide(db_session, user_factory, backend, shown)

    assert deleted is False
    backend.delete_file.assert_not_awaited()


@pytest.mark.asyncio
async def test_an_image_that_nothing_mentions_is_deleted(
    backend: StaticFSStorage, db_session, user_factory
) -> None:
    deleted, url = await _decide(
        db_session, user_factory, backend, "/static/unrelated.jpg"
    )

    assert deleted is True
    backend.delete_file.assert_awaited_once_with(url)


@pytest.mark.asyncio
async def test_an_s3_image_that_a_news_item_mentions_under_another_prefix_is_kept(
    monkeypatch: pytest.MonkeyPatch, db_session, user_factory
) -> None:
    backend = S3Storage(bucket="test-bucket", base_url=S3_BASE_URL)
    monkeypatch.setattr(content_media, "_get_storage_backend", lambda: backend)
    monkeypatch.setattr(backend, "delete_file", AsyncMock())

    deleted, _url = await _decide(
        db_session, user_factory, backend, S3_BASE_URL + "/other/archive/{name}"
    )

    assert deleted is False
    backend.delete_file.assert_not_awaited()
