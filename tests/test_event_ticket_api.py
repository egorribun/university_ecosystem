"""Attendee check-in ticket: rotating QR token plus a stable manual-entry code."""

from __future__ import annotations

import re
import secrets
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from fastapi import status
from sqlalchemy import select

import app.models as models
from app.auth.security import get_password_hash
from app.core.localization import translate
from app.services import attendance_tokens
from tests.helpers.token_clock import set_token_clock

SHORT_CODE_PATTERN = re.compile(r"^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$")


def _attendance(**overrides):
    values = {
        "event_id": uuid.uuid4(),
        "user_id": uuid.uuid4(),
        "qr_secret": attendance_tokens.generate_secret(),
    }
    values.update(overrides)
    values["qr_hmac"] = attendance_tokens.compute_secret_hmac(values["qr_secret"])
    return SimpleNamespace(**values)


# --------------------------------------------------------------------------- #
# Token helpers                                                                #
# --------------------------------------------------------------------------- #


def test_short_code_is_formatted_crockford_base32_and_stable() -> None:
    attendance = _attendance()

    code = attendance_tokens.issue_short_code(attendance)

    assert SHORT_CODE_PATTERN.fullmatch(code)
    assert len(code.replace("-", "")) == attendance_tokens.SHORT_CODE_LENGTH
    assert attendance_tokens.issue_short_code(attendance) == code


def test_short_code_is_bound_to_registration_and_active_secret() -> None:
    attendance = _attendance()
    code = attendance_tokens.issue_short_code(attendance)

    other_user = _attendance(
        event_id=attendance.event_id, qr_secret=attendance.qr_secret
    )
    other_event = _attendance(
        user_id=attendance.user_id, qr_secret=attendance.qr_secret
    )
    rotated = _attendance(event_id=attendance.event_id, user_id=attendance.user_id)

    assert attendance_tokens.issue_short_code(other_user) != code
    assert attendance_tokens.issue_short_code(other_event) != code
    assert attendance_tokens.issue_short_code(rotated) != code


def test_short_code_depends_on_server_key(monkeypatch: pytest.MonkeyPatch) -> None:
    attendance = _attendance()
    monkeypatch.setattr(
        attendance_tokens.settings,
        "attendance_token_secret",
        secrets.token_urlsafe(32),
    )
    first = attendance_tokens.issue_short_code(attendance)
    monkeypatch.setattr(
        attendance_tokens.settings,
        "attendance_token_secret",
        secrets.token_urlsafe(32),
    )

    assert attendance_tokens.issue_short_code(attendance) != first


@pytest.mark.parametrize("material", [None, "", 42])
def test_short_code_requires_secret_material(material: object) -> None:
    attendance = SimpleNamespace(
        event_id=uuid.uuid4(), user_id=uuid.uuid4(), qr_secret=material
    )

    with pytest.raises(attendance_tokens.AttendanceTokenError, match="QR secret"):
        attendance_tokens.issue_short_code(attendance)


def test_ticket_matches_issued_token_and_window_end() -> None:
    attendance = _attendance()
    moment = datetime(2026, 12, 7, 10, 2, 30, tzinfo=UTC)

    ticket = attendance_tokens.issue_ticket(attendance, now=moment, ttl_seconds=300)

    assert ticket.token == attendance_tokens.issue_token(
        attendance, now=moment, ttl_seconds=300
    )
    assert ticket.short_code == attendance_tokens.issue_short_code(attendance)
    assert ticket.refresh_at == datetime(2026, 12, 7, 10, 5, tzinfo=UTC)
    payload = attendance_tokens.verify_token(ticket.token, attendance, now=moment)
    assert payload.expires_at == int(ticket.refresh_at.timestamp())


