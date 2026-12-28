from __future__ import annotations

from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import UUID, uuid4

import pytest

from app.services.notifications import news_events


def _news(**overrides: object) -> SimpleNamespace:
    values: dict[str, object] = {
        "id": uuid4(),
        "title": "Заголовок",
        "title_en": "Headline",
        "content": "Подробное содержание новости",
        "content_en": "Detailed news content",
    }
    values.update(overrides)
    return SimpleNamespace(**values)


def _event(**overrides: object) -> SimpleNamespace:
    values: dict[str, object] = {
        "id": uuid4(),
        "title": "Событие",
        "title_en": "Event",
        "description": "Описание",
        "description_en": "Description",
        "about": "О событии",
        "about_en": "About event",
        "location": "Аудитория 1",
        "location_en": "Room 1",
        "event_type": "Лекция",
        "event_type_en": "Lecture",
        "speaker": "Speaker",
        "starts_at": datetime.now(UTC) + timedelta(hours=1),
    }
    values.update(overrides)
    return SimpleNamespace(**values)


@pytest.mark.asyncio
async def test_news_default_template_and_empty_audience_paths() -> None:
    news = _news(
        id=None,
        title=None,
        title_en=None,
        content=None,
        content_en="   ",
    )
    with (
        patch.object(
            news_events,
            "resolve_locale",
            side_effect=lambda locale=None: locale or "ru",
        ),
        patch.object(news_events, "render_notification_template", return_value=None),
        patch.object(news_events, "translate", return_value=""),
        patch.object(news_events, "_fetch_active_user_ids", AsyncMock(return_value=[])),
    ):
        result = await news_events.notify_about_news(AsyncMock(), news, locale=None)
    assert result == 0


@pytest.mark.asyncio
async def test_news_template_data_and_payload_filtering() -> None:
    news = _news(id=None, title="  ", title_en=None, content="Summary", content_en=None)
    create = AsyncMock(return_value=4)
    template = {
        "title": "Template title",
        "body": "Template body",
        "url": "",
        "tag": "",
        "data": ["not-a-mapping"],
    }
    with (
        patch.object(news_events, "resolve_locale", return_value="en"),
        patch.object(
            news_events, "render_notification_template", return_value=template
        ),
        patch.object(
            news_events, "_fetch_active_user_ids", AsyncMock(return_value=[uuid4()])
        ),
        patch.object(
            news_events,
            "_unnotified_user_ids",
            AsyncMock(side_effect=lambda _db, _key, candidate_ids: candidate_ids),
        ),
        patch.object(news_events, "create_notifications_for_users", create),
    ):
        result = await news_events.notify_about_news(AsyncMock(), news, locale="en")
    assert result == 4
    assert create.await_args.kwargs["url"] == "/news"
    assert create.await_args.kwargs["tag"] == "news"
    assert create.await_args.kwargs["payload_data"]["category"] == "news"
    assert create.await_args.kwargs["payload_data"]["summary"] == "Summary"


@pytest.mark.asyncio
async def test_event_default_template_covers_optional_details() -> None:
    event = _event(
        id=None,
        title=None,
        title_en=None,
        description=None,
        description_en=None,
        about=None,
        about_en=None,
        location=None,
        location_en=None,
        event_type=None,
        event_type_en=None,
        speaker=None,
        starts_at=datetime(2026, 6, 1, 12, 0),
    )
    create = AsyncMock(return_value=2)
    with (
        patch.object(news_events, "normalize_locale", return_value="en"),
        patch.object(news_events, "render_notification_template", return_value=None),
        patch.object(
            news_events, "_fetch_active_user_ids", AsyncMock(return_value=[uuid4()])
        ),
        patch.object(
            news_events,
            "_unnotified_user_ids",
            AsyncMock(side_effect=lambda _db, _key, candidate_ids: candidate_ids),
        ),
        patch.object(news_events, "create_notifications_for_users", create),
    ):
        result = await news_events.notify_about_event(AsyncMock(), event, locale="en")
    assert result == 2
    assert create.await_args.kwargs["url"] == "/events"
    assert create.await_args.kwargs["tag"] == "event"


