"""Closure tests for profile media operations and rollback cleanup."""

from __future__ import annotations

import asyncio
import io
import secrets
import traceback
import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, call, patch
from uuid import uuid4

import pytest
from fastapi import UploadFile
from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

import app.models as models
import app.utils.files as file_utils
from app.core.exceptions.domain import EntityNotFound
from app.repositories.unit_of_work import uow_from_session
from app.services.storage import StaticFSStorage
from app.services.user import media_service
from app.services.user.media_service import UserMediaService
from tests.helpers.log_events import captured_log_events


def _primary_db(*, referenced_user_id=None):
    result = MagicMock()
    result.scalar_one_or_none.return_value = referenced_user_id
    result.scalars.return_value.first.return_value = None
    return SimpleNamespace(execute=AsyncMock(return_value=result))


def _uow(user, *, referenced_user_id=None):
    uow = MagicMock()
    uow.users = MagicMock()
    uow.users.db = _primary_db(referenced_user_id=referenced_user_id)
    uow.users.get_orm_for_update_with_relations = AsyncMock(return_value=user)
    uow.users._to_dto.return_value = SimpleNamespace(id=user.id) if user else None
    uow.commit = AsyncMock()
    uow.rollback = AsyncMock()
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=None)
    return uow


def _upload() -> MagicMock:
    return MagicMock(spec=UploadFile)


@pytest.mark.asyncio
async def test_upload_avatar_success_without_old_avatar():
    user = SimpleNamespace(id=uuid4(), profile=SimpleNamespace(avatar_url=None))
    uow = _uow(user)

    with (
        patch(
            "app.services.user.media_service.save_upload",
            new=AsyncMock(return_value="new-avatar"),
        ),
        patch("app.services.user.media_service.update_user_attributes") as update,
    ):
        result = await UserMediaService(uow).upload_avatar(user.id, _upload())

    assert result.id == user.id
    update.assert_called_once_with(user, {"avatar_url": "new-avatar"})


@pytest.mark.asyncio
async def test_upload_avatar_rolls_back_and_deletes_new_file_on_failure():
    user = SimpleNamespace(id=uuid4(), profile=None)
    uow = _uow(user)
    delete = AsyncMock()

    with (
        patch(
            "app.services.user.media_service.save_upload",
            new=AsyncMock(return_value="new-avatar"),
        ),
        patch("app.services.user.media_service.delete_static_file", new=delete),
        patch(
            "app.services.user.media_service.update_user_attributes",
            side_effect=RuntimeError("update failed"),
        ),
    ):
        with pytest.raises(RuntimeError):
            await UserMediaService(uow).upload_avatar(user.id, _upload())

    uow.rollback.assert_awaited_once()
    delete.assert_awaited_once_with("new-avatar", owner_id=user.id, media_kind="avatar")


@pytest.mark.asyncio
async def test_upload_avatar_retains_old_avatar_and_cleans_new_after_rollback():
    user = SimpleNamespace(id=uuid4(), profile=SimpleNamespace(avatar_url="old-avatar"))
    uow = _uow(user)
    delete = AsyncMock()

    with (
        patch(
            "app.services.user.media_service.save_upload",
            new=AsyncMock(return_value="new-avatar"),
        ),
        patch("app.services.user.media_service.delete_static_file", new=delete),
        patch(
            "app.services.user.media_service.update_user_attributes",
            side_effect=RuntimeError("commit preparation failed"),
        ),
    ):
        with pytest.raises(RuntimeError):
            await UserMediaService(uow).upload_avatar(user.id, _upload())

    uow.rollback.assert_awaited_once()
    delete.assert_awaited_once_with("new-avatar", owner_id=user.id, media_kind="avatar")
    assert all(call.args[0] != "old-avatar" for call in delete.await_args_list)


@pytest.mark.asyncio
async def test_delete_avatar_commits_before_deleting_and_reports_a_missing_user():
    events = []
    user = SimpleNamespace(id=uuid4(), profile=SimpleNamespace(avatar_url="old-avatar"))
    uow = _uow(user)
    uow.commit.side_effect = lambda: events.append("commit")

    async def record_delete(*args, **kwargs):
        events.append("delete")

    with (
        patch(
            "app.services.user.media_service.delete_static_file",
            new=AsyncMock(side_effect=record_delete),
        ) as delete,
        patch("app.services.user.media_service.update_user_attributes") as update,
    ):
        result = await UserMediaService(uow).delete_avatar(user.id)

    assert result.id == user.id
    delete.assert_awaited_once_with("old-avatar", owner_id=user.id, media_kind="avatar")
    assert events == ["commit", "delete"]
    assert uow.users.db.execute.await_count == 2
    update.assert_called_once_with(user, {"avatar_url": None})

    missing_uow = _uow(None)
    with pytest.raises(EntityNotFound):
        await UserMediaService(missing_uow).delete_avatar(uuid4())


