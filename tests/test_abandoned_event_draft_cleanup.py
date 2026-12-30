"""Tests for removing abandoned unpublished event drafts and their pictures."""

from __future__ import annotations

import asyncio
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import anyio
import anyio.lowlevel
import pytest
import sqlalchemy as sa
from sqlalchemy import event
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.tenant import (
    get_bypass_rls,
    get_current_tenant,
    set_current_tenant,
    tenant_id_ctx,
)
from app.models import Event, EventAttendance, EventFile, News, Tenant
from app.repositories.event_repository import EventRepository
from app.services import event_image_cleanup
from app.services.event_image_cleanup import (
    EVENT_IMAGE_PREFIX,
    cleanup_abandoned_event_drafts,
)
from app.services.storage import StoredObject, _validate_listing_prefix
from app.tasks import cleanups
from tests.helpers.log_events import captured_log_events

NOW = datetime(2030, 1, 10, 12, 0, tzinfo=UTC)


def _event_key(event_id: uuid.UUID, extension: str = "jpg") -> str:
    return f"{EVENT_IMAGE_PREFIX}event_{event_id}_{uuid.uuid4().hex}.{extension}"


class _Backend:
    def __init__(self, objects: list[StoredObject]) -> None:
        self.objects = objects
        self.deleted: list[str] = []
        self.listed: list[tuple[str, int]] = []

    async def list_objects(
        self, prefix: str, *, limit: int, start_after: str | None = None
    ) -> list[StoredObject]:
        _validate_listing_prefix(prefix)
        self.listed.append((prefix, limit))
        if limit <= 0:
            return []
        return [
            obj
            for obj in self.objects
            if obj.key.startswith(prefix)
            and (start_after is None or obj.key > start_after)
        ][:limit]

    async def delete_file(self, file_url: str) -> None:
        self.deleted.append(file_url)


def _draft_data(
    title: str,
    created_at: datetime,
    *,
    is_active: bool = False,
    image_url: str | None = None,
    created_by: uuid.UUID | None = None,
) -> dict[str, object]:
    return {
        "title": title,
        "starts_at": NOW + timedelta(days=3),
        "ends_at": NOW + timedelta(days=3, hours=1),
        "created_at": created_at,
        "is_active": is_active,
        "image_url": image_url,
        "created_by": created_by,
    }


async def _event_ids(db_session: AsyncSession) -> set[uuid.UUID]:
    result = await db_session.execute(sa.select(Event.id))
    return set(result.scalars().all())


@pytest.mark.asyncio
async def test_draft_age_threshold_and_pictures(db_session: AsyncSession) -> None:
    repo = EventRepository(db_session)
    recent_upload = NOW - timedelta(minutes=10)

    young = await repo.create(
        _draft_data("Young draft", NOW - timedelta(hours=23, minutes=59))
    )
    boundary = await repo.create(
        _draft_data("Boundary draft", NOW - timedelta(hours=24))
    )
    old_unlinked = await repo.create(
        _draft_data("Old unlinked", NOW - timedelta(hours=25))
    )
    old_linked = await repo.create(_draft_data("Old linked", NOW - timedelta(hours=25)))
    old_no_pic = await repo.create(
        _draft_data("Old without picture", NOW - timedelta(hours=25))
    )

    key_young = _event_key(young.id)
    key_boundary = _event_key(boundary.id)
    key_old_unlinked = _event_key(old_unlinked.id)
    key_old_linked = _event_key(old_linked.id)
    await repo.update(old_linked.id, {"image_url": f"/api/v1/img/{key_old_linked}"})

    db_session.add(
        EventFile(event_id=old_unlinked.id, file_url="/api/v1/files/event/doc.pdf")
    )
    await db_session.commit()

    backend = _Backend(
        [
            StoredObject(key_young, NOW - timedelta(days=2)),
            StoredObject(key_boundary, recent_upload),
            StoredObject(key_old_unlinked, recent_upload),
            StoredObject(key_old_linked, recent_upload),
        ]
    )

    deleted = await cleanup_abandoned_event_drafts(
        db=db_session,
        backend=backend,
        now=NOW,
    )

    assert deleted == 4
    assert await _event_ids(db_session) == {young.id}
    remaining_files = (
        (
            await db_session.execute(
                sa.select(EventFile).where(EventFile.event_id == old_unlinked.id)
            )
        )
        .scalars()
        .all()
    )
    assert remaining_files == []
    assert set(backend.deleted) == {
        key_boundary,
        key_old_unlinked,
        key_old_linked,
        "/api/v1/files/event/doc.pdf",
    }
    assert key_young not in backend.deleted
    assert old_no_pic.id not in await _event_ids(db_session)


@pytest.mark.asyncio
async def test_switched_off_and_legacy_events_are_never_deleted(
    db_session: AsyncSession,
) -> None:
    repo = EventRepository(db_session)
    old_time = NOW - timedelta(days=5)

    active_then_off = await repo.create(
        _draft_data("Active then hidden", old_time, is_active=True)
    )
    await repo.update(active_then_off.id, {"is_active": False})

    draft_published_then_off = await repo.create(
        _draft_data("Published then hidden", old_time, is_active=False)
    )
    await repo.update(draft_published_then_off.id, {"is_active": True})
    await repo.update(draft_published_then_off.id, {"is_active": False})

    legacy = Event(
        title="Legacy hidden",
        starts_at=NOW + timedelta(days=3),
        ends_at=NOW + timedelta(days=3, hours=1),
        created_at=old_time,
        is_active=False,
        is_published=None,
    )
    db_session.add(legacy)
    await db_session.flush()

    key_active_off = _event_key(active_then_off.id)
    key_pub_off = _event_key(draft_published_then_off.id)
    key_legacy = _event_key(legacy.id)
    await db_session.commit()

    backend = _Backend(
        [
            StoredObject(key_active_off, old_time),
            StoredObject(key_pub_off, old_time),
            StoredObject(key_legacy, old_time),
        ]
    )

    deleted = await cleanup_abandoned_event_drafts(
        db=db_session,
        backend=backend,
        now=NOW,
    )

    assert deleted == 0
    assert backend.deleted == []
    assert await _event_ids(db_session) == {
        active_then_off.id,
        draft_published_then_off.id,
        legacy.id,
    }
    for event_id, expected_published in (
        (active_then_off.id, True),
        (draft_published_then_off.id, True),
        (legacy.id, None),
    ):
        row = await db_session.get(Event, event_id, populate_existing=True)
        assert row is not None
        assert row.is_published is expected_published


