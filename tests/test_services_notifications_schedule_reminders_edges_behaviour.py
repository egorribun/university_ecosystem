"""Edge behaviour of schedule reminder time resolution and recipient scoping."""

from __future__ import annotations

import datetime as dt
import uuid
from types import SimpleNamespace
from typing import Protocol
from zoneinfo import ZoneInfo

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Group, User
from app.models.tenant import Tenant
from app.services.notifications import schedule_reminders


class _UserFactory(Protocol):
    async def __call__(
        self,
        *,
        role: str = "student",
        is_active: bool = True,
        group_id: uuid.UUID | None = None,
    ) -> User: ...


@pytest.mark.parametrize(
    "schedule",
    [
        SimpleNamespace(weekday="monday", parity="both"),
        SimpleNamespace(weekday="monday", parity="both", start_time=None),
        SimpleNamespace(weekday="monday", parity="both", start_time=dt.time(9, 30)),
        SimpleNamespace(weekday="monday", parity="both", start_time="09:30"),
        SimpleNamespace(weekday="monday", parity="both", start_time=930),
    ],
)
def test_resolve_schedule_occurrence_rejects_missing_and_non_datetime_starts(
    schedule: SimpleNamespace,
) -> None:
    istanbul = ZoneInfo("Europe/Istanbul")

    resolved = schedule_reminders._resolve_schedule_occurrence(
        schedule, dt.date(2026, 1, 5), istanbul
    )

    assert resolved is None


def test_resolve_schedule_occurrence_uses_wall_time_and_normalizes_dst_fold() -> None:
    istanbul = ZoneInfo("Europe/Istanbul")
    source_offset = dt.timezone(dt.timedelta(hours=5, minutes=30))
    aware_ref = SimpleNamespace(
        start_time=dt.datetime(1970, 1, 1, 9, 45, 15, 250000, tzinfo=source_offset)
    )

    aware_resolved = schedule_reminders._resolve_schedule_occurrence(
        aware_ref, dt.date(2026, 1, 5), istanbul
    )
    assert aware_resolved == dt.datetime(2026, 1, 5, 9, 45, 15, 250000, tzinfo=istanbul)
    assert aware_resolved is not None
    assert aware_resolved.astimezone(dt.UTC) == dt.datetime(
        2026, 1, 5, 6, 45, 15, 250000, tzinfo=dt.UTC
    )

    naive_ref = SimpleNamespace(start_time=dt.datetime(1970, 1, 5, 14, 10))
    naive_resolved = schedule_reminders._resolve_schedule_occurrence(
        naive_ref, dt.date(2026, 1, 5), istanbul
    )
    assert naive_resolved == dt.datetime(2026, 1, 5, 14, 10, tzinfo=istanbul)

    new_york = ZoneInfo("America/New_York")
    gap_ref = SimpleNamespace(start_time=dt.datetime(1970, 1, 4, 2, 30, tzinfo=dt.UTC))
    assert (
        schedule_reminders._resolve_schedule_occurrence(
            gap_ref, dt.date(2026, 3, 8), new_york
        )
        is None
    )

    # Sunday 2026-11-01 01:30 repeats in New York; keep the first (EDT) instant.
    second_fold_ref = SimpleNamespace(
        start_time=dt.datetime(1970, 1, 4, 1, 30, tzinfo=new_york, fold=1)
    )
    folded = schedule_reminders._resolve_schedule_occurrence(
        second_fold_ref, dt.date(2026, 11, 1), new_york
    )
    assert folded is not None
    assert folded.fold == 0
    assert folded.utcoffset() == dt.timedelta(hours=-4)
    assert folded.astimezone(dt.UTC) == dt.datetime(2026, 11, 1, 5, 30, tzinfo=dt.UTC)


