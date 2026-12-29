from __future__ import annotations

import re
from collections.abc import Mapping
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Notification, StoredEvent, User, UserProfile, UserRole
from app.services.notifications import delivery, news_events


@pytest.fixture(autouse=True)
def _push_keys_configured(monkeypatch: pytest.MonkeyPatch) -> None:
    """A push request is queued only when Web Push keys exist."""
    monkeypatch.setattr(delivery, "_is_push_configured", lambda: True)


class _ScalarResult:
    def __init__(self, values: list[UUID]) -> None:
        self._values = values

    def scalars(self) -> _ScalarResult:
        return self

    def all(self) -> list[UUID]:
        return list(self._values)


class _PostgresDialectSession:
    """Minimal async session double reporting PostgreSQL dialect."""

    def __init__(
        self,
        active_user_ids: list[UUID],
        already_notified_ids: list[UUID],
    ) -> None:
        self._active_user_ids = active_user_ids
        self._already_notified_ids = already_notified_ids
        self.params: list[dict[str, object] | None] = []

    def get_bind(self) -> SimpleNamespace:
        return SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))

    async def execute(
        self, statement: object, params: dict[str, object] | None = None
    ) -> _ScalarResult:
        del statement
        self.params.append(params)
        if len(self.params) == 1:
            return _ScalarResult(self._active_user_ids)
        if len(self.params) == 2:
            return _ScalarResult([])
        return _ScalarResult(self._already_notified_ids)


async def _make_user(
    db_session: AsyncSession,
    *,
    role: UserRole = UserRole.STUDENT,
    is_active: bool = True,
    full_name: str | None = None,
) -> User:
    user = User(
        email=f"{uuid4()}@example.test",
        hashed_password=str(uuid4()),
        role=role,
        is_active=is_active,
    )
    db_session.add(user)
    await db_session.flush()
    if full_name is not None:
        db_session.add(UserProfile(user_id=user.id, full_name=full_name))
        await db_session.flush()
    return user


async def _outbox_payload_for(
    db_session: AsyncSession, notification_id: UUID
) -> dict[str, object]:
    events = (await db_session.execute(select(StoredEvent))).scalars().all()
    target_id = str(notification_id)
    for event in events:
        if target_id in event.payload.get("notification_ids", []):
            return dict(event.payload)
    raise AssertionError(f"No outbox event found for notification {target_id}")


async def test_news_notification_deduplicates_per_key_and_persists_outbox(
    db_session: AsyncSession,
) -> None:
    existing_user = await _make_user(db_session)
    other_key_user = await _make_user(db_session)
    fresh_user = await _make_user(db_session)
    await _make_user(db_session, is_active=False)

    news_id = uuid4()
    other_id = uuid4()
    dedupe_key = f"news.created:{news_id}"

    db_session.add(
        Notification(
            user_id=existing_user.id,
            title="Earlier notice",
            dedupe_key=dedupe_key,
        )
    )
    db_session.add(
        Notification(
            user_id=other_key_user.id,
            title="Different article notice",
            dedupe_key=f"news.created:{other_id}",
        )
    )
    await db_session.flush()

    news = SimpleNamespace(
        id=news_id,
        title="Заголовок",
        title_en="Headline",
        content="Текст",
        content_en="Text",
    )

    first_count = await news_events.notify_about_news(db_session, news, locale="en")
    assert first_count == 2

    rows = (
        (
            await db_session.execute(
                select(Notification).where(Notification.dedupe_key == dedupe_key)
            )
        )
        .scalars()
        .all()
    )
    assert len(rows) == 3
    assert {row.user_id for row in rows} == {
        existing_user.id,
        other_key_user.id,
        fresh_user.id,
    }

    created_rows = [row for row in rows if row.user_id != existing_user.id]
    assert {row.user_id for row in created_rows} == {other_key_user.id, fresh_user.id}
    for row in created_rows:
        assert row.title == "Новость: Заголовок"
        assert row.title_en == "New article: Headline"
        assert row.body == "Текст"
        assert row.body_en == "Text"
        assert row.type == "news.new"
        assert row.url == f"/news/{news_id}"

    outbox_payload = await _outbox_payload_for(db_session, created_rows[0].id)
    assert outbox_payload["channel"] == "push"
    assert outbox_payload["payload_data"] == {
        "headline": "Headline",
        "newsId": str(news_id),
        "summary": "Text",
        "url": f"/news/{news_id}",
        "category": "news",
    }

    outbox_events = (await db_session.execute(select(StoredEvent))).scalars().all()
    assert len(outbox_events) == 1

    second_count = await news_events.notify_about_news(db_session, news, locale="en")
    assert second_count == 0

    rows_after = (
        (
            await db_session.execute(
                select(Notification).where(Notification.dedupe_key == dedupe_key)
            )
        )
        .scalars()
        .all()
    )
    outbox_after = (await db_session.execute(select(StoredEvent))).scalars().all()
    assert len(rows_after) == 3
    assert len(outbox_after) == 1