@pytest.mark.asyncio
async def test_delete_avatar_without_an_existing_file():
    user = SimpleNamespace(id=uuid4(), profile=SimpleNamespace(avatar_url=None))
    uow = _uow(user)
    with (
        patch(
            "app.services.user.media_service.delete_static_file", new=AsyncMock()
        ) as delete,
        patch("app.services.user.media_service.update_user_attributes"),
    ):
        await UserMediaService(uow).delete_avatar(user.id)

    delete.assert_not_awaited()


@pytest.mark.asyncio
async def test_avatar_paths_handle_missing_and_existing_avatar_files():
    missing_user_id = uuid4()
    missing_uow = _uow(None)
    missing_delete = AsyncMock()
    with (
        patch(
            "app.services.user.media_service.save_upload",
            new=AsyncMock(return_value="new-avatar"),
        ),
        patch("app.services.user.media_service.delete_static_file", new=missing_delete),
    ):
        with pytest.raises(EntityNotFound):
            await UserMediaService(missing_uow).upload_avatar(
                missing_user_id, _upload()
            )
    missing_delete.assert_awaited_once_with(
        "new-avatar", owner_id=missing_user_id, media_kind="avatar"
    )

    user = SimpleNamespace(id=uuid4(), profile=SimpleNamespace(avatar_url="old-avatar"))
    uow = _uow(user)
    delete = AsyncMock()
    with (
        patch(
            "app.services.user.media_service.save_upload",
            new=AsyncMock(return_value="new-avatar"),
        ),
        patch("app.services.user.media_service.delete_static_file", new=delete),
        patch("app.services.user.media_service.update_user_attributes"),
    ):
        await UserMediaService(uow).upload_avatar(user.id, _upload())
        await UserMediaService(uow).delete_avatar(user.id)

    assert delete.await_args_list[0].args == ("old-avatar",)
    assert delete.await_args_list[1].args == ("old-avatar",)


@pytest.mark.asyncio
@pytest.mark.parametrize("asset_owner", ["current", "foreign", "legacy"])
@pytest.mark.parametrize("referenced", [False, True])
async def test_media_cleanup_deletes_only_unreferenced_current_users_asset(
    tmp_path, monkeypatch, asset_owner, referenced
):
    owner_id = uuid4()
    stored_owner_id = owner_id if asset_owner == "current" else uuid4()
    token = "a" * 32
    relative_path = (
        "avatars/another-users-file.png"
        if asset_owner == "legacy"
        else f"avatars/user_{stored_owner_id}_avatar_{token}.png"
    )
    file_url = f"/static/{relative_path}"
    asset_path = tmp_path / relative_path
    asset_path.parent.mkdir(parents=True, exist_ok=True)
    asset_path.write_bytes(b"profile media")

    backend = StaticFSStorage(tmp_path, base_url="/static")
    monkeypatch.setattr(file_utils, "_get_storage_backend", lambda: backend)
    user = SimpleNamespace(id=owner_id, profile=SimpleNamespace(avatar_url=file_url))
    uow = _uow(user, referenced_user_id=uuid4() if referenced else None)
    new_file_url = f"/static/avatars/user_{owner_id}_avatar_{'b' * 32}.png"

    with (
        patch(
            "app.services.user.media_service.save_upload",
            new=AsyncMock(return_value=new_file_url),
        ),
        patch("app.services.user.media_service.update_user_attributes"),
    ):
        await UserMediaService(uow).upload_avatar(user.id, _upload())

    assert asset_path.exists() == (asset_owner != "current" or referenced)
    assert uow.users.db.execute.await_count == 2


