"""Behavioral tests for notification template builders, aliases, and localization."""

from __future__ import annotations

import pytest

from app.services import notification_templates
from app.services.notification_templates import (
    ScenarioContext,
    render_notification_template,
)

_LONG_TEXT = "word " * 44 + "x"
_SHORTENED_220 = "word " * 43 + "word…"


def _render_required(
    notification_type: str,
    payload: dict[str, object],
    *,
    locale: str = "ru",
) -> dict[str, object]:
    rendered = render_notification_template(notification_type, payload, locale=locale)
    assert rendered is not None
    return rendered


@pytest.mark.parametrize("room_value", ["Ауд. 305", "Ауд 305"])
def test_room_label_prefixes_do_not_double_russian_prefix(room_value: str) -> None:
    rendered = _render_required("schedule.change", {"room": room_value}, locale="ru")

    assert rendered["body"] == room_value


@pytest.mark.parametrize(
    ("timezone_name", "expected_start_text"),
    [
        ("Asia/Tokyo", "10.05 · 19:30"),
        ("America/New_York", "10.05 · 06:30"),
    ],
)
def test_schedule_reminder_converts_utc_timestamp_to_campus_timezone(
    monkeypatch: pytest.MonkeyPatch,
    timezone_name: str,
    expected_start_text: str,
) -> None:
    monkeypatch.setattr(
        notification_templates.settings, "campus_timezone", timezone_name
    )

    rendered = _render_required(
        "schedule.reminder",
        {"starts_at": "2026-05-10T10:30:00Z"},
        locale="ru",
    )
    data = rendered["data"]
    assert isinstance(data, dict)
    assert data["startText"] == expected_start_text
    assert data["startsAt"] == "2026-05-10T10:30:00+00:00"


@pytest.mark.parametrize("notification_type", ["schedule.reminder", "events.new"])
def test_iso_timestamp_in_time_is_shown_as_campus_time(
    monkeypatch: pytest.MonkeyPatch,
    notification_type: str,
) -> None:
    monkeypatch.setattr(
        notification_templates.settings, "campus_timezone", "Asia/Tokyo"
    )

    rendered = _render_required(
        notification_type, {"time": "2026-05-10T10:30:00Z"}, locale="ru"
    )

    data = rendered["data"]
    assert isinstance(data, dict)
    assert data["startText"] == "10.05 · 19:30"
    assert "2026-05-10" not in str(rendered["body"])


@pytest.mark.parametrize("notification_type", ["schedule.reminder", "events.new"])
@pytest.mark.parametrize(
    ("raw_time", "shown"),
    [
        ("09:00", "09:00"),
        ("09:00–10:30", "09:00–10:30"),
        ("2026-05-10T10:30:00+02:00", "17:30"),
        ("2026-05-10 10:30", "19:30"),
        ("2026-09-28", "2026-09-28"),
        ("20260928", "20260928"),
        ("2026-09-28Z", "2026-09-28Z"),
        ("2026-09-28+03:00", "2026-09-28+03:00"),
        (930, "930"),
    ],
)
def test_only_a_time_of_day_in_time_is_converted(
    monkeypatch: pytest.MonkeyPatch,
    notification_type: str,
    raw_time: object,
    shown: str,
) -> None:
    monkeypatch.setattr(
        notification_templates.settings, "campus_timezone", "Asia/Tokyo"
    )

    rendered = _render_required(
        notification_type, {"date": "10.05", "time": raw_time}, locale="ru"
    )

    data = rendered["data"]
    assert isinstance(data, dict)
    assert data["startText"] == f"10.05 · {shown}"


@pytest.mark.parametrize("notification_type", ["schedule.reminder", "events.new"])
def test_empty_time_adds_no_start_line(notification_type: str) -> None:
    rendered = _render_required(notification_type, {"time": ""}, locale="ru")

    data = rendered["data"]
    assert isinstance(data, dict)
    assert "startText" not in data
    assert "startsAt" not in data


def test_schedule_change_keeps_the_time_as_written(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        notification_templates.settings, "campus_timezone", "Asia/Tokyo"
    )

    rendered = _render_required(
        "schedule.change", {"time": "2026-05-10T10:30:00Z"}, locale="ru"
    )

    assert rendered["body"] == "2026-05-10T10:30:00Z"


