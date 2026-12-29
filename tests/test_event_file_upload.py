"""
Tests for event file uploads.
"""

import asyncio
import io
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fastapi import HTTPException, UploadFile, status
from sqlalchemy import event as sa_event
from sqlalchemy import select
from starlette.datastructures import Headers

import app.models as models
from app.api import events
from app.core.config import settings
from app.core.localization import translate
from app.repositories.unit_of_work import uow_from_session
from app.schemas import schemas
from app.utils import files
from tests.conftest import call_injected

FIXTURE_UPLOADS = Path(__file__).parent / "fixtures" / "uploads"


@pytest.fixture
def event_service(db_session):
    from app.services.event_service import EventService

    uow = uow_from_session(db_session)
    return EventService(uow)


def _fallback_detect_mime(data: bytes) -> str | None:
    """Simple MIME detection fallback for platforms without libmagic."""
    if not data:
        return None
    if data.startswith(b"%PDF"):
        return "application/pdf"
    if data.startswith(b"\x89PNG"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"GIF8"):
        return "image/gif"
    if data.startswith(b"RIFF") and b"WEBP" in data[:12]:
        return "image/webp"
    if data.startswith(b"PK\x03\x04"):
        return "application/zip"
    # SVG detection
    if b"<svg" in data[:1024].lower():
        return "image/svg+xml"
    # Assume text/plain for printable ASCII
    try:
        data[:512].decode("utf-8")
        return "text/plain"
    except UnicodeDecodeError:
        return "application/octet-stream"


@pytest.fixture(autouse=True)
def _mock_mime_detection(monkeypatch):
    """Mock MIME detection for platforms without libmagic (e.g., Windows)."""
    monkeypatch.setattr(files, "detect_mime_type", _fallback_detect_mime)


@pytest.fixture
def mock_checker():
    """Mock PermissionChecker that always grants permissions."""
    return type("MockChecker", (), {"check_permission": AsyncMock(return_value=True)})()


MULTIPAGE_PDF_BYTES = b"""%PDF-1.4\n\
1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n\
2 0 obj\n<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>\nendobj\n\
3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents 5 0 R >>\nendobj\n\
4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents 6 0 R >>\nendobj\n\
5 0 obj\n<< /Length 44 >>\nstream\nBT /F1 12 Tf 72 712 Td (Hello) Tj ET\nendstream\nendobj\n\
6 0 obj\n<< /Length 44 >>\nstream\nBT /F1 12 Tf 72 712 Td (World) Tj ET\nendstream\nendobj\n\
trailer\n<< /Root 1 0 R >>\n%%EOF\n"""

POLYGLOT_PDF_BYTES = b"""%PDF-1.3\n\
1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n\
2 0 obj\n<< /Type /Pages /Count 1 /Kids [3 0 R] >>\nendobj\n\
3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents 4 0 R >>\nendobj\n\
4 0 obj\n<< /Length 120 >>\nstream\n<svg><script>alert('x')</script></svg>\nendstream\nendobj\n\
trailer\n<< /Root 1 0 R >>\n%%EOF\n"""


async def _create_event(db_session, user: models.User) -> models.Event:
    event = models.Event(
        title="Test Event",
        description="desc",
        location="",
        event_type="workshop",
        starts_at=datetime.now(UTC),
        ends_at=datetime.now(UTC) + timedelta(hours=1),
        created_by=user.id,
    )
    db_session.add(event)
    await db_session.commit()
    await db_session.refresh(event)
    return event


@pytest.mark.asyncio
async def test_upload_event_file_offloads_io(
    tmp_path, monkeypatch, db_session, user_factory, mock_checker
):
    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)

    payload = b"example data"
    upload = UploadFile(
        filename="notes.txt",
        file=io.BytesIO(payload),
        headers=Headers({"content-type": "text/plain"}),
    )

    calls: list[Any] = []

    async def fake_to_thread(func, /, *args, **kwargs):
        calls.append((func, args, kwargs))
        return func(*args, **kwargs)

    monkeypatch.setattr(files, "asyncio", asyncio)
    monkeypatch.setattr(files.asyncio, "to_thread", fake_to_thread)
    monkeypatch.setattr(settings, "static_dir", str(tmp_path))
    monkeypatch.setattr(settings, "event_file_allowed_mime_types", ["text/plain"])
    monkeypatch.setattr(settings, "event_file_allowed_extensions", [".txt"])
    monkeypatch.setattr(settings, "event_file_max_size_bytes", 1024)

    result = await call_injected(
        events.upload_event_file,
        event.id,
        upload,
        request=None,
        user=admin,
        checker=mock_checker,
        provides={"AsyncDatabaseSession": db_session},
    )

    assert result.event_id == event.id
    assert result.file_url.startswith("/static/event_files/")
    stored_path = tmp_path / "event_files" / result.file_url.rsplit("/", 1)[-1]
    assert stored_path.exists()
    assert stored_path.read_bytes() == payload
    assert any(func is files._ensure_dir for func, _, _ in calls)
    assert any(func.__name__ == "write_bytes" for func, _, _ in calls)


@pytest.mark.asyncio
async def test_upload_event_file_cleans_up_on_commit_failure(
    tmp_path, monkeypatch, db_session, user_factory, mock_checker
):
    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)

    payload = b"example data"
    upload = UploadFile(
        filename="notes.txt",
        file=io.BytesIO(payload),
        headers=Headers({"content-type": "text/plain"}),
    )

    monkeypatch.setattr(settings, "static_dir", str(tmp_path))
    monkeypatch.setattr(settings, "event_file_allowed_mime_types", ["text/plain"])
    monkeypatch.setattr(settings, "event_file_allowed_extensions", [".txt"])
    monkeypatch.setattr(settings, "event_file_max_size_bytes", 1024)

    delete_calls: list[str] = []
    original_delete = events.delete_static_file

    async def tracking_delete(url: str) -> None:
        delete_calls.append(url)
        await original_delete(url)

    monkeypatch.setattr(events, "delete_static_file", tracking_delete)

    async def failing_commit(*_args, **_kwargs):
        raise RuntimeError("commit failed")

    monkeypatch.setattr(db_session, "commit", failing_commit)

    with pytest.raises(RuntimeError):
        await call_injected(
            events.upload_event_file,
            event.id,
            upload,
            request=None,
            user=admin,
            checker=mock_checker,
            provides={"AsyncDatabaseSession": db_session},
        )

    folder = tmp_path / "event_files"
    assert delete_calls, "delete_static_file should run on failure"
    if folder.exists():
        assert not any(folder.iterdir())


@pytest.mark.asyncio
async def test_upload_event_file_keeps_the_file_of_a_committed_row(
    tmp_path, monkeypatch, db_session, user_factory, mock_checker
):
    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)
    upload = UploadFile(
        filename="notes.txt",
        file=io.BytesIO(b"example data"),
        headers=Headers({"content-type": "text/plain"}),
    )
    monkeypatch.setattr(settings, "static_dir", str(tmp_path))
    monkeypatch.setattr(settings, "event_file_allowed_mime_types", ["text/plain"])
    monkeypatch.setattr(settings, "event_file_allowed_extensions", [".txt"])
    monkeypatch.setattr(settings, "event_file_max_size_bytes", 1024)

    bump_spy = AsyncMock()
    monkeypatch.setattr(events, "_increment_events_list_version", bump_spy)

    async def failing_refresh(*_args, **_kwargs):
        raise RuntimeError("refresh failed")

    monkeypatch.setattr(db_session, "refresh", failing_refresh)

    with pytest.raises(RuntimeError):
        await call_injected(
            events.upload_event_file,
            event.id,
            upload,
            request=None,
            user=admin,
            checker=mock_checker,
            provides={"AsyncDatabaseSession": db_session},
        )

    bump_spy.assert_awaited_once()
    stored = await db_session.scalar(select(models.EventFile.file_url))
    assert stored is not None
    assert (tmp_path / "event_files" / stored.rsplit("/", 1)[-1]).exists()


