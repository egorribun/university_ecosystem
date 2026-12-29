"""A lesson's teacher account: finding one's own lessons, and nothing more."""

from __future__ import annotations

import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
import pytest_asyncio
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import models
from app.cqrs.commands.schedule import (
    CreateScheduleCommand,
    CreateScheduleHandler,
)
from app.models.domain_events import AuditChainHead, StoredEvent
from app.schemas import schemas
from app.services import schedule_teacher_links as teacher_links
from app.services.audit_service import get_secure_audit_service
from app.services.schedule_teacher_links import list_unlinked_teachers
from tests.fixtures.auth.auth_fixtures import create_access_token

pytestmark = pytest.mark.asyncio

UserFactory = Callable[..., Awaitable[models.User]]


class Actors:
    def __init__(self, db: AsyncSession) -> None:
        self.db = db
        self.users: dict[str, models.User] = {}
        self.headers: dict[str, dict[str, str]] = {}
        self.group_id = uuid.uuid4()

    def id(self, name: str) -> str:
        return str(self.users[name].id)


@pytest_asyncio.fixture
async def actors(db_session: AsyncSession, user_factory: UserFactory) -> Actors:
    found = Actors(db_session)
    db_session.add(models.Group(id=found.group_id, name="CS-101"))
    await db_session.commit()
    people: dict[str, dict[str, Any]] = {
        "admin": {"role": "admin", "full_name": "Root"},
        "author": {"role": "teacher", "full_name": "Author"},
        "linked": {"role": "teacher", "full_name": "Linked"},
        "student": {"role": "student", "group_id": found.group_id},
        "retired": {"role": "teacher", "is_active": False},
    }
    for name, fields in people.items():
        found.users[name] = await user_factory(**fields)
    for name, user in found.users.items():
        if user.is_active:
            token, _ = await create_access_token(str(user.id), db_session)
            found.headers[name] = {"Authorization": f"Bearer {token}"}
    return found


def lesson(actors: Actors, *, hour: int = 9, **fields: Any) -> dict[str, Any]:
    return {
        "group_id": str(actors.group_id),
        "subject": "Algebra",
        "teacher": "A. Lovelace",
        "weekday": "monday",
        "start_time": f"1970-01-05T{hour:02d}:00:00",
        "end_time": f"1970-01-05T{hour:02d}:45:00",
        **fields,
    }


async def add(
    client: AsyncClient, actors: Actors, who: str, **fields: Any
) -> dict[str, Any]:
    response = await client.post(
        "/schedule", json=lesson(actors, **fields), headers=actors.headers[who]
    )
    assert response.status_code == 200, response.text
    return response.json()


async def mine(client: AsyncClient, actors: Actors, who: str) -> list[dict[str, Any]]:
    response = await client.get("/schedule/mine", headers=actors.headers[who])
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "private, no-store"
    return response.json()


async def stored_link(actors: Actors, lesson_id: str) -> str | None:
    found = await actors.db.scalar(
        select(models.Schedule.teacher_id)
        .where(models.Schedule.id == uuid.UUID(lesson_id))
        .execution_options(populate_existing=True)
    )
    return None if found is None else str(found)


async def recorded_links(
    actors: Actors, lesson_id: str
) -> list[tuple[str | None, str | None, str | None]]:
    """``(account before, account after, actor)`` of the lesson's update events."""
    rows = await actors.db.execute(
        select(StoredEvent.payload, StoredEvent.metadata_)
        .where(StoredEvent.aggregate_id == lesson_id)
        .where(StoredEvent.event_type == "SCHEDULE_UPDATED")
        .order_by(StoredEvent.sequence_number)
    )
    return [
        (
            payload["previous_state"]["teacher_id"],
            payload["current_state"]["teacher_id"],
            metadata["actor_id"],
        )
        for payload, metadata in rows.all()
    ]


async def assert_chains_hold(actors: Actors) -> None:
    report = await get_secure_audit_service().verify_chains(
        actors.db, aggregate_type="schedule"
    )
    assert report.is_valid, (report.chain_failures, report.head_problems)


