"""Texts a person receives are written in that person's language."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException

from app.core.localization import format_day_month, translate
from app.services.chat import notification_service
from app.services.notification_templates import render_notification_template


@pytest.mark.parametrize(
    ("locale", "expected"),
    [("ru", "05.03"), ("en", "Mar 5"), (None, "Mar 5"), ("de", "Mar 5")],
)
def test_day_and_month_follow_the_reader(locale: str | None, expected: str) -> None:
    assert format_day_month(datetime(2026, 3, 5), locale=locale) == expected


def test_english_month_abbreviations_cover_all_twelve_months() -> None:
    months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split()
    actual = [
        format_day_month(datetime(2026, month, 7), locale="en")
        for month in range(1, 13)
    ]
    assert actual == [f"{name} 7" for name in months]


@pytest.mark.parametrize("scenario", ["schedule.reminder", "events.new"])
@pytest.mark.parametrize(("locale", "day"), [("ru", "05.03"), ("en", "Mar 5")])
def test_notification_bodies_write_the_date_for_the_reader(
    scenario: str, locale: str, day: str
) -> None:
    rendered = render_notification_template(
        scenario,
        {"starts_at": datetime(2026, 3, 5, 11, 30, tzinfo=UTC).isoformat()},
        locale=locale,
    )

    assert rendered is not None
    assert f"{day} · " in rendered["body"]


@pytest.mark.parametrize(
    ("chat_type", "locale", "title", "body"),
    [
        ("direct", "ru", "Пользователь", "hi"),
        ("direct", "en", "User", "hi"),
        ("group", "ru", "Групповой чат", "Пользователь: hi"),
        ("group", "en", "Group", "User: hi"),
    ],
)
@pytest.mark.asyncio
async def test_chat_notification_names_a_nameless_sender_per_language(
    chat_type: str, locale: str, title: str, body: str
) -> None:
    service = notification_service.ChatNotificationService(MagicMock())
    message = SimpleNamespace(
        id=uuid.uuid4(), chat_id=uuid.uuid4(), sender_id=uuid.uuid4(), content="hi"
    )
    sender = SimpleNamespace(id=message.sender_id, profile=None)
    recipient = SimpleNamespace(id=uuid.uuid4())
    create = AsyncMock()

    with (
        patch.object(
            notification_service, "build_presence_map", AsyncMock(return_value={})
        ),
        patch.object(notification_service, "serialize_message", return_value={}),
        patch.object(notification_service, "lock_notification_dedupe", AsyncMock()),
        patch.object(
            notification_service, "_already_notified", AsyncMock(return_value=set())
        ),
        patch.object(notification_service, "create_notifications_for_users", create),
    ):
        frame = await service.prepare_new_message_notifications(
            message, [sender, recipient], sender, chat_type=chat_type
        )

    assert frame == {
        "type": "new_message",
        "chat_id": str(message.chat_id),
        "message": {},
    }
    sent = create.await_args.kwargs
    assert sent["title_translations"][locale] == title
    assert sent["body_translations"][locale] == body


@pytest.mark.parametrize(
    ("key", "ru", "en"),
    [
        ("notifications.news.title", "Новая публикация", "New article"),
        (
            "errors.push.not_configured",
            "Push-уведомления не настроены",
            "Web push is not configured",
        ),
        (
            "validation.dnd.times_required",
            "Укажите время начала и окончания тихих часов",
            "Provide both start and end times for quiet hours",
        ),
        (
            "errors.schedule.conflict",
            "Запись расписания конфликтует с существующим занятием",
            "Schedule entry conflicts with an existing lesson",
        ),
    ],
)
def test_reworded_server_texts(key: str, ru: str, en: str) -> None:
    assert translate(key, locale="ru") == ru
    assert translate(key, locale="en") == en


@pytest.mark.parametrize("locale", ["ru", "en"])
def test_an_unknown_create_failure_has_no_unfilled_placeholder(locale: str) -> None:
    assert "{" not in translate("errors.users.create_failed", locale=locale)


@pytest.mark.parametrize(
    ("locale", "detail"),
    [("ru", "Неподдерживаемый тип файла"), ("en", "Unsupported media type")],
)
@pytest.mark.asyncio
async def test_an_undecodable_image_is_refused_in_the_callers_language(
    locale: str, detail: str
) -> None:
    from app.utils import files

    with (
        patch.object(files, "_read_limited", AsyncMock(return_value=b"\x89PNG")),
        patch.object(files, "_detect_image_mime", return_value="image/png"),
        patch.object(
            files, "optimize_image", side_effect=ValueError("Invalid image data")
        ),
        pytest.raises(HTTPException) as refused,
    ):
        await files.save_image(
            SimpleNamespace(content_type="image/png"),
            "avatars",
            "user",
            locale=locale,
        )

    assert refused.value.status_code == 415
    assert refused.value.detail == detail


@pytest.mark.parametrize(("locale", "name"), [("ru", "Пользователь"), ("en", "User")])
def test_a_nameless_comment_author_is_named_for_the_reader(
    locale: str, name: str
) -> None:
    from app.api.news import _comment_author_name

    assert _comment_author_name(SimpleNamespace(profile=None), locale) == name


@pytest.mark.asyncio
async def test_avatar_upload_is_refused_in_the_callers_language() -> None:
    from app.services.user import media_service

    service = media_service.UserMediaService.__new__(media_service.UserMediaService)
    service.repo = MagicMock()
    service.repo.get_orm_for_update_with_relations = AsyncMock(
        return_value=SimpleNamespace(profile=None)
    )
    upload = AsyncMock(side_effect=HTTPException(status_code=415))

    with (
        patch.object(media_service, "save_upload", upload),
        pytest.raises(HTTPException),
    ):
        await service.upload_avatar(
            SimpleNamespace(id=uuid.uuid4()), MagicMock(), locale="ru"
        )

    assert upload.await_args.kwargs["locale"] == "ru"


@pytest.mark.parametrize(
    ("locale", "query_detail", "cursor_detail"),
    [
        (
            "ru",
            "Некорректный запрос списка «Мои мероприятия»",
            "Некорректный курсор",
        ),
        ("en", "Invalid My-events query", "Invalid cursor"),
    ],
)
def test_my_events_refusals_are_translated(
    locale: str, query_detail: str, cursor_detail: str
) -> None:
    assert translate("errors.events.invalid_my_query", locale=locale) == query_detail
    assert translate("errors.notifications.bad_cursor", locale=locale) == cursor_detail