async def test_news_notification_acquires_advisory_lock_before_reading_dedupe(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    existing_id = uuid4()
    fresh_id = uuid4()
    news_id = uuid4()
    db = _PostgresDialectSession([existing_id, fresh_id], [existing_id])
    create = AsyncMock(return_value=1)
    monkeypatch.setattr(news_events, "create_notifications_for_users", create)

    news = SimpleNamespace(
        id=news_id,
        title="Заголовок",
        title_en="Headline",
        content="Текст",
        content_en="Text",
    )

    result = await news_events.notify_about_news(db, news, locale="ru")

    assert result == 1
    assert len(db.params) == 3
    assert db.params[1] == {"dedupe_key": f"news.created:{news_id}"}
    assert db.params[2] is None
    assert create.await_args is not None
    assert create.await_args.kwargs["user_ids"] == [fresh_id]
    assert create.await_args.kwargs["dedupe_key"] == f"news.created:{news_id}"


async def test_news_notification_handles_missing_attributes_and_whitespace_title(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await _make_user(db_session)

    minimal_news = SimpleNamespace(content="Summary text")
    first_count = await news_events.notify_about_news(
        db_session, minimal_news, locale="en"
    )
    assert first_count == 1

    first_row = (
        await db_session.execute(
            select(Notification).where(Notification.user_id == user.id)
        )
    ).scalar_one()
    assert first_row.url == "/news"
    assert first_row.dedupe_key is None
    assert first_row.title == "Новая публикация"
    assert first_row.title_en == "New article"
    assert first_row.body == "Summary text"
    assert first_row.body_en == "Summary text"

    first_outbox = await _outbox_payload_for(db_session, first_row.id)
    assert first_outbox["payload_data"] == {
        "summary": "Summary text",
        "url": "/news",
        "category": "news",
    }

    captured_payloads: list[dict[str, object]] = []

    def capture_none(
        notification_type: str | None,
        data: Mapping[str, object] | None,
        *,
        locale: str | None = None,
    ) -> None:
        del notification_type, locale
        captured_payloads.append(dict(data or {}))

    monkeypatch.setattr(news_events, "render_notification_template", capture_none)

    news_id = uuid4()
    whitespace_news = SimpleNamespace(
        id=news_id,
        title="   ",
        title_en=None,
        content="Summary text",
        content_en=None,
    )
    second_count = await news_events.notify_about_news(
        db_session, whitespace_news, locale="en"
    )
    assert second_count == 1
    assert not str(captured_payloads[0]["headline"] or "").strip()

    second_row = (
        await db_session.execute(
            select(Notification).where(
                Notification.dedupe_key == f"news.created:{news_id}"
            )
        )
    ).scalar_one()
    second_outbox = await _outbox_payload_for(db_session, second_row.id)
    # A blank title is possible in legacy rows only. Whether the blank headline is
    # forwarded or left out is not a contract; no other text may take its place.
    payload_data = dict(second_outbox["payload_data"])
    assert not str(payload_data.pop("headline", "")).strip()
    assert payload_data == {
        "newsId": str(news_id),
        "summary": "Summary text",
        "url": f"/news/{news_id}",
        "category": "news",
    }


async def test_news_notification_truncates_summary_at_220_characters_without_template(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = await _make_user(db_session)
    monkeypatch.setattr(
        news_events,
        "render_notification_template",
        lambda *_args, **_kwargs: None,
    )

    news_id = uuid4()
    long_content = "word " * 43 + "abcdef"
    assert len(long_content) == 221

    news = SimpleNamespace(
        id=news_id,
        title="Заголовок",
        title_en="Headline",
        content=long_content,
        content_en=None,
    )
    count = await news_events.notify_about_news(db_session, news, locale="en")
    assert count == 1

    row = (
        await db_session.execute(
            select(Notification).where(Notification.user_id == user.id)
        )
    ).scalar_one()
    expected_summary = " ".join(["word"] * 43) + "…"
    assert len(expected_summary) == 215
    assert row.body_en == expected_summary
    assert "abcdef" not in row.body_en

    outbox = await _outbox_payload_for(db_session, row.id)
    payload_data = outbox["payload_data"]
    assert isinstance(payload_data, dict)
    assert payload_data["summary"] == expected_summary
    # Without a template the headline still follows the requested language.
    assert payload_data["headline"] == "Headline"


async def test_event_notification_missing_attributes_uses_generic_defaults(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(news_events.settings, "campus_timezone", "Europe/Moscow")
    user = await _make_user(db_session)

    count = await news_events.notify_about_event(
        db_session, SimpleNamespace(), locale="en"
    )
    assert count == 1

    row = (
        await db_session.execute(
            select(Notification).where(Notification.user_id == user.id)
        )
    ).scalar_one()
    assert row.title == "Новое мероприятие"
    assert row.title_en == "New event"
    assert row.type == "events.new"
    assert row.url == "/events"
    assert row.dedupe_key is None

    outbox = await _outbox_payload_for(db_session, row.id)
    payload_data = outbox["payload_data"]
    assert isinstance(payload_data, dict)
    assert payload_data["category"] == "events"
    assert payload_data["url"] == "/events"
    assert "eventId" not in payload_data
    assert "speaker" not in payload_data
    assert "location" not in payload_data
    assert "eventType" not in payload_data
    assert "summary" not in payload_data
    starts_at = payload_data["startsAt"]
    assert isinstance(starts_at, str)
    assert datetime.fromisoformat(starts_at).tzinfo is not None
    start_text = payload_data["startText"]
    assert isinstance(start_text, str)
    assert " · " in start_text
    assert re.fullmatch(r"[A-Z][a-z]{2} \d{1,2} · \d\d:\d\d", start_text)


async def test_event_notification_whitespace_title_fallback(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(news_events.settings, "campus_timezone", "Europe/Moscow")
    monkeypatch.setattr(
        news_events,
        "render_notification_template",
        lambda *_args, **_kwargs: None,
    )
    await _make_user(db_session)

    ru_id = uuid4()
    en_id = uuid4()
    starts_at = datetime(2026, 6, 1, 9, 30, tzinfo=UTC)

    ru_event = SimpleNamespace(
        id=ru_id, title="   ", title_en=None, starts_at=starts_at
    )
    en_event = SimpleNamespace(
        id=en_id, title=None, title_en="   ", starts_at=starts_at
    )

    assert await news_events.notify_about_event(db_session, ru_event, locale="ru") == 1
    assert await news_events.notify_about_event(db_session, en_event, locale="en") == 1

    ru_row = (
        await db_session.execute(
            select(Notification).where(
                Notification.dedupe_key == f"events.created:{ru_id}"
            )
        )
    ).scalar_one()
    en_row = (
        await db_session.execute(
            select(Notification).where(
                Notification.dedupe_key == f"events.created:{en_id}"
            )
        )
    ).scalar_one()

    # The generic heading is used; the colon left before the blank title is not a
    # contract.
    assert ru_row.title.rstrip(":") == "Новое мероприятие"
    assert ru_row.title_en.rstrip(":") == "New event"
    assert en_row.title.rstrip(":") == "Новое мероприятие"
    assert en_row.title_en.rstrip(":") == "New event"

    ru_outbox = await _outbox_payload_for(db_session, ru_row.id)
    en_outbox = await _outbox_payload_for(db_session, en_row.id)
    assert isinstance(ru_outbox["payload_data"], dict)
    assert isinstance(en_outbox["payload_data"], dict)
    assert not str(ru_outbox["payload_data"].get("title", "")).strip()
    assert not str(en_outbox["payload_data"].get("title", "")).strip()
    assert ru_outbox["payload_data"]["eventId"] == str(ru_id)
    assert en_outbox["payload_data"]["eventId"] == str(en_id)


async def test_event_notification_uses_localized_about_when_description_absent(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(news_events.settings, "campus_timezone", "Europe/Moscow")
    user = await _make_user(db_session)

    event_id = uuid4()
    event = SimpleNamespace(
        id=event_id,
        title="Встреча",
        title_en="Meetup",
        description=None,
        description_en=None,
        about="О встрече на русском",
        about_en="About meetup in English",
        location=None,
        location_en=None,
        event_type=None,
        event_type_en=None,
        speaker=None,
        starts_at=datetime(2026, 6, 1, 9, 30, tzinfo=UTC),
    )

    first_count = await news_events.notify_about_event(db_session, event, locale="ru")
    assert first_count == 1

    row = (
        await db_session.execute(
            select(Notification).where(Notification.user_id == user.id)
        )
    ).scalar_one()
    assert row.body == "О встрече на русском\n01.06 · 12:30"
    assert row.body_en == "About meetup in English\nJun 1 · 12:30"

    outbox = await _outbox_payload_for(db_session, row.id)
    assert isinstance(outbox["payload_data"], dict)
    assert outbox["payload_data"]["summary"] == "О встрече на русском"

    second_count = await news_events.notify_about_event(db_session, event, locale="ru")
    assert second_count == 0


async def test_event_notification_truncates_summary_at_220_characters_without_template(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(news_events.settings, "campus_timezone", "Europe/Moscow")
    monkeypatch.setattr(
        news_events,
        "render_notification_template",
        lambda *_args, **_kwargs: None,
    )
    user = await _make_user(db_session)

    event_id = uuid4()
    long_description = "word " * 43 + "abcdef"
    assert len(long_description) == 221

    event = SimpleNamespace(
        id=event_id,
        title="Talk",
        title_en="Talk",
        description=long_description,
        description_en=None,
        about=None,
        about_en=None,
        location=None,
        location_en=None,
        event_type=None,
        event_type_en=None,
        speaker=None,
        starts_at=datetime(2026, 6, 1, 9, 30, tzinfo=UTC),
    )

    count = await news_events.notify_about_event(db_session, event, locale="en")
    assert count == 1

    row = (
        await db_session.execute(
            select(Notification).where(Notification.user_id == user.id)
        )
    ).scalar_one()
    expected_summary = " ".join(["word"] * 43) + "…"
    assert len(expected_summary) == 215
    assert row.body_en == f"{expected_summary}\nJun 1 · 12:30"

    outbox = await _outbox_payload_for(db_session, row.id)
    payload_data = outbox["payload_data"]
    assert isinstance(payload_data, dict)
    assert payload_data["summary"] == expected_summary
    assert "abcdef" not in str(payload_data["summary"])


async def test_comment_notification_targets_active_admins_and_reads_profile_from_db(
    db_session: AsyncSession,
) -> None:
    active_admin = await _make_user(db_session, role=UserRole.ADMIN, is_active=True)
    await _make_user(db_session, role=UserRole.ADMIN, is_active=False)
    await _make_user(db_session, role=UserRole.STUDENT, is_active=True)
    author_user = await _make_user(
        db_session,
        role=UserRole.STUDENT,
        is_active=True,
        full_name="Ada Lovelace",
    )

    news_id = uuid4()
    comment_id = uuid4()
    news = SimpleNamespace(id=news_id, title="Заголовок", title_en="Headline")
    comment = SimpleNamespace(id=comment_id, content="Great post")
    author = SimpleNamespace(id=author_user.id)

    first_count = await news_events.notify_about_comment(
        db_session, news, comment, author, locale="en"
    )
    assert first_count == 1

    rows = (
        (
            await db_session.execute(
                select(Notification).where(
                    Notification.dedupe_key == f"news.comment:{comment_id}"
                )
            )
        )
        .scalars()
        .all()
    )
    assert len(rows) == 1
    row = rows[0]
    assert row.user_id == active_admin.id
    # The stored columns are Russian and English, whatever the caller's locale.
    assert row.title == "Комментарий к новости: Заголовок"
    assert row.title_en == "Comment on article: Headline"
    assert row.body == "Great post\nКомментарий от Ada Lovelace"
    assert row.body_en == "Great post\nComment from Ada Lovelace"
    assert row.type == "news.comment"
    assert row.url == f"/news/{news_id}"

    second_count = await news_events.notify_about_comment(
        db_session, news, comment, author, locale="en"
    )
    assert second_count == 0


async def test_comment_notification_author_name_precedence_and_profile_guard(
    db_session: AsyncSession,
) -> None:
    await _make_user(db_session, role=UserRole.ADMIN, is_active=True)
    user_with_profile = await _make_user(
        db_session,
        role=UserRole.STUDENT,
        is_active=True,
        full_name="Database Name",
    )
    user_without_profile = await _make_user(
        db_session,
        role=UserRole.STUDENT,
        is_active=True,
    )
    news = SimpleNamespace(id=uuid4(), title="Заголовок", title_en="Headline")

    cases = [
        (
            SimpleNamespace(
                id=user_with_profile.id,
                profile=SimpleNamespace(full_name="   "),
                full_name="Grace Hopper",
                username="ghopper",
            ),
            "Grace Hopper",
        ),
        (
            SimpleNamespace(
                id=user_with_profile.id,
                profile=None,
                full_name="   ",
                username="grace_h",
            ),
            "grace_h",
        ),
        (
            SimpleNamespace(
                id=user_with_profile.id,
                profile=SimpleNamespace(full_name="   "),
                full_name=None,
                username="   ",
            ),
            "User",
        ),
        (
            SimpleNamespace(
                id=user_with_profile.id,
                profile=SimpleNamespace(full_name=123),
                full_name="",
                username=None,
            ),
            "User",
        ),
        (
            SimpleNamespace(
                id=user_without_profile.id,
                profile=None,
                full_name=None,
                username=None,
            ),
            "User",
        ),
    ]

    for index, (author, expected_name) in enumerate(cases):
        comment_id = uuid4()
        comment = SimpleNamespace(id=comment_id, content=f"Body {index}")
        count = await news_events.notify_about_comment(
            db_session, news, comment, author, locale="en"
        )
        assert count == 1
        row = (
            await db_session.execute(
                select(Notification).where(
                    Notification.dedupe_key == f"news.comment:{comment_id}"
                )
            )
        ).scalar_one()
        assert row.body_en == f"Body {index}\nComment from {expected_name}"
        # Russian completes "от" with the genitive of the stand-in.
        russian_name = "пользователя" if expected_name == "User" else expected_name
        assert row.body == f"Body {index}\nКомментарий от {russian_name}"


async def test_comment_notification_missing_and_whitespace_titles_and_no_template(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    await _make_user(db_session, role=UserRole.ADMIN, is_active=True)
    author = SimpleNamespace(
        id=uuid4(),
        profile=SimpleNamespace(full_name="Ann Lee"),
    )

    real_render = news_events.render_notification_template
    captured_payloads: list[dict[str, object]] = []

    def spy_render(
        notification_type: str | None,
        data: Mapping[str, object] | None,
        *,
        locale: str | None = None,
    ) -> dict[str, object] | None:
        captured_payloads.append(dict(data or {}))
        return real_render(notification_type, data, locale=locale)

    monkeypatch.setattr(news_events, "render_notification_template", spy_render)

    missing_comment_id = uuid4()
    missing_news = SimpleNamespace(id=uuid4())
    assert (
        await news_events.notify_about_comment(
            db_session,
            missing_news,
            SimpleNamespace(id=missing_comment_id, content="Note one"),
            author,
            locale="en",
        )
        == 1
    )
    assert captured_payloads[0]["news_title"] is None
    missing_row = (
        await db_session.execute(
            select(Notification).where(
                Notification.dedupe_key == f"news.comment:{missing_comment_id}"
            )
        )
    ).scalar_one()
    assert missing_row.title_en == "New article comment"

    ws_comment_id = uuid4()
    ws_news = SimpleNamespace(id=uuid4(), title="   ", title_en=None)
    assert (
        await news_events.notify_about_comment(
            db_session,
            ws_news,
            SimpleNamespace(id=ws_comment_id, content="Note two"),
            author,
            locale="en",
        )
        == 1
    )
    assert not str(captured_payloads[1]["news_title"] or "").strip()
    ws_row = (
        await db_session.execute(
            select(Notification).where(
                Notification.dedupe_key == f"news.comment:{ws_comment_id}"
            )
        )
    ).scalar_one()
    assert ws_row.title_en == "New article comment"

    monkeypatch.setattr(
        news_events,
        "render_notification_template",
        lambda *_args, **_kwargs: None,
    )
    ignored_comment_id = uuid4()
    assert (
        await news_events.notify_about_comment(
            db_session,
            ws_news,
            SimpleNamespace(id=ignored_comment_id, content="Note three"),
            author,
            locale="en",
        )
        == 0
    )
    ignored_row = (
        await db_session.execute(
            select(Notification).where(
                Notification.dedupe_key == f"news.comment:{ignored_comment_id}"
            )
        )
    ).scalar_one_or_none()
    assert ignored_row is None
