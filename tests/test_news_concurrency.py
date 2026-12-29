import asyncio
import inspect
import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import HTTPException
from sqlalchemy.dialects import postgresql
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm.exc import StaleDataError

import app.api.news as news_api
from app.repositories.news_repository import NewsRepository
from app.services.news_service import NewsService
from tests.conftest import call_injected


class _ExecuteResult:
    def __init__(self, rowcount: int) -> None:
        self.rowcount = rowcount


@pytest.mark.asyncio
async def test_toggle_like_concurrency():
    """Verify toggle_like enforces ON CONFLICT DO NOTHING and handles conflicts cleanly."""
    mock_db = AsyncMock()
    mock_db.add = MagicMock()
    repo = NewsRepository(mock_db)
    news_id = uuid.uuid4()
    user_id = uuid.uuid4()

    rows: set[tuple[uuid.UUID, uuid.UUID]] = set()
    insert_rowcounts: list[int] = []
    delete_rowcounts: list[int] = []
    max_rows = 0
    lock = asyncio.Lock()

    async def mock_execute(stmt):
        nonlocal max_rows
        compiled = stmt.compile(dialect=postgresql.dialect())
        sql = " ".join(str(compiled).split()).lower()
        params = compiled.params
        key = (
            next(v for k, v in params.items() if k.startswith("user_id")),
            next(v for k, v in params.items() if k.startswith("news_id")),
        )

        async with lock:
            if getattr(stmt, "is_insert", False):
                has_on_conflict = "on conflict (user_id, news_id) do nothing" in sql
                if key in rows:
                    if not has_on_conflict:
                        raise IntegrityError(
                            sql, params, Exception("duplicate key violation")
                        )
                    insert_rowcounts.append(0)
                    return _ExecuteResult(rowcount=0)
                if not has_on_conflict:
                    raise AssertionError(
                        "toggle_like insert must use ON CONFLICT (user_id, news_id) DO NOTHING"
                    )
                rows.add(key)
                max_rows = max(max_rows, len(rows))
                insert_rowcounts.append(1)
                return _ExecuteResult(rowcount=1)

            if getattr(stmt, "is_delete", False):
                if key in rows:
                    rows.remove(key)
                    delete_rowcounts.append(1)
                    return _ExecuteResult(rowcount=1)
                delete_rowcounts.append(0)
                return _ExecuteResult(rowcount=0)

            raise AssertionError(f"Unexpected statement in toggle_like: {sql}")

    mock_db.execute.side_effect = mock_execute

    results = await asyncio.gather(
        *(repo.toggle_like(news_id, user_id) for _ in range(10))
    )

    created_count = insert_rowcounts.count(1)
    conflict_count = insert_rowcounts.count(0)
    assert created_count + conflict_count == 10
    assert created_count >= 1
    assert conflict_count >= 1
    assert results.count(True) == created_count
    assert results.count(False) == conflict_count
    assert len(delete_rowcounts) == conflict_count
    assert len(rows) == created_count - sum(delete_rowcounts)
    assert len(rows) in {0, 1}
    assert max_rows == 1

    # Confirm deterministic single-creation then conflict-driven removal.
    rows.clear()
    insert_rowcounts.clear()
    delete_rowcounts.clear()
    assert await repo.toggle_like(news_id, user_id) is True
    assert insert_rowcounts == [1]
    assert delete_rowcounts == []
    assert rows == {(user_id, news_id)}

    assert await repo.toggle_like(news_id, user_id) is False
    assert insert_rowcounts == [1, 0]
    assert delete_rowcounts == [1]
    assert rows == set()


