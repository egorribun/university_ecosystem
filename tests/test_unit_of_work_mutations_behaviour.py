"""Public export contract checks for app.repositories.unit_of_work."""

from __future__ import annotations

from app.repositories import unit_of_work
from app.repositories.unit_of_work import UnitOfWork, uow_from_session


def test_unit_of_work_exports_only_current_public_symbols() -> None:
    assert unit_of_work.__all__ == ["UnitOfWork", "uow_from_session"]
    assert [getattr(unit_of_work, name) for name in unit_of_work.__all__] == [
        UnitOfWork,
        uow_from_session,
    ]
    assert not hasattr(unit_of_work, "get_unit_of_work")