@pytest.mark.asyncio
async def test_upload_avatar_preserves_committed_file_when_uow_exit_fails():
    user = SimpleNamespace(id=uuid4(), profile=SimpleNamespace(avatar_url=None))
    uow = _uow(user)
    exit_error = RuntimeError("uow exit failed")
    uow.__aexit__.side_effect = exit_error
    delete = AsyncMock()

    with (
        patch(
            "app.services.user.media_service.save_upload",
            new=AsyncMock(return_value="new-avatar"),
        ),
        patch("app.services.user.media_service.delete_static_file", new=delete),
        patch("app.services.user.media_service.update_user_attributes") as update,
    ):
        with pytest.raises(RuntimeError) as raised:
            await UserMediaService(uow).upload_avatar(user.id, _upload())

    assert raised.value is exit_error
    uow.__aexit__.assert_awaited_once()
    uow.commit.assert_awaited_once()
    uow.rollback.assert_not_awaited()
    update.assert_called_once_with(user, {"avatar_url": "new-avatar"})
    delete.assert_not_awaited()


@pytest.mark.asyncio
async def test_old_avatar_is_kept_when_its_references_cannot_be_checked(
    tmp_path, monkeypatch
):
    owner_id = uuid4()
    relative_path = f"avatars/user_{owner_id}_avatar_{'a' * 32}.png"
    asset_path = tmp_path / relative_path
    asset_path.parent.mkdir(parents=True)
    asset_path.write_bytes(b"profile media")
    backend = StaticFSStorage(tmp_path, base_url="/static")
    monkeypatch.setattr(file_utils, "_get_storage_backend", lambda: backend)
    user = SimpleNamespace(
        id=owner_id, profile=SimpleNamespace(avatar_url=f"/static/{relative_path}")
    )
    uow = _uow(user)
    no_pending = MagicMock()
    no_pending.scalars.return_value.first.return_value = None
    uow.users.db.execute.side_effect = [
        RuntimeError("database unavailable"),
        no_pending,
    ]

    with patch("app.services.user.media_service.update_user_attributes"):
        result = await UserMediaService(uow).delete_avatar(user.id)

    assert result.id == owner_id
    assert asset_path.exists()


@pytest.mark.asyncio
async def test_anonymization_removes_the_avatar_file(tmp_path, monkeypatch):
    owner_id = uuid4()
    path = tmp_path / "avatars" / f"user_{owner_id}_avatar_{'a' * 32}.png"
    path.parent.mkdir(parents=True)
    path.write_bytes(b"profile media")
    backend = StaticFSStorage(tmp_path, base_url="/static")
    monkeypatch.setattr(file_utils, "_get_storage_backend", lambda: backend)

    await UserMediaService(_uow(None)).cleanup_anonymized_profile_media(
        owner_id, avatar_url=f"/static/avatars/{path.name}"
    )

    assert not path.exists()


OWNER_ID = uuid.UUID("44444444-4444-4444-4444-444444444444")


AVATAR_URL = f"/static/avatars/user_{OWNER_ID}_avatar.png"


SHARED_URL = f"/static/avatars/user_{OWNER_ID}_shared.png"


class _FakeDb:
    def __init__(self, *, error: Exception | None = None) -> None:
        self._error = error

    async def execute(self, _statement: object) -> object:
        if self._error is not None:
            raise self._error
        return SimpleNamespace(
            scalar_one_or_none=lambda: None,
            scalars=lambda: SimpleNamespace(first=lambda: None),
        )


class _FakeRepo:
    def __init__(
        self,
        *,
        db: object | None = None,
        user: object | None = None,
        dto: object | None = None,
    ) -> None:
        self.db = db if db is not None else _FakeDb()
        self._user = user
        self._dto = dto
        self.looked_up_ids: list[uuid.UUID] = []
        self.added: list[object] = []
        self.dto_inputs: list[object] = []

    async def get_orm_for_update_with_relations(self, user_id: uuid.UUID) -> object:
        self.looked_up_ids.append(user_id)
        return self._user

    def add(self, db_user: object) -> None:
        self.added.append(db_user)

    def _to_dto(self, db_user: object) -> object:
        self.dto_inputs.append(db_user)
        return self._dto


class _FakeUoW:
    def __init__(
        self,
        repo: _FakeRepo,
        *,
        commit_raiser: Callable[[], None] | None = None,
        rollback_error: Exception | None = None,
        exit_error: Exception | None = None,
    ) -> None:
        self.users = repo
        self._commit_raiser = commit_raiser
        self._rollback_error = rollback_error
        self._exit_error = exit_error
        self.committed = False
        self.rolled_back = False

    async def __aenter__(self) -> _FakeUoW:
        return self

    async def __aexit__(
        self,
        _exc_type: object,
        _exc: object,
        _tb: object,
    ) -> None:
        if self._exit_error is not None:
            raise self._exit_error

    async def commit(self) -> None:
        if self._commit_raiser is not None:
            self._commit_raiser()
        self.committed = True

    async def rollback(self) -> None:
        if self._rollback_error is not None:
            raise self._rollback_error
        self.rolled_back = True