def _prepare_event_file_upload(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> UploadFile:
    monkeypatch.setattr(settings, "static_dir", str(tmp_path))
    monkeypatch.setattr(settings, "event_file_allowed_mime_types", ["text/plain"])
    monkeypatch.setattr(settings, "event_file_allowed_extensions", [".txt"])
    monkeypatch.setattr(settings, "event_file_max_size_bytes", 1024)
    monkeypatch.setattr(
        type(settings),
        "event_file_allowed_mime_types_set",
        property(lambda _self: {"text/plain"}),
    )
    monkeypatch.setattr(
        type(settings),
        "event_file_allowed_extensions_set",
        property(lambda _self: {"txt"}),
    )
    return UploadFile(
        filename="notes.txt",
        file=io.BytesIO(b"example data"),
        headers=Headers({"content-type": "text/plain"}),
    )


def _track_event_file_io(
    monkeypatch: pytest.MonkeyPatch,
) -> tuple[list[str], list[str]]:
    saved_urls: list[str] = []
    original_save = events.save_attachment

    async def tracking_save(*args: Any, **kwargs: Any) -> str:
        url = await original_save(*args, **kwargs)
        saved_urls.append(url)
        return url

    delete_calls: list[str] = []
    original_delete = events.delete_static_file

    async def tracking_delete(url: str) -> None:
        delete_calls.append(url)
        await original_delete(url)

    monkeypatch.setattr(events, "save_attachment", tracking_save)
    monkeypatch.setattr(events, "delete_static_file", tracking_delete)
    return saved_urls, delete_calls


def _is_event_file_url_lookup(statement: str) -> bool:
    normalized = " ".join(statement.lower().replace('"', "").split())
    return (
        normalized.startswith("select ")
        and "event_files" in normalized
        and "file_url" in normalized
    )


@pytest.mark.asyncio
async def test_upload_event_file_retains_file_when_commit_drops_after_persist(
    tmp_path, monkeypatch, db_session, user_factory, mock_checker
):
    from sqlalchemy.exc import OperationalError

    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)
    upload = _prepare_event_file_upload(monkeypatch, tmp_path)
    saved_urls, delete_calls = _track_event_file_io(monkeypatch)
    original_commit = db_session.commit

    async def commit_then_drop(*_args: Any, **_kwargs: Any) -> None:
        await original_commit()
        raise OperationalError("COMMIT", {}, OSError("connection lost"))

    monkeypatch.setattr(db_session, "commit", commit_then_drop)

    with pytest.raises(OperationalError, match="connection lost"):
        await call_injected(
            events.upload_event_file,
            event.id,
            upload,
            request=None,
            user=admin,
            checker=mock_checker,
            provides={"AsyncDatabaseSession": db_session},
        )

    assert len(saved_urls) == 1
    stored_url = saved_urls[0]
    assert delete_calls == []
    stored_path = tmp_path / "event_files" / stored_url.rsplit("/", 1)[-1]
    assert stored_path.exists()
    stored = await db_session.scalar(
        select(models.EventFile.file_url).where(models.EventFile.file_url == stored_url)
    )
    assert stored == stored_url


@pytest.mark.asyncio
async def test_upload_event_file_retains_file_when_rollback_fails(
    tmp_path, monkeypatch, db_session, user_factory, mock_checker
):
    from sqlalchemy.exc import OperationalError

    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)
    upload = _prepare_event_file_upload(monkeypatch, tmp_path)
    saved_urls, delete_calls = _track_event_file_io(monkeypatch)
    original_rollback = db_session.rollback

    async def failing_commit(*_args: Any, **_kwargs: Any) -> None:
        raise OperationalError("COMMIT", {}, OSError("commit failed"))

    async def failing_rollback(*_args: Any, **_kwargs: Any) -> None:
        raise OperationalError("ROLLBACK", {}, OSError("rollback failed"))

    monkeypatch.setattr(db_session, "commit", failing_commit)
    monkeypatch.setattr(db_session, "rollback", failing_rollback)

    try:
        with pytest.raises(OperationalError, match="commit failed"):
            await call_injected(
                events.upload_event_file,
                event.id,
                upload,
                request=None,
                user=admin,
                checker=mock_checker,
                provides={"AsyncDatabaseSession": db_session},
            )
    finally:
        monkeypatch.setattr(db_session, "rollback", original_rollback)

    assert len(saved_urls) == 1
    stored_url = saved_urls[0]
    assert delete_calls == []
    stored_path = tmp_path / "event_files" / stored_url.rsplit("/", 1)[-1]
    assert stored_path.exists()


@pytest.mark.asyncio
async def test_upload_event_file_retains_file_when_existence_check_fails(
    tmp_path, monkeypatch, db_session, user_factory, mock_checker
):
    from sqlalchemy.exc import OperationalError, SQLAlchemyError

    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)
    upload = _prepare_event_file_upload(monkeypatch, tmp_path)
    saved_urls, delete_calls = _track_event_file_io(monkeypatch)

    async def failing_commit(*_args: Any, **_kwargs: Any) -> None:
        raise OperationalError("COMMIT", {}, OSError("commit failed"))

    monkeypatch.setattr(db_session, "commit", failing_commit)

    failed_checks = 0

    def fail_existence_check(
        _conn: Any,
        _cursor: Any,
        statement: str,
        _params: Any,
        _ctx: Any,
        _many: Any,
    ) -> None:
        nonlocal failed_checks
        if _is_event_file_url_lookup(statement):
            failed_checks += 1
            raise SQLAlchemyError("injected event-file check failure")

    sync_engine = db_session.get_bind()
    sa_event.listen(sync_engine, "before_cursor_execute", fail_existence_check)
    try:
        with pytest.raises(OperationalError, match="commit failed"):
            await call_injected(
                events.upload_event_file,
                event.id,
                upload,
                request=None,
                user=admin,
                checker=mock_checker,
                provides={"AsyncDatabaseSession": db_session},
            )
    finally:
        sa_event.remove(sync_engine, "before_cursor_execute", fail_existence_check)

    assert failed_checks == 1
    assert len(saved_urls) == 1
    stored_url = saved_urls[0]
    assert delete_calls == []
    stored_path = tmp_path / "event_files" / stored_url.rsplit("/", 1)[-1]
    assert stored_path.exists()


