"""Unified search over the caller's own chats: titles and member names only."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from typing import Any
from unittest.mock import AsyncMock

import pytest
from dishka import Provider, Scope, make_async_container, provide
from httpx import AsyncClient
from sqlalchemy import delete
from sqlalchemy.exc import OperationalError

from app.api import search as search_api
from app.api.deps import get_current_user_from_dishka
from app.main import app
from app.models.chat import Chat, Message, chat_participants
from app.repositories.chat_repository import ChatRepository
from app.services.chat.query_service import ChatQueryService
from app.services.search import SearchService
from app.services.search_listing import SearchListingService
from tests.helpers.log_events import captured_log_events

_BASE = datetime(2026, 12, 1, 9, 0, tzinfo=UTC)


@pytest.fixture
def make_chat(db_session):
    async def _make(
        *members: Any,
        kind: str = "group",
        name: str | None = None,
        minutes: int = 0,
    ) -> Chat:
        chat = Chat(
            chat_type=kind,
            name=name,
            participants=list(members),
            created_at=_BASE,
            updated_at=_BASE + timedelta(minutes=minutes),
        )
        db_session.add(chat)
        await db_session.commit()
        return chat

    return _make


@pytest.fixture
def search(db_session):
    service = ChatQueryService(
        session=db_session, repository=ChatRepository(db_session)
    )

    async def _search(user: Any, query: str, limit: int = 10):
        rows = await service.search_chats(user.id, query, limit)
        return [(row.chat_id, row.title, row.matched_participant) for row in rows]

    return _search


@pytest.mark.asyncio
async def test_a_group_matches_by_name_and_a_direct_chat_by_the_other_member(
    user_factory, make_chat, search
):
    me = await user_factory(full_name="Maria Orlova")
    peer = await user_factory(full_name="Anton Physics")
    group = await make_chat(me, name="Physics lab")
    direct = await make_chat(me, peer, kind="dm", minutes=1)
    # A stored name of a direct chat is never shown, so it never matches.
    await make_chat(me, peer, kind="dm", name="hidden label")

    assert await search(me, "PHYSICS LAB") == [(group.id, "Physics lab", "")]
    assert (direct.id, "Anton Physics", "") in await search(me, "anton")
    assert await search(me, "hidden") == []


@pytest.mark.asyncio
async def test_a_group_matched_by_a_member_says_which_member(
    user_factory, make_chat, search
):
    me = await user_factory(full_name="Maria Orlova")
    zoe = await user_factory(full_name="Zoe Ivanova")
    ada = await user_factory(full_name="Ada Ivanova")
    group = await make_chat(me, zoe, ada, name="Course 3")
    nameless = await make_chat(me, zoe, minutes=-1)

    assert await search(me, "ivanova") == [
        (group.id, "Course 3", "Ada Ivanova"),
        (nameless.id, "", "Zoe Ivanova"),
    ]
    # A matching title needs no explanation even if a member matches as well.
    assert await search(me, "course") == [(group.id, "Course 3", "")]


@pytest.mark.asyncio
async def test_only_chats_the_caller_is_currently_in_can_match(
    db_session, user_factory, make_chat, search
):
    me = await user_factory(full_name="Maria Orlova")
    stranger = await user_factory(full_name="Robert Stone")
    other = await user_factory(full_name="Olga Stone")
    await make_chat(stranger, other, kind="dm")
    await make_chat(stranger, other, name="Stone club")
    left = await make_chat(me, stranger, name="Stone garden")

    assert [row[0] for row in await search(me, "stone")] == [left.id]

    await db_session.execute(
        delete(chat_participants).where(
            chat_participants.c.chat_id == left.id,
            chat_participants.c.user_id == me.id,
        )
    )
    await db_session.commit()

    assert await search(me, "stone") == []


@pytest.mark.asyncio
async def test_own_name_and_message_text_never_match(
    db_session, user_factory, make_chat, search
):
    me = await user_factory(full_name="Maria Orlova")
    peer = await user_factory(full_name="Anton Petrov")
    direct = await make_chat(me, peer, kind="dm")
    group = await make_chat(me, peer, name="Seminar")
    db_session.add_all(
        [
            Message(chat_id=chat.id, sender_id=peer.id, content="exam tomorrow")
            for chat in (direct, group)
        ]
    )
    await db_session.commit()

    assert await search(me, "maria") == []
    assert await search(me, "orlova") == []
    assert await search(me, "exam") == []
    assert await search(me, "tomorrow") == []


@pytest.mark.asyncio
async def test_every_word_must_be_in_the_same_name(user_factory, make_chat, search):
    me = await user_factory(full_name="Maria Orlova")
    peer = await user_factory(full_name="Anton Petrov")
    other = await user_factory(full_name="Irina Kuznetsova")
    group = await make_chat(me, peer, other, name="Morning seminar")

    assert await search(me, "seminar morning") == [(group.id, "Morning seminar", "")]
    assert await search(me, "  petr  ant ") == [
        (group.id, "Morning seminar", "Anton Petrov")
    ]
    assert await search(me, "anton kuznetsova") == []
    assert await search(me, "seminar petrov") == []


@pytest.mark.asyncio
@pytest.mark.parametrize("wildcard", ["%", "_", "\\"])
async def test_like_wildcards_are_searched_as_text(
    user_factory, make_chat, search, wildcard
):
    me = await user_factory(full_name="Maria Orlova")
    await make_chat(me, name="Plain title")
    literal = await make_chat(me, name=f"Odd{wildcard}title")

    assert [row[0] for row in await search(me, wildcard)] == [literal.id]


@pytest.mark.asyncio
async def test_title_prefix_comes_before_title_then_member_then_recency(
    user_factory, make_chat, search
):
    me = await user_factory(full_name="Maria Orlova")
    peer = await user_factory(full_name="Mathew Bond")
    by_member = await make_chat(me, peer, name="Course 3", minutes=50)
    contains = await make_chat(me, name="Applied math", minutes=40)
    older_prefix = await make_chat(me, name="Math old", minutes=1)
    newer_prefix = await make_chat(me, name="Math new", minutes=2)
    direct_prefix = await make_chat(me, peer, kind="dm", minutes=3)

    found = [row[0] for row in await search(me, "math")]

    assert found == [
        direct_prefix.id,
        newer_prefix.id,
        older_prefix.id,
        contains.id,
        by_member.id,
    ]
    assert [row[0] for row in await search(me, "math", limit=2)] == found[:2]


@pytest.mark.asyncio
async def test_blank_queries_match_nothing_and_long_queries_are_capped(
    user_factory, make_chat, search
):
    me = await user_factory(full_name="Maria Orlova")
    group = await make_chat(me, name="abcdefgh")

    assert await search(me, "   ") == []
    assert await search(me, "a b c d e f g zzz") == []
    assert [row[0] for row in await search(me, "a b c d e f g h zzz")] == [group.id]


class _SearchProvider(Provider):
    def __init__(self, search_svc: Any, chat_svc: Any) -> None:
        super().__init__()
        self._search_svc = search_svc
        self._chat_svc = chat_svc

    @provide(scope=Scope.APP)
    def search_svc(self) -> SearchService:
        return self._search_svc

    @provide(scope=Scope.APP)
    def chat_svc(self) -> ChatQueryService:
        return self._chat_svc

    @provide(scope=Scope.APP)
    def listing(self) -> SearchListingService:
        # Elasticsearch is down in these tests, so there is nothing to check.
        service = AsyncMock(spec=SearchListingService)
        service.keep_listed.return_value = []
        return service


@pytest.fixture
async def search_http(async_client: AsyncClient):
    """GET /search as ``user`` with the given chat service and no Elasticsearch."""
    original = getattr(app.state, "dishka_container", None)
    containers = []

    async def _get(user: Any, chat_svc: Any, **params: Any):
        search_svc = AsyncMock(spec=SearchService)
        search_svc.search.side_effect = ConnectionError("elasticsearch is down")
        app.dependency_overrides[get_current_user_from_dishka] = lambda: user
        app.state.dishka_container = make_async_container(
            _SearchProvider(search_svc, chat_svc)
        )
        containers.append(app.state.dishka_container)
        return await async_client.get("/search", params=params)

    try:
        yield _get
    finally:
        for container in containers:
            await container.close()
        app.state.dishka_container = original


@pytest.mark.asyncio
@pytest.mark.parametrize("search_type", ["all", "chats"])
async def test_endpoint_returns_own_chats_even_without_elasticsearch(
    db_session, user_factory, make_chat, search_http, search_type
):
    me = await user_factory(full_name="Maria Orlova")
    peer = await user_factory(full_name="Anton Petrov")
    group = await make_chat(me, peer, name="Course 3")
    service = ChatQueryService(
        session=db_session, repository=ChatRepository(db_session)
    )

    response = await search_http(me, service, q="petrov", type=search_type)

    assert response.status_code == 200
    results = response.json()["results"]
    assert results["chats"] == [
        {
            "id": str(group.id),
            "type": "chat",
            "title": "Course 3",
            "summary": "Anton Petrov",
            "score": 1,
            "url": f"/messenger/{group.id}",
        }
    ]
    expected = {"news", "events", "chats"} if search_type == "all" else {"chats"}
    assert set(results) == expected


@pytest.mark.asyncio
async def test_endpoint_passes_the_limit_and_only_the_callers_id(search_http):
    class _User:
        id = uuid.uuid4()
        preferred_locale = "en"

    service = AsyncMock(spec=ChatQueryService)
    service.search_chats.return_value = []

    response = await search_http(_User(), service, q="abc", type="chats", limit=7)

    assert response.json() == {"query": "abc", "results": {"chats": []}}
    service.search_chats.assert_awaited_once_with(_User.id, "abc", 7)


@pytest.mark.asyncio
async def test_chat_database_failure_degrades_without_logging_the_search_text(
    search_http,
):
    class _User:
        id = uuid.uuid4()
        preferred_locale = "en"

    typed_words = "private-surname"
    service = AsyncMock(spec=ChatQueryService)
    service.search_chats.side_effect = OperationalError(
        "SELECT 1", {"word": typed_words}, Exception(typed_words)
    )
    with captured_log_events(search_api) as events:
        response = await search_http(_User(), service, q=typed_words, type="chats")

    assert response.status_code == 200
    assert response.json()["results"] == {"chats": []}
    assert events == [
        {
            "event": "unified_search_chats_unavailable",
            "log_level": "warning",
            "error_type": "OperationalError",
        }
    ]


@pytest.mark.asyncio
async def test_a_title_start_counts_only_when_the_title_matches(
    user_factory, make_chat, search
):
    me = await user_factory(full_name="Maria Orlova")
    zed = await user_factory(full_name="Alpha Zed")
    by_member = await make_chat(me, zed, name="Alpha club", minutes=9)
    by_title = await make_chat(me, name="Zed and alpha", minutes=1)

    assert [row[0] for row in await search(me, "alpha zed")] == [
        by_title.id,
        by_member.id,
    ]


@pytest.mark.asyncio
async def test_a_wildcard_word_ranks_first_only_at_the_start_of_a_title(
    user_factory, make_chat, search
):
    me = await user_factory(full_name="Maria Orlova")
    inside = await make_chat(me, name="ab %x", minutes=9)
    start = await make_chat(me, name="%x start", minutes=1)

    assert [row[0] for row in await search(me, "%x")] == [start.id, inside.id]


@pytest.mark.asyncio
async def test_chats_changed_at_one_instant_are_listed_by_id(
    db_session, user_factory, search
):
    me = await user_factory(full_name="Maria Orlova")
    for number in (1, 3, 2):
        db_session.add(
            Chat(
                id=uuid.UUID(int=number),
                chat_type="group",
                name="Twin",
                participants=[me],
                created_at=_BASE,
                updated_at=_BASE,
            )
        )
    await db_session.commit()

    assert [row[0].int for row in await search(me, "twin")] == [3, 2, 1]


@pytest.mark.asyncio
async def test_search_folds_cyrillic_yo_and_e_in_titles_and_member_names(
    user_factory, make_chat, search
):
    me = await user_factory(full_name="Maria Orlova")
    peer = await user_factory(full_name="петр семенов")
    forest = await make_chat(me, name="зеленая поляна")
    hedgehog = await make_chat(me, name="ежик")
    direct = await make_chat(me, peer, kind="dm", minutes=1)

    assert [row[0] for row in await search(me, "зелёная")] == [forest.id]
    assert [row[0] for row in await search(me, "ЗЕЛЁНАЯ")] == [forest.id]
    assert [row[0] for row in await search(me, "ёжик")] == [hedgehog.id]
    assert [row[0] for row in await search(me, "Ёжик")] == [hedgehog.id]
    assert [row[0] for row in await search(me, "сёменов")] == [direct.id]
    assert [row[0] for row in await search(me, "Сёменов")] == [direct.id]
