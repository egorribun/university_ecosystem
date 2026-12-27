import uuid
from datetime import UTC, datetime
from typing import cast
from unittest.mock import AsyncMock, MagicMock

import pytest
from dishka import Provider, Scope, make_async_container, provide
from httpx import ASGITransport, AsyncClient

import app.models as models
from app.api.deps import (
    get_current_user_from_dishka,
    get_current_user_optional_from_dishka,
)
from app.core.csrf import CSRF_COOKIE_NAME, CSRF_HEADER_NAME
from app.core.database import get_db
from app.core.exceptions.domain import BusinessRuleViolation
from app.cqrs.bus import CommandBus, QueryBus
from app.main import app
from tests.conftest import install_dishka_override


@pytest.fixture
def mock_user():
    user = MagicMock(spec=models.User)
    user.id = uuid.uuid4()
    user.role = "admin"
    user.tenant_id = None
    return user


@pytest.fixture
def mock_db():
    db = AsyncMock()
    # Mock for sched = await db.get(models.Schedule, schedule_id)
    mock_sched = MagicMock(spec=models.Schedule)
    mock_sched.id = uuid.uuid4()
    mock_sched.group_id = uuid.uuid4()
    mock_sched.subject = "Test Subject"
    mock_sched.weekday = "1"
    mock_sched.start_time = datetime(2026, 1, 1, 9, 0, tzinfo=UTC)
    mock_sched.end_time = datetime(2026, 1, 1, 10, 30, tzinfo=UTC)
    mock_sched.teacher = "Test Teacher"
    mock_sched.teacher_id = None
    mock_sched.room = "101"
    mock_sched.parity = "both"
    mock_sched.lesson_type = "lecture"
    db.get.return_value = mock_sched
    return db


@pytest.fixture
def mock_schedule_handler():
    handler = AsyncMock()
    result = MagicMock()
    result.payload = [
        {
            "id": str(uuid.uuid4()),
            "group_id": str(uuid.uuid4()),
            "subject": "Test Subject",
            "weekday": "1",
            "start_time": datetime(2026, 1, 1, 9, 0, tzinfo=UTC),
            "end_time": datetime(2026, 1, 1, 10, 30, tzinfo=UTC),
            "teacher": "Test Teacher",
            "room": "101",
            "parity": "both",
            "lesson_type": "lecture",
        }
    ]
    result.etag = "sched-etag"
    result.not_modified = False
    handler.handle.return_value = result
    return handler


@pytest.fixture
def mock_schedule_service():
    service = AsyncMock()

    # Mock create
    mock_created = MagicMock(spec=models.Schedule)
    mock_created.id = uuid.uuid4()
    mock_created.group_id = uuid.uuid4()
    mock_created.subject = "Test Subject"
    mock_created.weekday = "1"
    mock_created.start_time = datetime(2026, 1, 1, 9, 0, tzinfo=UTC)
    mock_created.end_time = datetime(2026, 1, 1, 10, 30, tzinfo=UTC)
    mock_created.teacher = "Test Teacher"
    mock_created.teacher_id = None
    mock_created.room = "101"
    mock_created.parity = "both"
    mock_created.lesson_type = "lecture"
    mock_created.lesson_type_display = "Lecture"
    mock_created.creator_id = None
    service.create_schedule.return_value = mock_created

    # Mock update
    mock_updated = MagicMock(spec=models.Schedule)
    mock_updated.id = uuid.uuid4()
    mock_updated.group_id = uuid.uuid4()
    mock_updated.subject = "Test Subject"
    mock_updated.weekday = "1"
    mock_updated.start_time = datetime(2026, 1, 1, 9, 0, tzinfo=UTC)
    mock_updated.end_time = datetime(2026, 1, 1, 10, 30, tzinfo=UTC)
    mock_updated.teacher = "New Teacher"
    mock_updated.teacher_id = None
    mock_updated.room = "101"
    mock_updated.parity = "both"
    mock_updated.lesson_type = "lecture"
    mock_updated.lesson_type_display = "Lecture"
    mock_updated.creator_id = None
    service.get_by_id.return_value = mock_updated
    service.update_schedule.return_value = mock_updated

    # Mock delete
    service.delete_schedule.return_value = True

    return service


