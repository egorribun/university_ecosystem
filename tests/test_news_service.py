import uuid
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest

import app.models as models
import app.services.news_media as news_media
import app.services.search_indexer as search_indexer
from app.schemas import schemas
from app.schemas.dtos.news import NewsCommentDTO, NewsDTO, NewsListingDTO
from app.services.news_service import NewsImageOwnershipError, NewsService
from app.services.storage import StaticFSStorage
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
    # Only the asked item and viewer have the like, so swapped arguments show.
    mock_repo.get_with_interactions.side_effect = lambda asked_news, asked_user: (
        (5, True) if (asked_news, asked_user) == (news_id, user_id) else (0, False)
    )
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


def _canonical_news_url(suffix: str = "a") -> str:
    return f"/static/news_images/news_{suffix * 32}.jpg"


def _make_dto(
    *,
    news_id: uuid.UUID | None = None,
    title: str = "Русский заголовок",
    content: str = "Русский текст",
    title_en: str | None = "English title",
    content_en: str | None = "English content",
    likes_count: int = 3,
    is_liked: bool = True,
) -> NewsDTO:
    return NewsDTO(
        id=news_id or uuid.uuid4(),
        title=title,
        content=content,
        author_id=uuid.uuid4(),
        title_en=title_en,
        content_en=content_en,
        image_url=None,
        created_at=datetime(2026, 5, 1, 10, 0, tzinfo=UTC),
        likes_count=likes_count,
        is_liked=is_liked,
    )


class _RecordingNewsRepo:
    def __init__(self) -> None:
        self.list_calls: list[dict[str, object]] = []
        self.list_result: list[NewsListingDTO] = []
        self.create_result: NewsDTO = _make_dto()
        self.claim_result: bool = True
        self.replace_result: bool = True
        self.get_result: NewsDTO | None = None
        self.get_calls: list[uuid.UUID] = []
        self.interactions_calls: list[tuple[uuid.UUID, uuid.UUID | None]] = []
        self.interactions_return: tuple[int, bool] = (0, False)
        self.orm_for_update: SimpleNamespace | None = None
        self.update_result: NewsDTO = _make_dto()
        self.comment_obj: SimpleNamespace | None = None
        self.comment_dto: NewsCommentDTO | None = None
        self.get_interactions_calls: list[dict[str, object]] = []
        self.deleted_ids: list[uuid.UUID] = []
        self.deleted_comments: list[SimpleNamespace] = []

    async def list_news(
        self,
        *,
        limit: int,
        cursor: object,
        current_user_id: uuid.UUID | None,
        search_query: str | None,
        query_embedding: object,
    ) -> list[NewsListingDTO]:
        self.list_calls.append(
            {
                "limit": limit,
                "cursor": cursor,
                "current_user_id": current_user_id,
                "search_query": search_query,
                "query_embedding": query_embedding,
            }
        )
        return list(self.list_result)

    async def create(
        self, values: dict[str, object], *, locale: str | None = None
    ) -> NewsDTO:
        del values, locale
        return self.create_result

    async def claim_news_media_asset(
        self,
        storage_url: str,
        *,
        owner_user_id: uuid.UUID,
        news_id: uuid.UUID,
    ) -> bool:
        del storage_url, owner_user_id, news_id
        return self.claim_result

    async def get_with_interactions(
        self, news_id: uuid.UUID, user_id: uuid.UUID | None
    ) -> tuple[int, bool]:
        self.interactions_calls.append((news_id, user_id))
        return self.interactions_return

    async def get(self, news_id: uuid.UUID) -> NewsDTO | None:
        self.get_calls.append(news_id)
        return self.get_result

    async def get_orm_for_update(self, news_id: uuid.UUID) -> SimpleNamespace | None:
        del news_id
        return self.orm_for_update

    async def replace_news_media_asset(
        self,
        requested_image_url: str | None,
        *,
        owner_user_id: uuid.UUID | None,
        news_id: uuid.UUID,
    ) -> bool:
        del requested_image_url, owner_user_id, news_id
        return self.replace_result

    async def update(self, news_id: uuid.UUID, updates: dict[str, object]) -> NewsDTO:
        del news_id, updates
        return self.update_result

    async def delete(self, news_id: uuid.UUID) -> None:
        self.deleted_ids.append(news_id)

    async def get_comment(self, comment_id: uuid.UUID) -> SimpleNamespace | None:
        del comment_id
        return self.comment_obj

    async def delete_comment(self, comment: SimpleNamespace) -> None:
        self.deleted_comments.append(comment)

    async def get_interactions(
        self,
        news_id: uuid.UUID,
        user_id: uuid.UUID | None,
        *,
        limit: int,
        offset: int,
        cursor: object,
    ) -> dict[str, object]:
        self.get_interactions_calls.append(
            {
                "news_id": news_id,
                "user_id": user_id,
                "limit": limit,
                "offset": offset,
                "cursor": cursor,
            }
        )
        return {"ok": True}


