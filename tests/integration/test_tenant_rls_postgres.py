"""Actual MVP baseline tenant, role, message-participant and trigger enforcement."""

from __future__ import annotations

import contextlib
import datetime as dt
import os
import uuid
from collections.abc import Iterator
from types import SimpleNamespace

import pytest
import sqlalchemy as sa
from sqlalchemy.engine import Connection
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core.db.listeners import set_pg_tenant_context
from app.core.tenant import bypass_rls_ctx, tenant_id_ctx
from tests.fixtures import owned_baseline_postgres as owned
from tests.integration.test_chat_membership_http_postgres import _committed_head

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
        reason="Set RUN_INTEGRATION_TESTS=1 to run",
    ),
]
_CORE_TABLES = (
    "users",
    "groups",
    "schedule",
    "events",
    "chats",
    "messages",
    "news",
    "stories",
    "notifications",
)
_TENANT_A = uuid.UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
_TENANT_B = uuid.UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")
_USER_A = uuid.UUID("11111111-1111-4111-8111-111111111111")
_CHAT_A = uuid.UUID("22222222-2222-4222-8222-222222222222")
_CHAT_B = uuid.UUID("33333333-3333-4333-8333-333333333333")
# Every baseline table that carries tenant_id under forced RLS and the stamping trigger.
_TENANT_TABLES = (
    "chats",
    "events",
    "groups",
    "messages",
    "news",
    "notifications",
    "schedule",
    "stories",
    "users",
)


def _engine(url: sa.URL) -> sa.Engine:
    return sa.create_engine(
        url,
        poolclass=sa.pool.NullPool,
        hide_parameters=True,
        connect_args={"connect_timeout": 5},
    )


@pytest.fixture(scope="module")
def rls_schema(request: pytest.FixtureRequest) -> Iterator[SimpleNamespace]:
    assert request.config.getoption("timeout_disable_debugger_detection", False), (
        "Tenant RLS tests require --timeout-disable-debugger-detection"
    )
    server = request.getfixturevalue("owned_baseline_server")
    # The schedule model has columns of later revisions.
    with _committed_head(server) as baseline:
        ordinary_role = "tenant_reader_" + uuid.uuid4().hex
        bypass_role = "tenant_member_" + uuid.uuid4().hex
        credential = uuid.uuid4().hex + uuid.uuid4().hex
        admin = _engine(baseline.url)
        try:
            with admin.begin() as connection:
                # Generated identifiers and hex credential belong only to this owned server.
                for role in (ordinary_role, bypass_role):
                    connection.exec_driver_sql(
                        f"CREATE ROLE \"{role}\" LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT PASSWORD '{credential}'"
                    )
                    connection.exec_driver_sql(
                        f'GRANT USAGE ON SCHEMA public TO "{role}"'
                    )
                    connection.exec_driver_sql(
                        f'GRANT SELECT, INSERT, UPDATE, DELETE ON public.news, public.messages, public.notifications TO "{role}"'
                    )
                    connection.exec_driver_sql(
                        f'GRANT SELECT ON public.chat_participants TO "{role}"'
                    )
                connection.exec_driver_sql(f'GRANT ue_rls_bypass TO "{bypass_role}"')
                connection.exec_driver_sql(
                    f'GRANT SELECT ON public.groups, public.schedule, public.users, public.tenants, public.user_push_topics TO "{bypass_role}"'
                )
                connection.exec_driver_sql(
                    f'GRANT SELECT, INSERT ON public.stored_events TO "{bypass_role}"'
                )
                # Real schedule audit appends lock the chain head; owned role only.
                connection.exec_driver_sql(
                    f'GRANT SELECT, INSERT, UPDATE ON public.stored_events TO "{ordinary_role}"'
                )
                # Every audit append reads and moves the head mark of its chain.
                connection.exec_driver_sql(
                    f'GRANT SELECT, INSERT, UPDATE ON public.audit_chain_heads TO "{bypass_role}", "{ordinary_role}"'
                )
                # The CLI uses the ordinary role: no additional bypass membership.
                connection.exec_driver_sql(
                    f'GRANT SELECT ON public.tenants TO "{ordinary_role}"'
                )
                connection.exec_driver_sql(
                    f'GRANT SELECT, INSERT, UPDATE ON public.user_profiles, public.active_sessions TO "{ordinary_role}"'
                )
                connection.exec_driver_sql(
                    f'GRANT SELECT, DELETE ON public.push_subscriptions TO "{ordinary_role}"'
                )
                # create-admin consumes the owner's outstanding reset links: the
                # UPDATE reads user_id and used in its WHERE and writes used only.
                connection.exec_driver_sql(
                    f'GRANT SELECT (user_id, used), UPDATE (used) ON public.password_reset_tokens TO "{ordinary_role}"'
                )
                # It also consumes the pending email-change links, which it locks
                # by id first.
                connection.exec_driver_sql(
                    f'GRANT SELECT (id, user_id, used), UPDATE (used) ON public.email_change_tokens TO "{ordinary_role}"'
                )
                for table in _CORE_TABLES:
                    connection.exec_driver_sql(
                        f'ALTER TABLE public.{table} OWNER TO "{ordinary_role}"'
                    )
                for tenant, name in ((_TENANT_A, "a"), (_TENANT_B, "b")):
                    connection.execute(
                        sa.text(
                            "INSERT INTO tenants (id, name, slug) VALUES (:id, :name, :name)"
                        ),
                        {"id": tenant, "name": name},
                    )
                connection.execute(
                    sa.text(
                        "INSERT INTO users (id, email, hashed_password, tenant_id) VALUES (:id, 'tenant@example.invalid', :credential, :tenant)"
                    ),
                    {
                        "id": _USER_A,
                        "credential": "!" + uuid.uuid4().hex,
                        "tenant": _TENANT_A,
                    },
                )
                for chat in (_CHAT_A, _CHAT_B):
                    connection.execute(
                        sa.text(
                            "INSERT INTO chats (id, tenant_id) VALUES (:id, :tenant)"
                        ),
                        {"id": chat, "tenant": _TENANT_A},
                    )
                connection.execute(
                    sa.text(
                        "INSERT INTO chat_participants (chat_id, user_id) VALUES (:c, :u)"
                    ),
                    {"c": _CHAT_A, "u": _USER_A},
                )
                for identifier, tenant in ((1, _TENANT_A), (2, _TENANT_B), (3, None)):
                    connection.execute(
                        sa.text(
                            "INSERT INTO news (id, title, content, tenant_id) VALUES (:id, 'RLS', 'proof', :tenant)"
                        ),
                        {"id": uuid.UUID(int=identifier), "tenant": tenant},
                    )
                for identifier, tenant, chat in (
                    (11, _TENANT_A, _CHAT_A),
                    (12, _TENANT_B, _CHAT_A),
                    (13, None, _CHAT_A),
                    (14, _TENANT_A, _CHAT_B),
                ):
                    connection.execute(
                        sa.text(
                            "INSERT INTO messages (id, content, sender_id, chat_id, tenant_id) VALUES (:id, 'RLS proof', :u, :c, :tenant)"
                        ),
                        {
                            "id": uuid.UUID(int=identifier),
                            "u": _USER_A,
                            "c": chat,
                            "tenant": tenant,
                        },
                    )
            state = SimpleNamespace(
                admin=baseline.url,
                ordinary=baseline.url.set(username=ordinary_role, password=credential),
                bypass=baseline.url.set(username=bypass_role, password=credential),
            )
            for url, member in ((state.ordinary, False), (state.bypass, True)):
                with _rolled_back(url) as connection:
                    assert tuple(
                        connection.execute(
                            sa.text(
                                "SELECT rolsuper, rolbypassrls, pg_has_role(current_user, 'ue_rls_bypass', 'MEMBER') FROM pg_roles WHERE rolname = current_user"
                            )
                        ).one()
                    ) == (False, False, member)
                    assert (
                        connection.scalar(
                            sa.text("SELECT row_security_active('public.news')")
                        )
                        is True
                    )
            yield state
        finally:
            admin.dispose()


@contextlib.contextmanager
def _rolled_back(url: sa.URL) -> Iterator[Connection]:
    engine = _engine(url)
    try:
        with engine.connect() as connection:
            transaction = connection.begin()
            try:
                yield connection
            finally:
                if transaction.is_active:
                    transaction.rollback()
    finally:
        engine.dispose()


@contextlib.contextmanager
def _application_context(
    connection: Connection, *, tenant: uuid.UUID | None, bypass: bool = False
) -> Iterator[None]:
    """Apply the application's own session wiring for the given request scope."""
    tenant_token = tenant_id_ctx.set(str(tenant) if tenant else "")
    bypass_token = bypass_rls_ctx.set(bypass)
    try:
        set_pg_tenant_context(None, None, connection)
        yield
    finally:
        bypass_rls_ctx.reset(bypass_token)
        tenant_id_ctx.reset(tenant_token)


def _ids(connection: Connection, table: str) -> set[int]:
    statement = sa.select(sa.column("id")).select_from(sa.table(table))
    return {value.int for value in connection.execute(statement).scalars()}


def test_no_permissive_true_policy_remains_on_core_tables(
    rls_schema: SimpleNamespace,
) -> None:
    with _rolled_back(rls_schema.ordinary) as connection:
        policies = connection.execute(
            sa.text(
                "SELECT tablename, policyname, permissive, qual FROM pg_policies "
                "WHERE schemaname = current_schema() AND tablename = ANY(:tables)"
            ),
            {"tables": list(_CORE_TABLES)},
        ).all()
    assert not [row for row in policies if row.qual == "true"]
    assert not [
        row for row in policies if row.policyname == "default_permissive_policy"
    ]
    tenant = {
        row.tablename: row.permissive
        for row in policies
        if row.policyname == "tenant_isolation_policy"
    }
    assert set(tenant) == set(_CORE_TABLES)
    assert tenant["messages"] == "RESTRICTIVE"
    assert {tenant[t] for t in _CORE_TABLES if t != "messages"} == {"PERMISSIVE"}


def test_tenant_session_sees_only_its_rows_and_never_null_rows(
    rls_schema: SimpleNamespace,
) -> None:
    """NULL-tenant rows are hidden, and another tenant's rows stay hidden."""
    with _rolled_back(rls_schema.ordinary) as connection:
        with _application_context(connection, tenant=_TENANT_A):
            assert _ids(connection, "news") == {1}
    with _rolled_back(rls_schema.ordinary) as connection:
        with _application_context(connection, tenant=None):
            assert _ids(connection, "news") == set()


def test_guc_bypass_cannot_expose_other_tenants_or_null_rows(
    rls_schema: SimpleNamespace,
) -> None:
    """A hand-set app.bypass_rls GUC grants nothing, and the listener never sets it."""
    with _rolled_back(rls_schema.ordinary) as connection:
        with _application_context(connection, tenant=_TENANT_A):
            connection.execute(
                sa.text("SELECT set_config('app.bypass_rls', 'on', true)")
            )
            assert _ids(connection, "news") == {1}
    with _rolled_back(rls_schema.ordinary) as connection:
        with _application_context(connection, tenant=None, bypass=True):
            # The listener's bypass flag writes no GUC, so the setting stays unset.
            assert (
                connection.execute(
                    sa.text(
                        "SELECT coalesce(current_setting('app.bypass_rls', true), '')"
                    )
                ).scalar()
                == ""
            )
            assert _ids(connection, "news") == set()