def test_ticket_uses_configured_ttl_and_rejects_non_positive_ttl(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    attendance = _attendance()
    moment = datetime(2026, 12, 7, 10, 0, 59, tzinfo=UTC)
    monkeypatch.setattr(attendance_tokens.settings, "attendance_token_ttl_seconds", 60)

    ticket = attendance_tokens.issue_ticket(attendance, now=moment)

    assert ticket.refresh_at == datetime(2026, 12, 7, 10, 1, tzinfo=UTC)
    with pytest.raises(attendance_tokens.AttendanceTokenError, match="TTL"):
        attendance_tokens.issue_ticket(attendance, now=moment, ttl_seconds=-1)


# --------------------------------------------------------------------------- #
# GET /events/{event_id}/ticket                                                #
# --------------------------------------------------------------------------- #


async def _student(user_factory) -> tuple[models.User, str]:
    password = secrets.token_urlsafe(24) + "Aa1!"
    student = await user_factory(
        hashed_password=await get_password_hash(password), is_active=True
    )
    return student, password


async def _login(async_client, user: models.User, password: str) -> dict[str, str]:
    response = await async_client.post(
        "/auth/login",
        data={"username": user.email, "password": password},
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert response.status_code == status.HTTP_200_OK
    token = response.cookies.get("access_token_v2")
    assert token
    return {
        "Authorization": f"Bearer {token}",
        "Accept-Language": "en",
        "X-Query-Budget": "15",
    }


async def _event(db_session, user_factory) -> models.Event:
    admin = await user_factory(role="admin")
    now = datetime.now(UTC)
    event = models.Event(
        title="Ticketed event",
        starts_at=now + timedelta(hours=1),
        ends_at=now + timedelta(hours=2),
        created_by=admin.id,
        is_active=True,
    )
    db_session.add(event)
    await db_session.commit()
    await db_session.refresh(event)
    return event


async def _attendance_row(db_session, event_id, user_id) -> models.EventAttendance:
    return (
        await db_session.execute(
            select(models.EventAttendance).where(
                models.EventAttendance.event_id == event_id,
                models.EventAttendance.user_id == user_id,
            )
        )
    ).scalar_one()


@pytest.fixture
def frozen_now(monkeypatch: pytest.MonkeyPatch) -> datetime:
    """Pin the token clock so repeated requests stay inside one token window."""
    moment = datetime.now(UTC).replace(microsecond=0)
    set_token_clock(monkeypatch, lambda: moment)
    return moment


@pytest.mark.asyncio
async def test_registered_attendee_gets_private_ticket(
    async_client, db_session, user_factory, frozen_now
) -> None:
    student, password = await _student(user_factory)
    event = await _event(db_session, user_factory)
    headers = await _login(async_client, student, password)
    registered = await async_client.post(
        "/events/attendance", headers=headers, json={"event_id": str(event.id)}
    )
    assert registered.status_code == status.HTTP_200_OK

    response = await async_client.get(f"/events/{event.id}/ticket", headers=headers)

    assert response.status_code == status.HTTP_200_OK
    assert response.headers["cache-control"] == "private, no-store"
    assert response.headers["etag"]
    body = response.json()
    assert set(body) == {"event_id", "qr_token", "short_code", "refresh_at"}
    assert body["event_id"] == str(event.id)
    attendance = await _attendance_row(db_session, event.id, student.id)
    payload = attendance_tokens.verify_token(
        body["qr_token"], attendance, now=frozen_now
    )
    assert str(payload.user_id) == str(student.id)
    assert body["short_code"] == attendance_tokens.issue_short_code(attendance)
    refresh_at = datetime.fromisoformat(body["refresh_at"].replace("Z", "+00:00"))
    assert refresh_at == datetime.fromtimestamp(payload.expires_at, UTC)
    assert refresh_at > frozen_now
    # The detail endpoint issues the same current-window token.
    detail = await async_client.get(f"/events/{event.id}", headers=headers)
    assert detail.json()["my_qr_token"] == body["qr_token"]

    cached = await async_client.get(
        f"/events/{event.id}/ticket",
        headers={**headers, "If-None-Match": response.headers["etag"]},
    )
    assert cached.status_code == status.HTTP_304_NOT_MODIFIED
    assert cached.headers["cache-control"] == "private, no-store"


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "ru"])
async def test_ticket_is_not_found_without_own_registration(
    async_client, db_session, user_factory, locale
) -> None:
    owner, owner_password = await _student(user_factory)
    stranger, stranger_password = await _student(user_factory)
    event = await _event(db_session, user_factory)
    owner_headers = await _login(async_client, owner, owner_password)
    registered = await async_client.post(
        "/events/attendance", headers=owner_headers, json={"event_id": str(event.id)}
    )
    assert registered.status_code == status.HTTP_200_OK
    stranger_headers = {
        **(await _login(async_client, stranger, stranger_password)),
        "Accept-Language": locale,
    }
    expected = translate("errors.events.ticket_not_found", locale=locale)

    for event_id in (event.id, uuid.uuid4()):
        response = await async_client.get(
            f"/events/{event_id}/ticket", headers=stranger_headers
        )
        assert response.status_code == status.HTTP_404_NOT_FOUND
        assert response.json()["detail"] == expected
        assert "short_code" not in response.text
        assert "qr_token" not in response.text