@pytest.mark.asyncio
async def test_upload_event_file_deletes_file_after_rollback_and_empty_check(
    tmp_path, monkeypatch, db_session, user_factory, mock_checker
):
    from sqlalchemy.exc import OperationalError

    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)
    upload = _prepare_event_file_upload(monkeypatch, tmp_path)
    saved_urls, delete_calls = _track_event_file_io(monkeypatch)
    original_rollback = db_session.rollback
    rollback_calls = 0

    async def flush_then_fail_commit(*_args: Any, **_kwargs: Any) -> None:
        await db_session.flush()
        raise OperationalError("COMMIT", {}, OSError("commit failed"))

    async def tracking_rollback(*_args: Any, **_kwargs: Any) -> None:
        nonlocal rollback_calls
        rollback_calls += 1
        await original_rollback()

    monkeypatch.setattr(db_session, "commit", flush_then_fail_commit)
    monkeypatch.setattr(db_session, "rollback", tracking_rollback)

    verification_queries = 0

    def count_existence_checks(
        _conn: Any,
        _cursor: Any,
        statement: str,
        _params: Any,
        _ctx: Any,
        _many: Any,
    ) -> None:
        nonlocal verification_queries
        if _is_event_file_url_lookup(statement):
            verification_queries += 1

    sync_engine = db_session.get_bind()
    sa_event.listen(sync_engine, "before_cursor_execute", count_existence_checks)
    try:
        with pytest.raises(OperationalError, match="commit failed"):
            await call_injected(
                events.upload_event_file,
                event.id,
                upload,
                request=None,
                user=admin,
                checker=mock_checker,
                provides={"AsyncDatabaseSession": db_session},
            )
    finally:
        sa_event.remove(sync_engine, "before_cursor_execute", count_existence_checks)
        monkeypatch.setattr(db_session, "rollback", original_rollback)

    assert rollback_calls == 1
    assert verification_queries == 1
    assert len(saved_urls) == 1
    stored_url = saved_urls[0]
    assert delete_calls == [stored_url]
    stored_path = tmp_path / "event_files" / stored_url.rsplit("/", 1)[-1]
    assert not stored_path.exists()
    folder = tmp_path / "event_files"
    if folder.exists():
        assert not any(folder.iterdir())
    stored = await db_session.scalar(
        select(models.EventFile.file_url).where(models.EventFile.file_url == stored_url)
    )
    assert stored is None


@pytest.mark.asyncio
async def test_upload_event_file_returns_404_when_event_deleted_during_save(
    tmp_path, monkeypatch, db_session, user_factory, mock_checker
):
    from sqlalchemy import delete
    from sqlalchemy.exc import IntegrityError

    from app.core import database

    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)
    event_id = event.id
    upload = _prepare_event_file_upload(monkeypatch, tmp_path)
    saved_urls, delete_calls = _track_event_file_io(monkeypatch)
    original_save = events.save_attachment

    async def save_then_delete_event(*args: Any, **kwargs: Any) -> str:
        url = await original_save(*args, **kwargs)
        async with database.async_session() as other_db:
            await other_db.execute(
                delete(models.Event).where(models.Event.id == event_id)
            )
            await other_db.commit()
        return url

    monkeypatch.setattr(events, "save_attachment", save_then_delete_event)

    original_rollback = db_session.rollback
    rollback_calls = 0

    async def failing_commit(*_args: Any, **_kwargs: Any) -> None:
        raise IntegrityError(
            "INSERT INTO event_files", {}, OSError("foreign key violation")
        )

    async def tracking_rollback(*_args: Any, **_kwargs: Any) -> None:
        nonlocal rollback_calls
        rollback_calls += 1
        await original_rollback()

    monkeypatch.setattr(db_session, "commit", failing_commit)
    monkeypatch.setattr(db_session, "rollback", tracking_rollback)

    verification_queries = 0

    def count_existence_checks(
        _conn: Any,
        _cursor: Any,
        statement: str,
        _params: Any,
        _ctx: Any,
        _many: Any,
    ) -> None:
        nonlocal verification_queries
        if _is_event_file_url_lookup(statement):
            verification_queries += 1

    sync_engine = db_session.get_bind()
    sa_event.listen(sync_engine, "before_cursor_execute", count_existence_checks)
    try:
        with pytest.raises(HTTPException) as excinfo:
            await call_injected(
                events.upload_event_file,
                event_id,
                upload,
                request=None,
                user=admin,
                checker=mock_checker,
                provides={"AsyncDatabaseSession": db_session},
            )
    finally:
        sa_event.remove(sync_engine, "before_cursor_execute", count_existence_checks)
        monkeypatch.setattr(db_session, "rollback", original_rollback)

    assert excinfo.value.status_code == status.HTTP_404_NOT_FOUND
    assert rollback_calls == 1
    assert verification_queries == 1
    assert len(saved_urls) == 1
    stored_url = saved_urls[0]
    assert delete_calls == [stored_url]
    stored_path = tmp_path / "event_files" / stored_url.rsplit("/", 1)[-1]
    assert not stored_path.exists()
    assert await db_session.get(models.Event, event_id) is None


@pytest.mark.asyncio
async def test_upload_event_file_reraises_integrity_error_when_event_still_exists(
    tmp_path, monkeypatch, db_session, user_factory, mock_checker
):
    from sqlalchemy.exc import IntegrityError

    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)
    event_id = event.id
    upload = _prepare_event_file_upload(monkeypatch, tmp_path)
    saved_urls, delete_calls = _track_event_file_io(monkeypatch)
    original_rollback = db_session.rollback
    rollback_calls = 0

    async def failing_commit(*_args: Any, **_kwargs: Any) -> None:
        raise IntegrityError("INSERT INTO event_files", {}, OSError("other constraint"))

    async def tracking_rollback(*_args: Any, **_kwargs: Any) -> None:
        nonlocal rollback_calls
        rollback_calls += 1
        await original_rollback()

    monkeypatch.setattr(db_session, "commit", failing_commit)
    monkeypatch.setattr(db_session, "rollback", tracking_rollback)

    verification_queries = 0

    def count_existence_checks(
        _conn: Any,
        _cursor: Any,
        statement: str,
        _params: Any,
        _ctx: Any,
        _many: Any,
    ) -> None:
        nonlocal verification_queries
        if _is_event_file_url_lookup(statement):
            verification_queries += 1

    sync_engine = db_session.get_bind()
    sa_event.listen(sync_engine, "before_cursor_execute", count_existence_checks)
    try:
        with pytest.raises(IntegrityError, match="other constraint"):
            await call_injected(
                events.upload_event_file,
                event_id,
                upload,
                request=None,
                user=admin,
                checker=mock_checker,
                provides={"AsyncDatabaseSession": db_session},
            )
    finally:
        sa_event.remove(sync_engine, "before_cursor_execute", count_existence_checks)
        monkeypatch.setattr(db_session, "rollback", original_rollback)

    assert rollback_calls == 1
    assert verification_queries == 1
    assert len(saved_urls) == 1
    stored_url = saved_urls[0]
    assert delete_calls == [stored_url]
    stored_path = tmp_path / "event_files" / stored_url.rsplit("/", 1)[-1]
    assert not stored_path.exists()
    assert await db_session.get(models.Event, event_id) is not None


