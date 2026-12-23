from datetime import UTC, datetime
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest

import app.models as models
from app.schemas import schemas
from app.schemas.dtos.news import NewsDTO, NewsListingDTO
from app.services.news_service import NewsService
from app.services.vector_service import SemanticSearchUnavailableError


@pytest.fixture
def mock_repo():
    repo = AsyncMock()
    repo.db = AsyncMock()
    repo.db.commit = AsyncMock()
    repo.db.refresh = AsyncMock()
    # Mock return values for methods to avoid awaiting None
    repo.list_news.return_value = []
    return repo


@pytest.fixture
def mock_vector_service():
    vs = AsyncMock()
    vs.get_embedding.return_value = [0.1, 0.2]
    return vs


@pytest.fixture
def mock_uow(mock_repo):
    uow = AsyncMock()
    uow.news = mock_repo
    uow.session = mock_repo.db
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=None)
    uow.commit = AsyncMock()
    uow.flush = AsyncMock()
    uow.rollback = AsyncMock()
    return uow


@pytest.fixture
def news_service(mock_uow, mock_vector_service):
    return NewsService(uow=mock_uow, vector_service=mock_vector_service)


@pytest.mark.asyncio
async def test_list_news(news_service, mock_uow, mock_repo, mock_vector_service):
    # Test with search to trigger vector service
    search_query = "something"

    mock_repo.list_news.return_value = [
        NewsListingDTO(
            news=NewsDTO(
                id=uuid4(),
                title="News",
                content="Content",
                created_at=datetime.now(UTC),
                author_id=uuid4(),
                title_en=None,
                content_en=None,
                image_url=None,
            ),
            likes_count=5,
            comments_count=2,
            is_liked=True,
        )
    ]

    await news_service.list_news(search=search_query)

    mock_vector_service.get_embedding.assert_awaited_once_with(search_query)
    mock_repo.list_news.assert_awaited_once()
    kwargs = mock_repo.list_news.call_args.kwargs
    assert kwargs["search_query"] == search_query
    assert kwargs["query_embedding"] == [0.1, 0.2]


@pytest.mark.asyncio
async def test_list_news_keeps_text_search_when_semantic_search_is_unavailable(
    news_service, mock_repo, mock_vector_service
):
    mock_vector_service.get_embedding.side_effect = SemanticSearchUnavailableError(
        "provider detail must not escape the text-search path"
    )

    await news_service.list_news(search="campus policy")

    kwargs = mock_repo.list_news.await_args.kwargs
    assert kwargs["search_query"] == "campus policy"
    assert kwargs["query_embedding"] is None


@pytest.mark.asyncio
async def test_create_news(news_service, mock_uow, mock_repo):
    data = schemas.NewsCreate(title="News", content="Content")

    start_event_id = 1
    mock_news = MagicMock(spec=models.News)
    mock_news.id = start_event_id
    mock_news.title = "News"
    mock_repo.create.return_value = mock_news

    result = await news_service.create_news(data)

    mock_repo.create.assert_awaited_once()
    mock_uow.commit.assert_awaited_once()
    assert result == mock_news


@pytest.mark.asyncio
async def test_create_news_forwards_locale_to_repository(
    news_service, mock_uow, mock_repo
):
    data = schemas.NewsCreate(title="Localized news", content="Content")
    record = MagicMock(spec=models.News)
    mock_repo.create.return_value = record

    result = await news_service.create_news(data, locale="en")

    assert result is record
    mock_repo.create.assert_awaited_once_with(data.model_dump(), locale="en")
    mock_uow.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_toggle_like(news_service, mock_uow, mock_repo):
    news_id = 1
    user_id = 2
    mock_repo.toggle_like.return_value = True

    result = await news_service.toggle_like(news_id, user_id)

    mock_repo.toggle_like.assert_awaited_once_with(news_id, user_id)
    mock_uow.commit.assert_awaited_once()
    assert result is True


# --------------------------------------------------------------------------- #
# get_news / get_news_item — interaction enrichment    #
# --------------------------------------------------------------------------- #


