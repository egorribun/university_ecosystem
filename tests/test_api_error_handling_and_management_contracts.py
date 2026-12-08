"""TDD regression tests for Wave 1b Batch 4: API, schemas, and management fixes.

Covers:
- BE-API-003: sessions.py uses request.state.active_session.jti for gateway auth
- BE-API-004: cwv.py uses verified request.state.active_session.jti (ignores spoofed X-Session-ID)
- BE-API-005: schedule.py add_schedule calls raise_conflict("errors.schedule.conflict", locale)
- BE-API-007: errors.stories.not_found localized in ru/en and stories.py uses raise_not_found
- BE-API-008: health.py /ready & /health/ready enforce bounded timeout and return 503
- BE-API-009: mfa.py request_step_up catches MfaSecurityUnavailable (503) and MfaOtpRejected (400)
- BE-API-011: schemas/schedule.py enforces weekday/parity/length and start_time < end_time
- BE-API-012: GroupDTO preserves course & faculty and does not fabricate created_at
- BE-API-014 / ARCH-006: news.py increments news_cache_version on likes/comments and drops dead key
- BE-API-015: normalize_static.py rolls back disk renames on DB failure and uses os.replace
- BE-API-016: stories_cleanup sets RLS tenant/bypass context before deleting expired stories
"""

from __future__ import annotations

import asyncio
import inspect
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException, Request, status
from pydantic import ValidationError

from app.api import cwv as cwv_api
from app.api import health as health_api
from app.api import news as news_api
from app.api import schedule as schedule_api
from app.api import sessions as sessions_api
from app.api import stories as stories_api
from app.api.auth import mfa as mfa_api
from app.auth.mfa.email_otp import MfaOtpRejected, MfaSecurityUnavailable
from app.core.exceptions.domain import BusinessRuleViolation
from app.core.localization import translate
from app.core.tenant import get_bypass_rls, get_current_tenant
from app.management import normalize_static, stories_cleanup
from app.models.enums import UserRole
from app.schemas import schemas
from app.schemas.dtos import GroupDTO
from app.services import story_cleanup
from tests.conftest import call_injected


def _http_request(
    *,
    method: str = "POST",
    path: str = "/",
    headers: list[tuple[bytes, bytes]] | None = None,
    active_session: object | None = None,
) -> Request:
    req = Request(
        {
            "type": "http",
            "method": method,
            "path": path,
            "headers": headers or [],
            "query_string": b"",
            "client": ("127.0.0.1", 1234),
        }
    )
    if active_session is not None:
        req.state.active_session = active_session
    return req


@pytest.mark.asyncio
async def test_be_api_003_sessions_uses_active_session_jti_without_jwt_header() -> None:
    user_id = uuid.uuid4()
    active_jti = "gateway-verified-jti"
    request = _http_request(
        method="POST",
        path="/auth/sessions/revoke-others",
        active_session=SimpleNamespace(jti=active_jti),
    )
    user = SimpleNamespace(id=user_id, role=UserRole.STUDENT)
    session_service = MagicMock()
    session_service.revoke_other_sessions = AsyncMock(return_value=2)

    result = await call_injected(
        sessions_api.revoke_other_sessions,
        request=request,
        mfa_check=None,
        current_user=user,
        checker=SimpleNamespace(check_admin=AsyncMock(return_value=False)),
        user_id=None,
        provides={
            "AsyncDatabaseSession": AsyncMock(),
            "SessionService": session_service,
        },
    )

    assert result.revoked == 2
    session_service.revoke_other_sessions.assert_awaited_once_with(user_id, active_jti)


