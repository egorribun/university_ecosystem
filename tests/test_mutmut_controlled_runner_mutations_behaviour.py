"""Behavioral mutation tests for the controlled mutmut runner."""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path
from types import FunctionType, SimpleNamespace
from typing import Any

import pytest

from scripts.mutmut_controlled_runner import (
    KILLED_EXIT_CODE,
    UNJUDGED_EXIT_CODE,
    CallFailure,
    CallFailures,
    ConfirmingWorkerVerdict,
    ControlledRunner,
    ExceptionSignature,
    FixtureErrors,
)


def _exc_from_module(
    module: str,
    name: str,
    *,
    base: type[BaseException] = Exception,
    attrs: dict[str, Any] | None = None,
) -> BaseException:
    exc = type(name, (base,), {"__module__": module})("boom")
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


def _judge_call_error(
    exc: BaseException, *, nodeid: str = "tests/test_sample.py::test_owned"
) -> ConfirmingWorkerVerdict:
    verdict = ConfirmingWorkerVerdict(expected_tests=[nodeid])
    verdict.pytest_sessionstart(SimpleNamespace(shouldfail=False))
    call = SimpleNamespace(excinfo=SimpleNamespace(value=exc))
    report = SimpleNamespace(
        nodeid=nodeid,
        when="call",
        failed=True,
        passed=False,
        skipped=False,
        longrepr=SimpleNamespace(reprcrash=SimpleNamespace(message="boom")),
    )
    gen = verdict.pytest_runtest_makereport(SimpleNamespace(nodeid=nodeid), call)
    next(gen)
    try:
        gen.send(SimpleNamespace(get_result=lambda: report))
    except StopIteration:
        pass
    verdict.pytest_runtest_logreport(report)
    return verdict


class _DummyInner:
    def __init__(self, max_workers: int, exit_codes: dict[str, list[int]]) -> None:
        self.max_workers = max_workers
        self.debug = False
        self.started: list[str] = []
        self._running: list[str] = []
        self._exit_codes = exit_codes
        self.on_submit: Callable[[str], None] = lambda _name: None
        self.on_wait: Callable[[str], None] = lambda _name: None

    def submit(
        self, name: str, tests: list[str], cpu_time_limit: int, estimated_time: float
    ) -> None:
        self.started.append(name)
        self._running.append(name)
        self.on_submit(name)

    def wait_for_result(self, timeout: float | None = None) -> SimpleNamespace:
        name = self._running[0]
        self.on_wait(name)
        self._running.pop(0)
        codes = self._exit_codes.get(name)
        code = codes.pop(0) if codes else 0
        return SimpleNamespace(mutant_name=name, exit_code=code, duration=0.5)

    def stop_all_workers(self) -> None:
        pass


