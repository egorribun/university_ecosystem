"""Behavioral mutation tests for the controlled mutmut runner."""

from __future__ import annotations

from pathlib import Path
from types import FunctionType, SimpleNamespace
from typing import Any

import pytest

from scripts import mutmut_controlled_runner as pool_module
from scripts.mutmut_controlled_runner import (
    UNJUDGED_EXIT_CODE,
    ConfirmingWorkerVerdict,
    ControlledRunner,
    FixtureErrors,
)


def _exc_from_module(
    module: str,
    name: str,
    *,
    base: type[BaseException] = Exception,
    attrs: dict[str, Any] | None = None,
) -> BaseException:
    exc_type = type(name, (base,), {"__module__": module})
    exc = exc_type("boom")
    for key, value in (attrs or {}).items():
        setattr(exc, key, value)
    return exc


def _attach_frame(exc: BaseException, filename: str, func_name: str) -> BaseException:
    code = compile(f"def {func_name}():\n    raise exc\n", filename, "exec")
    fn = FunctionType(code.co_consts[0], {"exc": exc}, func_name)
    try:
        fn()
    except BaseException as raised:
        return raised
    raise AssertionError("unreachable")


def _repo_root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = tmp_path / "repo"
    for name in ("app", "tests"):
        (root / name).mkdir(parents=True)
    monkeypatch.chdir(root)
    return root.resolve()


class _DummyInner:
    def __init__(self, max_workers: int) -> None:
        self.max_workers = max_workers
        self.debug = False
        self.started: list[str] = []

    def submit(
        self,
        name: str,
        tests: list[str],
        cpu_time_limit: int,
        estimated_time: float,
    ) -> None:
        self.started.append(name)

    def wait_for_result(self, timeout: float | None = None) -> SimpleNamespace:
        raise AssertionError("unexpected wait")

    def stop_all_workers(self) -> None:
        pass


def test_has_owned_place_requires_all_group_members_owned(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = _repo_root(tmp_path, monkeypatch)
    owned = _attach_frame(
        AssertionError("owned"),
        str(root / "tests" / "test_sample.py"),
        "test_owned",
    )
    foreign = _attach_frame(
        RuntimeError("foreign"),
        str(root / ".venv" / "Lib" / "site-packages" / "pkg" / "mod.py"),
        "helper",
    )

    sig = pool_module._extract_exception_signature(
        ExceptionGroup("mixed", [owned, foreign])
    )

    assert sig.place is None
    assert len(sig.members) == 2
    assert pool_module._has_owned_place(sig) is False


def test_extract_sqlstate_reads_pgcode_and_orig_cause() -> None:
    pgcode_exc = _exc_from_module(
        "psycopg", "OperationalError", attrs={"pgcode": "55P03"}
    )
    orig_cause_exc = _exc_from_module(
        "sqlalchemy.exc",
        "DBAPIError",
        attrs={"orig": SimpleNamespace(__cause__=SimpleNamespace(sqlstate="08006"))},
    )
    non_infra_pgcode = _exc_from_module(
        "psycopg", "OperationalError", attrs={"pgcode": "23505"}
    )

    assert pool_module._extract_sqlstate(pgcode_exc) == "55P03"
    assert pool_module._extract_sqlstate(orig_cause_exc) == "08006"
    assert pool_module._extract_sqlstate(non_infra_pgcode) == "23505"


def test_psycopg_interface_error_and_non_infra_sqlstate_classification() -> None:
    interface_error = _exc_from_module(
        "psycopg", "InterfaceError", attrs={"sqlstate": None}
    )
    unique_operational_error = _exc_from_module(
        "psycopg", "OperationalError", attrs={"sqlstate": "23505"}
    )

    assert pool_module._is_infrastructure_exception(interface_error) is True
    assert pool_module._is_infrastructure_exception(unique_operational_error) is False


def test_eof_error_from_owned_test_frame_is_not_infrastructure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = _repo_root(tmp_path, monkeypatch)
    eof = _attach_frame(
        EOFError("unexpected eof"),
        str(root / "tests" / "test_sample.py"),
        "test_reader",
    )

    assert pool_module._is_infrastructure_exception(eof) is False


def test_exception_group_signature_deduplicates_identical_members(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = _repo_root(tmp_path, monkeypatch)
    filename = str(root / "tests" / "test_sample.py")
    code = compile("def make():\n    raise ValueError('same')\n", filename, "exec")
    make = FunctionType(code.co_consts[0], {}, "make")

    def _raise_one() -> BaseException:
        try:
            make()
        except ValueError as err:
            return err
        raise AssertionError("unreachable")

    first = _raise_one()
    second = _raise_one()

    same_ref = pool_module._extract_exception_signature(
        ExceptionGroup("same-ref", [first, first])
    )
    same_shape = pool_module._extract_exception_signature(
        ExceptionGroup("same-shape", [first, second])
    )

    assert len(same_ref.members) == 1
    assert len(same_shape.members) == 1


def test_pool_pauses_new_mutant_launches_while_kill_confirmation_pending(
    tmp_path: Path,
) -> None:
    inner = _DummyInner(max_workers=2)
    pool = ControlledRunner(
        inner,
        fixture_errors=FixtureErrors(tmp_path),
        allowance_seconds=6.0,
        wall_multiplier=15.0,
        confirm_kills=True,
    )
    tests = ["tests/test_a.py::test_one"]
    pool.submit("app.a__mutmut_1", tests, 90, 1.0)
    pool.submit("app.a__mutmut_2", tests, 90, 1.0)
    assert len(inner.started) == 1

    pool._kill_confirmations.append(SimpleNamespace())
    pool.submit("app.a__mutmut_3", tests, 90, 1.0)

    assert pool._busy() < 2
    assert pool.has_capacity() is False
    assert len(inner.started) == 1


def test_confirming_worker_verdict_requires_all_collected_nodeids_passed() -> None:
    verdict = ConfirmingWorkerVerdict(expected_tests=["tests/test_a.py"])
    verdict.pytest_collection_finish(
        SimpleNamespace(
            items=[
                SimpleNamespace(nodeid="tests/test_a.py::test_one"),
                SimpleNamespace(nodeid="tests/test_a.py::test_two"),
            ]
        )
    )
    verdict.pytest_runtest_logreport(
        SimpleNamespace(
            nodeid="tests/test_a.py::test_one",
            when="call",
            failed=False,
            passed=True,
            skipped=False,
        )
    )

    assert verdict._passed_cleanly(0) is False
    assert verdict.exit_code(0) == UNJUDGED_EXIT_CODE