def test_scenario_context_get_url_defaults_to_root() -> None:
    assert ScenarioContext({}).get_url("url") == "/"


def test_schedule_change_full_and_empty_russian_payloads() -> None:
    empty = _render_required("schedule.change", {}, locale="ru")
    assert empty == {
        "title": "Изменение занятия",
        "body": "Проверьте расписание для актуальной информации.",
        "icon": "/maskable-icon-192.png",
        "badge": "/maskable-icon-192.png",
        "tag": "schedule-change",
        "renotify": True,
        "requireInteraction": False,
        "url": "/schedule",
        "topic": "schedule",
        "data": {"url": "/schedule", "category": "schedule"},
    }

    full = _render_required(
        "schedule.change",
        {
            "subject": "Алгебра",
            "group": "ИВТ-101",
            "summary": "Перенос",
            "comment": "Второй корпус",
            "teacher": "Иванов",
            "date": "10.05",
            "time": "10:30",
            "room": "305",
            "url": "/schedule/42",
            "lesson_id": "42",
        },
        locale="ru",
    )
    assert full == {
        "title": "Изменение занятия: Алгебра",
        "body": "Перенос\nВторой корпус\n10.05 10:30 · ауд. 305 · Иванов · ИВТ-101",
        "icon": "/maskable-icon-192.png",
        "badge": "/maskable-icon-192.png",
        "tag": "schedule-change:42",
        "renotify": True,
        "requireInteraction": False,
        "url": "/schedule/42",
        "topic": "schedule",
        "data": {
            "url": "/schedule/42",
            "category": "schedule",
            "subject": "Алгебра",
            "group": "ИВТ-101",
            "lessonId": "42",
        },
    }


@pytest.mark.parametrize(
    ("key", "value", "expected_title", "expected_body", "expected_data_key"),
    [
        ("subject_name", "Физика", "Изменение занятия: Физика", None, "subject"),
        ("title", "Химия", "Изменение занятия: Химия", None, "subject"),
        ("name", "История", "Изменение занятия: История", None, "subject"),
        ("group_name", "ПИ-201", None, "ПИ-201", "group"),
        ("group_title", "ПИ-202", None, "ПИ-202", "group"),
        ("change", "Отмена", None, "Отмена", None),
        ("status", "Обновлено", None, "Обновлено", None),
        ("state", "Перенесено", None, "Перенесено", None),
        ("note", "Заметка", None, "Заметка", None),
        ("details", "Подробности", None, "Подробности", None),
        ("lecturer", "Петров", None, "Петров", None),
        ("professor", "Сидоров", None, "Сидоров", None),
        ("day", "12.05", None, "12.05", None),
        ("date_text", "13.05", None, "13.05", None),
        ("start_time", "09:00", None, "09:00", None),
        ("starts_at", "11:00", None, "11:00", None),
        ("start", "14:00", None, "14:00", None),
        ("auditory", "401", None, "ауд. 401", None),
        ("location", "402", None, "ауд. 402", None),
    ],
)
def test_schedule_change_resolves_field_aliases(
    key: str,
    value: str,
    expected_title: str | None,
    expected_body: str | None,
    expected_data_key: str | None,
) -> None:
    rendered = _render_required("schedule.change", {key: value}, locale="ru")
    data = rendered["data"]
    assert isinstance(data, dict)
    if expected_title is not None:
        assert rendered["title"] == expected_title
    if expected_body is not None:
        assert rendered["body"] == expected_body
    if expected_data_key is not None:
        assert data[expected_data_key] == value


@pytest.mark.parametrize("key", ["url", "link"])
def test_schedule_change_resolves_url_aliases(key: str) -> None:
    target = "/schedule/custom"
    rendered = _render_required("schedule.change", {key: target}, locale="ru")
    data = rendered["data"]
    assert isinstance(data, dict)
    assert rendered["url"] == target
    assert data["url"] == target


@pytest.mark.parametrize("key", ["lessonId", "scheduleId", "change_id", "changeId"])
def test_schedule_change_resolves_identifier_aliases(key: str) -> None:
    rendered = _render_required("schedule.change", {key: "77"}, locale="ru")
    data = rendered["data"]
    assert isinstance(data, dict)
    assert rendered["tag"] == "schedule-change:77"
    assert data["lessonId"] == "77"


