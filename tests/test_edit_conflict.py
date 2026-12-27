"""Two people edit one news item or event: the later save must not overwrite."""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock
from uuid import UUID

import pytest
import pytest_asyncio

from app import models
from app.core import database
from app.core.config.mixins.cors_settings import CorsSettingsMixin
from app.core.exceptions.domain import EditConflict
from app.core.localization import translate
from app.repositories.unit_of_work import uow_from_session
from app.schemas import schemas
from app.services.event_service import EventService
from app.services.news_service import NewsService
from app.services.vector_service import VectorService
from app.utils.edit_version import edit_needs_write, edit_version
from tests.fixtures.auth.auth_fixtures import create_access_token

_START = datetime(2035, 5, 4, 9, 30, tzinfo=UTC)
_FIELDS = ("title", "starts_at", "speaker")


def _record(**changes: Any) -> SimpleNamespace:
    values = {"title": "Open day", "starts_at": _START, "speaker": None, **changes}
    return SimpleNamespace(**values)


def test_one_stored_value_gives_one_version_from_a_row_and_from_a_response() -> None:
    row = _record(title="  Open day ", starts_at=_START.replace(tzinfo=None))
    moscow = _START.astimezone(timezone(timedelta(hours=3)))

    assert edit_version(row, _FIELDS) == edit_version(_record(), _FIELDS)
    assert edit_version(_record(starts_at=moscow), _FIELDS) == edit_version(
        _record(), _FIELDS
    )


@pytest.mark.parametrize(
    "change",
    [
        {"title": "Open days"},
        {"starts_at": _START + timedelta(microseconds=1)},
        {"speaker": ""},
    ],
    ids=["text", "instant", "empty-is-not-null"],
)
def test_a_changed_editable_value_changes_the_version(change: dict[str, Any]) -> None:
    assert edit_version(_record(**change), _FIELDS) != edit_version(_record(), _FIELDS)


def test_fields_outside_the_edit_form_leave_the_version_alone() -> None:
    assert edit_version(_record(embedding=[0.5]), _FIELDS) == edit_version(
        _record(embedding=None), _FIELDS
    )


@pytest.mark.parametrize(
    "header",
    [None, '"{version}"', '"older", "{version}"', "*"],
    ids=["no-precondition", "same", "one-of-a-list", "any"],
)
def test_an_edit_from_the_current_version_is_written(header: str | None) -> None:
    record = _record()
    version = edit_version(record, _FIELDS)
    if_match = None if header is None else header.format(version=version)

    assert edit_needs_write(record, _FIELDS, {"title": "New"}, if_match) is True


@pytest.mark.parametrize(
    "header",
    ['"older"', 'W/"{version}"', "{version}", ""],
    ids=["older", "weak", "unquoted", "empty"],
)
def test_an_edit_from_another_version_is_refused(header: str) -> None:
    record = _record()
    if_match = header.format(version=edit_version(record, _FIELDS))

    with pytest.raises(EditConflict):
        edit_needs_write(record, _FIELDS, {"title": "New"}, if_match)


def test_a_repeated_save_that_is_already_stored_writes_nothing() -> None:
    record = _record()
    updates = {"title": "Open day ", "starts_at": _START, "speaker": None}

    assert edit_needs_write(record, _FIELDS, updates, '"older"') is False


def test_one_value_that_is_not_stored_refuses_the_whole_stale_edit() -> None:
    with pytest.raises(EditConflict):
        edit_needs_write(
            _record(), _FIELDS, {"title": "Open day", "speaker": "Dean"}, '"older"'
        )


@pytest.mark.parametrize("if_match", ['"older"', ""], ids=["older", "empty"])
def test_an_empty_edit_with_an_older_version_is_refused(if_match: str) -> None:
    with pytest.raises(EditConflict):
        edit_needs_write(_record(), _FIELDS, {}, if_match)


@dataclass
class _Content:
    path: str
    text_field: str
    create: Callable[[], Awaitable[str]]


@pytest_asyncio.fixture
async def editor(async_client, db_session, user_factory):
    """The same client, signed in as an administrator."""
    admin = await user_factory(role="admin")
    token, _ = await create_access_token(str(admin.id), db_session)
    async_client.headers["Authorization"] = f"Bearer {token}"
    return SimpleNamespace(http=async_client, user=admin)


