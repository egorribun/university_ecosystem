from datetime import UTC, datetime

import pytest

import app.models as models
from app.api.schedule import _SCHEDULE_CACHE_CONTROL
from app.core.localization import translate_lesson_type


@pytest.mark.asyncio
async def test_schedule_endpoint_localizes_lesson_type(
    async_client, db_session
) -> None:
    group = models.Group(name="EN-01", course=1, faculty="IT")
    db_session.add(group)
    await db_session.commit()
    await db_session.refresh(group)

    lesson = models.Schedule(
        group_id=group.id,
        subject="Physics",
        teacher="Dr. Brown",
        room="Room 101",
        weekday="monday",
        start_time=datetime(2024, 3, 4, 9, 0, tzinfo=UTC),
        end_time=datetime(2024, 3, 4, 10, 30, tzinfo=UTC),
        parity="both",
        lesson_type="lecture",
    )
    db_session.add(lesson)
    await db_session.commit()

    response_en = await async_client.get(f"/schedule/{group.id}")
    assert response_en.status_code == 200
    payload_en = response_en.json()
    assert payload_en[0]["lesson_type"] == "lecture"
    expected_en = translate_lesson_type("lecture", locale="en")
    assert payload_en[0]["lesson_type_display"] == expected_en

    response_ru = await async_client.get(
        f"/schedule/{group.id}", headers={"Accept-Language": "ru"}
    )
    assert response_ru.status_code == 200
    payload_ru = response_ru.json()
    expected_ru = translate_lesson_type("lecture", locale="ru")
    assert payload_ru[0]["lesson_type_display"] == expected_ru


@pytest.mark.asyncio
async def test_schedule_endpoint_preserves_existing_vary_values(
    async_client, db_session, fake_cache
) -> None:
    _ = fake_cache
    group = models.Group(name="VU-01", course=2, faculty="Physics")
    db_session.add(group)
    await db_session.commit()
    await db_session.refresh(group)

    lesson = models.Schedule(
        group_id=group.id,
        subject="Astronomy",
        teacher="Dr. Stone",
        room="Planetarium",
        weekday="tuesday",
        start_time=datetime(2024, 4, 2, 14, 0, tzinfo=UTC),
        end_time=datetime(2024, 4, 2, 15, 30, tzinfo=UTC),
        parity="both",
        lesson_type="seminar",
    )
    db_session.add(lesson)
    await db_session.commit()

    headers = {
        "Origin": "http://localhost:5173",
        "Accept-Language": "ru",
    }
    fresh_response = await async_client.get(f"/schedule/{group.id}", headers=headers)
    assert fresh_response.status_code == 200
    assert fresh_response.headers.get("Cache-Control") == _SCHEDULE_CACHE_CONTROL
    assert _SCHEDULE_CACHE_CONTROL == "private, no-cache"
    assert "Expires" not in fresh_response.headers
    fresh_vary_values = {
        value.strip()
        for value in fresh_response.headers.get("Vary", "").split(",")
        if value.strip()
    }
    assert {"Origin", "Accept-Language"} <= fresh_vary_values

    etag = fresh_response.headers.get("ETag")
    assert etag

    cached_response = await async_client.get(
        f"/schedule/{group.id}",
        headers={**headers, "If-None-Match": etag},
    )
    assert cached_response.status_code == 304
    assert cached_response.headers.get("Cache-Control") == _SCHEDULE_CACHE_CONTROL
    assert "Expires" not in cached_response.headers
    cached_vary_values = {
        value.strip()
        for value in cached_response.headers.get("Vary", "").split(",")
        if value.strip()
    }
    assert {"Origin", "Accept-Language"} <= cached_vary_values
