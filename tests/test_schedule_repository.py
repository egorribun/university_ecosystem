import uuid
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest
from sqlalchemy import text, update

import app.models as models
from app.repositories.schedule_repository import GroupRepository, ScheduleRepository


@pytest.mark.asyncio
async def test_group_repository_list_groups(db_session):
    repo = GroupRepository(db_session)

    # Create sample groups
    g_id1 = uuid.uuid4()
    g_id2 = uuid.uuid4()
    group1 = models.Group(id=g_id1, name="Group Alpha")
    group2 = models.Group(id=g_id2, name="Group Beta")
    db_session.add(group1)
    db_session.add(group2)
    await db_session.flush()

    # Test list_groups
    groups = await repo.list_groups()
    assert len(groups) >= 2
    assert any(g.name == "Group Alpha" for g in groups)
    assert any(g.name == "Group Beta" for g in groups)


@pytest.mark.asyncio
async def test_schedule_repository_get_by_group(db_session):
    group_id = uuid.uuid4()
    repo = ScheduleRepository(db_session)

    # Create sample group and schedule
    group = models.Group(id=group_id, name="Test Group Repo")
    db_session.add(group)

    item = models.Schedule(
        id=uuid.uuid4(),
        group_id=group_id,
        subject="Mathematics",
        weekday="monday",
        start_time=datetime(2026, 1, 1, 10, 0, tzinfo=UTC),
        end_time=datetime(2026, 1, 1, 11, 30, tzinfo=UTC),
        parity="both",
        lesson_type="lecture",
    )
    db_session.add(item)
    await db_session.flush()

    # Test get_by_group
    schedule = await repo.get_by_group(group_id)
    assert len(schedule) == 1
    assert schedule[0].subject == "Mathematics"


@pytest.mark.asyncio
async def test_schedule_repository_create_ensures_utc(db_session):
    repo = ScheduleRepository(db_session)

    group = models.Group(name="UTC-Test-Group")
    db_session.add(group)
    await db_session.flush()

    # Create with naive datetimes
    data = {
        "group_id": group.id,
        "subject": "Chemistry",
        "weekday": "wednesday",
        "start_time": datetime(2026, 1, 1, 10, 0),
        "end_time": datetime(2026, 1, 1, 11, 30),
        "parity": "odd",
        "lesson_type": "lab",
        "teacher": "Lab Prof",
        "room": "L1",
    }

    # This should trigger _ensure_utc in create override
    # We pass a dict to avoid Pydantic validation until inside create
    item = await repo.create(data)

    # SQLite might not preserve tzinfo after refresh
    if "sqlite" not in str(db_session.bind.url):
        assert item.start_time.tzinfo is not None
        assert item.start_time.utcoffset().total_seconds() == 0
    assert item.subject == "Chemistry"


def _uid(number: int) -> uuid.UUID:
    return uuid.UUID(int=(0xE << 124) + number)


# id: (weekday, start hour). By weekday, then start: 2, 4, 3, 1, 5.
_LESSONS = {
    1: ("tuesday", 9),
    2: ("monday", 12),
    3: ("tuesday", 8),
    4: ("monday", 15),
    5: ("wednesday", 7),
}
_IN_ORDER = [_uid(n) for n in (2, 4, 3, 1, 5)]


def _lesson(number: int, group_id: uuid.UUID, teacher: str | None = "Ada"):
    weekday, hour = _LESSONS.get(number, ("friday", 9))
    return models.Schedule(
        id=_uid(number),
        group_id=group_id,
        subject=f"Lesson {number}",
        teacher=teacher,
        weekday=weekday,
        start_time=datetime(2026, 1, 1, hour, tzinfo=UTC),
        end_time=datetime(2026, 1, 1, hour + 1, tzinfo=UTC),
    )


@pytest.fixture
async def two_groups(db_session):
    """One group with five lessons, another with lessons of two more teachers."""
    mine, other = models.Group(name="Mine"), models.Group(name="Other")
    db_session.add_all([mine, other])
    await db_session.flush()
    rows = [_lesson(n, mine.id) for n in _LESSONS]
    rows += [
        _lesson(6, other.id, teacher="Bo"),
        _lesson(7, other.id, teacher="Cy"),
        _lesson(8, other.id, teacher=""),
        _lesson(9, other.id, teacher=None),
    ]
    for row in rows:
        db_session.add(row)
        await db_session.flush()
    return mine.id, other.id


