"""The worker pool that decides what mutmut may count as a kill."""

from __future__ import annotations

import json
import multiprocessing
import os
from pathlib import Path
from types import FunctionType, SimpleNamespace
from typing import Any

import pytest

from scripts import mutmut_controlled_runner as pool_module
from scripts.mutmut_controlled_runner import (
    CONTROL_NAME_PREFIX,
    KILLED_EXIT_CODE,
    UNJUDGED_EXIT_CODE,
    ConfirmationSelection,
    ConfirmingWorkerVerdict,
    ControlFailed,
    ControlledRunner,
    FixtureErrors,
    WorkerVerdict,
    estimated_seconds,
    prepare_confirmation,
    reset_survivor_verdicts,
    run_judged_tests,
    write_round_records,
)

FAST = ["tests/test_a.py::test_fast"]
SLOW = ["tests/test_b.py::test_slow"]
_MEASURED_SOURCE = Path(__file__).resolve().parents[1] / "app"


class _Inner:
    """mutmut's mutant runner: workers finish in the order they started."""

    def __init__(self, max_workers: int, exit_codes: dict | None = None) -> None:
        self.max_workers = max_workers
        self.exit_codes = exit_codes or {}
        self.debug = False
        self.running: list[str] = []
        self.started: list[tuple[str, tuple[str, ...], int, float, bool]] = []
        self.busiest = 0
        self.neighbours: list[int] = []
        self.stopped = False
        self.on_submit = lambda name: None

    def submit(self, name, tests, cpu_time_limit, estimated_time) -> None:
        assert len(self.running) < self.max_workers
        self.neighbours.append(len(self.running))
        self.running.append(name)
        self.busiest = max(self.busiest, len(self.running))
        self.started.append(
            (name, tuple(tests), cpu_time_limit, estimated_time, self.debug)
        )
        self.on_submit(name)

    def wait_for_result(self, timeout=None) -> SimpleNamespace:
        name = self.running.pop(0)
        codes = self.exit_codes.get(name)
        code = codes.pop(0) if codes else 0
        return SimpleNamespace(mutant_name=name, exit_code=code, duration=1.5)

    def stop_all_workers(self) -> None:
        self.stopped = True

    def run_clean_tests(self, tests) -> int:
        return 7


def _pool(inner: _Inner, tmp_path, **kwargs) -> ControlledRunner:
    return ControlledRunner(
        inner,
        fixture_errors=FixtureErrors(tmp_path),
        allowance_seconds=6.0,
        wall_multiplier=15.0,
        **kwargs,
    )


def _drive(pool: ControlledRunner, jobs) -> dict[str, int | None]:
    """mutmut's mutant loop: submit while there is capacity, then drain."""

    verdicts: dict[str, int | None] = {}

    def drain() -> None:
        result = pool.wait_for_result()
        assert result.mutant_name not in verdicts
        verdicts[result.mutant_name] = result.exit_code

    for name, tests, estimated in jobs:
        while not pool.has_capacity():
            drain()
        pool.submit(name, tests, 90, estimated)
    while pool.pending_count() > 0:
        drain()
    return verdicts


def _names(inner: _Inner) -> list[str]:
    return [name for name, *_ in inner.started]


def test_one_control_per_test_subset_precedes_its_mutants(tmp_path) -> None:
    inner = _Inner(4)
    jobs = [
        ("app.a__mutmut_1", FAST, 1.0),
        ("app.a__mutmut_2", FAST, 1.0),
        ("app.b__mutmut_1", SLOW, 3.0),
    ]

    pool = _pool(inner, tmp_path)
    verdicts = _drive(pool, jobs)

    assert verdicts == {name: 0 for name, _, _ in jobs}
    assert pool.control_runs == 2
    first, second = f"{CONTROL_NAME_PREFIX}1", f"{CONTROL_NAME_PREFIX}2"
    order = _names(inner)
    assert order.index(first) < order.index("app.a__mutmut_1")
    assert order.index(first) < order.index("app.a__mutmut_2")
    assert order.index(second) < order.index("app.b__mutmut_1")
    control = inner.started[order.index(first)]
    mutant = inner.started[order.index("app.a__mutmut_1")]
    # Same tests and limits as the mutant; only its output is kept in the log.
    assert control[1:4] == mutant[1:4]
    assert (control[4], mutant[4]) == (True, False)
    assert inner.debug is False


def test_a_mutant_without_tests_needs_no_control(tmp_path) -> None:
    inner = _Inner(2, {"app.a__mutmut_1": [33]})

    verdicts = _drive(_pool(inner, tmp_path), [("app.a__mutmut_1", [], 0.0)])

    assert verdicts == {"app.a__mutmut_1": 33}
    assert _names(inner) == ["app.a__mutmut_1"]


def test_controls_and_mutants_share_the_parallel_workers(tmp_path) -> None:
    inner = _Inner(3)
    jobs = [
        (f"app.f{index}__mutmut_1", [f"tests/test_{index}.py::t"], 1.0)
        for index in range(9)
    ]

    verdicts = _drive(_pool(inner, tmp_path), jobs)

    assert len(verdicts) == 9
    assert inner.busiest == 3


@pytest.mark.parametrize("exit_code", [1, 35, -11, -24])
def test_a_failing_control_ends_the_run_before_its_mutants(tmp_path, exit_code) -> None:
    inner = _Inner(2, {f"{CONTROL_NAME_PREFIX}1": [exit_code]})

    with pytest.raises(ControlFailed, match=f"exit code {exit_code}\\)"):
        _drive(_pool(inner, tmp_path), [("app.a__mutmut_1", FAST, 1.0)])

    assert inner.stopped
    assert _names(inner) == [f"{CONTROL_NAME_PREFIX}1"]


def _record_errors(inner: _Inner, tmp_path, name: str, attempts: list[str]) -> None:
    """Write what the worker of ``name`` would hand back, attempt by attempt."""

    errors = FixtureErrors(tmp_path)

    def on_submit(started: str) -> None:
        if started == name and attempts:
            errors.write(
                name, [("tests/test_a.py::test_fast", "setup", attempts.pop(0))]
            )

    inner.on_submit = on_submit


def test_a_fixture_error_that_repeats_alone_is_a_kill(tmp_path, capsys) -> None:
    broken = "app.a__mutmut_1"
    inner = _Inner(2, {broken: [UNJUDGED_EXIT_CODE, UNJUDGED_EXIT_CODE]})
    _record_errors(inner, tmp_path, broken, ["OSError: no table", "OSError: no table"])
    jobs = [(broken, FAST, 1.0), ("app.b__mutmut_1", SLOW, 3.0)]

    verdicts = _drive(_pool(inner, tmp_path), jobs)

    assert verdicts == {broken: KILLED_EXIT_CODE, "app.b__mutmut_1": 0}
    # The repeat comes last and alone: its control first, then the mutant.
    assert _names(inner)[-2:] == [f"{CONTROL_NAME_PREFIX}3", broken]
    assert inner.neighbours[-2:] == [0, 0]
    assert "the same fixture errors again" in capsys.readouterr().out


@pytest.mark.parametrize(
    ("repeat_code", "errors"),
    [
        (UNJUDGED_EXIT_CODE, ["OSError: a", "OSError: another"]),
        (0, ["OSError: a"]),
        (KILLED_EXIT_CODE, ["OSError: a"]),
        (-24, ["OSError: a"]),
    ],
    ids=["other-error", "survives", "fails-a-test", "times-out"],
)
def test_a_fixture_error_that_does_not_repeat_stays_suspicious(
    tmp_path, repeat_code, errors
) -> None:
    broken = "app.a__mutmut_1"
    inner = _Inner(2, {broken: [UNJUDGED_EXIT_CODE, repeat_code]})
    _record_errors(inner, tmp_path, broken, list(errors))

    verdicts = _drive(_pool(inner, tmp_path), [(broken, FAST, 1.0)])

    assert verdicts == {broken: UNJUDGED_EXIT_CODE}


def test_a_failing_control_alone_leaves_the_fixture_error_suspicious(tmp_path) -> None:
    broken = "app.a__mutmut_1"
    inner = _Inner(
        2,
        {broken: [UNJUDGED_EXIT_CODE], f"{CONTROL_NAME_PREFIX}2": [35]},
    )
    _record_errors(inner, tmp_path, broken, ["OSError: a"])

    verdicts = _drive(_pool(inner, tmp_path), [(broken, FAST, 1.0)])

    assert verdicts == {broken: UNJUDGED_EXIT_CODE}
    assert _names(inner).count(broken) == 1


def test_an_unjudged_worker_without_fixture_errors_is_not_repeated(tmp_path) -> None:
    """A collection or usage error records nothing and stays suspicious."""

    inner = _Inner(2, {"app.a__mutmut_1": [UNJUDGED_EXIT_CODE]})

    verdicts = _drive(_pool(inner, tmp_path), [("app.a__mutmut_1", FAST, 1.0)])

    assert verdicts == {"app.a__mutmut_1": UNJUDGED_EXIT_CODE}
    assert _names(inner).count("app.a__mutmut_1") == 1


def test_the_box_starts_only_what_still_fits(tmp_path) -> None:
    now = [0.0]
    inner = _Inner(1)
    # Every finished worker takes ten seconds of the box.
    finish = inner.wait_for_result

    def wait_for_result(timeout=None):
        now[0] += 10.0
        return finish(timeout)

    inner.wait_for_result = wait_for_result
    pool = _pool(inner, tmp_path, deadline=50.0, clock=lambda: now[0])
    jobs = [
        ("app.a__mutmut_1", FAST, 2.0),
        ("app.a__mutmut_2", FAST, 2.0),
        ("app.b__mutmut_1", SLOW, 17.0),  # control and mutant no longer both fit
        ("app.c__mutmut_1", ["tests/test_c.py::t"], 60.0),  # cannot fit at all
        ("app.a__mutmut_3", FAST, 2.0),
    ]

    verdicts = _drive(pool, jobs)

    assert verdicts == {
        "app.a__mutmut_1": 0,
        "app.a__mutmut_2": 0,
        "app.b__mutmut_1": None,
        "app.c__mutmut_1": None,
        "app.a__mutmut_3": 0,
    }
    assert pool.not_started == ["app.b__mutmut_1", "app.c__mutmut_1"]
    assert not {"app.b__mutmut_1", "app.c__mutmut_1"} & set(_names(inner))
    assert pool.control_runs == 1


def test_a_queued_mutant_is_dropped_when_the_box_closes_first(tmp_path) -> None:
    now = [0.0]
    inner = _Inner(1)
    finish = inner.wait_for_result

    def wait_for_result(timeout=None):
        now[0] += 100.0  # the control takes the whole box
        return finish(timeout)

    inner.wait_for_result = wait_for_result
    pool = _pool(inner, tmp_path, deadline=50.0, clock=lambda: now[0])

    verdicts = _drive(pool, [("app.a__mutmut_1", FAST, 2.0)])

    assert verdicts == {"app.a__mutmut_1": None}
    assert _names(inner) == [f"{CONTROL_NAME_PREFIX}1"]


def test_a_late_worker_gets_a_wall_limit_that_ends_soon_after_the_box(
    tmp_path,
) -> None:
    inner = _Inner(1)
    pool = _pool(inner, tmp_path, deadline=200.0, clock=lambda: 0.0)
    jobs = [
        ("app.a__mutmut_1", SLOW, 90.0),
        ("app.b__mutmut_1", FAST, 2.0),
    ]

    _drive(pool, jobs)

    # mutmut's wall limit is (estimate + 6) * 15 seconds: the slow subset's
    # control and mutant end 300 seconds after the box, the fast one keeps its
    # own limit.
    limits = [round((started[3] + 6.0) * 15.0, 6) for started in inner.started]
    assert limits == [500.0, 500.0, 120.0, 120.0]


def test_a_run_without_a_box_keeps_mutmuts_wall_limit(tmp_path) -> None:
    inner = _Inner(1)

    _drive(_pool(inner, tmp_path), [("app.a__mutmut_1", SLOW, 1000.0)])

    assert [started[3] for started in inner.started] == [1000.0, 1000.0]