@pytest.mark.asyncio
async def test_be_api_004_cwv_uses_active_session_jti_and_rejects_missing_session(
    monkeypatch,
) -> None:
    user = SimpleNamespace(id=uuid.uuid4())
    monkeypatch.setattr(cwv_api, "_manual_tester_principal", lambda _u: str(user.id))
    monkeypatch.setattr(cwv_api, "_binding", lambda: object())
    issue_mock = MagicMock(return_value=("e" * 32, datetime.now(UTC)))
    monkeypatch.setattr(cwv_api, "issue_envelope", issue_mock)

    spoofed_req = _http_request(
        headers=[
            (b"x-session-id", b"spoofed-header-id"),
            (b"origin", b"https://s.edu"),
        ],
        active_session=SimpleNamespace(jti="verified-session-jti"),
    )
    payload = cwv_api.CwvEnvelopeRequest(pathname="/news", device_class="desktop")
    await cwv_api.create_cwv_envelope(payload, spoofed_req, user)
    assert issue_mock.call_args.kwargs["gateway_session_id"] == "verified-session-jti"

    missing_session_req = _http_request(
        headers=[(b"x-session-id", b"spoofed-header-id")]
    )
    with pytest.raises(HTTPException) as exc:
        await cwv_api.create_cwv_envelope(payload, missing_session_req, user)
    assert exc.value.status_code == status.HTTP_401_UNAUTHORIZED


@pytest.mark.asyncio
async def test_be_api_005_schedule_add_conflict_does_not_leak_raw_message(
    monkeypatch,
) -> None:
    handler = inspect.unwrap(
        getattr(
            schedule_api.add_schedule, "__dishka_orig_func__", schedule_api.add_schedule
        )
    )
    data = schemas.ScheduleCreate(
        group_id=uuid.uuid4(),
        subject="Math",
        weekday="monday",
        start_time=datetime(2026, 9, 1, 9, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 1, 10, 30, tzinfo=UTC),
    )
    bus = SimpleNamespace(
        execute=AsyncMock(side_effect=BusinessRuleViolation("raw {unsafe} detail"))
    )
    user = SimpleNamespace(id=uuid.uuid4(), role=UserRole.TEACHER)
    with pytest.raises(HTTPException) as exc:
        await handler(
            data,
            _http_request(headers=[(b"accept-language", b"en")]),
            bus,
            user,
            SimpleNamespace(),
        )
    assert exc.value.status_code == status.HTTP_409_CONFLICT
    assert exc.value.detail == translate("errors.schedule.conflict", locale="en")


@pytest.mark.asyncio
async def test_be_api_007_stories_not_found_is_localized() -> None:
    en = translate("errors.stories.not_found", locale="en")
    ru = translate("errors.stories.not_found", locale="ru")
    assert en != "errors.stories.not_found"
    assert ru != "errors.stories.not_found"

    service = MagicMock()
    service.delete_story = AsyncMock(return_value=False)
    admin = SimpleNamespace(id=uuid.uuid4(), role=UserRole.ADMIN)
    with pytest.raises(HTTPException) as exc:
        await call_injected(
            stories_api.delete_story,
            story_id=uuid.uuid4(),
            request=_http_request(headers=[(b"accept-language", b"en")]),
            user=admin,
            provides={"StoryService": service},
        )
    assert exc.value.status_code == status.HTTP_404_NOT_FOUND
    assert exc.value.detail == en


@pytest.mark.asyncio
async def test_be_api_008_ready_returns_503_on_db_error_and_timeout(
    monkeypatch,
) -> None:
    health_api.reset_shutdown_flag()

    monkeypatch.setattr(
        health_api,
        "wait_db",
        AsyncMock(side_effect=RuntimeError("Database connection failed")),
    )
    with pytest.raises(HTTPException) as exc:
        await health_api.ready()
    assert exc.value.status_code == status.HTTP_503_SERVICE_UNAVAILABLE

    async def slow_wait_db(**_kwargs) -> None:
        await asyncio.sleep(10)

    monkeypatch.setattr(health_api, "wait_db", slow_wait_db)
    monkeypatch.setattr(health_api, "_READY_DB_TIMEOUT_SECONDS", 0.01, raising=False)
    with pytest.raises(HTTPException) as exc_timeout:
        await health_api.ready()
    assert exc_timeout.value.status_code == status.HTTP_503_SERVICE_UNAVAILABLE


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("error", "expected_status"),
    [
        (MfaSecurityUnavailable(), status.HTTP_503_SERVICE_UNAVAILABLE),
        (MfaOtpRejected(), status.HTTP_400_BAD_REQUEST),
    ],
)
async def test_be_api_009_request_step_up_maps_mfa_errors_and_rolls_back(
    error: Exception, expected_status: int
) -> None:
    db = AsyncMock()
    audit = MagicMock()
    login_service = MagicMock()
    login_service._resolve_mfa_capabilities = AsyncMock(
        return_value={"email_otp": True}
    )
    login_service._collect_mfa_challenges = AsyncMock(side_effect=error)
    user = SimpleNamespace(id=uuid.uuid4(), mfa_default_method="email_otp")
    req = _http_request(active_session=SimpleNamespace(id=uuid.uuid4()))

    with pytest.raises(HTTPException) as exc:
        await mfa_api.request_step_up.__dishka_orig_func__(
            request=req, db=db, audit=audit, login_service=login_service, user=user
        )
    assert exc.value.status_code == expected_status
    db.rollback.assert_awaited_once()


