from __future__ import annotations

import uuid
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from sqlalchemy import literal
from sqlalchemy.dialects import postgresql, sqlite

from app.models.news import News
from app.repositories.news_repository import (
    NewsRepository,
    build_news_cache_key,
    get_news_repository,
)


def _news_item(news_id: uuid.UUID) -> MagicMock:
    item = MagicMock()
    item.id = news_id
    item.title = "News"
    item.content = "Content"
    item.created_at = datetime.now(UTC)
    item.author_id = None
    item.title_en = None
    item.content_en = None
    item.image_url = None
    return item


def _repo() -> tuple[NewsRepository, AsyncMock]:
    db = AsyncMock()
    db.add = MagicMock()
    return NewsRepository(db), db


@pytest.mark.asyncio
async def test_properties_and_list_news_current_user_like():
    repo, db = _repo()
    assert repo.model.__name__ == "News"
    assert repo.dto_class.__name__ == "NewsDTO"

    news_id = uuid.uuid4()
    item = _news_item(news_id)
    news_result = MagicMock()
    news_result.scalars.return_value.all.return_value = [item]
    likes_result = MagicMock()
    likes_result.all.return_value = []
    comments_result = MagicMock()
    comments_result.all.return_value = []
    liked_result = MagicMock()
    liked_result.all.return_value = [(news_id,)]
    db.execute.side_effect = [news_result, likes_result, comments_result, liked_result]

    result = await repo.list_news(current_user_id=uuid.uuid4())
    assert result[0].is_liked is True


@pytest.mark.asyncio
async def test_list_news_cursor_text_vector_and_empty_paths(monkeypatch):
    repo, db = _repo()
    empty = MagicMock()
    empty.scalars.return_value.all.return_value = []
    db.execute.return_value = empty
    cursor = (datetime.now(UTC), str(uuid.uuid4()))

    assert await repo.list_news(cursor=cursor) == []
    assert await repo.list_news(search_query="title") == []

    monkeypatch.setattr(
        "app.repositories.news_repository.settings.semantic_search_enabled", True
    )
    with patch.object(
        News,
        "embedding",
        SimpleNamespace(cosine_distance=lambda _embedding: literal(0)),
    ):
        assert (
            await repo.list_news(search_query="title", query_embedding=[1.0, 0.0]) == []
        )

    item = _news_item(uuid.uuid4())
    news_result = MagicMock()
    news_result.scalars.return_value.all.return_value = [item]
    likes_result = MagicMock()
    likes_result.all.return_value = []
    comments_result = MagicMock()
    comments_result.all.return_value = []
    db.execute.side_effect = [news_result, likes_result, comments_result]
    result = await repo.list_news()
    assert result[0].is_liked is False


@pytest.mark.asyncio
async def test_toggle_like_adds_and_removes_and_factory_and_cache_key():
    repo, db = _repo()
    db.execute.return_value = SimpleNamespace(rowcount=1)
    assert await repo.toggle_like(uuid.uuid4(), uuid.uuid4()) is True

    db.execute.side_effect = [SimpleNamespace(rowcount=0), MagicMock()]
    assert await repo.toggle_like(uuid.uuid4(), uuid.uuid4()) is False
    assert db.execute.await_count == 3

    assert get_news_repository(db).db is db
    with patch(
        "app.repositories.news_repository.get_current_tenant", return_value=None
    ):
        assert (
            build_news_cache_key(repo, skip=1, limit=2) == "news:published:public:1:2"
        )
    with patch(
        "app.repositories.news_repository.get_current_tenant", return_value="tenant"
    ):
        assert build_news_cache_key(repo) == "news:published:tenant:0:20"


@pytest.mark.asyncio
async def test_get_with_interactions_without_user_and_zero_values():
    repo, db = _repo()
    likes = MagicMock()
    likes.scalar.return_value = 0
    liked = MagicMock()
    liked.scalar.return_value = None
    db.execute.side_effect = [likes, liked]
    assert await repo.get_with_interactions(uuid.uuid4()) == (0, False)


@pytest.mark.asyncio
async def test_comment_crud_methods():
    repo, db = _repo()
    comment_id = uuid.uuid4()
    stored = object()
    db.get.return_value = stored
    assert await repo.get_comment(comment_id) is stored

    created = await repo.create_comment(uuid.uuid4(), uuid.uuid4(), "hello")
    assert created.content == "hello"
    db.add.assert_called_once_with(created)
    # One flush writes the row, the second records its source event.
    assert db.flush.await_count == 2

    updated = await repo.update_comment(created, "updated")
    assert updated.content == "updated"
    assert db.add.call_count == 2
    assert db.flush.await_count == 3
    # ``NewsComment.user`` is ``lazy="noload"`` and no caller reads it.
    db.refresh.assert_not_awaited()
    db.delete.reset_mock()
    await repo.delete_comment(created)
    db.delete.assert_awaited_once_with(created)


