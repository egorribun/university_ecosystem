"""Canonical hashing and precondition checks for optimistic edit versions."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from app.core.exceptions.domain import EditConflict
from app.utils.edit_version import edit_needs_write, edit_version

_CANONICAL_DATETIME_VERSION = "".join(
    (
        "66112165",
        "373cb3a7",
        "e6877b19",
        "05ac7eaf",
        "36198cdc",
        "75270843",
        "da198969",
        "e358f995",
    )
)
_CANONICAL_PAIR_VERSION = "".join(
    (
        "ab468570",
        "0ef76eb0",
        "cd744ec8",
        "8be6cb80",
        "fd8fdb8c",
        "a9e22d0a",
        "44262e69",
        "d0140575",
    )
)


@pytest.mark.parametrize(
    "value",
    [
        pytest.param(datetime(2026, 5, 1, 12, 0), id="naive-utc"),
        pytest.param(datetime(2026, 5, 1, 12, 0, tzinfo=UTC), id="aware-utc"),
        pytest.param(
            datetime(2026, 5, 1, 15, 0, tzinfo=timezone(timedelta(hours=3))),
            id="offset-plus-three",
        ),
    ],
)
def test_utc_datetime_representations_share_canonical_version(
    value: datetime,
) -> None:
    record = SimpleNamespace(starts_at=value)

    assert edit_version(record, ("starts_at",)) == _CANONICAL_DATETIME_VERSION


@pytest.mark.parametrize(
    ("fields", "a_value", "b_value"),
    [
        pytest.param(("b", "a"), "alpha", "beta", id="reversed-fields"),
        pytest.param(("a", "b"), "alpha", "beta", id="sorted-fields"),
        pytest.param(("b", "a"), "  alpha\t", "\nbeta  ", id="padded-strings"),
    ],
)
def test_field_order_and_whitespace_produce_compact_canonical_version(
    fields: tuple[str, str], a_value: str, b_value: str
) -> None:
    record = SimpleNamespace(b=b_value, a=a_value)

    assert edit_version(record, fields) == _CANONICAL_PAIR_VERSION


@pytest.mark.parametrize(
    "header_template",
    [
        pytest.param(None, id="missing-header"),
        pytest.param("*", id="wildcard"),
        pytest.param('"{version}"', id="exact-match"),
        pytest.param('"stale","{version}"', id="comma-separated-compact"),
        pytest.param('"stale", "{version}"', id="comma-separated-spaced"),
    ],
)
def test_if_match_allows_missing_wildcard_or_listed_current_version(
    header_template: str | None,
) -> None:
    record = SimpleNamespace(b="beta", a="alpha")
    version = edit_version(record, ("a", "b"))
    if_match = (
        None if header_template is None else header_template.format(version=version)
    )

    assert edit_needs_write(record, ("a", "b"), {"a": "updated"}, if_match) is True


@pytest.mark.parametrize(
    "header_template",
    [
        pytest.param('"stale" "{version}"', id="space-separated-without-comma"),
        pytest.param('W/"{version}"', id="weak-tag"),
        pytest.param('"stale", W/"{version}"', id="weak-tag-in-list"),
        pytest.param("", id="empty-header"),
        pytest.param('"stale"', id="stale-only"),
    ],
)
def test_if_match_rejects_space_separated_or_weak_version(
    header_template: str,
) -> None:
    record = SimpleNamespace(b="beta", a="alpha")
    version = edit_version(record, ("a", "b"))
    if_match = header_template.format(version=version)

    with pytest.raises(EditConflict):
        edit_needs_write(record, ("a", "b"), {"a": "updated"}, if_match)


def test_stale_if_match_avoids_write_only_when_every_update_matches() -> None:
    record = SimpleNamespace(
        b="beta",
        a="alpha",
        starts_at=datetime(2026, 5, 1, 12, 0, tzinfo=UTC),
    )
    fields = ("a", "b", "starts_at")
    matching_updates = {
        "a": "  alpha ",
        "starts_at": datetime(2026, 5, 1, 15, 0, tzinfo=timezone(timedelta(hours=3))),
    }

    assert edit_needs_write(record, fields, matching_updates, '"stale"') is False

    with pytest.raises(EditConflict):
        edit_needs_write(record, fields, {}, '"stale"')

    with pytest.raises(EditConflict):
        edit_needs_write(record, fields, {"a": "alpha", "b": "different"}, '"stale"')
