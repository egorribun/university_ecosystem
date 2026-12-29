from __future__ import annotations

import uuid
from datetime import UTC, datetime
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock
from urllib.parse import urlparse

import pytest
from fastapi import HTTPException, UploadFile
from sqlalchemy import Select
from starlette.datastructures import Headers

from app.api import chat as chat_api
from app.api.chat import _chat_attachment_url_matches_resource
from app.models.chat import Attachment, Chat, Message
from app.services.chat.attachment_service import _is_managed_url
from app.services.storage import S3Storage, StaticFSStorage, get_storage_backend
from app.utils import files as file_utils
from tests.conftest import call_injected


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("legacy_layout", "url_suffix"),
    [
        ("flat", ""),
        ("flat", "?signature=legacy-token"),
        ("flat", "#preview"),
        ("hierarchical", ""),
        ("hierarchical", "?signature=legacy-token"),
        ("hierarchical", "#preview"),
    ],
)
async def test_attachment_lookup_targets_legacy_key_before_bounded_fetch(
    db_session,
    user_factory,
    monkeypatch,
    tmp_path,
    legacy_layout: str,
    url_suffix: str,
) -> None:
    member = await user_factory()
    outsider = await user_factory()
    chat = Chat(participants=[member])
    foreign_chat = Chat(participants=[outsider])
    db_session.add_all([chat, foreign_chat])
    await db_session.flush()

    live_message = Message(chat_id=chat.id, sender_id=member.id, content="live")
    deleted_message = Message(
        chat_id=chat.id,
        sender_id=member.id,
        content="",
        deleted_at=datetime.now(UTC),
    )
    foreign_message = Message(
        chat_id=foreign_chat.id, sender_id=outsider.id, content="foreign"
    )
    db_session.add_all([live_message, deleted_message, foreign_message])
    await db_session.flush()

    if legacy_layout == "flat":
        filename = f"chat_{chat.id}_0123456789abcdef0123456789abcdef.pdf"
        key_path = f"chat_uploads/{filename}"
    else:
        filename = "legacy-report.pdf"
        key_path = f"chat_uploads/chat_{chat.id}/{filename}"
    storage = _RecordingStaticFSStorage(
        tmp_path, base_url="https://objects.example/prefix"
    )
    canonical_storage_url = await storage.save_file(key_path, b"target bytes")
    storage_url = f"{canonical_storage_url}{url_suffix}"

    # These same-chat rows are deliberately unrelated to the requested key.
    decoys = [
        Attachment(
            message_id=live_message.id,
            url=(
                "https://objects.example/prefix/chat_uploads/"
                f"chat_{chat.id}/decoy-{index}.txt"
            ),
            file_type="file",
            filename=f"decoy-{index}.txt",
            size=1,
        )
        for index in range(64)
    ]
    db_session.add_all(
        [
            *decoys,
            Attachment(
                message_id=live_message.id,
                url=storage_url,
                file_type="file",
                filename="requested.pdf",
                size=len(b"target bytes"),
            ),
            Attachment(
                message_id=deleted_message.id,
                url=storage_url,
                file_type="file",
                filename="deleted duplicate.pdf",
                size=len(b"deleted bytes"),
            ),
            Attachment(
                message_id=foreign_message.id,
                url=storage_url,
                file_type="file",
                filename="foreign duplicate.pdf",
                size=len(b"foreign bytes"),
            ),
        ]
    )
    await db_session.commit()

    attachment_selects: list[Select[Any]] = []
    execute = db_session.execute

    async def _record_execute(statement, *args, **kwargs):
        if isinstance(statement, Select) and any(
            description.get("entity") is Attachment
            for description in statement.column_descriptions
        ):
            attachment_selects.append(statement)
        return await execute(statement, *args, **kwargs)

    monkeypatch.setattr(db_session, "execute", _record_execute)
    monkeypatch.setattr(chat_api, "_get_storage_backend", lambda: storage)

    response = await call_injected(
        chat_api.download_chat_attachment,
        chat.id,
        filename,
        current_user=member,
        locale="en",
        provides={"AsyncDatabaseSession": db_session},
    )

    assert response.status_code == 200
    assert response.body == b"target bytes"
    assert storage.read_urls == [canonical_storage_url]
    assert len(attachment_selects) == 1
    compiled = attachment_selects[0].compile(dialect=db_session.get_bind().dialect)
    assert "LIMIT" in compiled.string.upper()
    assert 2 in compiled.params.values()
    bound_values = [str(value) for value in compiled.params.values()]
    expected_key_path = (
        f"chat_uploads/{filename}"
        if legacy_layout == "flat"
        else f"chat_uploads/chat_{chat.id}/{filename}"
    )
    expected_escaped_pattern = f"%/{expected_key_path}".replace("_", "!_")
    assert any(value.startswith(expected_escaped_pattern) for value in bound_values)
    assert any(str(chat.id) in value for value in bound_values)