def _make_service() -> tuple[NewsService, AsyncMock, AsyncMock]:
    repo = AsyncMock()
    uow = AsyncMock()
    uow.news = repo
    uow.depth = 0

    async def _enter() -> AsyncMock:
        uow.depth += 1
        return uow

    async def _exit(*_exc: object) -> bool:
        uow.depth -= 1
        return False

    async def _rollback() -> None:
        assert uow.depth == 1

    uow.__aenter__ = AsyncMock(side_effect=_enter)
    uow.__aexit__ = AsyncMock(side_effect=_exit)
    uow.commit = AsyncMock()
    uow.rollback = AsyncMock(side_effect=_rollback)
    return NewsService(uow), uow, repo


def _repo_return_in_uow(uow: AsyncMock, value: object) -> AsyncMock:
    async def _call(*_args: object, **_kwargs: object) -> object:
        assert uow.depth == 1
        return value

    return AsyncMock(side_effect=_call)


def _repo_sequence_in_uow(uow: AsyncMock, values: list[object]) -> AsyncMock:
    items = iter(values)

    async def _call(*_args: object, **_kwargs: object) -> object:
        assert uow.depth == 1
        return next(items)

    return AsyncMock(side_effect=_call)


def _integrity_error() -> IntegrityError:
    return IntegrityError("stmt", {}, Exception("foreign key violation"))


def _route_request() -> SimpleNamespace:
    return SimpleNamespace(
        query_params={},
        headers={"Accept-Language": "en"},
        app=SimpleNamespace(state=SimpleNamespace(cache=None)),
        is_disconnected=AsyncMock(return_value=False),
    )


def _route_user(user_id: uuid.UUID) -> SimpleNamespace:
    return SimpleNamespace(
        id=user_id,
        role="student",
        email="student@example.com",
        profile=None,
    )


@pytest.mark.asyncio
async def test_toggle_like_maps_missing_parent_integrity_error_to_lookup_error():
    service, uow, repo = _make_service()
    news_id = uuid.uuid4()
    user_id = uuid.uuid4()
    repo.toggle_like.side_effect = _integrity_error()
    repo.get = _repo_return_in_uow(uow, None)

    with pytest.raises(LookupError):
        await service.toggle_like(news_id, user_id)

    assert uow.depth == 0
    uow.rollback.assert_awaited_once()
    repo.get.assert_awaited_once_with(news_id)


@pytest.mark.asyncio
async def test_toggle_like_reraises_integrity_error_when_news_still_exists():
    service, uow, repo = _make_service()
    news_id = uuid.uuid4()
    user_id = uuid.uuid4()
    error = _integrity_error()
    repo.toggle_like.side_effect = error
    repo.get = _repo_return_in_uow(uow, MagicMock(id=news_id))

    with pytest.raises(IntegrityError) as exc_info:
        await service.toggle_like(news_id, user_id)

    assert exc_info.value is error
    assert uow.depth == 0
    uow.rollback.assert_awaited_once()
    repo.get.assert_awaited_once_with(news_id)


@pytest.mark.asyncio
async def test_create_comment_maps_missing_parent_integrity_error_to_lookup_error():
    service, uow, repo = _make_service()
    news_id = uuid.uuid4()
    user_id = uuid.uuid4()
    repo.create_comment.side_effect = _integrity_error()
    repo.get = _repo_return_in_uow(uow, None)

    with pytest.raises(LookupError):
        await service.create_comment(news_id, user_id, "First comment")

    assert uow.depth == 0
    uow.rollback.assert_awaited_once()
    repo.get.assert_awaited_once_with(news_id)


