"""Behavior and failure-path tests for notification core services.

Pure-function branches (``_current_local_time``, ``_plain_text``,
``_coerce_optional_text``, ``_normalize_translation_map``, ``_build_delivery_row``,
``_ensure_aware``) plus real-DB coverage for ``_fetch_active_user_ids`` /
``_fetch_admin_ids`` (L159-194) including the broadcast safety-limit warning.
"""

from __future__ import annotations

import datetime as dt
import uuid
from datetime import UTC
from types import SimpleNamespace

import pytest

from app.services.notifications import core
from tests.helpers.log_events import captured_log_events

# ---------------------------------------------------------------------------
# _current_local_time
# ---------------------------------------------------------------------------


class _FrozenClock(dt.datetime):
    """``datetime`` whose ``now`` is a fixed instant, converted to the asked zone."""

    @classmethod
    def now(cls, tz=None):
        return dt.datetime(2026, 12, 13, 20, 30, tzinfo=UTC).astimezone(tz)


@pytest.fixture
def frozen_clock(monkeypatch):
    """Freeze the clock at 20:30 UTC (23:30 in Moscow, 21:30 in Istanbul-less UTC+1)."""
    monkeypatch.setattr(core.dt, "datetime", _FrozenClock)


def test_current_local_time_no_user_uses_campus_zone(frozen_clock, monkeypatch):
    monkeypatch.setattr(core.settings, "campus_timezone", "Europe/Moscow")

    assert core._current_local_time(None) == dt.time(23, 30)


def test_current_local_time_no_user_defaults_to_utc_campus(frozen_clock):
    assert core._current_local_time(None) == dt.time(20, 30)


def test_current_local_time_user_zone_overrides_campus(frozen_clock, monkeypatch):
    monkeypatch.setattr(core.settings, "campus_timezone", "Europe/Moscow")
    user = SimpleNamespace(preferences=SimpleNamespace(timezone="Asia/Yekaterinburg"))

    assert core._current_local_time(user) == dt.time(1, 30)


def test_current_local_time_user_without_zone_uses_campus_zone(
    frozen_clock, monkeypatch
):
    monkeypatch.setattr(core.settings, "campus_timezone", "Europe/Moscow")
    for preferences in (
        SimpleNamespace(timezone=None),
        SimpleNamespace(timezone="   "),
        SimpleNamespace(timezone=123),
        None,
    ):
        user = SimpleNamespace(preferences=preferences)
        assert core._current_local_time(user) == dt.time(23, 30)


def test_current_local_time_invalid_zone_falls_back_to_campus_and_warns(
    frozen_clock, monkeypatch
):
    monkeypatch.setattr(core.settings, "campus_timezone", "Europe/Moscow")
    warnings = []
    monkeypatch.setattr(
        core.logger, "warning", lambda event, **fields: warnings.append((event, fields))
    )
    user = SimpleNamespace(preferences=SimpleNamespace(timezone="Not/AZone"))

    assert core._current_local_time(user) == dt.time(23, 30)
    assert warnings == [("quiet_hours_timezone_invalid", {"timezone": "Not/AZone"})]


def test_quiet_hours_follow_the_users_zone_not_utc(frozen_clock, monkeypatch):
    """22:00-07:00 local wall time: 20:30 UTC is quiet in Moscow, loud in UTC."""
    from app.services.notifications.quiet_hours import is_user_in_quiet_hours

    monkeypatch.setattr(core.settings, "campus_timezone", "UTC")
    preferences = {
        "dnd_enabled": True,
        "dnd_start": dt.time(22, 0),
        "dnd_end": dt.time(7, 0),
    }
    moscow = SimpleNamespace(
        preferences=SimpleNamespace(timezone="Europe/Moscow", **preferences)
    )
    unreported = SimpleNamespace(
        preferences=SimpleNamespace(timezone=None, **preferences)
    )

    assert is_user_in_quiet_hours(moscow) is True
    assert is_user_in_quiet_hours(unreported) is False

    monkeypatch.setattr(core.settings, "campus_timezone", "Europe/Moscow")
    assert is_user_in_quiet_hours(unreported) is True


# ---------------------------------------------------------------------------
# _plain_text / _coerce_optional_text
# ---------------------------------------------------------------------------


def test_plain_text_none_and_blank():
    assert core._plain_text(None) is None
    assert core._plain_text("   ") is None
    assert core._plain_text("<p>  </p>") is None


def test_plain_text_strips_html_and_collapses_whitespace():
    assert core._plain_text("<p>Hello   <b>world</b></p>") == "Hello world"


def test_plain_text_limit_shortens():
    long_text = "word " * 50
    result = core._plain_text(long_text, limit=20)
    assert result is not None
    assert len(result) <= 20
    assert result.endswith("…")


def test_coerce_optional_text():
    assert core._coerce_optional_text(None) is None
    assert core._coerce_optional_text("  ") is None
    assert core._coerce_optional_text("  x  ") == "x"
    assert core._coerce_optional_text(42) == "42"


# ---------------------------------------------------------------------------
# _normalize_translation_map
# ---------------------------------------------------------------------------


def test_normalize_translation_map_empty_inputs():
    assert core._normalize_translation_map(None) == {}
    assert core._normalize_translation_map({}) == {}


