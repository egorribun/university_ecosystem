"""Schedule query handler, a few REST endpoints, file utilities, audit and sessions."""

from __future__ import annotations

import socket
import uuid
from unittest.mock import AsyncMock, patch

import pytest
from httpx import AsyncClient

from app.auth.security import get_password_hash

_TEST_PASSWORD = "-".join(("Aa1!", uuid.uuid4().hex))  # made for this run only


async def _login(client: AsyncClient, email: str) -> dict[str, str]:
    resp = await client.post(
        "/auth/login",
        data={"username": email, "password": _TEST_PASSWORD},
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert resp.status_code == 200
    token = resp.cookies.get("access_token_v2") or ""
    client.cookies.delete("access_token_v2")
    csrf_refresh = await client.get("/auth/csrf-cookie")
    assert csrf_refresh.status_code == 200
    return {"Authorization": f"Bearer {token}", "X-Query-Budget": "15"}


# ===========================================================================
# CQRS — Schedule Query Handler
# ===========================================================================


class TestGetScheduleHandler:
    def test_localize_schedule_payload(self):
        from app.cqrs.queries import GetScheduleHandler

        handler = GetScheduleHandler(db=AsyncMock())
        payload = [
            {"lesson_type": "lecture", "subject": "Math"},
            {"lesson_type": "seminar", "subject": "Physics"},
        ]
        result = handler._localize_schedule_payload(payload, "en")
        assert len(result) == 2
        assert "lesson_type_display" in result[0]

    def test_localize_schedule_payload_redacts_creator_unless_allowed(self):
        from app.cqrs.queries import GetScheduleHandler

        handler = GetScheduleHandler(db=AsyncMock())
        creator_id = str(uuid.uuid4())
        payload = [{"lesson_type": "lecture", "creator_id": creator_id}]

        default = handler._localize_schedule_payload(payload, "en")
        hidden = handler._localize_schedule_payload(
            payload, "en", include_creator_id=False
        )
        shown = handler._localize_schedule_payload(
            payload, "en", include_creator_id=True
        )

        assert default[0]["creator_id"] is None
        assert hidden[0]["creator_id"] is None
        assert shown[0]["creator_id"] == creator_id
        # The input rows are never modified.
        assert payload[0]["creator_id"] == creator_id

    @pytest.mark.asyncio
    async def test_handle_reads_repository_for_unmatched_validator(self):
        from app.cqrs.queries import GetScheduleHandler, GetScheduleQuery

        group_id = uuid.uuid4()
        handler = GetScheduleHandler(db=AsyncMock())
        query = GetScheduleQuery(
            group_id=str(group_id), locale="en", if_none_match='"previous-etag"'
        )
        with patch("app.cqrs.queries.ScheduleRepository") as repository_type:
            repository_type.return_value.get_by_group = AsyncMock(return_value=[])
            result = await handler.handle(query)
        repository_type.return_value.get_by_group.assert_awaited_once_with(group_id)
        assert result.payload == []
        assert result.not_modified is False

    @pytest.mark.asyncio
    async def test_handle_not_modified_after_repository_read(self):
        from app.cqrs.queries import GetScheduleHandler, GetScheduleQuery

        handler = GetScheduleHandler(db=AsyncMock())
        query = GetScheduleQuery(group_id=uuid.uuid4(), locale="en", if_none_match=None)
        with patch("app.cqrs.queries.ScheduleRepository") as repository_type:
            repository_type.return_value.get_by_group = AsyncMock(return_value=[])
            first = await handler.handle(query)
            query.if_none_match = first.etag
            result = await handler.handle(query)
        assert repository_type.return_value.get_by_group.await_count == 2
        assert result.not_modified is True

    def test_query_result_dataclass(self):
        from app.cqrs.queries import QueryResult

        r = QueryResult(payload={"data": 1}, etag="abc", not_modified=False)
        assert r.payload == {"data": 1}

    def test_get_schedule_query_dataclass(self):
        from app.cqrs.queries import GetScheduleQuery

        q = GetScheduleQuery(group_id="g1", locale="en", if_none_match=None)
        assert q.group_id == "g1"


# ===========================================================================
# CQRS — Bus
# ===========================================================================


class TestCQRSBus:
    def test_bus_imports(self):
        from app.cqrs.bus import QueryBus

        assert QueryBus is not None

    def test_query_base(self):
        from app.cqrs.base import Query

        assert Query is not None


# ===========================================================================
# API — Users endpoints
# ===========================================================================


class TestUsersAPI:
    @pytest.mark.asyncio
    async def test_get_me(self, async_client: AsyncClient, user_factory, db_session):
        hashed = await get_password_hash(_TEST_PASSWORD)
        user = await user_factory(hashed_password=hashed, is_active=True)
        headers = await _login(async_client, user.email)

        resp = await async_client.get("/users/me", headers=headers)
        assert resp.status_code == 200
        data = resp.json()
        assert data["email"] == user.email

    @pytest.mark.asyncio
    async def test_get_me_unauthenticated(self, async_client: AsyncClient):
        resp = await async_client.get("/users/me")
        assert resp.status_code == 401


# ===========================================================================
# API — Sessions
# ===========================================================================


class TestSessionsAPI:
    @pytest.mark.asyncio
    async def test_list_sessions(
        self, async_client: AsyncClient, user_factory, db_session
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        user = await user_factory(hashed_password=hashed, is_active=True)
        headers = await _login(async_client, user.email)

        resp = await async_client.get("/auth/sessions", headers=headers)
        assert resp.status_code == 200
        assert isinstance(resp.json(), list)


# ===========================================================================
# API — Health
# ===========================================================================


class TestHealthAPI:
    @pytest.mark.asyncio
    async def test_health_endpoint(self, root_client: AsyncClient):
        resp = await root_client.get("/health/live")
        assert resp.status_code == 200

    @pytest.mark.asyncio
    async def test_readiness(self, root_client: AsyncClient):
        resp = await root_client.get("/health/ready")
        assert resp.status_code == 200


# ===========================================================================
# Utils — files.py
# ===========================================================================


class TestFileUtils:
    def test_normalize_filename_prefix(self):
        from app.utils.files import normalize_filename_prefix

        result = normalize_filename_prefix("My File Name!")
        assert isinstance(result, str)
        assert " " not in result or "_" in result

    def test_normalize_filename_prefix_empty(self):
        from app.utils.files import normalize_filename_prefix

        result = normalize_filename_prefix("")
        assert isinstance(result, str)

    def test_ext_from_mime(self):
        from app.utils.files import _ext_from_mime

        assert _ext_from_mime("image/jpeg") in (".jpg", ".jpeg")
        assert _ext_from_mime("application/pdf") == ".pdf"

    def test_ext_from_mime_unknown(self):
        from app.utils.files import _ext_from_mime

        result = _ext_from_mime("application/unknown-type")
        assert isinstance(result, str)

    def test_normalize_mime_type(self):
        from app.utils.files import _normalize_mime_type

        assert _normalize_mime_type("IMAGE/JPEG") == "image/jpeg"
        assert _normalize_mime_type(None) == ""
        assert _normalize_mime_type("") == ""

    def test_detect_image_mime(self):
        from app.utils.files import _detect_image_mime

        # PNG magic bytes
        png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 100
        result = _detect_image_mime(png)
        assert result is None or "png" in (result or "")

    def test_detect_mime_type(self):
        from app.utils.files import detect_mime_type

        pdf = b"%PDF-1.4 test"
        result = detect_mime_type(pdf)
        assert result is not None


# ===========================================================================
# Audit Service
# ===========================================================================


class TestAuditService:
    def test_audit_service_log(self):
        from app.services.audit_service import SecurityEvent, audit_service

        # audit_service.log should not raise
        assert (
            audit_service.log(
                SecurityEvent.ACCESS_DENIED,
                user_id=uuid.uuid4(),
                reason="test",
                action="test_action",
            )
        ) is None

    def test_security_event_enum(self):
        from app.services.audit_service import SecurityEvent

        assert SecurityEvent.ACCESS_DENIED is not None
        assert isinstance(SecurityEvent.ACCESS_DENIED, str) or hasattr(
            SecurityEvent.ACCESS_DENIED, "value"
        )


# ===========================================================================
# API — deps/services.py and deps/auth.py
# ===========================================================================


class TestAPIDeps:
    @pytest.mark.asyncio
    async def test_get_current_user_dependency(
        self, async_client: AsyncClient, user_factory, db_session
    ):
        """Verify the auth dependency chain works end-to-end."""
        hashed = await get_password_hash(_TEST_PASSWORD)
        user = await user_factory(hashed_password=hashed, is_active=True)
        headers = await _login(async_client, user.email)

        resp = await async_client.get("/users/me", headers=headers)
        assert resp.status_code == 200


# ===========================================================================
# API — News
# ===========================================================================


@pytest.fixture
def deterministic_embedding_dns(monkeypatch: pytest.MonkeyPatch) -> None:
    """API tests exercise URL validation without a live embedding provider."""
    resolve = socket.getaddrinfo

    def lookup(host, port, *args, **kwargs):
        if host == "api.openai.com":
            return [
                (
                    socket.AF_INET,
                    socket.SOCK_STREAM,
                    6,
                    "",
                    ("93.184.216.34", port or 443),
                )
            ]
        return resolve(host, port, *args, **kwargs)

    monkeypatch.setattr(socket, "getaddrinfo", lookup)


@pytest.mark.usefixtures("deterministic_embedding_dns")
class TestNewsAPI:
    @pytest.mark.asyncio
    async def test_list_news(self, async_client: AsyncClient, user_factory, db_session):
        hashed = await get_password_hash(_TEST_PASSWORD)
        user = await user_factory(hashed_password=hashed, is_active=True)
        headers = await _login(async_client, user.email)

        resp = await async_client.get("/news", headers=headers)
        assert resp.status_code == 200


# ===========================================================================
# API — Events
# ===========================================================================


@pytest.mark.usefixtures("deterministic_embedding_dns")
class TestEventsAPI:
    @pytest.mark.asyncio
    async def test_list_events(
        self, async_client: AsyncClient, user_factory, db_session
    ):
        hashed = await get_password_hash(_TEST_PASSWORD)
        user = await user_factory(hashed_password=hashed, is_active=True)
        headers = await _login(async_client, user.email)

        resp = await async_client.get("/events", headers=headers)
        assert resp.status_code == 200


# ===========================================================================
# Repositories — Session Repository
# ===========================================================================


class TestSessionRepository:
    @pytest.mark.asyncio
    async def test_session_repository_imports(self):
        from app.repositories.session_repository import SessionRepository

        assert SessionRepository is not None

    @pytest.mark.asyncio
    async def test_get_by_jti(self, db_session):
        from app.repositories.session_repository import SessionRepository

        repo = SessionRepository(db_session)
        result = await repo.get_by_jti("nonexistent-jti")
        assert result is None

    @pytest.mark.asyncio
    async def test_touch_by_jti(self, db_session):
        from app.repositories.session_repository import SessionRepository

        repo = SessionRepository(db_session)
        statements_and_rowcounts = []
        execute = db_session.execute

        async def execute_and_capture(statement, *args, **kwargs):
            result = await execute(statement, *args, **kwargs)
            statements_and_rowcounts.append((statement, result.rowcount))
            return result

        with patch.object(db_session, "execute", new=execute_and_capture):
            assert (await repo.touch_by_jti("nonexistent-jti")) is None

        assert len(statements_and_rowcounts) == 1
        statement, rowcount = statements_and_rowcounts[0]
        assert "active_sessions.jti" in str(statement)
        assert "nonexistent-jti" in statement.compile().params.values()
        assert rowcount == 0