@pytest.mark.asyncio
async def test_hidden_event_detail_and_ticket_are_not_found(
    async_client, db_session, user_factory
) -> None:
    student, password = await _student(user_factory)
    event = await _event(db_session, user_factory)
    headers = await _login(async_client, student, password)
    registered = await async_client.post(
        "/events/attendance", headers=headers, json={"event_id": str(event.id)}
    )
    assert registered.status_code == status.HTTP_200_OK

    event.is_active = False
    await db_session.commit()

    detail = await async_client.get(f"/events/{event.id}", headers=headers)
    assert detail.status_code == status.HTTP_404_NOT_FOUND
    assert "my_qr_token" not in detail.text
    ticket = await async_client.get(f"/events/{event.id}/ticket", headers=headers)
    assert ticket.status_code == status.HTTP_404_NOT_FOUND
    assert "short_code" not in ticket.text
    assert "qr_token" not in ticket.text


@pytest.mark.asyncio
async def test_ticket_is_gone_after_unregistering(
    async_client, db_session, user_factory
) -> None:
    student, password = await _student(user_factory)
    event = await _event(db_session, user_factory)
    headers = await _login(async_client, student, password)
    body = {"event_id": str(event.id)}
    assert (
        await async_client.post("/events/attendance", headers=headers, json=body)
    ).status_code == status.HTTP_200_OK
    assert (
        await async_client.get(f"/events/{event.id}/ticket", headers=headers)
    ).status_code == status.HTTP_200_OK

    unregistered = await async_client.request(
        "DELETE", "/events/attendance", headers=headers, json=body
    )
    assert unregistered.status_code == status.HTTP_200_OK

    response = await async_client.get(f"/events/{event.id}/ticket", headers=headers)
    assert response.status_code == status.HTTP_404_NOT_FOUND


@pytest.mark.asyncio
async def test_ticket_repairs_legacy_secret_material(
    async_client, db_session, user_factory, frozen_now
) -> None:
    student, password = await _student(user_factory)
    event = await _event(db_session, user_factory)
    legacy_material = attendance_tokens.generate_secret()
    db_session.add(
        models.EventAttendance(
            event_id=event.id,
            user_id=student.id,
            registered_at=datetime.now(UTC),
            qr_secret=legacy_material,
            # A signature from a retired key no longer matches the stored value.
            qr_hmac=attendance_tokens.compute_secret_hmac(
                attendance_tokens.generate_secret()
            ),
        )
    )
    await db_session.commit()
    headers = await _login(async_client, student, password)

    response = await async_client.get(f"/events/{event.id}/ticket", headers=headers)

    assert response.status_code == status.HTTP_200_OK
    attendance = await _attendance_row(db_session, event.id, student.id)
    await db_session.refresh(attendance)
    assert attendance.qr_secret == legacy_material
    assert attendance.qr_hmac == attendance_tokens.compute_secret_hmac(legacy_material)
    body = response.json()
    attendance_tokens.verify_token(body["qr_token"], attendance, now=frozen_now)
    assert body["short_code"] == attendance_tokens.issue_short_code(attendance)


@pytest.mark.asyncio
async def test_ticket_rejects_malformed_id_and_anonymous_callers(
    async_client, db_session, user_factory
) -> None:
    event = await _event(db_session, user_factory)

    anonymous = await async_client.get(f"/events/{event.id}/ticket")
    assert anonymous.status_code == status.HTTP_401_UNAUTHORIZED

    student, password = await _student(user_factory)
    headers = await _login(async_client, student, password)
    malformed = await async_client.get("/events/not-a-uuid/ticket", headers=headers)
    assert malformed.status_code == status.HTTP_422_UNPROCESSABLE_CONTENT


def test_ticket_route_is_documented(app) -> None:
    schema = app.openapi()
    operation = schema["paths"]["/api/v1/events/{event_id}/ticket"]["get"]
    ok = operation["responses"]["200"]["content"]["application/json"]["schema"]
    assert ok == {"$ref": "#/components/schemas/EventTicketOut"}
    assert "404" in operation["responses"]
    ticket = schema["components"]["schemas"]["EventTicketOut"]
    assert set(ticket["required"]) == {
        "event_id",
        "qr_token",
        "short_code",
        "refresh_at",
    }
    assert ticket["properties"]["short_code"]["pattern"] == SHORT_CODE_PATTERN.pattern
