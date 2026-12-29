from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

import app.models as models
from app.api import events
from tests.conftest import call_injected


@pytest.mark.asyncio
async def test_delete_event_file_atomicity_vulnerability_fix(
    db_session, user_factory, monkeypatch
):
    """
    Verification:
    Ensures that storage deletion happens BEFORE DB commit.
    We mock storage deletion to fail, and verify that the DB record
    still exists (was not committed then orphaned).
    """
    # 1. Setup
    admin = await user_factory(role="admin")
    event = models.Event(
        title="Atomicity Test",
        created_by=admin.id,
        event_type="workshop",
        starts_at=datetime.now(UTC),
        ends_at=datetime.now(UTC) + timedelta(hours=1),
    )
    db_session.add(event)
    await db_session.commit()

    file_record = models.EventFile(
        event_id=event.id,
        file_url="/static/event_files/test.txt",
        description="test.txt",
    )
    db_session.add(file_record)
    await db_session.commit()
    await db_session.refresh(file_record)
    file_id = file_record.id

    # 2. Mock storage deletion to FAIL
    async def failing_delete(url: str):
        raise RuntimeError("Storage failure")

    monkeypatch.setattr(
        events,
        "_get_storage_backend",
        lambda: SimpleNamespace(delete_file=failing_delete),
    )

    # 3. Execution
    # delete_event_file deletes from storage via the backend and THEN executes
    # a Core DELETE + db.commit(). If storage deletion raises, the handler
    # must propagate the error and keep the DB row intact.

    with pytest.raises(RuntimeError) as excinfo:
        await call_injected(
            events.delete_event_file,
            file_id,
            request=None,
            user=admin,
            checker=AsyncMock(return_value=True),
            provides={"AsyncDatabaseSession": db_session},
        )

    assert "Storage failure" in str(excinfo.value)

    # 4. Verification: DB record must still exist
    # If we find it, it means it wasn't deleted (rollback or just not reached commit).
    # Since we are in a test session, a rollback should happen on exception handling or
    # at least it should NOT be committed.

    # We need to refresh the session or use a fresh query
    from sqlalchemy import select

    stmt = select(models.EventFile).where(models.EventFile.id == file_id)
    result = await db_session.execute(stmt)
    persisted = result.scalar_one_or_none()

    assert persisted is not None, "File record was deleted despite storage failure!"
    assert persisted.file_url == "/static/event_files/test.txt"