async def test_admin_links_and_the_linked_teacher_finds_the_lesson(
    async_client: AsyncClient, actors: Actors
) -> None:
    created = await add(
        async_client,
        actors,
        "admin",
        teacher_id=actors.id("linked"),
        lesson_type="lecture",
    )
    assert created["teacher_id"] == actors.id("linked")
    await add(async_client, actors, "admin", hour=11)

    (found,) = await mine(async_client, actors, "linked")
    assert found["id"] == created["id"]
    assert found["group_name"] == "CS-101"
    assert found["lesson_type_display"]
    for other in ("author", "student", "admin"):
        assert await mine(async_client, actors, other) == []


async def test_the_account_id_is_hidden_from_students_and_guests(
    async_client: AsyncClient, actors: Actors
) -> None:
    await add(async_client, actors, "admin", teacher_id=actors.id("linked"))
    url = f"/schedule/{actors.group_id}"

    for headers in (actors.headers["student"], {}):
        (seen,) = (await async_client.get(url, headers=headers)).json()
        assert seen["teacher_id"] is None
        assert seen["teacher"] == "A. Lovelace"
    (staff,) = (await async_client.get(url, headers=actors.headers["author"])).json()
    assert staff["teacher_id"] == actors.id("linked")


async def test_the_link_gives_no_right_over_the_lesson(
    async_client: AsyncClient, actors: Actors
) -> None:
    created = await add(async_client, actors, "author")
    other = await add(async_client, actors, "author", hour=11)
    url = f"/schedule/{created['id']}"
    assert (
        await async_client.patch(
            url,
            json={"teacher_id": actors.id("linked")},
            headers=actors.headers["admin"],
        )
    ).status_code == 200

    for target in (url, f"/schedule/{other['id']}"):
        changed = await async_client.patch(
            target, json={"room": "7"}, headers=actors.headers["linked"]
        )
        removed = await async_client.delete(target, headers=actors.headers["linked"])
        assert (changed.status_code, removed.status_code) == (403, 403)
    assert await stored_link(actors, created["id"]) == actors.id("linked")


async def test_a_teacher_links_only_themselves_but_keeps_or_removes_a_link(
    async_client: AsyncClient, actors: Actors
) -> None:
    headers = actors.headers["author"]
    refused = await async_client.post(
        "/schedule",
        json=lesson(actors, teacher_id=actors.id("linked")),
        headers=headers,
    )
    assert refused.status_code == 403
    created = await add(async_client, actors, "author", teacher_id=actors.id("author"))
    url = f"/schedule/{created['id']}"

    refused = await async_client.patch(
        url, json={"teacher_id": actors.id("linked")}, headers=headers
    )
    assert refused.status_code == 403
    await async_client.patch(
        url, json={"teacher_id": actors.id("linked")}, headers=actors.headers["admin"]
    )
    # Unchanged, or left out: the author still edits the lesson and the link stays.
    for body in ({"teacher_id": actors.id("linked")}, {"room": "3"}):
        assert (
            await async_client.patch(url, json=body, headers=headers)
        ).status_code == 200
        assert await stored_link(actors, created["id"]) == actors.id("linked")
    assert (
        await async_client.patch(url, json={"teacher_id": None}, headers=headers)
    ).status_code == 200
    assert await stored_link(actors, created["id"]) is None


@pytest.mark.parametrize("target", ["student", "admin", "retired", "nobody"])
async def test_only_an_active_teacher_can_be_linked(
    async_client: AsyncClient, actors: Actors, target: str
) -> None:
    teacher_id = actors.id(target) if target in actors.users else str(uuid.uuid4())
    headers = actors.headers["admin"]
    created = await add(async_client, actors, "admin")
    responses = [
        await async_client.post(
            "/schedule",
            json=lesson(actors, hour=11, teacher_id=teacher_id),
            headers=headers,
        ),
        await async_client.patch(
            f"/schedule/{created['id']}",
            json={"teacher_id": teacher_id},
            headers=headers,
        ),
        await async_client.post(
            "/schedule/teacher-links",
            json={"teacher": "A. Lovelace", "teacher_id": teacher_id},
            headers=headers,
        ),
    ]
    assert [response.status_code for response in responses] == [422, 422, 422]
    assert await stored_link(actors, created["id"]) is None