@pytest.mark.asyncio
async def test_draft_with_attendance_is_kept(
    db_session: AsyncSession, user_factory
) -> None:
    attendee = await user_factory(is_active=True)
    repo = EventRepository(db_session)
    draft = await repo.create(_draft_data("Attended draft", NOW - timedelta(hours=25)))
    key_attended = _event_key(draft.id)
    db_session.add(
        EventAttendance(
            event_id=draft.id,
            user_id=attendee.id,
            qr_secret=uuid.uuid4().hex,
            qr_hmac=uuid.uuid4().hex,
        )
    )
    await db_session.commit()

    backend = _Backend([StoredObject(key_attended, NOW - timedelta(hours=25))])
    deleted = await cleanup_abandoned_event_drafts(
        db=db_session,
        backend=backend,
        now=NOW,
    )

    assert deleted == 0
    assert backend.deleted == []
    assert await _event_ids(db_session) == {draft.id}
    remaining_attendance = (
        (
            await db_session.execute(
                sa.select(EventAttendance).where(EventAttendance.event_id == draft.id)
            )
        )
        .scalars()
        .all()
    )
    assert len(remaining_attendance) == 1


@pytest.mark.asyncio
async def test_attended_drafts_do_not_starve_newer_abandoned_drafts(
    db_session: AsyncSession, user_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(event_image_cleanup, "_MAX_DRAFTS_PER_RUN", 2)
    attendee = await user_factory(is_active=True)
    repo = EventRepository(db_session)
    older_time = NOW - timedelta(hours=48)
    newer_time = NOW - timedelta(hours=25)

    older_first = await repo.create(_draft_data("Older attended 1", older_time))
    older_second = await repo.create(_draft_data("Older attended 2", older_time))
    newer = await repo.create(_draft_data("Newer abandoned", newer_time))
    older_key_first = _event_key(older_first.id)
    older_key_second = _event_key(older_second.id)
    newer_key = _event_key(newer.id)

    db_session.add_all(
        [
            EventAttendance(
                event_id=older_first.id,
                user_id=attendee.id,
                qr_secret=uuid.uuid4().hex,
                qr_hmac=uuid.uuid4().hex,
            ),
            EventAttendance(
                event_id=older_second.id,
                user_id=attendee.id,
                qr_secret=uuid.uuid4().hex,
                qr_hmac=uuid.uuid4().hex,
            ),
        ]
    )
    await db_session.commit()

    backend = _Backend(
        [
            StoredObject(older_key_first, older_time),
            StoredObject(older_key_second, older_time),
            StoredObject(newer_key, newer_time),
        ]
    )
    deleted = await cleanup_abandoned_event_drafts(
        db=db_session,
        backend=backend,
        now=NOW,
    )

    assert deleted == 1
    assert await _event_ids(db_session) == {older_first.id, older_second.id}
    assert backend.deleted == [newer_key]


@pytest.mark.asyncio
async def test_draft_with_concurrent_attendance_inserted_before_lock_is_kept(
    db_session: AsyncSession, user_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    attendee = await user_factory(is_active=True)
    repo = EventRepository(db_session)
    old_time = NOW - timedelta(hours=25)
    draft = await repo.create(_draft_data("Attended mid-run", old_time))
    draft_id = draft.id
    attendee_id = attendee.id
    key = _event_key(draft_id)
    await db_session.commit()

    real_scalar = db_session.scalar
    race_triggered = False

    async def _wrapped_scalar(stmt, *args, **kwargs):
        nonlocal race_triggered
        if not race_triggered and getattr(stmt, "_for_update_arg", None) is not None:
            race_triggered = True
            db_session.add(
                EventAttendance(
                    event_id=draft_id,
                    user_id=attendee_id,
                    qr_secret=uuid.uuid4().hex,
                    qr_hmac=uuid.uuid4().hex,
                )
            )
            await db_session.commit()
        return await real_scalar(stmt, *args, **kwargs)

    monkeypatch.setattr(db_session, "scalar", _wrapped_scalar)
    backend = _Backend([StoredObject(key, old_time)])

    deleted = await cleanup_abandoned_event_drafts(
        db=db_session,
        backend=backend,
        now=NOW,
    )

    assert race_triggered is True
    assert deleted == 0
    assert backend.deleted == []
    assert await _event_ids(db_session) == {draft_id}
    remaining_attendance = (
        (
            await db_session.execute(
                sa.select(EventAttendance).where(EventAttendance.event_id == draft_id)
            )
        )
        .scalars()
        .all()
    )
    assert len(remaining_attendance) == 1


@pytest.mark.asyncio
async def test_a_cross_tenant_reference_keeps_a_draft_picture(
    db_session: AsyncSession, user_factory
) -> None:
    suffix = uuid.uuid4().hex[:8]
    tenant_a = Tenant(name="Tenant A", slug=f"tenant-a-{suffix}")
    tenant_b = Tenant(name="Tenant B", slug=f"tenant-b-{suffix}")
    db_session.add_all([tenant_a, tenant_b])
    await db_session.flush()

    organizer_a = await user_factory(tenant_id=tenant_a.id, is_active=True)
    organizer_b = await user_factory(tenant_id=tenant_b.id, is_active=True)
    repo = EventRepository(db_session)

    old_time = NOW - timedelta(hours=25)
    draft_a_shared = await repo.create(
        _draft_data("A shared", old_time, created_by=organizer_a.id)
    )
    draft_a_orphan = await repo.create(
        _draft_data("A orphan", old_time, created_by=organizer_a.id)
    )
    draft_b_old = await repo.create(
        _draft_data("B old", old_time, created_by=organizer_b.id)
    )
    draft_b_young = await repo.create(
        _draft_data("B young", NOW - timedelta(hours=2), created_by=organizer_b.id)
    )

    key_shared = _event_key(draft_a_shared.id)
    key_a = _event_key(draft_a_orphan.id)
    key_b = _event_key(draft_b_old.id)
    key_b_young = _event_key(draft_b_young.id)
    db_session.add(News(title="Tenant B news", content=f"/api/v1/img/{key_shared}"))
    await db_session.commit()

    backend = _Backend(
        [
            StoredObject(key_shared, old_time),
            StoredObject(key_a, old_time),
            StoredObject(key_b, old_time),
            StoredObject(key_b_young, NOW - timedelta(hours=2)),
        ]
    )
    deleted = await cleanup_abandoned_event_drafts(
        db=db_session,
        backend=backend,
        now=NOW,
    )

    assert deleted == 3
    assert await _event_ids(db_session) == {draft_b_young.id}
    assert set(backend.deleted) == {key_a, key_b}
    assert key_shared not in backend.deleted
    assert key_b_young not in backend.deleted


@pytest.mark.asyncio
async def test_a_draft_goes_while_row_security_filters_the_session(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def _filtered(_db: AsyncSession) -> str:
        return "row_security_active"

    monkeypatch.setattr(event_image_cleanup, "why_rows_may_be_hidden", _filtered)
    old_time = NOW - timedelta(hours=25)
    draft = await EventRepository(db_session).create(_draft_data("Filtered", old_time))
    key = _event_key(draft.id)
    await db_session.commit()

    backend = _Backend([StoredObject(key, old_time)])
    deleted = await cleanup_abandoned_event_drafts(
        db=db_session, backend=backend, now=NOW
    )

    assert deleted == 1
    assert backend.deleted == [key]
    assert await _event_ids(db_session) == set()


@pytest.mark.asyncio
async def test_an_event_switched_on_by_an_earlier_release_is_no_draft_afterwards(
    db_session: AsyncSession,
) -> None:
    repo = EventRepository(db_session)
    old_time = NOW - timedelta(days=5)
    draft = await repo.create(_draft_data("Switched on by an old pod", old_time))
    # The earlier release does not know the column: it moves only the switch.
    await db_session.execute(
        sa.update(Event).where(Event.id == draft.id).values(is_active=True)
    )
    await db_session.commit()

    await repo.update(draft.id, {"is_active": False})
    await db_session.commit()

    key = _event_key(draft.id)
    backend = _Backend([StoredObject(key, old_time)])
    deleted = await cleanup_abandoned_event_drafts(
        db=db_session, backend=backend, now=NOW
    )

    assert deleted == 0
    assert backend.deleted == []
    assert await _event_ids(db_session) == {draft.id}
    row = await db_session.get(Event, draft.id, populate_existing=True)
    assert row is not None
    assert row.is_published is True


@pytest.mark.asyncio
async def test_draft_published_right_before_or_during_cleanup_is_kept(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = EventRepository(db_session)
    old_time = NOW - timedelta(hours=25)

    published_first = await repo.create(_draft_data("Published early", old_time))
    key_early = _event_key(published_first.id)
    await repo.update(
        published_first.id,
        {"image_url": f"/api/v1/img/{key_early}", "is_active": True},
    )

    raced = await repo.create(_draft_data("Published mid-run", old_time))
    key_raced = _event_key(raced.id)
    await db_session.commit()

    stale = await db_session.get(Event, raced.id)
    assert stale is not None
    assert stale.is_active is False

    real_scalar = db_session.scalar
    race_triggered = False

    async def _wrapped_scalar(stmt, *args, **kwargs):
        nonlocal race_triggered
        if not race_triggered and getattr(stmt, "_for_update_arg", None) is not None:
            race_triggered = True
            await db_session.execute(
                sa.update(Event)
                .where(Event.id == raced.id)
                .values(
                    is_active=True,
                    is_published=True,
                    image_url=f"/api/v1/img/{key_raced}",
                )
            )
            await db_session.commit()
        return await real_scalar(stmt, *args, **kwargs)

    monkeypatch.setattr(db_session, "scalar", _wrapped_scalar)
    backend = _Backend(
        [
            StoredObject(key_early, old_time),
            StoredObject(key_raced, old_time),
        ]
    )

    deleted = await cleanup_abandoned_event_drafts(
        db=db_session,
        backend=backend,
        now=NOW,
    )

    assert race_triggered is True
    assert deleted == 0
    assert backend.deleted == []
    assert await _event_ids(db_session) == {published_first.id, raced.id}
    reloaded = await db_session.get(Event, raced.id, populate_existing=True)
    assert reloaded is not None
    assert reloaded.is_active is True
    assert reloaded.is_published is True


@pytest.mark.asyncio
@pytest.mark.parametrize("enabled", [True, False])
async def test_scheduled_task_runs_draft_cleanup_before_orphan_cleanup(
    enabled: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    order: list[str] = []

    async def _drafts() -> int:
        order.append("drafts")
        return 0

    async def _orphans() -> int:
        order.append("orphans")
        return 0

    monkeypatch.setattr(cleanups, "cleanup_abandoned_event_drafts", _drafts)
    monkeypatch.setattr(cleanups, "cleanup_orphan_event_images", _orphans)
    monkeypatch.setattr(settings, "event_image_cleanup_enabled", enabled)

    await cleanups.cleanup_event_images_task()

    assert order == (["drafts", "orphans"] if enabled else [])


@pytest.mark.asyncio
@pytest.mark.parametrize("tenant", [uuid.uuid4(), None])
async def test_owned_draft_cleanup_session_uses_maintenance_tenant_scope(
    tenant: uuid.UUID | None, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen: list[tuple[str, bool]] = []
    empty_result = SimpleNamespace(
        scalars=lambda: SimpleNamespace(all=lambda: []),
        all=lambda: [],
        scalar_one_or_none=lambda: None,
        scalar_one=lambda: 0,
    )

    def _record(*_args: object, **_kwargs: object) -> object:
        seen.append((get_current_tenant(), get_bypass_rls()))
        return empty_result

    session = MagicMock()
    session.get_bind.return_value.dialect.name = "sqlite"
    session.scalar = AsyncMock(
        side_effect=lambda *_a, **_k: seen.append(
            (get_current_tenant(), get_bypass_rls())
        )
        or None
    )
    session.execute = AsyncMock(side_effect=_record)
    session.scalars = AsyncMock(
        side_effect=lambda *_a, **_k: seen.append(
            (get_current_tenant(), get_bypass_rls())
        )
        or SimpleNamespace(all=lambda: [])
    )
    session.commit = AsyncMock()
    monkeypatch.setattr(settings, "mvp_tenant_id", tenant)

    with patch.object(event_image_cleanup, "async_session") as factory:
        factory.return_value.__aenter__.return_value = session
        deleted = await cleanup_abandoned_event_drafts(backend=_Backend([]), now=NOW)

    assert deleted == 0
    expected = (str(tenant), False) if tenant is not None else ("", True)
    assert seen
    assert all(scope == expected for scope in seen)
    assert (get_current_tenant(), get_bypass_rls()) == ("", False)


@pytest.mark.asyncio
async def test_draft_cleanup_leaves_existing_tenant_context_untouched() -> None:
    tenant = uuid.uuid4()
    token = set_current_tenant(tenant)
    try:
        session = MagicMock()
        session.get_bind.return_value.dialect.name = "sqlite"
        session.scalar = AsyncMock(return_value=None)
        session.execute = AsyncMock(
            return_value=SimpleNamespace(
                scalars=lambda: SimpleNamespace(all=lambda: []),
                all=lambda: [],
            )
        )
        session.scalars = AsyncMock(return_value=SimpleNamespace(all=lambda: []))
        session.commit = AsyncMock()
        with patch.object(event_image_cleanup, "async_session") as factory:
            factory.return_value.__aenter__.return_value = session
            await cleanup_abandoned_event_drafts(backend=_Backend([]), now=NOW)
        assert get_current_tenant() == str(tenant)
    finally:
        tenant_id_ctx.reset(token)


@pytest.mark.asyncio
async def test_draft_cleanup_time_budget_stops_and_logs_remaining(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = EventRepository(db_session)
    old_time = NOW - timedelta(hours=25)
    first = await repo.create(_draft_data("First old draft", old_time))
    second = await repo.create(_draft_data("Second old draft", old_time))
    key_first = _event_key(first.id)
    key_second = _event_key(second.id)
    await db_session.commit()

    clock = [100.0]
    monkeypatch.setattr(event_image_cleanup, "monotonic", lambda: clock[0])

    class _SlowBackend(_Backend):
        async def delete_file(self, file_url: str) -> None:
            await super().delete_file(file_url)
            if len(self.deleted) == 1:
                clock[0] = 100.0 + event_image_cleanup._DRAFT_NEW_BATCHES_WITHIN_S + 0.1

    backend = _SlowBackend(
        [
            StoredObject(key_first, old_time),
            StoredObject(key_second, old_time),
        ]
    )

    with captured_log_events(event_image_cleanup) as events:
        deleted = await cleanup_abandoned_event_drafts(
            db=db_session,
            backend=backend,
            now=NOW,
        )

    assert deleted == 1
    assert len(backend.deleted) == 1
    assert len(await _event_ids(db_session)) == 1
    assert any(
        entry.get("event") == "abandoned_event_draft_cleanup_out_of_time"
        and entry.get("log_level") == "warning"
        and entry.get("remaining") == 1
        for entry in events
    )


@pytest.mark.asyncio
async def test_abandoned_draft_deletes_unreferenced_event_files_and_keeps_shared(
    db_session: AsyncSession,
) -> None:
    repo = EventRepository(db_session)
    old_time = NOW - timedelta(hours=25)
    unique_file_url = "event_files/unique_draft_doc.pdf"
    shared_file_url = "event_files/shared_doc.pdf"

    draft = await repo.create(_draft_data("Draft with files", old_time))
    other = await repo.create(
        _draft_data("Active event with shared file", old_time, is_active=True)
    )
    db_session.add_all(
        [
            EventFile(event_id=draft.id, file_url=unique_file_url),
            EventFile(event_id=draft.id, file_url=shared_file_url),
            EventFile(event_id=other.id, file_url=shared_file_url),
        ]
    )
    await db_session.commit()

    backend = _Backend([])
    deleted = await cleanup_abandoned_event_drafts(
        db=db_session,
        backend=backend,
        now=NOW,
    )

    assert deleted == 1
    assert await _event_ids(db_session) == {other.id}
    remaining_files = (await db_session.execute(sa.select(EventFile))).scalars().all()
    assert [(item.event_id, item.file_url) for item in remaining_files] == [
        (other.id, shared_file_url)
    ]
    assert unique_file_url in backend.deleted
    assert shared_file_url not in backend.deleted


@pytest.mark.asyncio
async def test_abandoned_draft_keeps_event_file_referenced_under_alternate_url_or_other_table(
    db_session: AsyncSession,
) -> None:
    repo = EventRepository(db_session)
    old_time = NOW - timedelta(hours=25)
    draft_shared_url = "/static/event_files/event_shared_abcd1234.pdf"
    live_shared_url = "event_files/event_shared_abcd1234.pdf"
    draft_news_url = "/static/event_files/event_news_ef567890.pdf"

    draft_alt = await repo.create(_draft_data("Draft with alternate url", old_time))
    live = await repo.create(
        _draft_data("Live event with shared file", old_time, is_active=True)
    )
    draft_news = await repo.create(
        _draft_data("Draft with news-referenced file", old_time)
    )
    db_session.add_all(
        [
            EventFile(event_id=draft_alt.id, file_url=draft_shared_url),
            EventFile(event_id=live.id, file_url=live_shared_url),
            EventFile(event_id=draft_news.id, file_url=draft_news_url),
            News(
                title="News referencing event file",
                content="See event_news_ef567890.pdf for details.",
            ),
        ]
    )
    await db_session.commit()

    backend = _Backend([])
    deleted = await cleanup_abandoned_event_drafts(
        db=db_session,
        backend=backend,
        now=NOW,
    )

    assert deleted == 2
    assert await _event_ids(db_session) == {live.id}
    remaining_files = (await db_session.execute(sa.select(EventFile))).scalars().all()
    assert [(item.event_id, item.file_url) for item in remaining_files] == [
        (live.id, live_shared_url)
    ]
    assert draft_shared_url not in backend.deleted
    assert draft_news_url not in backend.deleted


@pytest.mark.asyncio
async def test_abandoned_draft_keeps_escaped_or_encoded_event_file_references(
    db_session: AsyncSession,
) -> None:
    repo = EventRepository(db_session)
    old_time = NOW - timedelta(hours=25)

    suffix_a = "a" * 16 + "0" * 16
    suffix_b = "b" * 16 + "1" * 16
    uuid_a = "11111111-1111-4111-8111-111111111111"
    uuid_b = "22222222-2222-4222-8222-222222222222"
    url_a = f"/static/event_files/event_{uuid_a}_{suffix_a}.pdf"
    url_b = f"/static/event_files/event%5F{uuid_b}%5F{suffix_b}.pdf"

    draft_a = await repo.create(_draft_data("Draft with escaped ref", old_time))
    draft_b = await repo.create(_draft_data("Draft with encoded url", old_time))
    db_session.add_all(
        [
            EventFile(event_id=draft_a.id, file_url=url_a),
            EventFile(event_id=draft_b.id, file_url=url_b),
            News(
                title="Escaped and encoded links",
                content=(
                    rf"First event\_{uuid_a}\_{suffix_a}.pdf "
                    f"and second event_{uuid_b}_{suffix_b}.pdf."
                ),
            ),
        ]
    )
    await db_session.commit()

    backend = _Backend([])
    deleted = await cleanup_abandoned_event_drafts(
        db=db_session, backend=backend, now=NOW
    )

    assert deleted == 2
    assert url_a not in backend.deleted
    assert url_b not in backend.deleted


@pytest.mark.asyncio
async def test_abandoned_draft_deletes_event_files_via_single_returning_statement(
    db_session: AsyncSession,
) -> None:
    repo = EventRepository(db_session)
    old_time = NOW - timedelta(hours=25)
    file_url = "/static/event_files/event_only_12345678.pdf"

    draft = await repo.create(_draft_data("Draft with one file", old_time))
    db_session.add(EventFile(event_id=draft.id, file_url=file_url))
    await db_session.commit()

    bind = db_session.bind
    assert bind is not None
    sync_engine = bind.sync_engine
    statements: list[str] = []

    def _capture(
        _conn: object,
        _cursor: object,
        statement: str,
        _parameters: object,
        _context: object,
        _executemany: object,
    ) -> None:
        statements.append(statement)

    backend = _Backend([])
    event.listen(sync_engine, "before_cursor_execute", _capture)
    try:
        deleted = await cleanup_abandoned_event_drafts(
            db=db_session,
            backend=backend,
            now=NOW,
        )
    finally:
        event.remove(sync_engine, "before_cursor_execute", _capture)

    assert deleted == 1
    assert await _event_ids(db_session) == set()
    normalized = [" ".join(stmt.lower().split()) for stmt in statements]
    assert not any(
        stmt.startswith("select ")
        and "from event_files" in stmt
        and "union all" not in stmt
        for stmt in normalized
    )
    delete_event_file_stmts = [
        stmt for stmt in normalized if stmt.startswith("delete from event_files")
    ]
    assert len(delete_event_file_stmts) == 1
    assert "returning" in delete_event_file_stmts[0]
    assert file_url in backend.deleted


@pytest.mark.asyncio
async def test_abandoned_draft_closes_db_transaction_before_storage_io(
    db_session: AsyncSession,
) -> None:
    repo = EventRepository(db_session)
    old_time = NOW - timedelta(hours=25)
    draft = await repo.create(_draft_data("Draft with image and file", old_time))
    image_key = _event_key(draft.id, extension="png")
    file_url = "/static/event_files/event_tx_closed_12345678.pdf"
    db_session.add(EventFile(event_id=draft.id, file_url=file_url))
    await db_session.commit()

    list_objects_in_tx: list[bool] = []
    delete_file_in_tx: list[bool] = []

    class _TxRecordingBackend(_Backend):
        async def list_objects(
            self, prefix: str, *, limit: int, start_after: str | None = None
        ) -> list[StoredObject]:
            list_objects_in_tx.append(db_session.in_transaction())
            return await super().list_objects(
                prefix, limit=limit, start_after=start_after
            )

        async def delete_file(self, target_url: str) -> None:
            delete_file_in_tx.append(db_session.in_transaction())
            await super().delete_file(target_url)

    backend = _TxRecordingBackend([StoredObject(image_key, old_time)])
    deleted = await cleanup_abandoned_event_drafts(
        db=db_session,
        backend=backend,
        now=NOW,
    )

    assert deleted == 1
    assert set(backend.deleted) == {image_key, file_url}
    assert list_objects_in_tx == [False]
    assert delete_file_in_tx == [False, False]
    assert not db_session.in_transaction()


@pytest.mark.asyncio
async def test_abandoned_draft_handles_value_error_on_delete_and_continues(
    db_session: AsyncSession,
) -> None:
    repo = EventRepository(db_session)
    old_time = NOW - timedelta(hours=25)
    bad_file_url = "/static/event_files/event_bad_11111111.pdf"
    good_file_url = "/static/event_files/event_good_22222222.pdf"

    draft1 = await repo.create(_draft_data("First draft bad url", old_time))
    draft2 = await repo.create(_draft_data("Second draft good url", old_time))
    db_session.add_all(
        [
            EventFile(event_id=draft1.id, file_url=bad_file_url),
            EventFile(event_id=draft2.id, file_url=good_file_url),
        ]
    )
    await db_session.commit()

    class _PartialValueErrorBackend(_Backend):
        async def delete_file(self, file_url: str) -> None:
            if file_url == bad_file_url:
                raise ValueError("bad url")
            await super().delete_file(file_url)

    backend = _PartialValueErrorBackend([])
    with captured_log_events(event_image_cleanup) as events:
        deleted = await cleanup_abandoned_event_drafts(
            db=db_session,
            backend=backend,
            now=NOW,
        )

    assert deleted == 2
    assert await _event_ids(db_session) == set()
    assert good_file_url in backend.deleted
    assert any(
        entry.get("event") == "abandoned_event_draft_file_delete_failed"
        and entry.get("log_level") == "warning"
        and entry.get("event_id") == str(draft1.id)
        and entry.get("error_type") == "ValueError"
        for entry in events
    )


@pytest.mark.asyncio
async def test_abandoned_draft_is_absent_from_session_identity_map_after_delete(
    db_session: AsyncSession,
) -> None:
    repo = EventRepository(db_session)
    old_time = NOW - timedelta(hours=25)
    draft = await repo.create(_draft_data("Draft cached in identity map", old_time))
    await db_session.commit()

    cached = await db_session.get(Event, draft.id)
    assert cached is not None

    backend = _Backend([])
    deleted = await cleanup_abandoned_event_drafts(
        db=db_session,
        backend=backend,
        now=NOW,
    )

    assert deleted == 1
    assert await db_session.get(Event, draft.id) is None


@pytest.mark.asyncio
async def test_draft_cleanup_reaches_draft_image_behind_five_thousand_live_ones(
    db_session: AsyncSession,
) -> None:
    draft = await EventRepository(db_session).create(
        _draft_data("Old draft", NOW - timedelta(hours=25))
    )
    draft_key = _event_key(draft.id)
    await db_session.commit()

    live_keys = [
        f"{EVENT_IMAGE_PREFIX}event_00000000-0000-7000-8000-{i:012x}_{i:032x}.jpg"
        for i in range(1, 5006)
    ]
    objects = sorted(
        [
            *(StoredObject(key, NOW - timedelta(days=2)) for key in live_keys),
            StoredObject(draft_key, NOW - timedelta(minutes=10)),
        ],
        key=lambda obj: obj.key,
    )
    assert objects[-1].key == draft_key

    backend = _Backend(objects)
    deleted = await cleanup_abandoned_event_drafts(
        db=db_session,
        backend=backend,
        now=NOW,
    )

    assert deleted == 1
    assert backend.deleted == [draft_key]


@pytest.mark.asyncio
async def test_draft_cleanup_respects_matched_image_cap(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(event_image_cleanup, "_MAX_OBJECTS_PER_RUN", 2)
    draft = await EventRepository(db_session).create(
        _draft_data("Draft with three images", NOW - timedelta(hours=25))
    )
    await db_session.commit()
    keys = sorted(_event_key(draft.id) for _ in range(3))
    backend = _Backend([StoredObject(key, NOW - timedelta(hours=25)) for key in keys])

    deleted = await cleanup_abandoned_event_drafts(
        db=db_session,
        backend=backend,
        now=NOW,
    )

    assert deleted == 1
    assert len(backend.deleted) == 2
    assert len(backend.listed) == 1


@pytest.mark.asyncio
async def test_draft_cleanup_stops_at_empty_page_after_exact_page_multiple(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(event_image_cleanup, "_MAX_OBJECTS_PER_RUN", 2)
    await EventRepository(db_session).create(
        _draft_data("Draft without images", NOW - timedelta(hours=25))
    )
    await db_session.commit()
    other_keys = sorted((_event_key(uuid.uuid4()), _event_key(uuid.uuid4())))
    backend = _Backend(
        [StoredObject(key, NOW - timedelta(hours=25)) for key in other_keys]
    )

    deleted = await cleanup_abandoned_event_drafts(
        db=db_session,
        backend=backend,
        now=NOW,
    )

    assert deleted == 1
    assert backend.deleted == []
    assert len(backend.listed) == 2


@pytest.mark.asyncio
async def test_draft_cleanup_ends_loop_after_one_full_page_and_empty_next_page(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(event_image_cleanup, "_MAX_OBJECTS_PER_RUN", 2)
    draft = await EventRepository(db_session).create(
        _draft_data("Draft with one image", NOW - timedelta(hours=25))
    )
    await db_session.commit()
    draft_key = _event_key(draft.id)
    other_key = _event_key(uuid.uuid4())
    keys = sorted((draft_key, other_key))
    calls: list[tuple[str, int, str | None]] = []

    class _RecordingListBackend(_Backend):
        async def list_objects(
            self, prefix: str, *, limit: int, start_after: str | None = None
        ) -> list[StoredObject]:
            calls.append((prefix, limit, start_after))
            return await super().list_objects(
                prefix, limit=limit, start_after=start_after
            )

    backend = _RecordingListBackend(
        [StoredObject(key, NOW - timedelta(hours=25)) for key in keys]
    )

    deleted = await cleanup_abandoned_event_drafts(
        db=db_session,
        backend=backend,
        now=NOW,
    )

    assert deleted == 1
    assert backend.deleted == [draft_key]
    assert calls == [(EVENT_IMAGE_PREFIX, 2, None), (EVENT_IMAGE_PREFIX, 2, keys[1])]


@pytest.mark.asyncio
async def test_draft_cleanup_ignores_foreign_and_non_canonical_listing_entries(
    db_session: AsyncSession,
) -> None:
    await EventRepository(db_session).create(
        _draft_data("Draft with unrelated listing entries", NOW - timedelta(hours=25))
    )
    await db_session.commit()

    class _RawListBackend(_Backend):
        async def list_objects(
            self, prefix: str, *, limit: int, start_after: str | None = None
        ) -> list[StoredObject]:
            return [
                obj
                for obj in self.objects
                if start_after is None or obj.key > start_after
            ][:limit]

    backend = _RawListBackend(
        [
            StoredObject("other/not_event.jpg", NOW - timedelta(days=2)),
            StoredObject(f"{EVENT_IMAGE_PREFIX}notes.txt", NOW - timedelta(days=2)),
        ]
    )

    deleted = await cleanup_abandoned_event_drafts(
        db=db_session,
        backend=backend,
        now=NOW,
    )

    assert deleted == 1
    assert backend.deleted == []


@pytest.mark.asyncio
async def test_draft_cleanup_stops_listing_when_deadline_expires(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    draft = await EventRepository(db_session).create(
        _draft_data("Old draft", NOW - timedelta(hours=25))
    )
    await db_session.commit()
    keys = sorted([_event_key(uuid.uuid4()) for _ in range(2)] + [_event_key(draft.id)])
    calls: list[str | None] = []

    class _CountingBackend(_Backend):
        async def list_objects(
            self, prefix: str, *, limit: int, start_after: str | None = None
        ) -> list[StoredObject]:
            calls.append(start_after)
            return await super().list_objects(
                prefix, limit=limit, start_after=start_after
            )

    monkeypatch.setattr(event_image_cleanup, "_MAX_OBJECTS_PER_RUN", 2)
    clock = iter([0.0, 1.0, 6.0, 6.0, 6.0])
    monkeypatch.setattr(event_image_cleanup, "monotonic", lambda: next(clock))

    await cleanup_abandoned_event_drafts(
        db=db_session,
        backend=_CountingBackend(
            [StoredObject(key, NOW - timedelta(days=2)) for key in keys]
        ),
        now=NOW,
    )
    assert calls == [None]


@pytest.mark.asyncio
async def test_draft_cleanup_batches_reference_scans_and_keeps_referenced_pdf(
    db_session: AsyncSession,
) -> None:
    draft = await EventRepository(db_session).create(
        _draft_data("Draft with many files", NOW - timedelta(hours=25))
    )
    await db_session.flush()
    image_keys = [_event_key(draft.id) for _ in range(3)]
    pdf_urls = [
        f"/static/event_files/event_{draft.id}_{uuid.uuid4().hex}.pdf" for _ in range(3)
    ]
    kept_pdf = pdf_urls[0]
    db_session.add_all(EventFile(event_id=draft.id, file_url=url) for url in pdf_urls)
    db_session.add(News(title="Keeps PDF", content=f"Attachment {kept_pdf}"))
    await db_session.commit()

    ref_scans = 0

    def _count_ref_scans(
        conn, cursor, statement, parameters, context, executemany
    ) -> None:
        nonlocal ref_scans
        del conn, cursor, parameters, context, executemany
        if statement.count("UNION ALL") >= 2:
            ref_scans += 1

    sync_engine = db_session.get_bind()
    event.listen(sync_engine, "before_cursor_execute", _count_ref_scans)
    try:
        backend = _Backend(
            [StoredObject(key, NOW - timedelta(days=2)) for key in image_keys]
        )
        deleted = await cleanup_abandoned_event_drafts(
            db=db_session, backend=backend, now=NOW
        )
    finally:
        event.remove(sync_engine, "before_cursor_execute", _count_ref_scans)

    assert deleted == 1
    assert ref_scans == 1
    assert kept_pdf not in backend.deleted
    assert set(backend.deleted) == set(image_keys) | set(pdf_urls[1:])


@pytest.mark.asyncio
async def test_draft_cleanup_handles_empty_needle_and_all_referenced_files(
    db_session: AsyncSession,
) -> None:
    empty_draft = await EventRepository(db_session).create(
        _draft_data("Draft with blank url needle", NOW - timedelta(hours=25))
    )
    all_ref_draft = await EventRepository(db_session).create(
        _draft_data("Draft with all files referenced", NOW - timedelta(hours=25))
    )
    await db_session.flush()
    db_session.add(EventFile(event_id=empty_draft.id, file_url="   "))
    ref_pdf = f"/static/event_files/event_{all_ref_draft.id}_{uuid.uuid4().hex}.pdf"
    db_session.add(EventFile(event_id=all_ref_draft.id, file_url=ref_pdf))
    db_session.add(News(title="Keeps all", content=f"Link {ref_pdf}"))
    await db_session.commit()

    backend = _Backend([])
    deleted = await cleanup_abandoned_event_drafts(
        db=db_session, backend=backend, now=NOW
    )

    assert deleted == 2
    assert backend.deleted == []


@pytest.mark.asyncio
async def test_referenced_needles_batches_large_needle_sets(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.services.event_image_cleanup import _referenced_needles

    db_session.add_all(
        [
            News(title="First", content="ref needle_0000"),
            News(title="Last", content="ref needle_0104"),
        ]
    )
    await db_session.commit()

    calls = 0
    original_stream = db_session.stream_scalars

    async def _counted_stream(statement):
        nonlocal calls
        calls += 1
        return await original_stream(statement)

    monkeypatch.setattr(db_session, "stream_scalars", _counted_stream)

    needles = {f"needle_{i:04d}" for i in range(105)}
    found = await _referenced_needles(db_session, needles)

    assert found == {"needle_0000", "needle_0104"}
    assert calls == 2


@pytest.mark.asyncio
async def test_referenced_needles_closes_stream_on_early_match(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from unittest.mock import AsyncMock

    from app.services.event_image_cleanup import _referenced_needles

    closed = AsyncMock()

    class _FakeScalarResult:
        def __init__(self, items: list[str]) -> None:
            self._items = iter(items)

        def __aiter__(self):
            return self

        async def __anext__(self) -> str:
            try:
                return next(self._items)
            except StopIteration as exc:
                raise StopAsyncIteration from exc

        async def close(self) -> None:
            await closed()

    async def _fake_stream(_statement):
        return _FakeScalarResult(["contains needle_0000", "unused row"])

    monkeypatch.setattr(db_session, "stream_scalars", _fake_stream)

    found = await _referenced_needles(db_session, {"needle_0000"})

    assert found == {"needle_0000"}
    closed.assert_awaited_once()


@pytest.mark.asyncio
async def test_find_unreferenced_event_images_breaks_on_stuck_cursor(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.services.event_image_cleanup import find_unreferenced_event_images

    event_id = uuid.uuid4()
    key_a, key_b = sorted([_event_key(event_id), _event_key(event_id)])
    page = [
        StoredObject(key_a, NOW - timedelta(days=2)),
        StoredObject(key_b, NOW - timedelta(days=2)),
    ]
    calls: list[str | None] = []

    class _StuckBackend:
        async def list_objects(
            self, prefix: str, *, limit: int, start_after: str | None = None
        ) -> list[StoredObject]:
            del prefix, limit
            if len(calls) >= 2:
                raise AssertionError("list_objects called after stuck cursor")
            calls.append(start_after)
            return page

    monkeypatch.setattr(event_image_cleanup, "_MAX_OBJECTS_PER_RUN", 2)

    found = await find_unreferenced_event_images(
        db_session,
        _StuckBackend(),
        cutoff=NOW - timedelta(hours=1),
        limit=10,
    )

    assert calls == [None, key_b]
    assert {item.key for item in found} == {key_a, key_b}


@pytest.mark.asyncio
async def test_cleanup_abandoned_event_drafts_breaks_on_stuck_cursor(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    await EventRepository(db_session).create(
        _draft_data("Draft with stuck listing", NOW - timedelta(hours=25))
    )
    await db_session.commit()

    other_event_id = uuid.uuid4()
    key_a, key_b = sorted([_event_key(other_event_id), _event_key(other_event_id)])
    page = [
        StoredObject(key_a, NOW - timedelta(days=2)),
        StoredObject(key_b, NOW - timedelta(days=2)),
    ]
    calls: list[str | None] = []

    class _StuckBackend:
        async def list_objects(
            self, prefix: str, *, limit: int, start_after: str | None = None
        ) -> list[StoredObject]:
            del prefix, limit
            if len(calls) >= 2:
                raise AssertionError("list_objects called after stuck cursor")
            calls.append(start_after)
            return page

        async def delete_file(self, file_url: str) -> None:
            del file_url

    monkeypatch.setattr(event_image_cleanup, "_MAX_OBJECTS_PER_RUN", 2)

    deleted = await cleanup_abandoned_event_drafts(
        db=db_session,
        backend=_StuckBackend(),
        now=NOW,
    )

    assert deleted == 1
    assert calls == [None, key_b]


@pytest.mark.asyncio
async def test_find_unreferenced_event_images_times_out_slow_list_objects(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.services.event_image_cleanup import find_unreferenced_event_images

    never_set = asyncio.Event()
    listed = False
    now_monotonic = 104.95

    class _SlowBackend:
        async def list_objects(
            self, prefix: str, *, limit: int, start_after: str | None = None
        ) -> list[StoredObject]:
            nonlocal listed, now_monotonic
            del prefix, limit, start_after
            listed = True
            try:
                await never_set.wait()
            finally:
                now_monotonic = 105.01
            return []

    monkeypatch.setattr(event_image_cleanup, "monotonic", lambda: now_monotonic)

    async with asyncio.timeout(1.0):
        found = await find_unreferenced_event_images(
            db_session,
            _SlowBackend(),
            cutoff=NOW - timedelta(hours=1),
            limit=10,
            deadline=105.0,
        )

    assert listed is True
    assert found == []


@pytest.mark.asyncio
async def test_cleanup_abandoned_event_drafts_times_out_slow_list_objects(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    await EventRepository(db_session).create(
        _draft_data("Draft with slow listing", NOW - timedelta(hours=25))
    )
    await db_session.commit()

    never_set = asyncio.Event()
    listed = False
    first_call = True
    now_monotonic = 100.0

    def _monotonic() -> float:
        nonlocal first_call, now_monotonic
        if first_call:
            first_call = False
            started = now_monotonic
            now_monotonic = (
                100.0 + event_image_cleanup._DRAFT_NEW_BATCHES_WITHIN_S - 0.05
            )
            return started
        return now_monotonic

    class _SlowBackend:
        async def list_objects(
            self, prefix: str, *, limit: int, start_after: str | None = None
        ) -> list[StoredObject]:
            nonlocal listed, now_monotonic
            del prefix, limit, start_after
            listed = True
            try:
                await never_set.wait()
            finally:
                now_monotonic = (
                    100.0 + event_image_cleanup._DRAFT_NEW_BATCHES_WITHIN_S + 0.01
                )
            return []

        async def delete_file(self, file_url: str) -> None:
            del file_url

    monkeypatch.setattr(event_image_cleanup, "monotonic", _monotonic)

    async with asyncio.timeout(1.0):
        deleted = await cleanup_abandoned_event_drafts(
            db=db_session,
            backend=_SlowBackend(),
            now=NOW,
        )

    assert listed is True
    assert deleted == 0


@pytest.mark.asyncio
async def test_without_references_closes_stream_on_exception(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.services.event_image_cleanup import _without_references

    closed = AsyncMock()

    class _FailingScalarResult:
        def __aiter__(self):
            return self

        async def __anext__(self) -> str:
            raise RuntimeError("stream failed")

        async def close(self) -> None:
            await closed()

    async def _fake_stream(_statement):
        return _FailingScalarResult()

    monkeypatch.setattr(db_session, "stream_scalars", _fake_stream)

    candidates = [StoredObject(_event_key(uuid.uuid4()), NOW - timedelta(days=2))]
    with pytest.raises(RuntimeError, match="stream failed"):
        await _without_references(db_session, candidates)

    closed.assert_awaited_once()


@pytest.mark.asyncio
async def test_without_references_closes_stream_under_cancel_scope(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.services.event_image_cleanup import _without_references

    closed = AsyncMock()
    close_completed = False

    with anyio.CancelScope() as cancel_scope:

        class _CancellingScalarResult:
            def __aiter__(self):
                return self

            async def __anext__(self) -> str:
                cancel_scope.cancel()
                await anyio.lowlevel.checkpoint()
                return ""

            async def close(self) -> None:
                nonlocal close_completed
                await anyio.lowlevel.checkpoint()
                close_completed = True
                await closed()

        async def _fake_stream(_statement):
            return _CancellingScalarResult()

        monkeypatch.setattr(db_session, "stream_scalars", _fake_stream)

        candidates = [StoredObject(_event_key(uuid.uuid4()), NOW - timedelta(days=2))]
        await _without_references(db_session, candidates)

    assert cancel_scope.cancelled_caught
    assert close_completed is True
    closed.assert_awaited_once()


@pytest.mark.asyncio
async def test_referenced_needles_closes_stream_on_exception(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.services.event_image_cleanup import _referenced_needles

    closed = AsyncMock()

    class _FailingScalarResult:
        def __aiter__(self):
            return self

        async def __anext__(self) -> str:
            raise RuntimeError("stream failed")

        async def close(self) -> None:
            await closed()

    async def _fake_stream(_statement):
        return _FailingScalarResult()

    monkeypatch.setattr(db_session, "stream_scalars", _fake_stream)

    with pytest.raises(RuntimeError, match="stream failed"):
        await _referenced_needles(db_session, {"needle_0000"})

    closed.assert_awaited_once()


@pytest.mark.asyncio
async def test_referenced_needles_closes_stream_under_cancel_scope(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.services.event_image_cleanup import _referenced_needles

    closed = AsyncMock()
    close_completed = False

    with anyio.CancelScope() as cancel_scope:

        class _CancellingScalarResult:
            def __aiter__(self):
                return self

            async def __anext__(self) -> str:
                cancel_scope.cancel()
                await anyio.lowlevel.checkpoint()
                return ""

            async def close(self) -> None:
                nonlocal close_completed
                await anyio.lowlevel.checkpoint()
                close_completed = True
                await closed()

        async def _fake_stream(_statement):
            return _CancellingScalarResult()

        monkeypatch.setattr(db_session, "stream_scalars", _fake_stream)

        await _referenced_needles(db_session, {"needle_0000"})

    assert cancel_scope.cancelled_caught
    assert close_completed is True
    closed.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("needle_count", "expected_calls"),
    [(100, 1), (101, 2)],
)
async def test_referenced_needles_batch_boundary(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    needle_count: int,
    expected_calls: int,
) -> None:
    from app.services.event_image_cleanup import _reference_tables, _referenced_needles

    dialect = db_session.get_bind().dialect.name
    assert len(_reference_tables(dialect)) <= 100

    last_needle = f"needle_{needle_count - 1:04d}"
    db_session.add_all(
        [
            News(title="First", content="ref needle_0000"),
            News(title="Last", content=f"ref {last_needle}"),
        ]
    )
    await db_session.commit()

    calls = 0
    original_stream = db_session.stream_scalars

    async def _counted_stream(statement):
        nonlocal calls
        calls += 1
        return await original_stream(statement)

    monkeypatch.setattr(db_session, "stream_scalars", _counted_stream)

    needles = {f"needle_{i:04d}" for i in range(needle_count)}
    found = await _referenced_needles(db_session, needles)

    assert found == {"needle_0000", last_needle}
    assert calls == expected_calls
