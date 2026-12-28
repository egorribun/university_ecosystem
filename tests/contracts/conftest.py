"""Keep contract tests away from shared state of the developer's computer.

Generated Pact artifacts stay separate from checked-in contract snapshots, and
the hook tests use their own type check slot.
"""

from __future__ import annotations

import importlib
import os
from pathlib import Path

import pytest


@pytest.fixture(autouse=True)
def own_type_check_slot(
    request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Make hook tests independent of this computer's memory and other agents."""
    if getattr(request.module, "HOOKS_DIR", None) is None:
        return
    common = importlib.import_module("common")
    slot = request.getfixturevalue("tmp_path") / "type-check.lock"
    monkeypatch.setattr(common, "get_type_check_slot_path", lambda: slot)
    monkeypatch.setattr(common, "used_memory_percent", lambda: None)


@pytest.fixture(scope="session")
def pact_output_dir(
    pytestconfig: pytest.Config, tmp_path_factory: pytest.TempPathFactory
) -> Path:
    """Merge module pacts only within this run's fresh artifact directory.

    Ordinary runs, including xdist workers, use their own temporary directory.
    CI explicitly publishes with PACT_OUTPUT_DIR and ``-n 0``. Requiring a new
    destination prevents stale interactions and concurrent publishers from
    silently contaminating the provider artifact.
    """
    destination = os.environ.get("PACT_OUTPUT_DIR")
    if not destination:
        return tmp_path_factory.mktemp("pacts")
    if hasattr(pytestconfig, "workerinput"):
        raise pytest.UsageError("PACT_OUTPUT_DIR requires serial pytest (-n 0)")
    output = Path(destination).resolve()
    try:
        output.mkdir(parents=True, exist_ok=False)
    except FileExistsError as exc:
        raise pytest.UsageError("PACT_OUTPUT_DIR must not already exist") from exc
    return output