def test_mixed_owned_and_foreign_exception_group_stays_unjudged(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = _repo_root(tmp_path, monkeypatch)
    owned = _attach_frame(
        AssertionError("owned"), str(root / "tests" / "test_sample.py"), "test_owned"
    )
    foreign = _attach_frame(
        RuntimeError("foreign"),
        str(root / ".venv" / "Lib" / "site-packages" / "pkg" / "mod.py"),
        "helper",
    )

    verdict = _judge_call_error(ExceptionGroup("mixed", [owned, foreign]))

    assert verdict.infra_failure is False
    assert verdict.call_failure is None
    assert verdict.exit_code(1) == UNJUDGED_EXIT_CODE


@pytest.mark.parametrize(
    ("module", "name", "attrs", "infra", "exit_code", "sqlstate"),
    [
        (
            "sqlalchemy.exc",
            "DBAPIError",
            {"pgcode": "55P03"},
            True,
            UNJUDGED_EXIT_CODE,
            None,
        ),
        (
            "sqlalchemy.exc",
            "DBAPIError",
            {"orig": SimpleNamespace(__cause__=SimpleNamespace(sqlstate="08006"))},
            True,
            UNJUDGED_EXIT_CODE,
            None,
        ),
        (
            "psycopg",
            "OperationalError",
            {"pgcode": "23505"},
            False,
            KILLED_EXIT_CODE,
            "23505",
        ),
    ],
    ids=["pgcode-infra", "orig-cause-sqlstate-infra", "pgcode-non-infra"],
)
def test_sqlstate_from_pgcode_and_orig_cause_controls_verdict(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    module: str,
    name: str,
    attrs: dict[str, Any],
    infra: bool,
    exit_code: int,
    sqlstate: str | None,
) -> None:
    root = _repo_root(tmp_path, monkeypatch)
    exc = _attach_frame(
        _exc_from_module(module, name, attrs=attrs),
        str(root / "tests" / "test_sample.py"),
        "test_owned",
    )

    verdict = _judge_call_error(exc)

    assert verdict.infra_failure is infra
    assert verdict.exit_code(1) == exit_code
    if sqlstate is None:
        assert verdict.call_failure is None
    else:
        assert verdict.call_failure is not None
        assert verdict.call_failure.signature.sqlstate == sqlstate


@pytest.mark.parametrize(
    ("factory", "infra", "exit_code"),
    [
        (
            lambda: _exc_from_module(
                "psycopg", "InterfaceError", attrs={"sqlstate": None}
            ),
            True,
            UNJUDGED_EXIT_CODE,
        ),
        (
            lambda: _exc_from_module(
                "psycopg", "OperationalError", attrs={"sqlstate": "23505"}
            ),
            False,
            KILLED_EXIT_CODE,
        ),
        (lambda: EOFError("unexpected eof"), False, KILLED_EXIT_CODE),
    ],
    ids=["psycopg-interface-error", "psycopg-non-infra-sqlstate", "owned-eof-error"],
)
def test_psycopg_errors_and_owned_eof_error_classification(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    factory: Callable[[], BaseException],
    infra: bool,
    exit_code: int,
) -> None:
    root = _repo_root(tmp_path, monkeypatch)
    exc = _attach_frame(
        factory(), str(root / "tests" / "test_sample.py"), "test_sample"
    )

    verdict = _judge_call_error(exc)

    assert verdict.infra_failure is infra
    assert verdict.exit_code(1) == exit_code


def test_exception_group_call_failure_deduplicates_identical_members(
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

    single = _judge_call_error(ExceptionGroup("single", [first]))
    same_ref = _judge_call_error(ExceptionGroup("same-ref", [first, first]))
    same_shape = _judge_call_error(ExceptionGroup("same-shape", [first, second]))

    assert single.call_failure is not None
    assert len(single.call_failure.signature.members) == 1
    assert same_ref.call_failure == single.call_failure
    assert same_shape.call_failure == single.call_failure


def test_pool_pauses_new_mutant_launches_while_kill_confirmation_pending(
    tmp_path: Path,
) -> None:
    tests_a = ["tests/test_a.py::test_one"]
    tests_b = ["tests/test_b.py::test_two"]
    tests_c = ["tests/test_c.py::test_three"]
    killed, other, late = "app.a__mutmut_1", "app.b__mutmut_1", "app.c__mutmut_1"
    inner = _DummyInner(
        max_workers=2,
        exit_codes={
            killed: [KILLED_EXIT_CODE, KILLED_EXIT_CODE],
            other: [0],
            late: [0],
        },
    )
    call_failures = CallFailures(tmp_path)
    failure = CallFailure(
        nodeid=tests_a[0],
        signature=ExceptionSignature(
            "builtins.AssertionError", ("tests/test_a.py", "test_one", 10)
        ),
    )
    capacity_while_confirming: list[bool] = []
    started_before: list[list[str]] = []
    started_after: list[list[str]] = []

    pool = ControlledRunner(
        inner,
        fixture_errors=FixtureErrors(tmp_path),
        call_failures=call_failures,
        allowance_seconds=6.0,
        wall_multiplier=15.0,
        confirm_kills=True,
    )
    inner.on_submit = (
        lambda name: call_failures.write(name, failure) if name == killed else None
    )

    def on_wait(name: str) -> None:
        if name == other:
            capacity_while_confirming.append(pool.has_capacity())
            started_before.append(list(inner.started))
            pool.submit(late, tests_c, 90, 1.0)
            started_after.append(list(inner.started))

    inner.on_wait = on_wait
    pool.submit(killed, tests_a, 90, 1.0)
    pool.submit(other, tests_b, 90, 1.0)

    results = [pool.wait_for_result()]
    while pool.pending_count() > 0:
        results.append(pool.wait_for_result())

    assert capacity_while_confirming == [False]
    assert started_after == started_before
    assert inner.started == [
        "unmutated-control-1",
        "unmutated-control-2",
        killed,
        other,
        killed,
        "unmutated-control-3",
        "unmutated-control-4",
        late,
    ]
    assert {(res.mutant_name, res.exit_code) for res in results} == {
        (other, 0),
        (killed, KILLED_EXIT_CODE),
        (late, 0),
    }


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

    assert verdict.exit_code(0) == UNJUDGED_EXIT_CODE