def test_be_api_011_schedule_schemas_enforce_constraints() -> None:
    now = datetime(2026, 9, 1, 10, 0, tzinfo=UTC)
    # Inverted times rejected on create
    with pytest.raises(ValidationError):
        schemas.ScheduleCreate(
            group_id=uuid.uuid4(),
            subject="Math",
            weekday="monday",
            start_time=now,
            end_time=now,
        )
    # Invalid weekday rejected
    with pytest.raises(ValidationError):
        schemas.ScheduleCreate(
            group_id=uuid.uuid4(),
            subject="Math",
            weekday="Monday",
            start_time=now,
            end_time=now + timedelta(hours=1),
        )
    # Invalid parity rejected
    with pytest.raises(ValidationError):
        schemas.ScheduleCreate(
            group_id=uuid.uuid4(),
            subject="Math",
            weekday="monday",
            start_time=now,
            end_time=now + timedelta(hours=1),
            parity="all",
        )
    # Inverted times rejected on update when both supplied
    with pytest.raises(ValidationError):
        schemas.ScheduleUpdate(
            start_time=now + timedelta(hours=1),
            end_time=now,
        )
    # Valid ScheduleUpdate with both times and single time
    upd_both = schemas.ScheduleUpdate(
        start_time=now,
        end_time=now + timedelta(hours=1),
    )
    assert upd_both.start_time == now
    upd_single = schemas.ScheduleUpdate(start_time=now)
    assert upd_single.end_time is None
    # Mixed tz awareness rejected on ScheduleCreate and ScheduleUpdate
    with pytest.raises(ValidationError):
        schemas.ScheduleCreate(
            group_id=uuid.uuid4(),
            subject="Math",
            weekday="monday",
            start_time=now,
            end_time=datetime(2026, 9, 1, 11, 0),
        )
    with pytest.raises(ValidationError):
        schemas.ScheduleUpdate(
            start_time=now,
            end_time=datetime(2026, 9, 1, 11, 0),
        )
    # Empty / oversized text fields and invalid weekday/parity on create & update
    with pytest.raises(ValidationError):
        schemas.ScheduleCreate(
            group_id=uuid.uuid4(),
            subject="",
            weekday="monday",
            start_time=now,
            end_time=now + timedelta(hours=1),
        )
    with pytest.raises(ValidationError):
        schemas.ScheduleCreate(
            group_id=uuid.uuid4(),
            subject="A" * 513,
            weekday="monday",
            start_time=now,
            end_time=now + timedelta(hours=1),
        )
    with pytest.raises(ValidationError):
        schemas.ScheduleCreate(
            group_id=uuid.uuid4(),
            subject="Math",
            teacher="T" * 513,
            weekday="monday",
            start_time=now,
            end_time=now + timedelta(hours=1),
        )
    with pytest.raises(ValidationError):
        schemas.ScheduleCreate(
            group_id=uuid.uuid4(),
            subject="Math",
            room="R" * 129,
            weekday="monday",
            start_time=now,
            end_time=now + timedelta(hours=1),
        )
    with pytest.raises(ValidationError):
        schemas.ScheduleCreate(
            group_id=uuid.uuid4(),
            subject="Math",
            lesson_type="L" * 51,
            weekday="monday",
            start_time=now,
            end_time=now + timedelta(hours=1),
        )
    valid_create = schemas.ScheduleCreate(
        group_id=uuid.uuid4(),
        subject="Math",
        teacher="Prof",
        room="101",
        lesson_type="lecture",
        weekday="monday",
        parity=None,
        start_time=now,
        end_time=now + timedelta(hours=1),
    )
    assert valid_create.room == "101"
    # ScheduleUpdate validation branches
    assert (
        schemas.ScheduleUpdate(
            subject="Physics",
            teacher="Dr",
            room="202",
            lesson_type="lab",
            weekday="tuesday",
            parity="odd",
        ).weekday
        == "tuesday"
    )
    assert (
        schemas.ScheduleUpdate(
            subject=None,
            teacher=None,
            room=None,
            lesson_type=None,
            weekday=None,
            parity=None,
        ).subject
        is None
    )
    with pytest.raises(ValidationError):
        schemas.ScheduleUpdate(weekday="Funday")
    with pytest.raises(ValidationError):
        schemas.ScheduleUpdate(parity="every")
    with pytest.raises(ValidationError):
        schemas.ScheduleUpdate(subject="")
    with pytest.raises(ValidationError):
        schemas.ScheduleUpdate(room="X" * 129)
    with pytest.raises(ValidationError):
        schemas.ScheduleUpdate.model_validate("not-a-mapping")