@pytest.mark.asyncio
async def test_event_template_mapping_and_empty_audience() -> None:
    event = _event()
    template = {
        "title": "Template event",
        "body": "Template body",
        "url": "/custom-event",
        "tag": "custom-tag",
        "data": {"custom": "value"},
    }
    create = AsyncMock(return_value=3)
    with (
        patch.object(news_events, "normalize_locale", return_value="ru"),
        patch.object(
            news_events, "render_notification_template", return_value=template
        ),
        patch.object(
            news_events, "_fetch_active_user_ids", AsyncMock(return_value=[uuid4()])
        ),
        patch.object(
            news_events,
            "_unnotified_user_ids",
            AsyncMock(side_effect=lambda _db, _key, candidate_ids: candidate_ids),
        ),
        patch.object(news_events, "create_notifications_for_users", create),
    ):
        result = await news_events.notify_about_event(AsyncMock(), event, locale="ru")
    assert result == 3
    assert create.await_args.kwargs["url"] == "/custom-event"
    assert create.await_args.kwargs["payload_data"]["custom"] == "value"

    with (
        patch.object(news_events, "normalize_locale", return_value="ru"),
        patch.object(news_events, "render_notification_template", return_value=None),
        patch.object(news_events, "_fetch_active_user_ids", AsyncMock(return_value=[])),
    ):
        assert await news_events.notify_about_event(AsyncMock(), event) == 0

    empty_template = {"title": "", "body": "", "url": "", "tag": ""}
    with (
        patch.object(news_events, "normalize_locale", return_value="ru"),
        patch.object(
            news_events,
            "render_notification_template",
            return_value=empty_template,
        ),
        patch.object(news_events, "translate", return_value=""),
        patch.object(news_events, "_fetch_active_user_ids", AsyncMock(return_value=[])),
    ):
        assert await news_events.notify_about_event(AsyncMock(), event) == 0


@pytest.mark.asyncio
async def test_unnotified_user_ids_skips_dedupe_when_no_work_is_needed() -> None:
    candidates = [uuid4(), uuid4()]
    db = AsyncMock()
    with patch.object(
        news_events, "lock_notification_dedupe", new_callable=AsyncMock
    ) as lock:
        assert (
            await news_events._unnotified_user_ids(db, None, candidates) == candidates
        )
        assert (
            await news_events._unnotified_user_ids(db, "news.created:empty", []) == []
        )

    lock.assert_not_awaited()
    db.execute.assert_not_awaited()


@pytest.mark.asyncio
async def test_event_notification_times_use_campus_timezone(monkeypatch) -> None:
    """Event notifications show start times in the campus zone, not the host's."""
    from app.core.config import settings as app_settings

    # +14:00 is unlikely to match the host zone, so a host-local conversion fails.
    monkeypatch.setattr(app_settings, "campus_timezone", "Pacific/Kiritimati")
    event = _event(starts_at=datetime(2026, 10, 18, 12, 0, tzinfo=UTC))
    render = MagicMock(return_value=None)
    with (
        patch.object(news_events, "normalize_locale", return_value="en"),
        patch.object(news_events, "render_notification_template", render),
        patch.object(
            news_events, "_fetch_active_user_ids", AsyncMock(return_value=[uuid4()])
        ),
        patch.object(
            news_events,
            "_unnotified_user_ids",
            AsyncMock(side_effect=lambda _db, _key, candidate_ids: candidate_ids),
        ),
        patch.object(
            news_events, "create_notifications_for_users", AsyncMock(return_value=1)
        ),
    ):
        await news_events.notify_about_event(AsyncMock(), event, locale="en")

    # One call per language, made in the order of a set: pick each by its locale.
    assert {
        call.kwargs["locale"]: (call.args[1]["date"], call.args[1]["time"])
        for call in render.call_args_list
    } == {"en": ("Oct 19", "02:00"), "ru": ("19.10", "02:00")}