def test_the_parent_clean_run_is_left_to_the_controls_only_in_a_box(tmp_path) -> None:
    assert _pool(_Inner(1), tmp_path).run_clean_tests(FAST) == 7
    assert _pool(_Inner(1), tmp_path, deadline=1.0).run_clean_tests(FAST) == 0


def test_the_pool_passes_everything_else_to_mutmuts_runner(tmp_path) -> None:
    inner = _Inner(2)

    pool = _pool(inner, tmp_path)

    assert pool.max_workers == 2
    pool.stop_all_workers()
    assert inner.stopped
    with pytest.raises(RuntimeError, match="no mutation result is pending"):
        pool.wait_for_result()


def _report(when: str, message: str | None, *, failed: bool = True) -> SimpleNamespace:
    crash = None if message is None else SimpleNamespace(message=message)
    return SimpleNamespace(
        failed=failed,
        when=when,
        nodeid="tests/test_a.py::test_fast",
        longrepr=SimpleNamespace(reprcrash=crash, __str__=lambda self: "last line"),
    )


def test_a_fixture_error_is_identified_without_run_specific_numbers() -> None:
    verdict = WorkerVerdict()
    verdict.pytest_sessionstart(SimpleNamespace(shouldfail=False))

    verdict.pytest_runtest_logreport(_report("setup", None, failed=False))
    verdict.pytest_runtest_logreport(
        _report("setup", "OSError: /tmp/pytest-4711/db at 0xdeadbeef")
    )

    assert verdict.fixture_errors == [
        ("tests/test_a.py::test_fast", "setup", "OSError: /tmp/pytest-#/db at #")
    ]
    assert verdict.failed_test is False
    assert verdict.exit_code(1) == UNJUDGED_EXIT_CODE


def test_a_long_form_report_is_identified_by_its_last_line() -> None:
    verdict = WorkerVerdict()

    report = _report("teardown", None)
    report.longrepr = "Traceback\nOSError: 12 left open\n"
    verdict.pytest_runtest_logreport(report)

    assert verdict.fixture_errors == [
        ("tests/test_a.py::test_fast", "teardown", "OSError: # left open")
    ]


def test_the_primary_verdict_kills_for_a_failed_call_and_keeps_pytests_codes() -> None:
    session = SimpleNamespace(shouldfail=False)
    verdict = WorkerVerdict()
    verdict.pytest_sessionstart(session)
    verdict.pytest_runtest_logreport(_report("call", None, failed=False))

    assert [verdict.exit_code(code) for code in (0, 5, 1, 2)] == [
        0,
        5,
        UNJUDGED_EXIT_CODE,
        UNJUDGED_EXIT_CODE,
    ]
    assert session.shouldfail is False

    verdict.pytest_runtest_logreport(_report("call", "assert False"))

    assert session.shouldfail
    assert verdict.exit_code(1) == KILLED_EXIT_CODE


def test_estimates_sum_the_full_map_of_each_mutant() -> None:
    stats = {
        "tests_by_mangled_function_name": {"app.pkg.f": ["t1", "t2"]},
        "duration_by_test": {"t1": 1.25, "t2": 2.0},
    }

    assert estimated_seconds(
        ["app.pkg.__init__.f__mutmut_1", "app.other.g__mutmut_1"], stats
    ) == {"app.pkg.__init__.f__mutmut_1": 3.25, "app.other.g__mutmut_1": 0.0}


class _MutationData:
    def __init__(self, exit_codes: dict[str, int | None]) -> None:
        self.exit_code_by_key = exit_codes
        self.saves = 0

    def save(self) -> None:
        self.saves += 1


def _metadata_cli(*files: _MutationData) -> SimpleNamespace:
    def collect(*, mutant_names):
        found = [
            (data, name, code)
            for data in files
            for name, code in data.exit_code_by_key.items()
            if name in mutant_names
        ]
        return found, {}

    return SimpleNamespace(
        config=lambda: SimpleNamespace(), collect_source_file_mutation_data=collect
    )


def test_a_confirmation_forgets_the_first_verdict_of_its_survivors() -> None:
    first = _MutationData({"app.a__mutmut_1": 0, "app.a__mutmut_2": 1})
    second = _MutationData({"app.b__mutmut_1": 0, "app.b__mutmut_2": 0})

    reset_survivor_verdicts(
        _metadata_cli(first, second), ["app.a__mutmut_1", "app.b__mutmut_1"]
    )

    assert first.exit_code_by_key == {"app.a__mutmut_1": None, "app.a__mutmut_2": 1}
    assert second.exit_code_by_key == {"app.b__mutmut_1": None, "app.b__mutmut_2": 0}
    assert (first.saves, second.saves) == (1, 1)


@pytest.mark.parametrize("name", ["app.a__mutmut_2", "app.a__mutmut_9"])
def test_a_confirmation_takes_survivors_only(name) -> None:
    data = _MutationData({"app.a__mutmut_1": 0, "app.a__mutmut_2": 1})

    with pytest.raises(RuntimeError, match="exactly survivors"):
        reset_survivor_verdicts(_metadata_cli(data), ["app.a__mutmut_1", name])

    assert data.exit_code_by_key == {"app.a__mutmut_1": 0, "app.a__mutmut_2": 1}
    assert data.saves == 0


def test_a_confirmation_records_every_cost_and_takes_every_survivor(tmp_path) -> None:
    data = _MutationData({"app.a__mutmut_1": 0, "app.hub__mutmut_1": 0})
    stats = {
        "tests_by_mangled_function_name": {"app.a": ["t1"], "app.hub": ["t2"]},
        "duration_by_test": {"t1": 4.0, "t2": 3000.0},
    }
    report = tmp_path / "evidence" / "confirmation.json"

    prepared = prepare_confirmation(
        _metadata_cli(data),
        ["app.a__mutmut_1", "app.hub__mutmut_1"],
        stats=stats,
        box_seconds=1500,
        allowance_seconds=6.0,
        report_path=report,
    )

    # The rounds run what fits of a map that does not fit whole.
    assert prepared == ["app.a__mutmut_1", "app.hub__mutmut_1"]
    assert set(data.exit_code_by_key.values()) == {None}
    assert json.loads(report.read_text(encoding="utf-8")) == {
        "schema_version": 2,
        "first_round_seconds": 10.0,
        "rounds": {},
        "box_seconds": 1500,
        "allowance_seconds": 6.0,
        "survivors": {"app.a__mutmut_1": 4.0, "app.hub__mutmut_1": 3000.0},
    }


def test_fixture_errors_travel_from_a_worker_to_the_parent(tmp_path) -> None:
    errors = FixtureErrors(tmp_path)

    assert errors.read("app.a__mutmut_1") is None
    errors.write("app.a__mutmut_1", [("t", "setup", "b"), ("t", "setup", "b")])
    assert errors.read("app.a__mutmut_1") == [["t", "setup", "b"]]
    errors.discard("app.a__mutmut_1")
    errors.discard("app.a__mutmut_1")
    assert errors.read("app.a__mutmut_1") is None


_BROKEN = "import pytest\n@pytest.fixture\ndef broken():\n    raise OSError\n"
_SCENARIOS = {
    "passed": "def test_ok():\n    pass\n",
    "failed": "def test_bad():\n    assert False\n",
    "setup_error": _BROKEN + "def test_needs(broken):\n    pass\n",
    "teardown_error": (
        "import pytest\n@pytest.fixture\ndef leaky():\n    yield\n"
        "    raise OSError\ndef test_needs(leaky):\n    pass\n"
    ),
    "setup_error_then_failure": (
        _BROKEN + "def test_needs(broken):\n    pass\n"
        "def test_bad():\n    assert False\n"
    ),
    "stops_at_first_failure": (
        "from pathlib import Path\ndef test_bad():\n    assert False\n"
        "def test_later():\n    Path('later-ran').touch()\n"
    ),
    "import_error": "import a_module_that_does_not_exist\n",
    "usage_error": None,
}


class _PytestRunner:
    def __init__(self) -> None:
        self._pytest_add_cli_args: list[str] = []

    def execute_pytest(self, params, **kwargs) -> int:
        code = int(pytest.main(params + self._pytest_add_cli_args, **kwargs))
        if code == 4:
            raise RuntimeError("mutmut rejects a usage error")
        return code


def _run_named_tests(runner, *, mutant_name, tests) -> int:
    params = ["--rootdir=.", "-x", "-q", "-p", "no:cacheprovider", "-p", "no:randomly"]
    return runner.execute_pytest([*params, *tests])


def _judge_every_scenario(directory: str) -> None:
    """Run in a fresh process: real pytest sessions, one per scenario."""

    os.chdir(directory)
    results: dict[str, object] = {}
    for name, source in _SCENARIOS.items():
        target = f"test_{name}.py"
        if source is not None:
            Path(target).write_text(source, encoding="utf-8")
        results[name] = run_judged_tests(
            _run_named_tests,
            _PytestRunner(),
            mutant_name=name,
            tests=[target],
            fixture_errors=FixtureErrors(Path(directory)),
        )
    results["later_test_ran"] = Path("later-ran").exists()
    errors = FixtureErrors(Path(directory))
    results["recorded"] = sorted(
        name for name in _SCENARIOS if errors.read(name) is not None
    )
    Path("verdicts.json").write_text(json.dumps(results), encoding="utf-8")


def test_a_worker_reports_a_kill_only_for_a_failed_test(tmp_path) -> None:
    """Setup, teardown, import and usage errors are not kills."""

    (tmp_path / "pytest.ini").write_text("[pytest]\n", encoding="utf-8")
    process = multiprocessing.get_context("spawn").Process(
        target=_judge_every_scenario, args=(str(tmp_path),)
    )
    process.start()
    process.join(timeout=180)

    assert process.exitcode == 0
    verdicts = json.loads((tmp_path / "verdicts.json").read_text(encoding="utf-8"))
    assert verdicts == {
        "passed": 0,
        "failed": KILLED_EXIT_CODE,
        "setup_error": UNJUDGED_EXIT_CODE,
        "teardown_error": UNJUDGED_EXIT_CODE,
        "setup_error_then_failure": KILLED_EXIT_CODE,
        "stops_at_first_failure": KILLED_EXIT_CODE,
        "import_error": UNJUDGED_EXIT_CODE,
        "usage_error": UNJUDGED_EXIT_CODE,
        "later_test_ran": False,
        # Only these can be repeated alone.
        "recorded": ["setup_error", "teardown_error"],
    }


def test_the_control_name_matches_no_trampoline() -> None:
    # A trampoline runs a mutant only for a name of its own module plus a dot.
    assert "." not in pool_module.CONTROL_NAME_PREFIX


def _stats(mapping: dict[str, list[str]], durations: dict[str, float]) -> dict:
    return {
        "tests_by_mangled_function_name": mapping,
        "duration_by_test": durations,
    }


_HUB = "app.core.csrf.x_check"


_OWN = "tests/test_csrf_tokens.py::test_token"
_NARROW = "tests/test_forms.py::test_form"
_BROAD = "tests/test_api.py::test_page"
_QUICK_BROAD = "tests/test_api.py::test_ping"


def _hub_stats() -> dict:
    return _stats(
        {
            _HUB: [_QUICK_BROAD, _BROAD, _NARROW, _OWN],
            "app.a.x_one": [_BROAD, _QUICK_BROAD, _NARROW],
            "app.a.x_two": [_BROAD, _QUICK_BROAD],
        },
        {_OWN: 4.0, _NARROW: 3.0, _BROAD: 2.0, _QUICK_BROAD: 1.0},
    )


def test_the_most_specific_tests_of_a_mutant_run_first() -> None:
    selection = ConfirmationSelection(_hub_stats())

    # The module's own file, then the test that reaches fewer functions, then
    # the faster of two equally broad tests.
    assert selection.order(f"{_HUB}__mutmut_1") == [
        _OWN,
        _NARROW,
        _QUICK_BROAD,
        _BROAD,
    ]


