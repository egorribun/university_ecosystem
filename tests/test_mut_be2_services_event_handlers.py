"""Behavioral tests for comment-created notification handler lookups."""

from __future__ import annotations

from types import SimpleNamespace
from uuid import uuid4

import pytest

from app import models
from app.core.events import NewsCommentCreated
from app.services import event_handlers


class _LookupSession:
    def __init__(self, records: dict[tuple[type[object], object], object]) -> None:
        self._records = records
        self.commit_calls = 0

    async def get(self, model: type[object], ident: object) -> object | None:
        return self._records.get((model, ident))

    async def commit(self) -> None:
        self.commit_calls += 1


class _SessionContext:
    def __init__(self, session: _LookupSession) -> None:
        self._session = session

    async def __aenter__(self) -> _LookupSession:
        return self._session

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: object,
    ) -> bool:
        return False


@pytest.mark.asyncio
async def test_comment_notification_loads_news_and_author_by_foreign_keys(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    comment_id = uuid4()
    news_id = uuid4()
    author_id = uuid4()
    comment = SimpleNamespace(id=comment_id, news_id=news_id, user_id=author_id)
    news = SimpleNamespace(id=news_id, title="Campus news")
    author = SimpleNamespace(id=author_id, full_name="Alice")
    session = _LookupSession(
        {
            (models.NewsComment, comment_id): comment,
            (models.News, news_id): news,
            (models.User, author_id): author,
        }
    )
    notified: list[tuple[tuple[object, ...], dict[str, object]]] = []

    async def _record_notify(*args: object, **kwargs: object) -> None:
        notified.append((args, kwargs))

    monkeypatch.setattr(
        event_handlers, "async_session", lambda: _SessionContext(session)
    )
    monkeypatch.setattr(event_handlers, "notify_about_comment", _record_notify)

    event = NewsCommentCreated(comment_id=comment_id, locale="en")
    await event_handlers.handle_news_comment_created_notification(event)

    assert notified == [((session, news, comment, author), {"locale": "en"})]
    assert session.commit_calls == 1
