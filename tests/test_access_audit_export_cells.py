"""Cells of the access-audit CSV export must not start a spreadsheet formula."""

import csv
import io

import pytest

from app.models.logs import DataAccessLog
from app.services.data_access import export_access_logs_stream


async def _exported_row(db_session, **values):
    fields = {"resource_type": "test", "action": "read", **values}
    db_session.add(DataAccessLog(**fields))
    await db_session.flush()
    text = "".join([chunk async for chunk in export_access_logs_stream(db_session)])
    rows = list(csv.DictReader(io.StringIO(text, newline="")))
    assert len(rows) == 1
    return rows[0]


@pytest.mark.parametrize("start", ["=", "+", "-", "@"])
@pytest.mark.asyncio
async def test_formula_first_character_is_neutralised(start, db_session):
    value = f"{start}cmd"

    row = await _exported_row(db_session, resource_id=value)

    assert row["resource_id"] == f"\t{value}"


@pytest.mark.parametrize("space", ["\t", "\r", "\n", " "])
@pytest.mark.asyncio
async def test_formula_behind_leading_white_space_is_neutralised(space, db_session):
    row = await _exported_row(db_session, resource_id=f"{space}=cmd")

    assert row["resource_id"] == "\t=cmd"


@pytest.mark.asyncio
async def test_client_address_is_neutralised_like_other_text(db_session):
    row = await _exported_row(db_session, ip_address="=1+1")

    assert row["ip_address"] == "\t=1+1"


@pytest.mark.asyncio
async def test_ordinary_client_address_is_exported_unchanged(db_session):
    row = await _exported_row(db_session, ip_address="203.0.113.7")

    assert row["ip_address"] == "203.0.113.7"
