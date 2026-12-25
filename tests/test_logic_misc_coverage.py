"""Coverage boost v3 — targets 0% and low-coverage pure-logic modules.

Covers: user_stats_repository, data_access, cache_invalidation, privacy_cleanup, schedule_service,
notifications/cleanup, schedule_optimizer.
"""

from __future__ import annotations

import importlib
import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

# Pin all tests in this file to one xdist worker.
# These tests are pure-logic (no DB fixtures) but share a session-scope
# event loop. Running them across workers with --dist=loadgroup causes
# cross-worker loop contention and deadlocks on Python 3.14 / Linux CI.
pytestmark = pytest.mark.xdist_group("logic_misc_coverage")


def test_schedule_item_internal_model_definition_is_executed_under_coverage():
    """Exercise Pydantic field declarations after coverage starts.

    Other suites import the optimizer during collection, before pytest-cov
    begins tracing test execution. Reloading it here makes the class
    definition observable without changing production behavior or adding
    coverage exclusions.
    """
    import uuid

    import app.services.schedule_optimizer as schedule_optimizer

    # ``importlib.reload`` re-executes the module *in place*, so every
    # module-level object is rebuilt -- including the ``_UNSET`` sentinel that
    # ``_to_rust_item`` compares by identity. Suites that imported the module
    # earlier keep the previous function objects, whose captured keyword
    # default is the previous sentinel while their globals now hold the new
    # one. The identity check then fails and a valid UUID silently converts to
    # ``None``. That is not hypothetical: it broke
    # tests/test_mutation_regressions.py in run 35505045642, the first run in
    # which shard rebalancing placed both files in the same worker.
    #
    # Snapshotting and restoring the namespace keeps the reload local to this
    # test. Restoring the dict (rather than reloading a second time) is what
    # makes it exact -- a second reload would mint a third sentinel and leave
    # the already-imported references just as stale.
    original_namespace = dict(schedule_optimizer.__dict__)
    try:
        module = importlib.reload(schedule_optimizer)
        item = module.ScheduleItemInternal(
            weekday="Monday",
            start_time=datetime(2026, 1, 1, 9, 0, tzinfo=UTC),
            end_time=datetime(2026, 1, 1, 10, 0, tzinfo=UTC),
            parity="both",
        )
        assert item.weekday == "Monday"
        assert item.parity == "both"
    finally:
        schedule_optimizer.__dict__.clear()
        schedule_optimizer.__dict__.update(original_namespace)

    # Prove the restoration is complete, not merely attempted: this is the
    # exact conversion the stale sentinel silently broke.
    item_id = uuid.UUID("12345678-1234-5678-90ab-cdef12345678")
    service = schedule_optimizer.ScheduleOptimizerService()
    rust_item = service._to_rust_item(
        schedule_optimizer.ScheduleItemInternal(
            id=item_id,
            weekday="Monday",
            start_time=datetime(2026, 1, 1, 9, 0, tzinfo=UTC),
            end_time=datetime(2026, 1, 1, 10, 0, tzinfo=UTC),
            parity="both",
        )
    )
    assert rust_item.id == int.from_bytes(item_id.bytes[:4], "big") & 0x7FFFFFFF


# ---------------------------------------------------------------------------
# 3. repositories/user_stats_repository.py
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_user_stats_repository_get_attendance_stats_raw():
    from app.repositories.user_stats_repository import UserStatsRepository

    mock_db = AsyncMock()
    mock_result = MagicMock()
    mock_result.all.return_value = []
    mock_db.execute = AsyncMock(return_value=mock_result)

    repo = UserStatsRepository(mock_db)
    now = datetime.now(UTC)
    rows = await repo.get_attendance_stats_raw(
        user_id=uuid.uuid4(),
        window_start=now - timedelta(days=30),
        previous_start=now - timedelta(days=60),
        now=now,
    )
    assert rows == []
    mock_db.execute.assert_called_once()


@pytest.mark.asyncio
async def test_user_stats_repository_get_grades():
    from app.repositories.user_stats_repository import UserStatsRepository

    mock_db = AsyncMock()
    scalars_mock = MagicMock()
    scalars_mock.all.return_value = []
    result_mock = MagicMock()
    result_mock.scalars.return_value = scalars_mock
    mock_db.execute = AsyncMock(return_value=result_mock)

    repo = UserStatsRepository(mock_db)
    now = datetime.now(UTC)
    rows = await repo.get_grades(
        user_id=uuid.uuid4(),
        start_date=now - timedelta(days=30),
        end_date=now,
    )
    assert rows == []