@pytest.mark.parametrize(
    ("language", "message"),
    [
        ("ru", "Этот аккаунт нельзя указать преподавателем занятия"),
        ("en", "This account cannot be set as the lesson's teacher"),
    ],
)
async def test_a_refused_account_is_explained_in_the_callers_language(
    async_client: AsyncClient, actors: Actors, language: str, message: str
) -> None:
    refused = await async_client.post(
        "/schedule",
        json=lesson(actors, teacher_id=actors.id("student")),
        headers={**actors.headers["admin"], "Accept-Language": language},
    )

    assert (refused.status_code, refused.json()["detail"]) == (422, message)


async def test_a_teacher_of_another_tenant_cannot_be_linked(
    async_client: AsyncClient, actors: Actors
) -> None:
    tenant = models.Tenant(id=uuid.uuid4(), name="Other", slug="other")
    actors.db.add(tenant)
    await actors.db.commit()
    stranger = actors.users["linked"]
    stranger.tenant_id = tenant.id
    actors.db.add(stranger)
    await actors.db.commit()

    refused = await async_client.post(
        "/schedule",
        json=lesson(actors, teacher_id=str(stranger.id)),
        headers=actors.headers["admin"],
    )
    assert refused.status_code == 422
    accounts = await async_client.get(
        "/schedule/teacher-accounts", headers=actors.headers["admin"]
    )
    assert [account["full_name"] for account in accounts.json()] == ["Author"]


async def test_the_picker_lists_teachers_for_an_admin_and_oneself_for_a_teacher(
    async_client: AsyncClient, actors: Actors
) -> None:
    url = "/schedule/teacher-accounts"
    listed = await async_client.get(url, headers=actors.headers["admin"])
    assert [account["full_name"] for account in listed.json()] == ["Author", "Linked"]
    own = await async_client.get(url, headers=actors.headers["author"])
    assert own.json() == [
        {
            "id": actors.id("author"),
            "full_name": "Author",
            "email": actors.users["author"].email,
        }
    ]
    refused = await async_client.get(url, headers=actors.headers["student"])
    assert refused.status_code == 403


async def test_an_admin_maps_a_name_once_and_linked_lessons_stay(
    async_client: AsyncClient, actors: Actors
) -> None:
    second = uuid.uuid4()
    actors.db.add(models.Group(id=second, name="CS-102"))
    await actors.db.commit()
    first = await add(async_client, actors, "admin")
    also = await add(async_client, actors, "admin", hour=11, group_id=str(second))
    kept = await add(
        async_client, actors, "admin", hour=13, teacher_id=actors.id("author")
    )
    similar = await add(async_client, actors, "admin", hour=15, teacher="a. lovelace")
    await add(async_client, actors, "admin", hour=17, teacher="")
    admin = actors.headers["admin"]

    unlinked = await async_client.get("/schedule/unlinked-teachers", headers=admin)
    assert sorted(unlinked.json(), key=lambda row: row["teacher"]) == [
        {"teacher": "A. Lovelace", "lessons": 2, "groups": ["CS-101", "CS-102"]},
        {"teacher": "a. lovelace", "lessons": 1, "groups": ["CS-101"]},
    ]
    body = {"teacher": "A. Lovelace", "teacher_id": actors.id("linked")}
    linked = await async_client.post(
        "/schedule/teacher-links", json=body, headers=admin
    )
    assert linked.json() == {"linked": 2}
    again = await async_client.post("/schedule/teacher-links", json=body, headers=admin)
    assert again.json() == {"linked": 0}
    assert {row["id"] for row in await mine(async_client, actors, "linked")} == {
        first["id"],
        also["id"],
    }
    assert await stored_link(actors, kept["id"]) == actors.id("author")
    assert await stored_link(actors, similar["id"]) is None
    # The history of every linked lesson says so, chained after its creation.
    for row in (first, also):
        assert await recorded_links(actors, row["id"]) == [
            (None, actors.id("linked"), actors.id("admin"))
        ]
    assert await recorded_links(actors, kept["id"]) == []
    await assert_chains_hold(actors)