def test_schedule_occurrence_in_window_handles_missing_fields_and_parity() -> None:
    istanbul = ZoneInfo("Europe/Istanbul")
    # 2026-01-05 is Monday of ISO week 2 (even); 2026-01-12 is ISO week 3 (odd).
    even_now = dt.datetime(2026, 1, 4, 23, 55, tzinfo=dt.UTC)
    even_end = dt.datetime(2026, 1, 5, 0, 5, tzinfo=dt.UTC)
    odd_now = dt.datetime(2026, 1, 11, 23, 55, tzinfo=dt.UTC)
    odd_end = dt.datetime(2026, 1, 12, 0, 5, tzinfo=dt.UTC)
    ref_time = dt.datetime(1970, 1, 5, 3, 0, tzinfo=dt.UTC)

    missing_start = SimpleNamespace(weekday="monday", parity="both")
    missing_weekday = SimpleNamespace(parity="both", start_time=ref_time)
    assert (
        schedule_reminders._schedule_occurrence_in_window(
            missing_start,
            now_utc=even_now,
            window_end_utc=even_end,
            campus_timezone=istanbul,
        )
        is None
    )
    assert (
        schedule_reminders._schedule_occurrence_in_window(
            missing_weekday,
            now_utc=even_now,
            window_end_utc=even_end,
            campus_timezone=istanbul,
        )
        is None
    )

    expected_even = dt.datetime(2026, 1, 5, 3, 0, tzinfo=istanbul)
    for weekday, parity in [
        ("  MoNdAy  ", "  EvEn "),
        (" 0 ", ""),
        ("monday", None),
        ("monday", "   "),
    ]:
        lesson = SimpleNamespace(weekday=weekday, parity=parity, start_time=ref_time)
        assert (
            schedule_reminders._schedule_occurrence_in_window(
                lesson,
                now_utc=even_now,
                window_end_utc=even_end,
                campus_timezone=istanbul,
            )
            == expected_even
        )

    odd_lesson = SimpleNamespace(weekday="monday", parity="odd", start_time=ref_time)
    assert (
        schedule_reminders._schedule_occurrence_in_window(
            odd_lesson,
            now_utc=even_now,
            window_end_utc=even_end,
            campus_timezone=istanbul,
        )
        is None
    )
    assert schedule_reminders._schedule_occurrence_in_window(
        odd_lesson,
        now_utc=odd_now,
        window_end_utc=odd_end,
        campus_timezone=istanbul,
    ) == dt.datetime(2026, 1, 12, 3, 0, tzinfo=istanbul)

    new_york = ZoneInfo("America/New_York")
    folded_lesson = SimpleNamespace(
        weekday="sunday",
        parity="both",
        start_time=dt.datetime(1970, 1, 4, 1, 30, tzinfo=new_york, fold=1),
    )
    first_window_hit = schedule_reminders._schedule_occurrence_in_window(
        folded_lesson,
        now_utc=dt.datetime(2026, 11, 1, 5, 25, tzinfo=dt.UTC),
        window_end_utc=dt.datetime(2026, 11, 1, 5, 35, tzinfo=dt.UTC),
        campus_timezone=new_york,
    )
    assert first_window_hit is not None
    assert first_window_hit.fold == 0
    assert first_window_hit.utcoffset() == dt.timedelta(hours=-4)
    assert first_window_hit.astimezone(dt.UTC) == dt.datetime(
        2026, 11, 1, 5, 30, tzinfo=dt.UTC
    )
    assert (
        schedule_reminders._schedule_occurrence_in_window(
            folded_lesson,
            now_utc=dt.datetime(2026, 11, 1, 6, 25, tzinfo=dt.UTC),
            window_end_utc=dt.datetime(2026, 11, 1, 6, 35, tzinfo=dt.UTC),
            campus_timezone=new_york,
        )
        is None
    )