@pytest.mark.asyncio
async def test_user_stats_repository_get_participation_stats_raw():
    from app.repositories.user_stats_repository import UserStatsRepository

    mock_db = AsyncMock()
    mock_result = MagicMock()
    mock_result.all.return_value = []
    mock_db.execute = AsyncMock(return_value=mock_result)

    repo = UserStatsRepository(mock_db)
    now = datetime.now(UTC)
    rows = await repo.get_participation_stats_raw(
        user_id=uuid.uuid4(),
        window_start=now - timedelta(days=30),
        now=now,
    )
    assert rows == []


# ---------------------------------------------------------------------------
# 4. services/data_access.py
# ---------------------------------------------------------------------------


def test_normalize_time_none():
    from app.services.data_access import _normalize_time

    assert _normalize_time(None) is None


def test_normalize_time_naive():
    from app.services.data_access import _normalize_time

    naive = datetime(2026, 1, 1, 12, 0, 0)
    result = _normalize_time(naive)
    assert result is not None
    assert result.tzinfo is not None


def test_normalize_time_aware():
    from app.services.data_access import _normalize_time

    aware = datetime(2026, 1, 1, 12, 0, 0, tzinfo=UTC)
    result = _normalize_time(aware)
    assert result.tzinfo is not None


@pytest.mark.asyncio
async def test_cleanup_access_logs_zero_retention():
    from app.services.data_access import cleanup_access_logs

    result = await cleanup_access_logs(db=AsyncMock(), retention_days=0)
    assert result == 0


@pytest.mark.asyncio
async def test_cleanup_access_logs_with_db():
    from app.services.data_access import cleanup_access_logs

    mock_db = AsyncMock()
    mock_repo = MagicMock()
    mock_repo.prune_logs = AsyncMock(return_value=5)

    with patch("app.services.data_access.AuditRepository", return_value=mock_repo):
        result = await cleanup_access_logs(db=mock_db, retention_days=30)
    assert result == 5


# ---------------------------------------------------------------------------
# 5. services/cache_invalidation.py
# ---------------------------------------------------------------------------


# ---------------------------------------------------------------------------
# 6. services/privacy_cleanup.py
# ---------------------------------------------------------------------------


def test_privacy_cleanup_config_defaults():
    from app.services.privacy_cleanup import PrivacyCleanupConfig

    cfg = PrivacyCleanupConfig()
    assert cfg.session_retention_days == 90
    assert cfg.mfa_retention_days == 30
    assert cfg.audit_log_retention_days == 180
    assert cfg.normalized_interval() >= 60


def test_privacy_cleanup_config_minimum_interval():
    from app.services.privacy_cleanup import PrivacyCleanupConfig

    cfg = PrivacyCleanupConfig(interval_seconds=0)
    assert cfg.normalized_interval() == 60


def test_cutoff_basic():
    from app.services.privacy_cleanup import _cutoff

    cutoff = _cutoff(30)
    assert cutoff < datetime.now(UTC)


def test_cutoff_zero():
    from app.services.privacy_cleanup import _cutoff

    cutoff0 = _cutoff(0)
    assert cutoff0 <= datetime.now(UTC)


@pytest.mark.asyncio
async def test_cleanup_sessions_mock():
    from app.services.privacy_cleanup import _cleanup_sessions

    mock_db = AsyncMock()
    mock_result = MagicMock()
    mock_result.rowcount = 3
    mock_db.execute = AsyncMock(return_value=mock_result)

    count = await _cleanup_sessions(mock_db, retention_days=30)
    assert count == 3


@pytest.mark.asyncio
async def test_cleanup_mfa_challenges_mock():
    from app.services.privacy_cleanup import _cleanup_mfa_challenges

    mock_db = AsyncMock()
    mock_result = MagicMock()
    mock_result.rowcount = 1
    mock_db.execute = AsyncMock(return_value=mock_result)

    count = await _cleanup_mfa_challenges(mock_db, retention_days=30)
    assert count == 1


@pytest.mark.asyncio
async def test_cleanup_mfa_enrollments_mock():
    from app.services.privacy_cleanup import _cleanup_mfa_enrollments

    mock_db = AsyncMock()
    mock_result = MagicMock()
    mock_result.rowcount = 0
    mock_db.execute = AsyncMock(return_value=mock_result)

    count = await _cleanup_mfa_enrollments(mock_db, retention_days=30)
    assert count == 0


@pytest.mark.asyncio
async def test_cleanup_failed_logins_mock():
    from app.services.privacy_cleanup import _cleanup_failed_logins

    mock_db = AsyncMock()
    mock_result = MagicMock()
    mock_result.rowcount = 2
    mock_db.execute = AsyncMock(return_value=mock_result)

    count = await _cleanup_failed_logins(mock_db, retention_days=30)
    assert count == 2