@pytest.mark.asyncio
async def test_get_news_enriches_with_interactions(news_service, mock_repo):
    news_id, user_id = uuid4(), uuid4()
    news_obj = MagicMock()
    mock_repo.get_with_interactions.return_value = (5, True)
    mock_repo.get.return_value = news_obj

    result = await news_service.get_news(news_id, user_id)

    assert result is news_obj
    assert result.likes_count == 5
    assert result.is_liked is True


@pytest.mark.asyncio
async def test_get_news_item_passthrough(news_service, mock_repo):
    sentinel = MagicMock()
    mock_repo.get.return_value = sentinel
    assert await news_service.get_news_item(uuid4()) is sentinel


# --------------------------------------------------------------------------- #
# update_news / delete_news — not-found guards + post-commit file cleanup      #
# --------------------------------------------------------------------------- #


@pytest.mark.asyncio
async def test_update_news_missing_raises(news_service, mock_repo):
    mock_repo.get_orm_for_update.return_value = None
    with pytest.raises(ValueError, match="news_not_found"):
        await news_service.update_news(uuid4(), schemas.NewsUpdate(title="x"))


@pytest.mark.asyncio
async def test_update_news_retains_legacy_image_on_change(
    news_service, mock_uow, mock_repo
):
    existing = MagicMock()
    existing.image_url = "/static/news_images/shared-banner.png"
    mock_repo.get_orm_for_update.return_value = existing

    with pytest.raises(PermissionError, match="news_image_not_owned"):
        await news_service.update_news(
            uuid4(), schemas.NewsUpdate(image_url="https://foreign.example/image.jpg")
        )

    mock_repo.update.assert_not_awaited()
    mock_uow.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_delete_news_missing_returns_false(news_service, mock_repo):
    mock_repo.get.return_value = None
    assert await news_service.delete_news(uuid4()) is False


@pytest.mark.asyncio
async def test_delete_news_retains_legacy_image(news_service, mock_uow, mock_repo):
    existing = MagicMock()
    existing.image_url = "/static/news_images/shared-banner.png"
    mock_repo.get.return_value = existing

    with patch("app.utils.files.delete_static_file", new=AsyncMock()) as del_file:
        assert await news_service.delete_news(uuid4()) is True

    mock_uow.commit.assert_awaited_once()
    del_file.assert_not_awaited()


# --------------------------------------------------------------------------- #
# comments — create + update/delete permission + not-found branches            #
# --------------------------------------------------------------------------- #


def _comment_dto(user_id):
    from app.schemas.dtos.news import NewsCommentDTO

    return NewsCommentDTO(
        id=uuid4(),
        news_id=uuid4(),
        user_id=user_id,
        content="hi",
        created_at=datetime.now(UTC),
    )


@pytest.mark.asyncio
async def test_create_comment_returns_dto_and_commits(
    news_service, mock_uow, mock_repo
):
    uid = uuid4()
    mock_repo.create_comment.return_value = _comment_dto(uid)
    news_id = uuid4()
    out = await news_service.create_comment(news_id, uid, "hi", locale="en")
    assert out.user_id == uid
    mock_repo.create_comment.assert_awaited_once_with(news_id, uid, "hi", locale="en")
    mock_uow.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_update_comment_not_found_and_forbidden(
    news_service, mock_uow, mock_repo
):
    mock_repo.get_comment.return_value = None
    with pytest.raises(LookupError, match="comment_not_found"):
        await news_service.update_comment(uuid4(), uuid4(), "x")

    mock_repo.get_comment.return_value = MagicMock(user_id=uuid4())
    with pytest.raises(PermissionError, match="forbidden"):
        await news_service.update_comment(uuid4(), uuid4(), "x")
    mock_uow.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_update_comment_owner_succeeds_and_commits(
    news_service, mock_uow, mock_repo
):
    owner = uuid4()
    mock_repo.get_comment.return_value = MagicMock(user_id=owner)
    mock_repo.update_comment.return_value = _comment_dto(owner)
    out = await news_service.update_comment(uuid4(), owner, "edited")
    assert out.user_id == owner
    mock_uow.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_delete_comment_permissions(news_service, mock_uow, mock_repo):
    mock_repo.get_comment.return_value = None
    with pytest.raises(LookupError):
        await news_service.delete_comment(uuid4(), uuid4())

    mock_repo.get_comment.return_value = MagicMock(user_id=uuid4())
    with pytest.raises(PermissionError):
        await news_service.delete_comment(uuid4(), uuid4(), is_admin=False)
    # A caller that says nothing about the role is not treated as an admin.
    with pytest.raises(PermissionError):
        await news_service.delete_comment(uuid4(), uuid4())
    mock_repo.delete_comment.assert_not_awaited()

    # Admin override deletes even when not the author.
    mock_repo.get_comment.return_value = MagicMock(user_id=uuid4())
    await news_service.delete_comment(uuid4(), uuid4(), is_admin=True)
    mock_uow.commit.assert_awaited()