def test_schedule_occurrence_in_window_respects_inclusive_and_date_bounds() -> None:
    istanbul = ZoneInfo("Europe/Istanbul")
    lesson = SimpleNamespace(
        weekday="monday",
        parity="even",
        start_time=dt.datetime(1970, 1, 5, 3, 0, tzinfo=dt.UTC),
    )
    expected = dt.datetime(2026, 1, 5, 3, 0, tzinfo=istanbul)

    assert (
        schedule_reminders._schedule_occurrence_in_window(
            lesson,
            now_utc=dt.datetime(2026, 1, 5, 0, 0, tzinfo=dt.UTC),
            window_end_utc=dt.datetime(2026, 1, 5, 0, 10, tzinfo=dt.UTC),
            campus_timezone=istanbul,
        )
        == expected
    )
    assert (
        schedule_reminders._schedule_occurrence_in_window(
            lesson,
            now_utc=dt.datetime(2026, 1, 5, 0, 0, 0, 1, tzinfo=dt.UTC),
            window_end_utc=dt.datetime(2026, 1, 5, 0, 10, tzinfo=dt.UTC),
            campus_timezone=istanbul,
        )
        is None
    )
    assert (
        schedule_reminders._schedule_occurrence_in_window(
            lesson,
            now_utc=dt.datetime(2026, 1, 4, 23, 50, tzinfo=dt.UTC),
            window_end_utc=dt.datetime(2026, 1, 5, 0, 0, tzinfo=dt.UTC),
            campus_timezone=istanbul,
        )
        == expected
    )
    assert (
        schedule_reminders._schedule_occurrence_in_window(
            lesson,
            now_utc=dt.datetime(2026, 1, 4, 23, 50, tzinfo=dt.UTC),
            window_end_utc=dt.datetime(2026, 1, 4, 23, 59, 59, 999999, tzinfo=dt.UTC),
            campus_timezone=istanbul,
        )
        is None
    )
    assert (
        schedule_reminders._schedule_occurrence_in_window(
            lesson,
            now_utc=dt.datetime(2026, 1, 5, 0, 10, tzinfo=dt.UTC),
            window_end_utc=dt.datetime(2026, 1, 4, 23, 50, tzinfo=dt.UTC),
            campus_timezone=istanbul,
        )
        is None
    )

    new_york = ZoneInfo("America/New_York")
    assert (
        schedule_reminders._schedule_occurrence_in_window(
            lesson,
            now_utc=dt.datetime(2026, 1, 4, 18, 55, tzinfo=new_york),
            window_end_utc=dt.datetime(2026, 1, 4, 19, 5, tzinfo=new_york),
            campus_timezone=istanbul,
        )
        == expected
    )

    midnight_lesson = SimpleNamespace(
        weekday="monday",
        parity="even",
        start_time=dt.datetime(1970, 1, 5, 0, 5, tzinfo=dt.UTC),
    )
    assert schedule_reminders._schedule_occurrence_in_window(
        midnight_lesson,
        now_utc=dt.datetime(2026, 1, 4, 20, 55, tzinfo=dt.UTC),
        window_end_utc=dt.datetime(2026, 1, 4, 21, 5, tzinfo=dt.UTC),
        campus_timezone=istanbul,
    ) == dt.datetime(2026, 1, 5, 0, 5, tzinfo=istanbul)

    next_day_lesson = SimpleNamespace(
        weekday="tuesday",
        parity="even",
        start_time=dt.datetime(1970, 1, 6, 0, 0, tzinfo=dt.UTC),
    )
    assert (
        schedule_reminders._schedule_occurrence_in_window(
            next_day_lesson,
            now_utc=dt.datetime(2026, 1, 5, 20, 50, tzinfo=dt.UTC),
            window_end_utc=dt.datetime(2026, 1, 5, 20, 59, tzinfo=dt.UTC),
            campus_timezone=istanbul,
        )
        is None
    )

    # 9999-12-31 is Friday; searching past local_end.date() overflows dt.date.
    max_date_lesson = SimpleNamespace(
        weekday="saturday",
        parity="both",
        start_time=dt.datetime(1970, 1, 3, 23, 55, tzinfo=dt.UTC),
    )
    assert (
        schedule_reminders._schedule_occurrence_in_window(
            max_date_lesson,
            now_utc=dt.datetime(9999, 12, 31, 23, 50, tzinfo=dt.UTC),
            window_end_utc=dt.datetime(9999, 12, 31, 23, 59, tzinfo=dt.UTC),
            campus_timezone=ZoneInfo("UTC"),
        )
        is None
    )


