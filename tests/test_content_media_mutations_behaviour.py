"""Mutation-hardening tests for event image reference checks in content_media."""

from __future__ import annotations

import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.services import content_media
from app.services.storage import S3Storage, StaticFSStorage
from tests.helpers.log_events import captured_log_events


@asynccontextmanager
async def _begin_nested():
    yield


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("dialect", "rls_active"),
    [
        ("postgresql", True),
        ("postgresql", None),
        ("unknown", None),
    ],
    ids=["postgres_rls_active", "postgres_rls_null", "unsupported_dialect"],
)
async def test_delete_returns_exact_false_without_warning_when_visibility_blocks(
    monkeypatch: pytest.MonkeyPatch,
    dialect: str,
    rls_active: bool | None,
) -> None:
    client = AsyncMock()
    storage = S3Storage(
        bucket="test-bucket",
        base_url="https://cdn.example.test/media",
        client=client,
    )
    monkeypatch.setattr(content_media, "_get_storage_backend", lambda: storage)
    db_session = MagicMock()
    db_session.get_bind.return_value.dialect.name = dialect
    db_session.scalar = AsyncMock(return_value=rls_active)
    db_session.execute = AsyncMock()
    event_id = uuid.uuid4()
    storage_key = f"tmp/event_images/event_{event_id}_{'a' * 32}.jpg"
    file_url = f"{storage.base_url}/{storage_key}"

    with captured_log_events(content_media) as events:
        removed = await content_media.delete_unreferenced_owned_event_image(
            file_url, event_id=event_id, db_session=db_session
        )

    assert removed is False
    assert events == []
    if dialect == "postgresql":
        db_session.scalar.assert_awaited_once()
        assert "pg_catalog.row_security_active" in str(
            db_session.scalar.call_args.args[0]
        )
    else:
        db_session.scalar.assert_not_awaited()
    db_session.execute.assert_not_awaited()
    client.delete_object.assert_not_awaited()


@pytest.mark.asyncio
async def test_delete_retains_image_when_visibility_check_returns_empty_reason(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = AsyncMock()
    storage = S3Storage(
        bucket="test-bucket",
        base_url="https://cdn.example.test/media",
        client=client,
    )
    monkeypatch.setattr(content_media, "_get_storage_backend", lambda: storage)
    check_reference = AsyncMock(return_value=False)
    monkeypatch.setattr(
        content_media, "why_rows_may_be_hidden", AsyncMock(return_value="")
    )
    monkeypatch.setattr(content_media, "is_referenced", check_reference)
    event_id = uuid.uuid4()
    storage_key = f"tmp/event_images/event_{event_id}_{'a' * 32}.jpg"
    file_url = f"{storage.base_url}/{storage_key}"
    db_session = SimpleNamespace(begin_nested=_begin_nested)

    with captured_log_events(content_media) as events:
        removed = await content_media.delete_unreferenced_owned_event_image(
            file_url, event_id=event_id, db_session=db_session
        )

    assert removed is False
    assert events == []
    check_reference.assert_not_awaited()
    client.delete_object.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("backend_kind", "file_url_template"),
    [
        ("static", "/static/tmp/event_images/{filename}"),
        ("s3", "https://cdn.example.test/media/tmp/event_images/{filename}"),
    ],
    ids=["static", "s3"],
)
async def test_delete_checks_references_using_canonical_storage_key(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    backend_kind: str,
    file_url_template: str,
) -> None:
    event_id = uuid.uuid4()
    filename = f"event_{event_id}_{'b' * 32}.png"
    storage_key = f"tmp/event_images/{filename}"
    file_url = file_url_template.format(filename=filename)

    static_delete: AsyncMock | None = None
    s3_client: AsyncMock | None = None
    backend: StaticFSStorage | S3Storage
    if backend_kind == "static":
        backend = StaticFSStorage(base_dir=tmp_path, base_url="/static")
        static_delete = AsyncMock()
        monkeypatch.setattr(backend, "delete_file", static_delete)
    else:
        s3_client = AsyncMock()
        backend = S3Storage(
            bucket="test-bucket",
            base_url="https://cdn.example.test/media",
            client=s3_client,
        )

    monkeypatch.setattr(content_media, "_get_storage_backend", lambda: backend)
    check_visibility = AsyncMock(return_value=None)
    check_reference = AsyncMock(return_value=False)
    monkeypatch.setattr(content_media, "why_rows_may_be_hidden", check_visibility)
    monkeypatch.setattr(content_media, "is_referenced", check_reference)
    db_session = SimpleNamespace(begin_nested=_begin_nested)

    with captured_log_events(content_media) as events:
        removed = await content_media.delete_unreferenced_owned_event_image(
            file_url, event_id=event_id, db_session=db_session
        )

    assert removed is True
    assert events == []
    check_visibility.assert_awaited_once_with(db_session)
    check_reference.assert_awaited_once_with(db_session, storage_key)
    if backend_kind == "static":
        assert static_delete is not None
        static_delete.assert_awaited_once_with(file_url)
    else:
        assert s3_client is not None
        s3_client.delete_object.assert_awaited_once_with(
            Bucket="test-bucket", Key=storage_key
        )