@pytest.mark.parametrize(
    ("mutant", "own"),
    [
        ("app.core.csrf.xǁGuardǁcheck__mutmut_1", "tests/test_csrf.py::test"),
        ("app.services.__init__.x_run__mutmut_1", "tests/test_services.py::test"),
        ("app.event_bus.x_send__mutmut_1", "tests/test_event_bus_close.py::test"),
    ],
)
def test_a_test_file_named_after_the_module_is_its_own(mutant, own) -> None:
    other = "tests/test_event.py::test"
    function = mutant.replace("__init__.", "").partition("__mutmut_")[0]
    selection = ConfirmationSelection(
        _stats({function: [other, own]}, {other: 0.1, own: 5.0})
    )

    assert selection.order(mutant) == [own, other]


def test_a_round_takes_the_next_tests_of_the_order() -> None:
    tests = ["tests/test_a.py::one", "tests/test_b.py::two", "tests/test_a.py::three"]
    selection = ConfirmationSelection(
        _stats({"app.m.x_f": tests}, dict(zip(tests, [1.0, 2.0, 3.0], strict=True)))
    )
    mutant = "app.m.x_f__mutmut_1"

    assert selection.part(mutant, 0, 100.0) == (tests, 6.0, 3)
    assert selection.part(mutant, 0, 3.0) == (tests[:2], 3.0, 2)
    # At least one test, however long it takes.
    assert selection.part(mutant, 2, 0.5) == (tests[2:], 3.0, 3)


def test_a_mutant_that_stays_alive_runs_the_rest_of_its_map_once(tmp_path) -> None:
    inner = _Inner(1)
    stats = _hub_stats()
    mutant = f"{_HUB}__mutmut_1"
    pool = _pool(
        inner,
        tmp_path,
        selection=ConfirmationSelection(stats, first_round_seconds=4.0),
    )

    verdicts = _drive(pool, [(mutant, stats["duration_by_test"], 10.0)])

    # 4 s, then up to 8 s: nothing twice, and each part behind its own control.
    assert [(tests, estimated) for _, tests, _, estimated, _ in inner.started] == [
        ((_OWN,), 4.0),
        ((_OWN,), 4.0),
        ((_NARROW, _QUICK_BROAD, _BROAD), 6.0),
        ((_NARROW, _QUICK_BROAD, _BROAD), 6.0),
    ]
    assert verdicts == {mutant: 0}
    assert pool.rounds[mutant]["run_tests"] == 4
    assert pool.cut_maps == []


def test_every_mutant_runs_its_first_part_before_any_runs_its_second(
    tmp_path,
) -> None:
    inner = _Inner(1)
    hub = f"{_HUB}__mutmut_1"
    small = "app.a.x_two__mutmut_1"
    pool = _pool(
        inner,
        tmp_path,
        selection=ConfirmationSelection(_hub_stats(), first_round_seconds=2.0),
    )

    verdicts = _drive(pool, [(hub, [_OWN], 10.0), (small, [_BROAD, _QUICK_BROAD], 3.0)])

    mutants = [n for n in _names(inner) if not n.startswith(CONTROL_NAME_PREFIX)]
    # Cheapest part first; then the smaller remaining map first.
    assert mutants == [small, hub, small, hub, hub]
    assert verdicts == {hub: 0, small: 0}


def test_a_kill_ends_a_mutants_rounds(tmp_path) -> None:
    mutant = f"{_HUB}__mutmut_1"
    inner = _Inner(1, {mutant: [KILLED_EXIT_CODE]})
    pool = _pool(
        inner,
        tmp_path,
        selection=ConfirmationSelection(_hub_stats(), first_round_seconds=4.0),
    )

    assert _drive(pool, [(mutant, [_OWN], 10.0)]) == {mutant: KILLED_EXIT_CODE}
    assert _names(inner).count(mutant) == 1


def test_a_mutant_the_box_cannot_finish_survives_with_its_cut_recorded(
    tmp_path,
) -> None:
    now = [0.0]
    inner = _Inner(1)
    inner.on_submit = lambda name: now.__setitem__(0, now[0] + 10.0)
    mutant = f"{_HUB}__mutmut_1"
    pool = _pool(
        inner,
        tmp_path,
        selection=ConfirmationSelection(_hub_stats(), first_round_seconds=4.0),
        deadline=30.0,
        clock=lambda: now[0],
    )

    # The control and the first part take 20 s; the rest no longer fits.
    assert _drive(pool, [(mutant, [_OWN], 10.0)]) == {mutant: 0}
    assert pool.cut_maps == [mutant]
    assert pool.rounds == {
        mutant: {
            "mapped_tests": 4,
            "mapped_seconds": 10.0,
            "run_tests": 1,
            "run_seconds": 4.0,
        }
    }
    assert pool.not_started == []


def test_a_round_that_no_longer_fits_is_shortened_to_what_does(tmp_path) -> None:
    now = [0.0]
    inner = _Inner(1)
    inner.on_submit = lambda name: now.__setitem__(0, now[0] + 10.0)
    mutant = f"{_HUB}__mutmut_1"
    pool = _pool(
        inner,
        tmp_path,
        selection=ConfirmationSelection(_hub_stats(), first_round_seconds=4.0),
        deadline=45.0,
        clock=lambda: now[0],
    )

    assert _drive(pool, [(mutant, [_OWN], 10.0)]) == {mutant: 0}
    # The second round would not end in time as a whole; two of its tests do.
    assert [tests for name, tests, *_ in inner.started if name == mutant] == [
        (_OWN,),
        (_NARROW, _QUICK_BROAD),
    ]
    assert pool.rounds[mutant]["run_tests"] == 3
    assert pool.rounds[mutant]["run_seconds"] == 8.0


def test_a_mutant_none_of_whose_tests_ran_has_no_verdict(tmp_path) -> None:
    mutant = f"{_HUB}__mutmut_1"
    inner = _Inner(1)
    pool = _pool(
        inner,
        tmp_path,
        selection=ConfirmationSelection(_hub_stats(), first_round_seconds=4.0),
        deadline=5.0,
        clock=lambda: 0.0,
    )

    assert _drive(pool, [(mutant, [_OWN], 10.0)]) == {mutant: None}
    assert inner.started == []
    assert pool.not_started == [mutant]
    assert pool.rounds == {}


def test_every_round_is_recorded_before_the_next_one_starts(tmp_path) -> None:
    mutant = f"{_HUB}__mutmut_1"
    inner = _Inner(1)
    seen: list[int] = []
    records: list[dict] = []
    pool = _pool(
        inner,
        tmp_path,
        selection=ConfirmationSelection(_hub_stats(), first_round_seconds=4.0),
        on_round=lambda rounds: (
            seen.append(len(inner.started)),
            records.append(dict(rounds[mutant])),
        ),
    )

    _drive(pool, [(mutant, [_OWN], 10.0)])

    # Each record follows its own round: a killed run keeps the earlier ones.
    assert seen == [2, 4]
    assert [record["run_tests"] for record in records] == [1, 4]


def test_the_confirmation_report_is_replaced_with_the_records(tmp_path) -> None:
    mutant = f"{_HUB}__mutmut_1"
    data = _MutationData({mutant: 0})
    report = tmp_path / "confirmation.json"

    prepared = prepare_confirmation(
        _metadata_cli(data),
        [mutant],
        stats=_hub_stats(),
        box_seconds=12.0,
        allowance_seconds=6.0,
        report_path=report,
    )
    write_round_records(report, {mutant: {"run_tests": 1, "mapped_tests": 4}})

    # Nothing is left out before the rounds, however large its map is.
    assert prepared == [mutant]
    written = json.loads(report.read_text(encoding="utf-8"))
    assert written["schema_version"] == 2
    assert written["first_round_seconds"] == 10.0
    assert written["survivors"] == {mutant: 10.0}
    assert written["rounds"] == {mutant: {"run_tests": 1, "mapped_tests": 4}}
    assert [path.name for path in tmp_path.glob("confirmation*")] == [
        "confirmation.json"
    ]


def test_reset_survivor_verdicts_skips_collection_when_empty() -> None:
    cli = SimpleNamespace(
        config=lambda: SimpleNamespace(
            process_isolation="fork", timeout_constant=6.0, timeout_multiplier=15.0
        ),
        collect_source_file_mutation_data=lambda **_k: pytest.fail(
            "should not scan metadata for empty survivor list"
        ),
    )

    reset_survivor_verdicts(cli, ())


def _lifecycle_report(
    when: str,
    nodeid: str,
    *,
    passed: bool = False,
    failed: bool = False,
    skipped: bool = False,
    wasxfail: str | None = None,
) -> SimpleNamespace:
    report = SimpleNamespace(
        when=when,
        nodeid=nodeid,
        passed=passed,
        failed=failed,
        skipped=skipped,
        longrepr=None,
    )
    if wasxfail is not None:
        report.wasxfail = wasxfail
    return report


@pytest.mark.parametrize(
    "phase",
    ["setup", "call", "teardown"],
)
def test_a_skipped_test_in_any_phase_never_counts_as_passed(phase: str) -> None:
    nodeid = "tests/test_pg.py::test_lock"
    verdict = ConfirmingWorkerVerdict(expected_tests=[nodeid])
    verdict.pytest_collection_finish(
        SimpleNamespace(items=[SimpleNamespace(nodeid=nodeid)])
    )
    if phase != "setup":
        verdict.pytest_runtest_logreport(
            _lifecycle_report("setup", nodeid, passed=True)
        )
    if phase == "teardown":
        verdict.pytest_runtest_logreport(_lifecycle_report("call", nodeid, passed=True))
    verdict.pytest_runtest_logreport(_lifecycle_report(phase, nodeid, skipped=True))

    assert verdict.exit_code(0) == UNJUDGED_EXIT_CODE


@pytest.mark.parametrize(
    ("outcome_kwargs", "reason"),
    [
        ({"skipped": True}, "known bug"),
        ({"passed": True}, ""),
    ],
    ids=["xfail", "xpass-empty-reason"],
)
def test_xfail_and_xpass_never_count_as_passed(
    outcome_kwargs: dict[str, bool], reason: str
) -> None:
    nodeid = "tests/test_pg.py::test_lock"
    verdict = ConfirmingWorkerVerdict(expected_tests=[nodeid])
    verdict.pytest_collection_finish(
        SimpleNamespace(items=[SimpleNamespace(nodeid=nodeid)])
    )
    verdict.pytest_runtest_logreport(
        _lifecycle_report("call", nodeid, wasxfail=reason, **outcome_kwargs)
    )

    assert verdict.exit_code(0) == UNJUDGED_EXIT_CODE


def test_module_skip_exit_five_deselection_and_unrun_tests_never_count_as_passed() -> (
    None
):
    first = "tests/test_a.py::test_one"
    second = "tests/test_b.py::test_two"

    verdict = ConfirmingWorkerVerdict(expected_tests=[first])
    verdict.pytest_collectreport(
        SimpleNamespace(nodeid="tests/test_b.py", skipped=True)
    )
    verdict.pytest_runtest_logreport(_lifecycle_report("call", first, passed=True))
    assert verdict.exit_code(0) == UNJUDGED_EXIT_CODE

    empty = ConfirmingWorkerVerdict(expected_tests=[first])
    assert empty.exit_code(5) == UNJUDGED_EXIT_CODE

    deselected = ConfirmingWorkerVerdict(expected_tests=[first])
    deselected.pytest_deselected([SimpleNamespace(nodeid=second)])
    deselected.pytest_runtest_logreport(_lifecycle_report("call", first, passed=True))
    assert deselected.exit_code(0) == UNJUDGED_EXIT_CODE

    early = ConfirmingWorkerVerdict(expected_tests=[first, second])
    early.pytest_collection_finish(
        SimpleNamespace(
            items=[SimpleNamespace(nodeid=first), SimpleNamespace(nodeid=second)]
        )
    )
    early.pytest_runtest_logreport(_lifecycle_report("call", first, passed=True))
    assert early.exit_code(0) == UNJUDGED_EXIT_CODE

    missing = ConfirmingWorkerVerdict(
        expected_tests=["mutants/tests/test_a.py::test_one", second]
    )
    missing.pytest_collection_finish(
        SimpleNamespace(items=[SimpleNamespace(nodeid="tests/test_a.py::test_one")])
    )
    missing.pytest_runtest_logreport(
        _lifecycle_report("call", "tests/test_a.py::test_one", passed=True)
    )
    assert missing.exit_code(0) == UNJUDGED_EXIT_CODE

    clean = ConfirmingWorkerVerdict(
        expected_tests=["mutants/tests/test_a.py::test_one"]
    )
    clean.pytest_collection_finish(
        SimpleNamespace(items=[SimpleNamespace(nodeid="tests/test_a.py::test_one")])
    )
    clean.pytest_runtest_logreport(
        _lifecycle_report("call", "tests/test_a.py::test_one", passed=True)
    )
    assert clean.exit_code(0) == 0