def test_schedule_occurrence_in_window_skips_dst_gap_and_picks_earliest() -> None:
    new_york = ZoneInfo("America/New_York")
    gap_lesson = SimpleNamespace(
        weekday="sunday",
        parity="both",
        start_time=dt.datetime(1970, 1, 4, 2, 30, tzinfo=dt.UTC),
    )
    assert schedule_reminders._schedule_occurrence_in_window(
        gap_lesson,
        now_utc=dt.datetime(2026, 3, 8, 6, 0, tzinfo=dt.UTC),
        window_end_utc=dt.datetime(2026, 3, 15, 7, 0, tzinfo=dt.UTC),
        campus_timezone=new_york,
    ) == dt.datetime(2026, 3, 15, 2, 30, tzinfo=new_york)

    istanbul = ZoneInfo("Europe/Istanbul")
    recurring = SimpleNamespace(
        weekday="monday",
        parity="both",
        start_time=dt.datetime(1970, 1, 5, 3, 0, tzinfo=dt.UTC),
    )
    assert schedule_reminders._schedule_occurrence_in_window(
        recurring,
        now_utc=dt.datetime(2026, 1, 4, 23, 55, tzinfo=dt.UTC),
        window_end_utc=dt.datetime(2026, 1, 12, 0, 5, tzinfo=dt.UTC),
        campus_timezone=istanbul,
    ) == dt.datetime(2026, 1, 5, 3, 0, tzinfo=istanbul)


@pytest.mark.asyncio
async def test_active_users_in_scope_filters_tenant_group_and_active_flag(
    db_session: AsyncSession,
    user_factory: _UserFactory,
) -> None:
    suffix = uuid.uuid4().hex[:8]
    tenant_a = Tenant(name=f"Alpha {suffix}", slug=f"alpha-{suffix}")
    tenant_b = Tenant(name=f"Beta {suffix}", slug=f"beta-{suffix}")
    group_a = Group(name=f"Group A {suffix}")
    group_b = Group(name=f"Group B {suffix}")
    db_session.add_all([tenant_a, tenant_b, group_a, group_b])
    await db_session.flush()

    async def make_user(
        *,
        tenant_id: uuid.UUID | None,
        group_id: uuid.UUID | None,
        is_active: bool = True,
    ) -> User:
        user = await user_factory(is_active=is_active, group_id=group_id)
        user.tenant_id = tenant_id
        await db_session.flush()
        return user

    match_a = await make_user(tenant_id=tenant_a.id, group_id=group_a.id)
    await make_user(tenant_id=tenant_a.id, group_id=group_a.id, is_active=False)
    other_tenant = await make_user(tenant_id=tenant_b.id, group_id=group_a.id)
    no_tenant_active = await make_user(tenant_id=None, group_id=group_a.id)
    await make_user(tenant_id=None, group_id=group_a.id, is_active=False)
    await make_user(tenant_id=tenant_a.id, group_id=group_b.id)
    await make_user(tenant_id=tenant_a.id, group_id=None)
    await make_user(tenant_id=None, group_id=group_b.id)
    other_both = await make_user(tenant_id=tenant_b.id, group_id=group_b.id)

    scoped_a = schedule_reminders._active_users_in_scope(
        select(User.id), tenant=tenant_a.id, group_id=group_a.id
    )
    assert set((await db_session.execute(scoped_a)).scalars().all()) == {match_a.id}

    scoped_b = schedule_reminders._active_users_in_scope(
        select(User.id), tenant=tenant_b.id, group_id=group_b.id
    )
    assert set((await db_session.execute(scoped_b)).scalars().all()) == {other_both.id}

    scoped_null_tenant = schedule_reminders._active_users_in_scope(
        select(User.id), tenant=None, group_id=group_a.id
    )
    assert set((await db_session.execute(scoped_null_tenant)).scalars().all()) == {
        no_tenant_active.id
    }

    scoped_b_group_a = schedule_reminders._active_users_in_scope(
        select(User.id), tenant=tenant_b.id, group_id=group_a.id
    )
    assert set((await db_session.execute(scoped_b_group_a)).scalars().all()) == {
        other_tenant.id
    }

    preserves_filter = schedule_reminders._active_users_in_scope(
        select(User.id).where(User.id != match_a.id),
        tenant=tenant_a.id,
        group_id=group_a.id,
    )
    assert set((await db_session.execute(preserves_filter)).scalars().all()) == set()