async def test_group_timetable_runs_by_weekday_then_start(db_session, two_groups):
    repo = ScheduleRepository(db_session)

    of_group = await repo.get_by_group(two_groups[0])

    assert [row.id for row in of_group] == _IN_ORDER


async def test_group_timetable_is_bounded_but_conflict_candidates_are_not(
    db_session, two_groups, monkeypatch
):
    monkeypatch.setattr(ScheduleRepository, "_MAX_ITEMS_PER_GROUP", 2)
    repo = ScheduleRepository(db_session)

    shown = await repo.get_by_group(two_groups[0])
    candidates = await repo.get_conflict_candidates(two_groups[0], None)

    assert [row.id for row in shown] == _IN_ORDER[:2]
    assert [row.id for row in candidates] == _IN_ORDER


@pytest.mark.parametrize(
    ("teacher", "added"),
    [
        (None, []),
        ("", []),
        ("Bo", [6]),
        (("Bo", "", "Cy"), [6, 7]),
        ((), []),
    ],
    ids=["no-teacher", "blank", "one", "several", "empty-list"],
)
async def test_conflict_candidates_are_the_group_and_the_named_teachers(
    db_session, two_groups, teacher, added
):
    candidates = await ScheduleRepository(db_session).get_conflict_candidates(
        two_groups[0], teacher
    )

    assert [row.id for row in candidates] == [_uid(n) for n in added] + _IN_ORDER
    assert {row.subject for row in candidates} >= {f"Lesson {n}" for n in _LESSONS}


async def test_locked_reads_see_the_row_as_another_writer_left_it(
    db_session, two_groups
):
    repo = ScheduleRepository(db_session)
    cached = await db_session.get(models.Schedule, _uid(1))
    # The write bypasses the identity map, like a commit of another worker.
    await db_session.execute(
        update(models.Schedule)
        .where(models.Schedule.id == _uid(1))
        .values(subject="Moved")
        .execution_options(synchronize_session=False)
    )
    assert cached.subject == "Lesson 1"

    fresh = await repo.get_for_update_fresh(str(_uid(1)))

    assert fresh is not None
    assert (fresh.id, fresh.subject) == (_uid(1), "Moved")
    assert await repo.get_for_update_fresh(_uid(99)) is None


async def test_schedule_lock_is_one_key_that_the_server_can_run(db_session):
    """PostgreSQL takes the lock; on SQLite stand-ins run the same statement."""
    namespace, operation = "university_ecosystem.schedule", "mutation"
    if db_session.get_bind().dialect.name == "postgresql":
        await ScheduleRepository(db_session).lock_schedule_mutations()

        held = await db_session.execute(
            text(
                "SELECT objsubid FROM pg_locks WHERE locktype = 'advisory' "
                "AND pid = pg_backend_pid() AND granted "
                "AND classid = hashtext(:namespace)::oid "
                "AND objid = hashtext(:operation)::oid"
            ),
            {"namespace": namespace, "operation": operation},
        )
        # Two-part keys are marked by 2.
        assert held.scalars().all() == [2]
        return
    locks: list[tuple[str, str]] = []
    connection = await db_session.connection()

    def install(conn) -> None:
        driver = conn.connection.dbapi_connection
        driver.create_function("hashtext", 1, lambda value: value)
        driver.create_function(
            "pg_advisory_xact_lock", 2, lambda *key: locks.append(key)
        )

    await connection.run_sync(install)
    server = SimpleNamespace(
        execute=db_session.execute,
        get_bind=lambda: SimpleNamespace(dialect=SimpleNamespace(name="postgresql")),
    )

    await ScheduleRepository(server).lock_schedule_mutations()

    assert locks == [(namespace, operation)]


async def test_conflict_candidates_match_teacher_id_across_groups(
    db_session, user_factory
):
    teacher_user = await user_factory()
    group_a = models.Group(name="Group A")
    group_b = models.Group(name="Group B")
    db_session.add_all([group_a, group_b])
    await db_session.flush()

    matched = models.Schedule(
        group_id=group_a.id,
        subject="Algorithms",
        teacher="Иванов И.И.",
        teacher_id=teacher_user.id,
        weekday="monday",
        start_time=datetime(2026, 9, 1, 9, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 1, 10, 30, tzinfo=UTC),
    )
    unrelated = models.Schedule(
        group_id=group_a.id,
        subject="History",
        teacher="Other",
        teacher_id=None,
        weekday="monday",
        start_time=datetime(2026, 9, 1, 11, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 1, 12, 30, tzinfo=UTC),
    )
    db_session.add_all([matched, unrelated])
    await db_session.flush()

    candidates = await ScheduleRepository(db_session).get_conflict_candidates(
        group_b.id, "И.И. Иванов", teacher_id=teacher_user.id
    )

    assert [row.id for row in candidates] == [matched.id]