@pytest.mark.asyncio
async def test_cleanup_privacy_artifacts_with_db():
    from app.services.privacy_cleanup import (
        PrivacyCleanupConfig,
        cleanup_privacy_artifacts,
    )

    mock_db = AsyncMock()
    mock_result = MagicMock()
    mock_result.rowcount = 0
    mock_db.execute = AsyncMock(return_value=mock_result)
    mock_db.commit = AsyncMock()

    cfg = PrivacyCleanupConfig()
    run_ctx = MagicMock()
    run_ctx.observe_deleted = MagicMock()
    run_ctx.__aenter__ = AsyncMock(return_value=run_ctx)
    run_ctx.__aexit__ = AsyncMock(return_value=False)

    with (
        patch(
            "app.services.privacy_cleanup.cleanup_access_logs",
            new_callable=AsyncMock,
            return_value=0,
        ),
        patch("app.services.privacy_cleanup._METRICS") as mock_metrics,
    ):
        mock_metrics.track_execution.return_value = run_ctx
        result = await cleanup_privacy_artifacts(db=mock_db, config=cfg)

    assert "sessions" in result
    assert "mfa_challenges" in result
    assert "mfa_enrollments" in result
    assert "failed_logins" in result
    assert "access_logs" in result


# ---------------------------------------------------------------------------
# 7. services/schedule_service.py
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_schedule_service_get_schedule():
    from app.services.schedule_service import ScheduleService

    mock_uow = MagicMock()
    mock_uow.schedules = AsyncMock()
    mock_uow.schedules.get_by_group = AsyncMock(return_value=[])
    mock_uow.groups = AsyncMock()

    svc = ScheduleService(mock_uow, MagicMock())
    result = await svc.get_schedule(uuid.uuid4())
    assert result == []


@pytest.mark.asyncio
async def test_schedule_service_get_by_id_none():
    from app.services.schedule_service import ScheduleService

    mock_uow = MagicMock()
    mock_uow.schedules = AsyncMock()
    mock_uow.schedules.get = AsyncMock(return_value=None)
    mock_uow.schedules.get_for_update_fresh = AsyncMock(return_value=None)
    mock_uow.groups = AsyncMock()

    svc = ScheduleService(mock_uow, MagicMock())
    result = await svc.get_by_id(uuid.uuid4())
    assert result is None


@pytest.mark.asyncio
async def test_schedule_service_delete_not_found():
    from app.services.schedule_service import ScheduleService

    mock_uow = MagicMock()
    mock_uow.schedules = AsyncMock()
    mock_uow.schedules.get = AsyncMock(return_value=None)
    mock_uow.schedules.get_for_update_fresh = AsyncMock(return_value=None)
    mock_uow.groups = AsyncMock()
    mock_uow.__aenter__ = AsyncMock(return_value=mock_uow)
    mock_uow.__aexit__ = AsyncMock(return_value=False)

    svc = ScheduleService(mock_uow, MagicMock())
    result = await svc.delete_schedule(uuid.uuid4())
    assert result is False


@pytest.mark.asyncio
async def test_schedule_service_delete_success():
    from app.services.schedule_service import ScheduleService

    mock_uow = MagicMock()
    mock_uow.schedules = AsyncMock()
    mock_uow.schedules.get = AsyncMock(return_value=MagicMock())
    mock_uow.schedules.delete = AsyncMock()
    mock_uow.groups = AsyncMock()
    mock_uow.__aenter__ = AsyncMock(return_value=mock_uow)
    mock_uow.__aexit__ = AsyncMock(return_value=False)
    mock_uow.commit = AsyncMock()

    svc = ScheduleService(mock_uow, MagicMock())
    with patch("app.services.audit_service.get_secure_audit_service") as audit_factory:
        audit_factory.return_value.record_domain_event = AsyncMock()
        result = await svc.delete_schedule(uuid.uuid4())
    assert result is True


@pytest.mark.asyncio
async def test_schedule_service_update_not_found():
    from app.services.schedule_service import ScheduleService

    mock_uow = MagicMock()
    mock_uow.schedules = AsyncMock()
    mock_uow.schedules.lock_schedule_mutations = AsyncMock()
    mock_uow.schedules.get_for_update_fresh = AsyncMock(return_value=None)
    mock_uow.groups = AsyncMock()

    svc = ScheduleService(mock_uow, MagicMock())
    with pytest.raises(ValueError):
        await svc.update_schedule(uuid.uuid4(), MagicMock())


@pytest.mark.asyncio
async def test_schedule_service_list_groups():
    from app.services.schedule_service import ScheduleService

    mock_uow = MagicMock()
    mock_uow.schedules = AsyncMock()
    mock_uow.groups = AsyncMock()
    mock_uow.groups.list_groups = AsyncMock(return_value=[])

    svc = ScheduleService(mock_uow, MagicMock())
    result = await svc.list_groups()
    assert result == []