def test_skipped_control_fails_and_skipped_mutant_does_not_record_round(
    tmp_path: Path,
) -> None:
    mutant = f"{_HUB}__mutmut_1"
    failing_control = _Inner(1, {f"{CONTROL_NAME_PREFIX}1": [UNJUDGED_EXIT_CODE]})
    with pytest.raises(ControlFailed, match=f"exit code {UNJUDGED_EXIT_CODE}\\)"):
        _drive(_pool(failing_control, tmp_path), [(mutant, [_OWN], 4.0)])

    inner = _Inner(1, {mutant: [UNJUDGED_EXIT_CODE]})
    recorded: list[dict] = []
    pool = _pool(
        inner,
        tmp_path,
        selection=ConfirmationSelection(_hub_stats(), first_round_seconds=4.0),
        on_round=lambda rounds: recorded.append(dict(rounds)),
    )
    verdicts = _drive(pool, [(mutant, [_OWN], 10.0)])
    assert verdicts == {mutant: UNJUDGED_EXIT_CODE}
    assert recorded == []
    assert pool.rounds == {}


# Synthetic temp-file scenarios executed only in a spawned pytest child.
_SKIP_SCENARIOS = {
    "mark_skip": (
        {
            "test_mark_skip.py": (
                "from pytest import mark\n@mark.skip('off')\ndef test_s():\n    pass\n"
            )
        },
        ["test_mark_skip.py::test_s"],
        [],
    ),
    "fixture_skip": (
        {
            "test_fixture_skip.py": (
                "from pytest import fixture\n"
                "from _pytest.outcomes import skip as skip_outcome\n"
                "@fixture\ndef skip_me():\n    skip_outcome('no db')\n"
                "def test_s(skip_me):\n    pass\n"
            )
        },
        ["test_fixture_skip.py::test_s"],
        [],
    ),
    "call_skip": (
        {
            "test_call_skip.py": (
                "from _pytest.outcomes import skip as skip_outcome\n"
                "def test_s():\n    skip_outcome('later')\n"
            )
        },
        ["test_call_skip.py::test_s"],
        [],
    ),
    "teardown_skip": (
        {
            "test_teardown_skip.py": (
                "from pytest import fixture\n"
                "from _pytest.outcomes import skip as skip_outcome\n"
                "@fixture\ndef fin():\n    yield\n    skip_outcome('td')\n"
                "def test_s(fin):\n    pass\n"
            )
        },
        ["test_teardown_skip.py::test_s"],
        [],
    ),
    "xfail": (
        {
            "test_xfail.py": (
                "from pytest import mark\n"
                "@mark.xfail(reason='bug')\ndef test_x():\n    assert False\n"
            )
        },
        ["test_xfail.py::test_x"],
        [],
    ),
    "xpass_empty": (
        {
            "test_xpass_empty.py": (
                "from pytest import mark\n"
                "@mark.xfail(strict=False, reason='')\ndef test_x():\n    pass\n"
            )
        },
        ["test_xpass_empty.py::test_x"],
        [],
    ),
    "module_skip_alone": (
        {
            "test_mod_skip.py": (
                "from _pytest.outcomes import skip as skip_outcome\n"
                "skip_outcome('no env', allow_module_level=True)\n"
                "def test_s():\n    pass\n"
            )
        },
        ["test_mod_skip.py"],
        [],
    ),
    "module_skip_with_pass": (
        {
            "test_mod_skip2.py": (
                "from _pytest.outcomes import skip as skip_outcome\n"
                "skip_outcome('no env', allow_module_level=True)\n"
                "def test_s():\n    pass\n"
            ),
            "test_mod_ok.py": "def test_ok():\n    pass\n",
        },
        ["test_mod_skip2.py", "test_mod_ok.py"],
        [],
    ),
    "deselected_all": (
        {"test_desel_all.py": "def test_only():\n    pass\n"},
        ["test_desel_all.py::test_only"],
        ["-k", "does_not_match"],
    ),
    "deselected_partial": (
        {
            "test_desel_part.py": (
                "def test_keep():\n    pass\ndef test_drop():\n    pass\n"
            )
        },
        ["test_desel_part.py"],
        ["-k", "keep"],
    ),
    "early_exit_zero": (
        {
            "test_early_exit.py": (
                "from _pytest.outcomes import exit as exit_session\n"
                "def test_a():\n    exit_session('stop', returncode=0)\n"
                "def test_b():\n    pass\n"
            )
        },
        ["test_early_exit.py"],
        [],
    ),
}


def _judge_skip_scenarios(directory: str) -> None:
    os.chdir(directory)
    results: dict[str, int] = {}
    for name, (files, tests, extra_args) in _SKIP_SCENARIOS.items():
        for filename, content in files.items():
            Path(filename).write_text(content, encoding="utf-8")

        def run_with_args(
            runner: Any,
            *,
            mutant_name: str | None,
            tests: list[str],
            _extra: list[str] = extra_args,
        ) -> int:
            params = [
                "--rootdir=.",
                "-q",
                "-p",
                "no:cacheprovider",
                "-p",
                "no:randomly",
                *_extra,
                *tests,
            ]
            return int(runner.execute_pytest(params))

        results[name] = run_judged_tests(
            run_with_args,
            _PytestRunner(),
            mutant_name=name,
            tests=tests,
            fixture_errors=FixtureErrors(Path(directory)),
            confirm_kills=True,
        )
    Path("skip-verdicts.json").write_text(json.dumps(results), encoding="utf-8")


def test_skipped_deselected_and_empty_runs_never_count_as_passed(
    tmp_path: Path,
) -> None:
    (tmp_path / "pytest.ini").write_text("[pytest]\n", encoding="utf-8")
    process = multiprocessing.get_context("spawn").Process(
        target=_judge_skip_scenarios, args=(str(tmp_path),)
    )
    process.start()
    process.join(timeout=180)

    assert process.exitcode == 0
    verdicts = json.loads((tmp_path / "skip-verdicts.json").read_text(encoding="utf-8"))
    assert verdicts == dict.fromkeys(_SKIP_SCENARIOS, UNJUDGED_EXIT_CODE)


def _exc_from_module(
    module_name: str,
    qualname: str,
    *,
    base: type[BaseException] = Exception,
    attrs: dict[str, Any] | None = None,
) -> BaseException:
    cls = type(qualname, (base,), {"__module__": module_name, "__qualname__": qualname})
    exc = cls("synthetic")
    for key, value in (attrs or {}).items():
        setattr(exc, key, value)
    return exc