def test_be_api_012_group_dto_preserves_course_faculty_and_null_created_at() -> None:
    gid = uuid4_val = uuid.uuid4()
    orm_like = SimpleNamespace(
        id=gid, name="CS-101", course=2, faculty="Computer Science"
    )
    dto = GroupDTO.model_validate(orm_like)
    assert dto.id == uuid4_val
    assert dto.course == 2
    assert dto.faculty == "Computer Science"
    assert dto.created_at is None


@pytest.mark.asyncio
async def test_be_api_014_arch_006_news_likes_and_comments_invalidate_cache_version() -> (
    None
):
    news_id = uuid.uuid4()
    comment_id = uuid.uuid4()
    user = SimpleNamespace(
        id=uuid.uuid4(),
        role=UserRole.STUDENT,
        profile=SimpleNamespace(full_name="Student"),
    )
    service = MagicMock()
    service.get_news_item = AsyncMock(return_value=SimpleNamespace(id=news_id))
    service.toggle_like = AsyncMock(return_value=True)
    comment_dto = SimpleNamespace(
        id=comment_id, content="Hello", user_id=user.id, created_at=datetime.now(UTC)
    )
    service.create_comment = AsyncMock(return_value=comment_dto)
    service.update_comment = AsyncMock(return_value=comment_dto)
    service.delete_comment = AsyncMock()
    req = _http_request()

    with patch.object(
        news_api, "_increment_news_list_version", new_callable=AsyncMock
    ) as bump:
        await call_injected(
            news_api.like_news,
            id=news_id,
            request=req,
            user=user,
            provides={"NewsService": service},
        )
        await call_injected(
            news_api.comment_on_news,
            id=news_id,
            request=req,
            content="Hello",
            user=user,
            provides={"NewsService": service},
        )
        await call_injected(
            news_api.update_comment,
            comment_id=comment_id,
            request=req,
            data=schemas.NewsCommentUpdate(content="Edited"),
            user=user,
            provides={"NewsService": service},
        )
        await call_injected(
            news_api.delete_comment,
            comment_id=comment_id,
            request=req,
            user=user,
            checker=SimpleNamespace(),
            provides={"NewsService": service},
        )

    assert bump.await_count == 4
    assert not hasattr(news_api, "_news_item_cache_key")


