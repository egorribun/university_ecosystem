from __future__ import annotations

import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy.ext.asyncio import AsyncSession
from strawberry.dataloader import DataLoader

from app.graphql.dataloaders import (
    DataLoaderRegistry,
    load_events_by_ids,
    load_news_by_ids,
    load_users_by_ids,
)
from app.models import Event, News, User


@pytest.mark.asyncio
async def test_load_users_by_ids_returns_requested_users_in_order(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    user_a = await user_factory()
    user_b = await user_factory()
    await user_factory()
    missing_id = uuid.uuid4()

    loaded = await load_users_by_ids(
        [missing_id, user_b.id, user_a.id, user_b.id],
        db_session,
    )

    assert len(loaded) == 4
    assert loaded[0] is None
    assert isinstance(loaded[1], User)
    assert loaded[1].id == user_b.id
    assert isinstance(loaded[2], User)
    assert loaded[2].id == user_a.id
    assert isinstance(loaded[3], User)
    assert loaded[3].id == user_b.id


@pytest.mark.asyncio
async def test_load_news_by_ids_returns_requested_articles_in_order(
    db_session: AsyncSession,
) -> None:
    news_a = News(title="Campus Update A", content="Body A")
    news_b = News(title="Campus Update B", content="Body B")
    decoy = News(title="Unrequested Article", content="Body C")
    db_session.add_all([news_a, news_b, decoy])
    await db_session.flush()
    missing_id = uuid.uuid4()

    loaded = await load_news_by_ids(
        [missing_id, news_b.id, news_a.id],
        db_session,
    )

    assert len(loaded) == 3
    assert loaded[0] is None
    assert isinstance(loaded[1], News)
    assert loaded[1].id == news_b.id
    assert loaded[1].title == "Campus Update B"
    assert isinstance(loaded[2], News)
    assert loaded[2].id == news_a.id
    assert loaded[2].title == "Campus Update A"


@pytest.mark.asyncio
async def test_load_events_by_ids_returns_requested_events_in_order(
    db_session: AsyncSession,
) -> None:
    now = datetime.now(UTC)
    event_a = Event(
        title="Orientation A",
        starts_at=now,
        ends_at=now + timedelta(hours=2),
    )
    event_b = Event(
        title="Orientation B",
        starts_at=now + timedelta(days=1),
        ends_at=now + timedelta(days=1, hours=2),
    )
    decoy = Event(
        title="Unrequested Event",
        starts_at=now + timedelta(days=2),
        ends_at=now + timedelta(days=2, hours=2),
    )
    db_session.add_all([event_a, event_b, decoy])
    await db_session.flush()
    missing_id = uuid.uuid4()

    loaded = await load_events_by_ids(
        [missing_id, event_b.id, event_a.id],
        db_session,
    )

    assert len(loaded) == 3
    assert loaded[0] is None
    assert isinstance(loaded[1], Event)
    assert loaded[1].id == event_b.id
    assert loaded[1].title == "Orientation B"
    assert isinstance(loaded[2], Event)
    assert loaded[2].id == event_a.id
    assert loaded[2].title == "Orientation A"


@pytest.mark.asyncio
async def test_dataloader_registry_lazily_creates_working_loaders(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    now = datetime.now(UTC)
    user = await user_factory()
    news = News(title="Registry News", content="Registry body")
    event = Event(
        title="Registry Event",
        starts_at=now,
        ends_at=now + timedelta(hours=1),
    )
    db_session.add_all([news, event])
    await db_session.flush()

    registry = DataLoaderRegistry(db_session)

    users_loader = registry.users
    news_loader = registry.news
    events_loader = registry.events

    assert isinstance(users_loader, DataLoader)
    assert isinstance(news_loader, DataLoader)
    assert isinstance(events_loader, DataLoader)
    assert registry.users is users_loader
    assert registry.news is news_loader
    assert registry.events is events_loader

    loaded_user = await users_loader.load(user.id)
    loaded_news = await news_loader.load(news.id)
    loaded_event = await events_loader.load(event.id)

    assert isinstance(loaded_user, User)
    assert loaded_user.id == user.id
    assert isinstance(loaded_news, News)
    assert loaded_news.id == news.id
    assert isinstance(loaded_event, Event)
    assert loaded_event.id == event.id