def _commit_boom() -> None:
    raise RuntimeError("commit-boom")


def _cancel_commit() -> None:
    raise asyncio.CancelledError("commit-cancelled")


def _make_upload() -> UploadFile:
    return UploadFile(filename="photo.png", file=io.BytesIO(b"png-bytes"))


@pytest.mark.asyncio
async def test_profile_media_is_referenced_limits_query_and_logs_on_error(
    db_session: AsyncSession,
    user_factory: Callable[[], Awaitable[models.User]],
) -> None:
    first_user = await user_factory()
    second_user = await user_factory()
    for user in (first_user, second_user):
        existing = await db_session.scalar(
            select(models.UserProfile).where(models.UserProfile.user_id == user.id)
        )
        if existing is None:
            db_session.add(models.UserProfile(user_id=user.id, avatar_url=SHARED_URL))
        else:
            existing.avatar_url = SHARED_URL
    await db_session.flush()

    shared_service = UserMediaService(_FakeUoW(_FakeRepo(db=db_session)))
    with captured_log_events(media_service) as events:
        assert await shared_service._profile_media_is_referenced(SHARED_URL) is True
        assert events == []

    failing_service = UserMediaService(
        _FakeUoW(_FakeRepo(db=_FakeDb(error=RuntimeError("db down"))))
    )
    with captured_log_events(media_service) as events:
        assert await failing_service._profile_media_is_referenced(SHARED_URL) is True
        assert events == [
            {"event": "profile_media_reference_check_failed", "log_level": "warning"}
        ]


@pytest.mark.asyncio
async def test_cleanup_after_commit_logs_warning_on_storage_error() -> None:
    service = UserMediaService(_FakeUoW(_FakeRepo()))
    with (
        patch.object(
            service,
            "_cleanup_unreferenced_media",
            new=AsyncMock(side_effect=OSError("disk error")),
        ),
        captured_log_events(media_service) as events,
    ):
        await service._cleanup_after_commit(
            AVATAR_URL, owner_id=OWNER_ID, media_kind="avatar"
        )

    assert events == [
        {"event": "profile_media_post_commit_cleanup_failed", "log_level": "warning"}
    ]


@pytest.mark.asyncio
async def test_cleanup_anonymized_profile_media_passes_exact_arguments() -> None:
    service = UserMediaService(_FakeUoW(_FakeRepo()))
    delete_mock = AsyncMock()
    with (
        patch.object(
            service,
            "_profile_media_is_referenced",
            new=AsyncMock(return_value=False),
        ),
        patch.object(media_service, "delete_static_file", new=delete_mock),
    ):
        await service.cleanup_anonymized_profile_media(
            OWNER_ID,
            avatar_url=AVATAR_URL,
        )

    assert delete_mock.await_args_list == [
        call(AVATAR_URL, owner_id=OWNER_ID, media_kind="avatar")
    ]