class _RecordingUoW:
    def __init__(self, repo: _RecordingNewsRepo) -> None:
        self.news = repo
        self.commits = 0

    async def __aenter__(self) -> _RecordingUoW:
        return self

    async def __aexit__(self, *_exc: object) -> None:
        return None

    async def commit(self) -> None:
        self.commits += 1


class _StubVectorService:
    async def get_embedding(self, text: str) -> list[float]:
        raise AssertionError(f"unexpected embedding call for {text!r}")


def _make_service() -> tuple[NewsService, _RecordingUoW, _RecordingNewsRepo]:
    repo = _RecordingNewsRepo()
    uow = _RecordingUoW(repo)
    return NewsService(uow, _StubVectorService()), uow, repo


@pytest.fixture
def static_storage(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    backend = StaticFSStorage(base_dir=tmp_path, base_url="/static")
    monkeypatch.setattr(news_media, "_get_storage_backend", lambda: backend)


@pytest.mark.asyncio
async def test_list_news_defaults_forward_limit_locale_user_and_none_embedding() -> (
    None
):
    service, _uow, repo = _make_service()
    user_id = uuid.uuid4()
    repo.list_result = [
        NewsListingDTO(
            news=_make_dto(title="Русский", title_en="English"),
            likes_count=1,
            comments_count=2,
            is_liked=False,
        )
    ]

    page = await service.list_news(current_user_id=user_id)

    assert repo.list_calls == [
        {
            "limit": 21,
            "cursor": None,
            "current_user_id": user_id,
            "search_query": None,
            "query_embedding": None,
        }
    ]
    assert page.items[0].title == "Русский"
    assert page.has_more is False
    assert page.next_cursor is None


@pytest.mark.asyncio
async def test_register_uploaded_image_rejects_noncanonical_url_with_exact_error(
    static_storage: None,
) -> None:
    service, uow, _repo = _make_service()
    with pytest.raises(NewsImageOwnershipError) as exc_info:
        await service.register_uploaded_image(
            "/static/news_images/legacy.jpg", owner_user_id=uuid.uuid4()
        )
    assert str(exc_info.value) == "news_image_not_owned"
    assert uow.commits == 0


@pytest.mark.asyncio
async def test_create_news_rejects_unowned_or_unclaimed_image_with_exact_error(
    static_storage: None,
) -> None:
    service, uow, repo = _make_service()
    image_url = _canonical_news_url("a")

    with pytest.raises(NewsImageOwnershipError) as missing_owner:
        await service.create_news(
            schemas.NewsCreate(title="T", content="C", image_url=image_url),
            owner_user_id=None,
        )
    assert str(missing_owner.value) == "news_image_not_owned"

    repo.claim_result = False
    with pytest.raises(NewsImageOwnershipError) as unclaimed:
        await service.create_news(
            schemas.NewsCreate(title="T", content="C", image_url=image_url),
            owner_user_id=uuid.uuid4(),
        )
    assert str(unclaimed.value) == "news_image_not_owned"
    assert uow.commits == 0


@pytest.mark.asyncio
async def test_get_news_forwards_news_and_user_ids_to_repository() -> None:
    service, _uow, repo = _make_service()
    news_id = uuid.uuid4()
    user_id = uuid.uuid4()
    dto = _make_dto(news_id=news_id, likes_count=0, is_liked=False)
    repo.get_result = dto
    repo.interactions_return = (9, True)

    result = await service.get_news(news_id, user_id)

    assert repo.interactions_calls == [(news_id, user_id)]
    assert repo.get_calls == [news_id]
    assert result is not None
    assert result.likes_count == 9
    assert result.is_liked is True


@pytest.mark.asyncio
async def test_update_news_exact_errors_and_ownership_checks(
    static_storage: None,
) -> None:
    service, uow, repo = _make_service()
    news_id = uuid.uuid4()

    repo.orm_for_update = None
    with pytest.raises(ValueError) as missing:
        await service.update_news(news_id, schemas.NewsUpdate(title="Updated"))
    assert str(missing.value) == "news_not_found"

    repo.orm_for_update = SimpleNamespace(image_url="/static/news_images/old.png")
    canonical = _canonical_news_url("b")

    with pytest.raises(NewsImageOwnershipError) as no_owner:
        await service.update_news(
            news_id, schemas.NewsUpdate(image_url=canonical), owner_user_id=None
        )
    assert str(no_owner.value) == "news_image_not_owned"

    with pytest.raises(NewsImageOwnershipError) as bad_url:
        await service.update_news(
            news_id,
            schemas.NewsUpdate(image_url="https://foreign.example/pic.jpg"),
            owner_user_id=uuid.uuid4(),
        )
    assert str(bad_url.value) == "news_image_not_owned"

    repo.replace_result = False
    with pytest.raises(NewsImageOwnershipError) as unclaimed:
        await service.update_news(
            news_id,
            schemas.NewsUpdate(image_url=canonical),
            owner_user_id=uuid.uuid4(),
        )
    assert str(unclaimed.value) == "news_image_not_owned"
    assert uow.commits == 0


@pytest.mark.asyncio
async def test_delete_news_removes_exact_news_id_from_search_index(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service, uow, repo = _make_service()
    news_id = uuid.uuid4()
    repo.get_result = _make_dto(news_id=news_id)
    removed: list[tuple[str, uuid.UUID]] = []

    async def _record_remove(index: str, doc_id: uuid.UUID) -> None:
        removed.append((index, doc_id))

    monkeypatch.setattr(search_indexer, "remove_document", _record_remove)

    assert await service.delete_news(news_id) is True
    assert repo.get_calls == [news_id]
    assert repo.deleted_ids == [news_id]
    assert uow.commits == 1
    assert removed == [(search_indexer.NEWS_INDEX, news_id)]


@pytest.mark.asyncio
async def test_comment_errors_have_exact_messages_and_default_non_admin() -> None:
    service, uow, repo = _make_service()
    owner_id = uuid.uuid4()
    other_id = uuid.uuid4()
    comment_id = uuid.uuid4()

    repo.comment_obj = None
    with pytest.raises(LookupError) as upd_missing:
        await service.update_comment(comment_id, owner_id, "edited")
    assert str(upd_missing.value) == "comment_not_found"

    with pytest.raises(LookupError) as del_missing:
        await service.delete_comment(comment_id, owner_id)
    assert str(del_missing.value) == "comment_not_found"

    repo.comment_obj = SimpleNamespace(user_id=owner_id)
    with pytest.raises(PermissionError) as upd_forbidden:
        await service.update_comment(comment_id, other_id, "edited")
    assert str(upd_forbidden.value) == "forbidden"

    with pytest.raises(PermissionError) as del_forbidden:
        await service.delete_comment(comment_id, other_id)
    assert str(del_forbidden.value) == "forbidden"
    assert repo.deleted_comments == []
    assert uow.commits == 0


@pytest.mark.asyncio
async def test_get_interactions_forwards_default_pagination() -> None:
    service, _uow, repo = _make_service()
    news_id = uuid.uuid4()

    result = await service.get_interactions(news_id)

    assert result == {"ok": True}
    assert repo.get_interactions_calls == [
        {
            "news_id": news_id,
            "user_id": None,
            "limit": 50,
            "offset": 0,
            "cursor": None,
        }
    ]


def _listing_at(day: int, *, ranked: bool = False) -> NewsListingDTO:
    created_at = datetime(2026, 5, day, 10, 0, tzinfo=UTC)
    return NewsListingDTO(
        news=_make_dto().model_copy(update={"created_at": created_at}),
        likes_count=0,
        comments_count=0,
        is_liked=False,
        ranked=ranked,
        distance=0.25 if ranked else None,
    )


@pytest.mark.asyncio
async def test_list_news_offers_a_next_page_only_when_an_item_is_left_over() -> None:
    service, _uow, repo = _make_service()

    repo.list_result = [_listing_at(3), _listing_at(2)]
    full_page = await service.list_news(limit=2)

    assert full_page.has_more is False
    assert full_page.next_cursor is None

    repo.list_result = [_listing_at(3), _listing_at(2), _listing_at(1)]
    page = await service.list_news(limit=2)

    assert page.has_more is True
    shown = repo.list_result[:2]
    assert [item.id for item in page.items] == [row.news.id for row in shown]
    await service.list_news(limit=2, cursor=page.next_cursor)
    assert repo.list_calls[-1]["cursor"] == (
        shown[-1].news.created_at,
        str(shown[-1].news.id),
    )


@pytest.mark.asyncio
async def test_list_news_continues_a_ranked_search_from_the_last_item() -> None:
    service, _uow, repo = _make_service()
    repo.list_result = [_listing_at(2, ranked=True), _listing_at(1, ranked=True)]

    page = await service.list_news(limit=1)
    await service.list_news(limit=1, cursor=page.next_cursor)

    first = repo.list_result[0]
    assert repo.list_calls[-1]["cursor"] == (
        first.news.created_at,
        str(first.news.id),
        0.25,
    )


@pytest.mark.asyncio
async def test_get_interactions_forwards_the_requested_page() -> None:
    service, _uow, repo = _make_service()
    news_id, user_id = uuid.uuid4(), uuid.uuid4()
    cursor = (datetime(2026, 5, 1, 10, 0, tzinfo=UTC), uuid.uuid4())

    await service.get_interactions(news_id, user_id, limit=7, offset=3, cursor=cursor)

    assert repo.get_interactions_calls == [
        {
            "news_id": news_id,
            "user_id": user_id,
            "limit": 7,
            "offset": 3,
            "cursor": cursor,
        }
    ]


def test_serialize_news_localizes_fields_fallbacks_and_counts() -> None:
    service, _uow, _repo = _make_service()

    localized_ru = service.serialize_news(_make_dto(), "ru")
    assert localized_ru.title == "Русский заголовок"
    assert localized_ru.content == "Русский текст"
    assert localized_ru.likes_count == 3
    assert localized_ru.comments_count == 0
    assert localized_ru.is_liked is True

    localized_en = service.serialize_news(_make_dto(), "  EN ")
    assert localized_en.title == "English title"
    assert localized_en.content == "English content"

    whitespace_record = SimpleNamespace(
        id=uuid.uuid4(),
        title="   ",
        content="  ",
        title_en=None,
        content_en=None,
        image_url=None,
        created_at=datetime(2026, 5, 1, 10, 0, tzinfo=UTC),
    )
    ws_out = service.serialize_news(whitespace_record, "ru")
    assert ws_out.title == ""
    assert ws_out.content == ""
    assert ws_out.likes_count == 0
    assert ws_out.comments_count == 0
    assert ws_out.is_liked is False

    empty_out = service.serialize_news(
        _make_dto(title="", content="", title_en=None, content_en=None), "ru"
    )
    assert empty_out.title == ""
    assert empty_out.content == ""

    existing_out = schemas.NewsOut(
        id=uuid.uuid4(),
        title="Заголовок",
        content="Текст",
        title_en="Title",
        content_en="Body",
        image_url=None,
        created_at=datetime(2026, 5, 1, 10, 0, tzinfo=UTC),
        likes_count=6,
        comments_count=7,
        is_liked=True,
    )
    reserialized = service.serialize_news(existing_out, "en")
    assert reserialized.title == "Title"
    assert reserialized.content == "Body"
    assert reserialized.likes_count == 6
    assert reserialized.comments_count == 7
    assert reserialized.is_liked is True


def test_serialize_news_listing_turns_blank_text_into_empty_fields() -> None:
    service, _uow, _repo = _make_service()

    whitespace_listing = NewsListingDTO(
        news=_make_dto(title="   ", content="  ", title_en=None, content_en=None),
        likes_count=4,
        comments_count=5,
        is_liked=True,
    )
    ws_out = service.serialize_news_listing(whitespace_listing, "ru")
    assert ws_out.title == ""
    assert ws_out.content == ""
    assert ws_out.likes_count == 4
    assert ws_out.comments_count == 5
    assert ws_out.is_liked is True

    empty_listing = NewsListingDTO(
        news=_make_dto(title="", content="", title_en=None, content_en=None),
        likes_count=0,
        comments_count=0,
        is_liked=False,
    )
    empty_out = service.serialize_news_listing(empty_listing, "en")
    assert empty_out.title == ""
    assert empty_out.content == ""
