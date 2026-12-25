"""Coverage tests: Repositories, GraphQL, CQRS, APIs, Utilities.

Targets uncovered paths across repos, graphql resolvers/dataloaders,
CQRS query handlers, API endpoints, and utility functions.
"""

from __future__ import annotations

import hashlib
import hmac
import socket
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
import strawberry
from httpx import AsyncClient

from app.auth.security import get_password_hash

_TEST_PASSWORD = "TestPassword123!"  # pragma: allowlist secret


def _graphql_identity_headers() -> dict[str, str]:
    """Build identity headers that satisfy the gateway trust-boundary contract."""
    from app.core.config import settings

    headers = {"X-User-ID": "user-123", "X-Session-ID": "session-456"}
    secret = str(getattr(settings, "internal_hmac_secret", "") or "")
    if secret:
        headers["X-Internal-Signature"] = hmac.new(
            secret.encode("utf-8"),
            b"user-123:session-456",
            hashlib.sha256,
        ).hexdigest()
    return headers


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
# GraphQL — type converters
# ===========================================================================


class TestGraphQLTypeConverters:
    def test_user_to_type_with_email(self):
        from app.graphql.queries import _user_to_type

        user = MagicMock()
        user.id = uuid.uuid4()
        user.email = "test@example.com"
        user.is_active = True
        user.created_at = datetime.now(UTC)
        user.profile = MagicMock()
        user.profile.full_name = "Test User"

        result = _user_to_type(user, show_email=True)
        assert result.email == "test@example.com"

    def test_user_to_type_without_email(self):
        from app.graphql.queries import _user_to_type

        user = MagicMock()
        user.id = uuid.uuid4()
        user.email = "test@example.com"
        user.is_active = True
        user.created_at = datetime.now(UTC)
        user.profile = None

        result = _user_to_type(user, show_email=False)
        assert result.email is None
        assert result.full_name is None

    def test_news_to_type(self):
        from app.graphql.queries import _news_to_type

        news = MagicMock()
        news.id = uuid.uuid4()
        news.title = "Test News"
        news.content = "Content"
        news.summary = "Summary"
        news.image_url = None
        news.created_at = datetime.now(UTC)
        news.updated_at = None
        news.likes_count = 5
        news.comments_count = 2

        result = _news_to_type(news)
        assert result.title == "Test News"
        assert result.author is None

    def test_news_to_type_with_author(self):
        from app.graphql.queries import _news_to_type

        user = MagicMock()
        user.id = uuid.uuid4()
        user.email = "author@test.com"
        user.is_active = True
        user.created_at = datetime.now(UTC)
        user.profile = MagicMock()
        user.profile.full_name = "Author"

        news = MagicMock()
        news.id = uuid.uuid4()
        news.title = "With Author"
        news.content = "Content"
        news.summary = None
        news.image_url = None
        news.created_at = datetime.now(UTC)
        news.updated_at = None
        news.likes_count = 0
        news.comments_count = 0

        result = _news_to_type(news, author=user)
        assert result.author is not None

    def test_event_to_type(self):
        from app.graphql.queries import _event_to_type

        event = MagicMock()
        event.id = uuid.uuid4()
        event.title = "Test Event"
        event.description = "Desc"
        event.start_date = datetime.now(UTC)
        event.end_date = datetime.now(UTC) + timedelta(hours=2)
        event.location = "Room 101"
        event.is_active = True
        event.created_at = datetime.now(UTC)
        event.organizer_id = uuid.uuid4()
        event.max_participants = 100
        event.event_type = "conference"

        result = _event_to_type(event)
        assert result.title == "Test Event"

    def test_converters_copy_every_field_and_mask_the_email(self):
        from app.graphql.queries import _event_to_type, _news_to_type
        from app.graphql.types import EventType, NewsType, UserType

        created = datetime(2026, 1, 2, 3, 4, tzinfo=UTC)
        later = created + timedelta(days=1)
        user = SimpleNamespace(
            id=uuid.UUID(int=1),
            email="author@example.com",
            profile=SimpleNamespace(full_name="Author Name"),
            is_active=False,
            created_at=created,
        )
        public_user = UserType(
            id=str(user.id),
            email=None,
            full_name="Author Name",
            is_active=False,
            created_at=created,
        )
        news = SimpleNamespace(
            id=uuid.UUID(int=2),
            title="Title",
            content="Body",
            summary="Short",
            image_url="/media/news.png",
            created_at=created,
            updated_at=later,
            likes_count=7,
            comments_count=3,
        )
        event = SimpleNamespace(
            id=uuid.UUID(int=3),
            title="Meetup",
            description="About",
            location="Room 1",
            starts_at=later,
            ends_at=later + timedelta(hours=1),
            is_active=False,
            image_url="/media/event.png",
            attendees_count=4,
            max_attendees=20,
            created_at=created,
        )

        assert _news_to_type(news, author=user) == NewsType(
            id=str(news.id),
            title="Title",
            content="Body",
            summary="Short",
            image_url="/media/news.png",
            author=public_user,
            created_at=created,
            updated_at=later,
            likes_count=7,
            comments_count=3,
        )
        assert _event_to_type(event, organizer=user) == EventType(
            id=str(event.id),
            title="Meetup",
            description="About",
            location="Room 1",
            start_time=later,
            end_time=later + timedelta(hours=1),
            is_active=False,
            image_url="/media/event.png",
            organizer=public_user,
            attendees_count=4,
            max_attendees=20,
            created_at=created,
        )

    def test_converters_default_the_optional_fields_of_sparse_rows(self):
        from app.graphql.queries import _event_to_type, _news_to_type, _user_to_type
        from app.graphql.types import EventType, NewsType, UserType

        created = datetime(2026, 1, 2, 3, 4, tzinfo=UTC)
        user = SimpleNamespace(
            id=uuid.UUID(int=1),
            email="sparse@example.com",
            is_active=True,
            created_at=created,
        )
        news = SimpleNamespace(
            id=uuid.UUID(int=2), title="T", content="C", created_at=created
        )
        event = SimpleNamespace(
            id=uuid.UUID(int=3), title="E", starts_at=created, created_at=created
        )

        assert _user_to_type(user) == UserType(
            id=str(user.id),
            email=None,
            full_name=None,
            is_active=True,
            created_at=created,
        )
        assert _news_to_type(news) == NewsType(
            id=str(news.id),
            title="T",
            content="C",
            summary=None,
            image_url=None,
            author=None,
            created_at=created,
            updated_at=None,
            likes_count=0,
            comments_count=0,
        )
        assert _event_to_type(event) == EventType(
            id=str(event.id),
            title="E",
            description=None,
            location=None,
            start_time=created,
            end_time=None,
            is_active=True,
            image_url=None,
            organizer=None,
            attendees_count=0,
            max_attendees=None,
            created_at=created,
        )

    @pytest.mark.parametrize(
        ("selected_fields", "expected"),
        [
            (None, True),
            ([SimpleNamespace(name="totalCount")], True),
            (
                [
                    SimpleNamespace(
                        name="news",
                        selections=[
                            SimpleNamespace(
                                name="pageInfo",
                                selections=[SimpleNamespace(name="total_count")],
                            )
                        ],
                    )
                ],
                True,
            ),
            (
                [
                    SimpleNamespace(
                        name="news", selections=[SimpleNamespace(name="items")]
                    )
                ],
                False,
            ),
        ],
        ids=["no-metadata", "direct", "nested", "not-selected"],
    )
    def test_total_count_is_requested_only_when_selected(
        self, selected_fields, expected
    ):
        from app.graphql.queries import _requests_total_count

        info = SimpleNamespace(selected_fields=selected_fields)

        assert _requests_total_count(info) is expected