@pytest.mark.asyncio
async def test_commit_avatar_change_preserves_traceback_and_guards_cleanup() -> None:
    db_user = SimpleNamespace(id=OWNER_ID, profile=None)

    # Commit fails, rollback succeeds, failure cleanup raises.
    repo_a = _FakeRepo(user=db_user)
    uow_a = _FakeUoW(repo_a, commit_raiser=_commit_boom)
    service_a = UserMediaService(uow_a)
    with (
        patch.object(media_service, "update_user_attributes"),
        patch.object(
            service_a,
            "_cleanup_unreferenced_media",
            new=AsyncMock(side_effect=RuntimeError("cleanup-boom")),
        ),
        captured_log_events(media_service) as events,
    ):
        with pytest.raises(RuntimeError, match=r"^commit-boom$") as exc_info:
            await service_a._commit_avatar_change(
                db_user,
                OWNER_ID,
                new_url=AVATAR_URL,
                old_url=None,
                cleanup_on_failure_url=AVATAR_URL,
            )
    assert uow_a.rolled_back is True
    assert "_commit_boom" in [
        frame.name for frame in traceback.extract_tb(exc_info.value.__traceback__)
    ]
    assert events == [
        {"event": "profile_media_failure_cleanup_failed", "log_level": "warning"}
    ]

    # Commit fails, rollback fails, UoW exit fails: skip cleanup and log both warnings.
    repo_b = _FakeRepo(user=db_user)
    uow_b = _FakeUoW(
        repo_b,
        commit_raiser=_commit_boom,
        rollback_error=RuntimeError("rollback-boom"),
        exit_error=RuntimeError("exit-boom"),
    )
    service_b = UserMediaService(uow_b)
    cleanup_mock = AsyncMock()
    with (
        patch.object(media_service, "update_user_attributes"),
        patch.object(service_b, "_cleanup_unreferenced_media", new=cleanup_mock),
        captured_log_events(media_service) as events,
    ):
        with pytest.raises(RuntimeError, match=r"^commit-boom$"):
            await service_b._commit_avatar_change(
                db_user,
                OWNER_ID,
                new_url=AVATAR_URL,
                old_url=None,
                cleanup_on_failure_url=AVATAR_URL,
            )
    assert cleanup_mock.await_count == 0
    assert events == [
        {"event": "profile_media_rollback_failed", "log_level": "warning"},
        {"event": "profile_media_uow_exit_failed", "log_level": "warning"},
    ]

    # Commit succeeds with old_url=None: skip post-commit cleanup.
    repo_c = _FakeRepo(user=db_user)
    uow_c = _FakeUoW(repo_c)
    service_c = UserMediaService(uow_c)
    after_commit_mock = AsyncMock()
    with (
        patch.object(media_service, "update_user_attributes"),
        patch.object(service_c, "_cleanup_after_commit", new=after_commit_mock),
    ):
        await service_c._commit_avatar_change(
            db_user,
            OWNER_ID,
            new_url=AVATAR_URL,
            old_url=None,
            cleanup_on_failure_url=AVATAR_URL,
        )
    assert uow_c.committed is True
    assert after_commit_mock.await_count == 0


@pytest.mark.asyncio
async def test_upload_and_delete_media_missing_user_raise_exact_entity_not_found() -> (
    None
):
    actor = SimpleNamespace(id=OWNER_ID)
    upload = _make_upload()
    operations: list[Callable[[UserMediaService], Awaitable[object]]] = [
        lambda svc: svc.upload_avatar(actor, upload),
        lambda svc: svc.delete_avatar(actor),
    ]
    save_mock = AsyncMock(return_value=AVATAR_URL)
    delete_mock = AsyncMock()
    for operation in operations:
        repo = _FakeRepo(user=None)
        service = UserMediaService(_FakeUoW(repo))
        with (
            patch.object(media_service, "save_upload", new=save_mock),
            patch.object(media_service, "delete_static_file", new=delete_mock),
        ):
            with pytest.raises(EntityNotFound) as exc_info:
                await operation(service)
        assert exc_info.value.message == f"User with identifier {OWNER_ID} not found."
        assert exc_info.value.details == {"entity": "User", "identifier": OWNER_ID}
        assert repo.looked_up_ids == [OWNER_ID]
    save_mock.assert_awaited_once_with(
        upload, "avatars", f"user_{OWNER_ID}_avatar", locale=None
    )
    delete_mock.assert_awaited_once_with(
        AVATAR_URL, owner_id=OWNER_ID, media_kind="avatar"
    )


@pytest.mark.asyncio
async def test_upload_and_delete_avatar_handle_missing_profile_and_forward_args() -> (
    None
):
    actor = SimpleNamespace(id=OWNER_ID)
    db_user = SimpleNamespace(id=OWNER_ID, profile=None)
    expected_dto = SimpleNamespace(id=OWNER_ID)
    repo = _FakeRepo(user=db_user, dto=expected_dto)
    service = UserMediaService(_FakeUoW(repo))
    upload = _make_upload()
    save_mock = AsyncMock(return_value=AVATAR_URL)

    with (
        patch.object(media_service, "save_upload", new=save_mock),
        patch.object(media_service, "update_user_attributes"),
        patch.object(service, "_cleanup_after_commit", new=AsyncMock()),
    ):
        assert await service.upload_avatar(actor, upload) is expected_dto
        assert await service.delete_avatar(actor) is expected_dto

    save_mock.assert_awaited_once_with(
        upload, "avatars", f"user_{OWNER_ID}_avatar", locale=None
    )
    assert repo.dto_inputs == [db_user, db_user]


