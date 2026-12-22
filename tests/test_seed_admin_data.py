import pytest
from sqlalchemy import select

import app.models as models
from scripts.seed_admin_data import AUDIT_ACTIONS, seed_audit_logs
from tests.helpers.synthetic_credentials import make_test_marker

pytestmark = pytest.mark.asyncio(loop_scope="session")


async def test_seed_audit_logs_is_idempotent(db_session, user_factory, monkeypatch):
    monkeypatch.setenv("AUDIT_LOG_SECRET", "test-audit-signing-key")
    admin = await user_factory(role="admin")
    other = await user_factory(role="student")

    async def demo_seed_logs():
        result = await db_session.scalars(select(models.DataAccessLog))
        return [
            row
            for row in result.all()
            if row.context and row.context.get("demo_seed") is True
        ]

    await seed_audit_logs(db_session, admin, [other])
    first_run_logs = await demo_seed_logs()
    assert len(first_run_logs) == len(AUDIT_ACTIONS)
    await db_session.commit()

    await seed_audit_logs(db_session, admin, [other])
    second_run_logs = await demo_seed_logs()

    assert len(second_run_logs) == len(first_run_logs)


async def test_admin_seed_fails_closed_before_database_initialization_without_password(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    from scripts import seed_admin_data

    monkeypatch.setattr(
        seed_admin_data,
        "require_owned_live_stand_target",
        lambda: "ue-live-testproject",
    )

    def database_must_not_start() -> None:
        pytest.fail(
            "admin seeding must reject a missing password before database initialization"
        )

    monkeypatch.setattr(seed_admin_data, "init_database", database_must_not_start)
    monkeypatch.delenv("TEST_PASSWORD", raising=False)
    try:
        with pytest.raises(RuntimeError, match="TEST_PASSWORD"):
            await seed_admin_data.main()
    finally:
        capsys.readouterr()

    monkeypatch.setenv("TEST_PASSWORD", " \t ")
    try:
        with pytest.raises(RuntimeError, match="TEST_PASSWORD"):
            await seed_admin_data.main()
    finally:
        capsys.readouterr()


@pytest.mark.parametrize("seed_target", ("ue-live-0123456789abcdef", "ci-admin-smoke"))
async def test_admin_seed_passes_only_the_transient_password_for_every_target(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    seed_target: str,
) -> None:
    import secrets

    from scripts import seed_admin_data

    monkeypatch.setattr(
        seed_admin_data,
        "require_owned_live_stand_target",
        lambda: seed_target,
    )

    runtime_password = secrets.token_urlsafe(32)
    monkeypatch.setenv("TEST_PASSWORD", runtime_password)
    from scripts.seed_identity import owned_seed_tenant_id

    monkeypatch.setattr(
        seed_admin_data.settings, "mvp_tenant_id", owned_seed_tenant_id(seed_target)
    )

    def no_op_init_database() -> None:
        return None

    class FakeSession:
        async def scalar(self, statement):
            return None

        def add(self, tenant) -> None:
            from app.core.tenant import get_current_tenant

            assert str(tenant.id) == get_current_tenant()
            assert tenant.slug == seed_target

        async def flush(self) -> None:
            return None

        async def __aenter__(self) -> FakeSession:
            return self

        async def __aexit__(self, exc_type, exc, traceback) -> bool:
            return False

        async def commit(self) -> None:
            return None

        async def rollback(self) -> None:
            return None

    observed_passwords: list[str] = []

    async def capture_admin_password(db, *, admin_password: str):
        observed_passwords.append(admin_password)
        return object()

    async def no_op_seed(db, *args):
        return []

    async def no_op_notification_fixture(db):
        return None

    monkeypatch.setattr(seed_admin_data, "init_database", no_op_init_database)
    monkeypatch.setattr(seed_admin_data, "async_session", FakeSession)
    monkeypatch.setattr(seed_admin_data, "find_or_create_admin", capture_admin_password)
    monkeypatch.setattr(seed_admin_data, "seed_extra_groups", no_op_seed)
    monkeypatch.setattr(seed_admin_data, "seed_extra_users", no_op_seed)
    monkeypatch.setattr(
        seed_admin_data,
        "seed_live_notification_delivery_fixture",
        no_op_notification_fixture,
    )
    monkeypatch.setattr(
        seed_admin_data,
        "seed_live_notification_queue_fixture",
        no_op_notification_fixture,
    )
    monkeypatch.setattr(seed_admin_data, "seed_audit_logs", no_op_seed)
    monkeypatch.setattr(seed_admin_data, "seed_dead_letter_jobs", no_op_seed)

    try:
        await seed_admin_data.main()
    finally:
        output = capsys.readouterr()

    if len(observed_passwords) != 1 or not secrets.compare_digest(
        observed_passwords[0], runtime_password
    ):
        pytest.fail(
            "admin seeder did not pass the transient password to the admin creator"
        )

    if runtime_password in output.out or runtime_password in output.err:
        pytest.fail("admin seeder wrote the transient password to captured output")


@pytest.mark.parametrize(
    ("seed_target", "should_prepare"),
    (
        ("ue-live-0123456789abcdef", True),
        ("ci-admin-smoke", False),
    ),
)
async def test_notification_fixture_runs_for_a_full_owned_stand(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    seed_target: str,
    should_prepare: bool,
) -> None:
    from scripts import seed_admin_data

    monkeypatch.setattr(
        seed_admin_data,
        "require_owned_live_stand_target",
        lambda: seed_target,
    )
    monkeypatch.setenv("TEST_PASSWORD", "Live-Seed-Test-Password9!")
    from scripts.seed_identity import owned_seed_tenant_id

    monkeypatch.setattr(
        seed_admin_data.settings, "mvp_tenant_id", owned_seed_tenant_id(seed_target)
    )
    prepared: list[str] = []

    class FakeSession:
        async def scalar(self, statement):
            return None

        def add(self, tenant) -> None:
            from app.core.tenant import get_current_tenant

            assert str(tenant.id) == get_current_tenant()
            assert tenant.slug == seed_target

        async def flush(self) -> None:
            return None

        async def __aenter__(self) -> FakeSession:
            return self

        async def __aexit__(self, exc_type, exc, traceback) -> bool:
            return False

        async def commit(self) -> None:
            return None

        async def rollback(self) -> None:
            return None

    def no_op_init_database() -> None:
        return None

    async def no_op_seed(db, *args):
        return []

    async def no_op_admin(db, **kwargs):
        return object()

    async def record_fixture_call(db):
        prepared.append("delivery")

    async def record_queue_fixture_call(db):
        prepared.append("queue")

    monkeypatch.setattr(seed_admin_data, "init_database", no_op_init_database)
    monkeypatch.setattr(seed_admin_data, "async_session", FakeSession)
    monkeypatch.setattr(seed_admin_data, "find_or_create_admin", no_op_admin)
    monkeypatch.setattr(seed_admin_data, "seed_extra_groups", no_op_seed)
    monkeypatch.setattr(seed_admin_data, "seed_extra_users", no_op_seed)
    monkeypatch.setattr(seed_admin_data, "seed_audit_logs", no_op_seed)
    monkeypatch.setattr(seed_admin_data, "seed_dead_letter_jobs", no_op_seed)
    monkeypatch.setattr(
        seed_admin_data,
        "seed_live_notification_delivery_fixture",
        record_fixture_call,
    )
    monkeypatch.setattr(
        seed_admin_data,
        "seed_live_notification_queue_fixture",
        record_queue_fixture_call,
    )

    try:
        await seed_admin_data.main()
    finally:
        output = capsys.readouterr()

    assert prepared == (["delivery", "queue"] if should_prepare else ["queue"])
    assert "Live-Seed-Test-Password9!" not in output.out
    assert "Live-Seed-Test-Password9!" not in output.err


async def test_notification_fixture_reseed_is_idempotent_after_admin_preseed(
    db_session, user_factory
) -> None:
    from scripts import seed_admin_data

    assert set(seed_admin_data.LIVE_NOTIFICATION_DELIVERY_TOPICS).isdisjoint(
        {"news.published", "events.published", "schedule.changed", "system.release"}
    )
    role_by_email = {
        email: role
        for email, _password, _name, role, _telegram, _institute, _course, _group in (
            seed_admin_data.EXTRA_USERS
        )
    }
    roster_users = {}
    for email in seed_admin_data.LIVE_NOTIFICATION_DELIVERY_ROSTER_EMAILS:
        role = role_by_email.get(email, "student")
        if email == seed_admin_data.ADMIN_EMAIL:
            role = "admin"
        roster_users[email] = await user_factory(email=email, role=role)

    assert roster_users[seed_admin_data.ADMIN_EMAIL].role == models.UserRole.ADMIN
    unknown_account = await user_factory(
        email="unlisted.acceptance@university.dev",
        role="student",
    )
    preserved_user = roster_users["test@university.dev"]
    custom_topics = ["news.published", "chat.message.created"]
    preexisting_preference = models.UserPushTopic(
        user_id=preserved_user.id,
        topics=custom_topics.copy(),
    )
    db_session.add(preexisting_preference)
    await db_session.flush()
    original_updated_at = preexisting_preference.updated_at

    group = await seed_admin_data.seed_live_notification_delivery_fixture(db_session)
    await db_session.flush()

    assert group.name == seed_admin_data.LIVE_NOTIFICATION_DELIVERY_GROUP_NAME
    assert group.course is None
    assert group.faculty is None
    assert (
        await db_session.scalar(
            select(models.User.id).where(models.User.group_id == group.id)
        )
        is None
    )
    assert (
        await db_session.scalar(
            select(models.Schedule.id).where(models.Schedule.group_id == group.id)
        )
        is None
    )

    first_preference_state = {}
    for email, seeded_user in roster_users.items():
        preference = await db_session.get(models.UserPushTopic, seeded_user.id)
        assert preference is not None
        if email == "test@university.dev":
            assert preference.topics == custom_topics
            assert preference.updated_at == original_updated_at
        else:
            assert preference.topics == ["chat.message.created"]
        await db_session.refresh(preference)
        first_preference_state[seeded_user.id] = (
            list(preference.topics),
            preference.updated_at,
        )

    assert await db_session.get(models.UserPushTopic, unknown_account.id) is None

    repeated_group = await seed_admin_data.seed_live_notification_delivery_fixture(
        db_session
    )
    await db_session.flush()
    assert repeated_group.id == group.id
    for email, seeded_user in roster_users.items():
        preference = await db_session.get(models.UserPushTopic, seeded_user.id)
        assert preference is not None
        await db_session.refresh(preference)
        expected_topics = (
            custom_topics
            if email == "test@university.dev"
            else ["chat.message.created"]
        )
        assert preference.topics == expected_topics
        assert preference.topics == first_preference_state[seeded_user.id][0]
        assert preference.updated_at == first_preference_state[seeded_user.id][1]
    assert await db_session.get(models.UserPushTopic, unknown_account.id) is None


async def test_notification_fixture_refuses_a_nonempty_dedicated_group(
    db_session, user_factory
) -> None:
    from scripts import seed_admin_data

    group = models.Group(name=seed_admin_data.LIVE_NOTIFICATION_DELIVERY_GROUP_NAME)
    db_session.add(group)
    await db_session.flush()
    member = await user_factory(role="student", group_id=group.id)

    with pytest.raises(RuntimeError, match="must be empty"):
        await seed_admin_data.seed_live_notification_delivery_fixture(db_session)

    assert member.group_id == group.id
    assert (
        await db_session.scalar(
            select(models.UserPushTopic.user_id).where(
                models.UserPushTopic.user_id == member.id
            )
        )
        is None
    )


async def test_reseeding_existing_admin_rejects_a_different_password_without_rekeying(
    db_session, user_factory, capsys: pytest.CaptureFixture[str]
) -> None:
    import secrets

    from app.auth.security import verify_password_sync
    from scripts import seed_admin_data

    previous_password = secrets.token_urlsafe(32) + "!Aa0"
    current_password = secrets.token_urlsafe(32) + "!Bb1"
    previous_hash = seed_admin_data.get_password_hash_sync(previous_password)
    existing = await user_factory(
        email=seed_admin_data.ADMIN_EMAIL,
        role="admin",
        hashed_password=previous_hash,
    )

    with pytest.raises(RuntimeError, match="recreate the owned stand"):
        await seed_admin_data.find_or_create_admin(
            db_session, admin_password=current_password
        )
    await db_session.commit()
    await db_session.refresh(existing)
    output = capsys.readouterr()

    if existing.hashed_password != previous_hash:
        pytest.fail("a mismatched seed password must never rewrite the admin hash")
    if not verify_password_sync(previous_password, existing.hashed_password):
        pytest.fail("the existing admin password must keep working after the refusal")
    if current_password in output.out or current_password in output.err:
        pytest.fail("the refused seed password must not reach captured output")


async def test_reseeding_existing_admin_with_the_matching_password_keeps_the_hash(
    db_session, user_factory, capsys: pytest.CaptureFixture[str]
) -> None:
    import secrets

    from scripts import seed_admin_data

    password = secrets.token_urlsafe(32) + "!Aa0"
    existing_hash = seed_admin_data.get_password_hash_sync(password)
    existing = await user_factory(
        email=seed_admin_data.ADMIN_EMAIL,
        role="admin",
        hashed_password=existing_hash,
    )
    profile = await db_session.scalar(
        select(models.UserProfile).where(models.UserProfile.user_id == existing.id)
    )
    assert profile is not None
    await db_session.delete(profile)
    await db_session.flush()

    result = await seed_admin_data.find_or_create_admin(
        db_session, admin_password=password
    )
    await db_session.commit()
    await db_session.refresh(existing)
    output = capsys.readouterr()

    if result.id != existing.id:
        pytest.fail("admin reseeding must leave the matching account in place")
    if existing.hashed_password != existing_hash:
        pytest.fail("admin reseeding must preserve an existing password hash")
    if password in output.out or password in output.err:
        pytest.fail("admin reseeding must not log the admin password")
    restored_profile = await db_session.scalar(
        select(models.UserProfile).where(models.UserProfile.user_id == existing.id)
    )
    assert restored_profile is not None
    assert restored_profile.full_name == "Платформенный администратор"


async def test_reseeding_existing_extra_user_repairs_missing_demo_relations(
    db_session, user_factory, capsys: pytest.CaptureFixture[str]
) -> None:
    from scripts import seed_admin_data

    email, _password, full_name, role, telegram, institute, course, group_name = (
        seed_admin_data.EXTRA_USERS[0]
    )
    groups = await seed_admin_data.seed_extra_groups(db_session)
    stored_hash_marker = make_test_marker(length=9)
    existing = await user_factory(
        email=email,
        role=role,
        hashed_password=stored_hash_marker,
    )
    profile = await db_session.scalar(
        select(models.UserProfile).where(models.UserProfile.user_id == existing.id)
    )
    assert profile is not None
    await db_session.delete(profile)
    education_path = await db_session.scalar(
        select(models.EducationPath).where(models.EducationPath.user_id == existing.id)
    )
    if education_path is not None:
        await db_session.delete(education_path)
    await db_session.flush()

    users = await seed_admin_data.seed_extra_users(db_session, groups)
    await db_session.flush()
    restored_profile = await db_session.scalar(
        select(models.UserProfile).where(models.UserProfile.user_id == existing.id)
    )
    education_path = await db_session.scalar(
        select(models.EducationPath).where(models.EducationPath.user_id == existing.id)
    )
    output = capsys.readouterr()

    assert any(user.id == existing.id for user in users)
    assert existing.hashed_password == stored_hash_marker
    assert existing.role == role
    assert existing.group_id == groups[group_name].id
    assert restored_profile is not None
    assert restored_profile.full_name == full_name
    assert restored_profile.telegram == telegram
    assert education_path is not None
    assert education_path.institute == institute
    assert education_path.course == course
    assert email not in output.err


async def test_reseeding_extra_user_rejects_role_collision_before_mutating_account(
    db_session, user_factory
) -> None:
    from scripts import seed_admin_data

    email, _password, _name, _expected_role, _telegram, _institute, _course, _group = (
        seed_admin_data.EXTRA_USERS[0]
    )
    groups = await seed_admin_data.seed_extra_groups(db_session)
    stored_hash_marker = make_test_marker(length=14)
    existing = await user_factory(
        email=email,
        role=models.UserRole.TEACHER,
        group_id=None,
        hashed_password=stored_hash_marker,
        full_name="Existing account name",
    )
    original_hash = existing.hashed_password

    with pytest.raises(ValueError, match="role"):
        await seed_admin_data.seed_extra_users(db_session, groups)

    await db_session.refresh(existing)
    profile = await db_session.scalar(
        select(models.UserProfile).where(models.UserProfile.user_id == existing.id)
    )
    education_path = await db_session.scalar(
        select(models.EducationPath).where(models.EducationPath.user_id == existing.id)
    )

    assert existing.role == models.UserRole.TEACHER
    assert existing.group_id is None
    assert existing.hashed_password == original_hash
    assert profile is not None
    assert profile.full_name == "Existing account name"
    assert education_path is None


async def test_reseeding_existing_extra_user_preserves_existing_custom_data(
    db_session, user_factory, capsys: pytest.CaptureFixture[str]
) -> None:
    from scripts import seed_admin_data

    email, _password, _full_name, role, _telegram, _institute, _course, _group_name = (
        seed_admin_data.EXTRA_USERS[0]
    )
    groups = await seed_admin_data.seed_extra_groups(db_session)
    existing = await user_factory(
        email=email,
        role=role,
        hashed_password="kept-hash",
    )
    existing.group_id = groups["ЭК-401"].id

    profile = await db_session.scalar(
        select(models.UserProfile).where(models.UserProfile.user_id == existing.id)
    )
    assert profile is not None
    profile.full_name = "Custom existing name"
    profile.telegram = "@custom_handle"
    profile.avatar_url = "https://example.test/custom-avatar.png"

    education_path = await db_session.scalar(
        select(models.EducationPath).where(models.EducationPath.user_id == existing.id)
    )
    if education_path is None:
        education_path = models.EducationPath(
            user_id=existing.id,
            institute="Custom institute",
            course="Custom course",
            education_level="Магистратура",
        )
        db_session.add(education_path)
    else:
        education_path.institute = "Custom institute"
        education_path.course = "Custom course"
        education_path.education_level = "Магистратура"
    await db_session.flush()

    users = await seed_admin_data.seed_extra_users(db_session, groups)
    await db_session.flush()
    await db_session.refresh(existing)
    await db_session.refresh(profile)
    await db_session.refresh(education_path)
    capsys.readouterr()

    assert any(user.id == existing.id for user in users)
    assert existing.hashed_password == "kept-hash"
    assert existing.role == role
    assert existing.group_id == groups["ЭК-401"].id
    assert profile.full_name == "Custom existing name"
    assert profile.telegram == "@custom_handle"
    assert profile.avatar_url == "https://example.test/custom-avatar.png"
    assert education_path.institute == "Custom institute"
    assert education_path.course == "Custom course"
    assert education_path.education_level == "Магистратура"


async def test_reseeding_does_not_promote_an_existing_non_admin_account(
    db_session, user_factory, capsys: pytest.CaptureFixture[str]
) -> None:
    import secrets

    from scripts import seed_admin_data

    existing = await user_factory(
        email=seed_admin_data.ADMIN_EMAIL,
        role="student",
    )

    try:
        with pytest.raises(ValueError, match="role"):
            await seed_admin_data.find_or_create_admin(
                db_session, admin_password=secrets.token_urlsafe(32) + "!Aa0"
            )
    finally:
        capsys.readouterr()

    await db_session.refresh(existing)
    assert str(existing.role.value) == "student"


async def test_owned_notification_queue_fixture_is_inert_and_idempotent(
    db_session,
) -> None:
    from app.services.notification_queue import list_dead_lettered_jobs
    from scripts import seed_admin_data

    record_ids = seed_admin_data.LIVE_NOTIFICATION_QUEUE_RECORD_IDS
    unrelated = models.NotificationQueueJob(
        kind="event",
        record_id=record_ids[0],
        locale="ru",
        attempts=0,
        dead_lettered=False,
    )
    db_session.add(unrelated)
    await db_session.flush()
    await db_session.refresh(unrelated)
    unrelated_state = (
        unrelated.id,
        unrelated.enqueued_at,
        unrelated.dead_lettered,
        unrelated.attempts,
        unrelated.locale,
        unrelated.last_error,
        unrelated.claimed_at,
        unrelated.next_retry_at,
    )

    await seed_admin_data.seed_live_notification_queue_fixture(db_session)
    first_page, total = await list_dead_lettered_jobs(db_session, limit=20, offset=0)
    second_page, second_total = await list_dead_lettered_jobs(
        db_session, limit=20, offset=20
    )
    assert total == second_total == 21
    assert len(first_page) == 20
    assert len(second_page) == 1
    jobs = first_page + second_page
    assert tuple(job.record_id for job in jobs) == record_ids
    assert len({job.id for job in jobs}) == 21
    assert {job.id for job in first_page}.isdisjoint(job.id for job in second_page)
    original_state = {}
    for job in jobs:
        await db_session.refresh(job)
        assert job.kind == "news"
        assert job.locale == "en"
        assert job.dead_lettered is True
        assert job.attempts == 5
        assert job.last_error == seed_admin_data.LIVE_NOTIFICATION_QUEUE_ERROR
        assert job.claimed_at is None
        assert job.next_retry_at is None
        original_state[job.record_id] = (
            job.id,
            job.enqueued_at,
            job.kind,
            job.locale,
            job.dead_lettered,
            job.attempts,
            job.last_error,
            job.claimed_at,
            job.next_retry_at,
        )

    await seed_admin_data.seed_live_notification_queue_fixture(db_session)
    repeated, repeated_total = await list_dead_lettered_jobs(
        db_session, limit=100, offset=0
    )
    assert repeated_total == 21
    assert tuple(job.record_id for job in repeated) == record_ids
    for job in repeated:
        await db_session.refresh(job)
        assert (
            job.id,
            job.enqueued_at,
            job.kind,
            job.locale,
            job.dead_lettered,
            job.attempts,
            job.last_error,
            job.claimed_at,
            job.next_retry_at,
        ) == original_state[job.record_id]
    await db_session.refresh(unrelated)
    assert (
        unrelated.id,
        unrelated.enqueued_at,
        unrelated.dead_lettered,
        unrelated.attempts,
        unrelated.locale,
        unrelated.last_error,
        unrelated.claimed_at,
        unrelated.next_retry_at,
    ) == unrelated_state


@pytest.mark.parametrize(
    "changed_field",
    (
        "dead_lettered",
        "locale",
        "attempts",
        "last_error",
        "claimed_at",
        pytest.param("next_retry_at", id="scheduled-at"),
    ),
)
async def test_owned_notification_queue_fixture_rejects_collisions_before_inserts(
    db_session, changed_field: str
) -> None:
    from datetime import UTC, datetime

    from scripts import seed_admin_data

    now = datetime.now(UTC)
    values = {
        "kind": "news",
        "record_id": seed_admin_data.LIVE_NOTIFICATION_QUEUE_RECORD_IDS[-1],
        "locale": "en",
        "enqueued_at": now,
        "dead_lettered": True,
        "attempts": 5,
        "last_error": seed_admin_data.LIVE_NOTIFICATION_QUEUE_ERROR,
        "claimed_at": None,
        "next_retry_at": None,
    }
    changed_values = {
        "dead_lettered": False,
        "locale": "ru",
        "attempts": 1,
        "last_error": "Unrelated existing failure",
        "claimed_at": now,
        "next_retry_at": now,
    }
    values[changed_field] = changed_values[changed_field]
    existing = models.NotificationQueueJob(**values)
    db_session.add(existing)
    await db_session.flush()
    await db_session.refresh(existing)
    before = {name: getattr(existing, name) for name in values}
    before["id"] = existing.id

    with pytest.raises(RuntimeError, match="identity collision"):
        await seed_admin_data.seed_live_notification_queue_fixture(db_session)

    assert not db_session.new
    rows = list((await db_session.scalars(select(models.NotificationQueueJob))).all())
    assert len(rows) == 1
    await db_session.refresh(existing)
    assert {name: getattr(existing, name) for name in before} == before


async def test_seeded_admin_and_extra_profiles_have_no_external_avatar(
    db_session, capsys: pytest.CaptureFixture[str]
) -> None:
    """img-src allows no third-party image host (ADR-047), so seeded profiles
    leave avatar_url empty and the client shows its own fallback avatar."""
    from pathlib import Path
    from uuid import uuid4

    from scripts import seed_admin_data

    source = Path(seed_admin_data.__file__).read_text(encoding="utf-8")
    assert "picsum" not in source

    assert seed_admin_data._admin_profile(uuid4()).avatar_url is None

    groups = await seed_admin_data.seed_extra_groups(db_session)
    users = await seed_admin_data.seed_extra_users(db_session, groups)
    await db_session.flush()
    capsys.readouterr()

    profiles = (
        await db_session.scalars(
            select(models.UserProfile).where(
                models.UserProfile.user_id.in_([user.id for user in users])
            )
        )
    ).all()
    assert len(profiles) == len(seed_admin_data.EXTRA_USERS)
    assert [profile.avatar_url for profile in profiles] == [None] * len(profiles)