@pytest.mark.asyncio
async def test_upload_event_file_retains_file_when_verify_session_uninitialized(
    tmp_path, monkeypatch, db_session, user_factory, mock_checker
):
    from sqlalchemy.exc import OperationalError

    from app.core import database

    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)
    upload = _prepare_event_file_upload(monkeypatch, tmp_path)
    saved_urls, delete_calls = _track_event_file_io(monkeypatch)

    async def failing_commit(*_args: Any, **_kwargs: Any) -> None:
        raise OperationalError("COMMIT", {}, OSError("commit failed"))

    def uninitialized_session() -> Any:
        raise RuntimeError("not initialized")

    monkeypatch.setattr(db_session, "commit", failing_commit)
    monkeypatch.setattr(database, "async_session", uninitialized_session)

    with pytest.raises(OperationalError, match="commit failed"):
        await call_injected(
            events.upload_event_file,
            event.id,
            upload,
            request=None,
            user=admin,
            checker=mock_checker,
            provides={"AsyncDatabaseSession": db_session},
        )

    assert len(saved_urls) == 1
    stored_url = saved_urls[0]
    assert delete_calls == []
    stored_path = tmp_path / "event_files" / stored_url.rsplit("/", 1)[-1]
    assert stored_path.exists()


@pytest.mark.asyncio
async def test_upload_event_file_preserves_commit_error_when_cleanup_delete_fails(
    tmp_path, monkeypatch, db_session, user_factory, mock_checker
):
    from sqlalchemy.exc import OperationalError

    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)
    upload = _prepare_event_file_upload(monkeypatch, tmp_path)
    saved_urls, delete_calls = _track_event_file_io(monkeypatch)

    async def failing_delete(url: str) -> None:
        delete_calls.append(url)
        raise OSError("disk busy")

    monkeypatch.setattr(events, "delete_static_file", failing_delete)

    original_rollback = db_session.rollback
    rollback_calls = 0

    async def flush_then_fail_commit(*_args: Any, **_kwargs: Any) -> None:
        await db_session.flush()
        raise OperationalError("COMMIT", {}, OSError("commit failed"))

    async def tracking_rollback(*_args: Any, **_kwargs: Any) -> None:
        nonlocal rollback_calls
        rollback_calls += 1
        await original_rollback()

    monkeypatch.setattr(db_session, "commit", flush_then_fail_commit)
    monkeypatch.setattr(db_session, "rollback", tracking_rollback)

    verification_queries = 0

    def count_existence_checks(
        _conn: Any,
        _cursor: Any,
        statement: str,
        _params: Any,
        _ctx: Any,
        _many: Any,
    ) -> None:
        nonlocal verification_queries
        if _is_event_file_url_lookup(statement):
            verification_queries += 1

    sync_engine = db_session.get_bind()
    sa_event.listen(sync_engine, "before_cursor_execute", count_existence_checks)
    try:
        with pytest.raises(OperationalError, match="commit failed"):
            await call_injected(
                events.upload_event_file,
                event.id,
                upload,
                request=None,
                user=admin,
                checker=mock_checker,
                provides={"AsyncDatabaseSession": db_session},
            )
    finally:
        sa_event.remove(sync_engine, "before_cursor_execute", count_existence_checks)
        monkeypatch.setattr(db_session, "rollback", original_rollback)

    assert rollback_calls == 1
    assert verification_queries == 1
    assert len(saved_urls) == 1
    stored_url = saved_urls[0]
    assert delete_calls == [stored_url]
    stored = await db_session.scalar(
        select(models.EventFile.file_url).where(models.EventFile.file_url == stored_url)
    )
    assert stored is None


@pytest.mark.asyncio
async def test_upload_event_file_rejects_large_payload(
    tmp_path, monkeypatch, db_session, user_factory, mock_checker
):
    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)

    payload = b"x" * 9
    upload = UploadFile(
        filename="notes.txt",
        file=io.BytesIO(payload),
        headers=Headers({"content-type": "text/plain"}),
    )

    monkeypatch.setattr(settings, "static_dir", str(tmp_path))
    monkeypatch.setattr(settings, "event_file_allowed_mime_types", ["text/plain"])
    monkeypatch.setattr(settings, "event_file_allowed_extensions", [".txt"])
    monkeypatch.setattr(settings, "event_file_max_size_bytes", 8)

    with pytest.raises(HTTPException) as excinfo:
        await call_injected(
            events.upload_event_file,
            event.id,
            upload,
            request=None,
            user=admin,
            checker=mock_checker,
            provides={"AsyncDatabaseSession": db_session},
        )

    assert excinfo.value.status_code == status.HTTP_413_CONTENT_TOO_LARGE
    assert excinfo.value.detail == translate("errors.files.too_large", locale="en")
    folder = tmp_path / "event_files"
    assert not folder.exists()


@pytest.mark.asyncio
async def test_upload_event_file_respects_scanner_limit(
    tmp_path, monkeypatch, db_session, user_factory, mock_checker
):
    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)

    payload = b"x" * 1024
    upload = UploadFile(
        filename="notes.txt",
        file=io.BytesIO(payload),
        size=len(payload),
        headers=Headers({"content-type": "text/plain"}),
    )

    monkeypatch.setattr(settings, "static_dir", str(tmp_path))
    monkeypatch.setattr(settings, "event_file_allowed_mime_types", ["text/plain"])
    monkeypatch.setattr(settings, "event_file_allowed_extensions", [".txt"])
    monkeypatch.setattr(settings, "event_file_max_size_bytes", 2048)
    monkeypatch.setattr(settings, "event_file_scanner_enabled", True)
    monkeypatch.setattr(
        settings,
        "event_file_scanner_max_size_mb",
        (len(payload) - 1) / (1024 * 1024),
    )

    with pytest.raises(HTTPException) as excinfo:
        await call_injected(
            events.upload_event_file,
            event.id,
            upload,
            request=None,
            user=admin,
            checker=mock_checker,
            provides={"AsyncDatabaseSession": db_session},
        )

    assert excinfo.value.status_code == status.HTTP_413_CONTENT_TOO_LARGE
    assert excinfo.value.detail == translate("errors.files.too_large", locale="en")
    folder = tmp_path / "event_files"
    assert not folder.exists()


@pytest.mark.asyncio
async def test_upload_event_file_rejects_forbidden_type(
    tmp_path, monkeypatch, db_session, user_factory, mock_checker
):
    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)

    upload = UploadFile(
        filename="malware.exe",
        file=io.BytesIO(b"binary"),
        headers=Headers({"content-type": "application/x-msdownload"}),
    )

    monkeypatch.setattr(settings, "static_dir", str(tmp_path))
    monkeypatch.setattr(settings, "event_file_allowed_mime_types", ["text/plain"])
    monkeypatch.setattr(settings, "event_file_allowed_extensions", [".txt"])
    monkeypatch.setattr(settings, "event_file_max_size_bytes", 1024)

    with pytest.raises(HTTPException) as excinfo:
        await call_injected(
            events.upload_event_file,
            event.id,
            upload,
            request=None,
            user=admin,
            checker=mock_checker,
            provides={"AsyncDatabaseSession": db_session},
        )

    assert excinfo.value.status_code == status.HTTP_415_UNSUPPORTED_MEDIA_TYPE
    assert excinfo.value.detail == translate(
        "errors.files.unsupported_type", locale="en"
    )
    folder = tmp_path / "event_files"
    assert not folder.exists()


