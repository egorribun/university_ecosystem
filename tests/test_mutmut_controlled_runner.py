"""The worker pool that decides what mutmut may count as a kill."""

from __future__ import annotations

import json
import multiprocessing
import os
from pathlib import Path
from types import SimpleNamespace

import pytest

from scripts import mutmut_controlled_runner as pool_module
from scripts.mutmut_controlled_runner import (
    CONTROL_NAME_PREFIX,
    KILLED_EXIT_CODE,
    UNJUDGED_EXIT_CODE,
    ConfirmationSelection,
    ControlFailed,
    ControlledRunner,
    FixtureErrors,
    WorkerVerdict,
    estimated_seconds,
    prepare_confirmation,
    reset_survivor_verdicts,
    run_judged_tests,
)

FAST = ["tests/test_a.py::test_fast"]
SLOW = ["tests/test_b.py::test_slow"]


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


def test_a_confirmation_records_every_cost_and_keeps_what_can_fit(tmp_path) -> None:
    data = _MutationData({"app.a__mutmut_1": 0, "app.hub__mutmut_1": 0})
    stats = {
        "tests_by_mangled_function_name": {"app.a": ["t1"], "app.hub": ["t2"]},
        "duration_by_test": {"t1": 4.0, "t2": 3000.0},
    }
    report = tmp_path / "evidence" / "confirmation.json"

    affordable = prepare_confirmation(
        _metadata_cli(data),
        ["app.a__mutmut_1", "app.hub__mutmut_1"],
        stats=stats,
        box_seconds=1500,
        allowance_seconds=6.0,
        report_path=report,
    )

    assert affordable == ["app.a__mutmut_1"]
    assert set(data.exit_code_by_key.values()) == {None}
    assert json.loads(report.read_text(encoding="utf-8")) == {
        "schema_version": 1,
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


def _hub_stats() -> dict:
    own = "tests/test_csrf_tokens.py::test_token"
    narrow = "tests/test_forms.py::test_form"
    broad = "tests/test_api.py::test_page"
    quick_broad = "tests/test_api.py::test_ping"
    return _stats(
        {
            _HUB: [quick_broad, broad, narrow, own],
            "app.a.x_one": [broad, quick_broad, narrow],
            "app.a.x_two": [broad, quick_broad],
        },
        {own: 4.0, narrow: 3.0, broad: 2.0, quick_broad: 1.0},
    )


def test_the_most_specific_tests_of_a_mutant_run_first() -> None:
    selection = ConfirmationSelection(_hub_stats(), bound_seconds=100.0)

    # The module's own file, then the test that reaches fewer functions, then
    # the faster of two equally broad tests.
    assert selection.tests(f"{_HUB}__mutmut_1") == [
        "tests/test_csrf_tokens.py::test_token",
        "tests/test_forms.py::test_form",
        "tests/test_api.py::test_ping",
        "tests/test_api.py::test_page",
    ]
    assert selection.seconds(f"{_HUB}__mutmut_1") == 10.0
    assert selection.cut(f"{_HUB}__mutmut_1") is None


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
        _stats({function: [other, own]}, {other: 0.1, own: 5.0}),
        bound_seconds=100.0,
    )

    assert selection.tests(mutant) == [own, other]


def test_the_tests_of_one_file_run_together() -> None:
    mapping = {
        "app.m.x_f": ["tests/test_a.py::one", "tests/test_b.py::two"],
    }
    mapping["app.m.x_f"].append("tests/test_a.py::three")
    selection = ConfirmationSelection(
        _stats(
            mapping,
            {
                "tests/test_a.py::one": 1.0,
                "tests/test_b.py::two": 2.0,
                "tests/test_a.py::three": 3.0,
            },
        ),
        bound_seconds=100.0,
    )

    assert selection.tests("app.m.x_f__mutmut_1") == [
        "tests/test_a.py::one",
        "tests/test_a.py::three",
        "tests/test_b.py::two",
    ]


def test_the_bound_cuts_the_map_and_keeps_every_test_that_still_fits() -> None:
    selection = ConfirmationSelection(_hub_stats(), bound_seconds=5.0)

    # 4 s, then 3 s and 2 s do not fit any more, 1 s still does.
    assert selection.tests(f"{_HUB}__mutmut_1") == [
        "tests/test_csrf_tokens.py::test_token",
        "tests/test_api.py::test_ping",
    ]
    assert selection.cut(f"{_HUB}__mutmut_1") == {
        "mapped_tests": 4,
        "mapped_seconds": 10.0,
        "run_tests": 2,
        "run_seconds": 5.0,
    }


def test_a_mutant_runs_its_most_specific_test_even_beyond_the_bound() -> None:
    selection = ConfirmationSelection(_hub_stats(), bound_seconds=0.5)

    assert selection.tests(f"{_HUB}__mutmut_1") == [
        "tests/test_csrf_tokens.py::test_token"
    ]
    assert selection.seconds(f"{_HUB}__mutmut_1") == 4.0


def test_a_bounded_worker_runs_the_chosen_tests_under_their_control(
    tmp_path,
) -> None:
    inner = _Inner(1)
    stats = _hub_stats()
    pool = _pool(
        inner, tmp_path, selection=ConfirmationSelection(stats, bound_seconds=5.0)
    )

    verdicts = _drive(pool, [(f"{_HUB}__mutmut_1", stats["duration_by_test"], 10.0)])

    chosen = (
        "tests/test_csrf_tokens.py::test_token",
        "tests/test_api.py::test_ping",
    )
    assert [(tests, estimated) for _, tests, _, estimated, _ in inner.started] == [
        (chosen, 5.0),
        (chosen, 5.0),
    ]
    # A survivor of the cut map stays a survivor.
    assert verdicts == {f"{_HUB}__mutmut_1": 0}


def test_a_confirmation_records_the_cut_maps_and_fits_them_into_its_box(
    tmp_path,
) -> None:
    stats = _hub_stats()
    mutant = f"{_HUB}__mutmut_1"
    whole = "app.a.x_two__mutmut_1"
    data = _MutationData({mutant: 0, whole: 0})
    report = tmp_path / "confirmation.json"

    affordable = prepare_confirmation(
        _metadata_cli(data),
        [mutant, whole],
        stats=stats,
        box_seconds=12.0,
        allowance_seconds=6.0,
        report_path=report,
        selection=ConfirmationSelection(stats, bound_seconds=5.0),
    )

    # The whole map of 10 s would not fit the box; the bounded one does.
    assert affordable == [mutant, whole]
    written = json.loads(report.read_text(encoding="utf-8"))
    assert written["schema_version"] == 2
    assert written["bound_seconds"] == 5.0
    assert written["survivors"] == {mutant: 10.0, whole: 3.0}
    assert written["cut"] == {
        mutant: {
            "mapped_tests": 4,
            "mapped_seconds": 10.0,
            "run_tests": 2,
            "run_seconds": 5.0,
        }
    }