def test_dedicated_bypass_role_member_sees_every_row(
    rls_schema: SimpleNamespace,
) -> None:
    """Positive control: only membership in ue_rls_bypass bypasses the policy."""
    with _rolled_back(rls_schema.bypass) as connection:
        with _application_context(connection, tenant=None):
            assert _ids(connection, "news") == {1, 2, 3}


def test_ordinary_writes_are_stamped_with_the_session_tenant(
    rls_schema: SimpleNamespace,
) -> None:
    """An ORM-shaped INSERT that omits tenant_id is stamped by the trigger."""
    with _rolled_back(rls_schema.ordinary) as connection:
        with _application_context(connection, tenant=_TENANT_A):
            connection.execute(
                sa.text(
                    "INSERT INTO news (id, title, content) VALUES ('00000000-0000-0000-0000-000000000014', 'stamp', 'orm')"
                )
            )
            connection.execute(
                sa.text(
                    "INSERT INTO news (id, tenant_id, title, content) VALUES ('00000000-0000-0000-0000-000000000015', NULL, 'stamp', 'null')"
                )
            )
            # Message inserts also need the participant context the ORM sets.
            connection.execute(
                sa.text("SELECT set_config('app.current_user_id', :u, true)"),
                {"u": str(_USER_A)},
            )
            connection.execute(
                sa.text(
                    "INSERT INTO messages (id, chat_id, sender_id, content) VALUES ('00000000-0000-0000-0000-000000000016', :c, :u, 'm')"
                ),
                {"c": _CHAT_A, "u": _USER_A},
            )
            stamped = dict(
                connection.execute(
                    sa.text(
                        "SELECT id, tenant_id FROM news WHERE id IN ('00000000-0000-0000-0000-000000000014', '00000000-0000-0000-0000-000000000015')"
                    )
                ).all()
            )
            assert stamped == {
                uuid.UUID(int=20): _TENANT_A,
                uuid.UUID(int=21): _TENANT_A,
            }
            assert (
                connection.execute(
                    sa.text(
                        "SELECT tenant_id FROM messages WHERE id = '00000000-0000-0000-0000-000000000016'"
                    )
                ).scalar()
                == _TENANT_A
            )