class _RecordingStaticFSStorage(StaticFSStorage):
    def __init__(self, base_dir: Path, base_url: str = "/static") -> None:
        super().__init__(base_dir, base_url=base_url)
        self.read_urls: list[str] = []

    async def read_file(
        self, file_url_or_path: str, *, max_bytes: int | None = None
    ) -> bytes:
        self.read_urls.append(file_url_or_path)
        return await super().read_file(file_url_or_path, max_bytes=max_bytes)


@pytest.mark.asyncio
async def test_attachment_lookup_rejects_ambiguous_live_storage_key(
    monkeypatch,
) -> None:
    chat_id = uuid.uuid4()
    user = SimpleNamespace(id=uuid.uuid4())
    filename = f"chat_{chat_id}_0123456789abcdef0123456789abcdef.pdf"
    storage_url = f"https://objects.example/chat_uploads/{filename}"
    db = AsyncMock()
    db.get.return_value = SimpleNamespace(id=chat_id)
    member_result = MagicMock()
    member_result.scalar_one_or_none.return_value = user.id
    attachment_result = MagicMock()
    attachment_result.scalars.return_value = [
        SimpleNamespace(url=storage_url, size=5),
        SimpleNamespace(url=storage_url, size=5),
    ]
    db.execute.side_effect = [member_result, attachment_result]
    storage = SimpleNamespace(read_file=AsyncMock(return_value=b"bytes"))
    monkeypatch.setattr(chat_api, "_get_storage_backend", lambda: storage)
    monkeypatch.setattr(chat_api.ChatRepository, "set_message_rls_user", AsyncMock())

    with pytest.raises(HTTPException) as ambiguous:
        await call_injected(
            chat_api.download_chat_attachment,
            chat_id,
            filename,
            current_user=user,
            locale="en",
            provides={"AsyncDatabaseSession": db},
        )

    assert ambiguous.value.status_code == 404
    storage.read_file.assert_not_awaited()


def test_flat_attachment_url_requires_exact_filename_match() -> None:
    chat_id = uuid.UUID("11111111-1111-4111-8111-111111111111")
    expected_filename = f"chat_{chat_id}_{'a' * 32}.pdf"
    other_filename = f"chat_{chat_id}_{'b' * 32}.pdf"

    assert (
        _chat_attachment_url_matches_resource(
            f"/static/chat_uploads/{expected_filename}",
            chat_id,
            expected_filename,
        )
        is True
    )
    assert (
        _chat_attachment_url_matches_resource(
            f"/static/chat_uploads/{other_filename}",
            chat_id,
            expected_filename,
        )
        is False
    )
    assert (
        _chat_attachment_url_matches_resource(
            f"/static/chat_uploads/{expected_filename}/nested",
            chat_id,
            expected_filename,
        )
        is False
    )
    assert (
        _chat_attachment_url_matches_resource(
            "/static/chat_uploads",
            chat_id,
            expected_filename,
        )
        is False
    )


def test_hierarchical_attachment_url_requires_exact_filename_match() -> None:
    chat_id = uuid.UUID("22222222-2222-4222-8222-222222222222")
    filename = "report.pdf"

    assert (
        _chat_attachment_url_matches_resource(
            f"/static/chat_uploads/chat_{chat_id}/{filename}",
            chat_id,
            filename,
        )
        is True
    )
    assert (
        _chat_attachment_url_matches_resource(
            f"/static/chat_uploads/chat_{chat_id}/other.pdf",
            chat_id,
            filename,
        )
        is False
    )
    assert (
        _chat_attachment_url_matches_resource(
            f"/static/chat_uploads/chat_{chat_id}/{filename}/nested",
            chat_id,
            filename,
        )
        is False
    )


class _FakeAsyncS3Body:
    def __init__(self, data: bytes) -> None:
        self._data = data
        self._offset = 0

    async def __aenter__(self) -> _FakeAsyncS3Body:
        return self

    async def __aexit__(self, *_exc: object) -> None:
        return None

    async def read(self, amount: int = -1) -> bytes:
        if amount < 0:
            chunk = self._data[self._offset :]
            self._offset = len(self._data)
            return chunk
        chunk = self._data[self._offset : self._offset + amount]
        self._offset += len(chunk)
        return chunk


class _FakeAsyncS3Client:
    def __init__(self) -> None:
        self.objects: dict[tuple[str, str], bytes] = {}

    async def put_object(
        self, *, Bucket: str, Key: str, Body: bytes, **_kwargs: Any
    ) -> None:
        self.objects[(Bucket, Key)] = Body

    async def get_object(self, *, Bucket: str, Key: str) -> dict[str, Any]:
        if (Bucket, Key) not in self.objects:
            raise FileNotFoundError(Key)
        return {"Body": _FakeAsyncS3Body(self.objects[(Bucket, Key)])}

    async def delete_object(self, *, Bucket: str, Key: str) -> None:
        self.objects.pop((Bucket, Key), None)