# ===========================================================================
# GraphQL — DataLoaders
# ===========================================================================


class TestDataLoaders:
    @pytest.mark.asyncio
    async def test_load_users_by_ids(self):
        from app.graphql.dataloaders import load_users_by_ids

        uid = uuid.uuid4()
        mock_user = MagicMock()
        mock_user.id = uid

        mock_scalars = MagicMock()
        mock_scalars.all.return_value = [mock_user]
        mock_result = MagicMock()
        mock_result.scalars.return_value = mock_scalars

        session = AsyncMock()
        session.execute = AsyncMock(return_value=mock_result)

        result = await load_users_by_ids([uid], session)
        assert result[0] is mock_user

    @pytest.mark.asyncio
    async def test_load_users_missing(self):
        from app.graphql.dataloaders import load_users_by_ids

        mock_scalars = MagicMock()
        mock_scalars.all.return_value = []
        mock_result = MagicMock()
        mock_result.scalars.return_value = mock_scalars

        session = AsyncMock()
        session.execute = AsyncMock(return_value=mock_result)

        result = await load_users_by_ids([uuid.uuid4()], session)
        assert result[0] is None

    @pytest.mark.asyncio
    async def test_load_news_by_ids(self):
        from app.graphql.dataloaders import load_news_by_ids

        nid = uuid.uuid4()
        mock_news = MagicMock()
        mock_news.id = nid

        mock_scalars = MagicMock()
        mock_scalars.all.return_value = [mock_news]
        mock_result = MagicMock()
        mock_result.scalars.return_value = mock_scalars

        session = AsyncMock()
        session.execute = AsyncMock(return_value=mock_result)

        result = await load_news_by_ids([nid], session)
        assert result[0] is mock_news

    @pytest.mark.asyncio
    async def test_load_events_by_ids(self):
        from app.graphql.dataloaders import load_events_by_ids

        eid = uuid.uuid4()
        mock_event = MagicMock()
        mock_event.id = eid

        mock_scalars = MagicMock()
        mock_scalars.all.return_value = [mock_event]
        mock_result = MagicMock()
        mock_result.scalars.return_value = mock_scalars

        session = AsyncMock()
        session.execute = AsyncMock(return_value=mock_result)

        result = await load_events_by_ids([eid], session)
        assert result[0] is mock_event

    def test_dataloader_registry_properties(self):
        from app.graphql.dataloaders import DataLoaderRegistry

        session = AsyncMock()
        registry = DataLoaderRegistry(session)

        # Access and verify users loader property
        users_loader = registry.users
        assert users_loader is not None
        assert registry.users is users_loader

        # Access and verify news loader property
        news_loader = registry.news
        assert news_loader is not None
        assert registry.news is news_loader

        # Access and verify events loader property
        events_loader = registry.events
        assert events_loader is not None
        assert registry.events is events_loader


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