async def test_the_mapping_is_for_administrators(
    async_client: AsyncClient, actors: Actors
) -> None:
    body = {"teacher": "A. Lovelace", "teacher_id": actors.id("author")}
    for who in ("author", "student"):
        headers = actors.headers[who]
        listed = await async_client.get("/schedule/unlinked-teachers", headers=headers)
        written = await async_client.post(
            "/schedule/teacher-links", json=body, headers=headers
        )
        assert (listed.status_code, written.status_code) == (403, 403)
    blank = await async_client.post(
        "/schedule/teacher-links",
        json={**body, "teacher": ""},
        headers=actors.headers["admin"],
    )
    assert blank.status_code == 422


async def test_a_role_change_leaves_the_link_but_ignores_it(
    async_client: AsyncClient, actors: Actors
) -> None:
    created = await add(async_client, actors, "admin", teacher_id=actors.id("linked"))
    teacher = actors.users["linked"]
    teacher.role = models.UserRole.STUDENT
    actors.db.add(teacher)
    await actors.db.commit()

    assert await mine(async_client, actors, "linked") == []
    # The lesson stays editable as it was, the old link included.
    changed = await async_client.patch(
        f"/schedule/{created['id']}",
        json={"teacher_id": actors.id("linked"), "room": "9"},
        headers=actors.headers["admin"],
    )
    assert changed.status_code == 200


async def test_deleting_the_account_unlinks_its_lessons(
    async_client: AsyncClient, actors: Actors
) -> None:
    created = await add(async_client, actors, "admin", teacher_id=actors.id("linked"))
    response = await async_client.delete(
        f"/users/{actors.id('linked')}", headers=actors.headers["admin"]
    )
    assert response.status_code == 200, response.text
    assert await stored_link(actors, created["id"]) is None
    # The repository is not told who asked; the data access log records that.
    assert await recorded_links(actors, created["id"]) == [
        (actors.id("linked"), None, None)
    ]
    # The erasure's own records take the chain's head mark with them.
    report = await get_secure_audit_service().verify_chains(actors.db, "schedule")
    assert (report.is_valid, report.chains, report.unmarked, report.behind) == (
        True,
        1,
        0,
        0,
    )


async def test_a_command_without_a_role_links_only_its_own_actor() -> None:
    data = schemas.ScheduleCreate.model_validate(
        {
            "group_id": str(uuid.uuid4()),
            "subject": "Algebra",
            "teacher_id": str(uuid.uuid4()),
            "weekday": "monday",
            "start_time": "1970-01-05T09:00:00",
            "end_time": "1970-01-05T10:00:00",
        }
    )
    service = AsyncMock()
    with pytest.raises(PermissionError):
        await CreateScheduleHandler(service).handle(
            CreateScheduleCommand(data=data, locale="en")
        )
    service.create_schedule.assert_not_awaited()


async def test_lesson_events_record_who_linked_and_unlinked_the_account(
    async_client: AsyncClient, actors: Actors
) -> None:
    created = await add(async_client, actors, "admin")
    url = f"/schedule/{created['id']}"
    headers = actors.headers["admin"]
    for account in (actors.id("linked"), None):
        response = await async_client.patch(
            url, json={"teacher_id": account}, headers=headers
        )
        assert response.status_code == 200, response.text

    assert await recorded_links(actors, created["id"]) == [
        (None, actors.id("linked"), actors.id("admin")),
        (actors.id("linked"), None, actors.id("admin")),
    ]