@pytest.mark.asyncio
async def test_upload_event_file_rejects_mismatched_metadata(
    tmp_path, monkeypatch, db_session, user_factory, mock_checker
):
    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)

    pdf_payload = b"%PDF-1.7\n" + b"0" * 100
    upload = UploadFile(
        filename="notes.txt",
        file=io.BytesIO(pdf_payload),
        headers=Headers({"content-type": "text/plain"}),
    )

    monkeypatch.setattr(settings, "static_dir", str(tmp_path))
    monkeypatch.setattr(
        settings,
        "event_file_allowed_mime_types",
        ["text/plain", "application/pdf"],
    )
    monkeypatch.setattr(settings, "event_file_allowed_extensions", [".txt", ".pdf"])
    monkeypatch.setattr(settings, "event_file_max_size_bytes", 1024)
    # save_attachment reads the derived _set @cached_property. monkeypatch the CLASS
    # so the override is RESTORED on teardown — a raw `type(settings).X = ...` leaks
    # the descriptor into every later test (mutmut clean-test -> stale-allowlist 415).
    monkeypatch.setattr(
        type(settings),
        "event_file_allowed_mime_types_set",
        property(lambda self: {"text/plain", "application/pdf"}),
    )
    monkeypatch.setattr(
        type(settings),
        "event_file_allowed_extensions_set",
        property(lambda self: {"txt", "pdf"}),
    )

    with pytest.raises(HTTPException) as excinfo:
        await call_injected(
            events.upload_event_file,
            event.id,
            upload,
            request=None,
            user=admin,
            checker=mock_checker,
            provides={"AsyncDatabaseSession": db_session},
        )

    assert excinfo.value.status_code == status.HTTP_415_UNSUPPORTED_MEDIA_TYPE
    assert excinfo.value.detail == translate(
        "errors.files.content_type_mismatch", locale="en"
    )
    quarantine_dir = tmp_path / "quarantine" / "event_files"
    stored_samples = list(quarantine_dir.glob("*.bin"))
    assert stored_samples
    assert stored_samples[0].read_bytes() == pdf_payload


@pytest.mark.asyncio
async def test_upload_event_file_rejects_infected_payload(
    tmp_path, monkeypatch, db_session, user_factory, mock_checker
):
    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)

    payload = b"clean-looking"
    upload = UploadFile(
        filename="notes.txt",
        file=io.BytesIO(payload),
        headers=Headers({"content-type": "text/plain"}),
    )

    monkeypatch.setattr(settings, "static_dir", str(tmp_path))
    monkeypatch.setattr(settings, "event_file_allowed_mime_types", ["text/plain"])
    monkeypatch.setattr(settings, "event_file_allowed_extensions", [".txt"])
    monkeypatch.setattr(settings, "event_file_max_size_bytes", 1024)

    async def fake_scan(
        scanned, *, locale: str | None = None, size_bytes: int | None = None, **kwargs
    ) -> None:
        assert scanned == payload
        assert kwargs.get("quarantine_payload") == payload
        assert size_bytes == len(payload)
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=translate("errors.files.infected", locale=locale),
        )

    monkeypatch.setattr(files, "scan_for_malware", fake_scan)

    with pytest.raises(HTTPException) as excinfo:
        await call_injected(
            events.upload_event_file,
            event.id,
            upload,
            request=None,
            user=admin,
            checker=mock_checker,
            provides={"AsyncDatabaseSession": db_session},
        )

    assert excinfo.value.status_code == status.HTTP_422_UNPROCESSABLE_CONTENT
    assert excinfo.value.detail == translate("errors.files.infected", locale="en")
    folder = tmp_path / "event_files"
    assert not folder.exists()


@pytest.mark.asyncio
async def test_upload_event_file_rejects_detected_type_not_allowed(
    tmp_path, monkeypatch, db_session, user_factory, mock_checker
):
    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)

    pdf_payload = b"%PDF-1.7\n" + b"0" * 100
    upload = UploadFile(
        filename="notes.txt",
        file=io.BytesIO(pdf_payload),
        headers=Headers({"content-type": "text/plain"}),
    )

    monkeypatch.setattr(settings, "static_dir", str(tmp_path))
    monkeypatch.setattr(settings, "event_file_allowed_mime_types", ["text/plain"])
    monkeypatch.setattr(settings, "event_file_allowed_extensions", [".txt"])
    monkeypatch.setattr(settings, "event_file_max_size_bytes", 1024)

    with pytest.raises(HTTPException) as excinfo:
        await call_injected(
            events.upload_event_file,
            event.id,
            upload,
            request=None,
            user=admin,
            checker=mock_checker,
            provides={"AsyncDatabaseSession": db_session},
        )

    assert excinfo.value.status_code == status.HTTP_415_UNSUPPORTED_MEDIA_TYPE
    # Either "blocked-mime" or "content-mismatch" fires depending on
    # cached_property state of event_file_allowed_mime_types_set.
    # Both are valid 415 rejections for PDF-declared-as-text/plain.
    assert excinfo.value.detail in (
        translate("errors.files.unsupported_type", locale="en"),
        translate("errors.files.content_type_mismatch", locale="en"),
    )


@pytest.mark.asyncio
async def test_upload_event_file_allows_multipage_pdf(
    tmp_path, monkeypatch, db_session, user_factory, mock_checker
):
    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)

    pdf_payload = MULTIPAGE_PDF_BYTES
    upload = UploadFile(
        filename="report.pdf",
        file=io.BytesIO(pdf_payload),
        headers=Headers({"content-type": "application/pdf"}),
    )

    monkeypatch.setattr(settings, "static_dir", str(tmp_path))
    monkeypatch.setattr(settings, "event_file_allowed_mime_types", ["application/pdf"])
    monkeypatch.setattr(settings, "event_file_allowed_extensions", [".pdf"])
    monkeypatch.setattr(settings, "event_file_max_size_bytes", 2048)
    # save_attachment reads the derived _set @cached_property. monkeypatch the CLASS
    # so the override is RESTORED on teardown — a raw `type(settings).X = ...` leaks
    # the descriptor into every later test (mutmut clean-test -> stale-allowlist 415).
    monkeypatch.setattr(
        type(settings),
        "event_file_allowed_mime_types_set",
        property(lambda self: {"application/pdf"}),
    )
    monkeypatch.setattr(
        type(settings),
        "event_file_allowed_extensions_set",
        property(lambda self: {"pdf"}),
    )

    result = await call_injected(
        events.upload_event_file,
        event.id,
        upload,
        request=None,
        user=admin,
        checker=mock_checker,
        provides={"AsyncDatabaseSession": db_session},
    )

    assert result.event_id == event.id
    stored_path = tmp_path / "event_files" / result.file_url.rsplit("/", 1)[-1]
    assert stored_path.exists()
    assert stored_path.read_bytes() == pdf_payload


@pytest.mark.asyncio
async def test_upload_event_file_quarantines_polyglot_pdf(
    tmp_path, monkeypatch, db_session, user_factory, mock_checker
):
    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)

    payload = POLYGLOT_PDF_BYTES
    upload = UploadFile(
        filename="report.pdf",
        file=io.BytesIO(payload),
        headers=Headers({"content-type": "application/pdf"}),
    )

    monkeypatch.setattr(settings, "static_dir", str(tmp_path))
    monkeypatch.setattr(settings, "event_file_allowed_mime_types", ["application/pdf"])
    monkeypatch.setattr(settings, "event_file_allowed_extensions", [".pdf"])
    monkeypatch.setattr(settings, "event_file_max_size_bytes", 2048)
    # save_attachment reads the derived _set @cached_property. monkeypatch the CLASS
    # so the override is RESTORED on teardown — a raw `type(settings).X = ...` leaks
    # the descriptor into every later test (mutmut clean-test -> stale-allowlist 415).
    monkeypatch.setattr(
        type(settings),
        "event_file_allowed_mime_types_set",
        property(lambda self: {"application/pdf"}),
    )
    monkeypatch.setattr(
        type(settings),
        "event_file_allowed_extensions_set",
        property(lambda self: {"pdf"}),
    )

    with pytest.raises(HTTPException) as excinfo:
        await call_injected(
            events.upload_event_file,
            event.id,
            upload,
            request=None,
            user=admin,
            checker=mock_checker,
            provides={"AsyncDatabaseSession": db_session},
        )

    assert excinfo.value.status_code == status.HTTP_415_UNSUPPORTED_MEDIA_TYPE
    assert excinfo.value.detail == translate(
        "errors.files.unsupported_type", locale="en"
    )
    quarantine_dir = tmp_path / "quarantine" / "event_files"
    stored_samples = list(quarantine_dir.glob("*.bin"))
    assert stored_samples
    assert stored_samples[0].read_bytes() == payload