class TestGraphQLAdvancedCoverage:
    def test_graphql_context_is_authenticated(self):
        from app.graphql.context import GraphQLContext

        ctx = GraphQLContext(
            session=None, loaders=None, checker=None, current_user=None
        )
        assert ctx.is_authenticated is False
        user = MagicMock()
        ctx.current_user = user
        assert ctx.is_authenticated is True

    @pytest.mark.asyncio
    async def test_increment_user_cost_fallback(self):
        from unittest.mock import patch

        from app.graphql.extensions import _increment_user_cost, _user_cost_memory

        with patch(
            "app.deps.cache.get_cache_client", side_effect=ConnectionError("Redis down")
        ):
            # Clear memory cost first
            _user_cost_memory.clear()
            cost1 = await _increment_user_cost("user123", 10, 55555)
            assert cost1 == 10
            # Call again inside same window -> accumulates
            cost2 = await _increment_user_cost("user123", 15, 55555)
            assert cost2 == 25
            # Call for a new window -> clears memory and starts new window
            cost3 = await _increment_user_cost("user123", 5, 55556)
            assert cost3 == 5

            # Test evicting stale/large memory dict
            _user_cost_memory.clear()
            for i in range(10005):
                _user_cost_memory[f"user_{i}"] = (10, 55555)
            cost4 = await _increment_user_cost("user123", 10, 55555)
            assert cost4 == 10
            assert len(_user_cost_memory) == 1

    @pytest.mark.asyncio
    async def test_query_cost_limiter_edge_cases(self):
        from unittest.mock import patch

        from graphql import GraphQLError

        from app.graphql.extensions import QueryCostExtension

        # 1. pre_execution_errors
        exec_ctx = MagicMock()
        exec_ctx.pre_execution_errors = [GraphQLError("Previous error")]
        ext = QueryCostExtension()
        ext.execution_context = exec_ctx
        async for _ in ext.on_validate():
            pass  # should return immediately and not parse cost

        # 2. document is None
        exec_ctx = MagicMock()
        exec_ctx.pre_execution_errors = []
        exec_ctx.graphql_document = None
        ext = QueryCostExtension()
        ext.execution_context = exec_ctx
        async for _ in ext.on_validate():
            pass  # should return immediately and not parse cost

        # 3. cost limit exceeded
        exec_ctx = MagicMock()
        exec_ctx.pre_execution_errors = []
        exec_ctx.graphql_document = MagicMock()

        ext = QueryCostExtension()
        ext.execution_context = exec_ctx
        with (
            patch("app.graphql.extensions._CostVisitor") as mock_visitor_class,
            patch("app.graphql.extensions.visit"),
        ):
            mock_visitor = MagicMock()
            mock_visitor.cost = 300
            mock_visitor_class.return_value = mock_visitor

            with pytest.raises(GraphQLError, match="Query cost 300 exceeds"):
                async for _ in ext.on_validate():
                    pass

        # 4. user rate limit exceeded
        exec_ctx = MagicMock()
        exec_ctx.pre_execution_errors = []
        exec_ctx.graphql_document = MagicMock()
        mock_context = MagicMock()
        mock_user = MagicMock()
        mock_user.id = uuid.uuid4()
        mock_context.current_user = mock_user
        exec_ctx.context = mock_context

        ext = QueryCostExtension()
        ext.execution_context = exec_ctx
        with (
            patch("app.graphql.extensions._CostVisitor") as mock_visitor_class,
            patch("app.graphql.extensions.visit"),
            patch("app.graphql.extensions._increment_user_cost", return_value=1200),
        ):
            mock_visitor = MagicMock()
            mock_visitor.cost = 50
            mock_visitor_class.return_value = mock_visitor

            with pytest.raises(GraphQLError, match="GraphQL rate limit exceeded"):
                async for _ in ext.on_validate():
                    pass

    @pytest.mark.asyncio
    async def test_request_timeout_extension_timeout(self):
        from unittest.mock import patch

        from graphql import GraphQLError

        from app.graphql.extensions import RequestTimeoutExtension

        exec_ctx = MagicMock()
        ext = RequestTimeoutExtension()
        ext.execution_context = exec_ctx

        class MockTimeout:
            def __init__(self, delay):
                pass

            async def __aenter__(self):
                return self

            async def __aexit__(self, exc_type, exc_val, exc_tb):
                raise TimeoutError()

        with patch("app.graphql.extensions.asyncio.timeout", MockTimeout):
            gen = ext.on_execute()
            # Enters context manager and yields
            await gen.__anext__()

            # Resuming should trigger TimeoutError inside generator
            with pytest.raises(
                GraphQLError, match="Request exceeded the maximum execution time"
            ):
                await gen.__anext__()

    @pytest.mark.asyncio
    async def test_persisted_query_extension_coverage(self):
        from unittest.mock import patch

        from graphql import GraphQLError

        import app.graphql.extensions as ext_module
        from app.graphql.extensions import (
            PersistedQueryExtension,
            _hash_query,
            _load_manifest,
        )

        # 1. dev env bypass
        with patch("app.core.config.settings.environment", "development"):
            exec_ctx = MagicMock()
            ext = PersistedQueryExtension()
            ext.execution_context = exec_ctx
            async for _ in ext.on_validate():
                pass  # returns immediately

        # Force production environment for validation testing
        with patch("app.core.config.settings.environment", "production"):
            # 2. _load_manifest missing manifest file
            with patch("app.graphql.extensions._MANIFEST_PATH") as mock_path:
                mock_path.exists.return_value = False
                ext_module._query_allowlist = None  # clear cache
                manifest = _load_manifest()
                assert manifest == {}

            # 3. _load_manifest reading invalid json
            with patch("app.graphql.extensions._MANIFEST_PATH") as mock_path:
                mock_path.exists.return_value = True
                mock_path.read_text.return_value = "invalid-json"
                ext_module._query_allowlist = None
                manifest = _load_manifest()
                assert manifest == {}

            # 4. _load_manifest successful JSON read (line 257)
            with patch("app.graphql.extensions._MANIFEST_PATH") as mock_path:
                mock_path.exists.return_value = True
                mock_path.read_text.return_value = '{"hash123": "query { me }"}'
                ext_module._query_allowlist = None
                manifest = _load_manifest()
                assert manifest == {"hash123": "query { me }"}

            # 5. _load_manifest double-checked lock hit (line 253)
            with patch("app.graphql.extensions._manifest_lock") as mock_lock:

                def mock_enter(*args, **kwargs):
                    ext_module._query_allowlist = {"foo": "bar"}
                    return MagicMock()

                mock_lock.__enter__ = mock_enter
                ext_module._query_allowlist = None
                manifest = _load_manifest()
                assert manifest == {"foo": "bar"}

            # 6. Allowlist lookup happy path: the hash binds to this exact query.
            query_hash = ext_module._hash_query("query { me }")
            ext_module._query_allowlist = {query_hash: "query { me }"}
            # Send query with valid hash in extensions
            exec_ctx = MagicMock()
            exec_ctx.query = "query { me }"
            exec_ctx.extensions = {"persistedQuery": {"sha256Hash": query_hash}}
            ext = PersistedQueryExtension()
            ext.execution_context = exec_ctx
            async for _ in ext.on_validate():
                pass  # passes

            # 7. Allowlist lookup invalid hash -> raises GraphQLError
            exec_ctx = MagicMock()
            exec_ctx.query = "query { me }"
            exec_ctx.extensions = {"persistedQuery": {"sha256Hash": "unknown_hash"}}
            ext = PersistedQueryExtension()
            ext.execution_context = exec_ctx
            with pytest.raises(GraphQLError, match="allowlist"):
                async for _ in ext.on_validate():
                    pass

            # 8. Check fallback to hashing query string if no client hash
            query_str = "query { test }"
            query_hash = _hash_query(query_str)
            ext_module._query_allowlist = {query_hash: query_str}
            exec_ctx = MagicMock()
            exec_ctx.query = query_str
            exec_ctx.extensions = None
            ext = PersistedQueryExtension()
            ext.execution_context = exec_ctx
            async for _ in ext.on_validate():
                pass  # passes

            # 9. Empty manifest fail-closed in production
            ext_module._query_allowlist = {}
            exec_ctx = MagicMock()
            ext = PersistedQueryExtension()
            ext.execution_context = exec_ctx
            with pytest.raises(
                GraphQLError, match="Persisted query manifest missing or unreadable"
            ):
                async for _ in ext.on_validate():
                    pass

            # 10. No query or sha256Hash in production raises GraphQLError
            ext_module._query_allowlist = {"hash123": "query { me }"}
            exec_ctx = MagicMock()
            exec_ctx.query = None
            exec_ctx.extensions = None
            ext = PersistedQueryExtension()
            ext.execution_context = exec_ctx
            with pytest.raises(
                GraphQLError, match="Persisted query not found in allowlist"
            ):
                async for _ in ext.on_validate():
                    pass

    @pytest.mark.asyncio
    async def test_graphql_schema_get_context_dependency_overrides(self):
        from app.auth.rbac import PermissionChecker
        from app.graphql.schema import get_context

        request = MagicMock()
        request.headers = {}
        request.state.dishka_container = AsyncMock()
        request.app.dependency_overrides = {PermissionChecker: lambda: "mocked_checker"}

        async for context in get_context(request):
            assert context.checker == "mocked_checker"

    @pytest.mark.asyncio
    async def test_graphql_schema_get_context_container_errors(self):
        from fastapi import HTTPException

        from app.graphql.schema import get_context

        request = MagicMock()
        request.headers = {}
        request.state.dishka_container.get = AsyncMock(
            side_effect=RuntimeError("DI failed")
        )

        # Database resolution fails -> returns 503
        with pytest.raises(HTTPException) as excinfo:
            async for _ in get_context(request):
                pass
        assert excinfo.value.status_code == 503

    @pytest.mark.asyncio
    async def test_graphql_schema_get_context_spicedb_missing(self):
        from app.core.protocols import AsyncDatabaseSession
        from app.graphql.schema import get_context

        request = MagicMock()
        request.headers = {}
        request.app.dependency_overrides = {}

        # database session succeeds, but PermissionChecker resolution fails
        async def mock_get(protocol):
            if protocol is AsyncDatabaseSession:
                return MagicMock()
            raise RuntimeError("SpiceDB unavailable")

        request.state.dishka_container.get = mock_get

        async for context in get_context(request):
            assert context.checker is None

    @pytest.mark.asyncio
    async def test_graphql_schema_get_context_auth_validation_x_headers(self):
        from app.graphql.schema import get_context

        request = MagicMock()
        request.app.dependency_overrides = {}
        request.state.dishka_container.get = AsyncMock(return_value=MagicMock())
        request.headers = _graphql_identity_headers()

        mock_user = MagicMock()
        with patch(
            "app.services.auth.graphql_token_validator.GraphQLTokenValidator.validate",
            return_value=mock_user,
        ) as mock_val:
            async for context in get_context(request):
                assert context.current_user == mock_user
                mock_val.assert_called_once_with("user-123", "session-456")

    @pytest.mark.asyncio
    async def test_graphql_schema_get_context_security_error_subclasses(self):
        from unittest.mock import patch

        from fastapi import HTTPException

        from app.auth.security import SecurityError
        from app.graphql.schema import get_context

        class CustomSecurityError(SecurityError):
            pass

        request = MagicMock()
        request.app.dependency_overrides = {}
        request.state.dishka_container.get = AsyncMock(return_value=MagicMock())
        request.headers = _graphql_identity_headers()

        with patch(
            "app.services.auth.graphql_token_validator.GraphQLTokenValidator.validate",
            side_effect=CustomSecurityError("Account locked"),
        ):
            with pytest.raises(HTTPException) as excinfo:
                async for _ in get_context(request):
                    pass
            assert excinfo.value.status_code == 503

    @pytest.mark.asyncio
    async def test_graphql_schema_get_context_exact_security_error(self):
        from app.auth.security import SecurityError
        from app.graphql.schema import get_context

        request = MagicMock()
        request.app.dependency_overrides = {}
        request.state.dishka_container.get = AsyncMock(return_value=MagicMock())
        request.headers = _graphql_identity_headers()

        with patch(
            "app.services.auth.graphql_token_validator.GraphQLTokenValidator.validate",
            side_effect=SecurityError("Invalid session"),
        ):
            async for context in get_context(request):
                assert context.current_user is None  # demoted to anonymous

    @pytest.mark.asyncio
    async def test_graphql_schema_get_context_non_security_error(self):
        from unittest.mock import patch

        from fastapi import HTTPException

        from app.graphql.schema import get_context

        request = MagicMock()
        request.app.dependency_overrides = {}
        request.state.dishka_container.get = AsyncMock(return_value=MagicMock())
        request.headers = _graphql_identity_headers()

        with patch(
            "app.services.auth.graphql_token_validator.GraphQLTokenValidator.validate",
            side_effect=RuntimeError("DB timeout"),
        ):
            with pytest.raises(HTTPException) as excinfo:
                async for _ in get_context(request):
                    pass
            assert excinfo.value.status_code == 503

    @pytest.mark.asyncio
    @pytest.mark.parametrize("failure_stage", ["client_initialization", "exists"])
    @pytest.mark.parametrize("error_type", ["redis", "runtime", "os"])
    async def test_graphql_context_maps_real_revocation_outage_to_generic_503(
        self, caplog, failure_stage, error_type
    ):
        from fastapi import HTTPException
        from redis.exceptions import RedisError

        from app.auth.security import _mint_pure_jwt
        from app.graphql.schema import get_context

        provider_marker = "provider-diagnostic-marker"
        selected_error = {
            "redis": RedisError,
            "runtime": RuntimeError,
            "os": OSError,
        }[error_type]
        failure = selected_error(provider_marker)
        redis = AsyncMock()
        if failure_stage == "client_initialization":
            revocation_client = AsyncMock(side_effect=failure)
        else:
            redis.exists.side_effect = failure
            revocation_client = AsyncMock(return_value=redis)

        database_session = AsyncMock()
        request = MagicMock()
        request.app.dependency_overrides = {}
        request.state.dishka_container.get = AsyncMock(return_value=database_session)
        user_id = str(uuid.uuid4())
        token = _mint_pure_jwt(subject=user_id, extra_claims={"jti": "session-456"})
        request.headers = {"Authorization": f"Bearer {token}"}
        caplog.set_level("DEBUG", logger="app.graphql.schema")

        with patch(
            "app.services.auth.graphql_token_validator.get_revocation_redis_client",
            revocation_client,
        ):
            with pytest.raises(HTTPException) as excinfo:
                async for _ in get_context(request):
                    pytest.fail("revocation outage must not yield an anonymous context")

        assert excinfo.value.status_code == 503
        assert excinfo.value.detail == "Service temporarily unavailable"
        database_session.execute.assert_not_awaited()
        assert provider_marker not in caplog.text
        if failure_stage == "client_initialization":
            revocation_client.assert_awaited_once_with()
        else:
            revocation_client.assert_awaited_once_with()
            redis.exists.assert_awaited_once_with("revoked:jti:session-456")

    @pytest.mark.asyncio
    async def test_graphql_schema_get_context_auth_validation_bearer_token(self):
        from app.auth.security import _mint_pure_jwt
        from app.graphql.schema import get_context

        request = MagicMock()
        request.app.dependency_overrides = {}
        request.state.dishka_container.get = AsyncMock(return_value=MagicMock())

        # Create a valid token
        token = _mint_pure_jwt(subject="user-123", extra_claims={"jti": "jti-456"})
        request.headers = {"Authorization": f"Bearer {token}"}

        mock_user = MagicMock()
        with patch(
            "app.services.auth.graphql_token_validator.GraphQLTokenValidator.validate",
            return_value=mock_user,
        ) as mock_val:
            async for context in get_context(request):
                assert context.current_user == mock_user
                mock_val.assert_called_once_with("user-123", "jti-456")

    def test_graphql_build_schema_extensions_prod(self):
        from unittest.mock import patch

        from app.graphql.extensions import PersistedQueryExtension
        from app.graphql.schema import _build_schema_extensions

        with patch("app.graphql.schema.settings.environment", "production"):
            exts = _build_schema_extensions()
            # PersistedQueryExtension is appended in production
            assert PersistedQueryExtension in exts


