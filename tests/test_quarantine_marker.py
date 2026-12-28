"""Only the explicit ``quarantine`` marker may take a test out of a run."""

from __future__ import annotations

import pytest

from tests import conftest as project_conftest


@pytest.fixture(autouse=True)
def _normal_gate(request, monkeypatch) -> None:
    monkeypatch.setattr(request.config.option, "run_quarantined", False)


def _is_skipped_as_quarantined(item: pytest.Item) -> bool:
    try:
        project_conftest.pytest_runtest_setup(item)
    except pytest.skip.Exception:
        return True
    return False


def test_a_name_or_parameter_id_does_not_quarantine_a_test(request) -> None:
    # pytest puts folder names, parameter ids and function attributes there.
    request.node.keywords["quarantine"] = True

    assert not _is_skipped_as_quarantined(request.node)


def test_the_marker_quarantines_a_test(request) -> None:
    request.node.add_marker("quarantine")

    assert _is_skipped_as_quarantined(request.node)
