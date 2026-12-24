"""References that keep an event image, and the record of a failed check."""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from sqlalchemy.sql import Executable

from app.services import content_media
from app.services.content_media import (
    _event_image_storage_key,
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


EVENT_ID = uuid.UUID("33333333-3333-4333-8333-333333333333")


FILENAME = f"event_{EVENT_ID}_{'a' * 32}.jpg"


CANONICAL_KEY = f"tmp/event_images/{FILENAME}"


STATIC_URL = f"/static/{CANONICAL_KEY}"


S3_BASE_URL = "https://cdn.example.com/media"


S3_URL = f"{S3_BASE_URL}/{CANONICAL_KEY}"


@dataclass(frozen=True)
class _FakeDialect:
    name: str


@dataclass(frozen=True)
class _FakeBind:
    dialect: _FakeDialect


class _FakeResult:
    def __init__(self, urls: list[str]) -> None:
        self._urls = urls

    def scalars(self) -> list[str]:
        return list(self._urls)


class _FakeSession:
    def __init__(
        self,
        urls: list[str],
        *,
        dialect: str = "sqlite",
        error: Exception | None = None,
    ) -> None:
        self._urls = urls
        self._bind = _FakeBind(dialect=_FakeDialect(name=dialect))
        self._error = error
        self.statements: list[Executable] = []

    def get_bind(self) -> _FakeBind:
        return self._bind

    async def execute(self, statement: Executable) -> _FakeResult:
        self.statements.append(statement)
        if self._error is not None:
            raise self._error
        return _FakeResult(self._urls)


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


def test_event_image_storage_key_handles_static_and_s3_backends(
    tmp_path: Path,
) -> None:
    static_backend = StaticFSStorage(base_dir=tmp_path, base_url="/static")
    s3_backend = S3Storage(bucket="test-bucket", base_url=S3_BASE_URL)

    assert _event_image_storage_key(static_backend, STATIC_URL) == CANONICAL_KEY
    assert _event_image_storage_key(static_backend, "") is None
    assert (
        _event_image_storage_key(static_backend, "https://other.example/photo.jpg")
        is None
    )
    assert _event_image_storage_key(s3_backend, S3_URL) == CANONICAL_KEY
    assert (
        _event_image_storage_key(s3_backend, "https://other.example/photo.jpg") is None
    )


@pytest.mark.asyncio
async def test_delete_unreferenced_static_deletes_images_referenced_only_under_other_names(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    backend = StaticFSStorage(base_dir=tmp_path, base_url="/static")
    delete_file = AsyncMock()
    monkeypatch.setattr(content_media, "_get_storage_backend", lambda: backend)
    monkeypatch.setattr(backend, "delete_file", delete_file)

    for ref_url in (
        f"/static/other/copy-{FILENAME}",
        f"/static/copy-{FILENAME}",
    ):
        delete_file.reset_mock()
        session = _FakeSession([ref_url])
        with captured_log_events(content_media) as events:
            deleted = await delete_unreferenced_owned_event_image(
                STATIC_URL, event_id=EVENT_ID, db_session=session
            )
        assert deleted is True
        assert events == []
        delete_file.assert_awaited_once_with(STATIC_URL)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "referenced_url",
    [
        f"/static/alias/{FILENAME}",
        f"/static/tmp/alias/{FILENAME}",
        f"/static/{FILENAME}",
        f"/static/alias/{FILENAME}?a=1?b=2",
        f"/static/alias/{FILENAME}#a#b",
    ],
)
async def test_delete_unreferenced_static_retains_alias_and_decorated_references(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    referenced_url: str,
) -> None:
    backend = StaticFSStorage(base_dir=tmp_path, base_url="/static")
    delete_file = AsyncMock()
    monkeypatch.setattr(content_media, "_get_storage_backend", lambda: backend)
    monkeypatch.setattr(backend, "delete_file", delete_file)

    session = _FakeSession([referenced_url])
    with captured_log_events(content_media) as events:
        deleted = await delete_unreferenced_owned_event_image(
            STATIC_URL, event_id=EVENT_ID, db_session=session
        )

    assert deleted is False
    assert events == []
    delete_file.assert_not_awaited()


@pytest.mark.asyncio
async def test_delete_unreferenced_s3_retains_same_filename_under_other_prefix(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    backend = S3Storage(bucket="test-bucket", base_url=S3_BASE_URL)
    delete_file = AsyncMock()
    monkeypatch.setattr(content_media, "_get_storage_backend", lambda: backend)
    monkeypatch.setattr(backend, "delete_file", delete_file)

    session = _FakeSession([f"{S3_BASE_URL}/other/archive/{FILENAME}"])
    with captured_log_events(content_media) as events:
        deleted = await delete_unreferenced_owned_event_image(
            S3_URL, event_id=EVENT_ID, db_session=session
        )

    assert deleted is False
    assert events == []
    delete_file.assert_not_awaited()


@pytest.mark.asyncio
async def test_delete_unreferenced_logs_warning_and_retains_on_error(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    backend = StaticFSStorage(base_dir=tmp_path, base_url="/static")
    delete_file = AsyncMock()
    monkeypatch.setattr(content_media, "_get_storage_backend", lambda: backend)
    monkeypatch.setattr(backend, "delete_file", delete_file)

    session = _FakeSession([], error=RuntimeError("boom"))
    with captured_log_events(content_media) as events:
        deleted = await delete_unreferenced_owned_event_image(
            STATIC_URL, event_id=EVENT_ID, db_session=session
        )

    assert deleted is False
    delete_file.assert_not_awaited()
    assert events == [
        {
            "event": "event_image_reference_check_failed",
            "log_level": "warning",
            "error_type": "RuntimeError",
        }
    ]