@pytest.mark.asyncio
async def test_get_interactions_passthrough(news_service, mock_repo):
    sentinel = MagicMock()
    mock_repo.get_interactions.return_value = sentinel
    out = await news_service.get_interactions(uuid4(), uuid4())
    assert out is sentinel


@pytest.mark.asyncio
async def test_list_news_holds_twenty_items_unless_told_otherwise(
    news_service, mock_repo
):
    stored = [
        NewsListingDTO(
            news=NewsDTO(
                id=uuid4(),
                title=f"News {number}",
                content="Content",
                created_at=datetime(2026, 5, 1, tzinfo=UTC),
                author_id=uuid4(),
                title_en=None,
                content_en=None,
                image_url=None,
            ),
            likes_count=0,
            comments_count=0,
            is_liked=False,
        )
        for number in range(25)
    ]
    mock_repo.list_news.side_effect = lambda **query: stored[: query["limit"]]

    page = await news_service.list_news()

    assert [item.title for item in page.items] == [f"News {n}" for n in range(20)]
    assert page.has_more is True


@pytest.mark.asyncio
async def test_get_news_shows_the_like_state_of_the_viewer(news_service, mock_repo):
    news_id, viewer_id = uuid4(), uuid4()
    mock_repo.get_with_interactions.side_effect = lambda asked_news, asked_user: (
        (9, True) if (asked_news, asked_user) == (news_id, viewer_id) else (9, False)
    )
    mock_repo.get.return_value = MagicMock()

    result = await news_service.get_news(news_id, viewer_id)

    assert (result.likes_count, result.is_liked) == (9, True)


@pytest.mark.asyncio
async def test_deleted_news_leaves_the_search_index(
    news_service, mock_repo, monkeypatch
):
    from app.services import search_indexer

    news_id, other_id = uuid4(), uuid4()
    indexed = {
        (search_indexer.NEWS_INDEX, news_id),
        (search_indexer.NEWS_INDEX, other_id),
    }

    async def remove_document(index_name, document_id):
        indexed.discard((index_name, document_id))

    monkeypatch.setattr(search_indexer, "remove_document", remove_document)

    assert await news_service.delete_news(news_id) is True
    assert indexed == {(search_indexer.NEWS_INDEX, other_id)}


def test_serialize_news_keeps_counts_and_picks_the_requested_language(news_service):
    record = schemas.NewsOut(
        id=uuid4(),
        title="Заголовок",
        content="Текст",
        title_en="Title",
        content_en="Body",
        image_url=None,
        created_at=datetime(2026, 5, 1, tzinfo=UTC),
        likes_count=6,
        comments_count=7,
        is_liked=True,
    )

    english = news_service.serialize_news(record, "en")
    russian = news_service.serialize_news(record, "ru")

    assert (english.title, english.content) == ("Title", "Body")
    assert (russian.title, russian.content) == ("Заголовок", "Текст")
    assert (english.likes_count, english.comments_count, english.is_liked) == (
        6,
        7,
        True,
    )