@pytest.fixture(params=["news", "events"])
def content(request: pytest.FixtureRequest, editor, db_session) -> _Content:
    async def create() -> str:
        if request.param == "news":
            row: Any = models.News(title="Open day", content="Come along")
        else:
            row = models.Event(
                title="Open day",
                description="Come along",
                starts_at=_START,
                ends_at=_START + timedelta(hours=2),
                created_by=editor.user.id,
                is_active=True,
            )
        db_session.add(row)
        await db_session.commit()
        return str(row.id)

    text_field = "content" if request.param == "news" else "description"
    return _Content(request.param, text_field, create)


async def _read(editor, url: str, language: str = "ru") -> dict[str, Any]:
    response = await editor.http.get(url, headers={"Accept-Language": language})
    assert response.status_code == 200, response.text
    return response.json()


async def _save(editor, url: str, body: dict[str, Any], version: str | None):
    headers = {"Accept-Language": "en"}
    if version is not None:
        headers["If-Match"] = f'"{version}"'
    return await editor.http.patch(url, json=body, headers=headers)


@pytest.mark.asyncio
async def test_the_second_save_from_one_version_is_refused_and_changes_nothing(
    editor, content: _Content
) -> None:
    url = f"/{content.path}/{await content.create()}"
    opened = (await _read(editor, url))["version"]

    first = await _save(editor, url, {"title": "First editor"}, opened)
    second = await _save(editor, url, {content.text_field: "Second editor"}, opened)

    assert first.status_code == 200, first.text
    assert first.json()["version"] != opened
    assert second.status_code == 412
    assert second.headers["content-type"] == "application/problem+json"
    problem = second.json()
    assert problem["type"].endswith("/probs/edit-conflict")
    assert problem["title"] == translate("titles.edit_conflict", locale="en")
    assert problem["detail"] == translate("errors.edit_conflict", locale="en")
    stored = await _read(editor, url)
    assert (stored["title"], stored[content.text_field]) == (
        "First editor",
        "Come along",
    )
    assert stored["version"] == first.json()["version"]


@pytest.mark.asyncio
async def test_saving_from_the_version_just_read_succeeds_again(
    editor, content: _Content
) -> None:
    url = f"/{content.path}/{await content.create()}"
    first = await _save(
        editor,
        url,
        {"title": "First editor"},
        (await _read(editor, url))["version"],
    )

    # The person has now seen the other change and saves over it on purpose.
    second = await _save(
        editor, url, {"title": "Second editor"}, first.json()["version"]
    )

    assert second.status_code == 200, second.text
    assert (await _read(editor, url))["title"] == "Second editor"


@pytest.mark.asyncio
async def test_a_client_without_the_header_saves_as_before(
    editor, content: _Content
) -> None:
    url = f"/{content.path}/{await content.create()}"

    assert (await _save(editor, url, {"title": "First"}, None)).status_code == 200
    assert (await _save(editor, url, {"title": "Second"}, None)).status_code == 200
    assert (await _read(editor, url))["title"] == "Second"


@pytest.mark.asyncio
async def test_a_save_repeated_after_a_lost_answer_is_accepted(
    editor, content: _Content
) -> None:
    url = f"/{content.path}/{await content.create()}"
    opened = (await _read(editor, url))["version"]
    body = {"title": "Sent twice"}

    first = await _save(editor, url, body, opened)
    repeated = await _save(editor, url, body, opened)

    assert repeated.status_code == 200, repeated.text
    assert repeated.json()["version"] == first.json()["version"]
    assert repeated.json()["title"] == "Sent twice"


@pytest.mark.asyncio
async def test_one_record_has_one_version_in_every_language_and_in_lists(
    editor, content: _Content
) -> None:
    record_id = await content.create()
    url = f"/{content.path}/{record_id}"
    saved = await _save(editor, url, {"title_en": "Open day in English"}, None)

    russian = await _read(editor, url, "ru")
    english = await _read(editor, url, "en")
    listed = await _read(editor, f"/{content.path}", "en")
    items = listed["items"] if isinstance(listed, dict) else listed

    assert english["title"] == "Open day in English"
    assert russian["title"] == "Open day"
    assert {
        saved.json()["version"],
        russian["version"],
        english["version"],
        next(item["version"] for item in items if item["id"] == record_id),
    } == {saved.json()["version"]}
    assert len(russian["version"]) == 64