@pytest.mark.asyncio
async def test_s3_relative_base_url_saves_canonical_chat_attachment_and_downloads(
    db_session,
    user_factory,
    monkeypatch,
) -> None:
    member = await user_factory()
    chat = Chat(participants=[member])
    db_session.add(chat)
    await db_session.flush()

    live_message = Message(chat_id=chat.id, sender_id=member.id, content="live")
    db_session.add(live_message)
    await db_session.flush()

    fake_s3 = _FakeAsyncS3Client()
    storage = S3Storage(
        bucket="uploads",
        base_url="/api/v1/img",
        static_origin="https://campus.example",
        client=fake_s3,
    )
    monkeypatch.setattr(file_utils, "_get_storage_backend", lambda: storage)
    monkeypatch.setattr(chat_api, "_get_storage_backend", lambda: storage)
    monkeypatch.setattr(file_utils, "scan_for_malware", AsyncMock())

    payload = b"%PDF-1.4\ntarget bytes"
    upload = UploadFile(
        file=BytesIO(payload),
        size=len(payload),
        filename="report.pdf",
        headers=Headers({"content-type": "application/pdf"}),
    )
    meta = await file_utils.save_attachment(
        upload,
        "chat_uploads",
        f"chat_{chat.id}",
        locale="en",
        allowed_mime_types={"application/pdf"},
        allowed_extensions={"pdf"},
        max_size_bytes=1024,
        return_meta=True,
        canonical_static_url=True,
    )
    assert isinstance(meta, dict)
    canonical_url = str(meta["url"])
    assert canonical_url.startswith("https://campus.example/api/v1/img/chat_uploads/")

    stored_filename = Path(urlparse(canonical_url).path).name
    object_key = ("uploads", f"chat_uploads/{stored_filename}")
    assert fake_s3.objects[object_key] == payload

    db_session.add(
        Attachment(
            message_id=live_message.id,
            url=canonical_url,
            file_type="file",
            filename="report.pdf",
            size=len(payload),
        )
    )
    await db_session.commit()

    response = await call_injected(
        chat_api.download_chat_attachment,
        chat.id,
        stored_filename,
        current_user=member,
        locale="en",
        provides={"AsyncDatabaseSession": db_session},
    )
    assert response.status_code == 200
    assert response.body == payload

    assert _is_managed_url(storage, canonical_url) is True
    assert (
        _is_managed_url(
            storage,
            f"https://evil.example/api/v1/img/chat_uploads/chat_{chat.id}/other.pdf",
        )
        is False
    )

    await storage.delete_file(canonical_url)
    assert object_key not in fake_s3.objects

    public_url = await storage.save_file("avatars/pic.webp", b"img")
    assert public_url == "/api/v1/img/avatars/pic.webp"

    configured_backend = get_storage_backend(
        SimpleNamespace(
            storage_backend="s3",
            storage_s3_bucket="uploads",
            storage_s3_base_url="/api/v1/img",
            storage_static_origin="https://campus.example",
        )
    )
    assert isinstance(configured_backend, S3Storage)
    assert configured_backend.static_origin == "https://campus.example"


@pytest.mark.parametrize(
    "base_url",
    [
        "//evil.example/img",
        "/api?bad",
        "/api#bad",
        "foo:bar",
        "/api with space",
        "api/v1/img",
        "/api/../evil",
        "/api//img",
        "/api;p/img",
        "/api/%2e%2e/img",
        "https://cdn.example.com/api/../img",
        f"https://{'user'}:{'pass'}@cdn.example.com/img",
    ],
)
def test_s3_canonical_file_url_rejects_invalid_base_url(base_url: str) -> None:
    storage = S3Storage(
        bucket="uploads",
        base_url=base_url,
        static_origin="https://campus.example",
    )
    with pytest.raises(ValueError):
        storage.canonical_file_url("chat_uploads/a.pdf")


def test_s3_canonical_file_url_normalizes_uppercase_scheme_and_host() -> None:
    storage = S3Storage(
        bucket="uploads",
        base_url="HTTPS://CDN.EXAMPLE.COM/api/v1/img",
        static_origin="https://campus.example",
    )
    expected = "https://cdn.example.com/api/v1/img/chat_uploads/a.pdf"

    assert storage.canonical_file_url("chat_uploads/a.pdf") == expected
    assert storage._extract_key(expected) == "chat_uploads/a.pdf"


def test_s3_canonical_file_url_trailing_slash_round_trips_cleanly() -> None:
    storage = S3Storage(
        bucket="uploads",
        base_url="https://cdn.example.com/img/",
        static_origin="https://campus.example",
    )
    canonical_url = storage.canonical_file_url("chat_uploads/a.pdf")

    assert canonical_url == "https://cdn.example.com/img/chat_uploads/a.pdf"
    assert "//" not in urlparse(canonical_url).path
    assert storage._extract_key(canonical_url) == "chat_uploads/a.pdf"


def test_get_storage_backend_s3_rejects_empty_static_origin() -> None:
    settings = SimpleNamespace(
        storage_backend="s3",
        storage_s3_bucket="uploads",
        storage_s3_base_url="/api/v1/img",
        storage_static_origin="",
    )
    with pytest.raises(ValueError):
        get_storage_backend(settings)