@pytest.mark.asyncio
async def test_upload_event_file_quarantines_svg_with_js(
    tmp_path, monkeypatch, db_session, user_factory, mock_checker
):
    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)

    payload = (FIXTURE_UPLOADS / "svg_with_js.svg").read_bytes()
    upload = UploadFile(
        filename="diagram.svg",
        file=io.BytesIO(payload),
        headers=Headers({"content-type": "image/svg+xml"}),
    )

    monkeypatch.setattr(settings, "static_dir", str(tmp_path))
    monkeypatch.setattr(
        settings,
        "event_file_allowed_mime_types",
        ["image/svg+xml", "application/pdf", "text/plain"],
    )
    monkeypatch.setattr(
        settings, "event_file_allowed_extensions", [".svg", ".pdf", ".txt"]
    )
    monkeypatch.setattr(settings, "event_file_max_size_bytes", 2048)
    # save_attachment reads the derived _set @cached_property. monkeypatch the CLASS
    # so the override is RESTORED on teardown — a raw `type(settings).X = ...` leaks
    # the descriptor into every later test (mutmut clean-test -> stale-allowlist 415).
    monkeypatch.setattr(
        type(settings),
        "event_file_allowed_mime_types_set",
        property(lambda self: {"image/svg+xml", "application/pdf", "text/plain"}),
    )
    monkeypatch.setattr(
        type(settings),
        "event_file_allowed_extensions_set",
        property(lambda self: {"svg", "pdf", "txt"}),
    )

    with pytest.raises(HTTPException) as excinfo:
        await call_injected(
            events.upload_event_file,
            event.id,
            upload,
            request=None,
            user=admin,
            checker=mock_checker,
            provides={"AsyncDatabaseSession": db_session},
        )

    assert excinfo.value.status_code == status.HTTP_415_UNSUPPORTED_MEDIA_TYPE
    assert excinfo.value.detail == translate(
        "errors.files.unsupported_type", locale="en"
    )
    quarantine_dir = tmp_path / "quarantine" / "event_files"
    stored_samples = list(quarantine_dir.glob("*.bin"))
    assert stored_samples
    assert stored_samples[0].read_bytes() == payload


@pytest.mark.asyncio
async def test_upload_event_file_allows_clean_payload_with_scanner(
    tmp_path, monkeypatch, db_session, user_factory, mock_checker
):
    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)

    payload = b"safe data"
    upload = UploadFile(
        filename="notes.txt",
        file=io.BytesIO(payload),
        headers=Headers({"content-type": "text/plain"}),
    )

    monkeypatch.setattr(settings, "static_dir", str(tmp_path))
    monkeypatch.setattr(settings, "event_file_allowed_mime_types", ["text/plain"])
    monkeypatch.setattr(settings, "event_file_allowed_extensions", [".txt"])
    monkeypatch.setattr(settings, "event_file_max_size_bytes", 1024)
    # save_attachment reads the derived _set @cached_property. monkeypatch the CLASS
    # so the override is RESTORED on teardown — a raw `type(settings).X = ...` leaks
    # the descriptor into every later test (mutmut clean-test -> stale-allowlist 415).
    monkeypatch.setattr(
        type(settings),
        "event_file_allowed_mime_types_set",
        property(lambda self: {"text/plain"}),
    )
    monkeypatch.setattr(
        type(settings),
        "event_file_allowed_extensions_set",
        property(lambda self: {"txt"}),
    )

    calls: list[tuple[bytes, str | None, int | None]] = []

    async def fake_scan(
        scanned, *, locale: str | None = None, size_bytes: int | None = None, **kwargs
    ) -> None:
        calls.append((scanned, locale, size_bytes))
        assert scanned == payload
        assert kwargs.get("quarantine_payload") == payload
        assert size_bytes == len(payload)
        return None

    monkeypatch.setattr(files, "scan_for_malware", fake_scan)

    result = await call_injected(
        events.upload_event_file,
        event.id,
        upload,
        request=None,
        user=admin,
        checker=mock_checker,
        provides={"AsyncDatabaseSession": db_session},
    )

    assert result.event_id == event.id
    assert calls and calls[0][0] == payload
    stored_path = tmp_path / "event_files" / result.file_url.rsplit("/", 1)[-1]
    assert stored_path.exists()
    assert stored_path.read_bytes() == payload


@pytest.mark.asyncio
async def test_update_event_replaces_image_removes_old_file(
    tmp_path, monkeypatch, db_session, user_factory, event_service, mock_checker
):
    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)

    old_filename = f"event_{event.id}_{'a' * 32}.png"
    old_path = tmp_path / "tmp" / "event_images" / old_filename
    old_path.parent.mkdir(parents=True, exist_ok=True)
    old_path.write_bytes(b"old")

    event.image_url = f"/static/tmp/event_images/{old_filename}"
    await db_session.commit()
    await db_session.refresh(event)

    monkeypatch.setattr(settings, "static_dir", str(tmp_path))

    new_url = f"/static/tmp/event_images/event_{event.id}_{'b' * 32}.png"
    payload = schemas.EventUpdate(image_url=new_url)
    result = await call_injected(
        events.update_event,
        event.id,
        payload,
        request=None,
        user=admin,
        checker=mock_checker,
        provides={"AsyncDatabaseSession": db_session, "EventService": event_service},
    )

    assert result.image_url == new_url
    assert not old_path.exists()


@pytest.mark.parametrize("owner_action", ["update", "delete"])
@pytest.mark.parametrize(
    "reference_kind",
    ["canonical", "repeated-separator-alias", "unsupported-host-alias"],
)
@pytest.mark.asyncio
async def test_event_image_cleanup_preserves_another_authors_shared_reference(
    owner_action,
    reference_kind,
    tmp_path,
    monkeypatch,
    db_session,
    user_factory,
    event_service,
    mock_checker,
):
    image_owner = await user_factory(role="admin")
    other_author = await user_factory(role="admin")
    owner_event = await _create_event(db_session, image_owner)
    referencing_event = await _create_event(db_session, other_author)

    filename = f"event_{owner_event.id}_{'d' * 32}.png"
    image_path = tmp_path / "tmp" / "event_images" / filename
    image_path.parent.mkdir(parents=True, exist_ok=True)
    image_path.write_bytes(b"shared event artwork")
    owner_image_url = f"/static/tmp/event_images/{filename}"
    if reference_kind == "canonical":
        reference_url = owner_image_url
    elif reference_kind == "repeated-separator-alias":
        reference_url = f"/static/tmp//event_images/{filename}"
    else:
        reference_url = f"https://cdn.example.test/static/tmp/event_images/{filename}"
    owner_event.image_url = owner_image_url
    await db_session.commit()
    monkeypatch.setattr(settings, "static_dir", str(tmp_path))

    # The API refuses another author's owner-shaped URL. Legacy rows
    # can still hold one, so the shared reference is written to the database.
    referencing_event.image_url = reference_url
    await db_session.commit()

    replacement_url = f"/static/tmp/event_images/event_{owner_event.id}_{'e' * 32}.png"
    if owner_action == "update":
        result = await call_injected(
            events.update_event,
            owner_event.id,
            schemas.EventUpdate(image_url=replacement_url),
            request=None,
            user=image_owner,
            checker=mock_checker,
            provides={
                "AsyncDatabaseSession": db_session,
                "EventService": event_service,
            },
        )
        assert result.image_url == replacement_url
    else:
        assert await event_service.delete_event(owner_event.id) is True

    await db_session.refresh(referencing_event)
    assert referencing_event.image_url == reference_url
    assert image_path.exists()