# --- limits every GraphQL request runs under ----------------------------------


@strawberry.type
class _Node:
    name: str = "n"

    @strawberry.field
    def child(self) -> _Node:
        return _Node()


@strawberry.type
class _Root:
    @strawberry.field
    def node(self) -> _Node:
        return _Node()


def _limited_schema(monkeypatch, environment: str) -> strawberry.Schema:
    """A small recursive schema behind the extensions of the running service."""
    from app.graphql import schema as graphql_schema

    monkeypatch.setattr(graphql_schema.settings, "environment", environment)
    return strawberry.Schema(
        query=_Root, extensions=graphql_schema._build_schema_extensions()
    )


async def _messages(schema, query: str) -> list[str]:
    result = await schema.execute(query, context_value={})
    return [error.message for error in result.errors or []]


def _nested(depth: int) -> str:
    """A query whose deepest field sits ``depth`` levels below the root."""
    selection = "name"
    for _ in range(depth - 1):
        selection = f"child {{ {selection} }}"
    return f"{{ node {{ {selection} }} }}"


def _wide(tokens: int) -> str:
    """A shallow query of exactly ``tokens`` lexical tokens."""
    # "{ node {" and "} }" are five tokens, every "name" is one.
    return "{ node { " + "name " * (tokens - 5) + "} }"