async def test_a_set_of_events_locks_every_chain_before_it_reads_the_heads() -> None:
    # Given in the reverse order of their locks: without sorting, this fails.
    lessons = sorted(
        (uuid.UUID(int=1), uuid.UUID(int=2)),
        key=lambda lesson: get_secure_audit_service()._chain_lock_id(
            "schedule", str(lesson)
        ),
        reverse=True,
    )
    db = AsyncMock()
    db.add_all = MagicMock()
    db.get_bind = MagicMock()
    db.get_bind.return_value.dialect.name = "postgresql"
    db.execute.return_value = MagicMock()

    async def record() -> None:
        await get_secure_audit_service().record_domain_events(
            db,
            event_type="SCHEDULE_UPDATED",
            aggregate_type="schedule",
            events=[(lesson_id, {}) for lesson_id in lessons],
        )

    db.scalar.return_value = "serializable"
    with pytest.raises(ValueError, match="READ COMMITTED"):
        await record()
    db.execute.assert_not_awaited()

    db.scalar.return_value = "read committed"
    await record()
    # The locks, the newest records, the head marks, then the marks' move.
    locks, _newest, _marks, moved = db.execute.await_args_list
    assert moved.args[0].table is AuditChainHead.__table__
    assert [row["last_sequence"] for row in moved.args[1]] == [1, 1]
    assert "pg_advisory_xact_lock" in str(locks.args[0])
    assert locks.args[1]["keys"] == sorted(locks.args[1]["keys"])
    assert len(locks.args[1]["keys"]) == len(lessons)
    (chained,) = db.add_all.call_args.args
    assert [event.sequence_number for event in chained] == [1, 1]
    db.flush.assert_awaited_once()


async def tenant_teacher(
    db: AsyncSession, factory: UserFactory, tenant_id: uuid.UUID | None, **fields: Any
) -> models.User:
    if tenant_id is not None and await db.get(models.Tenant, tenant_id) is None:
        db.add(models.Tenant(id=tenant_id, name="Campus", slug=str(tenant_id)[:8]))
        await db.commit()
    return await factory(role="teacher", tenant_id=tenant_id, **fields)


async def test_the_teachers_of_a_tenant_are_listed_and_linked_within_it(
    db_session: AsyncSession, user_factory: UserFactory
) -> None:
    campus = uuid.uuid4()
    own = await tenant_teacher(db_session, user_factory, campus, full_name="Own")
    await tenant_teacher(db_session, user_factory, None, full_name="Outside")
    group = models.Group(id=uuid.uuid4(), name="CS-201")
    db_session.add_all([group, row_of(group, "Own")])
    await db_session.commit()

    listed = await teacher_links.list_teacher_accounts(db_session, tenant_id=campus)
    await teacher_links.require_teacher_account(db_session, own.id, tenant_id=campus)
    linked = await teacher_links.link_teacher_name(
        db_session, "Own", own.id, tenant_id=campus
    )

    assert listed == [(own.id, "Own", own.email)]
    assert linked == 1