def test_campus_timezone_falls_back_to_utc_on_invalid_zone(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from zoneinfo import ZoneInfo

    from app.core.config import settings as app_settings
    from app.services.notification_templates import _campus_timezone

    monkeypatch.setattr(app_settings, "campus_timezone", "Invalid/Zone")
    assert _campus_timezone() == ZoneInfo("UTC")

    monkeypatch.setattr(app_settings, "campus_timezone", None)
    assert _campus_timezone() == ZoneInfo("UTC")


# ---------------------------------------------------------------------------
# the complete notification built for a news item, an event and a comment
# ---------------------------------------------------------------------------

_ID = UUID(int=7)
_PLAIN_ID = "00000000-0000-0000-0000-000000000007"
_NEWS_URL = f"/news/{_PLAIN_ID}"
_EVENT_URL = f"/events/{_PLAIN_ID}"


class _Outbox:
    """What the module hands over, with the audience and templates it asked for."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.create = AsyncMock(return_value=1)
        self.templates: list[tuple[str, dict[str, object], str | None]] = []
        self.dedupe_keys: list[str | None] = []
        self.template: object = "real"
        render = news_events.render_notification_template

        def record(name, payload, *, locale=None):
            self.templates.append((name, dict(payload), locale))
            if self.template == "real":
                return render(name, payload, locale=locale)
            return self.template

        async def keep(db, dedupe_key, user_ids):
            self.dedupe_keys.append(dedupe_key)
            return list(user_ids)

        monkeypatch.setattr(news_events, "render_notification_template", record)
        monkeypatch.setattr(news_events, "create_notifications_for_users", self.create)
        monkeypatch.setattr(news_events, "_unnotified_user_ids", keep)
        monkeypatch.setattr(
            news_events, "_fetch_active_user_ids", AsyncMock(return_value=["member"])
        )
        monkeypatch.setattr(
            "app.services.notifications.core._fetch_admin_ids",
            AsyncMock(return_value=["admin"]),
        )
        monkeypatch.setattr(news_events.settings, "campus_timezone", "Europe/Moscow")

    @property
    def sent(self) -> dict[str, object]:
        return self.create.await_args.kwargs


@pytest.fixture
def outbox(monkeypatch: pytest.MonkeyPatch) -> _Outbox:
    return _Outbox(monkeypatch)


def _full_news(**overrides: object) -> SimpleNamespace:
    values: dict[str, object] = {
        "id": _ID,
        "title": "Заголовок",
        "title_en": "Headline",
        "content": "Текст",
        "content_en": "Text",
    }
    values.update(overrides)
    return SimpleNamespace(**values)


def _full_event(**overrides: object) -> SimpleNamespace:
    values: dict[str, object] = {
        "id": _ID,
        "title": "Событие",
        "title_en": "Event",
        "description": "Описание",
        "description_en": "Description",
        "about": "О нём",
        "about_en": "About",
        "location": "Зал",
        "location_en": "Hall",
        "event_type": "Лекция",
        "event_type_en": "Lecture",
        "speaker": "Ann",
        "starts_at": datetime(2026, 6, 1, 9, 30, tzinfo=UTC),
    }
    values.update(overrides)
    return SimpleNamespace(**values)


def _bare_event(**overrides: object) -> SimpleNamespace:
    empty = dict.fromkeys(
        (
            "title",
            "title_en",
            "description",
            "description_en",
            "about",
            "about_en",
            "location",
            "location_en",
            "event_type",
            "event_type_en",
            "speaker",
        )
    )
    return _full_event(**{**empty, **overrides})


@pytest.mark.parametrize("template", ["real", None])
async def test_a_news_item_is_sent_with_both_languages(outbox, template) -> None:
    outbox.template = template

    assert await news_events.notify_about_news(None, _full_news(), locale="ru") == 1

    assert outbox.sent == {
        "title": "Новость: Заголовок",
        "body": "Текст",
        "title_translations": {
            "ru": "Новость: Заголовок",
            "en": "New article: Headline",
        },
        "body_translations": {"ru": "Текст", "en": "Text"},
        "type": "news.new",
        "url": _NEWS_URL,
        "tag": f"news:{_PLAIN_ID}",
        "payload_data": {
            "url": _NEWS_URL,
            "category": "news",
            "newsId": _PLAIN_ID,
            "headline": "Заголовок",
            "summary": "Текст",
        },
        "user_ids": ["member"],
        "topic": "news.published",
        "dedupe_key": f"news.created:{_PLAIN_ID}",
        "push_via_outbox_only": True,
    }
    assert outbox.dedupe_keys == [f"news.created:{_PLAIN_ID}"]
    assert outbox.templates[0] == (
        "news.new",
        {"headline": "Заголовок", "summary": "Текст", "id": _ID, "url": _NEWS_URL},
        "ru",
    )


async def test_the_requested_language_is_used_for_the_main_text(outbox) -> None:
    await news_events.notify_about_news(None, _full_news(), locale="en")

    assert (outbox.sent["title"], outbox.sent["body"]) == (
        "New article: Headline",
        "Text",
    )
    assert outbox.sent["payload_data"]["headline"] == "Headline"


async def test_what_an_operator_template_says_wins_over_the_defaults(outbox) -> None:
    outbox.template = {
        "title": "T",
        "body": "B",
        "url": "/from-template",
        "tag": "template-tag",
        "data": {
            "headline": "H",
            "summary": "S",
            "url": "/kept",
            "category": "kept",
            "newsId": "replaced",
            "empty": "",
            "none": None,
        },
    }

    await news_events.notify_about_news(None, _full_news(), locale="ru")

    assert (outbox.sent["title"], outbox.sent["body"]) == ("T", "B")
    assert outbox.sent["title_translations"] == {"ru": "T", "en": "T"}
    assert outbox.sent["body_translations"] == {"ru": "B", "en": "B"}
    assert (outbox.sent["url"], outbox.sent["tag"]) == (
        "/from-template",
        "template-tag",
    )
    assert outbox.sent["payload_data"] == {
        "headline": "H",
        "summary": "S",
        "url": "/kept",
        "category": "kept",
        "newsId": _PLAIN_ID,
    }


@pytest.mark.parametrize(
    ("overrides", "ru", "en"),
    [
        ({"title_en": None, "content_en": "  "}, "Заголовок", "Заголовок"),
        ({"title": " ", "content": None}, "Headline", "Headline"),
    ],
    ids=["russian-only", "english-only"],
)
async def test_a_missing_language_of_a_news_item_falls_back_to_the_other(
    outbox, overrides, ru, en
) -> None:
    await news_events.notify_about_news(None, _full_news(**overrides), locale="ru")

    assert outbox.sent["title_translations"] == {
        "ru": f"Новость: {ru}",
        "en": f"New article: {en}",
    }
    body = "Текст" if ru == "Заголовок" else "Text"
    assert outbox.sent["body_translations"] == {"ru": body, "en": body}


async def test_a_news_item_without_texts_or_id_uses_the_generic_wording(
    outbox,
) -> None:
    outbox.template = None
    empty = _full_news(
        id=None, title=None, title_en=None, content=None, content_en=None
    )

    await news_events.notify_about_news(None, empty, locale="ru")

    assert outbox.sent["title_translations"] == {
        "ru": "Новая публикация",
        "en": "New article",
    }
    assert outbox.sent["body_translations"] == {
        "ru": "Откройте новость, чтобы узнать подробности.",
        "en": "Open the article to learn more.",
    }
    assert (outbox.sent["url"], outbox.sent["tag"], outbox.sent["dedupe_key"]) == (
        "/news",
        "news",
        None,
    )
    assert outbox.sent["payload_data"] == {"url": "/news", "category": "news"}


async def test_a_long_news_summary_is_cut_to_220_characters(outbox) -> None:
    await news_events.notify_about_news(
        None, _full_news(content="word " * 80), locale="ru"
    )

    assert outbox.sent["body"] == "word " * 43 + "word…"


@pytest.mark.parametrize("template", ["real", None])
async def test_an_event_is_sent_with_both_languages_in_campus_time(
    outbox, template
) -> None:
    outbox.template = template

    assert await news_events.notify_about_event(None, _full_event(), locale="ru") == 1

    russian = "Описание\n01.06 · 12:30 · Зал · Ann · Лекция"
    assert outbox.sent == {
        "title": "Новое мероприятие: Событие",
        "body": russian,
        "title_translations": {
            "ru": "Новое мероприятие: Событие",
            "en": "New event: Event",
        },
        "body_translations": {
            "ru": russian,
            "en": "Description\nJun 1 · 12:30 · Hall · Ann · Lecture",
        },
        "type": "events.new",
        "url": _EVENT_URL,
        "tag": f"event:{_PLAIN_ID}",
        "payload_data": {
            "url": _EVENT_URL,
            "category": "events",
            "eventId": _PLAIN_ID,
            "title": "Событие",
            "summary": "Описание",
            "location": "Зал",
            "speaker": "Ann",
            "eventType": "Лекция",
            "startText": "01.06 · 12:30",
            "startsAt": "2026-06-01T09:30:00+00:00",
        },
        "user_ids": ["member"],
        "topic": "events.published",
        "dedupe_key": f"events.created:{_PLAIN_ID}",
        "push_via_outbox_only": True,
    }
    assert outbox.dedupe_keys == [f"events.created:{_PLAIN_ID}"]
    assert outbox.templates[0] == (
        "events.new",
        {
            "title": "Событие",
            "summary": "Описание",
            "location": "Зал",
            "speaker": "Ann",
            "event_type": "Лекция",
            "starts_at": "2026-06-01T09:30:00+00:00",
            "date": "01.06",
            "time": "12:30",
            "url": _EVENT_URL,
            "id": _ID,
        },
        "ru",
    )


async def test_an_event_without_a_description_is_summarised_from_its_about_text(
    outbox,
) -> None:
    event = _full_event(description=None, description_en=None)

    await news_events.notify_about_event(None, event, locale="en")

    assert outbox.sent["title"] == "New event: Event"
    assert outbox.sent["payload_data"]["summary"] == "About"


async def test_an_event_with_nothing_but_a_time_uses_the_generic_wording(
    outbox,
) -> None:
    outbox.template = None

    await news_events.notify_about_event(None, _bare_event(id=None), locale="en")

    assert outbox.sent["title_translations"] == {
        "ru": "Новое мероприятие",
        "en": "New event",
    }
    assert outbox.sent["body"] == "Jun 1 · 12:30"
    assert (outbox.sent["url"], outbox.sent["tag"], outbox.sent["dedupe_key"]) == (
        "/events",
        "event",
        None,
    )
    assert outbox.sent["payload_data"] == {
        "url": "/events",
        "category": "events",
        "startText": "Jun 1 · 12:30",
        "startsAt": "2026-06-01T09:30:00+00:00",
    }


async def test_what_an_operator_template_says_about_an_event_wins(outbox) -> None:
    kept = {
        "title": "t",
        "summary": "s",
        "location": "l",
        "speaker": "p",
        "eventType": "k",
        "startsAt": "a",
        "startText": "x",
        "url": "/kept",
        "category": "kept",
    }
    outbox.template = {
        "title": "T",
        "body": "B",
        "url": "/from-template",
        "tag": "template-tag",
        "data": {**kept, "eventId": "replaced", "empty": ""},
    }

    await news_events.notify_about_event(None, _full_event(), locale="ru")

    assert (outbox.sent["title"], outbox.sent["body"]) == ("T", "B")
    assert outbox.sent["title_translations"] == {"ru": "T", "en": "T"}
    assert outbox.sent["body_translations"] == {"ru": "B", "en": "B"}
    assert (outbox.sent["url"], outbox.sent["tag"]) == (
        "/from-template",
        "template-tag",
    )
    assert outbox.sent["payload_data"] == {**kept, "eventId": _PLAIN_ID}


@pytest.mark.parametrize("template", ["real", None])
async def test_the_language_of_an_event_title_falls_back_to_the_other(
    outbox, template
) -> None:
    outbox.template = template

    await news_events.notify_about_event(
        None, _full_event(title=None, title_en="Only"), locale="ru"
    )

    assert outbox.sent["title"] == "Новое мероприятие: Only"


def _comment_parts(**news_overrides: object):
    return (
        _full_news(**news_overrides),
        SimpleNamespace(id=_ID, content="Comment"),
        SimpleNamespace(id=_ID, profile=SimpleNamespace(full_name="Ann Lee")),
    )


async def test_a_comment_is_announced_to_the_administrators(outbox) -> None:
    news, comment, author = _comment_parts()

    assert (
        await news_events.notify_about_comment(None, news, comment, author, locale="en")
        == 1
    )

    assert outbox.sent == {
        "title": "Comment on article: Headline",
        "body": "Comment\nComment from Ann Lee",
        "title_translations": {
            "ru": "Комментарий к новости: Заголовок",
            "en": "Comment on article: Headline",
        },
        "body_translations": {
            "ru": "Comment\nКомментарий от Ann Lee",
            "en": "Comment\nComment from Ann Lee",
        },
        "type": "news.comment",
        "url": _NEWS_URL,
        "tag": f"news-comment:{_PLAIN_ID}",
        "payload_data": {"url": _NEWS_URL, "category": "news", "newsId": _PLAIN_ID},
        "user_ids": ["admin"],
        "topic": "news.published",
        "dedupe_key": f"news.comment:{_PLAIN_ID}",
        "push_via_outbox_only": True,
    }
    assert outbox.dedupe_keys == [f"news.comment:{_PLAIN_ID}"]
    assert outbox.templates == [
        (
            "news.comment",
            {
                "news_title": "Headline",
                "comment_body": "Comment",
                "user_name": "Ann Lee",
                "news_id": _ID,
            },
            "en",
        ),
        (
            "news.comment",
            {
                "news_title": "Заголовок",
                "comment_body": "Comment",
                "user_name": "Ann Lee",
                "news_id": _ID,
            },
            "ru",
        ),
    ]


async def test_a_comment_without_an_id_is_not_deduplicated(outbox) -> None:
    news, comment, author = _comment_parts()
    comment.id = None
    outbox.template = {"title": "T", "body": "B", "url": "/u", "tag": "g"}

    await news_events.notify_about_comment(None, news, comment, author, locale="ru")

    assert outbox.sent["dedupe_key"] is None
    assert outbox.sent["payload_data"] == {}


async def test_no_administrator_means_no_comment_notification(
    outbox, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        "app.services.notifications.core._fetch_admin_ids",
        AsyncMock(return_value=[]),
    )

    assert await news_events.notify_about_comment(None, *_comment_parts()) == 0
    outbox.create.assert_not_awaited()


async def test_a_comment_names_the_article_in_the_requested_language(outbox) -> None:
    await news_events.notify_about_comment(None, *_comment_parts(), locale="ru")

    assert outbox.templates[0][1]["news_title"] == "Заголовок"