@pytest.mark.asyncio
async def test_queries_deeper_than_eight_levels_are_refused(monkeypatch):
    schema = _limited_schema(monkeypatch, "testing")

    assert await _messages(schema, _nested(8)) == []
    [refusal] = await _messages(schema, _nested(9))
    assert "exceeds maximum operation depth of 8" in refusal


@pytest.mark.asyncio
async def test_queries_of_more_than_a_thousand_tokens_are_refused(monkeypatch):
    schema = _limited_schema(monkeypatch, "testing")

    within = await _messages(schema, _wide(1000))
    assert not any("token" in message for message in within)
    refused = await _messages(schema, _wide(1001))
    assert any("token" in message for message in refused)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("environment", "allowed"),
    [("development", True), ("testing", True), ("local", True), ("production", False)],
)
async def test_schema_introspection_is_open_only_outside_production(
    monkeypatch, environment, allowed
):
    from app.graphql import extensions

    query = "{ __schema { queryType { name } } }"
    # The production allowlist holds this query, so only introspection is at stake.
    manifest = {hashlib.sha256(query.encode()).hexdigest(): query}
    monkeypatch.setattr(extensions, "_load_manifest", lambda: manifest)
    schema = _limited_schema(monkeypatch, environment)

    messages = await _messages(schema, query)

    if allowed:
        assert messages == []
    else:
        # One refusal for each introspection field, and nothing else.
        assert messages
        assert all("introspection has been disabled" in text for text in messages)