def test_normalize_translation_map_filters_unsupported_and_empty():
    result = core._normalize_translation_map(
        {
            "RU": "  Привет  ",
            "en": "Hello",
            "xx": "skip-unsupported",
            "de": None,
            "ru ": "",
        }
    )
    assert result == {"ru": "Привет", "en": "Hello"}


# ---------------------------------------------------------------------------
# _build_delivery_row
# ---------------------------------------------------------------------------


def test_build_delivery_row_minimal():
    nid = uuid.uuid4()
    created = dt.datetime.now(UTC)
    row = core._build_delivery_row(nid, created, status="skipped")
    assert row["notification_id"] == nid
    assert row["status"] == "skipped"
    assert row["delivered_at"] is None
    # Delivery rows intentionally keep a uniform INSERT shape across
    # PostgreSQL batches; absent response metadata is represented as NULL.
    assert row["status_code"] is None
    assert row["detail"] is None


def test_build_delivery_row_full():
    nid = uuid.uuid4()
    created = dt.datetime.now(UTC)
    attempted = created + dt.timedelta(seconds=1)
    row = core._build_delivery_row(
        nid,
        created,
        status="sent",
        subscription_id=uuid.uuid4(),
        attempted_at=attempted,
        delivered=True,
        status_code=201,
        detail="ok",
    )
    assert row["delivered_at"] == attempted
    assert row["status_code"] == 201
    assert row["detail"] == "ok"


# ---------------------------------------------------------------------------
# _ensure_aware
# ---------------------------------------------------------------------------


def test_ensure_aware_none_returns_now():
    before = dt.datetime.now(UTC)
    result = core._ensure_aware(None)
    after = dt.datetime.now(UTC)
    assert before <= result <= after


def test_ensure_aware_naive_gets_utc():
    naive = dt.datetime(2026, 6, 1, 12, 0, 0)
    result = core._ensure_aware(naive)
    assert result.tzinfo is UTC


def test_ensure_aware_aware_passthrough():
    aware = dt.datetime(2026, 6, 1, 12, 0, 0, tzinfo=UTC)
    assert core._ensure_aware(aware) is aware


# ---------------------------------------------------------------------------
# _fetch_active_user_ids / _fetch_admin_ids (real DB)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_fetch_active_user_ids_filters_and_excludes(db_session, user_factory):
    active_a = await user_factory()
    active_b = await user_factory()
    inactive = await user_factory(is_active=False)

    ids = await core._fetch_active_user_ids(db_session)
    assert active_a.id in ids
    assert active_b.id in ids
    assert inactive.id not in ids

    excluded = await core._fetch_active_user_ids(
        db_session, exclude=[active_a.id, None]
    )
    assert active_a.id not in excluded
    assert active_b.id in excluded


@pytest.mark.asyncio
async def test_fetch_active_user_ids_warns_at_safety_limit(
    db_session, user_factory, monkeypatch
):
    await user_factory()
    await user_factory()
    monkeypatch.setattr(core, "_MAX_BROADCAST_RECIPIENTS", 1)

    with captured_log_events(core) as events:
        ids = await core._fetch_active_user_ids(db_session)
    assert len(ids) == 1
    assert [(e["event"], e["log_level"], e["limit"]) for e in events] == [
        ("broadcast_recipient_limit_reached", "warning", 1)
    ]


@pytest.mark.asyncio
async def test_fetch_admin_ids_only_active_admins(db_session, user_factory):
    admin = await user_factory(role="admin")
    inactive_admin = await user_factory(role="admin", is_active=False)
    student = await user_factory(role="student")

    ids = await core._fetch_admin_ids(db_session)
    assert admin.id in ids
    assert inactive_admin.id not in ids
    assert student.id not in ids


def test_normalize_translation_map_goes_on_after_each_skipped_entry():
    result = core._normalize_translation_map(
        {"ru": None, "de": "Hallo", "en": "   ", " RU ": "Привет", "En": "Hi"}
    )

    assert result == {"ru": "Привет", "en": "Hi"}


def test_delivery_row_names_every_column_and_stamps_an_aware_time():
    notification = uuid.UUID(int=1)
    created = dt.datetime(2030, 1, 1, tzinfo=UTC)
    started = dt.datetime.now(UTC)

    row = core._build_delivery_row(notification, created, status="skipped")

    stamp = row.pop("attempted_at")
    assert stamp.utcoffset() == dt.timedelta(0)
    assert started <= stamp <= dt.datetime.now(UTC)
    assert row == {
        "notification_id": notification,
        "notification_created_at": created,
        "channel": "webpush",
        "subscription_id": None,
        "status": "skipped",
        "delivered_at": None,
        "status_code": None,
        "detail": None,
    }


def test_room_labels_of_every_locale_are_recognised_with_and_without_dot():
    assert core._room_label_prefixes() == {"room", "aud", "ауд.", "ауд"}


@pytest.mark.parametrize(
    "user",
    [
        None,
        SimpleNamespace(),
        SimpleNamespace(preferences=None),
        SimpleNamespace(preferences=SimpleNamespace()),
    ],
)
def test_user_without_a_stored_zone_is_on_campus_time(user, monkeypatch):
    monkeypatch.setattr(core.settings, "campus_timezone", "Europe/Moscow")

    assert core._user_timezone(user).key == "Europe/Moscow"