@pytest.mark.asyncio
async def test_be_api_015_normalize_static_rolls_back_disk_renames_on_db_failure(
    tmp_path: Path, monkeypatch
) -> None:
    avatars = tmp_path / "avatars"
    avatars.mkdir()
    src = avatars / "Bad Name_avatar.jpg"
    src.write_bytes(b"avatar-bytes")
    dst = avatars / "bad-name_avatar.jpg"

    class _FailingTx:
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

    class _FailingSession:
        def begin(self):
            return _FailingTx()

        async def execute(self, *_args, **_kwargs):
            raise RuntimeError("db commit failure")

        async def flush(self):
            return None

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

    monkeypatch.setattr(normalize_static.settings, "static_dir", str(tmp_path))
    monkeypatch.setattr(normalize_static, "async_session", lambda: _FailingSession())

    with pytest.raises(RuntimeError, match="db commit failure"):
        await normalize_static.main()

    # Source file must remain intact on disk when DB update fails before rename
    assert src.exists()
    assert src.read_bytes() == b"avatar-bytes"
    assert not dst.exists()

    # If commit itself fails AFTER renames ran, compensating rollback restores source
    class _CommitFailTx:
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            if exc_type is None:
                raise RuntimeError("commit failure")
            return False

    class _CommitFailSession:
        def begin(self):
            return _CommitFailTx()

        async def execute(self, *_args, **_kwargs):
            return MagicMock()

        async def flush(self):
            return None

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

    monkeypatch.setattr(normalize_static, "async_session", lambda: _CommitFailSession())
    with pytest.raises(RuntimeError, match="commit failure"):
        await normalize_static.main()

    assert src.exists()
    assert src.read_bytes() == b"avatar-bytes"
    assert not dst.exists()

    # Branch coverage for _apply_planned_renames OSError rollback and _rollback_renames OSError
    second = avatars / "Bad Name 2_avatar.jpg"
    second.write_bytes(b"second-bytes")
    plans = normalize_static._plan_renames(tmp_path)
    assert len(plans) == 2

    real_replace = normalize_static.os.replace
    calls = 0

    def fail_on_second(a, b):
        nonlocal calls
        calls += 1
        if calls == 2:
            raise OSError("rename failed")
        return real_replace(a, b)

    monkeypatch.setattr(normalize_static.os, "replace", fail_on_second)
    with pytest.raises(OSError, match="rename failed"):
        normalize_static._apply_planned_renames(plans)
    assert src.exists()
    assert second.exists()

    # _rollback_renames logs and continues when os.replace raises OSError
    monkeypatch.setattr(
        normalize_static.os,
        "replace",
        MagicMock(side_effect=OSError("rollback failed")),
    )
    normalize_static._rollback_renames([(src, dst)])


@pytest.mark.asyncio
async def test_be_api_016_stories_cleanup_binds_rls_context(monkeypatch) -> None:
    observed: list[tuple[str, bool]] = []
    tenant_id = uuid.uuid4()
    monkeypatch.setattr(
        story_cleanup.settings, "mvp_tenant_id", tenant_id, raising=False
    )

    mock_db = AsyncMock()
    mock_result = MagicMock(rowcount=2)

    async def fake_execute(*_args, **_kwargs):
        observed.append((get_current_tenant(), get_bypass_rls()))
        return mock_result

    mock_db.execute = fake_execute
    mock_db.commit = AsyncMock()

    ctx = MagicMock()
    ctx.__aenter__ = AsyncMock(return_value=mock_db)
    ctx.__aexit__ = AsyncMock(return_value=None)
    monkeypatch.setattr(story_cleanup, "async_session", lambda: ctx)

    removed = await story_cleanup.cleanup_expired_stories()
    assert removed == 2
    assert observed == [(str(tenant_id), False)]

    # Pre-existing tenant context is preserved without override
    from app.core.tenant import set_current_tenant, tenant_id_ctx

    existing_tenant = uuid.uuid4()
    tok = set_current_tenant(existing_tenant)
    try:
        observed.clear()
        removed_existing = await story_cleanup.cleanup_expired_stories()
        assert removed_existing == 2
        assert observed == [(str(existing_tenant), False)]
    finally:
        tenant_id_ctx.reset(tok)


def test_be_api_016_stories_cleanup_main_uses_bypass_when_no_tenant(
    monkeypatch,
) -> None:
    observed: list[tuple[str, bool]] = []
    monkeypatch.setattr(story_cleanup.settings, "mvp_tenant_id", None, raising=False)

    mock_db = AsyncMock()
    mock_result = MagicMock(rowcount=3)

    async def fake_execute(*_args, **_kwargs):
        observed.append((get_current_tenant(), get_bypass_rls()))
        return mock_result

    mock_db.execute = fake_execute
    mock_db.commit = AsyncMock()

    ctx = MagicMock()
    ctx.__aenter__ = AsyncMock(return_value=mock_db)
    ctx.__aexit__ = AsyncMock(return_value=None)
    monkeypatch.setattr(story_cleanup, "async_session", lambda: ctx)

    stories_cleanup.main()
    assert observed == [("", True)]
    assert get_current_tenant() == ""
    assert get_bypass_rls() is False