async def test_accounts_are_listed_by_name_then_address_up_to_the_limit(
    db_session: AsyncSession,
    user_factory: UserFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for email, name in (
        ("z@campus.example", "Same"),
        ("a@campus.example", "Same"),
        ("b@campus.example", None),
    ):
        await user_factory(role="teacher", email=email, full_name=name)

    listed = await teacher_links.list_teacher_accounts(db_session, tenant_id=None)
    assert [(name, email) for _, name, email in listed] == [
        ("", "b@campus.example"),
        ("Same", "a@campus.example"),
        ("Same", "z@campus.example"),
    ]
    monkeypatch.setattr(teacher_links, "_MAX_ACCOUNTS", 2)
    assert (
        await teacher_links.list_teacher_accounts(db_session, tenant_id=None)
        == listed[:2]
    )


def row_of(
    group: models.Group,
    teacher: str,
    *,
    weekday: str = "monday",
    hour: int = 9,
    teacher_id: uuid.UUID | None = None,
) -> models.Schedule:
    return models.Schedule(
        group_id=group.id,
        subject="Algebra",
        teacher=teacher,
        teacher_id=teacher_id,
        weekday=weekday,
        start_time=datetime(1970, 1, 5, hour, tzinfo=UTC),
        end_time=datetime(1970, 1, 5, hour, 45, tzinfo=UTC),
    )


async def test_unlinked_names_are_listed_by_name_with_one_entry_per_group(
    db_session: AsyncSession,
) -> None:
    first = models.Group(id=uuid.uuid4(), name="A-1")
    last = models.Group(id=uuid.uuid4(), name="Z-1")
    namesakes = [models.Group(id=uuid.uuid4(), name="Z-1")]
    unnamed = models.Group(id=uuid.uuid4(), name=None)
    db_session.add_all([first, last, unnamed, *namesakes])
    db_session.add_all(
        [
            row_of(first, "Zeta"),
            row_of(last, "Alpha"),
            row_of(namesakes[0], "Alpha"),
            row_of(unnamed, "Omega"),
        ]
    )
    await db_session.commit()

    assert await teacher_links.list_unlinked_teachers(db_session) == [
        ("Alpha", 2, ["Z-1", "Z-1"]),
        ("Omega", 1, [""]),
        ("Zeta", 1, ["A-1"]),
    ]


async def test_own_lessons_are_ordered_by_day_and_time_up_to_the_limit(
    db_session: AsyncSession,
    user_factory: UserFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    teacher = await user_factory(role="teacher")
    group = models.Group(id=uuid.uuid4(), name=None)
    db_session.add(group)
    db_session.add_all(
        row_of(group, "Own", weekday=weekday, hour=hour, teacher_id=teacher.id)
        for weekday, hour in (("monday", 11), ("tuesday", 8), ("monday", 9))
    )
    await db_session.commit()

    async def slots() -> list[tuple[str, int, str]]:
        found = await teacher_links.list_own_lessons(db_session, teacher)
        return [(row.weekday, row.start_time.hour, name) for row, name in found]

    ordered = [("monday", 9, ""), ("monday", 11, ""), ("tuesday", 8, "")]
    assert await slots() == ordered
    monkeypatch.setattr(teacher_links, "_MAX_OWN_LESSONS", 2)
    assert await slots() == ordered[:2]


async def test_a_bulk_link_records_each_lesson_in_the_schedule_history(
    db_session: AsyncSession, user_factory: UserFactory
) -> None:
    teacher = await user_factory(role="teacher")
    group = models.Group(id=uuid.uuid4(), name="CS-301")
    lesson_row = row_of(group, "Own")
    db_session.add_all([group, lesson_row])
    await db_session.commit()

    await teacher_links.link_teacher_name(db_session, "Own", teacher.id, tenant_id=None)

    (event,) = (await db_session.scalars(select(StoredEvent))).all()
    assert (event.aggregate_type, event.aggregate_id) == (
        "schedule",
        str(lesson_row.id),
    )
    assert event.payload["schedule_id"] == str(lesson_row.id)


async def test_unlinked_names_and_their_groups_are_listed_in_order(
    db_session: AsyncSession,
) -> None:
    # Created in the opposite order of their names; two groups share a name.
    later, earlier, namesake, unnamed = (
        models.Group(name=name) for name in ("B-2", "A-1", "B-2", None)
    )
    for group in (later, earlier, namesake, unnamed):
        db_session.add(group)
        await db_session.flush()
    for teacher, group in (
        ("Zed", later),
        ("Zed", earlier),
        ("Zed", earlier),
        ("Ada", later),
        ("Ada", namesake),
        ("Mia", unnamed),
    ):
        db_session.add(
            models.Schedule(
                group_id=group.id,
                subject="Algebra",
                teacher=teacher,
                weekday="monday",
                start_time=datetime(1970, 1, 5, 9, 0),
                end_time=datetime(1970, 1, 5, 9, 45),
            )
        )
    await db_session.commit()

    found = await list_unlinked_teachers(db_session)

    assert found == [
        ("Ada", 2, ["B-2", "B-2"]),
        ("Mia", 1, [""]),
        ("Zed", 3, ["A-1", "B-2"]),
    ]
