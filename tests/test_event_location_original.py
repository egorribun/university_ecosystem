import secrets
import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import MagicMock

import pytest
from fastapi import status

import app.models as models
from app.auth.security import get_password_hash
from app.schemas.dtos.event import EventDTO
from app.services.event_service import EventService


def _make_event_dto(
    *,
    location: str | None,
    location_en: str | None,
) -> EventDTO:
    now = datetime.now(UTC)
    return EventDTO(
        id=uuid.uuid4(),
        title="Лекция в главном корпусе",
        title_en="Lecture in main building",
        description="Описание",
        description_en="Description",
        location=location,
        location_en=location_en,
        event_type="лекция",
        event_type_en="Lecture",
        starts_at=now + timedelta(days=1),
        ends_at=now + timedelta(days=1, hours=2),
        created_by=uuid.uuid4(),
        created_at=now,
        is_active=True,
        speaker="Speaker",
        image_url=None,
        about="Подробности",
        about_en="Details",
    )


def _make_event_service() -> EventService:
    return EventService(uow=MagicMock(), vector_service=MagicMock())


async def _login(async_client, email: str, credential: str) -> dict[str, str]:
    response = await async_client.post(
        "/auth/login",
        data={"username": email, "password": credential},
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert response.status_code == status.HTTP_200_OK
    token = response.cookies.get("access_token_v2")
    async_client.cookies.delete("access_token_v2")
    csrf_refresh = await async_client.get("/auth/csrf-cookie")
    assert csrf_refresh.status_code == status.HTTP_200_OK
    return {"Authorization": f"Bearer {token}", "X-Query-Budget": "15"}


def test_serialize_event_english_keeps_location_original():
    service = _make_event_service()
    record = _make_event_dto(
        location="ГУК-305",
        location_en="Main Building 305",
    )

    result = service.serialize_event(record, locale="en")

    assert result.location == "Main Building 305"
    assert result.location_en == "Main Building 305"
    assert result.location_original == "ГУК-305"


def test_serialize_event_russian_keeps_location_original():
    service = _make_event_service()
    record = _make_event_dto(
        location="ГУК-305",
        location_en="Main Building 305",
    )

    result = service.serialize_event(record, locale="ru")

    assert result.location == "ГУК-305"
    assert result.location_en == "Main Building 305"
    assert result.location_original == "ГУК-305"


def test_serialize_event_english_with_missing_original_location():
    service = _make_event_service()
    record = _make_event_dto(
        location=None,
        location_en="Main Building 305",
    )

    result = service.serialize_event(record, locale="en")

    assert result.location == "Main Building 305"
    assert result.location_en == "Main Building 305"
    assert result.location_original is None


def test_serialize_event_english_without_translation_keeps_location_original():
    service = _make_event_service()
    record = _make_event_dto(
        location="ГУК-305",
        location_en=None,
    )

    result = service.serialize_event(record, locale="en")

    assert result.location == "ГУК-305"
    assert result.location_en is None
    assert result.location_original == "ГУК-305"


@pytest.mark.asyncio
async def test_events_api_returns_location_original(
    async_client, db_session, user_factory
):
    login_phrase = f"{secrets.token_urlsafe(18)}!Aa1"
    hashed = await get_password_hash(login_phrase)
    admin = await user_factory(role="admin")
    student = await user_factory(hashed_password=hashed, is_active=True)

    now = datetime.now(UTC)
    event = models.Event(
        title="Лекция в главном корпусе",
        description="Описание",
        location="ГУК-305",
        event_type="лекция",
        about="Подробности",
        title_en="Lecture in main building",
        description_en="Description",
        location_en="Main Building 305",
        event_type_en="Lecture",
        about_en="Details",
        starts_at=now + timedelta(days=1),
        ends_at=now + timedelta(days=1, hours=2),
        created_by=admin.id,
        is_active=True,
    )
    db_session.add(event)
    await db_session.commit()
    await db_session.refresh(event)

    headers = await _login(async_client, student.email, login_phrase)

    response_en = await async_client.get(
        "/events",
        headers={**headers, "Accept-Language": "en"},
    )
    assert response_en.status_code == status.HTTP_200_OK
    assert response_en.headers.get("Content-Language") == "en"
    items_en = {item["id"]: item for item in response_en.json()["items"]}
    item_en = items_en[str(event.id)]
    assert item_en["location"] == "Main Building 305"
    assert item_en["location_en"] == "Main Building 305"
    assert item_en["location_original"] == "ГУК-305"

    response_ru = await async_client.get(
        "/events",
        headers={**headers, "Accept-Language": "ru"},
    )
    assert response_ru.status_code == status.HTTP_200_OK
    assert response_ru.headers.get("Content-Language") == "ru"
    items_ru = {item["id"]: item for item in response_ru.json()["items"]}
    item_ru = items_ru[str(event.id)]
    assert item_ru["location"] == "ГУК-305"
    assert item_ru["location_en"] == "Main Building 305"
    assert item_ru["location_original"] == "ГУК-305"

    detail_en = await async_client.get(
        f"/events/{event.id}?lang=en",
        headers={**headers, "Accept-Language": "ru"},
    )
    assert detail_en.status_code == status.HTTP_200_OK
    assert detail_en.headers.get("Content-Language") == "en"
    detail_data = detail_en.json()
    assert detail_data["location"] == "Main Building 305"
    assert detail_data["location_en"] == "Main Building 305"
    assert detail_data["location_original"] == "ГУК-305"
