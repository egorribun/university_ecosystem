"""Bilingual storage tests for comment notifications."""

from __future__ import annotations

import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import select

from app.api.notifications import _localized_notification_field
from app.models import Notification
from app.services.notifications import core as notifications_core
from app.services.notifications import delivery as notifications_delivery
from app.services.notifications import news_events


@pytest.mark.parametrize("request_locale", ["en", "ru"])
@pytest.mark.asyncio
async def test_notify_about_comment_stores_both_languages_in_db(
    db_session,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
    request_locale: str,
) -> None:
    """Both Russian and English comment texts are stored regardless of caller locale."""
    monkeypatch.setattr(notifications_delivery, "_is_push_configured", lambda: False)
    admin = await user_factory(role="admin", is_active=True)
    author = SimpleNamespace(
        id=uuid.uuid4(),
        profile=SimpleNamespace(full_name="Ann Lee"),
    )
    news = SimpleNamespace(
        id=uuid.uuid4(),
        title="Русский заголовок",
        title_en="English headline",
    )
    comment = SimpleNamespace(id=uuid.uuid4(), content="Helpful note")

    count = await news_events.notify_about_comment(
        db_session, news, comment, author, locale=request_locale
    )

    assert count == 1
    row = await db_session.scalar(
        select(Notification).where(Notification.user_id == admin.id)
    )
    assert row is not None
    assert row.title == "Комментарий к новости: Русский заголовок"
    assert row.title_en == "Comment on article: English headline"
    assert row.body == "Helpful note\nКомментарий от Ann Lee"
    assert row.body_en == "Helpful note\nComment from Ann Lee"
    assert (
        _localized_notification_field("ru", row.title, row.title_en, required=True)
        == "Комментарий к новости: Русский заголовок"
    )
    assert (
        _localized_notification_field("en", row.title, row.title_en, required=True)
        == "Comment on article: English headline"
    )
    assert (
        _localized_notification_field("ru", row.body, row.body_en, required=False)
        == "Helpful note\nКомментарий от Ann Lee"
    )
    assert (
        _localized_notification_field("en", row.body, row.body_en, required=False)
        == "Helpful note\nComment from Ann Lee"
    )


@pytest.mark.asyncio
async def test_notify_about_comment_handles_missing_and_empty_secondary_templates(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Missing templates and empty template fields are omitted from translations."""
    admin_id = uuid.uuid4()
    monkeypatch.setattr(
        notifications_core, "_fetch_admin_ids", AsyncMock(return_value=[admin_id])
    )
    monkeypatch.setattr(
        news_events,
        "_unnotified_user_ids",
        AsyncMock(side_effect=lambda _db, _key, user_ids: list(user_ids)),
    )
    create = AsyncMock(return_value=1)
    monkeypatch.setattr(news_events, "create_notifications_for_users", create)

    author = SimpleNamespace(
        id=uuid.uuid4(),
        profile=SimpleNamespace(full_name="Ann Lee"),
    )
    news = SimpleNamespace(
        id=uuid.uuid4(),
        title="Русский заголовок",
        title_en="English headline",
    )
    comment = SimpleNamespace(id=uuid.uuid4(), content="Helpful note")

    def _only_english(_name, _payload, *, locale=None):
        if locale == "en":
            return {"title": "T", "body": "B", "url": "/news/1", "tag": "t"}
        return None

    monkeypatch.setattr(news_events, "render_notification_template", _only_english)
    count = await news_events.notify_about_comment(
        AsyncMock(), news, comment, author, locale="en"
    )
    assert count == 1
    assert create.await_args is not None
    assert create.await_args.kwargs["title_translations"] == {"en": "T"}
    assert create.await_args.kwargs["body_translations"] == {"en": "B"}

    create.reset_mock()

    def _empty_fields(_name, _payload, *, locale=None):
        return {"title": "", "body": "", "url": "/news/1", "tag": "t"}

    monkeypatch.setattr(news_events, "render_notification_template", _empty_fields)
    count = await news_events.notify_about_comment(
        AsyncMock(), news, comment, author, locale="en"
    )
    assert count == 1
    assert create.await_args is not None
    assert create.await_args.kwargs["title_translations"] == {}
    assert create.await_args.kwargs["body_translations"] == {}