@pytest.mark.asyncio
async def test_create_comment_reraises_integrity_error_when_news_still_exists():
    service, uow, repo = _make_service()
    news_id = uuid.uuid4()
    user_id = uuid.uuid4()
    error = _integrity_error()
    repo.create_comment.side_effect = error
    repo.get = _repo_return_in_uow(uow, MagicMock(id=news_id))

    with pytest.raises(IntegrityError) as exc_info:
        await service.create_comment(news_id, user_id, "First comment")

    assert exc_info.value is error
    assert uow.depth == 0
    uow.rollback.assert_awaited_once()
    repo.get.assert_awaited_once_with(news_id)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error",
    [StaleDataError("deleted concurrently"), _integrity_error()],
    ids=["stale-data", "integrity-error"],
)
async def test_update_comment_maps_concurrent_delete_to_lookup_error(error):
    service, uow, repo = _make_service()
    comment_id = uuid.uuid4()
    user_id = uuid.uuid4()
    repo.get_comment = _repo_sequence_in_uow(uow, [MagicMock(user_id=user_id), None])
    repo.update_comment.side_effect = error

    with pytest.raises(LookupError):
        await service.update_comment(comment_id, user_id, "Updated comment")

    assert uow.depth == 0
    uow.rollback.assert_awaited_once()
    assert repo.get_comment.await_count == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error",
    [StaleDataError("concurrent write"), _integrity_error()],
    ids=["stale-data", "integrity-error"],
)
async def test_update_comment_reraises_when_comment_still_exists(error):
    service, uow, repo = _make_service()
    comment_id = uuid.uuid4()
    user_id = uuid.uuid4()
    existing = MagicMock(user_id=user_id)
    repo.get_comment = _repo_sequence_in_uow(uow, [existing, existing])
    repo.update_comment.side_effect = error

    with pytest.raises(type(error)) as exc_info:
        await service.update_comment(comment_id, user_id, "Updated comment")

    assert exc_info.value is error
    assert uow.depth == 0
    uow.rollback.assert_awaited_once()
    assert repo.get_comment.await_count == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error",
    [StaleDataError("deleted concurrently"), _integrity_error()],
    ids=["stale-data", "integrity-error"],
)
async def test_delete_comment_maps_concurrent_delete_to_lookup_error(error):
    service, uow, repo = _make_service()
    comment_id = uuid.uuid4()
    user_id = uuid.uuid4()
    repo.get_comment = _repo_sequence_in_uow(uow, [MagicMock(user_id=user_id), None])
    repo.delete_comment.side_effect = error

    with pytest.raises(LookupError):
        await service.delete_comment(comment_id, user_id)

    assert uow.depth == 0
    uow.rollback.assert_awaited_once()
    assert repo.get_comment.await_count == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error",
    [StaleDataError("concurrent write"), _integrity_error()],
    ids=["stale-data", "integrity-error"],
)
async def test_delete_comment_reraises_when_comment_still_exists(error):
    service, uow, repo = _make_service()
    comment_id = uuid.uuid4()
    user_id = uuid.uuid4()
    existing = MagicMock(user_id=user_id)
    repo.get_comment = _repo_sequence_in_uow(uow, [existing, existing])
    repo.delete_comment.side_effect = error

    with pytest.raises(type(error)) as exc_info:
        await service.delete_comment(comment_id, user_id)

    assert exc_info.value is error
    assert uow.depth == 0
    uow.rollback.assert_awaited_once()
    assert repo.get_comment.await_count == 2


@pytest.mark.asyncio
async def test_like_and_comment_routes_map_lookup_error_to_404():
    news_id = uuid.uuid4()
    user_id = uuid.uuid4()
    service = AsyncMock()
    service.get_news_item.return_value = SimpleNamespace(id=news_id)
    service.toggle_like.side_effect = LookupError("news_not_found")
    service.create_comment.side_effect = LookupError("news_not_found")

    with pytest.raises(HTTPException) as like_exc:
        await call_injected(
            inspect.unwrap(news_api.like_news),
            id=news_id,
            request=_route_request(),
            user=_route_user(user_id),
            provides={"NewsService": service},
        )
    assert like_exc.value.status_code == 404

    with pytest.raises(HTTPException) as comment_exc:
        await call_injected(
            inspect.unwrap(news_api.comment_on_news),
            id=news_id,
            request=_route_request(),
            content="Hello",
            user=_route_user(user_id),
            provides={"NewsService": service},
        )
    assert comment_exc.value.status_code == 404