@pytest.mark.asyncio
async def test_get_interactions_with_comments_and_user_like():
    repo, db = _repo()
    comment_id = uuid.uuid4()
    user_id = uuid.uuid4()
    created_at = datetime.now(UTC)
    likes = MagicMock()
    likes.scalar.return_value = 4
    comments = MagicMock()
    comments.all.return_value = [(comment_id, "Great", user_id, "Student", created_at)]
    total = MagicMock()
    total.scalar.return_value = 1
    liked = MagicMock()
    liked.scalar.return_value = uuid.uuid4()
    db.execute.side_effect = [likes, comments, total, liked]

    result = await repo.get_interactions(uuid.uuid4(), user_id, limit=10, offset=2)
    assert result.likes_count == 4
    assert result.is_liked is True
    assert result.comments_count == 1
    assert result.comments[0].content == "Great"

    no_user_likes = MagicMock()
    no_user_likes.scalar.return_value = None
    no_user_comments = MagicMock()
    no_user_comments.all.return_value = []
    no_user_total = MagicMock()
    no_user_total.scalar.return_value = None
    db.execute.side_effect = [no_user_likes, no_user_comments, no_user_total]
    no_user = await repo.get_interactions(uuid.uuid4())
    assert no_user.is_liked is False
    assert no_user.comments_count == 0


@pytest.mark.asyncio
async def test_get_analytics_data_with_date_filters():
    repo, db = _repo()
    result = MagicMock()
    result.fetchall.return_value = [(1, "News")]
    result.keys.return_value = ["id", "title"]
    db.execute.return_value = result
    start = datetime(2026, 1, 1, tzinfo=UTC)
    end = datetime(2026, 2, 1, tzinfo=UTC)
    rows, keys = await repo.get_analytics_data(start, end)
    assert rows == [(1, "News")]
    assert keys == ["id", "title"]

    await repo.get_analytics_data(start_date=start)
    await repo.get_analytics_data(end_date=end)


@pytest.mark.asyncio
async def test_claim_news_media_asset_preserves_an_existing_other_news_claim():
    repo, db = _repo()
    owner_id = uuid.uuid4()
    target_news_id = uuid.uuid4()
    asset = SimpleNamespace(
        owner_user_id=owner_id,
        news_id=uuid.uuid4(),
    )
    result = MagicMock()
    result.scalar_one_or_none.return_value = asset
    db.execute.return_value = result

    claimed = await repo.claim_news_media_asset(
        "/static/news_images/news_0123456789abcdef0123456789abcdef.jpg",
        owner_user_id=owner_id,
        news_id=target_news_id,
    )

    assert claimed is False
    assert asset.news_id != target_news_id
    db.flush.assert_not_awaited()


@pytest.mark.asyncio
async def test_replace_news_media_asset_without_owner_keeps_current_association():
    repo, db = _repo()
    repo.release_news_media_asset = AsyncMock()
    news_id = uuid.uuid4()

    replaced = await repo.replace_news_media_asset(
        "/static/news_images/news_0123456789abcdef0123456789abcdef.jpg",
        owner_user_id=None,
        news_id=news_id,
    )

    assert replaced is False
    db.execute.assert_not_awaited()
    repo.release_news_media_asset.assert_not_awaited()
    db.flush.assert_not_awaited()


@pytest.mark.asyncio
async def test_replace_news_media_asset_removal_releases_existing_reference():
    repo, db = _repo()
    news_id = uuid.uuid4()
    current_asset = SimpleNamespace(news_id=news_id)
    result = MagicMock()
    result.scalar_one_or_none.return_value = current_asset
    db.execute.return_value = result

    replaced = await repo.replace_news_media_asset(
        None, owner_user_id=None, news_id=news_id
    )

    assert replaced is True
    assert current_asset.news_id is None
    db.execute.assert_awaited_once()
    db.flush.assert_awaited_once()


@pytest.mark.asyncio
async def test_replace_news_media_asset_removal_without_current_reference_is_idempotent():
    repo, db = _repo()
    result = MagicMock()
    result.scalar_one_or_none.return_value = None
    db.execute.return_value = result

    replaced = await repo.replace_news_media_asset(
        None, owner_user_id=None, news_id=uuid.uuid4()
    )

    assert replaced is True
    db.execute.assert_awaited_once()
    db.flush.assert_not_awaited()


@pytest.mark.asyncio
async def test_toggle_like_sends_one_statement_to_every_dialect():
    repo, db = _repo()
    db.execute.return_value = SimpleNamespace(rowcount=1)

    assert await repo.toggle_like(uuid.uuid4(), uuid.uuid4()) is True
    statement = db.execute.await_args.args[0]
    for dialect in (sqlite.dialect(), postgresql.asyncpg.dialect()):
        sql = str(statement.compile(dialect=dialect))
        assert "ON CONFLICT (user_id, news_id) DO NOTHING" in sql