@pytest.mark.asyncio
async def test_background_writes_do_not_count_as_an_edit(
    editor, content: _Content, db_session
) -> None:
    record_id = await content.create()
    url = f"/{content.path}/{record_id}"
    opened = (await _read(editor, url))["version"]
    model = models.News if content.path == "news" else models.Event
    row = await db_session.get(model, UUID(record_id))
    vector = [0.25] * 1536
    # SQLite keeps the vector column as text.
    sqlite = db_session.get_bind().dialect.name == "sqlite"
    row.embedding = json.dumps(vector) if sqlite else vector
    await db_session.commit()

    saved = await _save(editor, url, {"title": "Still mine"}, opened)

    assert saved.status_code == 200, saved.text


@pytest.mark.asyncio
async def test_a_save_committed_after_an_earlier_read_is_seen(
    editor, content: _Content
) -> None:
    """The caller may still hold the row it read before the locked update."""
    record_id = UUID(await content.create())
    url = f"/{content.path}/{record_id}"
    opened = f'"{(await _read(editor, url))["version"]}"'
    model = models.News if content.path == "news" else models.Event

    async with database.async_session() as session:
        uow, vectors = uow_from_session(session), VectorService(session)
        held = await session.get(model, record_id)
        assert (await _save(editor, url, {"title": "Theirs"}, None)).status_code == 200

        with pytest.raises(EditConflict):
            if content.path == "news":
                await NewsService(uow, vectors).update_news(
                    record_id, schemas.NewsUpdate(title="Mine"), if_match=opened
                )
            else:
                await EventService(uow, vectors).update_event(
                    record_id, schemas.EventUpdate(title="Mine"), if_match=opened
                )
        assert held is not None

    assert (await _read(editor, url))["title"] == "Theirs"


@pytest.mark.parametrize(
    ("update_schema", "model"),
    [(schemas.NewsUpdate, models.News), (schemas.EventUpdate, models.Event)],
    ids=["news", "events"],
)
def test_every_field_an_edit_can_change_is_part_of_the_version(
    update_schema, model
) -> None:
    assert set(update_schema.model_fields) <= set(model.__table__.columns.keys())


@pytest.mark.asyncio
async def test_an_empty_save_from_an_older_version_is_refused(
    editor, content: _Content
) -> None:
    url = f"/{content.path}/{await content.create()}"
    opened = (await _read(editor, url))["version"]

    first = await _save(editor, url, {"title": "First editor"}, opened)
    empty = await _save(editor, url, {}, opened)

    assert first.status_code == 200, first.text
    assert empty.status_code == 412, empty.text
    assert empty.json()["type"].endswith("/probs/edit-conflict")


@pytest.mark.asyncio
async def test_the_conflict_message_is_localized_in_russian(
    editor, content: _Content
) -> None:
    url = f"/{content.path}/{await content.create()}"
    opened = (await _read(editor, url))["version"]

    first = await _save(editor, url, {"title": "First editor"}, opened)
    second = await editor.http.patch(
        url,
        json={content.text_field: "Second editor"},
        headers={"Accept-Language": "ru", "If-Match": f'"{opened}"'},
    )

    assert first.status_code == 200, first.text
    assert second.status_code == 412, second.text
    problem = second.json()
    assert problem["title"] == translate("titles.edit_conflict", locale="ru")
    assert problem["detail"] == translate("errors.edit_conflict", locale="ru")


def test_serialize_news_keeps_an_existing_version() -> None:
    existing = schemas.NewsOut(
        id=UUID("00000000-0000-4000-8000-000000000001"),
        title="Open day",
        content="Come along",
        title_en="Open day EN",
        content_en="Come along EN",
        created_at=_START,
        version="preserved-version",
    )
    service = NewsService(MagicMock(), MagicMock())

    result = service.serialize_news(existing, "en")

    assert result.version == "preserved-version"
    assert result.title == "Open day EN"


def test_cors_settings_allow_if_match_header() -> None:
    assert "If-Match" in CorsSettingsMixin().cors_allow_headers_list