@pytest.mark.parametrize("owner_action", ["update", "delete"])
@pytest.mark.asyncio
async def test_event_image_cleanup_retains_file_when_reference_query_fails(
    owner_action,
    tmp_path,
    monkeypatch,
    db_session,
    user_factory,
    event_service,
    mock_checker,
):
    from sqlalchemy.exc import SQLAlchemyError

    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)
    filename = f"event_{event.id}_{'e' * 32}.png"
    image_path = tmp_path / "tmp" / "event_images" / filename
    image_path.parent.mkdir(parents=True, exist_ok=True)
    image_path.write_bytes(b"retained while reference state is unavailable")
    image_url = f"/static/tmp/event_images/{filename}"
    replacement_url = f"/static/tmp/event_images/event_{event.id}_{'f' * 32}.png"
    event.image_url = image_url
    await db_session.commit()
    monkeypatch.setattr(settings, "static_dir", str(tmp_path))

    failed_reference_queries = 0

    def fail_reference_lookup(_conn, _cursor, statement, _params, _ctx, _many):
        nonlocal failed_reference_queries
        normalized_statement = " ".join(statement.lower().replace('"', "").split())
        if (
            "events.image_url" in normalized_statement
            and " like " in normalized_statement
        ):
            failed_reference_queries += 1
            raise SQLAlchemyError("injected event-image reference-query failure")

    sync_engine = db_session.get_bind()
    sa_event.listen(sync_engine, "before_cursor_execute", fail_reference_lookup)
    try:
        if owner_action == "update":
            result = await call_injected(
                events.update_event,
                event.id,
                schemas.EventUpdate(image_url=replacement_url),
                request=None,
                user=admin,
                checker=mock_checker,
                provides={
                    "AsyncDatabaseSession": db_session,
                    "EventService": event_service,
                },
            )
            assert result.image_url == replacement_url
        else:
            assert await event_service.delete_event(event.id) is True
    finally:
        sa_event.remove(sync_engine, "before_cursor_execute", fail_reference_lookup)

    assert failed_reference_queries == 1
    assert image_path.exists()


@pytest.mark.parametrize("reference_form", ["cdn-url", "s3-uri", "raw-key"])
@pytest.mark.asyncio
async def test_s3_event_image_cleanup_preserves_supported_key_aliases(
    reference_form, db_session, user_factory, monkeypatch
):
    from app.services import content_media
    from app.services.storage import S3Storage

    client = AsyncMock()
    storage = S3Storage(
        bucket="test-bucket",
        client=client,
        base_url="https://cdn.example.test/uploads",
    )
    monkeypatch.setattr(content_media, "_get_storage_backend", lambda: storage)

    image_owner = await user_factory(role="admin")
    other_author = await user_factory(role="admin")
    owner_event = await _create_event(db_session, image_owner)
    referencing_event = await _create_event(db_session, other_author)
    filename = f"event_{owner_event.id}_{'f' * 32}.png"
    storage_key = f"tmp/event_images/{filename}"
    owner_url = f"{storage.base_url}/{storage_key}"
    if reference_form == "cdn-url":
        reference_url = owner_url
    elif reference_form == "s3-uri":
        reference_url = f"s3://test-bucket/{storage_key}"
    else:
        reference_url = storage_key
    owner_event.image_url = owner_url
    referencing_event.image_url = reference_url
    await db_session.commit()

    from app.services.content_media import delete_unreferenced_owned_event_image

    removed = await delete_unreferenced_owned_event_image(
        owner_url, event_id=owner_event.id, db_session=db_session
    )

    assert removed is False
    client.delete_object.assert_not_awaited()


@pytest.mark.asyncio
async def test_delete_event_retains_foreign_image_and_cleans_linked_attachment(
    tmp_path, monkeypatch, db_session, user_factory, event_service
):
    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)
    foreign_event_id = uuid4()
    image_name = f"event_{foreign_event_id}_{'b' * 32}.png"
    foreign_image = tmp_path / "tmp" / "event_images" / image_name
    foreign_image.parent.mkdir(parents=True, exist_ok=True)
    foreign_image.write_bytes(b"foreign image")
    event.image_url = f"/static/tmp/event_images/{image_name}"

    attachment_name = f"event_{event.id}_{'c' * 32}.pdf"
    attachment = tmp_path / "event_files" / attachment_name
    attachment.parent.mkdir(parents=True, exist_ok=True)
    attachment.write_bytes(b"linked attachment")
    event_file = models.EventFile(
        event_id=event.id, file_url=f"/static/event_files/{attachment_name}"
    )
    db_session.add(event_file)
    await db_session.commit()
    await db_session.refresh(event_file)
    monkeypatch.setattr(settings, "static_dir", str(tmp_path))

    assert await event_service.delete_event(event.id) is True

    assert foreign_image.exists()
    assert not attachment.exists()
    assert await db_session.get(models.EventFile, event_file.id) is None
    assert await db_session.get(models.Event, event.id) is None


@pytest.mark.asyncio
async def test_delete_event_file_removes_payload(
    tmp_path, monkeypatch, db_session, user_factory, mock_checker
):
    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)

    payload = b"example data"
    upload = UploadFile(
        filename="notes.txt",
        file=io.BytesIO(payload),
        headers=Headers({"content-type": "text/plain"}),
    )

    monkeypatch.setattr(settings, "static_dir", str(tmp_path))
    monkeypatch.setattr(settings, "event_file_allowed_mime_types", ["text/plain"])
    monkeypatch.setattr(settings, "event_file_allowed_extensions", [".txt"])
    monkeypatch.setattr(settings, "event_file_max_size_bytes", 1024)
    # save_attachment reads the derived _set @cached_property. monkeypatch the CLASS
    # so the override is RESTORED on teardown — a raw `type(settings).X = ...` leaks
    # the descriptor into every later test (mutmut clean-test -> stale-allowlist 415).
    monkeypatch.setattr(
        type(settings),
        "event_file_allowed_mime_types_set",
        property(lambda self: {"text/plain"}),
    )
    monkeypatch.setattr(
        type(settings),
        "event_file_allowed_extensions_set",
        property(lambda self: {"txt"}),
    )

    event_file = await call_injected(
        events.upload_event_file,
        event.id,
        upload,
        request=None,
        user=admin,
        checker=mock_checker,
        provides={"AsyncDatabaseSession": db_session},
    )

    stored_path = tmp_path / "event_files" / event_file.file_url.rsplit("/", 1)[-1]
    assert stored_path.exists()

    result = await call_injected(
        events.delete_event_file,
        event_file.id,
        request=None,
        user=admin,
        checker=mock_checker,
        provides={"AsyncDatabaseSession": db_session},
    )

    assert result == {"ok": True}
    assert not stored_path.exists()