@pytest.fixture
def owned_tree(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Work in an empty repository of its own and return its root.

    The synthetic frames below name files that do not exist. Under the real
    ``app`` directory coverage would measure them and could not write a report.
    """

    root = tmp_path / "repo"
    for name in ("app", "tests"):
        (root / name).mkdir(parents=True)
    monkeypatch.chdir(root)
    return root.resolve()


def _attach_frame(exc: BaseException, filename: str, func_name: str) -> BaseException:
    assert not Path(filename).is_relative_to(_MEASURED_SOURCE), filename
    code = compile(
        f"def {func_name}():\n    raise exc\n",
        filename,
        "exec",
    )
    func_code = code.co_consts[0]
    fn = FunctionType(func_code, {"exc": exc}, func_name)
    try:
        fn()
    except BaseException as raised:
        return raised
    raise AssertionError("unreachable")


def _wrap_chain(
    outer: BaseException,
    inner: BaseException,
    *,
    via: str,
) -> BaseException:
    if via == "cause":
        outer.__cause__ = inner
    elif via == "context":
        outer.__context__ = inner
        outer.__suppress_context__ = True
    elif via == "orig":
        outer.orig = inner
    return outer


def _make_call_failure_verdict(
    exc: BaseException,
    *,
    nodeid: str = "tests/test_pg.py::test_lock",
    when: str = "call",
) -> ConfirmingWorkerVerdict:
    verdict = ConfirmingWorkerVerdict(expected_tests=[nodeid])
    verdict.pytest_sessionstart(SimpleNamespace(shouldfail=False))
    call = SimpleNamespace(excinfo=SimpleNamespace(value=exc))
    report = SimpleNamespace(
        nodeid=nodeid,
        when=when,
        failed=True,
        passed=False,
        skipped=False,
        longrepr=SimpleNamespace(
            reprcrash=SimpleNamespace(message=f"{type(exc).__name__}: boom")
        ),
    )

    def _run_hook() -> Any:
        gen = verdict.pytest_runtest_makereport(SimpleNamespace(nodeid=nodeid), call)
        next(gen)
        try:
            gen.send(SimpleNamespace(get_result=lambda: report))
        except StopIteration:
            pass
        return report

    verdict.pytest_runtest_logreport(_run_hook())
    return verdict


def _make_infra_cases(root: Path) -> list[tuple[str, BaseException]]:
    import errno
    import sqlite3
    import subprocess

    owned_app = str(root / "app" / "services" / "sample.py")
    owned_test = str(root / "tests" / "test_sample.py")

    owned_pg_err = _exc_from_module(
        "tests.fixtures.owned_baseline_postgres",
        "OwnedPostgresError",
        base=RuntimeError,
    )
    live_render_err = _exc_from_module(
        "scripts.quality.render_live_alembic_sql", "LiveRenderError", base=RuntimeError
    )
    docker_err = _exc_from_module("docker.errors", "APIError")
    requests_err = _exc_from_module("requests.exceptions", "RequestException")
    urllib3_err = _exc_from_module("urllib3.exceptions", "HTTPError")
    httpx_err = _exc_from_module("httpx", "TransportError")
    httpcore_err = _exc_from_module("httpcore", "NetworkError")
    subprocess_err = _exc_from_module(
        "subprocess", "TimeoutExpired", base=subprocess.SubprocessError
    )
    sa_timeout = _exc_from_module("sqlalchemy.exc", "TimeoutError")
    sa_disconnect = _exc_from_module("sqlalchemy.exc", "DisconnectionError")
    sa_interface = _exc_from_module("sqlalchemy.exc", "InterfaceError")
    sa_invalidated = _exc_from_module(
        "sqlalchemy.exc", "DBAPIError", attrs={"connection_invalidated": True}
    )
    sa_sqlstate_08 = _exc_from_module(
        "sqlalchemy.exc",
        "DBAPIError",
        attrs={"orig": SimpleNamespace(sqlstate="08006")},
    )
    sa_sqlstate_53 = _exc_from_module(
        "sqlalchemy.exc",
        "DBAPIError",
        attrs={"orig": SimpleNamespace(sqlstate="53100")},
    )
    sa_sqlstate_53300 = _exc_from_module(
        "sqlalchemy.exc",
        "DBAPIError",
        attrs={"orig": SimpleNamespace(sqlstate="53300")},
    )
    sa_sqlstate_57014 = _exc_from_module(
        "sqlalchemy.exc",
        "DBAPIError",
        attrs={"orig": SimpleNamespace(sqlstate="57014")},
    )
    sa_sqlstate_55p03 = _exc_from_module(
        "sqlalchemy.exc",
        "DBAPIError",
        attrs={"orig": SimpleNamespace(sqlstate="55P03")},
    )
    sa_sqlstate_57p01 = _exc_from_module(
        "sqlalchemy.exc",
        "DBAPIError",
        attrs={"orig": SimpleNamespace(sqlstate="57P01")},
    )
    sa_sqlstate_25p03 = _exc_from_module(
        "sqlalchemy.exc",
        "DBAPIError",
        attrs={"orig": SimpleNamespace(sqlstate="25P03")},
    )
    sa_sqlstate_58000 = _exc_from_module(
        "sqlalchemy.exc",
        "DBAPIError",
        attrs={"orig": SimpleNamespace(sqlstate="58000")},
    )
    sa_sqlstate_58030 = _exc_from_module(
        "sqlalchemy.exc",
        "DBAPIError",
        attrs={"orig": SimpleNamespace(sqlstate="58030")},
    )
    sa_sqlstate_xx000 = _exc_from_module(
        "sqlalchemy.exc",
        "DBAPIError",
        attrs={"orig": SimpleNamespace(sqlstate="XX000")},
    )
    psycopg_no_sqlstate = _exc_from_module(
        "psycopg", "OperationalError", attrs={"sqlstate": None}
    )
    sa_op_none = _exc_from_module(
        "sqlalchemy.exc", "OperationalError", attrs={"orig": None}
    )
    asyncpg_connect_timeout = _attach_frame(
        TimeoutError("connect"),
        str(root / ".venv" / "Lib" / "site-packages" / "asyncpg" / "connection.py"),
        "connect",
    )
    masked_context = _wrap_chain(
        _attach_frame(
            _exc_from_module("app.cli.migrate_passwords", "InventoryAccessError"),
            owned_app,
            "count_users",
        ),
        asyncpg_connect_timeout,
        via="context",
    )
    task_group_timeout = ExceptionGroup(
        "unhandled",
        [
            _attach_frame(AssertionError("other"), owned_test, "test_lock"),
            asyncpg_connect_timeout,
        ],
    )
    outcome_base = type(
        "OutcomeException", (BaseException,), {"__module__": "_pytest.outcomes"}
    )
    pytest_failed_cls = type("Failed", (outcome_base,), {"__module__": "builtins"})
    pytest_timeout_exc = _attach_frame(
        pytest_failed_cls("Timeout (>5s) from pytest-timeout."),
        str(root / ".venv" / "Lib" / "site-packages" / "pytest_timeout.py"),
        "timeout_sigalrm",
    )
    os_enospc = _attach_frame(OSError(errno.ENOSPC, "no space"), owned_app, "write")
    os_refused = _attach_frame(
        OSError(errno.ECONNREFUSED, "refused"), owned_app, "dial"
    )
    conn_reset_driver = _attach_frame(
        ConnectionResetError("reset"),
        str(root / ".venv" / "Lib" / "site-packages" / "asyncpg" / "protocol.py"),
        "read",
    )
    eof_driver = _attach_frame(
        EOFError("eof"),
        str(root / ".venv" / "Lib" / "site-packages" / "asyncio" / "streams.py"),
        "read",
    )
    sqlite_busy = sqlite3.OperationalError("locked")
    sqlite_busy.sqlite_errorcode = 5
    mem_err = _attach_frame(MemoryError("oom"), owned_app, "run")

    return [
        ("owned-postgres", _attach_frame(owned_pg_err, owned_test, "test_lock")),
        ("live-render", _attach_frame(live_render_err, owned_test, "test_lock")),
        ("docker-api", _attach_frame(docker_err, owned_test, "test_lock")),
        ("requests", _attach_frame(requests_err, owned_test, "test_lock")),
        ("urllib3", _attach_frame(urllib3_err, owned_test, "test_lock")),
        ("httpx", _attach_frame(httpx_err, owned_test, "test_lock")),
        ("httpcore", _attach_frame(httpcore_err, owned_test, "test_lock")),
        ("subprocess", _attach_frame(subprocess_err, owned_test, "test_lock")),
        ("sa-timeout", _attach_frame(sa_timeout, owned_app, "run")),
        ("sa-disconnect", _attach_frame(sa_disconnect, owned_app, "run")),
        ("sa-interface", _attach_frame(sa_interface, owned_app, "run")),
        ("sa-invalidated", _attach_frame(sa_invalidated, owned_app, "run")),
        ("sqlstate-08006", _attach_frame(sa_sqlstate_08, owned_app, "run")),
        ("sqlstate-53100", _attach_frame(sa_sqlstate_53, owned_app, "run")),
        ("sqlstate-53300", _attach_frame(sa_sqlstate_53300, owned_app, "run")),
        ("sqlstate-57014", _attach_frame(sa_sqlstate_57014, owned_app, "run")),
        ("sqlstate-55P03", _attach_frame(sa_sqlstate_55p03, owned_app, "run")),
        ("sqlstate-57P01", _attach_frame(sa_sqlstate_57p01, owned_app, "run")),
        ("sqlstate-25P03", _attach_frame(sa_sqlstate_25p03, owned_app, "run")),
        ("sqlstate-58000", _attach_frame(sa_sqlstate_58000, owned_app, "run")),
        ("sqlstate-58030", _attach_frame(sa_sqlstate_58030, owned_app, "run")),
        ("sqlstate-XX000", _attach_frame(sa_sqlstate_xx000, owned_app, "run")),
        ("psycopg-no-sqlstate", _attach_frame(psycopg_no_sqlstate, owned_app, "run")),
        ("sa-op-none", _attach_frame(sa_op_none, owned_app, "run")),
        ("asyncpg-connect-timeout", asyncpg_connect_timeout),
        ("masked-context-from-none", masked_context),
        ("exception-group-with-infra", task_group_timeout),
        ("pytest-timeout-hidden-frame", pytest_timeout_exc),
        ("os-enospc", os_enospc),
        ("os-econnrefused", os_refused),
        ("conn-reset-driver", conn_reset_driver),
        ("eof-driver", eof_driver),
        ("sqlite-busy", _attach_frame(sqlite_busy, owned_app, "run")),
        ("memory-error", mem_err),
    ]


def test_infrastructure_call_failures_are_never_kills_or_evidence(
    owned_tree: Path,
) -> None:
    for label, exc in _make_infra_cases(owned_tree):
        verdict = _make_call_failure_verdict(exc)
        assert verdict.infra_failure is True, label
        assert verdict.exit_code(1) == UNJUDGED_EXIT_CODE, label
        assert verdict.call_failure is None, label
        assert verdict.fixture_errors == [], label


def test_infrastructure_setup_is_not_recorded_and_teardown_invalidates_call(
    owned_tree: Path,
) -> None:
    owned_test = str(owned_tree / "tests" / "test_sample.py")
    docker_err = _attach_frame(
        _exc_from_module("docker.errors", "APIError"), owned_test, "fixture"
    )
    setup_verdict = _make_call_failure_verdict(docker_err, when="setup")
    assert setup_verdict.infra_failure is True
    assert setup_verdict.fixture_errors == []
    assert setup_verdict.exit_code(1) == UNJUDGED_EXIT_CODE

    nodeid = "tests/test_pg.py::test_lock"
    verdict = _make_call_failure_verdict(
        _attach_frame(AssertionError("real bug"), owned_test, "test_lock"),
        nodeid=nodeid,
        when="call",
    )
    assert verdict.exit_code(1) == KILLED_EXIT_CODE
    assert verdict.call_failure is not None
    call = SimpleNamespace(excinfo=SimpleNamespace(value=docker_err))
    td_report = SimpleNamespace(
        nodeid=nodeid, when="teardown", failed=True, passed=False, skipped=False
    )
    gen = verdict.pytest_runtest_makereport(SimpleNamespace(nodeid=nodeid), call)
    next(gen)
    try:
        gen.send(SimpleNamespace(get_result=lambda: td_report))
    except StopIteration:
        pass
    verdict.pytest_runtest_logreport(td_report)
    assert verdict.infra_failure is True
    assert verdict.call_failure is None
    assert verdict.exit_code(1) == UNJUDGED_EXIT_CODE


def test_message_text_never_triggers_infra_and_signatures_preserve_type_and_place(
    owned_tree: Path,
) -> None:
    root = owned_tree
    owned_app = str(root / "app" / "services" / "sample.py")
    owned_test = str(root / "tests" / "test_sample.py")
    third_party = str(
        root / ".venv" / "Lib" / "site-packages" / "some_lib" / "helper.py"
    )

    msg_only = _attach_frame(
        AssertionError("connection timeout docker exec server restart disk full"),
        owned_test,
        "test_lock",
    )
    v_msg = _make_call_failure_verdict(msg_only)
    assert v_msg.infra_failure is False
    assert v_msg.exit_code(1) == KILLED_EXIT_CODE
    assert v_msg.call_failure is not None
    assert v_msg.call_failure.signature.exc_type == "builtins.AssertionError"
    assert v_msg.call_failure.signature.place == (
        "tests/test_sample.py",
        "test_lock",
        2,
    )
    assert "connection timeout" not in json.dumps(v_msg.call_failure.to_dict())

    for sqlstate in ("58P01", "0A000", "25P02", "40P01", "42501", "23505"):
        db_exc = _attach_frame(
            _exc_from_module(
                "sqlalchemy.exc",
                "DBAPIError",
                attrs={"orig": SimpleNamespace(sqlstate=sqlstate)},
            ),
            owned_app,
            "query",
        )
        v_db = _make_call_failure_verdict(db_exc)
        assert v_db.infra_failure is False, sqlstate
        assert v_db.exit_code(1) == KILLED_EXIT_CODE, sqlstate
        assert v_db.call_failure is not None
        assert v_db.call_failure.signature.sqlstate == sqlstate

    test_timeout = _attach_frame(TimeoutError("wait_for"), owned_test, "test_lock")
    v_to = _make_call_failure_verdict(test_timeout)
    assert v_to.infra_failure is False
    assert v_to.exit_code(1) == KILLED_EXIT_CODE

    bare_os = _attach_frame(OSError(), owned_test, "fixture")
    v_os = _make_call_failure_verdict(bare_os, when="setup")
    assert v_os.infra_failure is False
    assert len(v_os.fixture_errors) == 1

    e1 = _attach_frame(AssertionError("a"), owned_test, "test_a")
    e2 = _attach_frame(ValueError("b"), owned_app, "fn_b")
    g1 = _make_call_failure_verdict(ExceptionGroup("g", [e1, e2]))
    g2 = _make_call_failure_verdict(ExceptionGroup("g", [e2, e1]))
    assert g1.call_failure == g2.call_failure

    foreign = _attach_frame(RuntimeError("boom"), third_party, "internal")
    foreign.__traceback__ = (
        foreign.__traceback__.tb_next if foreign.__traceback__ is not None else None
    )
    v_foreign = _make_call_failure_verdict(foreign)
    assert v_foreign.exit_code(1) == UNJUDGED_EXIT_CODE
    assert v_foreign.call_failure is None


def test_call_failures_store_round_trips_and_ignores_corrupt_json(
    tmp_path: Path,
) -> None:
    store = pool_module.CallFailures(tmp_path)
    failure = pool_module.CallFailure(
        nodeid="tests/test_pg.py::test_lock",
        signature=pool_module.ExceptionSignature(
            exc_type="builtins.AssertionError",
            place=("tests/test_pg.py", "test_lock", 12),
        ),
    )

    assert store.read("app.a__mutmut_1") is None
    store.write("app.a__mutmut_1", failure)
    assert store.read("app.a__mutmut_1") == failure
    store._path("app.b__mutmut_1").write_text("{not-json", encoding="utf-8")
    assert store.read("app.b__mutmut_1") is None
    store.discard("app.a__mutmut_1")
    store.discard("app.a__mutmut_1")
    assert store.read("app.a__mutmut_1") is None


def _sample_call_failure(
    nodeid: str = "tests/test_a.py::test_fast",
    *,
    exc_type: str = "builtins.AssertionError",
    place: tuple[str, str, int] = ("tests/test_a.py", "test_fast", 10),
    sqlstate: str | None = None,
) -> Any:
    return pool_module.CallFailure(
        nodeid=nodeid,
        signature=pool_module.ExceptionSignature(
            exc_type=exc_type,
            place=place,
            sqlstate=sqlstate,
        ),
    )


def _record_call_failures(
    inner: _Inner,
    tmp_path: Path,
    name: str,
    attempts: list[Any],
) -> None:
    store = pool_module.CallFailures(tmp_path)
    original_on_submit = inner.on_submit

    def on_submit(started: str) -> None:
        original_on_submit(started)
        if started == name and attempts:
            failure = attempts.pop(0)
            if failure is not None:
                store.write(name, failure)

    inner.on_submit = on_submit


def test_confirmed_kill_repeats_failing_test_alone_then_control_directly_after(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    broken = "app.a__mutmut_1"
    other = "app.b__mutmut_1"
    t1 = "tests/test_a.py::test_one"
    t2 = "tests/test_a.py::test_two"
    sig = _sample_call_failure(nodeid=t1)
    inner = _Inner(2, {broken: [KILLED_EXIT_CODE, KILLED_EXIT_CODE], other: [0]})
    _record_call_failures(inner, tmp_path, broken, [sig, sig])
    pool = _pool(inner, tmp_path, confirm_kills=True)

    verdicts = _drive(pool, [(broken, [t1, t2], 5.0), (other, SLOW, 3.0)])

    assert verdicts == {broken: KILLED_EXIT_CODE, other: 0}
    # After initial subset control + broken + any concurrent job drain:
    # confirm runs [t1] alone with mutant, then [t1] alone with fresh control
    # directly afterwards (never skipping via self._passed!).
    assert inner.started[-2][0] == broken
    assert inner.started[-2][1] == (t1,)
    assert inner.started[-1][0].startswith(CONTROL_NAME_PREFIX)
    assert inner.started[-1][1] == (t1,)
    assert inner.neighbours[-2:] == [0, 0]
    assert "confirmed" in capsys.readouterr().out


def test_unauthenticated_exit_code_one_and_non_evidence_codes_stay_unjudged(
    tmp_path: Path,
) -> None:
    broken = "app.a__mutmut_1"
    # Simulates pytest-timeout(method="thread") os._exit(1) or ForkRunner crash.
    inner_one = _Inner(1, {broken: [KILLED_EXIT_CODE]})
    pool_one = _pool(inner_one, tmp_path, confirm_kills=True)
    assert _drive(pool_one, [(broken, FAST, 1.0)]) == {broken: UNJUDGED_EXIT_CODE}
    assert _names(inner_one).count(broken) == 1

    # Exit codes 3 and 37 never pass through as killed or type-checked.
    for code in (3, 37):
        inner = _Inner(1, {broken: [code]})
        pool = _pool(inner, tmp_path, confirm_kills=True)
        assert _drive(pool, [(broken, FAST, 1.0)]) == {broken: UNJUDGED_EXIT_CODE}


@pytest.mark.parametrize(
    ("second_code", "second_failure", "control_code"),
    [
        (0, None, 0),
        (UNJUDGED_EXIT_CODE, None, 0),
        (-24, None, 0),
        (KILLED_EXIT_CODE, None, 0),
        (KILLED_EXIT_CODE, _sample_call_failure(exc_type="builtins.ValueError"), 0),
        (
            KILLED_EXIT_CODE,
            _sample_call_failure(place=("tests/test_a.py", "test_fast", 99)),
            0,
        ),
        (
            KILLED_EXIT_CODE,
            _sample_call_failure(nodeid="tests/test_a.py::test_other"),
            0,
        ),
        (KILLED_EXIT_CODE, _sample_call_failure(), KILLED_EXIT_CODE),
        (KILLED_EXIT_CODE, _sample_call_failure(), UNJUDGED_EXIT_CODE),
        (KILLED_EXIT_CODE, _sample_call_failure(), -24),
    ],
    ids=[
        "repeat-passes",
        "repeat-infra",
        "repeat-timeout",
        "repeat-missing-verdict-file",
        "different-exception-type",
        "different-place",
        "different-nodeid",
        "control-fails",
        "control-skipped-or-unjudged",
        "control-timeout",
    ],
)
def test_unconfirmed_repeat_never_counts_as_killed_or_survived(
    tmp_path: Path,
    second_code: int,
    second_failure: Any,
    control_code: int,
) -> None:
    mutant = f"{_HUB}__mutmut_1"
    first_failure = _sample_call_failure(nodeid=_OWN)
    if (
        second_failure is not None
        and second_failure.nodeid == "tests/test_a.py::test_fast"
    ):
        second_failure = _sample_call_failure(
            nodeid=_OWN,
            exc_type=second_failure.signature.exc_type,
            place=second_failure.signature.place,
        )
    inner = _Inner(
        1,
        {
            mutant: [KILLED_EXIT_CODE, second_code],
            f"{CONTROL_NAME_PREFIX}2": [control_code],
        },
    )
    _record_call_failures(inner, tmp_path, mutant, [first_failure, second_failure])
    recorded: list[dict] = []
    pool = _pool(
        inner,
        tmp_path,
        confirm_kills=True,
        selection=ConfirmationSelection(_hub_stats(), first_round_seconds=4.0),
        on_round=lambda rounds: recorded.append(dict(rounds)),
    )

    verdicts = _drive(pool, [(mutant, [_OWN], 4.0)])

    assert verdicts == {mutant: UNJUDGED_EXIT_CODE}
    assert recorded == []
    assert pool.rounds == {}
    if second_code == KILLED_EXIT_CODE and second_failure == first_failure:
        assert _names(inner)[-1] == f"{CONTROL_NAME_PREFIX}2"
    else:
        assert f"{CONTROL_NAME_PREFIX}2" not in _names(inner)


@pytest.mark.parametrize("exhaust_after", ["before-repeat", "before-control"])
def test_box_exhaustion_during_kill_confirmation_stays_unjudged(
    tmp_path: Path, exhaust_after: str
) -> None:
    now = [0.0]
    mutant = "app.a__mutmut_1"
    sig = _sample_call_failure(nodeid=FAST[0])
    inner = _Inner(1, {mutant: [KILLED_EXIT_CODE, KILLED_EXIT_CODE]})
    _record_call_failures(inner, tmp_path, mutant, [sig, sig])
    orig_wait = inner.wait_for_result

    def wait_for_result(timeout=None) -> SimpleNamespace:
        result = orig_wait(timeout)
        if result.mutant_name == mutant:
            now[0] += 100.0 if exhaust_after == "before-repeat" else 10.0
            if exhaust_after == "before-control" and now[0] >= 20.0:
                now[0] = 100.0
        return result

    inner.wait_for_result = wait_for_result
    # For before-control: deadline 30 allows mutant+control (16s) before step 1,
    # then step 1 finishes at t=20 so step 2 (8s) or at t=25 fails to fit.
    deadline = 50.0 if exhaust_after == "before-repeat" else 25.0
    if exhaust_after == "before-control":
        now[0] = 0.0

        def wait_before_control(timeout=None) -> SimpleNamespace:
            result = orig_wait(timeout)
            if result.mutant_name == mutant:
                now[0] += 10.0
            return result

        inner.wait_for_result = wait_before_control
        # After initial control (t=0): mutant #1 finishes at t=10 -> remaining=15,
        # fits runs=2? 2*(1+6)=14 <= 15 YES -> starts repeat! repeat finishes at t=20
        # -> remaining=5 < 7 -> control does NOT fit!
        pool = _pool(
            inner,
            tmp_path,
            confirm_kills=True,
            late_worker_seconds=0.0,
            deadline=deadline,
            clock=lambda: now[0],
        )
        verdicts = _drive(pool, [(mutant, FAST, 1.0)])
        assert verdicts == {mutant: UNJUDGED_EXIT_CODE}
        assert _names(inner) == [f"{CONTROL_NAME_PREFIX}1", mutant, mutant]
        return

    pool = _pool(
        inner,
        tmp_path,
        confirm_kills=True,
        late_worker_seconds=0.0,
        deadline=deadline,
        clock=lambda: now[0],
    )
    verdicts = _drive(pool, [(mutant, FAST, 1.0)])
    assert verdicts == {mutant: UNJUDGED_EXIT_CODE}
    assert _names(inner) == [f"{CONTROL_NAME_PREFIX}1", mutant]


def test_late_worker_seconds_zero_caps_wall_limit_at_deadline(tmp_path: Path) -> None:
    inner = _Inner(1)
    pool = _pool(
        inner,
        tmp_path,
        deadline=200.0,
        late_worker_seconds=0.0,
        clock=lambda: 0.0,
    )
    _drive(pool, [("app.a__mutmut_1", SLOW, 90.0)])
    limits = [round((started[3] + 6.0) * 15.0, 6) for started in inner.started]
    assert limits == [200.0, 200.0]


def test_kill_confirmation_runs_before_round_two_and_falls_back_for_file_target(
    tmp_path: Path,
) -> None:
    mutant = f"{_HUB}__mutmut_1"
    survivor = "app.a.x_one__mutmut_1"
    sig = _sample_call_failure(nodeid=_OWN)
    inner = _Inner(1, {mutant: [KILLED_EXIT_CODE, KILLED_EXIT_CODE], survivor: [0]})
    _record_call_failures(inner, tmp_path, mutant, [sig, sig])
    pool = _pool(
        inner,
        tmp_path,
        confirm_kills=True,
        selection=ConfirmationSelection(_hub_stats(), first_round_seconds=4.0),
    )
    verdicts = _drive(pool, [(mutant, [_OWN], 10.0), (survivor, [_NARROW], 3.0)])
    assert verdicts == {mutant: KILLED_EXIT_CODE, survivor: 0}
    names = _names(inner)
    confirm_idx = names.index(f"{CONTROL_NAME_PREFIX}3")
    second_survivor_idx = len(names) - 1 - names[::-1].index(survivor)
    assert confirm_idx < second_survivor_idx

    # File-level job target fallback when failed nodeid is not literally in job.tests.
    file_mutant = "app.f__mutmut_1"
    file_inner = _Inner(1, {file_mutant: [KILLED_EXIT_CODE, KILLED_EXIT_CODE]})
    file_sig = _sample_call_failure(nodeid="tests/test_a.py::test_fast")
    _record_call_failures(file_inner, tmp_path, file_mutant, [file_sig, file_sig])
    file_pool = _pool(file_inner, tmp_path, confirm_kills=True)
    assert _drive(file_pool, [(file_mutant, ["tests/test_a.py"], 1.0)]) == {
        file_mutant: KILLED_EXIT_CODE
    }
    assert file_inner.started[-2][1] == ("tests/test_a.py",)


def test_fixture_error_retry_runs_mutant_first_when_confirm_kills_enabled(
    tmp_path: Path,
) -> None:
    broken = "app.a__mutmut_1"
    inner = _Inner(1, {broken: [UNJUDGED_EXIT_CODE, UNJUDGED_EXIT_CODE]})
    _record_errors(inner, tmp_path, broken, ["OSError: no table", "OSError: no table"])
    pool = _pool(inner, tmp_path, confirm_kills=True)

    verdicts = _drive(pool, [(broken, FAST, 1.0)])

    assert verdicts == {broken: KILLED_EXIT_CODE}
    assert _names(inner)[-2:] == [broken, f"{CONTROL_NAME_PREFIX}2"]


def test_fixture_error_retry_fails_closed_when_time_runs_out_before_control(
    tmp_path: Path,
) -> None:
    now = [0.0]
    broken = "app.a__mutmut_1"
    inner = _Inner(1, {broken: [UNJUDGED_EXIT_CODE, UNJUDGED_EXIT_CODE]})
    _record_errors(inner, tmp_path, broken, ["OSError: no table", "OSError: no table"])
    orig_wait = inner.wait_for_result

    def wait_for_result(timeout=None) -> SimpleNamespace:
        result = orig_wait(timeout)
        if result.mutant_name == broken:
            now[0] += 10.0
        return result

    inner.wait_for_result = wait_for_result
    pool = _pool(
        inner,
        tmp_path,
        confirm_kills=True,
        deadline=25.0,
        clock=lambda: now[0],
    )
    assert _drive(pool, [(broken, FAST, 1.0)]) == {broken: UNJUDGED_EXIT_CODE}
    assert _names(inner) == [f"{CONTROL_NAME_PREFIX}1", broken, broken]


_REAL_INFRA_SCENARIOS = {
    "real_kill": (
        "def test_bad():\n    assert False, 'secret message text'\n",
        KILLED_EXIT_CODE,
    ),
    "enospc": (
        "import errno\ndef test_full():\n    raise OSError(errno.ENOSPC, 'disk')\n",
        UNJUDGED_EXIT_CODE,
    ),
    "asyncpg_group_timeout": (
        "from types import FunctionType\n"
        "def test_timeout():\n"
        "    code = compile('def connect():\\n    raise exc\\n', "
        "'/opt/venv/site-packages/asyncpg/connection.py', 'exec')\n"
        "    fn = FunctionType(code.co_consts[0], {'exc': TimeoutError('t')}, 'connect')\n"
        "    try:\n"
        "        fn()\n"
        "    except TimeoutError as err:\n"
        "        raise ExceptionGroup('tg', [err]) from None\n",
        UNJUDGED_EXIT_CODE,
    ),
    "pytest_timeout_frame": (
        "from types import FunctionType\n"
        "from _pytest.outcomes import fail\n"
        "def test_to():\n"
        "    code = compile('def timeout_sigalrm():\\n    fail(\"Timeout\")\\n', "
        "'/opt/venv/site-packages/pytest_timeout.py', 'exec')\n"
        "    fn = FunctionType(code.co_consts[0], {'fail': fail}, 'timeout_sigalrm')\n"
        "    fn()\n",
        UNJUDGED_EXIT_CODE,
    ),
}


def _judge_real_infra_scenarios(directory: str) -> None:
    os.chdir(directory)
    call_store = pool_module.CallFailures(Path(directory))
    fixture_store = FixtureErrors(Path(directory))
    out: dict[str, Any] = {}
    for name, (source, _expected) in _REAL_INFRA_SCENARIOS.items():
        target = f"test_{name}.py"
        Path(target).write_text(source, encoding="utf-8")
        runner = _PytestRunner()
        orig_execute = runner.execute_pytest
        orig_args = list(runner._pytest_add_cli_args)
        code = run_judged_tests(
            _run_named_tests,
            runner,
            mutant_name=name,
            tests=[target],
            fixture_errors=fixture_store,
            call_failures=call_store,
            confirm_kills=True,
        )
        restored = (
            runner.execute_pytest == orig_execute
            and runner._pytest_add_cli_args == orig_args
        )
        failure = call_store.read(name)
        out[name] = {
            "code": code,
            "restored": restored,
            "call_failure": failure.to_dict() if failure is not None else None,
            "fixture_error": fixture_store.read(name),
        }
    Path("real-infra.json").write_text(json.dumps(out), encoding="utf-8")


def test_real_pytest_worker_records_call_failure_and_rejects_infra(
    tmp_path: Path,
) -> None:
    (tmp_path / "pytest.ini").write_text("[pytest]\n", encoding="utf-8")
    process = multiprocessing.get_context("spawn").Process(
        target=_judge_real_infra_scenarios, args=(str(tmp_path),)
    )
    process.start()
    process.join(timeout=180)

    assert process.exitcode == 0
    results = json.loads((tmp_path / "real-infra.json").read_text(encoding="utf-8"))
    for name, (_source, expected_code) in _REAL_INFRA_SCENARIOS.items():
        row = results[name]
        assert row["code"] == expected_code, name
        assert row["restored"] is True, name
        assert row["fixture_error"] is None, name
        if name == "real_kill":
            assert row["call_failure"] is not None
            assert (
                row["call_failure"]["signature"]["exc_type"]
                == "builtins.AssertionError"
            )
            assert "secret message text" not in json.dumps(row["call_failure"])
        else:
            assert row["call_failure"] is None, name


_FIXTURE_WAIT = (
    "import asyncio\nfrom pytest import fixture\n"
    "def wait():\n    asyncio.run(asyncio.wait_for(asyncio.sleep(30), 0.01))\n"
)
# One real pytest session each, with the verdict of the primary run (and of the
# full-map confirmation) and the one of the PostgreSQL pass.
_MODE_SCENARIOS = {
    "skip_beside_a_pass": (
        "from pytest import mark\ndef test_ok():\n    pass\n"
        "@mark.skip('needs a server')\ndef test_server():\n    pass\n",
        0,
        UNJUDGED_EXIT_CODE,
    ),
    "only_skipped": (
        "from pytest import mark\n@mark.skip('off')\ndef test_s():\n    pass\n",
        0,
        UNJUDGED_EXIT_CODE,
    ),
    "expected_failure": (
        "from pytest import mark\n@mark.xfail(reason='bug')\n"
        "def test_x():\n    assert False\n",
        0,
        UNJUDGED_EXIT_CODE,
    ),
    "nothing_collected": ("VALUE = 1\n", 5, UNJUDGED_EXIT_CODE),
    "ended_by_pytest_timeout": (
        _REAL_INFRA_SCENARIOS["pytest_timeout_frame"][0],
        KILLED_EXIT_CODE,
        UNJUDGED_EXIT_CODE,
    ),
    "full_disk": (
        _REAL_INFRA_SCENARIOS["enospc"][0],
        KILLED_EXIT_CODE,
        UNJUDGED_EXIT_CODE,
    ),
    "wait_of_the_test": (
        _FIXTURE_WAIT + "def test_in_time():\n    wait()\n",
        KILLED_EXIT_CODE,
        KILLED_EXIT_CODE,
    ),
    "wait_in_setup": (
        _FIXTURE_WAIT + "@fixture\ndef server():\n    wait()\n"
        "def test_needs(server):\n    pass\n",
        UNJUDGED_EXIT_CODE,
        UNJUDGED_EXIT_CODE,
    ),
    "wait_in_teardown": (
        _FIXTURE_WAIT + "@fixture\ndef server():\n    yield\n    wait()\n"
        "def test_needs(server):\n    pass\n",
        UNJUDGED_EXIT_CODE,
        UNJUDGED_EXIT_CODE,
    ),
    "wait_reported_by_a_fixture": (
        _FIXTURE_WAIT + "@fixture\ndef server():\n    try:\n        wait()\n"
        "    except TimeoutError:\n        raise AssertionError('not started')\n"
        "def test_needs(server):\n    pass\n",
        UNJUDGED_EXIT_CODE,
        UNJUDGED_EXIT_CODE,
    ),
}


def _judge_both_modes(directory: str) -> None:
    """Run in a fresh process: each scenario in the primary and the PG rules."""

    os.chdir(directory)
    results: dict[str, Any] = {}
    for name, (source, _primary, _strict) in _MODE_SCENARIOS.items():
        target = f"test_{name}.py"
        Path(target).write_text(source, encoding="utf-8")
        for mode, confirm_kills in (("primary", False), ("postgres", True)):
            store = Path(directory) / mode
            store.mkdir(exist_ok=True)
            fixture_errors = FixtureErrors(store)
            call_failures = pool_module.CallFailures(store)
            code = run_judged_tests(
                _run_named_tests,
                _PytestRunner(),
                mutant_name=name,
                tests=[target],
                fixture_errors=fixture_errors,
                call_failures=call_failures,
                confirm_kills=confirm_kills,
            )
            results[f"{mode}:{name}"] = {
                "code": code,
                "repeatable": fixture_errors.read(name) is not None,
                "call_failure": call_failures.read(name) is not None,
            }
    Path("modes.json").write_text(json.dumps(results), encoding="utf-8")


@pytest.fixture(scope="module")
def both_modes(tmp_path_factory: pytest.TempPathFactory) -> dict[str, Any]:
    directory = tmp_path_factory.mktemp("modes")
    (directory / "pytest.ini").write_text("[pytest]\n", encoding="utf-8")
    process = multiprocessing.get_context("spawn").Process(
        target=_judge_both_modes, args=(str(directory),)
    )
    process.start()
    process.join(timeout=180)

    assert process.exitcode == 0
    return json.loads((directory / "modes.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("name", sorted(_MODE_SCENARIOS))
def test_the_primary_run_keeps_its_rules(both_modes: dict[str, Any], name: str) -> None:
    """A skip is no failed control, and a hang that pytest-timeout ends is a kill."""

    row = both_modes[f"primary:{name}"]

    assert row["code"] == _MODE_SCENARIOS[name][1]
    # Only the PostgreSQL pass repeats a failed call, and every fixture error of
    # the primary run is repeated alone, a wait that ran out included.
    assert row["call_failure"] is False
    assert row["repeatable"] is (
        name in {"wait_in_setup", "wait_in_teardown", "wait_reported_by_a_fixture"}
    )


@pytest.mark.parametrize("name", sorted(_MODE_SCENARIOS))
def test_the_postgres_pass_judges_only_what_is_beyond_doubt(
    both_modes: dict[str, Any], name: str
) -> None:
    """A wait that runs out in a fixture is never repeated into a kill."""

    row = both_modes[f"postgres:{name}"]

    assert row["code"] == _MODE_SCENARIOS[name][2]
    assert row["repeatable"] is False
    assert row["call_failure"] is (_MODE_SCENARIOS[name][2] == KILLED_EXIT_CODE)


@pytest.mark.parametrize("code", [3, 37])
def test_the_primary_run_records_mutmuts_own_codes(tmp_path: Path, code: int) -> None:
    broken = "app.a__mutmut_1"
    pool = _pool(_Inner(1, {broken: [code]}), tmp_path)

    assert _drive(pool, [(broken, FAST, 1.0)]) == {broken: code}


def test_a_boxed_run_without_confirm_kills_repeats_a_fixture_error_as_before(
    tmp_path: Path,
) -> None:
    """The second run follows a passed control, however long that control took."""

    now = [0.0]
    broken = "app.a__mutmut_1"
    inner = _Inner(1, {broken: [UNJUDGED_EXIT_CODE, UNJUDGED_EXIT_CODE]})
    _record_errors(inner, tmp_path, broken, ["OSError: no table", "OSError: no table"])
    orig_wait = inner.wait_for_result

    def wait_for_result(timeout=None) -> SimpleNamespace:
        result = orig_wait(timeout)
        if result.mutant_name == f"{CONTROL_NAME_PREFIX}2":
            now[0] += 30.0
        return result

    inner.wait_for_result = wait_for_result
    pool = _pool(inner, tmp_path, deadline=25.0, clock=lambda: now[0])

    assert _drive(pool, [(broken, FAST, 1.0)]) == {broken: KILLED_EXIT_CODE}


def test_controlled_runner_helper_edge_branches(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, owned_tree: Path
) -> None:
    root = owned_tree
    owned_test = str(root / "tests" / "test_edge.py")

    # _spec_matches_nodeid for parametrized/sub-nodeids.
    assert pool_module._spec_matches_nodeid(
        "tests/test_a.py::test_x", "tests/test_a.py::test_x[p1]"
    )
    assert pool_module._spec_matches_nodeid("tests/test_a.py", "tests/test_a.py::t")

    # _canonical_exc_type for _pytest.outcomes.Failed.
    outcome_base = type(
        "OutcomeException", (BaseException,), {"__module__": "_pytest.outcomes"}
    )
    failed_cls = type("Failed", (outcome_base,), {"__module__": "builtins"})
    assert pool_module._canonical_exc_type(failed_cls("x")) == "_pytest.outcomes.Failed"

    # _frame_matches_modules via f_globals["__name__"].
    mod_code = compile("def f():\n    raise exc\n", "synthetic.py", "exec")
    mod_fn = FunctionType(
        mod_code.co_consts[0],
        {"__name__": "asyncpg.connection", "exc": TimeoutError("t")},
        "f",
    )
    try:
        mod_fn()
    except TimeoutError as raised:
        assert pool_module._is_infrastructure_exception(raised) is True

    # _owned_place_for_frame ignores trampoline, outside-cwd, non-app/tests, non-.py.
    tramp_code = compile(
        "def _mutmut_trampoline():\n    raise exc\n", owned_test, "exec"
    )
    tramp_fn = FunctionType(tramp_code.co_consts[0], {"exc": ValueError("x")}, "t")
    try:
        tramp_fn()
    except ValueError as tramp_err:
        assert (
            pool_module._owned_place_for_frame(
                tramp_err.__traceback__.tb_next, cwd=root, has_repo_dirs=True
            )
            is None
        )
    outside_err = _attach_frame(ValueError("x"), str(tmp_path / "ext.py"), "ext")
    assert (
        pool_module._owned_place_for_frame(
            outside_err.__traceback__.tb_next, cwd=root, has_repo_dirs=True
        )
        is None
    )
    scripts_err = _attach_frame(ValueError("x"), str(root / "scripts" / "s.py"), "s_fn")
    assert (
        pool_module._owned_place_for_frame(
            scripts_err.__traceback__.tb_next, cwd=root, has_repo_dirs=True
        )
        is None
    )
    non_py_err = _attach_frame(ValueError("x"), str(tmp_path / "notes.txt"), "n_fn")
    assert (
        pool_module._owned_place_for_frame(
            non_py_err.__traceback__.tb_next, cwd=tmp_path, has_repo_dirs=False
        )
        is None
    )
    py_err = _attach_frame(ValueError("x"), str(tmp_path / "test_tmp.py"), "t_fn")
    assert pool_module._owned_place_for_frame(
        py_err.__traceback__.tb_next, cwd=tmp_path, has_repo_dirs=False
    ) == ("test_tmp.py", "t_fn", 2)

    # ConnectionError raised directly in app/ (not tests/) and cyclic chains + orig/cause/context.
    app_conn = _attach_frame(
        ConnectionError("drop"), str(root / "app" / "m.py"), "call_db"
    )
    assert pool_module._is_infrastructure_exception(app_conn) is True
    test_conn = _attach_frame(ConnectionError("drop"), owned_test, "raise_it")
    assert pool_module._is_infrastructure_exception(test_conn) is False

    cyclic_a = ValueError("a")
    cyclic_b = ValueError("b")
    cyclic_a.__cause__ = cyclic_b
    cyclic_b.__cause__ = cyclic_a
    assert pool_module._is_infrastructure_exception(cyclic_a) is False

    orig_err = ValueError("orig")
    wrapped_orig = _attach_frame(RuntimeError("w"), owned_test, "f")
    wrapped_orig.orig = orig_err
    assert pool_module._is_infrastructure_exception(wrapped_orig) is False
    sig_orig = pool_module._extract_exception_signature(wrapped_orig)
    assert (
        sig_orig.cause is not None and sig_orig.cause.exc_type == "builtins.ValueError"
    )

    # Suppressed context is excluded from signature cause; unsuppressed is kept.
    try:
        try:
            raise ValueError("inner")
        except ValueError:
            raise RuntimeError("suppressed") from None
    except RuntimeError as suppressed:
        assert pool_module._extract_exception_signature(suppressed).cause is None
    unsuppressed = RuntimeError("unsuppressed")
    unsuppressed.__context__ = ValueError("inner")
    assert pool_module._extract_exception_signature(unsuppressed).cause is not None

    # _extract_exception_signature handles cycle safely and _has_owned_place follows cause & groups.
    sig_cycle = pool_module._extract_exception_signature(cyclic_a)
    assert sig_cycle.cause is not None and sig_cycle.cause.cause is None
    owned_leaf = pool_module.ExceptionSignature(
        exc_type="builtins.AssertionError", place=("tests/a.py", "t", 1)
    )
    foreign_outer = pool_module.ExceptionSignature(
        exc_type="builtins.RuntimeError", place=None, cause=owned_leaf
    )
    assert pool_module._has_owned_place(foreign_outer) is True
    group_sig = pool_module.ExceptionSignature(
        exc_type="builtins.ExceptionGroup", place=None, members=(owned_leaf,)
    )
    assert pool_module._has_owned_place(group_sig) is True

    # WorkerVerdict edge hooks: non-skipped collectreport, non-failed makereport,
    # infra failure with session=None, second failure ignored after infra_failure,
    # and call failure without live signature rejected.
    verdict = ConfirmingWorkerVerdict(expected_tests=["tests/test_a.py::t"])
    verdict.pytest_collectreport(
        SimpleNamespace(nodeid="tests/test_a.py", skipped=False)
    )
    pass_report = SimpleNamespace(
        nodeid="tests/test_a.py::t",
        when="call",
        failed=False,
        passed=True,
        skipped=False,
    )
    gen = verdict.pytest_runtest_makereport(
        SimpleNamespace(nodeid="tests/test_a.py::t"), SimpleNamespace(excinfo=None)
    )
    next(gen)
    try:
        gen.send(SimpleNamespace(get_result=lambda: pass_report))
    except StopIteration:
        pass
    verdict.pytest_runtest_logreport(
        SimpleNamespace(
            nodeid="tests/test_a.py::t", when="call", failed=True, longrepr="x"
        )
    )
    assert verdict.failed_test is False
    assert verdict.exit_code(1) == UNJUDGED_EXIT_CODE

    infra_verdict = ConfirmingWorkerVerdict(expected_tests=["tests/test_a.py::t"])
    infra_exc = _exc_from_module("docker.errors", "APIError")
    infra_report = SimpleNamespace(
        nodeid="tests/test_a.py::t",
        when="call",
        failed=True,
        passed=False,
        skipped=False,
    )
    gen2 = infra_verdict.pytest_runtest_makereport(
        SimpleNamespace(nodeid="tests/test_a.py::t"),
        SimpleNamespace(excinfo=SimpleNamespace(value=infra_exc)),
    )
    next(gen2)
    try:
        gen2.send(SimpleNamespace(get_result=lambda: infra_report))
    except StopIteration:
        pass
    infra_verdict.pytest_runtest_logreport(infra_report)
    infra_verdict.pytest_runtest_logreport(
        SimpleNamespace(
            nodeid="tests/test_a.py::t2", when="setup", failed=True, longrepr="y"
        )
    )
    assert infra_verdict.infra_failure is True
    assert infra_verdict.fixture_errors == []

    # _rounds raises outside confirmation selection; _launch skips when only 1 run fits.
    plain_pool = _pool(_Inner(1), tmp_path)
    with pytest.raises(RuntimeError, match="only a confirmation runs in rounds"):
        _ = plain_pool._rounds
    tight_pool = _pool(_Inner(1), tmp_path, deadline=10.0, clock=lambda: 0.0)
    assert _drive(tight_pool, [("app.a__mutmut_1", FAST, 1.0)]) == {
        "app.a__mutmut_1": None
    }
    assert tight_pool.not_started == ["app.a__mutmut_1"]

    # _retry_alone with confirm_kills=True when mutant repeat differs or control fails.
    for second_err, ctrl_code in [
        (["OSError: a", "OSError: b"], 0),
        (["OSError: a", "OSError: a"], UNJUDGED_EXIT_CODE),
    ]:
        broken = "app.a__mutmut_1"
        inner = _Inner(
            1,
            {
                broken: [UNJUDGED_EXIT_CODE, UNJUDGED_EXIT_CODE],
                f"{CONTROL_NAME_PREFIX}2": [ctrl_code],
            },
        )
        _record_errors(inner, tmp_path, broken, second_err)
        pool = _pool(inner, tmp_path, confirm_kills=True)
        assert _drive(pool, [(broken, FAST, 1.0)]) == {broken: UNJUDGED_EXIT_CODE}

    # _retry_alone skips repeat when box cannot fit two runs.
    now = [0.0]
    box_broken = "app.a__mutmut_1"
    box_inner = _Inner(1, {box_broken: [UNJUDGED_EXIT_CODE]})
    _record_errors(box_inner, tmp_path, box_broken, ["OSError: a"])
    orig_wait = box_inner.wait_for_result

    def advance_on_mutant(timeout=None) -> SimpleNamespace:
        res = orig_wait(timeout)
        if res.mutant_name == box_broken:
            now[0] = 50.0
        return res

    box_inner.wait_for_result = advance_on_mutant
    box_pool = _pool(box_inner, tmp_path, deadline=40.0, clock=lambda: now[0])
    assert _drive(box_pool, [(box_broken, FAST, 1.0)]) == {
        box_broken: UNJUDGED_EXIT_CODE
    }
    assert _names(box_inner) == [f"{CONTROL_NAME_PREFIX}1", box_broken]

    # run_judged_tests in-process: call failure write, fixture error write, usage error.
    call_store = pool_module.CallFailures(tmp_path)
    fixture_store = FixtureErrors(tmp_path)

    class _FakeRunner:
        def __init__(self, mode: str) -> None:
            self.mode = mode
            self._pytest_add_cli_args: list[str] = ["-q"]

        def execute_pytest(self, params: list[str], **kwargs: Any) -> int:
            plugin = kwargs["plugins"][0]
            plugin.pytest_sessionstart(SimpleNamespace(shouldfail=False))
            if self.mode == "error":
                raise RuntimeError("usage")
            nodeid = "tests/test_a.py::test_fast"
            when = "call" if self.mode == "call_fail" else "setup"
            exc = _attach_frame(AssertionError("bad"), owned_test, "test_fast")
            rep = SimpleNamespace(
                nodeid=nodeid,
                when=when,
                failed=True,
                passed=False,
                skipped=False,
                longrepr=SimpleNamespace(
                    reprcrash=SimpleNamespace(message="AssertionError: bad")
                ),
            )
            g = plugin.pytest_runtest_makereport(
                SimpleNamespace(nodeid=nodeid),
                SimpleNamespace(excinfo=SimpleNamespace(value=exc)),
            )
            next(g)
            try:
                g.send(SimpleNamespace(get_result=lambda: rep))
            except StopIteration:
                pass
            plugin.pytest_runtest_logreport(rep)
            return 1

    assert (
        run_judged_tests(
            lambda r, **kw: r.execute_pytest([]),
            _FakeRunner("call_fail"),
            mutant_name="m_call",
            tests=["tests/test_a.py::test_fast"],
            fixture_errors=fixture_store,
            call_failures=call_store,
            confirm_kills=True,
        )
        == KILLED_EXIT_CODE
    )
    assert call_store.read("m_call") is not None
    assert (
        run_judged_tests(
            lambda r, **kw: r.execute_pytest([]),
            _FakeRunner("setup_fail"),
            mutant_name="m_setup",
            tests=["tests/test_a.py::test_fast"],
            fixture_errors=fixture_store,
            confirm_kills=True,
        )
        == UNJUDGED_EXIT_CODE
    )
    assert fixture_store.read("m_setup") is not None
    assert (
        run_judged_tests(
            lambda r, **kw: r.execute_pytest([]),
            _FakeRunner("error"),
            mutant_name="m_err",
            tests=["tests/test_a.py::test_fast"],
        )
        == UNJUDGED_EXIT_CODE
    )
    monkeypatch.setattr(
        pool_module.sys,
        "stdout",
        SimpleNamespace(flush=lambda: (_ for _ in ()).throw(OSError("closed"))),
    )
    assert (
        run_judged_tests(
            lambda r, **kw: r.execute_pytest([]),
            _FakeRunner("error"),
            mutant_name="m_flush",
            tests=["tests/test_a.py::test_fast"],
        )
        == UNJUDGED_EXIT_CODE
    )
