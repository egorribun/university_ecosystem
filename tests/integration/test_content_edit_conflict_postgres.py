"""Two simultaneous saves of one news item or event on a real PostgreSQL.

Both editors save from the same version. A third transaction holds the row until
both requests wait for it, so neither can have read the other's write before
asking for the lock: exactly one save may be applied. The event route has read
the event for its permission check by then, so it also has to re-read it.
"""

from __future__ import annotations

import asyncio
import inspect
import signal
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fastapi import Request
from sqlalchemy import text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app import models
from app.api import events as events_api
from app.api import news as news_api
from app.core.exceptions.domain import EditConflict
from app.models.enums import UserRole
from app.repositories.unit_of_work import uow_from_session
from app.schemas import schemas
from app.services.event_service import EventService
from app.services.news_service import NewsService
from app.services.vector_service import VectorService
from tests.conftest import call_injected
from tests.fixtures import owned_baseline_postgres as owned
from tests.helpers.owned_migrations import upgrade_to_head

initialize_database_for_tests = owned.initialize_database_for_tests
prepare_database = owned.prepare_database
clean_database = owned.clean_database
default_database_guard = owned.default_database_guard
owned_baseline_server = owned.owned_baseline_server

pytestmark = [
    pytest.mark.integration,
    # One worker, so the module starts one owned PostgreSQL container.
    pytest.mark.xdist_group("content_edit_conflict_postgres"),
    pytest.mark.timeout(
        300, method="signal" if hasattr(signal, "SIGALRM") else "thread"
    ),
]

_LOCK_WAITERS = text(
    "SELECT count(*) FROM pg_stat_activity "
    "WHERE datname = current_database() AND wait_event_type = 'Lock'"
)
_STARTS = datetime(2035, 5, 4, 9, 30, tzinfo=UTC)


@asynccontextmanager
async def _sessions(request: pytest.FixtureRequest) -> AsyncIterator[Any]:
    server = request.getfixturevalue("owned_baseline_server")
    with owned.committed_baseline(server) as baseline:
        await asyncio.to_thread(upgrade_to_head, baseline)
        engine = create_async_engine(
            baseline.url.set(drivername="postgresql+asyncpg", query={}),
            poolclass=NullPool,
            hide_parameters=True,
            connect_args={"timeout": 5, "command_timeout": 65},
        )
        try:
            yield async_sessionmaker(engine, expire_on_commit=False)
        finally:
            await engine.dispose()


def _request() -> Request:
    return Request(
        {
            "type": "http",
            "method": "PATCH",
            "path": "/",
            "headers": [(b"accept-language", b"ru")],
            "query_string": b"",
        }
    )


def _news_service(session: Any) -> NewsService:
    return NewsService(uow_from_session(session), VectorService(session))


def _event_service(session: Any) -> EventService:
    return EventService(uow_from_session(session), VectorService(session))


class _NewsRoute:
    table = "news"
    hold = text("SELECT id FROM news WHERE id = :id FOR UPDATE")

    def row(self) -> models.News:
        return models.News(title="Open day", content="Come along")

    async def save(
        self, session: Any, record_id: Any, title: str, if_match: str
    ) -> Any:
        return await call_injected(
            inspect.unwrap(news_api.update_news),
            id=record_id,
            request=_request(),
            data=schemas.NewsUpdate(title=title),
            user=SimpleNamespace(id=uuid4(), role=UserRole.ADMIN),
            if_match=if_match,
            provides={"NewsService": _news_service(session)},
        )

    async def stored(self, session: Any, record_id: Any) -> Any:
        service = _news_service(session)
        return service.serialize_news(await service.repo.get(record_id), "ru")


class _EventRoute:
    table = "events"
    hold = text("SELECT id FROM events WHERE id = :id FOR UPDATE")

    def row(self) -> models.Event:
        return models.Event(
            title="Open day",
            starts_at=_STARTS,
            ends_at=_STARTS + timedelta(hours=2),
            is_active=True,
        )

    async def save(
        self, session: Any, record_id: Any, title: str, if_match: str
    ) -> Any:
        return await call_injected(
            inspect.unwrap(events_api.update_event),
            event_id=record_id,
            request=_request(),
            data=schemas.EventUpdate(title=title),
            user=SimpleNamespace(id=uuid4(), role=UserRole.ADMIN),
            checker=SimpleNamespace(check_permission=AsyncMock(return_value=True)),
            if_match=if_match,
            provides={
                "AsyncDatabaseSession": session,
                "EventService": _event_service(session),
            },
        )

    async def stored(self, session: Any, record_id: Any) -> Any:
        service = _event_service(session)
        return service.serialize_event(await service.repo.get(record_id), "ru")


@pytest.mark.asyncio
@pytest.mark.parametrize("route", [_NewsRoute(), _EventRoute()], ids=["news", "events"])
async def test_two_saves_from_one_version_apply_exactly_one(
    route: _NewsRoute | _EventRoute, request: pytest.FixtureRequest
) -> None:
    async with _sessions(request) as sessions:
        async with sessions() as session:
            row = route.row()
            session.add(row)
            await session.commit()
        async with sessions() as session:
            opened = (await route.stored(session, row.id)).version

        async def save(title: str, version: str) -> Any:
            async with sessions() as session:
                try:
                    return await route.save(session, row.id, title, f'"{version}"')
                except EditConflict:
                    return "refused"

        titles = ["From the first editor", "From the second editor"]
        async with asyncio.timeout(60), asyncio.TaskGroup() as group:
            async with sessions() as holder:
                await holder.execute(route.hold, {"id": row.id})
                saves = [group.create_task(save(title, opened)) for title in titles]
                while await holder.scalar(_LOCK_WAITERS) != 2:
                    assert not any(task.done() for task in saves)
                    await holder.execute(text("SELECT pg_stat_clear_snapshot()"))
                    await asyncio.sleep(0.05)
                await holder.commit()

        results = [task.result() for task in saves]
        assert results.count("refused") == 1
        winner = next(result for result in results if result != "refused")
        async with sessions() as session:
            stored = await route.stored(session, row.id)
        assert stored.title == winner.title
        assert stored.version == winner.version != opened

        # PostgreSQL returns the instants as they were versioned: the next save
        # from the version just read goes through.
        again = await save("Seen both", stored.version)
        assert again.title == "Seen both"
