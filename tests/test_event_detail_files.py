"""One event answers with its files only to a reader who may download them."""

from __future__ import annotations

import secrets
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import status
from sqlalchemy import event as sa_event

from app import models
from app.api.deps.auth import get_permission_checker
from app.auth.rbac import PermissionChecker, SpiceDBUnavailableError
from app.auth.security import get_password_hash
from app.main import app


async def _login(async_client, email: str, password: str) -> dict[str, str]:
    response = await async_client.post(
        "/auth/login",
        data={"username": email, "password": password},
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert response.status_code == status.HTTP_200_OK
    token = response.cookies.get("access_token_v2")
    async_client.cookies.delete("access_token_v2")
    csrf_refresh = await async_client.get("/auth/csrf-cookie")
    assert csrf_refresh.status_code == status.HTTP_200_OK
    return {"Authorization": f"Bearer {token}", "Accept-Language": "en"}


@pytest.fixture
async def files_case(async_client, db_session, user_factory, monkeypatch):
    """An event, a reader the permission graph lets see its files and one it does not."""
    password = f"{secrets.token_urlsafe(16)}Aa1!"
    owner = await user_factory()
    viewer = await user_factory(hashed_password=await get_password_hash(password))
    stranger = await user_factory(hashed_password=await get_password_hash(password))
    starts = datetime.now(UTC) + timedelta(days=1)
    record = models.Event(
        title="Open day",
        starts_at=starts,
        ends_at=starts + timedelta(hours=1),
        created_by=owner.id,
    )
    db_session.add(record)
    await db_session.commit()
    event_id = record.id

    async def check_permission(**request) -> bool:
        return request["user_id"] == str(viewer.id)

    checker = AsyncMock(spec=PermissionChecker)
    checker.check_permission.side_effect = check_permission
    monkeypatch.setitem(
        app.dependency_overrides, get_permission_checker, lambda: checker
    )

    async def attach(count: int) -> list[str]:
        # Ascending ids stand for the upload order of the time-ordered keys.
        identifiers = [uuid.UUID(int=(1 << 100) + number) for number in range(count)]
        db_session.add_all(
            models.EventFile(
                id=identifier,
                event_id=event_id,
                file_url=f"/static/event_files/event_{event_id}_{identifier.hex}.pdf",
                description=f"file {number}",
            )
            for number, identifier in enumerate(identifiers)
        )
        await db_session.commit()
        return [str(identifier) for identifier in identifiers]

    viewer_headers = await _login(async_client, viewer.email, password)
    stranger_headers = await _login(async_client, stranger.email, password)
    return SimpleNamespace(
        event_id=event_id,
        url=f"/events/{event_id}",
        viewer=viewer,
        stranger=stranger,
        viewer_headers=viewer_headers,
        stranger_headers=stranger_headers,
        checker=checker,
        attach=attach,
    )


async def test_detail_carries_files_only_for_a_reader_who_may_view_them(
    async_client, files_case
):
    case = files_case
    identifiers = await case.attach(2)

    allowed = await async_client.get(case.url, headers=case.viewer_headers)
    refused = await async_client.get(case.url, headers=case.stranger_headers)

    assert allowed.status_code == status.HTTP_200_OK
    assert [item["id"] for item in allowed.json()["files"]] == identifiers
    assert allowed.json()["files"][0]["file_url"] == (
        f"/api/v1/events/{case.event_id}/files/"
        f"event_{case.event_id}_{uuid.UUID(identifiers[0]).hex}.pdf"
    )
    assert refused.status_code == status.HTTP_200_OK
    assert refused.json() == {**allowed.json(), "files": []}
    assert case.checker.check_permission.await_args.kwargs == {
        "resource_type": "event",
        "resource_id": str(case.event_id),
        "permission": "view_without_attendee",
        "user_id": str(case.stranger.id),
    }

    # The validator of the answer with files never turns into a 304 for a
    # reader without them, and the other way round.
    assert allowed.headers["ETag"] != refused.headers["ETag"]
    for headers, foreign, expected in (
        (case.stranger_headers, allowed.headers["ETag"], 0),
        (case.viewer_headers, refused.headers["ETag"], 2),
    ):
        answer = await async_client.get(
            case.url, headers={**headers, "If-None-Match": foreign}
        )
        assert answer.status_code == status.HTTP_200_OK
        assert len(answer.json()["files"]) == expected
        assert answer.headers["Cache-Control"] == "private, no-store"
    unchanged = await async_client.get(
        case.url,
        headers={**case.stranger_headers, "If-None-Match": refused.headers["ETag"]},
    )
    assert unchanged.status_code == status.HTTP_304_NOT_MODIFIED
    assert unchanged.content == b""


async def test_detail_stays_readable_without_files_while_the_rule_cannot_be_checked(
    async_client, files_case
):
    case = files_case
    await case.attach(1)
    case.checker.check_permission.side_effect = SpiceDBUnavailableError("down")

    answer = await async_client.get(case.url, headers=case.viewer_headers)

    assert answer.status_code == status.HTTP_200_OK
    assert answer.json()["files"] == []
    assert answer.json()["title"] == "Open day"


async def test_detail_carries_at_most_the_newest_hundred_files(
    async_client, files_case
):
    case = files_case
    identifiers = await case.attach(103)

    answer = await async_client.get(case.url, headers=case.viewer_headers)

    assert [item["id"] for item in answer.json()["files"]] == identifiers[3:]


async def test_lists_neither_load_nor_send_files(async_client, db_session, files_case):
    case = files_case
    await case.attach(2)
    db_session.add(
        models.EventAttendance(
            event_id=case.event_id,
            user_id=case.viewer.id,
            qr_secret=secrets.token_urlsafe(16),
            qr_hmac=secrets.token_urlsafe(16),
        )
    )
    await db_session.commit()
    engine = db_session.bind.sync_engine
    statements: list[str] = []

    def record_statement(conn, cursor, statement, parameters, context, many):
        statements.append(statement)

    sa_event.listen(engine, "before_cursor_execute", record_statement)
    try:
        listed = await async_client.get("/events", headers=case.viewer_headers)
        mine = await async_client.get("/events/my", headers=case.viewer_headers)
        paged = await async_client.get("/events/my/page", headers=case.viewer_headers)
    finally:
        sa_event.remove(engine, "before_cursor_execute", record_statement)

    for items in (listed.json()["items"], mine.json(), paged.json()["items"]):
        assert [item["files"] for item in items] == [[]]
    assert statements
    assert not [text for text in statements if "event_files" in text]
    case.checker.check_permission.assert_not_awaited()


def test_event_model_has_no_orphaned_files_relationship() -> None:
    assert not hasattr(models.Event, "files")