async def test_conflict_candidates_match_teacher_name_case_and_whitespace_insensitively(
    db_session,
):
    group_a = models.Group(name="Group A")
    group_b = models.Group(name="Group B")
    db_session.add_all([group_a, group_b])
    await db_session.flush()

    matched = models.Schedule(
        group_id=group_a.id,
        subject="Calculus",
        teacher="  Prof. Ada  ",
        weekday="tuesday",
        start_time=datetime(2026, 9, 2, 9, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 2, 10, 30, tzinfo=UTC),
    )
    unrelated = models.Schedule(
        group_id=group_a.id,
        subject="Optics",
        teacher="Prof. Bob",
        weekday="tuesday",
        start_time=datetime(2026, 9, 2, 11, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 2, 12, 30, tzinfo=UTC),
    )
    db_session.add_all([matched, unrelated])
    await db_session.flush()

    candidates = await ScheduleRepository(db_session).get_conflict_candidates(
        group_b.id, "prof. ada"
    )

    assert [row.id for row in candidates] == [matched.id]


async def test_conflict_candidates_match_unicode_teacher_names_on_sqlite(db_session):
    group_a = models.Group(name="Group A")
    group_b = models.Group(name="Group B")
    db_session.add_all([group_a, group_b])
    await db_session.flush()

    matched_ivanov = models.Schedule(
        group_id=group_a.id,
        subject="Linear Algebra",
        teacher="  Иванов И.И.  ",
        teacher_id=None,
        weekday="wednesday",
        start_time=datetime(2026, 9, 3, 9, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 3, 10, 30, tzinfo=UTC),
    )
    unrelated_petrov = models.Schedule(
        group_id=group_a.id,
        subject="Physics",
        teacher="Петров П.П.",
        teacher_id=None,
        weekday="wednesday",
        start_time=datetime(2026, 9, 3, 11, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 3, 12, 30, tzinfo=UTC),
    )
    unrelated_none = models.Schedule(
        group_id=group_a.id,
        subject="Seminar",
        teacher=None,
        teacher_id=None,
        weekday="wednesday",
        start_time=datetime(2026, 9, 3, 13, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 3, 14, 30, tzinfo=UTC),
    )
    group_b_lesson = models.Schedule(
        group_id=group_b.id,
        subject="Chemistry",
        teacher="Сидоров С.С.",
        teacher_id=None,
        weekday="wednesday",
        start_time=datetime(2026, 9, 3, 15, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 3, 16, 30, tzinfo=UTC),
    )
    db_session.add_all(
        [matched_ivanov, unrelated_petrov, unrelated_none, group_b_lesson]
    )
    await db_session.flush()

    repo = ScheduleRepository(db_session)
    expected_ids = {group_b_lesson.id, matched_ivanov.id}
    for teacher_query in ("Иванов И.И.", "иванов и.и.", "  ИВАНОВ И.И.  "):
        candidates = await repo.get_conflict_candidates(group_b.id, teacher_query)
        assert {row.id for row in candidates} == expected_ids


async def test_conflict_candidates_trim_non_space_teacher_whitespace_on_sqlite(
    db_session,
):
    group_a = models.Group(name="Group A")
    group_b = models.Group(name="Group B")
    db_session.add_all([group_a, group_b])
    await db_session.flush()

    matched = models.Schedule(
        group_id=group_a.id,
        subject="Topology",
        teacher="\tИванов И.И.\n\u00a0",
        teacher_id=None,
        weekday="thursday",
        start_time=datetime(2026, 9, 4, 9, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 4, 10, 30, tzinfo=UTC),
    )
    db_session.add(matched)
    await db_session.flush()

    candidates = await ScheduleRepository(db_session).get_conflict_candidates(
        group_b.id, "\r\nиванов и.и.\t"
    )
    assert [row.id for row in candidates] == [matched.id]