@pytest.mark.asyncio
async def test_news_service_producer_is_stamped_and_rls_scoped(
    rls_schema: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The mapped News producer is owned by its transaction tenant."""

    from app.core.db.listeners import register_tenant_listeners
    from app.core.tenant import bypass_rls_ctx, tenant_id_ctx
    from app.models.news import News
    from app.repositories.unit_of_work import uow_from_session
    from app.schemas import schemas
    from app.services.news_service import NewsService

    def suppress_outbox_event(_self: News, _event: object) -> None:
        return None

    monkeypatch.setattr(News, "record_event", suppress_outbox_event)
    register_tenant_listeners()
    engine = create_async_engine(
        rls_schema.ordinary.set(drivername="postgresql+asyncpg", query={}),
        poolclass=sa.pool.NullPool,
        hide_parameters=True,
        connect_args={"timeout": 5},
    )
    tenant_token = tenant_id_ctx.set(str(_TENANT_A))
    bypass_token = bypass_rls_ctx.set(False)
    news_id: uuid.UUID | None = None
    try:
        async with async_sessionmaker(engine, expire_on_commit=False)() as session:
            service = NewsService(uow_from_session(session))
            record = await service.create_news(
                schemas.NewsCreate(title="Service ownership", content="trigger proof")
            )
            news_id = record.id
    finally:
        bypass_rls_ctx.reset(bypass_token)
        tenant_id_ctx.reset(tenant_token)
        await engine.dispose()

    try:
        assert news_id is not None
        with _rolled_back(rls_schema.admin) as connection:
            owner = connection.execute(
                sa.text("SELECT tenant_id FROM news WHERE id = :id"),
                {"id": news_id},
            ).scalar_one_or_none()
        assert owner == _TENANT_A

        for tenant, expected in ((_TENANT_A, news_id), (_TENANT_B, None)):
            with _rolled_back(rls_schema.ordinary) as connection:
                with _application_context(connection, tenant=tenant):
                    visible = connection.execute(
                        sa.text("SELECT id FROM news WHERE id = :id"),
                        {"id": news_id},
                    ).scalar_one_or_none()
            assert visible == expected
    finally:
        if news_id is not None:
            cleanup_engine = _engine(rls_schema.admin)
            try:
                with cleanup_engine.begin() as connection:
                    connection.execute(
                        sa.text("DELETE FROM news WHERE id = :id"),
                        {"id": news_id},
                    )
            finally:
                cleanup_engine.dispose()


def test_writes_cannot_target_another_tenant_or_escape_the_session(
    rls_schema: SimpleNamespace,
) -> None:
    with _rolled_back(rls_schema.ordinary) as connection:
        with _application_context(connection, tenant=_TENANT_A):
            with pytest.raises(sa.exc.DBAPIError) as rejected:
                with connection.begin_nested():
                    connection.execute(
                        sa.text(
                            "INSERT INTO news (id, tenant_id, title, content) VALUES ('00000000-0000-0000-0000-00000000001e', :b, 'deny', 'x')"
                        ),
                        {"b": _TENANT_B},
                    )
            assert rejected.value.orig.sqlstate == "42501"
            with pytest.raises(sa.exc.DBAPIError) as rejected:
                with connection.begin_nested():
                    connection.execute(
                        sa.text(
                            "UPDATE news SET tenant_id = :b WHERE id = '00000000-0000-0000-0000-000000000001'"
                        ),
                        {"b": _TENANT_B},
                    )
            assert rejected.value.orig.sqlstate == "42501"
            with pytest.raises(sa.exc.DBAPIError) as rejected:
                with connection.begin_nested():
                    connection.execute(
                        sa.text(
                            "UPDATE news SET tenant_id = NULL WHERE id = '00000000-0000-0000-0000-000000000001'"
                        )
                    )
            assert rejected.value.orig.sqlstate == "42501"
    with _rolled_back(rls_schema.ordinary) as connection:
        # Without a tenant context an INSERT is refused rather than stored unowned.
        with _application_context(connection, tenant=None):
            with pytest.raises(sa.exc.DBAPIError) as rejected:
                with connection.begin_nested():
                    connection.execute(
                        sa.text(
                            "INSERT INTO news (id, title, content) VALUES ('00000000-0000-0000-0000-00000000001f', 'deny', 'x')"
                        )
                    )

            assert rejected.value.orig.sqlstate == "42501"


def test_messages_need_both_participation_and_the_session_tenant(
    rls_schema: SimpleNamespace,
) -> None:
    with _rolled_back(rls_schema.ordinary) as connection:
        with _application_context(connection, tenant=_TENANT_A):
            connection.execute(
                sa.text("SELECT set_config('app.current_user_id', :u, true)"),
                {"u": str(_USER_A)},
            )
            # Participant of chat A and tenant A: only 11. Row 12 is tenant B,
            # row 13 has a NULL tenant, and row 14 belongs to chat B.
            assert _ids(connection, "messages") == {11}


def test_every_tenant_table_forces_rls_and_stamps_unowned_inserts(
    rls_schema: SimpleNamespace,
) -> None:
    """Each tenant-scoped table is forced under RLS and fills NULL tenants."""
    with _rolled_back(rls_schema.ordinary) as connection:
        rows = connection.execute(
            sa.text(
                "SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity, "
                "EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid "
                "AND t.tgname = 'ue_rls_assign_tenant' AND NOT t.tgisinternal "
                "AND t.tgenabled = 'O') AS stamps "
                "FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
                "WHERE n.nspname = 'public' AND c.relname = ANY(:tables)"
            ),
            {"tables": list(_TENANT_TABLES)},
        ).all()
    assert {row.relname for row in rows} == set(_TENANT_TABLES)
    assert all(
        row.relrowsecurity and row.relforcerowsecurity and row.stamps for row in rows
    )


def test_notification_producer_rows_are_owned_by_the_session_tenant(
    rls_schema: SimpleNamespace,
) -> None:
    """A producer insert without tenant is stamped; an unscoped one is refused."""
    notification = uuid.UUID(int=40)
    with _rolled_back(rls_schema.ordinary) as connection:
        with _application_context(connection, tenant=_TENANT_A):
            connection.execute(
                sa.text(
                    "INSERT INTO notifications (id, user_id, title, read, created_at) "
                    "VALUES (:id, :u, 'stamp', false, now())"
                ),
                {"id": notification, "u": _USER_A},
            )
            assert (
                connection.execute(
                    sa.text("SELECT tenant_id FROM notifications WHERE id = :id"),
                    {"id": notification},
                ).scalar()
                == _TENANT_A
            )
    with _rolled_back(rls_schema.ordinary) as connection:
        with _application_context(connection, tenant=None):
            with pytest.raises(sa.exc.DBAPIError) as rejected:
                with connection.begin_nested():
                    connection.execute(
                        sa.text(
                            "INSERT INTO notifications (id, user_id, title, read, created_at) "
                            "VALUES (:id, :u, 'deny', false, now())"
                        ),
                        {"id": uuid.UUID(int=41), "u": _USER_A},
                    )
            assert rejected.value.orig.sqlstate == "42501"


def test_worker_bypass_producer_must_write_its_tenant_explicitly(
    rls_schema: SimpleNamespace,
) -> None:
    """Under bypass no session tenant exists, so the producer's tenant_id is the owner."""
    explicit, unowned = uuid.UUID(int=42), uuid.UUID(int=43)
    with _rolled_back(rls_schema.bypass) as connection:
        with _application_context(connection, tenant=None, bypass=True):
            connection.execute(
                sa.text(
                    "INSERT INTO notifications (id, user_id, title, read, created_at, tenant_id) "
                    "VALUES (:id, :u, 'owned', false, now(), :t)"
                ),
                {"id": explicit, "u": _USER_A, "t": _TENANT_B},
            )
            connection.execute(
                sa.text(
                    "INSERT INTO notifications (id, user_id, title, read, created_at) "
                    "VALUES (:id, :u, 'orphan', false, now())"
                ),
                {"id": unowned, "u": _USER_A},
            )
            owners = dict(
                connection.execute(
                    sa.text(
                        "SELECT id, tenant_id FROM notifications WHERE id = ANY(:ids)"
                    ),
                    {"ids": [explicit, unowned]},
                ).all()
            )
    assert owners[explicit] == _TENANT_B
    # Recorded residual: a bypass write without tenant_id stays unowned, and the
    # tenant-scoped policy hides it from every tenant. Producers must write it.
    assert owners[unowned] is None


@pytest.mark.asyncio
async def test_bypass_scheduler_persists_owned_reminders_and_outbox_events(
    rls_schema: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Exercise the actual worker against two tenants and invalid ownership."""
    from app.core.config import settings
    from app.core.db.listeners import register_tenant_listeners
    from app.services.notifications import delivery, schedule_reminders
    from app.workers import notifications as worker

    inactive = uuid.uuid4()
    groups = [uuid.uuid4() for _ in range(5)]
    users = [uuid.uuid4() for _ in range(7)]
    lessons = [uuid.uuid4() for _ in range(5)]
    stale = [uuid.uuid4(), uuid.uuid4()]
    fixed_now = dt.datetime(2026, 1, 4, 23, 55, tzinfo=dt.UTC)
    group_tenants = (_TENANT_A, _TENANT_B, None, _TENANT_B, inactive)
    lesson_tenants = (_TENANT_A, _TENANT_B, None, _TENANT_A, inactive)
    user_assignments = (
        (groups[0], _TENANT_A),
        (groups[1], _TENANT_B),
        (groups[0], _TENANT_B),
        (groups[0], None),
        (groups[2], _TENANT_A),
        (groups[3], _TENANT_A),
        (groups[4], inactive),
    )

    admin = _engine(rls_schema.admin)
    try:
        with admin.begin() as connection:
            connection.execute(
                sa.text(
                    "INSERT INTO tenants (id, name, slug, is_active) VALUES (:id, 'inactive', :slug, false)"
                ),
                {"id": inactive, "slug": inactive.hex},
            )
            for group, tenant in zip(groups, group_tenants, strict=True):
                connection.execute(
                    sa.text(
                        "INSERT INTO groups (id, name, tenant_id) VALUES (:id, 'group', :tenant)"
                    ),
                    {"id": group, "tenant": tenant},
                )
            for user, (group, tenant) in zip(users, user_assignments, strict=True):
                connection.execute(
                    sa.text(
                        "INSERT INTO users (id, email, hashed_password, group_id, tenant_id) "
                        "VALUES (:id, :email, '!', :group_id, :tenant)"
                    ),
                    {
                        "id": user,
                        "email": f"{user.hex}@example.invalid",
                        "group_id": group,
                        "tenant": tenant,
                    },
                )
            for lesson, group, tenant in zip(
                lessons, groups, lesson_tenants, strict=True
            ):
                connection.execute(
                    sa.text(
                        "INSERT INTO schedule (id, group_id, tenant_id, subject, weekday, start_time, end_time) "
                        "VALUES (:id, :group_id, :tenant, 'lesson', 'monday', "
                        "'1970-01-05 03:00:00+00', '1970-01-05 04:00:00+00')"
                    ),
                    {"id": lesson, "group_id": group, "tenant": tenant},
                )
            # These are the same user/key pairs as the due reminders, but one
            # row is unowned and the other belongs to the wrong tenant.
            occurrence_ts = int(
                dt.datetime(2026, 1, 5, 0, 0, tzinfo=dt.UTC).timestamp()
            )
            for identifier, user, lesson, tenant in zip(
                stale, users[:2], lessons[:2], (None, _TENANT_A), strict=True
            ):
                connection.execute(
                    sa.text(
                        "INSERT INTO notifications "
                        "(id, user_id, tenant_id, title, url, dedupe_key, created_at) "
                        "VALUES (:id, :user_id, :tenant, 'stale', '/schedule', :key, :created)"
                    ),
                    {
                        "id": identifier,
                        "user_id": user,
                        "tenant": tenant,
                        "key": f"schedule-reminder:{lesson}:{occurrence_ts}",
                        "created": fixed_now,
                    },
                )

        class FixedDateTime(dt.datetime):
            @classmethod
            def now(cls, tz=None):
                return (
                    fixed_now.replace(tzinfo=None)
                    if tz is None
                    else fixed_now.astimezone(tz)
                )

        clock = SimpleNamespace(**vars(dt))
        clock.datetime = FixedDateTime
        monkeypatch.setattr(schedule_reminders, "dt", clock)
        monkeypatch.setattr(delivery, "dt", clock)
        monkeypatch.setattr(delivery, "_is_push_configured", lambda: True)
        monkeypatch.setattr(settings, "campus_timezone", "Europe/Istanbul")
        monkeypatch.setattr(settings, "mvp_tenant_id", _TENANT_B)
        register_tenant_listeners()

        worker_url = rls_schema.bypass.set(drivername="postgresql+asyncpg", query={})
        engine = create_async_engine(
            worker_url, poolclass=sa.pool.NullPool, hide_parameters=True
        )
        try:
            monkeypatch.setattr(
                worker,
                "async_session",
                async_sessionmaker(engine, expire_on_commit=False),
            )
            scheduler = worker.NotificationsScheduler(
                poll_seconds=1, window_minutes=10, max_backoff_seconds=1
            )
            assert await scheduler.run_once() == 2
            assert await scheduler.run_once() == 0
        finally:
            await engine.dispose()

        with admin.connect() as connection:
            rows = connection.execute(
                sa.text(
                    "SELECT id, user_id, tenant_id, dedupe_key FROM notifications WHERE user_id = ANY(:ids)"
                ),
                {"ids": users},
            ).all()
            new_rows = [row for row in rows if row.id not in stale]
            assert len(rows) == 4
            assert {(row.user_id, row.tenant_id) for row in new_rows} == {
                (users[0], _TENANT_A),
                (users[1], _TENANT_B),
            }
            assert {row.dedupe_key for row in new_rows} == {
                row.dedupe_key for row in rows if row.id in stale
            }
            events = connection.execute(
                sa.text(
                    "SELECT payload, metadata FROM stored_events WHERE event_type = 'notification.delivery_requested'"
                )
            ).all()
        assert len(events) == 2
        owners_by_notification = {str(row.id): str(row.tenant_id) for row in new_rows}
        assert {
            (event.payload["notification_ids"][0], event.metadata["tenant_id"])
            for event in events
        } == set(owners_by_notification.items())

        for tenant, expected_user in ((_TENANT_A, users[0]), (_TENANT_B, users[1])):
            with _rolled_back(rls_schema.ordinary) as connection:
                with _application_context(connection, tenant=tenant):
                    visible = (
                        connection.execute(
                            sa.text(
                                "SELECT user_id FROM notifications WHERE id = ANY(:ids)"
                            ),
                            {"ids": [row.id for row in new_rows]},
                        )
                        .scalars()
                        .all()
                    )
            assert visible == [expected_user]
    finally:
        admin.dispose()


def test_transaction_local_bypass_guc_is_cleared_by_rollback_on_same_backend(
    rls_schema: SimpleNamespace,
) -> None:
    """Rollback clears caller-set local bypass GUC on a reused backend."""
    engine = _engine(rls_schema.ordinary)
    try:
        with engine.connect() as connection:
            first_transaction = connection.begin()
            first_backend = connection.scalar(sa.text("SELECT pg_backend_pid()"))
            try:
                with _application_context(connection, tenant=_TENANT_A):
                    connection.execute(
                        sa.text("SELECT set_config('app.bypass_rls', 'on', true)")
                    )
                    assert (
                        connection.execute(
                            sa.text("SELECT current_setting('app.bypass_rls', true)")
                        ).scalar_one()
                        == "on"
                    )
                    # The ordinary role cannot turn a caller-controlled GUC into
                    # cross-tenant or NULL-tenant visibility.
                    assert _ids(connection, "news") == {1}
            finally:
                if first_transaction.is_active:
                    first_transaction.rollback()

            with connection.begin():
                second_backend, bypass_setting = connection.execute(
                    sa.text(
                        "SELECT pg_backend_pid(), "
                        "coalesce(current_setting('app.bypass_rls', true), '')"
                    )
                ).one()
                assert second_backend == first_backend
                assert bypass_setting == ""
                with _application_context(connection, tenant=_TENANT_A):
                    assert _ids(connection, "news") == {1}
    finally:
        engine.dispose()


# Private batch addition: policy OR/AND causal discriminator.
def test_permissive_true_causality_depends_on_restrictive_tenant_policy(
    rls_schema: SimpleNamespace,
) -> None:
    """Separate permissive OR behavior from messages' restrictive tenant gate.

    The current canonical baseline is the input. This does not reconstruct or
    claim the removed historical migration's exact policy catalog.
    """
    with _rolled_back(rls_schema.ordinary) as connection:
        policies = connection.execute(
            sa.text(
                "SELECT tablename, policyname, permissive, qual "
                "FROM pg_policies WHERE schemaname = current_schema() "
                "AND tablename = ANY(:tables)"
            ),
            {"tables": list(_CORE_TABLES)},
        ).all()
        tenant_policies = {
            row.tablename: row.permissive
            for row in policies
            if row.policyname == "tenant_isolation_policy"
        }
        assert set(tenant_policies) == set(_CORE_TABLES)
        assert tenant_policies["news"] == "PERMISSIVE"
        assert tenant_policies["messages"] == "RESTRICTIVE"
        assert not any(
            row.qual is not None and row.qual.strip().casefold() == "true"
            for row in policies
        )

        # The existing tenant predicate, null-row handling, and GUC control are
        # distinct from the deliberately added permissive policy below.
        with _application_context(connection, tenant=_TENANT_A):
            assert _ids(connection, "news") == {1}
        with _application_context(connection, tenant=None):
            assert _ids(connection, "news") == set()
        with _application_context(connection, tenant=_TENANT_A):
            connection.execute(
                sa.text("SELECT set_config('app.bypass_rls', 'on', true)")
            )
            assert _ids(connection, "news") == {1}

        # A permissive TRUE policy joins the permissive-policy OR set. On news,
        # the current permissive tenant policy cannot constrain that result.
        connection.exec_driver_sql(
            "CREATE POLICY aud277_true_control ON public.news "
            "AS PERMISSIVE USING (true)"
        )
        # On messages, the independent restrictive tenant policy remains an
        # AND gate. TRUE widens participant visibility within tenant A only.
        connection.exec_driver_sql(
            "CREATE POLICY aud277_true_control ON public.messages "
            "AS PERMISSIVE USING (true)"
        )

        with _application_context(connection, tenant=_TENANT_A):
            assert _ids(connection, "news") == {1, 2, 3}
            connection.execute(
                sa.text("SELECT set_config('app.current_user_id', :user, true)"),
                {"user": str(_USER_A)},
            )
            assert _ids(connection, "messages") == {11, 14}

        # _rolled_back() rolls back both CREATE POLICY mutations. An actual
        # owned-PostgreSQL run is required before treating these expectations as
        # observed behavior or using this to classify the removed history.


@pytest.mark.asyncio
@pytest.mark.parametrize("ambient", ["", str(_TENANT_B)])
@pytest.mark.parametrize("owned_target", [True, False])
async def test_mfa_reset_real_producer_uses_target_owner_under_bypass(
    rls_schema: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
    ambient: str,
    owned_target: bool,
) -> None:
    """Actual helper/trigger/outbox, with target ownership independent of ambient B."""
    from app.management import reset_mfa
    from app.services.notifications import delivery

    target_id = uuid.uuid4()
    target_tenant = _TENANT_A if owned_target else None
    admin = _engine(rls_schema.admin)
    with admin.begin() as connection:
        connection.execute(
            sa.text(
                "INSERT INTO users (id, email, hashed_password, tenant_id) VALUES (:id, :email, :credential, :tenant)"
            ),
            {
                "id": target_id,
                "email": f"{target_id}@mfa.invalid",
                "credential": "!" + uuid.uuid4().hex,
                "tenant": target_tenant,
            },
        )
        # The push keys that queue the request also open the inline send, which
        # looks for devices and records the skipped delivery.
        role = rls_schema.bypass.username
        connection.exec_driver_sql(
            f'GRANT SELECT ON public.push_subscriptions TO "{role}"'
        )
        connection.exec_driver_sql(
            f'GRANT SELECT, INSERT ON public.notification_deliveries TO "{role}"'
        )
    from app.core.db.listeners import register_tenant_listeners

    register_tenant_listeners()
    engine = create_async_engine(
        rls_schema.bypass.set(drivername="postgresql+asyncpg", query={}),
        poolclass=sa.pool.NullPool,
        hide_parameters=True,
        connect_args={"timeout": 5},
    )
    session_factory = async_sessionmaker(engine, expire_on_commit=False)
    session = session_factory()
    monkeypatch.setattr(reset_mfa, "async_session", lambda: session)
    monkeypatch.setattr(reset_mfa, "_audit_cli", lambda *_, **__: None)
    monkeypatch.setattr(delivery, "_is_push_configured", lambda: True)

    # Isolate the MFA mutation from this producer proof; never mock the notifier.
    async def reset(*_, **__):
        return SimpleNamespace(
            changed=True, session_revocations=[], totp_deleted=0, challenges_revoked=0
        )

    restored = []

    async def publish(_):
        restored.append(
            await session.scalar(
                sa.text("SELECT current_setting('app.current_tenant', true)")
            )
        )

    monkeypatch.setattr(reset_mfa.mfa, "reset_user_mfa", reset)
    monkeypatch.setattr(reset_mfa.mfa, "publish_mfa_session_revocations", publish)
    assert (
        reset_mfa.create_notifications_for_users
        is delivery.create_notifications_for_users
    )
    tenant_token = tenant_id_ctx.set(ambient)
    bypass_token = bypass_rls_ctx.set(False)
    try:
        if owned_target:
            await reset_mfa._reset_user_mfa(user_id=target_id, email=None, notify=True)
            assert restored == [ambient]
        else:
            with pytest.raises(ValueError, match="tenant"):
                await reset_mfa._reset_user_mfa(
                    user_id=target_id, email=None, notify=True
                )
            assert restored == []
        assert tenant_id_ctx.get() == ambient
        assert bypass_rls_ctx.get() is False
        with admin.connect() as connection:
            rows = connection.execute(
                sa.text("SELECT id, tenant_id FROM notifications WHERE user_id = :id"),
                {"id": target_id},
            ).all()
            if not owned_target:
                assert rows == []
            else:
                assert len(rows) == 1
                notification_id, tenant = rows[0]
                assert tenant == _TENANT_A
                metadata = connection.execute(
                    sa.text(
                        "SELECT metadata FROM stored_events WHERE CAST(payload AS jsonb) -> 'notification_ids' @> CAST(:ids AS jsonb)"
                    ),
                    {"ids": '["' + str(notification_id) + '"]'},
                ).scalar_one()
                assert metadata == {"tenant_id": str(_TENANT_A)}
                for visible_tenant, count in (
                    (_TENANT_A, 1),
                    (_TENANT_B, 0),
                    (None, 0),
                ):
                    with _rolled_back(rls_schema.ordinary) as ordinary:
                        with _application_context(ordinary, tenant=visible_tenant):
                            assert (
                                ordinary.scalar(
                                    sa.text(
                                        "SELECT count(*) FROM notifications WHERE id = :id"
                                    ),
                                    {"id": notification_id},
                                )
                                == count
                            )
    finally:
        bypass_rls_ctx.reset(bypass_token)
        tenant_id_ctx.reset(tenant_token)
        await session.close()
        await engine.dispose()
        admin.dispose()


@contextlib.asynccontextmanager
async def _language_account(rls_schema, monkeypatch, *, language):
    """An account of tenant A and sessions of the ordinary role for code of its own."""
    from app.core import database
    from app.core.config import settings
    from app.core.db.listeners import register_tenant_listeners

    register_tenant_listeners()
    account = uuid.uuid4()
    address = f"Reader-{account.hex}@language.invalid"
    admin = _engine(rls_schema.admin)
    with admin.begin() as connection:
        connection.execute(
            sa.text(
                "INSERT INTO users (id, email, hashed_password, tenant_id, "
                "notification_language) VALUES (:id, :email, 'x', :tenant, :language)"
            ),
            {
                "id": account,
                "email": address,
                "tenant": _TENANT_A,
                "language": language,
            },
        )
    engine = create_async_engine(
        rls_schema.ordinary.set(drivername="postgresql+asyncpg", query={}),
        poolclass=sa.pool.NullPool,
        hide_parameters=True,
        connect_args={"timeout": 5},
    )
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    monkeypatch.setattr(database, "async_session", sessions)
    monkeypatch.setattr(settings, "mvp_tenant_id", _TENANT_A)

    def stored() -> str | None:
        with admin.connect() as connection:
            return connection.scalar(
                sa.text("SELECT notification_language FROM users WHERE id = :id"),
                {"id": account},
            )

    try:
        yield SimpleNamespace(
            id=account, address=address, sessions=sessions, stored=stored
        )
    finally:
        await engine.dispose()
        admin.dispose()


@pytest.mark.asyncio
async def test_a_mail_job_reads_the_owners_language_without_a_request(
    rls_schema: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    """``users`` is under forced RLS, and a mail job has no request to scope it."""
    from app.services.recipient_language import account_languages
    from app.tasks import email as email_tasks

    async with _language_account(rls_schema, monkeypatch, language="en") as account:
        tenant_token = tenant_id_ctx.set("")
        try:
            async with account.sessions() as session:
                # The trap: without a tenant scope the account is not there.
                assert await account_languages(session, [account.id]) == {}
            assert await email_tasks._language_of_address(account.address.lower()) == (
                "en"
            )
            assert await email_tasks._account_owner(str(account.id)) == ("", "en")
            assert tenant_id_ctx.get() == ""
        finally:
            tenant_id_ctx.reset(tenant_token)


@pytest.mark.asyncio
async def test_a_sign_in_stores_its_language_only_inside_the_accounts_tenant(
    rls_schema: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.services.recipient_language import remember_sign_in_language

    async with _language_account(rls_schema, monkeypatch, language=None) as account:
        for tenant, expected in ((_TENANT_B, None), (_TENANT_A, "en")):
            tenant_token = tenant_id_ctx.set(str(tenant))
            try:
                async with account.sessions() as session:
                    await remember_sign_in_language(session, account.id, "en")
            finally:
                tenant_id_ctx.reset(tenant_token)
            assert account.stored() == expected


def _reset_token_privileges(connection: Connection, role: str) -> set[str]:
    """Every effective table and column privilege of ``role`` on reset links."""
    table = {
        f"table:{privilege}"
        for privilege in (
            "SELECT",
            "INSERT",
            "UPDATE",
            "DELETE",
            "TRUNCATE",
            "REFERENCES",
            "TRIGGER",
            "MAINTAIN",
        )
        if connection.scalar(
            sa.text(
                "SELECT has_table_privilege(:role, 'public.password_reset_tokens', :privilege)"
            ),
            {"role": role, "privilege": privilege},
        )
    }
    columns = connection.execute(
        sa.text(
            "SELECT attribute.attname, privilege.name FROM pg_attribute AS attribute"
            " CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'])"
            " AS privilege(name)"
            " WHERE attribute.attrelid = 'public.password_reset_tokens'::regclass"
            " AND attribute.attnum > 0 AND NOT attribute.attisdropped"
            " AND has_column_privilege(:role, attribute.attrelid, attribute.attnum,"
            " privilege.name)"
        ),
        {"role": role},
    ).all()
    return table | {f"{column}:{privilege}" for column, privilege in columns}


@contextlib.asynccontextmanager
async def _admin_cli(rls_schema, monkeypatch, *, configured=_TENANT_A):
    """Run the actual CLI coroutine against the ordinary owned PostgreSQL role."""
    from unittest.mock import AsyncMock

    from app.cli import db as cli
    from app.core.db.listeners import register_tenant_listeners

    register_tenant_listeners()
    engine = create_async_engine(
        rls_schema.ordinary.set(drivername="postgresql+asyncpg", query={}),
        poolclass=sa.pool.NullPool,
        hide_parameters=True,
        connect_args={"timeout": 5},
    )
    maker = async_sessionmaker(engine, expire_on_commit=False)
    scopes = []
    sessions = []

    def session_factory():
        assert tenant_id_ctx.get() == str(configured)
        assert bypass_rls_ctx.get() is False
        session = maker()
        sessions.append(session)

        def record(_session, _transaction, connection):
            assert tenant_id_ctx.get() == str(configured)
            assert bypass_rls_ctx.get() is False
            assert tuple(
                connection.execute(
                    sa.text(
                        "SELECT rolsuper, rolbypassrls, "
                        "pg_has_role(current_user, 'ue_rls_bypass', 'MEMBER'), "
                        "row_security_active('public.users') "
                        "FROM pg_roles WHERE rolname = current_user"
                    )
                ).one()
            ) == (False, False, False, True)
            scopes.append(
                connection.scalar(
                    sa.text("SELECT current_setting('app.current_tenant', true)")
                )
            )

        sa.event.listen(session.sync_session, "after_begin", record)
        return session

    captured = []
    monkeypatch.setattr(cli, "asyncio", SimpleNamespace(run=captured.append))
    monkeypatch.setattr(cli, "async_session", session_factory)
    monkeypatch.setattr(cli.settings, "mvp_tenant_id", configured)
    digest = uuid.uuid4().hex
    hasher = AsyncMock(return_value=digest)
    monkeypatch.setattr(cli, "get_password_hash", hasher)
    backend = AsyncMock()
    monkeypatch.setattr(
        "app.services.session_cleanup.get_session_backend",
        AsyncMock(return_value=backend),
    )

    async def run(email):
        before = (tenant_id_ctx.get(), bypass_rls_ctx.get())
        cli.create_admin(
            email=email, password=uuid.uuid4().hex, full_name="Tenant test"
        )
        assert len(captured) == 1
        try:
            await captured.pop()
        finally:
            assert (tenant_id_ctx.get(), bypass_rls_ctx.get()) == before

    try:
        yield SimpleNamespace(
            run=run,
            scopes=scopes,
            sessions=sessions,
            hasher=hasher,
            backend=backend,
            digest=digest,
        )
    finally:
        for session in sessions:
            await session.close()
        await engine.dispose()


@pytest.mark.asyncio
@pytest.mark.parametrize("ambient", ["", str(_TENANT_B)], ids=["empty", "foreign"])
async def test_create_admin_real_producer_scopes_create_and_reset(
    rls_schema, monkeypatch, ambient
):
    identifier = uuid.uuid4()
    email = f"{identifier}@admin.invalid"
    admin = _engine(rls_schema.admin)
    tenant_token = tenant_id_ctx.set(ambient)
    bypass_token = bypass_rls_ctx.set(True)
    try:
        async with _admin_cli(rls_schema, monkeypatch) as cli:
            await cli.run(email)
            with admin.begin() as connection:
                user = connection.execute(
                    sa.text(
                        "SELECT id, tenant_id, mfa_epoch, hashed_password FROM users WHERE email = :email"
                    ),
                    {"email": email},
                ).one()
                assert user.tenant_id == _TENANT_A
                active_id = uuid.uuid4()
                jti = str(uuid.uuid4())
                connection.execute(
                    sa.text(
                        "INSERT INTO active_sessions (id, user_id, jti, expires_at, signing_key) VALUES (:id, :user, :jti, :expires, :key)"
                    ),
                    {
                        "id": active_id,
                        "user": user.id,
                        "jti": jti,
                        "key": uuid.uuid4().hex,
                        "expires": dt.datetime.now(dt.UTC) + dt.timedelta(hours=1),
                    },
                )
                # An outstanding link of the reset account and of another account.
                owner_link, other_link = uuid.uuid4(), uuid.uuid4()
                for link, owner in ((owner_link, user.id), (other_link, _USER_A)):
                    connection.execute(
                        sa.text(
                            "INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at) VALUES (:id, :user, :hash, :expires)"
                        ),
                        {
                            "id": link,
                            "user": owner,
                            "hash": uuid.uuid4().hex,
                            "expires": dt.datetime.now(dt.UTC) + dt.timedelta(hours=1),
                        },
                    )
                # The least-privilege CLI role holds exactly the reset-link grant
                # the invalidation needs: no table-wide privilege, no other column.
                assert _reset_token_privileges(
                    connection, str(rls_schema.ordinary.username)
                ) == {"user_id:SELECT", "used:SELECT", "used:UPDATE"}
            assert user.hashed_password == cli.digest
            replacement = uuid.uuid4().hex
            assert replacement != user.hashed_password
            cli.hasher.return_value = replacement
            await cli.run(email)
            assert cli.scopes == [str(_TENANT_A)] * 3  # lookup, refresh, reset lookup
            cli.backend.revoke_session.assert_awaited_once()
            assert cli.backend.revoke_session.await_args.args == (jti,)
            with admin.connect() as connection:
                rows = connection.execute(
                    sa.text(
                        "SELECT id, tenant_id, mfa_epoch, hashed_password FROM users WHERE email = :email"
                    ),
                    {"email": email},
                ).all()
                assert len(rows) == 1
                assert tuple(rows[0]) == (
                    user.id,
                    _TENANT_A,
                    user.mfa_epoch + 1,
                    replacement,
                )
                assert (
                    connection.scalar(
                        sa.text(
                            "SELECT revoked_at IS NOT NULL FROM active_sessions WHERE id = :id"
                        ),
                        {"id": active_id},
                    )
                    is True
                )
                # The reset consumed only the reset account's outstanding link.
                links = dict(
                    connection.execute(
                        sa.text(
                            "SELECT id, used FROM password_reset_tokens WHERE id IN (:owner, :other)"
                        ),
                        {"owner": owner_link, "other": other_link},
                    ).all()
                )
                assert links == {owner_link: True, other_link: False}
            for tenant, count in ((_TENANT_A, 1), (_TENANT_B, 0), (None, 0)):
                with _rolled_back(rls_schema.ordinary) as connection:
                    with _application_context(connection, tenant=tenant):
                        assert (
                            connection.scalar(
                                sa.text("SELECT count(*) FROM users WHERE id = :id"),
                                {"id": user.id},
                            )
                            == count
                        )
    finally:
        bypass_rls_ctx.reset(bypass_token)
        tenant_id_ctx.reset(tenant_token)
        admin.dispose()


@pytest.mark.asyncio
@pytest.mark.parametrize("owner", [_TENANT_B, None], ids=["foreign", "null"])
async def test_create_admin_real_producer_rejects_foreign_email(
    rls_schema, monkeypatch, owner
):
    user_id, active_id = uuid.uuid4(), uuid.uuid4()
    email = f"{user_id}@admin.invalid"
    digest = uuid.uuid4().hex
    admin = _engine(rls_schema.admin)
    tenant_token = tenant_id_ctx.set(str(_TENANT_B))
    bypass_token = bypass_rls_ctx.set(True)
    try:
        with admin.begin() as connection:
            connection.execute(
                sa.text(
                    "INSERT INTO users (id, email, hashed_password, tenant_id, mfa_epoch) VALUES (:id, :email, :digest, :tenant, 3)"
                ),
                {"id": user_id, "email": email, "digest": digest, "tenant": owner},
            )
            connection.execute(
                sa.text(
                    "INSERT INTO active_sessions (id, user_id, jti, expires_at, signing_key) VALUES (:id, :user, :jti, :expires, :key)"
                ),
                {
                    "id": active_id,
                    "user": user_id,
                    "jti": str(uuid.uuid4()),
                    "key": uuid.uuid4().hex,
                    "expires": dt.datetime.now(dt.UTC) + dt.timedelta(hours=1),
                },
            )
        async with _admin_cli(rls_schema, monkeypatch) as cli:
            with pytest.raises(sa.exc.IntegrityError):
                await cli.run(email)
            assert cli.scopes == [str(_TENANT_A)]
            cli.backend.revoke_session.assert_not_awaited()
        with admin.connect() as connection:
            assert tuple(
                connection.execute(
                    sa.text(
                        "SELECT id, tenant_id, hashed_password, mfa_epoch FROM users WHERE email = :email"
                    ),
                    {"email": email},
                ).one()
            ) == (user_id, owner, digest, 3)
            assert (
                connection.scalar(
                    sa.text("SELECT revoked_at FROM active_sessions WHERE id = :id"),
                    {"id": active_id},
                )
                is None
            )
    finally:
        bypass_rls_ctx.reset(bypass_token)
        tenant_id_ctx.reset(tenant_token)
        admin.dispose()


@pytest.mark.asyncio
@pytest.mark.parametrize("state", ["missing", "inactive"])
async def test_create_admin_real_producer_requires_active_tenant(
    rls_schema, monkeypatch, state
):
    configured = uuid.uuid4()
    email = f"{configured}@admin.invalid"
    admin = _engine(rls_schema.admin)
    try:
        if state == "inactive":
            with admin.begin() as connection:
                connection.execute(
                    sa.text(
                        "INSERT INTO tenants (id, name, slug, is_active) VALUES (:id, :name, :name, false)"
                    ),
                    {"id": configured, "name": configured.hex},
                )
        async with _admin_cli(rls_schema, monkeypatch, configured=configured) as cli:
            with pytest.raises(ValueError, match="active"):
                await cli.run(email)
            cli.hasher.assert_not_awaited()
            assert cli.scopes == [str(configured)]
        with admin.connect() as connection:
            assert (
                connection.scalar(
                    sa.text("SELECT count(*) FROM users WHERE email = :email"),
                    {"email": email},
                )
                == 0
            )
    finally:
        admin.dispose()


@pytest.mark.asyncio
async def test_create_admin_real_producer_rejects_unconfigured_tenant(
    rls_schema, monkeypatch
):
    async with _admin_cli(rls_schema, monkeypatch, configured=None) as cli:
        with pytest.raises(ValueError, match="configured tenant"):
            await cli.run(f"{uuid.uuid4()}@admin.invalid")
        assert cli.sessions == []
        assert cli.scopes == []
        cli.hasher.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "ambient", ["", str(_TENANT_A), str(_TENANT_B)], ids=["empty", "a", "b"]
)
@pytest.mark.parametrize("bypass", [False, True], ids=["normal", "python-bypass"])
async def test_weekly_cleanup_preserves_rls_hidden_subscriptions(
    rls_schema, monkeypatch, ambient, bypass
):
    from app.core.db.listeners import register_tenant_listeners
    from app.management import weekly_cleanup

    admin = _engine(rls_schema.admin)
    engine = create_async_engine(
        rls_schema.ordinary.set(drivername="postgresql+asyncpg", query={}),
        poolclass=sa.pool.NullPool,
        hide_parameters=True,
        connect_args={"timeout": 5},
    )
    owners = (_TENANT_A, _TENANT_B, None)
    users = [uuid.uuid4() for _ in owners]
    subscriptions = [uuid.uuid4() for _ in owners]
    fresh = dt.datetime.now(dt.UTC)
    sql = []
    gucs = []
    register_tenant_listeners()

    @sa.event.listens_for(engine.sync_engine, "before_cursor_execute")
    def record_sql(_connection, _cursor, statement, _parameters, _context, _many):
        sql.append(statement)

    maker = async_sessionmaker(engine, expire_on_commit=False)

    def factory():
        session = maker()

        @sa.event.listens_for(session.sync_session, "after_begin")
        def record(_session, _transaction, connection):
            role = connection.execute(
                sa.text(
                    "SELECT rolsuper, rolbypassrls, pg_has_role(current_user, 'ue_rls_bypass', 'MEMBER'), row_security_active('public.users') FROM pg_roles WHERE rolname = current_user"
                )
            ).one()
            assert tuple(role) == (False, False, False, True)
            gucs.append(
                connection.scalar(
                    sa.text(
                        "SELECT coalesce(current_setting('app.current_tenant', true), '')"
                    )
                )
            )

        return session

    tenant_token = tenant_id_ctx.set(ambient)
    bypass_token = bypass_rls_ctx.set(bypass)
    try:
        with admin.begin() as connection:
            for user, subscription, owner in zip(
                users, subscriptions, owners, strict=True
            ):
                connection.execute(
                    sa.text(
                        "INSERT INTO users (id, email, hashed_password, tenant_id) VALUES (:id, :email, :digest, :owner)"
                    ),
                    {
                        "id": user,
                        "email": f"{user}@cleanup.invalid",
                        "digest": uuid.uuid4().hex,
                        "owner": owner,
                    },
                )
                connection.execute(
                    sa.text(
                        "INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, last_seen_at) VALUES (:id, :user, :endpoint, :value, :value, :fresh)"
                    ),
                    {
                        "id": subscription,
                        "user": user,
                        "endpoint": f"https://{subscription}.invalid",
                        "value": uuid.uuid4().hex,
                        "fresh": fresh,
                    },
                )
        monkeypatch.setattr(weekly_cleanup, "async_session", factory)
        async with factory() as session:
            visible = (
                (
                    await session.execute(
                        sa.text("SELECT id FROM users WHERE id = ANY(:ids)"),
                        {"ids": users},
                    )
                )
                .scalars()
                .all()
            )
            expected = (
                []
                if bypass or not ambient
                else [users[0] if ambient == str(_TENANT_A) else users[1]]
            )
            assert visible == expected
            assert await weekly_cleanup._delete_orphaned_subscriptions(session) == 0
        assert await weekly_cleanup.run_weekly_cleanup() == {
            "subscriptions_removed": 0,
            "subscriptions_orphaned": 0,
            "subscriptions_stale": 0,
        }
        assert tenant_id_ctx.get() == ambient
        assert bypass_rls_ctx.get() is bypass
        assert gucs == ["" if bypass else ambient] * 2
        assert not any("user_id not in" in statement.lower() for statement in sql)
        with admin.connect() as connection:
            rows = connection.execute(
                sa.text(
                    "SELECT id, user_id, last_seen_at FROM push_subscriptions WHERE id = ANY(:ids)"
                ),
                {"ids": subscriptions},
            ).all()
            assert {(row.id, row.user_id, row.last_seen_at) for row in rows} == set(
                zip(subscriptions, users, [fresh] * 3, strict=True)
            )
    finally:
        bypass_rls_ctx.reset(bypass_token)
        tenant_id_ctx.reset(tenant_token)
        await engine.dispose()
        admin.dispose()


@pytest.mark.asyncio
@pytest.mark.parametrize("drift", ["missing-fk", "shadow-child", "shadow-parent"])
async def test_weekly_cleanup_schema_drift_rejects_before_stale_delete(
    rls_schema, monkeypatch, drift
):
    from unittest.mock import AsyncMock

    from app.core.db.listeners import register_tenant_listeners
    from app.management import weekly_cleanup

    register_tenant_listeners()
    engine = create_async_engine(
        rls_schema.admin.set(drivername="postgresql+asyncpg", query={}),
        poolclass=sa.pool.NullPool,
        hide_parameters=True,
        connect_args={"timeout": 5},
    )
    statements = []
    committed = []
    stale = AsyncMock(side_effect=AssertionError("stale cleanup must not run"))
    monkeypatch.setattr(weekly_cleanup, "_delete_stale_subscriptions", stale)
    tenant_token = tenant_id_ctx.set(str(_TENANT_A))
    bypass_token = bypass_rls_ctx.set(False)
    try:
        async with engine.connect() as connection:
            transaction = await connection.begin()
            try:
                await connection.execute(sa.text("SET LOCAL lock_timeout = '5s'"))
                await connection.execute(sa.text("SET LOCAL statement_timeout = '10s'"))
                if drift == "missing-fk":
                    await connection.execute(
                        sa.text(
                            "ALTER TABLE public.push_subscriptions DROP CONSTRAINT fk_push_subscriptions_user_id"
                        )
                    )
                elif drift == "shadow-child":
                    await connection.execute(
                        sa.text(
                            "CREATE TEMP TABLE push_subscriptions (id uuid, user_id uuid)"
                        )
                    )
                else:
                    await connection.execute(
                        sa.text("CREATE TEMP TABLE users (id uuid)")
                    )
                # Own the DDL and guard on one connection: no second connection
                # waits on an uncommitted ACCESS EXCLUSIVE table lock.
                role = rls_schema.ordinary.username
                assert role is not None and role.startswith("tenant_reader_")
                await connection.exec_driver_sql(f'SET LOCAL ROLE "{role}"')
                actual_role = (
                    await connection.execute(
                        sa.text(
                            "SELECT rolsuper, rolbypassrls, pg_has_role(current_user, 'ue_rls_bypass', 'MEMBER'), row_security_active('public.users') FROM pg_roles WHERE rolname = current_user"
                        )
                    )
                ).one()
                assert tuple(actual_role) == (False, False, False, True)
                maker = async_sessionmaker(
                    bind=connection,
                    expire_on_commit=False,
                    join_transaction_mode="create_savepoint",
                )

                def factory():
                    session = maker()
                    sa.event.listen(
                        session.sync_session,
                        "after_commit",
                        lambda _session: committed.append(True),
                    )
                    return session

                @sa.event.listens_for(
                    connection.sync_connection, "before_cursor_execute"
                )
                def capture(
                    _connection, _cursor, statement, _parameters, _context, _many
                ):
                    statements.append(statement)

                monkeypatch.setattr(weekly_cleanup, "async_session", factory)
                with pytest.raises(RuntimeError, match="foreign key"):
                    await weekly_cleanup.run_weekly_cleanup()
                stale.assert_not_awaited()
                assert committed == []
                assert not any(
                    statement.lstrip().lower().startswith("delete")
                    for statement in statements
                )
                assert tenant_id_ctx.get() == str(_TENANT_A)
                assert bypass_rls_ctx.get() is False
            finally:
                await transaction.rollback()
            # Transactional DDL and SET ROLE must be gone before fixture reuse.
            assert (
                await connection.scalar(
                    sa.text(
                        "SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.push_subscriptions'::regclass AND conname = 'fk_push_subscriptions_user_id' AND convalidated)"
                    )
                )
                is True
            )
            assert (
                await connection.scalar(
                    sa.text(
                        "SELECT to_regclass('push_subscriptions') = to_regclass('public.push_subscriptions') AND to_regclass('users') = to_regclass('public.users')"
                    )
                )
                is True
            )
    finally:
        bypass_rls_ctx.reset(bypass_token)
        tenant_id_ctx.reset(tenant_token)
        await engine.dispose()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("operation", "parent_owner"),
    [
        (op, owner)
        for op in ("create", "move", "unchanged")
        for owner in ("a", "b", "null", "missing")
        if (op, owner) != ("unchanged", "missing")
    ],
    ids=[
        f"{op}-{owner}"
        for op in ("create", "move", "unchanged")
        for owner in ("a", "b", "null", "missing")
        if (op, owner) != ("unchanged", "missing")
    ],
)
async def test_schedule_service_parent_ownership(
    rls_schema: SimpleNamespace,
    operation: str,
    parent_owner: str,
) -> None:
    """Real service, repository, transaction listener and ordinary-role RLS."""
    from app.core.db.listeners import register_tenant_listeners
    from app.core.exceptions.domain import EntityNotFound
    from app.repositories.unit_of_work import uow_from_session
    from app.schemas.schedule import ScheduleCreate, ScheduleUpdate
    from app.services.schedule_optimizer import ScheduleOptimizerService
    from app.services.schedule_service import ScheduleService

    register_tenant_listeners()
    target, original, schedule_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    start = dt.datetime(2026, 11, 9, 9, tzinfo=dt.UTC)
    end = start + dt.timedelta(hours=1)
    admin = _engine(rls_schema.admin)
    engine = create_async_engine(
        rls_schema.ordinary.set(drivername="postgresql+asyncpg", query={}),
        poolclass=sa.pool.NullPool,
        hide_parameters=True,
        connect_args={"timeout": 5},
    )
    # Capture effects by owned groups, not a guessed generated schedule UUID.
    ownership = {
        "target": target,
        "original": original,
        "target_text": str(target),
        "original_text": str(original),
    }
    token = tenant_id_ctx.set(str(_TENANT_A))
    bypass = bypass_rls_ctx.set(False)
    try:
        with admin.begin() as connection:
            groups = [(original, _TENANT_A)]
            if parent_owner != "missing":
                groups.append(
                    (
                        target,
                        {"a": _TENANT_A, "b": _TENANT_B, "null": None}[parent_owner],
                    )
                )
            for identifier, owner in groups:
                connection.execute(
                    sa.text(
                        "INSERT INTO groups(id, name, tenant_id) VALUES (:id, :name, :owner)"
                    ),
                    {"id": identifier, "name": str(identifier), "owner": owner},
                )
            if operation != "create":
                connection.execute(
                    sa.text(
                        "INSERT INTO schedule(id, group_id, tenant_id, subject, weekday, start_time, end_time) "
                        "VALUES (:id, :group, :owner, 'original', 'monday', :start, :end)"
                    ),
                    {
                        "id": schedule_id,
                        "group": target if operation == "unchanged" else original,
                        "owner": _TENANT_A,
                        "start": start,
                        "end": end,
                    },
                )
        async with async_sessionmaker(engine, expire_on_commit=False)() as session:
            evidence = (
                await session.execute(
                    sa.text(
                        "SELECT rolsuper, rolbypassrls, pg_has_role(current_user, 'ue_rls_bypass', 'MEMBER'), "
                        "row_security_active('public.groups'), row_security_active('public.schedule'), "
                        "current_setting('app.current_tenant', true) FROM pg_roles WHERE rolname=current_user"
                    )
                )
            ).one()
            assert tuple(evidence) == (False, False, False, True, True, str(_TENANT_A))
            service = ScheduleService(
                uow_from_session(session), ScheduleOptimizerService()
            )
            data = ScheduleCreate(
                group_id=target,
                subject="changed",
                weekday="monday",
                start_time=start,
                end_time=end,
            )

            async def mutate():
                if operation == "create":
                    return await service.create_schedule(data)
                return await service.update_schedule(
                    schedule_id,
                    ScheduleUpdate(
                        subject="changed",
                        **({"group_id": target} if operation == "move" else {}),
                    ),
                )

            if parent_owner == "a":
                changed = await mutate()
                schedule_id = changed.id
                assert changed.group_id == target
                assert changed.subject == "changed"
            else:
                with pytest.raises(EntityNotFound):
                    await mutate()
                await session.rollback()
            assert tenant_id_ctx.get() == str(_TENANT_A)
            assert bypass_rls_ctx.get() is False
        with admin.connect() as connection:
            row = connection.execute(
                sa.text(
                    "SELECT group_id, tenant_id, subject FROM schedule WHERE id=:id"
                ),
                {"id": schedule_id},
            ).one_or_none()
            actual_rows = connection.execute(
                sa.text(
                    "SELECT id, group_id, tenant_id, subject FROM schedule WHERE group_id IN (:target, :original)"
                ),
                ownership,
            ).all()
            actual_events = connection.execute(
                sa.text(
                    "SELECT id, aggregate_id FROM stored_events WHERE aggregate_type = 'schedule' AND ("
                    "aggregate_id IN (SELECT id::text FROM schedule WHERE group_id IN (:target, :original)) "
                    "OR payload->>'group_id' IN (:target_text, :original_text) "
                    "OR payload->'current_state'->>'group_id' IN (:target_text, :original_text) "
                    "OR payload->'previous_state'->>'group_id' IN (:target_text, :original_text))"
                ),
                ownership,
            ).all()
            events = len(actual_events)
            if parent_owner == "a":
                assert tuple(row) == (target, _TENANT_A, "changed")
                assert len(actual_rows) == 1
                assert events == 1
                assert actual_events[0].aggregate_id == str(schedule_id)
            elif operation == "create":
                assert actual_rows == []
                assert row is None
                assert events == 0
            else:
                assert len(actual_rows) == 1
                assert actual_rows[0].id == schedule_id
                assert tuple(row) == (
                    target if operation == "unchanged" else original,
                    _TENANT_A,
                    "original",
                )
                assert events == 0
    finally:
        try:
            await engine.dispose()
            with admin.begin() as connection:
                connection.execute(
                    sa.text(
                        "DELETE FROM stored_events WHERE aggregate_type = 'schedule' AND ("
                        "aggregate_id IN (SELECT id::text FROM schedule WHERE group_id IN (:target, :original)) "
                        "OR payload->>'group_id' IN (:target_text, :original_text) "
                        "OR payload->'current_state'->>'group_id' IN (:target_text, :original_text) "
                        "OR payload->'previous_state'->>'group_id' IN (:target_text, :original_text))"
                    ),
                    ownership,
                )
                connection.execute(
                    sa.text(
                        "DELETE FROM schedule WHERE group_id IN (:target, :original)"
                    ),
                    {"target": target, "original": original},
                )
                connection.execute(
                    sa.text("DELETE FROM groups WHERE id IN (:target, :original)"),
                    {"target": target, "original": original},
                )
        finally:
            admin.dispose()
            bypass_rls_ctx.reset(bypass)
            tenant_id_ctx.reset(token)


@pytest.mark.asyncio
async def test_room_membership_callback_obeys_parent_tenant_rls(
    rls_schema: SimpleNamespace,
) -> None:
    """Real ordinary-role SQL must not authorize a hidden tenant's membership."""
    from fastapi import HTTPException

    from app.api.internal.chat import check_participant
    from app.core.db.listeners import register_tenant_listeners
    from app.models.chat import chat_participants
    from app.repositories.chat_repository import ChatRepository
    from tests.conftest import call_injected

    # A normal tenant-B DM and its two members, not a forged cross-tenant edge.
    user_b, peer_b, chat_b = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    admin = _engine(rls_schema.admin)
    engine = create_async_engine(
        rls_schema.ordinary.set(drivername="postgresql+asyncpg", query={}),
        poolclass=sa.pool.NullPool,
        hide_parameters=True,
        connect_args={"timeout": 5},
    )
    register_tenant_listeners()
    try:
        with admin.begin() as connection:
            for user_id in (user_b, peer_b):
                connection.execute(
                    sa.text(
                        "INSERT INTO users (id, email, hashed_password, tenant_id) "
                        "VALUES (:id, :email, :credential, :tenant)"
                    ),
                    {
                        "id": user_id,
                        "email": f"{user_id}@example.invalid",
                        "credential": "!" + uuid.uuid4().hex,
                        "tenant": _TENANT_B,
                    },
                )
            connection.execute(
                sa.text("INSERT INTO chats (id, tenant_id) VALUES (:id, :tenant)"),
                {"id": chat_b, "tenant": _TENANT_B},
            )
            for user_id in (user_b, peer_b):
                connection.execute(
                    sa.text(
                        "INSERT INTO chat_participants (chat_id, user_id) "
                        "VALUES (:chat, :user)"
                    ),
                    {"chat": chat_b, "user": user_id},
                )

        for tenant, expected in (
            (_TENANT_A, False),
            (_TENANT_B, True),
            (None, False),
        ):
            tenant_token = tenant_id_ctx.set(str(tenant) if tenant else "")
            bypass_token = bypass_rls_ctx.set(False)
            try:
                async with async_sessionmaker(engine)() as session:
                    flags = (
                        await session.execute(
                            sa.text(
                                "SELECT rolsuper, rolbypassrls, "
                                "pg_has_role(current_user, 'ue_rls_bypass', 'MEMBER'), "
                                "row_security_active('public.chats'), "
                                "row_security_active('public.users') "
                                "FROM pg_roles WHERE rolname = current_user"
                            )
                        )
                    ).one()
                    assert tuple(flags) == (False, False, False, True, True)
                    # Negative control: this unprotected edge really exists
                    # even when its user and chat are hidden by the policies.
                    raw_membership = await session.scalar(
                        sa.select(
                            sa.exists().where(
                                chat_participants.c.chat_id == chat_b,
                                chat_participants.c.user_id == user_b,
                            )
                        )
                    )
                    assert raw_membership is True
                    repo = ChatRepository(session)
                    assert await repo.check_participant(chat_b, user_b) is expected
                    assert await repo.check_participant(chat_b, _USER_A) is False
                    assert await repo.check_participant(_CHAT_A, _USER_A) is (
                        tenant == _TENANT_A
                    )
                    if expected:
                        response = await call_injected(
                            check_participant,
                            user_id=user_b,
                            room_id=chat_b,
                            provides={"AsyncDatabaseSession": session},
                        )
                        assert response == {"participant": True}
                    else:
                        with pytest.raises(HTTPException) as denied:
                            await call_injected(
                                check_participant,
                                user_id=user_b,
                                room_id=chat_b,
                                provides={"AsyncDatabaseSession": session},
                            )
                        assert denied.value.status_code == 403
            finally:
                bypass_rls_ctx.reset(bypass_token)
                tenant_id_ctx.reset(tenant_token)
    finally:
        await engine.dispose()
        try:
            with admin.begin() as connection:
                connection.execute(
                    sa.text("DELETE FROM chats WHERE id = :id"), {"id": chat_b}
                )
                connection.execute(
                    sa.text("DELETE FROM users WHERE id IN (:user, :peer)"),
                    {"user": user_b, "peer": peer_b},
                )
        finally:
            admin.dispose()


@pytest.mark.asyncio
async def test_schedule_query_ignores_shared_cache_across_tenant_rls(
    rls_schema: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Legacy cache entries cannot override a non-bypass PostgreSQL RLS session."""
    from app.core.db.listeners import register_tenant_listeners
    from app.cqrs.queries import GetScheduleHandler, GetScheduleQuery
    from app.deps.cache import MemoryCache, get_cache

    register_tenant_listeners()
    group_id, lesson_id = uuid.uuid4(), uuid.uuid4()
    start = dt.datetime(2026, 11, 9, 9, tzinfo=dt.UTC)
    admin = _engine(rls_schema.admin)
    engine = create_async_engine(
        rls_schema.ordinary.set(drivername="postgresql+asyncpg", query={}),
        poolclass=sa.pool.NullPool,
        hide_parameters=True,
        connect_args={"timeout": 5},
    )
    cache = MemoryCache(default_ttl=300)
    monkeypatch.setattr("app.deps.cache._cache_backend", cache)
    assert get_cache() is cache
    tenant_token = tenant_id_ctx.set(str(_TENANT_B))
    bypass_token = bypass_rls_ctx.set(False)
    try:
        with admin.begin() as connection:
            connection.execute(
                sa.text(
                    "INSERT INTO groups(id, name, tenant_id) VALUES (:id, :name, :tenant)"
                ),
                {"id": group_id, "name": str(group_id), "tenant": _TENANT_B},
            )
            connection.execute(
                sa.text(
                    "INSERT INTO schedule(id, group_id, tenant_id, subject, weekday, start_time, end_time, lesson_type) "
                    "VALUES (:id, :group, :tenant, 'private B schedule', 'monday', :start, :end, 'lecture')"
                ),
                {
                    "id": lesson_id,
                    "group": group_id,
                    "tenant": _TENANT_B,
                    "start": start,
                    "end": start + dt.timedelta(hours=1),
                },
            )
        factory = async_sessionmaker(engine, expire_on_commit=False)
        async with factory() as session:
            visible = await GetScheduleHandler(session).handle(
                GetScheduleQuery(group_id=group_id, locale="en", if_none_match=None)
            )
            assert visible.payload[0]["subject"] == "private B schedule"
            assert visible.etag is not None

        # Recreate a live legacy shared entry with foreign data and its own
        # validator. The current handler has no schedule-cache dependency.
        cache_key = f"schedule:group:{group_id}"
        stale_payload = [dict(visible.payload[0], subject="stale private B schedule")]
        entry = await cache.set(cache_key, stale_payload, ttl=300)
        assert await cache.get(cache_key) == entry
        assert entry.payload[0]["subject"] == "stale private B schedule"
        assert f'"{entry.etag}"' != visible.etag

        for tenant in (_TENANT_A, None):
            tenant_id_ctx.set(str(tenant) if tenant else "")
            async with factory() as session:
                evidence = (
                    await session.execute(
                        sa.text(
                            "SELECT rolsuper, rolbypassrls, pg_has_role(current_user, 'ue_rls_bypass', 'MEMBER'), "
                            "row_security_active('public.groups'), row_security_active('public.schedule') "
                            "FROM pg_roles WHERE rolname=current_user"
                        )
                    )
                ).one()
                assert tuple(evidence) == (False, False, False, True, True)
                assert (
                    await session.scalar(
                        sa.text("SELECT count(*) FROM schedule WHERE id=:id"),
                        {"id": lesson_id},
                    )
                ) == 0
                # Neither the live legacy entry nor either old validator can
                # bypass the current RLS.
                for validator in (None, visible.etag, f'"{entry.etag}"'):
                    assert await cache.get(cache_key) == entry
                    hidden = await GetScheduleHandler(session).handle(
                        GetScheduleQuery(
                            group_id=group_id, locale="en", if_none_match=validator
                        )
                    )
                    assert hidden.payload == []
                    assert hidden.not_modified is False
                unchanged = await GetScheduleHandler(session).handle(
                    GetScheduleQuery(
                        group_id=group_id, locale="en", if_none_match=hidden.etag
                    )
                )
                assert unchanged.not_modified is True
                assert unchanged.payload is None
        tenant_id_ctx.set(str(_TENANT_B))
        async with factory() as session:
            restored = await GetScheduleHandler(session).handle(
                GetScheduleQuery(group_id=group_id, locale="en", if_none_match=None)
            )
            assert restored.payload[0]["subject"] == "private B schedule"
    finally:
        try:
            await engine.dispose()
            with admin.begin() as connection:
                connection.execute(
                    sa.text("DELETE FROM schedule WHERE id=:id"), {"id": lesson_id}
                )
                connection.execute(
                    sa.text("DELETE FROM groups WHERE id=:id"), {"id": group_id}
                )
        finally:
            admin.dispose()
            bypass_rls_ctx.reset(bypass_token)
            tenant_id_ctx.reset(tenant_token)


@pytest.mark.asyncio
async def test_notification_cleanup_preserves_claims_under_active_rls(
    rls_schema: SimpleNamespace,
) -> None:
    """Hidden parents cannot establish orphanhood for the global claim ledger."""
    from app.core.db.listeners import register_tenant_listeners
    from app.services.notifications.cleanup import cleanup_stale_notifications

    register_tenant_listeners()
    now = dt.datetime.now(dt.UTC).replace(day=15, hour=12)
    old = now - dt.timedelta(days=2)
    parent_ids = [uuid.uuid4(), uuid.uuid4()]
    claim_ids = [uuid.uuid4() for _ in range(4)]
    admin = _engine(rls_schema.admin)
    try:
        with admin.begin() as connection:
            # This owned fixture's ordinary role owns notifications under FORCE RLS.
            role = rls_schema.ordinary.username
            connection.exec_driver_sql(
                f'GRANT SELECT, DELETE ON public.notification_deliveries, public.notification_delivery_once TO "{role}"'
            )
            for parent, tenant in zip(parent_ids, (_TENANT_A, _TENANT_B), strict=True):
                connection.execute(
                    sa.text(
                        "INSERT INTO notifications "
                        "(id, user_id, title, created_at, tenant_id) "
                        "VALUES (:id, :user, 'retention proof', :created, :tenant)"
                    ),
                    {
                        "id": parent,
                        "user": _USER_A,
                        "created": old,
                        "tenant": tenant,
                    },
                )
            for index, claim in enumerate(claim_ids):
                connection.execute(
                    sa.text(
                        "INSERT INTO notification_delivery_once "
                        "(id, notification_id, channel, created_at) "
                        "VALUES (:id, :notification, 'webpush', :created)"
                    ),
                    {
                        "id": claim,
                        "notification": (
                            parent_ids[index] if index < 2 else uuid.uuid4()
                        ),
                        "created": now if index == 3 else old,
                    },
                )

        for tenant in (_TENANT_A, _TENANT_B, None):
            engine = create_async_engine(
                rls_schema.ordinary.set(drivername="postgresql+asyncpg", query={}),
                poolclass=sa.pool.NullPool,
                hide_parameters=True,
            )
            tenant_token = tenant_id_ctx.set(str(tenant) if tenant else "")
            bypass_token = bypass_rls_ctx.set(False)
            try:
                async with async_sessionmaker(engine)() as session:
                    assert tuple(
                        (
                            await session.execute(
                                sa.text(
                                    "SELECT rolsuper, rolbypassrls, "
                                    "pg_has_role(current_user, 'ue_rls_bypass', 'MEMBER') "
                                    "FROM pg_roles WHERE rolname = current_user"
                                )
                            )
                        ).one()
                    ) == (False, False, False)
                    assert (
                        await session.scalar(
                            sa.text("SELECT row_security_active('notifications')")
                        )
                        is True
                    )
                    visible = set(
                        (
                            await session.scalars(
                                sa.text(
                                    "SELECT id FROM notifications WHERE id = ANY(:ids)"
                                ),
                                {"ids": parent_ids},
                            )
                        ).all()
                    )
                    if tenant == _TENANT_A:
                        expected = {parent_ids[0]}
                    elif tenant == _TENANT_B:
                        expected = {parent_ids[1]}
                    else:
                        expected = set()
                    assert visible == expected
                    assert await cleanup_stale_notifications(
                        db=session, retention_days=1, now=now
                    ) == (0, 0)
                    retained = set(
                        (
                            await session.scalars(
                                sa.text(
                                    "SELECT id FROM notification_delivery_once WHERE id = ANY(:ids)"
                                ),
                                {"ids": claim_ids},
                            )
                        ).all()
                    )
                    assert retained == set(claim_ids)
            finally:
                bypass_rls_ctx.reset(bypass_token)
                tenant_id_ctx.reset(tenant_token)
                await engine.dispose()

        # Positive reclamation control uses the owned fixture administrator,
        # never grants bypass to the runtime role or changes production policy.
        engine = create_async_engine(
            rls_schema.admin.set(drivername="postgresql+asyncpg", query={}),
            poolclass=sa.pool.NullPool,
            hide_parameters=True,
        )
        try:
            async with async_sessionmaker(engine)() as session:
                assert (
                    await session.scalar(
                        sa.text("SELECT row_security_active('notifications')")
                    )
                    is False
                )
                await cleanup_stale_notifications(db=session, retention_days=1, now=now)
                retained = set(
                    (
                        await session.scalars(
                            sa.text(
                                "SELECT id FROM notification_delivery_once WHERE id = ANY(:ids)"
                            ),
                            {"ids": claim_ids},
                        )
                    ).all()
                )
                assert retained == {claim_ids[0], claim_ids[1], claim_ids[3]}
        finally:
            await engine.dispose()
    finally:
        with admin.begin() as connection:
            connection.execute(
                sa.text("DELETE FROM notification_delivery_once WHERE id = ANY(:ids)"),
                {"ids": claim_ids},
            )
            connection.execute(
                sa.text("DELETE FROM notifications WHERE id = ANY(:ids)"),
                {"ids": parent_ids},
            )
        admin.dispose()


@pytest.mark.asyncio
async def test_event_image_cleanup_retains_rls_hidden_legacy_reference(
    rls_schema: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """A tenant-filtered absence cannot authorize deletion of shared artwork."""
    from unittest.mock import AsyncMock

    from app.core.db.listeners import register_tenant_listeners
    from app.management import reclaim_event_images
    from app.services import content_media, event_image_cleanup
    from app.services.event_image_cleanup import cleanup_orphan_event_images
    from app.services.storage import S3Storage, StoredObject

    owner_id, reference_id = uuid.uuid4(), uuid.uuid4()
    key = f"tmp/event_images/event_{owner_id}_{'a' * 32}.png"
    url = f"https://cdn.example.test/media/{key}"
    client = AsyncMock()
    storage = S3Storage(
        bucket="media", base_url="https://cdn.example.test/media", client=client
    )
    monkeypatch.setattr(content_media, "_get_storage_backend", lambda: storage)
    reaped: list[str] = []

    class _Stored:
        async def list_objects(
            self, prefix: str, *, limit: int, start_after: str | None = None
        ) -> list[StoredObject]:
            if limit <= 0:
                return []
            item = StoredObject(key, dt.datetime.now(dt.UTC) - dt.timedelta(days=2))
            return [
                obj
                for obj in [item]
                if obj.key.startswith(prefix)
                and (start_after is None or obj.key > start_after)
            ][:limit]

        async def delete_file(self, file_url: str) -> None:
            reaped.append(file_url)

    admin = _engine(rls_schema.admin)
    register_tenant_listeners()
    engine = create_async_engine(
        rls_schema.ordinary.set(drivername="postgresql+asyncpg", query={}),
        poolclass=sa.pool.NullPool,
        hide_parameters=True,
        connect_args={"timeout": 5},
    )
    admin_engine = create_async_engine(
        rls_schema.admin.set(drivername="postgresql+asyncpg", query={}),
        poolclass=sa.pool.NullPool,
        hide_parameters=True,
        connect_args={"timeout": 5},
    )
    # The daily job reads every table, as the runtime roles may in production.
    reader = f'pg_read_all_data FROM "{rls_schema.ordinary.username}"'
    try:
        with admin.begin() as connection:
            connection.exec_driver_sql(
                f'GRANT pg_read_all_data TO "{rls_schema.ordinary.username}" '
                "WITH INHERIT TRUE"
            )
            # Model the committed owner replacement and a supported legacy alias.
            for event_id, tenant, image in (
                (owner_id, _TENANT_A, None),
                (reference_id, _TENANT_B, url),
            ):
                connection.execute(
                    sa.text(
                        "INSERT INTO events "
                        "(id, title, starts_at, ends_at, tenant_id, image_url) "
                        "VALUES (:id, 'legacy shared artwork', now(), "
                        "now() + interval '1 hour', :tenant, :image)"
                    ),
                    {"id": event_id, "tenant": tenant, "image": image},
                )
        for tenant, visible in (
            (_TENANT_A, {owner_id}),
            (_TENANT_B, {reference_id}),
            (None, set()),
        ):
            tenant_token = tenant_id_ctx.set(str(tenant) if tenant else "")
            bypass_token = bypass_rls_ctx.set(False)
            try:
                async with async_sessionmaker(engine)() as session:
                    role = (
                        await session.execute(
                            sa.text(
                                "SELECT rolsuper, rolbypassrls, "
                                "pg_has_role(current_user, 'ue_rls_bypass', 'MEMBER') "
                                "FROM pg_roles WHERE rolname = current_user"
                            )
                        )
                    ).one()
                    assert tuple(role) == (False, False, False)
                    assert (
                        await session.scalar(
                            sa.text("SELECT row_security_active('events')")
                        )
                        is True
                    )
                    assert (
                        set(
                            (
                                await session.execute(
                                    sa.text(
                                        "SELECT id FROM events WHERE id IN (:a, :b)"
                                    ),
                                    {"a": owner_id, "b": reference_id},
                                )
                            ).scalars()
                        )
                        == visible
                    )
                    removed = await content_media.delete_unreferenced_owned_event_image(
                        url, event_id=owner_id, db_session=session
                    )
                    assert removed is False
                    client.delete_object.assert_not_awaited()
                    # The daily job must not read the hidden row as "unused".
                    assert (
                        await cleanup_orphan_event_images(db=session, backend=_Stored())
                        == 0
                    )
                    assert reaped == []
            finally:
                bypass_rls_ctx.reset(bypass_token)
                tenant_id_ctx.reset(tenant_token)

        # Owned admin is a positive control, never a production role escalation.
        async with async_sessionmaker(admin_engine)() as session:
            assert (
                await session.scalar(sa.text("SELECT row_security_active('events')"))
                is False
            )
            assert not await content_media.delete_unreferenced_owned_event_image(
                url, event_id=owner_id, db_session=session
            )
            client.delete_object.assert_not_awaited()
            assert await cleanup_orphan_event_images(db=session, backend=_Stored()) == 0
            assert reaped == []
        with admin.begin() as connection:
            connection.execute(
                sa.text("DELETE FROM events WHERE id = :id"), {"id": reference_id}
            )
        tenant_token = tenant_id_ctx.set(str(_TENANT_A))
        bypass_token = bypass_rls_ctx.set(False)
        try:
            async with async_sessionmaker(engine)() as session:
                # Even a genuine orphan is deferred under active RLS.
                assert not await content_media.delete_unreferenced_owned_event_image(
                    url, event_id=owner_id, db_session=session
                )
                client.delete_object.assert_not_awaited()
        finally:
            bypass_rls_ctx.reset(bypass_token)
            tenant_id_ctx.reset(tenant_token)
        async with async_sessionmaker(admin_engine)() as session:
            assert await content_media.delete_unreferenced_owned_event_image(
                url, event_id=owner_id, db_session=session
            )
        client.delete_object.assert_awaited_once_with(Bucket="media", Key=key)
        async with async_sessionmaker(admin_engine)() as session:
            assert await cleanup_orphan_event_images(db=session, backend=_Stored()) == 1
        assert reaped == [key]

        # The operator command: two tenants, one hidden reference, one orphan.
        used = f"tmp/event_images/event_{reference_id}_{'b' * 32}.png"
        orphan = f"tmp/event_images/event_{owner_id}_{'c' * 32}.png"
        in_news = f"tmp/event_images/event_{reference_id}_{'d' * 32}.png"
        stored = {used, in_news, orphan}

        class _Uploads:
            async def list_objects(
                self, prefix: str, *, limit: int, start_after: str | None = None
            ) -> list[StoredObject]:
                if limit <= 0:
                    return []
                old = dt.datetime.now(dt.UTC) - dt.timedelta(days=2)
                return [
                    StoredObject(name, old, 1)
                    for name in sorted(stored)
                    if start_after is None or name > start_after
                ][:limit]

            async def delete_file(self, file_url: str) -> None:
                stored.remove(file_url)

            async def exists(self, file_url: str) -> bool:
                return file_url in stored

        # A text or JSON column that only a migration knows must not be missed.
        with admin.connect() as connection:
            in_database = set(
                connection.scalars(
                    sa.text(
                        "SELECT c.relname || '.' || a.attname FROM pg_attribute a "
                        "JOIN pg_class c ON c.oid = a.attrelid "
                        "JOIN pg_type t ON t.oid = a.atttypid "
                        "WHERE c.relnamespace = 'public'::regnamespace "
                        "AND c.relkind IN ('r', 'p') AND NOT c.relispartition "
                        "AND a.attnum > 0 AND NOT a.attisdropped "
                        "AND (t.typname IN ('text', 'json', 'jsonb', '_text', "
                        "'_varchar') OR (t.typname IN ('varchar', 'bpchar') "
                        "AND (a.atttypmod < 0 OR a.atttypmod - 4 >= 79)))"
                    )
                )
            )
        searched = {
            f"{table.name}.{column.name}"
            for table, columns in event_image_cleanup._reference_tables("postgresql")
            for column in columns
        }
        assert in_database - searched - event_image_cleanup._NOT_SEARCHED == set()

        with admin.begin() as connection:
            connection.execute(
                sa.text(
                    "INSERT INTO events "
                    "(id, title, starts_at, ends_at, tenant_id, image_url) "
                    "VALUES (:id, 'second tenant artwork', now(), "
                    "now() + interval '1 hour', :tenant, :image)"
                ),
                {"id": reference_id, "tenant": _TENANT_B, "image": used},
            )
            connection.execute(
                sa.text(
                    "INSERT INTO news (id, title, content, tenant_id) "
                    "VALUES (:id, 'second tenant story', :content, :tenant)"
                ),
                {
                    "id": reference_id,
                    "content": f'<img src="/static/{in_news}">',
                    "tenant": _TENANT_B,
                },
            )
        parse = reclaim_event_images._build_parser().parse_args
        async with async_sessionmaker(admin_engine)() as session:
            assert (
                await reclaim_event_images.run(
                    parse([]), session, _Uploads(), now=dt.datetime.now(dt.UTC)
                )
                == 0
            )
        code = capsys.readouterr().out.split("--delete --confirm ")[1].split()[0]
        arguments = parse(["--delete", "--confirm", code])
        for tenant in (_TENANT_A, _TENANT_B, None):
            tenant_token = tenant_id_ctx.set(str(tenant) if tenant else "")
            try:
                async with async_sessionmaker(engine)() as session:
                    assert (
                        await reclaim_event_images.run(
                            arguments,
                            session,
                            _Uploads(),
                            now=dt.datetime.now(dt.UTC),
                        )
                        == 2
                    )
            finally:
                tenant_id_ctx.reset(tenant_token)
            assert stored == {used, in_news, orphan}
        async with async_sessionmaker(admin_engine)() as session:
            assert (
                await reclaim_event_images.run(
                    arguments, session, _Uploads(), now=dt.datetime.now(dt.UTC)
                )
                == 0
            )
            actions = (
                await session.scalars(
                    sa.text(
                        "SELECT action FROM data_access_logs "
                        "WHERE resource_type = 'event_image_storage' "
                        "ORDER BY created_at, id"
                    )
                )
            ).all()
        assert stored == {used, in_news}
        assert list(actions) == ["reclaim_started", "reclaim_finished"]
    finally:
        await engine.dispose()
        await admin_engine.dispose()
        with admin.begin() as connection:
            connection.exec_driver_sql(f"REVOKE {reader}")
            connection.execute(
                sa.text("DELETE FROM events WHERE id IN (:a, :b)"),
                {"a": owner_id, "b": reference_id},
            )
        admin.dispose()