@pytest.mark.asyncio
async def test_schedule_api_coverage(
    mock_user, mock_db, mock_schedule_handler, mock_schedule_service
):
    # We override get_schedule_service dependency

    app.dependency_overrides[get_current_user_from_dishka] = lambda: mock_user
    app.dependency_overrides[get_current_user_optional_from_dishka] = lambda: None
    install_dishka_override(app, ScheduleService=mock_schedule_service)
    install_dishka_override(app, GetScheduleHandler=mock_schedule_handler)
    # We also keep get_db override if needed by other deps,
    # but schedule endpoints now use service
    app.dependency_overrides[get_db] = lambda: mock_db

    mock_query_bus = AsyncMock(spec=QueryBus)
    mock_query_bus.execute.side_effect = mock_schedule_handler.handle

    mock_command_bus = AsyncMock(spec=CommandBus)

    async def mock_command_bus_execute(command):
        if command.__class__.__name__ == "CreateScheduleCommand":
            return await mock_schedule_service.create_schedule(
                user=mock_user, data=command.data
            )
        elif command.__class__.__name__ == "UpdateScheduleCommand":
            return await mock_schedule_service.update_schedule(
                user=mock_user, schedule_id=command.schedule_id, data=command.data
            )
        elif command.__class__.__name__ == "DeleteScheduleCommand":
            return await mock_schedule_service.delete_schedule(
                user=mock_user, schedule_id=command.schedule_id
            )
        return None

    mock_command_bus.execute.side_effect = mock_command_bus_execute

    class TestProvider(Provider):
        @provide(scope=Scope.REQUEST)
        def query_bus(self) -> QueryBus:
            return cast(QueryBus, mock_query_bus)

        @provide(scope=Scope.REQUEST)
        def command_bus(self) -> CommandBus:
            return cast(CommandBus, mock_command_bus)

    original_container = getattr(app.state, "dishka_container", None)
    app.state.dishka_container = make_async_container(TestProvider())

    try:
        async with AsyncClient(
            transport=ASGITransport(app=app),
            base_url="http://testserver",
        ) as ac:
            csrf_response = await ac.get("/api/v1/auth/csrf-cookie")
            assert csrf_response.status_code == 200
            csrf_token = ac.cookies.get(CSRF_COOKIE_NAME)
            assert csrf_token
            ac.headers[CSRF_HEADER_NAME] = csrf_token

            gid = str(uuid.uuid4())
            # Test get schedule (uses handler)
            res = await ac.get(f"/api/v1/schedule/{gid}")
            assert res.status_code == 200
            assert res.headers["ETag"] == "sched-etag"

            # Test get schedule 304 Not Modified
            mock_schedule_handler.handle.return_value.not_modified = True
            res = await ac.get(
                f"/api/v1/schedule/{gid}", headers={"If-None-Match": "sched-etag"}
            )
            assert res.status_code == 304

            sid = str(uuid.uuid4())
            # Test update schedule
            res = await ac.patch(
                f"/api/v1/schedule/{sid}",
                json={"teacher": "New Teacher", "group_id": str(gid)},
            )
            assert res.status_code == 200
            assert mock_schedule_service.update_schedule.called

            # The public PATCH route must retain FastAPI's 422 contract for
            # JSON values that cannot represent a ScheduleUpdate object. This
            # exercises the before-validator's non-Mapping passthrough while
            # proving malformed bodies never reach the mutation command.
            update_calls = mock_schedule_service.update_schedule.await_count
            command_calls = mock_command_bus.execute.await_count
            for invalid_body in ([], "not-an-object", 7, None):
                invalid = await ac.patch(
                    f"/api/v1/schedule/{sid}",
                    json=invalid_body,
                )
                assert invalid.status_code == 422
                assert isinstance(invalid.json()["detail"], list)

            assert mock_schedule_service.update_schedule.await_count == update_calls
            assert mock_command_bus.execute.await_count == command_calls

            # Test delete schedule
            res = await ac.delete(f"/api/v1/schedule/{sid}")
            assert res.status_code == 200
            assert res.json() == {"ok": True}
    finally:
        # Cleaned up by conftest
        pass
        if hasattr(app.state, "dishka_container"):
            await app.state.dishka_container.close()
        app.state.dishka_container = original_container


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("locale", "expected_detail", "expected_title"),
    [
        ("en", "Schedule entry conflicts with an existing lesson", "Resource Conflict"),
        (
            "ru",
            "Запись расписания конфликтует с существующим занятием",
            "Конфликт ресурсов",
        ),
    ],
)
async def test_schedule_patch_conflict_returns_localized_409(
    locale, expected_detail, expected_title, mock_user
):
    mock_user.role = "teacher"
    command_bus = AsyncMock(spec=CommandBus)
    command_bus.execute.side_effect = BusinessRuleViolation("internal conflict details")

    class TestProvider(Provider):
        @provide(scope=Scope.REQUEST)
        def command_bus(self) -> CommandBus:
            return cast(CommandBus, command_bus)

    previous_user_override = app.dependency_overrides.get(get_current_user_from_dishka)
    original_container = getattr(app.state, "dishka_container", None)
    app.dependency_overrides[get_current_user_from_dishka] = lambda: mock_user
    app.state.dishka_container = make_async_container(TestProvider())
    try:
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            csrf = await client.get("/api/v1/auth/csrf-cookie")
            assert csrf.status_code == 200
            token = client.cookies.get(CSRF_COOKIE_NAME)
            assert token
            schedule_id = uuid.uuid4()
            response = await client.patch(
                f"/api/v1/schedule/{schedule_id}?lang={locale}",
                headers={CSRF_HEADER_NAME: token},
                json={"subject": "Updated subject"},
            )

        assert response.status_code == 409
        assert response.headers["content-type"].startswith("application/problem+json")
        problem = response.json()
        trace_id = problem.pop("trace_id")
        assert problem == {
            "type": "about:blank",
            "title": expected_title,
            "status": 409,
            "detail": expected_detail,
            "instance": f"/api/v1/schedule/{schedule_id}",
        }
        assert trace_id is None or isinstance(trace_id, str)
        assert "internal conflict details" not in response.text
        command_bus.execute.assert_awaited_once()
    finally:
        await app.state.dishka_container.close()
        app.state.dishka_container = original_container
        if previous_user_override is None:
            app.dependency_overrides.pop(get_current_user_from_dishka, None)
        else:
            app.dependency_overrides[get_current_user_from_dishka] = (
                previous_user_override
            )