@pytest.mark.asyncio
async def test_schedule_service_create_group():
    from app.services.schedule_service import ScheduleService

    mock_group = MagicMock()
    mock_uow = MagicMock()
    mock_uow.schedules = AsyncMock()
    mock_uow.groups = AsyncMock()
    mock_uow.groups.create = AsyncMock(return_value=mock_group)
    mock_uow.__aenter__ = AsyncMock(return_value=mock_uow)
    mock_uow.__aexit__ = AsyncMock(return_value=False)
    mock_uow.commit = AsyncMock()

    svc = ScheduleService(mock_uow, MagicMock())
    result = await svc.create_group(MagicMock())
    assert result is mock_group


@pytest.mark.asyncio
async def test_schedule_service_create_with_conflict():
    from app.core.exceptions.domain import BusinessRuleViolation
    from app.services.schedule_service import ScheduleService

    mock_uow = MagicMock()
    mock_uow.schedules = AsyncMock()
    mock_uow.schedules.lock_schedule_mutations = AsyncMock()
    mock_uow.schedules.get_conflict_candidates = AsyncMock(return_value=[])
    mock_uow.groups = AsyncMock()
    optimizer = MagicMock()
    optimizer.detect_conflicts = AsyncMock(return_value=[MagicMock()])

    svc = ScheduleService(mock_uow, optimizer)
    data = MagicMock()
    data.group_id = uuid.uuid4()
    data.teacher = "Dr. Test"
    data.teacher_id = None
    data.weekday = "Monday"
    data.start_time = datetime(2026, 1, 1, 9, 0, tzinfo=UTC)
    data.end_time = datetime(2026, 1, 1, 10, 0, tzinfo=UTC)
    data.parity = "both"

    with pytest.raises(BusinessRuleViolation):
        await svc.create_schedule(data, locale="en")


@pytest.mark.asyncio
async def test_schedule_service_create_no_teacher():
    """create_schedule keeps the conflict query group-only for an empty teacher."""
    from app.services.schedule_service import ScheduleService

    mock_uow = MagicMock()
    mock_uow.schedules = AsyncMock()
    mock_uow.schedules.lock_schedule_mutations = AsyncMock()
    mock_uow.schedules.get_conflict_candidates = AsyncMock(return_value=[])
    mock_uow.schedules.create = AsyncMock(return_value=MagicMock())
    mock_uow.groups = AsyncMock()
    mock_uow.__aenter__ = AsyncMock(return_value=mock_uow)
    mock_uow.__aexit__ = AsyncMock(return_value=False)
    mock_uow.commit = AsyncMock()
    optimizer = MagicMock()
    optimizer.detect_conflicts = AsyncMock(return_value=[])  # no conflicts

    svc = ScheduleService(mock_uow, optimizer)
    data = MagicMock()
    data.group_id = uuid.uuid4()
    data.teacher = None  # no teacher
    data.teacher_id = None
    data.weekday = "Monday"
    data.start_time = datetime(2026, 1, 1, 9, 0, tzinfo=UTC)
    data.end_time = datetime(2026, 1, 1, 10, 0, tzinfo=UTC)
    data.parity = "both"

    with patch("app.services.audit_service.get_secure_audit_service") as audit_factory:
        audit_factory.return_value.record_domain_event = AsyncMock()
        result = await svc.create_schedule(data, locale="en")
    assert result is not None
    mock_uow.schedules.get_conflict_candidates.assert_awaited_once_with(
        data.group_id, None
    )


# ---------------------------------------------------------------------------
# 8. services/notifications/cleanup.py
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_cleanup_stale_notifications_zero_retention():
    from app.services.notifications.cleanup import cleanup_stale_notifications

    result = await cleanup_stale_notifications(db=AsyncMock(), retention_days=0)
    assert result == (0, 0)


@pytest.mark.asyncio
async def test_cleanup_stale_notifications_negative():
    from app.services.notifications.cleanup import cleanup_stale_notifications

    result = await cleanup_stale_notifications(db=AsyncMock(), retention_days=-5)
    assert result == (0, 0)


@pytest.mark.asyncio
async def test_cleanup_stale_notifications_empty_db():
    from app.services.notifications.cleanup import cleanup_stale_notifications

    mock_db = AsyncMock()
    # Retention selects its orphan guard from the bound dialect.
    mock_db.get_bind = MagicMock()
    mock_db.get_bind.return_value.dialect.name = "sqlite"
    mock_scalars = AsyncMock()
    mock_scalars.all = MagicMock(return_value=[])
    mock_db.scalars = AsyncMock(return_value=mock_scalars)
    mock_db.commit = AsyncMock()

    result = await cleanup_stale_notifications(
        db=mock_db,
        retention_days=30,
        now=datetime.now(UTC),
    )
    assert result == (0, 0)