async def test_profile_media_is_replaced_and_removed_with_its_stored_file(
    db_session: AsyncSession,
    user_factory: Callable[[], Awaitable[models.User]],
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner = await user_factory()
    owner_id = owner.id
    await db_session.commit()
    monkeypatch.setattr(
        file_utils,
        "_get_storage_backend",
        lambda: StaticFSStorage(tmp_path, base_url="/static"),
    )
    directory = "avatars"
    (tmp_path / directory).mkdir()
    stored: list[tuple[str, str]] = []

    async def store(_file, subdir: str, prefix: str, *, locale=None) -> str:
        stored.append((subdir, prefix))
        name = f"{prefix}_{str(len(stored)) * 32}.png"
        (tmp_path / subdir / name).write_bytes(b"profile media")
        return f"/static/{subdir}/{name}"

    def files() -> list[str]:
        return sorted(path.name[-36:] for path in (tmp_path / directory).iterdir())

    async def saved_url() -> str | None:
        return await db_session.scalar(
            select(models.UserProfile.avatar_url).where(
                models.UserProfile.user_id == owner_id
            )
        )

    monkeypatch.setattr(media_service, "save_upload", store)
    service = UserMediaService(uow_from_session(db_session))
    actor = SimpleNamespace(id=owner_id)

    first = await service.upload_avatar(actor, _make_upload())
    second = await service.upload_avatar(actor, _make_upload())

    prefix = f"user_{owner_id}_avatar"
    assert stored == [(directory, prefix)] * 2
    assert first.id == second.id == owner_id
    assert files() == [f"{'2' * 32}.png"]
    url = f"/static/{directory}/{prefix}_{'2' * 32}.png"
    assert second.avatar_url == url
    assert await saved_url() == url

    removed = await service.delete_avatar(actor)

    assert removed.id == owner_id
    assert removed.avatar_url is None
    assert await saved_url() is None
    assert files() == []


async def test_failed_removal_collects_a_file_that_nothing_references(
    tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The reference check decides; the failed change itself keeps the file."""
    path = tmp_path / "avatars" / f"user_{OWNER_ID}_avatar_{'a' * 32}.png"
    path.parent.mkdir()
    path.write_bytes(b"profile media")
    monkeypatch.setattr(
        file_utils,
        "_get_storage_backend",
        lambda: StaticFSStorage(tmp_path, base_url="/static"),
    )
    monkeypatch.setattr(media_service, "update_user_attributes", lambda *_: None)
    profile = SimpleNamespace(avatar_url=f"/static/avatars/{path.name}")
    user = SimpleNamespace(id=OWNER_ID, profile=profile)
    service = UserMediaService(
        _FakeUoW(_FakeRepo(user=user), commit_raiser=_commit_boom)
    )

    with pytest.raises(RuntimeError, match=r"^commit-boom$"):
        await service.delete_avatar(SimpleNamespace(id=OWNER_ID))

    assert not path.exists()


async def test_upload_passes_the_readers_language_to_the_image_backend(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    backend = AsyncMock(return_value=AVATAR_URL)
    monkeypatch.setattr("app.api.utils.save_upload", backend)
    upload = _make_upload()

    stored = await media_service.save_upload(upload, "avatars", "prefix", locale="en")

    assert stored == AVATAR_URL
    backend.assert_awaited_once_with(upload, "avatars", "prefix", locale="en")


@pytest.mark.asyncio
async def test_upload_avatar_saves_file_before_locking_user() -> None:
    events: list[str] = []
    user = SimpleNamespace(id=OWNER_ID, profile=SimpleNamespace(avatar_url=None))
    uow = _uow(user)

    async def record_save(*_args: object, **_kwargs: object) -> str:
        events.append("save_upload")
        return AVATAR_URL

    async def record_lock(_user_id: uuid.UUID) -> object:
        events.append("lock_user")
        return user

    uow.users.get_orm_for_update_with_relations.side_effect = record_lock

    with (
        patch.object(
            media_service, "save_upload", new=AsyncMock(side_effect=record_save)
        ),
        patch.object(media_service, "update_user_attributes"),
    ):
        result = await UserMediaService(uow).upload_avatar(user.id, _upload())

    assert result.id == OWNER_ID
    assert events == ["save_upload", "lock_user"]


@pytest.mark.asyncio
async def test_upload_avatar_deletes_uploaded_file_when_user_is_missing() -> None:
    events: list[str] = []
    uow = _uow(None)

    async def record_save(*_args: object, **_kwargs: object) -> str:
        events.append("save_upload")
        return AVATAR_URL

    async def record_lock(_user_id: uuid.UUID) -> None:
        events.append("lock_user")
        return None

    async def record_delete(*_args: object, **_kwargs: object) -> None:
        events.append("delete_static_file")

    uow.users.get_orm_for_update_with_relations.side_effect = record_lock
    delete = AsyncMock(side_effect=record_delete)

    with (
        patch.object(
            media_service, "save_upload", new=AsyncMock(side_effect=record_save)
        ),
        patch.object(media_service, "delete_static_file", new=delete),
    ):
        with pytest.raises(EntityNotFound):
            await UserMediaService(uow).upload_avatar(OWNER_ID, _upload())

    assert events == ["save_upload", "lock_user", "delete_static_file"]
    delete.assert_awaited_once_with(AVATAR_URL, owner_id=OWNER_ID, media_kind="avatar")


@pytest.mark.asyncio
async def test_upload_avatar_deletes_uncommitted_upload_when_db_session_is_aborted() -> (
    None
):
    lock_error = SQLAlchemyError("deadlock")
    uow = _uow(None)
    uow.users.get_orm_for_update_with_relations.side_effect = lock_error
    uow.users.db.execute = AsyncMock(
        side_effect=SQLAlchemyError("current transaction is aborted")
    )
    delete = AsyncMock()

    with (
        patch.object(
            media_service, "save_upload", new=AsyncMock(return_value=AVATAR_URL)
        ),
        patch.object(media_service, "delete_static_file", new=delete),
    ):
        with pytest.raises(SQLAlchemyError) as raised:
            await UserMediaService(uow).upload_avatar(OWNER_ID, _upload())

    assert raised.value is lock_error
    delete.assert_awaited_once_with(AVATAR_URL, owner_id=OWNER_ID, media_kind="avatar")
    uow.users.db.execute.assert_not_awaited()


@pytest.mark.asyncio
async def test_upload_avatar_preserves_original_error_when_pre_lock_cleanup_fails() -> (
    None
):
    uow = _uow(None)
    delete = AsyncMock(side_effect=RuntimeError("storage failure"))

    with (
        patch.object(
            media_service, "save_upload", new=AsyncMock(return_value=AVATAR_URL)
        ),
        patch.object(media_service, "delete_static_file", new=delete),
        captured_log_events(media_service) as events,
    ):
        with pytest.raises(EntityNotFound):
            await UserMediaService(uow).upload_avatar(OWNER_ID, _upload())

    delete.assert_awaited_once_with(AVATAR_URL, owner_id=OWNER_ID, media_kind="avatar")
    assert events == [
        {"event": "profile_media_failure_cleanup_failed", "log_level": "warning"}
    ]


@pytest.mark.asyncio
async def test_upload_avatar_rejects_inactive_anonymized_user_and_deletes_upload() -> (
    None
):
    erased_user = SimpleNamespace(
        id=OWNER_ID,
        is_active=False,
        profile=SimpleNamespace(avatar_url=None),
    )
    uow = _uow(erased_user)
    events: list[str] = []

    async def record_rollback() -> None:
        events.append("rollback")

    async def record_delete(*_args: object, **_kwargs: object) -> None:
        events.append("delete_static_file")

    uow.rollback = AsyncMock(side_effect=record_rollback)
    delete = AsyncMock(side_effect=record_delete)

    with (
        patch.object(
            media_service, "save_upload", new=AsyncMock(return_value=AVATAR_URL)
        ),
        patch.object(media_service, "delete_static_file", new=delete),
    ):
        with pytest.raises(EntityNotFound):
            await UserMediaService(uow).upload_avatar(OWNER_ID, _upload())

    assert events == ["rollback", "delete_static_file"]
    delete.assert_awaited_once_with(AVATAR_URL, owner_id=OWNER_ID, media_kind="avatar")
    uow.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_upload_avatar_rolls_back_before_deleting_uncommitted_upload_on_lock_error() -> (
    None
):
    uow = _uow(None)
    events: list[str] = []
    uow.users.get_orm_for_update_with_relations.side_effect = SQLAlchemyError(
        "deadlock"
    )

    async def record_rollback() -> None:
        events.append("rollback")

    async def record_delete(*_args: object, **_kwargs: object) -> None:
        events.append("delete_static_file")

    uow.rollback = AsyncMock(side_effect=record_rollback)
    delete = AsyncMock(side_effect=record_delete)

    with (
        patch.object(
            media_service, "save_upload", new=AsyncMock(return_value=AVATAR_URL)
        ),
        patch.object(media_service, "delete_static_file", new=delete),
    ):
        with pytest.raises(SQLAlchemyError):
            await UserMediaService(uow).upload_avatar(OWNER_ID, _upload())

    assert events == ["rollback", "delete_static_file"]
    delete.assert_awaited_once_with(AVATAR_URL, owner_id=OWNER_ID, media_kind="avatar")


@pytest.mark.asyncio
async def test_upload_avatar_logs_and_still_deletes_upload_when_pre_lock_rollback_fails() -> (
    None
):
    uow = _uow(None)
    uow.rollback.side_effect = RuntimeError("rollback boom")
    delete = AsyncMock()

    with (
        patch.object(
            media_service, "save_upload", new=AsyncMock(return_value=AVATAR_URL)
        ),
        patch.object(media_service, "delete_static_file", new=delete),
        captured_log_events(media_service) as events,
    ):
        with pytest.raises(EntityNotFound):
            await UserMediaService(uow).upload_avatar(OWNER_ID, _upload())

    delete.assert_awaited_once_with(AVATAR_URL, owner_id=OWNER_ID, media_kind="avatar")
    assert {"event": "profile_media_rollback_failed", "log_level": "warning"} in events


@pytest.mark.asyncio
async def test_commit_avatar_change_cancelling_commit_rolls_back_cleans_up_and_reraises() -> (
    None
):
    db_user = SimpleNamespace(id=OWNER_ID, profile=None)
    repo = _FakeRepo(user=db_user)
    uow = _FakeUoW(repo, commit_raiser=_cancel_commit)
    service = UserMediaService(uow)
    cleanup_mock = AsyncMock()

    with (
        patch.object(media_service, "update_user_attributes"),
        patch.object(service, "_cleanup_unreferenced_media", new=cleanup_mock),
    ):
        with pytest.raises(asyncio.CancelledError):
            await service._commit_avatar_change(
                db_user,
                OWNER_ID,
                new_url=AVATAR_URL,
                old_url=None,
                cleanup_on_failure_url=AVATAR_URL,
            )

    assert uow.rolled_back is True
    cleanup_mock.assert_awaited_once_with(
        AVATAR_URL, owner_id=OWNER_ID, media_kind="avatar"
    )


@pytest.mark.asyncio
async def test_upload_and_delete_avatar_preserve_pending_email(
    db_session: AsyncSession,
    user_factory: Callable[[], Awaitable[models.User]],
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner = await user_factory()
    owner_id = owner.id
    pending_email = f"pending-{owner_id.hex[:8]}@example.com"
    db_session.add(
        models.EmailChangeToken(
            user_id=owner_id,
            new_email=pending_email,
            token_hash=secrets.token_hex(32),
            expires_at=datetime.now(UTC) + timedelta(hours=1),
            used=False,
        )
    )
    await db_session.commit()
    monkeypatch.setattr(
        file_utils,
        "_get_storage_backend",
        lambda: StaticFSStorage(tmp_path, base_url="/static"),
    )
    (tmp_path / "avatars").mkdir()

    async def store(_file, subdir: str, prefix: str, *, locale=None) -> str:
        name = f"{prefix}_{'a' * 32}.png"
        (tmp_path / subdir / name).write_bytes(b"profile media")
        return f"/static/{subdir}/{name}"

    monkeypatch.setattr(media_service, "save_upload", store)
    service = UserMediaService(uow_from_session(db_session))
    actor = SimpleNamespace(id=owner_id)

    uploaded = await service.upload_avatar(actor, _make_upload())
    assert (
        uploaded.avatar_url == f"/static/avatars/user_{owner_id}_avatar_{'a' * 32}.png"
    )
    assert uploaded.pending_email == pending_email

    deleted = await service.delete_avatar(actor)
    assert deleted.avatar_url is None
    assert deleted.pending_email == pending_email


@pytest.mark.asyncio
async def test_upload_avatar_cleans_up_when_pre_lock_lookup_is_cancelled() -> None:
    user = SimpleNamespace(id=OWNER_ID, profile=SimpleNamespace(avatar_url=None))
    uow = _uow(user)
    uow.users.get_orm_for_update_with_relations.side_effect = asyncio.CancelledError(
        "cancelled"
    )
    delete = AsyncMock()

    with (
        patch.object(
            media_service, "save_upload", new=AsyncMock(return_value=AVATAR_URL)
        ),
        patch.object(media_service, "delete_static_file", new=delete),
    ):
        with pytest.raises(asyncio.CancelledError):
            await UserMediaService(uow).upload_avatar(user.id, _upload())

    uow.rollback.assert_awaited_once()
    delete.assert_awaited_once_with(AVATAR_URL, owner_id=user.id, media_kind="avatar")