def test_schedule_reminder_full_empty_and_html_room_payloads(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(notification_templates.settings, "campus_timezone", "UTC")

    empty = _render_required("schedule.reminder", {}, locale="ru")
    assert empty == {
        "title": "Скоро занятие",
        "body": "Проверьте расписание для подробностей.",
        "icon": "/maskable-icon-192.png",
        "badge": "/maskable-icon-192.png",
        "tag": "schedule-reminder",
        "renotify": True,
        "requireInteraction": False,
        "url": "/schedule",
        "topic": "schedule",
        "data": {"url": "/schedule", "category": "schedule"},
    }

    full = _render_required(
        "schedule.reminder",
        {
            "subject": "Алгебра",
            "group": "ИВТ-101",
            "lesson_type": "Лекция",
            "teacher": "Иванов",
            "room": "305",
            "starts_at": "2026-05-10T10:30:00Z",
            "url": "/schedule/99",
            "lesson_id": "99",
        },
        locale="ru",
    )
    assert full == {
        "title": "Скоро занятие: Алгебра",
        "body": "Начало: 10.05 · 10:30\nЛекция · ауд. 305 · Иванов · ИВТ-101",
        "icon": "/maskable-icon-192.png",
        "badge": "/maskable-icon-192.png",
        "tag": "schedule-reminder:99",
        "renotify": True,
        "requireInteraction": False,
        "url": "/schedule/99",
        "topic": "schedule",
        "data": {
            "url": "/schedule/99",
            "category": "schedule",
            "lessonId": "99",
            "subject": "Алгебра",
            "group": "ИВТ-101",
            "lessonType": "Лекция",
            "teacher": "Иванов",
            "room": "ауд. 305",
            "startText": "10.05 · 10:30",
            "startsAt": "2026-05-10T10:30:00+00:00",
        },
    }

    html_room = _render_required("schedule.reminder", {"room": "<br>"}, locale="ru")
    html_data = html_room["data"]
    assert isinstance(html_data, dict)
    assert html_data["room"] == "<br>"


@pytest.mark.parametrize(
    ("key", "value", "expected_title", "expected_body", "expected_data_key"),
    [
        ("subject_name", "Физика", "Скоро занятие: Физика", None, "subject"),
        ("title", "Химия", "Скоро занятие: Химия", None, "subject"),
        ("name", "История", "Скоро занятие: История", None, "subject"),
        ("group", "ПИ-101", None, "ПИ-101", "group"),
        ("group_name", "ПИ-201", None, "ПИ-201", "group"),
        ("group_title", "ПИ-202", None, "ПИ-202", "group"),
        ("lesson_type", "Семинар", None, "Семинар", "lessonType"),
        ("type", "Практика", None, "Практика", "lessonType"),
        ("format", "Онлайн", None, "Онлайн", "lessonType"),
        ("teacher", "Иванов", None, "Иванов", "teacher"),
        ("lecturer", "Петров", None, "Петров", "teacher"),
        ("professor", "Сидоров", None, "Сидоров", "teacher"),
        ("auditory", "401", None, "ауд. 401", None),
        ("location", "402", None, "ауд. 402", None),
        ("date", "11.05", None, "Начало: 11.05", "startText"),
        ("day", "12.05", None, "Начало: 12.05", "startText"),
        ("date_text", "13.05", None, "Начало: 13.05", "startText"),
        ("time", "10:30", None, "Начало: 10:30", "startText"),
        ("start_time_text", "11:00", None, "Начало: 11:00", "startText"),
        ("start_text", "12:00", None, "Начало: 12:00", "startText"),
    ],
)
def test_schedule_reminder_resolves_field_aliases(
    key: str,
    value: str,
    expected_title: str | None,
    expected_body: str | None,
    expected_data_key: str | None,
) -> None:
    rendered = _render_required("schedule.reminder", {key: value}, locale="ru")
    data = rendered["data"]
    assert isinstance(data, dict)
    if expected_title is not None:
        assert rendered["title"] == expected_title
    if expected_body is not None:
        assert rendered["body"] == expected_body
    if expected_data_key is not None:
        assert data[expected_data_key] == value
    if key in {"auditory", "location"}:
        assert data["room"] == f"ауд. {value}"


@pytest.mark.parametrize("key", ["start_time", "startTime", "start", "time"])
def test_schedule_reminder_parses_iso_start_aliases(
    monkeypatch: pytest.MonkeyPatch,
    key: str,
) -> None:
    monkeypatch.setattr(notification_templates.settings, "campus_timezone", "UTC")

    rendered = _render_required(
        "schedule.reminder",
        {key: "2026-05-10T10:30:00Z"},
        locale="ru",
    )
    data = rendered["data"]
    assert isinstance(data, dict)
    assert data["startsAt"] == "2026-05-10T10:30:00+00:00"
    assert data["startText"] == "10.05 · 10:30"


@pytest.mark.parametrize("key", ["url", "link"])
def test_schedule_reminder_resolves_url_aliases(key: str) -> None:
    target = "/schedule/reminder"
    rendered = _render_required("schedule.reminder", {key: target}, locale="ru")
    data = rendered["data"]
    assert isinstance(data, dict)
    assert rendered["url"] == target
    assert data["url"] == target


@pytest.mark.parametrize("key", ["schedule_id", "lessonId", "scheduleId"])
def test_schedule_reminder_resolves_identifier_aliases(key: str) -> None:
    rendered = _render_required("schedule.reminder", {key: "88"}, locale="ru")
    data = rendered["data"]
    assert isinstance(data, dict)
    assert rendered["tag"] == "schedule-reminder:88"
    assert data["lessonId"] == "88"


def test_news_full_empty_and_truncation_payloads() -> None:
    empty = _render_required("news.new", {}, locale="ru")
    assert empty == {
        "title": "Новая публикация",
        "body": "Откройте новость, чтобы узнать подробности.",
        "icon": "/maskable-icon-192.png",
        "badge": "/maskable-icon-192.png",
        "tag": "news",
        "renotify": False,
        "requireInteraction": False,
        "url": "/news",
        "topic": "news",
        "data": {"url": "/news", "category": "news"},
    }

    full = _render_required(
        "news.new",
        {
            "headline": "Открытие",
            "summary": "Новый корпус",
            "author": "Пресс-служба",
            "url": "/news/12",
            "id": "12",
        },
        locale="ru",
    )
    assert full == {
        "title": "Новость: Открытие",
        "body": "Новый корпус\nПресс-служба",
        "icon": "/maskable-icon-192.png",
        "badge": "/maskable-icon-192.png",
        "tag": "news:12",
        "renotify": False,
        "requireInteraction": False,
        "url": "/news/12",
        "topic": "news",
        "data": {
            "url": "/news/12",
            "category": "news",
            "newsId": "12",
            "headline": "Открытие",
            "summary": "Новый корпус",
        },
    }

    truncated = _render_required("news.new", {"summary": _LONG_TEXT}, locale="ru")
    trunc_data = truncated["data"]
    assert isinstance(trunc_data, dict)
    assert trunc_data["summary"] == _SHORTENED_220
    assert truncated["body"] == _SHORTENED_220


@pytest.mark.parametrize(
    ("key", "value", "expected_title", "expected_body", "expected_data_key"),
    [
        ("title", "Анонс", "Новость: Анонс", None, "headline"),
        ("subject", "Событие", "Новость: Событие", None, "headline"),
        ("name", "Выпуск", "Новость: Выпуск", None, "headline"),
        ("body", "Текст новости", None, "Текст новости", "summary"),
        ("excerpt", "Кратко", None, "Кратко", "summary"),
        ("description", "Описание", None, "Описание", "summary"),
        ("source", "Редакция", None, "Редакция", None),
    ],
)
def test_news_resolves_field_aliases(
    key: str,
    value: str,
    expected_title: str | None,
    expected_body: str | None,
    expected_data_key: str | None,
) -> None:
    rendered = _render_required("news.new", {key: value}, locale="ru")
    data = rendered["data"]
    assert isinstance(data, dict)
    if expected_title is not None:
        assert rendered["title"] == expected_title
    if expected_body is not None:
        assert rendered["body"] == expected_body
    if expected_data_key is not None:
        assert data[expected_data_key] == value


@pytest.mark.parametrize("key", ["url", "link"])
def test_news_resolves_url_aliases(key: str) -> None:
    target = "/news/custom"
    rendered = _render_required("news.new", {key: target}, locale="ru")
    data = rendered["data"]
    assert isinstance(data, dict)
    assert rendered["url"] == target
    assert data["url"] == target


@pytest.mark.parametrize("key", ["slug", "news_id", "newsId"])
def test_news_resolves_identifier_aliases(key: str) -> None:
    rendered = _render_required("news.new", {key: "45"}, locale="ru")
    data = rendered["data"]
    assert isinstance(data, dict)
    assert rendered["tag"] == "news:45"
    assert data["newsId"] == "45"


def test_event_full_empty_and_truncation_payloads(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(notification_templates.settings, "campus_timezone", "UTC")

    empty = _render_required("events.new", {}, locale="ru")
    assert empty == {
        "title": "Новое мероприятие",
        "body": "Подробнее в карточке события.",
        "icon": "/maskable-icon-192.png",
        "badge": "/maskable-icon-192.png",
        "tag": "event",
        "renotify": False,
        "requireInteraction": False,
        "url": "/events",
        "topic": "events",
        "data": {"url": "/events", "category": "events"},
    }

    full = _render_required(
        "events.new",
        {
            "title": "Конференция",
            "summary": "Осенний форум",
            "location": "Актовый зал",
            "speaker": "Смирнов",
            "event_type": "Форум",
            "starts_at": "2026-05-10T10:30:00Z",
            "url": "/events/7",
            "id": "7",
        },
        locale="ru",
    )
    assert full == {
        "title": "Новое мероприятие: Конференция",
        "body": "Осенний форум\n10.05 · 10:30 · Актовый зал · Смирнов · Форум",
        "icon": "/maskable-icon-192.png",
        "badge": "/maskable-icon-192.png",
        "tag": "event:7",
        "renotify": False,
        "requireInteraction": False,
        "url": "/events/7",
        "topic": "events",
        "data": {
            "url": "/events/7",
            "category": "events",
            "eventId": "7",
            "title": "Конференция",
            "summary": "Осенний форум",
            "location": "Актовый зал",
            "speaker": "Смирнов",
            "eventType": "Форум",
            "startText": "10.05 · 10:30",
            "startsAt": "2026-05-10T10:30:00+00:00",
        },
    }

    truncated = _render_required("events.new", {"summary": _LONG_TEXT}, locale="ru")
    trunc_data = truncated["data"]
    assert isinstance(trunc_data, dict)
    assert trunc_data["summary"] == _SHORTENED_220
    assert truncated["body"] == _SHORTENED_220


@pytest.mark.parametrize(
    ("key", "value", "expected_title", "expected_body", "expected_data_key"),
    [
        ("name", "Лекторий", "Новое мероприятие: Лекторий", None, "title"),
        ("headline", "Встреча", "Новое мероприятие: Встреча", None, "title"),
        ("description", "Описание", None, "Описание", "summary"),
        ("about", "О событии", None, "О событии", "summary"),
        ("details", "Детали", None, "Детали", "summary"),
        ("place", "Зал 1", None, "Зал 1", "location"),
        ("room", "Ауд. 200", None, "Ауд. 200", "location"),
        ("venue", "Кампус", None, "Кампус", "location"),
        ("host", "Ведущий", None, "Ведущий", "speaker"),
        ("lecturer", "Доцент", None, "Доцент", "speaker"),
        ("type", "Семинар", None, "Семинар", "eventType"),
        ("category", "Наука", None, "Наука", "eventType"),
        ("date", "15.05", None, "15.05", "startText"),
        ("day", "16.05", None, "16.05", "startText"),
        ("start_time_text", "18:00", None, "18:00", "startText"),
    ],
)
def test_event_resolves_field_aliases(
    key: str,
    value: str,
    expected_title: str | None,
    expected_body: str | None,
    expected_data_key: str | None,
) -> None:
    rendered = _render_required("events.new", {key: value}, locale="ru")
    data = rendered["data"]
    assert isinstance(data, dict)
    if expected_title is not None:
        assert rendered["title"] == expected_title
    if expected_body is not None:
        assert rendered["body"] == expected_body
    if expected_data_key is not None:
        assert data[expected_data_key] == value


@pytest.mark.parametrize("key", ["start_time", "startTime", "start", "time"])
def test_event_parses_iso_start_aliases(
    monkeypatch: pytest.MonkeyPatch,
    key: str,
) -> None:
    monkeypatch.setattr(notification_templates.settings, "campus_timezone", "UTC")

    rendered = _render_required(
        "events.new",
        {key: "2026-05-10T10:30:00Z"},
        locale="ru",
    )
    data = rendered["data"]
    assert isinstance(data, dict)
    assert data["startsAt"] == "2026-05-10T10:30:00+00:00"
    assert data["startText"] == "10.05 · 10:30"


@pytest.mark.parametrize("key", ["url", "link", "event_url"])
def test_event_resolves_url_aliases(key: str) -> None:
    target = "/events/custom"
    rendered = _render_required("events.new", {key: target}, locale="ru")
    data = rendered["data"]
    assert isinstance(data, dict)
    assert rendered["url"] == target
    assert data["url"] == target


@pytest.mark.parametrize("key", ["event_id", "eventId", "slug"])
def test_event_resolves_identifier_aliases(key: str) -> None:
    rendered = _render_required("events.new", {key: "61"}, locale="ru")
    data = rendered["data"]
    assert isinstance(data, dict)
    assert rendered["tag"] == "event:61"
    assert data["eventId"] == "61"


def test_system_full_and_empty_russian_payloads() -> None:
    empty = _render_required("system.message", {}, locale="ru")
    assert empty == {
        "title": "Системное сообщение",
        "body": "Подробности доступны в приложении.",
        "icon": "/guu_logo.png",
        "badge": "/maskable-icon-192.png",
        "tag": "system-message",
        "renotify": False,
        "requireInteraction": True,
        "url": "/",
        "topic": "system",
        "data": {"url": "/", "category": "system"},
    }

    full = _render_required(
        "system.message",
        {
            "title": "Техработы",
            "message": "Плановое обновление",
            "url": "/status",
            "id": "5",
        },
        locale="ru",
    )
    assert full == {
        "title": "Техработы",
        "body": "Плановое обновление",
        "icon": "/guu_logo.png",
        "badge": "/maskable-icon-192.png",
        "tag": "system-message:5",
        "renotify": False,
        "requireInteraction": True,
        "url": "/status",
        "topic": "system",
        "data": {
            "url": "/status",
            "category": "system",
            "messageId": "5",
            "title": "Техработы",
        },
    }


@pytest.mark.parametrize(
    ("key", "value", "expected_title", "expected_body"),
    [
        ("subject", "Важно", "Важно", None),
        ("heading", "Внимание", "Внимание", None),
        ("body", "Текст уведомления", None, "Текст уведомления"),
        ("text", "Сообщение", None, "Сообщение"),
    ],
)
def test_system_resolves_field_aliases(
    key: str,
    value: str,
    expected_title: str | None,
    expected_body: str | None,
) -> None:
    rendered = _render_required("system.message", {key: value}, locale="ru")
    data = rendered["data"]
    assert isinstance(data, dict)
    if expected_title is not None:
        assert rendered["title"] == expected_title
        assert data["title"] == expected_title
    if expected_body is not None:
        assert rendered["body"] == expected_body


@pytest.mark.parametrize("key", ["url", "link"])
def test_system_resolves_url_aliases(key: str) -> None:
    target = "/status/detail"
    rendered = _render_required("system.message", {key: target}, locale="ru")
    data = rendered["data"]
    assert isinstance(data, dict)
    assert rendered["url"] == target
    assert data["url"] == target


@pytest.mark.parametrize("key", ["message_id", "messageId", "slug"])
def test_system_resolves_identifier_aliases(key: str) -> None:
    rendered = _render_required("system.message", {key: "91"}, locale="ru")
    data = rendered["data"]
    assert isinstance(data, dict)
    assert rendered["tag"] == "system-message:91"
    assert data["messageId"] == "91"


def test_comment_full_empty_and_truncation_payloads() -> None:
    empty = _render_required("news.comment", {}, locale="ru")
    assert empty == {
        "title": "Новый комментарий к новости",
        "body": "",
        "icon": "/maskable-icon-192.png",
        "badge": "/maskable-icon-192.png",
        "tag": "news-comment",
        "renotify": True,
        "requireInteraction": False,
        "url": "/news",
        "topic": "news",
        "data": {"url": "/news", "category": "news", "newsId": None},
    }

    full = _render_required(
        "news.comment",
        {
            "news_title": "Открытие",
            "comment_body": "Отличная новость",
            "user_name": "Алиса",
            "news_id": "19",
        },
        locale="ru",
    )
    assert full == {
        "title": "Комментарий к новости: Открытие",
        "body": "Отличная новость\nКомментарий от Алиса",
        "icon": "/maskable-icon-192.png",
        "badge": "/maskable-icon-192.png",
        "tag": "news-comment:19",
        "renotify": True,
        "requireInteraction": False,
        "url": "/news/19",
        "topic": "news",
        "data": {"url": "/news/19", "category": "news", "newsId": "19"},
    }

    truncated = _render_required(
        "news.comment",
        {"comment_body": _LONG_TEXT},
        locale="ru",
    )
    assert truncated["body"] == _SHORTENED_220


@pytest.mark.parametrize(
    ("key", "value", "expected_title", "expected_body"),
    [
        ("news_title", "Итоги", "Комментарий к новости: Итоги", None),
        ("headline", "Отчёт", "Комментарий к новости: Отчёт", None),
        ("title", "Новость", "Комментарий к новости: Новость", None),
        ("body", "Текст комментария", None, "Текст комментария"),
        ("text", "Короткий текст", None, "Короткий текст"),
        ("author", "Борис", None, "Комментарий от Борис"),
    ],
)
def test_comment_resolves_field_aliases(
    key: str,
    value: str,
    expected_title: str | None,
    expected_body: str | None,
) -> None:
    rendered = _render_required("news.comment", {key: value}, locale="ru")
    if expected_title is not None:
        assert rendered["title"] == expected_title
    if expected_body is not None:
        assert rendered["body"] == expected_body


def test_comment_resolves_news_id_camel_case_alias() -> None:
    rendered = _render_required("news.comment", {"newsId": "33"}, locale="ru")
    data = rendered["data"]
    assert isinstance(data, dict)
    assert rendered["tag"] == "news-comment:33"
    assert rendered["url"] == "/news/33"
    assert data["url"] == "/news/33"
    assert data["newsId"] == "33"


@pytest.mark.parametrize(
    ("notification_type", "key"),
    [
        ("schedule.reminder", "time"),
        ("schedule.reminder", "start_time_text"),
        ("schedule.reminder", "start_text"),
        ("events.new", "time"),
        ("events.new", "start_time_text"),
    ],
)
@pytest.mark.parametrize(
    "raw_time",
    [
        "9999-12-31T23:00Z",
        "0001-01-01T00:00+05:00",
        "0001-01-01T00:00+23:59",
        "9999-12-31T23:59-23:59",
    ],
    ids=["last-year", "year-one", "extreme-east", "extreme-west"],
)
def test_time_outside_the_calendar_is_shown_as_written(
    monkeypatch: pytest.MonkeyPatch,
    notification_type: str,
    key: str,
    raw_time: str,
) -> None:
    monkeypatch.setattr(
        notification_templates.settings, "campus_timezone", "Europe/Moscow"
    )

    rendered = _render_required(notification_type, {key: raw_time}, locale="ru")

    data = rendered["data"]
    assert isinstance(data, dict)
    assert data["startText"] == raw_time
    # Without a readable timestamp the payload repeats the text of the sender.
    assert data["startsAt"] == raw_time


@pytest.mark.parametrize(
    ("notification_type", "key"),
    [
        ("schedule.reminder", "time"),
        ("schedule.reminder", "start_time_text"),
        ("schedule.reminder", "start_text"),
        ("events.new", "time"),
        ("events.new", "start_time_text"),
    ],
)
def test_iso_timestamp_from_the_sender_keeps_its_date(
    monkeypatch: pytest.MonkeyPatch,
    notification_type: str,
    key: str,
) -> None:
    monkeypatch.setattr(
        notification_templates.settings, "campus_timezone", "Asia/Tokyo"
    )

    rendered = _render_required(
        notification_type, {key: "2026-05-10T20:30:00Z"}, locale="ru"
    )

    data = rendered["data"]
    assert isinstance(data, dict)
    assert data["startText"] == "11.05 · 05:30"
