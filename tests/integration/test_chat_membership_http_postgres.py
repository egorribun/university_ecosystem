"""Group and DM HTTP over an owned PostgreSQL at the head with a non-bypass request role.

Also the end of a group that has no member left: its history and files go with it.

Synthetic gateway identities use the real HMAC and active-session authorization
path. Redis and ws-hub are local doubles, so this is not signed-stand evidence.
The owned-server fixture must only run in an explicitly allocated DB slot.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import os
from collections.abc import AsyncIterator, Iterator
from contextlib import aclosing, asynccontextmanager, contextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

import fakeredis.aioredis
import httpx
import pytest
import sqlalchemy as sa
from alembic.config import Config
from alembic.migration import MigrationContext
from alembic.script import ScriptDirectory
from dishka import Provider, Scope, make_async_container, provide
from dishka.integrations.fastapi import setup_dishka
from fastapi import FastAPI, HTTPException
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from alembic import command
from app.api.chat import router as chat_router
from app.api.search import router as search_router
from app.core.chat_notification_keys import (
    CHAT_MESSAGE_NOTIFICATION_TYPE,
    chat_message_dedupe_key,
    chat_notification_url,
)
from app.core.config import settings
from app.core.constants import ANONYMIZED_USER_CREDENTIAL
from app.core.db.listeners import register_tenant_listeners
from app.core.di.chat import ChatProvider
from app.core.di.infrastructure import InfrastructureProvider
from app.core.di.search import SearchProvider
from app.core.events import AttachmentCleanupRequested, ChatDeleted
from app.core.localization.dictionary import TRANSLATIONS
from app.core.middleware.tenant import TenantContextMiddleware
from app.core.protocols import AsyncDatabaseSession
from app.core.tenant import bypass_rls_ctx, get_current_tenant, tenant_id_ctx
from app.deps.cache import MemoryCache
from app.repositories.chat_repository import ChatRepository
from app.repositories.unit_of_work import UnitOfWork, uow_from_session
from app.repositories.user_repository import UserRepository
from app.services.auth.redis_session import RedisSessionService
from app.services.chat.attachment_service import ChatAttachmentService
from app.services.chat.command_service import ChatMaintenanceService
from app.services.chat.group_deletion import delete_abandoned_group_chats
from app.services.chat.query_service import ChatQueryService
from app.services.event_handlers import handle_attachment_cleanup_requested
from app.services.search import SearchService
from app.services.search_listing import SearchListingService
from app.services.storage import StaticFSStorage
from app.services.user.logic import anonymize_user_data
from tests.fixtures import owned_baseline_postgres as owned
from tests.fixtures.rls_runtime_role import (
    RUNTIME_ROLE_FLAGS_QUERY,
    runtime_role_statements,
)

initialize_database_for_tests = owned.initialize_database_for_tests
prepare_database = owned.prepare_database
clean_database = owned.clean_database
default_database_guard = owned.default_database_guard
owned_baseline_server = owned.owned_baseline_server

pytestmark = [
    pytest.mark.integration,
    pytest.mark.timeout(300, method="thread", func_only=False),
    pytest.mark.skipif(
        os.getenv("RUN_INTEGRATION_TESTS") != "1",
        reason="Requires the acknowledged owned PostgreSQL integration slot",
    ),
]


_ROOT = Path(__file__).resolve().parents[2]


@contextmanager
def _committed_head(server: owned.OwnedPostgres) -> Iterator[owned.BaselineDatabase]:
    """Commit the baseline and every later revision on the owned server.

    The routes write columns that revisions after the baseline add, for example
    chat_participants.joined_at, so this proof needs the schema at the migration
    head. The shared baseline helper stays byte-identical because other proofs
    bind its source.
    """
    with owned.committed_baseline(server) as baseline:
        asyncpg_url = baseline.url.set(
            drivername="postgresql+asyncpg", query={}
        ).render_as_string(hide_password=False)
        config = Config(str(_ROOT / "alembic.ini"))
        config.set_main_option("script_location", str(_ROOT / "alembic"))
        config.set_main_option("sqlalchemy.url", asyncpg_url)
        scripts = ScriptDirectory.from_config(config)
        engine = sa.create_engine(
            baseline.url,
            poolclass=sa.pool.NullPool,
            hide_parameters=True,
            connect_args={"connect_timeout": 5},
        )
        try:
            with engine.begin() as connection:
                # The baseline was applied directly, so record it before upgrading.
                MigrationContext.configure(connection).stamp(
                    scripts, baseline.migration.revision
                )
            with pytest.MonkeyPatch.context() as patch:
                patch.setenv("DATABASE_URL", asyncpg_url)
                command.upgrade(config, "head")
            with engine.connect() as connection:
                current = MigrationContext.configure(connection).get_current_revision()
            assert current == scripts.get_current_head(), (
                "Owned PostgreSQL schema is not at the migration head"
            )
        finally:
            engine.dispose()
        yield baseline


@dataclass(frozen=True)
class _Actor:
    user_id: UUID
    jti: UUID = field(repr=False)


@dataclass(frozen=True)
class _OwnedChat:
    url: sa.URL = field(repr=False)
    admin: sa.Engine = field(repr=False)
    role: str
    tenant: UUID
    group: UUID
    dm: UUID
    actors: dict[str, _Actor] = field(repr=False)


@pytest.fixture
def owned_chat(request: pytest.FixtureRequest) -> Iterator[_OwnedChat]:
    assert request.config.getoption("timeout_disable_debugger_detection", False), (
        "Owned PostgreSQL acceptance requires --timeout-disable-debugger-detection"
    )
    server = request.getfixturevalue("owned_baseline_server")
    with _committed_head(server) as baseline:
        role = "membership_" + uuid4().hex
        credential = uuid4().hex + uuid4().hex
        tenant, group, dm = uuid4(), uuid4(), uuid4()
        actors = {
            label: _Actor(uuid4(), uuid4())
            for label in ("owner", "member", "other", "outsider", "add1", "add2")
        }
        admin = sa.create_engine(
            baseline.url,
            poolclass=sa.pool.NullPool,
            hide_parameters=True,
            connect_args={"connect_timeout": 5},
        )
        try:
            with admin.begin() as connection:
                try:
                    for statement in runtime_role_statements(role, credential):
                        connection.exec_driver_sql(statement)
                except sa.exc.SQLAlchemyError:
                    raise AssertionError(
                        "Synthetic runtime role setup failed"
                    ) from None
                flags = connection.execute(
                    sa.text(RUNTIME_ROLE_FLAGS_QUERY), {"role": role}
                ).one()
                assert tuple(flags) == (False, False, False)
                connection.execute(
                    sa.text(
                        "INSERT INTO tenants(id, name, slug) VALUES (:id, :name, :slug)"
                    ),
                    {
                        "id": tenant,
                        "name": "Membership owned",
                        "slug": f"membership-{tenant.hex}",
                    },
                )
                connection.execute(
                    sa.text(
                        "INSERT INTO users (id, email, hashed_password, is_active, role, "
                        "mfa_required, mfa_epoch, tenant_id) VALUES "
                        "(:id, :email, 'unused', true, 'student', false, 0, :tenant)"
                    ),
                    [
                        {
                            "id": actor.user_id,
                            "email": f"membership-{actor.user_id.hex}@example.invalid",
                            "tenant": tenant,
                        }
                        for actor in actors.values()
                    ],
                )
                now = datetime.now(UTC)
                connection.execute(
                    sa.text(
                        "INSERT INTO active_sessions "
                        "(id, user_id, jti, expires_at, last_seen_at, signing_key) "
                        "VALUES (:id, :user_id, :jti, :expires, :seen, :key)"
                    ),
                    [
                        {
                            "id": uuid4(),
                            "user_id": actor.user_id,
                            "jti": str(actor.jti),
                            "expires": now + timedelta(hours=1),
                            "seen": now,
                            "key": uuid4().hex,
                        }
                        for actor in actors.values()
                    ],
                )
                connection.execute(
                    sa.text(
                        "INSERT INTO chats (id, chat_type, name, created_by, tenant_id) "
                        "VALUES (:group_id, 'group', 'Original', :owner, :tenant), "
                        "(:dm_id, 'dm', NULL, NULL, :tenant)"
                    ),
                    {
                        "group_id": group,
                        "dm_id": dm,
                        "owner": actors["owner"].user_id,
                        "tenant": tenant,
                    },
                )
                connection.execute(
                    sa.text(
                        "INSERT INTO chat_participants (chat_id, user_id) "
                        "VALUES (:chat_id, :user_id)"
                    ),
                    [
                        {"chat_id": chat, "user_id": actors[label].user_id}
                        for chat, labels in (
                            (group, ("owner", "member", "other")),
                            (dm, ("owner", "member")),
                        )
                        for label in labels
                    ],
                )
            yield _OwnedChat(
                baseline.url.set(username=role, password=credential),
                admin,
                role,
                tenant,
                group,
                dm,
                actors,
            )
        finally:
            admin.dispose()


@dataclass
class _Evidence:
    sessions: list[AsyncDatabaseSession] = field(default_factory=list)
    maintenance_sessions: list[AsyncDatabaseSession] = field(default_factory=list)


class _ChatHTTPProvider(Provider):
    def __init__(self, sessions: Any, role: str, tenant: UUID, evidence: _Evidence):
        super().__init__()
        self.sessions = sessions
        self.role = role
        self.tenant = tenant
        self.evidence = evidence

    @provide(scope=Scope.REQUEST)
    async def db(self) -> AsyncIterator[AsyncDatabaseSession]:
        async with aclosing(InfrastructureProvider().db(self.sessions)) as request_db:
            async for session in request_db:
                role = (
                    await session.execute(
                        sa.text(
                            "SELECT current_user, session_user, rolsuper, rolbypassrls, "
                            "pg_has_role(current_user, 'ue_rls_bypass', 'MEMBER') "
                            "FROM pg_roles WHERE rolname = current_user"
                        )
                    )
                ).one()
                assert tuple(role) == (self.role, self.role, False, False, False)
                boundary = (
                    await session.execute(
                        sa.text(
                            "SELECT c.relrowsecurity, c.relforcerowsecurity, "
                            "row_security_active('public.chats'), "
                            "row_security_active('public.users'), "
                            "pg_get_userbyid(c.relowner) = current_user, "
                            "has_table_privilege('public.chats', 'SELECT'), "
                            "has_table_privilege('public.chats', 'UPDATE'), "
                            "has_table_privilege('public.chat_participants', 'INSERT'), "
                            "has_table_privilege('public.chat_participants', 'DELETE'), "
                            "has_table_privilege('public.chats', 'TRUNCATE'), "
                            "has_schema_privilege('public', 'CREATE'), "
                            "current_setting('app.current_tenant', true) "
                            "FROM pg_class c WHERE c.oid = 'public.chats'::regclass"
                        )
                    )
                ).one()
                assert tuple(boundary[:11]) == (
                    True,
                    True,
                    True,
                    True,
                    False,
                    True,
                    True,
                    True,
                    True,
                    False,
                    False,
                )
                assert boundary[11] == str(self.tenant) == get_current_tenant()
                assert bypass_rls_ctx.get() is False
                self.evidence.sessions.append(session)
                yield session

    @provide(scope=Scope.REQUEST)
    def uow(self, db: AsyncDatabaseSession) -> UnitOfWork:
        return uow_from_session(db)

    @provide(scope=Scope.REQUEST)
    def maintenance(self, uow: UnitOfWork) -> ChatMaintenanceService:
        assert uow.session is self.evidence.sessions[-1]
        self.evidence.maintenance_sessions.append(uow.session)
        return ChatProvider().chat_maintenance_service(uow, ChatAttachmentService())

    @provide(scope=Scope.APP)
    def redis_session(self) -> RedisSessionService:
        return RedisSessionService(redis_url="redis://membership-test.invalid/0")


class _ChatSearchProvider(Provider):
    @provide(scope=Scope.APP)
    def search(self) -> SearchService:
        return AsyncMock(spec=SearchService)

    @provide(scope=Scope.REQUEST)
    def chat_queries(self, uow: UnitOfWork) -> ChatQueryService:
        return ChatProvider().chat_query_service(uow)

    @provide(scope=Scope.REQUEST)
    def listing(self, db: AsyncDatabaseSession) -> SearchListingService:
        return SearchProvider().search_listing_service(db)


async def _operation(
    client: httpx.AsyncClient,
    kind: str,
    chat_id: str,
    headers: dict[str, str],
    target: UUID,
) -> httpx.Response:
    if kind == "add":
        return await client.post(
            f"/chats/{chat_id}/participants",
            json={"user_id": str(target)},
            headers=headers,
        )
    if kind == "remove":
        return await client.delete(
            f"/chats/{chat_id}/participants/{target}", headers=headers
        )
    assert kind == "rename"
    return await client.patch(
        f"/chats/{chat_id}", json={"name": "New group title"}, headers=headers
    )


def _headers(actor: _Actor, tenant: UUID, secret: str) -> dict[str, str]:
    user_id, jti, tenant_id = str(actor.user_id), str(actor.jti), str(tenant)
    signature = hmac.new(
        secret.encode(), f"{user_id}:{jti}:{tenant_id}".encode(), hashlib.sha256
    ).hexdigest()
    return {
        "x-user-id": user_id,
        "x-session-id": jti,
        "x-tenant-id": tenant_id,
        "x-internal-signature": signature,
    }


def _snapshot(state: _OwnedChat, chat_id: UUID) -> tuple[str | None, set[UUID]]:
    # Operator reads only rows created by this fixture, never a shared database.
    with state.admin.connect() as connection:
        name = connection.scalar(
            sa.text("SELECT name FROM chats WHERE id = :id"), {"id": chat_id}
        )
        members = set(
            connection.scalars(
                sa.text("SELECT user_id FROM chat_participants WHERE chat_id = :id"),
                {"id": chat_id},
            ).all()
        )
    return name, members


@asynccontextmanager
async def _http_stack(
    state: _OwnedChat,
) -> AsyncIterator[tuple[httpx.AsyncClient, _Evidence, str]]:
    register_tenant_listeners()
    engine = create_async_engine(
        state.url,
        hide_parameters=True,
        pool_size=1,
        max_overflow=0,
        connect_args={"connect_timeout": 5},
    )
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    evidence = _Evidence()
    secret = uuid4().hex
    cache = MemoryCache(default_ttl=600)
    session_redis = fakeredis.aioredis.FakeRedis()
    revocation_redis = fakeredis.aioredis.FakeRedis()
    tenant_token = tenant_id_ctx.set("")
    bypass_token = bypass_rls_ctx.set(False)

    async def session_client(_url: str) -> Any:
        return session_redis

    async def revocation_client() -> Any:
        return revocation_redis

    try:
        with pytest.MonkeyPatch.context() as patch:
            patch.setattr(settings, "mvp_tenant_id", state.tenant)
            patch.setattr(settings, "internal_hmac_secret", secret)
            patch.setattr(settings, "rate_limit_storage_backend", "memory")
            patch.setattr("app.deps.cache._cache_backend", cache)
            patch.setattr(
                "app.services.auth.redis_session._get_shared_client", session_client
            )
            patch.setattr(
                "app.api.deps.auth.get_revocation_redis_client", revocation_client
            )
            patch.setattr(
                "app.services.ws_hub_client.invalidate_ws_hub_cache", AsyncMock()
            )
            container = make_async_container(
                _ChatHTTPProvider(sessions, state.role, state.tenant, evidence),
                _ChatSearchProvider(),
            )
            app = FastAPI()
            app.include_router(chat_router, prefix="/api/v1")
            app.include_router(search_router, prefix="/api/v1")
            setup_dishka(container, app)
            app.add_middleware(
                TenantContextMiddleware,
                internal_hmac_secret=secret,
                mvp_tenant_id=state.tenant,
            )
            try:
                async with httpx.AsyncClient(
                    transport=httpx.ASGITransport(app=app),
                    base_url="http://test/api/v1",
                ) as client:
                    yield client, evidence, secret
            finally:
                await container.close()
    finally:
        await session_redis.aclose()
        await revocation_redis.aclose()
        await engine.dispose()
        tenant_id_ctx.reset(tenant_token)
        bypass_rls_ctx.reset(bypass_token)


@pytest.mark.asyncio
async def test_group_and_dm_http_using_non_bypass_request_role(
    owned_chat: _OwnedChat,
):
    state = owned_chat
    actors = state.actors
    async with _http_stack(state) as (client, evidence, secret):
        headers = {
            label: _headers(actor, state.tenant, secret)
            for label, actor in actors.items()
        }

        async def operation(kind: str, chat_id: UUID, actor: str, target: UUID):
            before = len(evidence.sessions)
            response = await _operation(
                client, kind, str(chat_id), headers[actor], target
            )
            assert len(evidence.sessions) == before + 1
            assert len(evidence.maintenance_sessions) == before + 1
            assert evidence.sessions[-1] is evidence.maintenance_sessions[-1]
            return response

        original_group = _snapshot(state, state.group)
        original_dm = _snapshot(state, state.dm)
        assert original_group == (
            "Original",
            {actors[label].user_id for label in ("owner", "member", "other")},
        )
        assert original_dm == (
            None,
            {actors[label].user_id for label in ("owner", "member")},
        )

        for kind in ("add", "rename", "remove"):
            target = (
                actors["add1"].user_id if kind == "add" else actors["owner"].user_id
            )
            group = await operation(kind, state.group, "outsider", target)
            dm = await operation(kind, state.dm, "outsider", target)
            assert group.status_code == dm.status_code == 403
            assert group.json()["detail"] == dm.json()["detail"]
            assert (
                group.json()["detail"]
                in TRANSLATIONS["errors.chat.not_participant"].values()
            )
            assert _snapshot(state, state.group) == original_group
            assert _snapshot(state, state.dm) == original_dm

        for kind in ("add", "rename", "remove"):
            target = (
                actors["add1"].user_id if kind == "add" else actors["owner"].user_id
            )
            response = await operation(kind, state.dm, "owner", target)
            assert response.status_code == 400
            assert (
                response.json()["detail"]
                in TRANSLATIONS["errors.chat.not_a_group"].values()
            )
            assert _snapshot(state, state.dm) == original_dm

        expected_members = set(original_group[1])
        for actor, target in (("owner", "add1"), ("member", "add2")):
            response = await operation(
                "add", state.group, actor, actors[target].user_id
            )
            assert response.status_code == 200
            expected_members.add(actors[target].user_id)
            assert _snapshot(state, state.group) == ("Original", expected_members)

        for actor, name in (("owner", "Owner title"), ("member", "Member title")):
            before = len(evidence.sessions)
            response = await client.patch(
                f"/chats/{state.group}", json={"name": name}, headers=headers[actor]
            )
            assert response.status_code == 200
            assert (
                len(evidence.sessions)
                == len(evidence.maintenance_sessions)
                == before + 1
            )
            assert _snapshot(state, state.group) == (name, expected_members)

        denied = await operation(
            "remove", state.group, "member", actors["other"].user_id
        )
        assert denied.status_code == 403
        assert (
            denied.json()["detail"]
            in TRANSLATIONS["errors.chat.remove_forbidden"].values()
        )
        assert _snapshot(state, state.group) == ("Member title", expected_members)
        for actor, target in (("owner", "other"), ("member", "member")):
            response = await operation(
                "remove", state.group, actor, actors[target].user_id
            )
            assert response.status_code == 200
            expected_members.remove(actors[target].user_id)
            assert _snapshot(state, state.group) == ("Member title", expected_members)


@pytest.mark.asyncio
async def test_chat_search_is_limited_to_my_chats_and_tenant(owned_chat: _OwnedChat):
    state = owned_chat
    actors = state.actors
    foreign_tenant, foreign_user, hidden, foreign_chat = (
        uuid4(),
        uuid4(),
        uuid4(),
        uuid4(),
    )
    names = {
        "owner": "Анна Ковалёва",
        "member": "Борис Петров",
        "other": "Вера Смирнова",
        "outsider": "Глеб Чужой",
    }
    with state.admin.begin() as connection:
        connection.execute(
            sa.text("INSERT INTO tenants(id, name, slug) VALUES (:id, :name, :slug)"),
            {
                "id": foreign_tenant,
                "name": "Foreign",
                "slug": f"foreign-{foreign_tenant.hex}",
            },
        )
        connection.execute(
            sa.text(
                "INSERT INTO users (id, email, hashed_password, is_active, role, "
                "mfa_required, mfa_epoch, tenant_id) VALUES "
                "(:id, :email, 'unused', true, 'student', false, 0, :tenant)"
            ),
            {
                "id": foreign_user,
                "email": f"foreign-{foreign_user.hex}@example.invalid",
                "tenant": foreign_tenant,
            },
        )
        connection.execute(
            sa.text(
                "INSERT INTO user_profiles (user_id, full_name) VALUES (:id, :name)"
            ),
            [
                {"id": actors[label].user_id, "name": name}
                for label, name in names.items()
            ]
            + [{"id": foreign_user, "name": "Дмитрий Посторонний"}],
        )
        connection.execute(
            sa.text("UPDATE chats SET name = 'Математика 101' WHERE id = :id"),
            {"id": state.group},
        )
        connection.execute(
            sa.text(
                "INSERT INTO chats (id, chat_type, name, tenant_id) VALUES "
                "(:hidden, 'group', 'Математика скрытая', :tenant), "
                "(:foreign, 'group', 'Математика чужая', :foreign_tenant)"
            ),
            {
                "hidden": hidden,
                "foreign": foreign_chat,
                "tenant": state.tenant,
                "foreign_tenant": foreign_tenant,
            },
        )
        connection.execute(
            sa.text(
                "INSERT INTO chat_participants (chat_id, user_id) "
                "VALUES (:chat_id, :user_id)"
            ),
            # The association table has no tenant policy, so the cross-tenant
            # rows below are exactly what a corrupted write could leave behind.
            [
                {"chat_id": hidden, "user_id": actors["outsider"].user_id},
                {"chat_id": foreign_chat, "user_id": actors["member"].user_id},
                {"chat_id": foreign_chat, "user_id": foreign_user},
                {"chat_id": state.group, "user_id": foreign_user},
            ],
        )

    async with _http_stack(state) as (client, _evidence, secret):
        headers = _headers(actors["member"], state.tenant, secret)

        async def found(query: str) -> list[tuple[str, str, str]]:
            response = await client.get(
                "/search", params={"q": query, "type": "chats"}, headers=headers
            )
            assert response.status_code == 200, response.text
            return [
                (hit["id"], hit["title"], hit["summary"])
                for hit in response.json()["results"]["chats"]
            ]

        assert await found("МАТЕМАТИКА") == [(str(state.group), "Математика 101", "")]
        assert sorted(await found("ковалева")) == sorted(
            [
                (str(state.group), "Математика 101", "Анна Ковалёва"),
                (str(state.dm), "Анна Ковалёва", ""),
            ]
        )
        # Own name, a chat without me, and everything of the other tenant.
        assert await found("петров") == []
        assert await found("чужой") == []
        assert await found("чужая") == []
        assert await found("посторонний") == []


_OBJECTS = "https://objects.example.test"


def _set_roster(state: _OwnedChat, chat_id: UUID, *labels: str) -> None:
    with state.admin.begin() as connection:
        connection.execute(
            sa.text("DELETE FROM chat_participants WHERE chat_id = :id"),
            {"id": chat_id},
        )
        for label in labels:
            connection.execute(
                sa.text(
                    "INSERT INTO chat_participants (chat_id, user_id) "
                    "VALUES (:chat_id, :user_id)"
                ),
                {"chat_id": chat_id, "user_id": state.actors[label].user_id},
            )


def _new_group(state: _OwnedChat, *labels: str) -> UUID:
    chat_id = uuid4()
    with state.admin.begin() as connection:
        connection.execute(
            sa.text(
                "INSERT INTO chats (id, chat_type, name, tenant_id) "
                "VALUES (:id, 'group', 'Seeded', :tenant)"
            ),
            {"id": chat_id, "tenant": state.tenant},
        )
    _set_roster(state, chat_id, *labels)
    return chat_id


def _seed_history(
    state: _OwnedChat, chat_id: UUID, *urls: str, tombstone: str = ""
) -> list[UUID]:
    """One message per attachment URL; ``tombstone`` marks one as deleted."""
    message_ids = []
    with state.admin.begin() as connection:
        for url in urls:
            message_id = uuid4()
            message_ids.append(message_id)
            connection.execute(
                sa.text(
                    "INSERT INTO messages (id, chat_id, sender_id, content, "
                    "created_at, read_status, deleted_at, tenant_id) VALUES "
                    "(:id, :chat, :sender, 'seeded', now(), false, :deleted, :tenant)"
                ),
                {
                    "id": message_id,
                    "chat": chat_id,
                    "sender": state.actors["owner"].user_id,
                    "deleted": datetime.now(UTC) if url == tombstone else None,
                    "tenant": state.tenant,
                },
            )
            connection.execute(
                sa.text(
                    "INSERT INTO attachments (id, message_id, url, file_type, "
                    "filename, size) VALUES (:id, :message, :url, 'file', "
                    "'seed.txt', 1)"
                ),
                {"id": uuid4(), "message": message_id, "url": url},
            )
    return message_ids


def _left_of(state: _OwnedChat, chat_id: UUID) -> tuple[int, int, int, int]:
    """Chat, roster, message and attachment rows, seen past row-level security."""
    with state.admin.connect() as connection:
        chats, members, messages, attachments = connection.execute(
            sa.text(
                "SELECT "
                "(SELECT count(*) FROM chats WHERE id = :id), "
                "(SELECT count(*) FROM chat_participants WHERE chat_id = :id), "
                "(SELECT count(*) FROM messages WHERE chat_id = :id), "
                "(SELECT count(*) FROM attachments a JOIN messages m "
                "ON m.id = a.message_id WHERE m.chat_id = :id)"
            ),
            {"id": chat_id},
        ).one()
    return chats, members, messages, attachments


def _events(state: _OwnedChat, chat_id: UUID, event_type: str) -> list[dict[str, Any]]:
    with state.admin.connect() as connection:
        return list(
            connection.scalars(
                sa.text(
                    "SELECT payload FROM stored_events "
                    "WHERE aggregate_id = :id AND event_type = :type"
                ),
                {"id": str(chat_id), "type": event_type},
            ).all()
        )


def _cleanup_urls(state: _OwnedChat, chat_id: UUID) -> list[str]:
    return sorted(
        url
        for payload in _events(state, chat_id, AttachmentCleanupRequested.EVENT_TYPE)
        for url in payload["attachment_urls"]
    )


@asynccontextmanager
async def _request_role_sessions(
    state: _OwnedChat,
) -> AsyncIterator[async_sessionmaker[Any]]:
    """Sessions of the request role in the fixture tenant, for service calls."""
    register_tenant_listeners()
    engine = create_async_engine(
        state.url,
        hide_parameters=True,
        pool_size=4,
        max_overflow=0,
        connect_args={"connect_timeout": 5},
    )
    tenant_token = tenant_id_ctx.set(str(state.tenant))
    bypass_token = bypass_rls_ctx.set(False)
    try:
        with pytest.MonkeyPatch.context() as patch:
            for target in (
                "app.services.ws_hub_client.invalidate_ws_hub_cache",
                "app.services.chat.command_service."
                "invalidate_participant_caches_strict",
                "app.services.chat.command_service.invalidate_chat_participants_cache",
                "app.services.chat.command_service.invalidate_presence_audience_cache",
            ):
                patch.setattr(target, AsyncMock())
            yield async_sessionmaker(engine, expire_on_commit=False)
    finally:
        await engine.dispose()
        tenant_id_ctx.reset(tenant_token)
        bypass_rls_ctx.reset(bypass_token)


def _member(state: _OwnedChat, label: str) -> Any:
    return SimpleNamespace(id=state.actors[label].user_id, role="student")


def _maintenance(session: AsyncDatabaseSession) -> ChatMaintenanceService:
    return ChatMaintenanceService(uow_from_session(session), ChatAttachmentService())


def _leave(state: _OwnedChat, chat_id: UUID, label: str) -> Any:
    member = _member(state, label)

    async def run(service: ChatMaintenanceService) -> None:
        await service.remove_participant(chat_id, member, member.id, "en")

    return run


async def _second_behind_first(
    sessions: async_sessionmaker[Any], first: Any, second: Any
) -> list[Any]:
    """Hold ``first`` at its locked roster until PostgreSQL blocks ``second``."""
    locked, release = asyncio.Event(), asyncio.Event()
    holder: list[int] = []
    name = f"abandon-{uuid4().hex[:24]}"
    async with sessions() as first_session, sessions() as second_session:
        first_service = _maintenance(first_session)
        lock_roster = first_service.repository.lock_membership_snapshot

        async def lock_then_wait(chat_id: UUID) -> Any:
            snapshot = await lock_roster(chat_id)
            holder.append(
                await first_session.scalar(sa.text("SELECT pg_backend_pid()"))
            )
            locked.set()
            await release.wait()
            return snapshot

        first_service.repository.lock_membership_snapshot = lock_then_wait
        first_task = asyncio.create_task(first(first_service))
        async with asyncio.timeout(20):
            await locked.wait()
        await second_session.execute(
            sa.text("SELECT set_config('application_name', :name, false)"),
            {"name": name},
        )
        second_task = asyncio.create_task(second(_maintenance(second_session)))
        try:
            async with sessions() as observer, asyncio.timeout(20):
                blockers: list[int] | None = None
                while not blockers or holder[0] not in blockers:
                    assert not second_task.done(), "the second request did not wait"
                    blockers = await observer.scalar(
                        sa.text(
                            "SELECT pg_blocking_pids(pid) FROM pg_stat_activity "
                            "WHERE application_name = :name"
                        ),
                        {"name": name},
                    )
                    await observer.rollback()
        finally:
            release.set()
        return await asyncio.gather(first_task, second_task, return_exceptions=True)


@pytest.mark.asyncio
async def test_last_member_leaving_deletes_the_group_with_messages_and_files(
    owned_chat: _OwnedChat, tmp_path: Path
):
    state = owned_chat
    actors = state.actors
    storage = StaticFSStorage(tmp_path, base_url=_OBJECTS)
    own, deleted, forwarded = [
        await storage.save_file(f"chat/{uuid4().hex}/{label}.txt", b"data")
        for label in ("own", "deleted", "forwarded")
    ]
    message_ids = _seed_history(
        state, state.group, own, deleted, forwarded, tombstone=deleted
    )
    # An old forward reused the object: the direct chat still shows it.
    (kept_message,) = _seed_history(state, state.dm, forwarded)
    with state.admin.begin() as connection:
        for message_id, chat_id in (
            (message_ids[0], state.group),
            (kept_message, state.dm),
        ):
            connection.execute(
                sa.text(
                    "INSERT INTO notifications (id, user_id, title, type, url, "
                    "dedupe_key, created_at, tenant_id) VALUES (:id, :user, 'Bell', "
                    ":type, :url, :key, now(), :tenant)"
                ),
                {
                    "id": uuid4(),
                    "user": actors["member"].user_id,
                    "type": CHAT_MESSAGE_NOTIFICATION_TYPE,
                    "url": chat_notification_url(chat_id),
                    "key": chat_message_dedupe_key(message_id),
                    "tenant": state.tenant,
                },
            )

    async with _http_stack(state) as (client, _evidence, secret):
        hub = AsyncMock()
        with pytest.MonkeyPatch.context() as patch:
            patch.setattr("app.services.ws_hub_client.invalidate_ws_hub_cache", hub)
            for label in ("member", "other", "owner"):
                assert _left_of(state, state.group)[0] == 1
                response = await _operation(
                    client,
                    "remove",
                    str(state.group),
                    _headers(actors[label], state.tenant, secret),
                    actors[label].user_id,
                )
                assert response.status_code == 200, response.text

    assert _left_of(state, state.group) == (0, 0, 0, 0)
    assert hub.await_args.args == (str(actors["owner"].user_id), str(state.group))
    assert hub.await_args.kwargs["evict_room"] is True
    assert _events(state, state.group, ChatDeleted.EVENT_TYPE) == [
        {
            "chat_id": str(state.group),
            "participant_id": str(actors["owner"].user_id),
        }
    ]
    with state.admin.connect() as connection:
        assert connection.scalars(sa.text("SELECT url FROM notifications")).all() == [
            chat_notification_url(state.dm)
        ]
    assert _cleanup_urls(state, state.group) == sorted([own, deleted, forwarded])

    # The request itself touches no storage; the outbox removes the files later.
    for url in (own, deleted, forwarded):
        assert await storage.exists(url)
    async with _request_role_sessions(state) as sessions:
        with pytest.MonkeyPatch.context() as patch:
            patch.setattr("app.services.event_handlers.async_session", sessions)
            patch.setattr("app.utils.files._get_storage_backend", lambda: storage)
            await handle_attachment_cleanup_requested(
                AttachmentCleanupRequested(
                    chat_id=state.group,
                    attachment_urls=_cleanup_urls(state, state.group),
                )
            )
    assert not await storage.exists(own)
    assert not await storage.exists(deleted)
    assert await storage.exists(forwarded)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("first", "second"), [("member", "owner"), ("owner", "member")]
)
async def test_two_last_members_leaving_at_once_delete_the_group(
    owned_chat: _OwnedChat, first: str, second: str
):
    state = owned_chat
    _set_roster(state, state.group, "owner", "member")
    url = f"{_OBJECTS}/chat/{uuid4().hex}/race.txt"
    _seed_history(state, state.group, url)

    async with _request_role_sessions(state) as sessions:
        outcomes = await _second_behind_first(
            sessions,
            _leave(state, state.group, first),
            _leave(state, state.group, second),
        )

    assert outcomes == [None, None]
    assert _left_of(state, state.group) == (0, 0, 0, 0)
    assert _cleanup_urls(state, state.group) == [url]


@pytest.mark.asyncio
@pytest.mark.parametrize("winner", ["leave", "add"])
async def test_adding_somebody_while_the_last_member_leaves(
    owned_chat: _OwnedChat, winner: str
):
    state = owned_chat
    owner = _member(state, "owner")
    added = state.actors["add1"].user_id
    _set_roster(state, state.group, "owner")
    _seed_history(state, state.group, f"{_OBJECTS}/chat/{uuid4().hex}/add.txt")
    leave = _leave(state, state.group, "owner")

    async def add(service: ChatMaintenanceService) -> None:
        await service.add_participant(state.group, owner, added, "en")

    order = (leave, add) if winner == "leave" else (add, leave)
    async with _request_role_sessions(state) as sessions:
        outcomes = await _second_behind_first(sessions, *order)

    if winner == "leave":
        assert outcomes[0] is None
        assert isinstance(outcomes[1], HTTPException)
        assert outcomes[1].status_code == 404
        assert _left_of(state, state.group) == (0, 0, 0, 0)
    else:
        assert outcomes == [None, None]
        assert _left_of(state, state.group) == (1, 1, 1, 1)
        assert _snapshot(state, state.group) == ("Original", {added})
        assert _cleanup_urls(state, state.group) == []


def _erase_earlier(state: _OwnedChat, label: str) -> None:
    with state.admin.begin() as connection:
        connection.execute(
            sa.text(
                "UPDATE users SET is_active = false, hashed_password = :marker "
                "WHERE id = :id"
            ),
            {"id": state.actors[label].user_id, "marker": ANONYMIZED_USER_CREDENTIAL},
        )


@pytest.mark.asyncio
async def test_erasing_the_last_account_of_a_group_deletes_it(owned_chat: _OwnedChat):
    state = owned_chat
    owner = state.actors["owner"].user_id
    _erase_earlier(state, "add2")
    alone = _new_group(state, "owner")
    with_erased = _new_group(state, "owner", "add2")
    shared = _new_group(state, "owner", "member")
    left_behind = _new_group(state, "other", "add2")
    # A deactivated account is still a member, and a direct chat never goes.
    with state.admin.begin() as connection:
        connection.execute(
            sa.text("UPDATE users SET is_active = false WHERE id = :id"),
            {"id": state.actors["add1"].user_id},
        )
    paused = _new_group(state, "owner", "add1")
    _set_roster(state, state.dm, "owner", "add2")
    urls = {}
    for chat_id in (alone, with_erased, shared, left_behind, paused, state.dm):
        urls[chat_id] = f"{_OBJECTS}/chat/{chat_id.hex}/history.txt"
        _seed_history(state, chat_id, urls[chat_id])

    async with _request_role_sessions(state) as sessions:
        async with sessions() as session:
            repository = UserRepository(session)
            account = await repository.get_orm_for_anonymization(owner)
            await anonymize_user_data(account)
            await repository.delete_sensitive_data(owner)
            await session.commit()
        # Somebody whose only company is an erased account is the last member too.
        async with sessions() as session:
            await _leave(state, left_behind, "other")(_maintenance(session))

    for chat_id in (alone, with_erased, left_behind):
        assert _left_of(state, chat_id) == (0, 0, 0, 0)
        assert _cleanup_urls(state, chat_id) == [urls[chat_id]]
    for chat_id in (shared, paused, state.dm):
        assert _left_of(state, chat_id) == (1, 2, 1, 1)
    assert [
        payload["participant_id"]
        for payload in _events(state, alone, ChatDeleted.EVENT_TYPE)
    ] == [str(owner)]


@pytest.mark.asyncio
async def test_nightly_cleanup_removes_the_groups_that_have_no_member_left(
    owned_chat: _OwnedChat,
):
    state = owned_chat
    _erase_earlier(state, "add2")
    empty = _new_group(state)
    erased_only = _new_group(state, "add2")
    urls = {}
    for chat_id in (empty, erased_only, state.group):
        urls[chat_id] = f"{_OBJECTS}/chat/{chat_id.hex}/history.txt"
        _seed_history(state, chat_id, urls[chat_id])
    with state.admin.begin() as connection:
        # A direct chat is not a group: the rule leaves it alone.
        connection.execute(
            sa.text("DELETE FROM chat_participants WHERE chat_id = :id"),
            {"id": state.dm},
        )

    async with _request_role_sessions(state) as sessions:
        with pytest.MonkeyPatch.context() as patch:
            patch.setattr("app.services.chat.group_deletion.async_session", sessions)
            patch.setattr(settings, "mvp_tenant_id", state.tenant)
            # A background job starts without a tenant of its own.
            tenant_token = tenant_id_ctx.set("")
            try:
                assert await delete_abandoned_group_chats() == 2
                assert await delete_abandoned_group_chats() == 0
            finally:
                tenant_id_ctx.reset(tenant_token)

    for chat_id in (empty, erased_only):
        assert _left_of(state, chat_id) == (0, 0, 0, 0)
        assert _cleanup_urls(state, chat_id) == [urls[chat_id]]
        assert _events(state, chat_id, ChatDeleted.EVENT_TYPE) == []
    assert _left_of(state, state.group) == (1, 3, 1, 1)
    assert _left_of(state, state.dm) == (1, 0, 0, 0)


@pytest.mark.asyncio
async def test_nightly_cleanup_looks_again_before_it_deletes(owned_chat: _OwnedChat):
    state = owned_chat
    _erase_earlier(state, "add2")
    reopened = _new_group(state, "add2")
    _seed_history(state, reopened, f"{_OBJECTS}/chat/{reopened.hex}/history.txt")
    # The list is read without a lock and every chat then waits for its turn, so
    # it can be out of date. Here the account is reopened in between.
    read_list = ChatRepository.abandoned_group_chat_ids
    lists: list[list[UUID]] = []

    async def reopen_after_listing(repository: ChatRepository) -> list[UUID]:
        lists.append(await read_list(repository))
        with state.admin.begin() as connection:
            connection.execute(
                sa.text("UPDATE users SET is_active = true WHERE id = :id"),
                {"id": state.actors["add2"].user_id},
            )
        return lists[-1]

    async with _request_role_sessions(state) as sessions:
        with pytest.MonkeyPatch.context() as patch:
            patch.setattr("app.services.chat.group_deletion.async_session", sessions)
            patch.setattr(settings, "mvp_tenant_id", state.tenant)
            patch.setattr(
                ChatRepository, "abandoned_group_chat_ids", reopen_after_listing
            )
            tenant_token = tenant_id_ctx.set("")
            try:
                assert await delete_abandoned_group_chats() == 0
            finally:
                tenant_id_ctx.reset(tenant_token)

    assert lists == [[reopened]]
    assert _left_of(state, reopened) == (1, 1, 1, 1)
    assert _cleanup_urls(state, reopened) == []