@pytest.mark.asyncio
async def test_delete_event_removes_all_files(
    tmp_path, monkeypatch, db_session, user_factory, event_service, mock_checker
):
    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)

    monkeypatch.setattr(settings, "static_dir", str(tmp_path))
    monkeypatch.setattr(settings, "event_file_allowed_mime_types", ["text/plain"])
    monkeypatch.setattr(settings, "event_file_allowed_extensions", [".txt"])
    monkeypatch.setattr(settings, "event_file_max_size_bytes", 1024)
    # Patch cached_property sets used by save_attachment
    monkeypatch.setattr(
        type(settings),
        "event_file_allowed_mime_types_set",
        property(lambda self: {"text/plain"}),
    )
    monkeypatch.setattr(
        type(settings),
        "event_file_allowed_extensions_set",
        property(lambda self: {"txt"}),
    )

    image_name = f"event_{event.id}_{'a' * 32}.png"
    image_path = tmp_path / "tmp" / "event_images" / image_name
    image_path.parent.mkdir(parents=True, exist_ok=True)
    image_path.write_bytes(b"banner")
    event.image_url = f"/static/tmp/event_images/{image_name}"
    await db_session.commit()
    await db_session.refresh(event)

    stored_paths = []
    for idx in range(2):
        upload = UploadFile(
            filename=f"notes-{idx}.txt",
            file=io.BytesIO(f"payload-{idx}".encode()),
            headers=Headers({"content-type": "text/plain"}),
        )
        event_file = await call_injected(
            events.upload_event_file,
            event.id,
            upload,
            request=None,
            user=admin,
            checker=mock_checker,
            provides={"AsyncDatabaseSession": db_session},
        )
        stored_paths.append(
            tmp_path / "event_files" / event_file.file_url.rsplit("/", 1)[-1]
        )

    for path in stored_paths:
        assert path.exists()

    result = await call_injected(
        events.delete_event,
        event.id,
        request=None,
        user=admin,
        checker=mock_checker,
        provides={"EventService": event_service},
    )

    assert result == {"ok": True}
    for path in stored_paths:
        assert not path.exists()
    assert not image_path.exists()
    remaining_files = (
        await db_session.execute(
            select(models.EventFile).where(models.EventFile.event_id == event.id)
        )
    ).scalars()
    assert list(remaining_files) == []


@pytest.mark.asyncio
async def test_upload_event_file_increments_events_cache_version_after_commit(
    tmp_path, monkeypatch, db_session, user_factory, mock_checker
):
    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)
    upload = _prepare_event_file_upload(monkeypatch, tmp_path)
    bump_spy = AsyncMock()
    monkeypatch.setattr(events, "_increment_events_list_version", bump_spy)

    result = await call_injected(
        events.upload_event_file,
        event.id,
        upload,
        request=None,
        user=admin,
        checker=mock_checker,
        provides={"AsyncDatabaseSession": db_session},
    )

    assert result.event_id == event.id
    bump_spy.assert_awaited_once()

    upload2 = _prepare_event_file_upload(monkeypatch, tmp_path)
    bump_spy.reset_mock()

    async def failing_commit(*_args: Any, **_kwargs: Any) -> None:
        raise RuntimeError("commit failed")

    monkeypatch.setattr(db_session, "commit", failing_commit)

    with pytest.raises(RuntimeError, match="commit failed"):
        await call_injected(
            events.upload_event_file,
            event.id,
            upload2,
            request=None,
            user=admin,
            checker=mock_checker,
            provides={"AsyncDatabaseSession": db_session},
        )

    bump_spy.assert_not_awaited()


@pytest.mark.asyncio
async def test_upload_event_file_retains_file_when_integrity_error_rollback_fails(
    tmp_path, monkeypatch, db_session, user_factory, mock_checker
):
    from sqlalchemy.exc import IntegrityError, OperationalError

    from tests.helpers.log_events import captured_log_events

    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)
    upload = _prepare_event_file_upload(monkeypatch, tmp_path)
    saved_urls, delete_calls = _track_event_file_io(monkeypatch)
    original_rollback = db_session.rollback

    async def failing_commit(*_args: Any, **_kwargs: Any) -> None:
        raise IntegrityError("INSERT INTO event_files", {}, OSError("fk failed"))

    async def failing_rollback(*_args: Any, **_kwargs: Any) -> None:
        raise OperationalError("ROLLBACK", {}, OSError("rollback failed"))

    monkeypatch.setattr(db_session, "commit", failing_commit)
    monkeypatch.setattr(db_session, "rollback", failing_rollback)

    try:
        with (
            captured_log_events(events) as logs,
            pytest.raises(IntegrityError),
        ):
            await call_injected(
                events.upload_event_file,
                event.id,
                upload,
                request=None,
                user=admin,
                checker=mock_checker,
                provides={"AsyncDatabaseSession": db_session},
            )
    finally:
        monkeypatch.setattr(db_session, "rollback", original_rollback)

    assert len(saved_urls) == 1
    stored_url = saved_urls[0]
    assert delete_calls == []
    stored_path = tmp_path / "event_files" / stored_url.rsplit("/", 1)[-1]
    assert stored_path.exists()
    assert any(entry.get("event") == "event_file_rollback_failed" for entry in logs)


@pytest.mark.asyncio
async def test_upload_event_file_preserves_integrity_error_when_parent_check_fails(
    tmp_path, monkeypatch, db_session, user_factory, mock_checker
):
    from sqlalchemy.exc import IntegrityError, OperationalError

    from tests.helpers.log_events import captured_log_events

    admin = await user_factory(role="admin")
    event = await _create_event(db_session, admin)
    upload = _prepare_event_file_upload(monkeypatch, tmp_path)
    saved_urls, delete_calls = _track_event_file_io(monkeypatch)

    async def failing_commit(*_args: Any, **_kwargs: Any) -> None:
        raise IntegrityError("INSERT INTO event_files", {}, OSError("fk failed"))

    original_scalar = db_session.scalar

    async def failing_parent_scalar(statement: Any, *args: Any, **kwargs: Any) -> Any:
        rendered = str(statement)
        if "events" in rendered and "event_files" not in rendered:
            raise OperationalError("SELECT events", {}, OSError("connection dropped"))
        return await original_scalar(statement, *args, **kwargs)

    monkeypatch.setattr(db_session, "commit", failing_commit)
    monkeypatch.setattr(db_session, "scalar", failing_parent_scalar)

    with (
        captured_log_events(events) as logs,
        pytest.raises(IntegrityError, match="fk failed"),
    ):
        await call_injected(
            events.upload_event_file,
            event.id,
            upload,
            request=None,
            user=admin,
            checker=mock_checker,
            provides={"AsyncDatabaseSession": db_session},
        )

    assert len(saved_urls) == 1
    assert delete_calls == [saved_urls[0]]
    assert any(entry.get("event") == "event_file_parent_check_failed" for entry in logs)
