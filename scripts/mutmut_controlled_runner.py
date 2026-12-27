"""mutmut's worker pool with the unmutated control and the confirmation box.

mutmut reads a worker's exit code as the verdict on its mutant. These rules keep
that verdict honest:

* before the first mutant of a distinct test subset starts, one worker runs the
  same subset on unmutated code (same fork, environment, database, command line
  and parallel load) and has to pass it, otherwise the run has no score;
* a worker reports a kill only for a test that failed. A fixture error is
  repeated once, alone, after the other workers finished: it is a kill only if
  the unmutated control passes alone and the mutant raises the same errors again;
* with a confirmation box, a mutant is started only if its estimated test set
  still fits the rest of the box. The others end without a verdict. A worker
  that hangs is ended by mutmut's wall limit, as a timeout, soon after the box;
* a confirmation runs in rounds. First every mutant gets the most specific part
  of its mapped tests, then those still alive get the next part, twice as long,
  cheapest remaining map first. No test runs twice for a mutant. A round that
  would not end inside the box is shortened to what does. A mutant none of whose
  tests ran stays without a verdict. One whose map ran in part counts as
  survived, never as killed, and satisfies no registered equivalent.
  confirmation.json holds how much of each map ran, rewritten after every round.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import math
import os
import re
import sys
import time
import traceback
from collections import Counter, deque
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any

from scripts.mutmut_universe import get_mutmut_config

KILLED_EXIT_CODE = 1
# mutmut's own "suspicious": the worker could not judge the code. It is not a
# kill, and the score gate rejects it.
UNJUDGED_EXIT_CODE = 35
_SURVIVED_EXIT_CODE = 0
_PYTEST_PASSED_EXIT_CODES = frozenset({0, 5})
_PYTEST_USAGE_ERROR_EXIT_CODE = 4
# No trampoline matches a name without a dot, so such a worker runs original code.
CONTROL_NAME_PREFIX = "unmutated-control-"
# A worker of a boxed run ends at most this long after the box: the job step
# kills the whole run 600 seconds after it.
_LATE_WORKER_SECONDS = 300.0
# Measured test seconds of a mutant's first confirmation round; each further
# round takes up to twice as many.
FIRST_ROUND_SECONDS = 10.0
_ROUND_GROWTH = 2.0
# Wall seconds of a worker run per measured second of its tests, as recorded runs
# showed them; a round starts only if it can end inside the box.
_WALL_PER_TEST_SECOND = 1.5
_VOLATILE_PATTERN = re.compile(r"0x[0-9a-fA-F]+|\d+")

FixtureError = tuple[str, str, str]


class ControlFailed(RuntimeError):
    """The unmutated code did not pass in a worker."""


def _fixture_error(report: Any) -> FixtureError:
    """Identify an error outside a test call without its run-specific numbers."""

    crash = getattr(report.longrepr, "reprcrash", None)
    message = getattr(crash, "message", None)
    if not message:
        message = str(report.longrepr).strip().rsplit("\n", 1)[-1]
    return (report.nodeid, report.when, _VOLATILE_PATTERN.sub("#", message))


class WorkerVerdict:
    """Pytest plugin of one mutation worker: did a test itself fail?"""

    def __init__(self) -> None:
        self.failed_test = False
        self.fixture_errors: list[FixtureError] = []
        self._session: Any = None

    def pytest_sessionstart(self, session: Any) -> None:
        self._session = session

    def pytest_runtest_logreport(self, report: Any) -> None:
        if not report.failed:
            return
        if report.when == "call":
            self.failed_test = True
            self._session.shouldfail = "stopping at the first failed test"
        else:
            self.fixture_errors.append(_fixture_error(report))

    def exit_code(self, pytest_exit_code: int) -> int:
        """Translate pytest's exit code into the verdict mutmut records."""

        if self.failed_test:
            return KILLED_EXIT_CODE
        if pytest_exit_code in _PYTEST_PASSED_EXIT_CODES:
            return pytest_exit_code
        return UNJUDGED_EXIT_CODE


class FixtureErrors:
    """The fixture errors a worker saw, handed to the parent through files."""

    def __init__(self, directory: Path) -> None:
        self._directory = directory

    def _path(self, mutant_name: str) -> Path:
        digest = hashlib.sha256(mutant_name.encode("utf-8")).hexdigest()
        return self._directory / f"{digest}.json"

    def write(self, mutant_name: str, errors: Sequence[FixtureError]) -> None:
        self._path(mutant_name).write_text(
            json.dumps(sorted(set(errors))), encoding="utf-8"
        )

    def read(self, mutant_name: str) -> list[list[str]] | None:
        try:
            payload = self._path(mutant_name).read_text(encoding="utf-8")
        except FileNotFoundError:
            return None
        errors: list[list[str]] = json.loads(payload)
        return errors

    def discard(self, mutant_name: str) -> None:
        self._path(mutant_name).unlink(missing_ok=True)


def run_judged_tests(
    run_tests: Callable[..., Any],
    runner: Any,
    *,
    mutant_name: str | None,
    tests: Sequence[str],
    fixture_errors: FixtureErrors | None = None,
) -> int:
    """Run a worker's tests and report a kill only for a test that failed."""

    execute = runner.execute_pytest
    verdict = WorkerVerdict()

    def execute_with_verdict(params: list[str], **kwargs: Any) -> int:
        try:
            return int(execute(params, plugins=[verdict], **kwargs))
        except Exception:
            # mutmut raises for pytest's usage error, which is also how a module
            # that cannot be imported ends a run of named tests.
            traceback.print_exc()
            return _PYTEST_USAGE_ERROR_EXIT_CODE

    runner.execute_pytest = execute_with_verdict
    # ``--maxfail=0`` cancels mutmut's ``-x``: a failed setup must not end the run
    # before a test had the chance to fail. The plugin stops at that test instead.
    runner._pytest_add_cli_args = [*runner._pytest_add_cli_args, "--maxfail=0"]
    try:
        exit_code = verdict.exit_code(
            int(run_tests(runner, mutant_name=mutant_name, tests=tests))
        )
        if (
            exit_code == UNJUDGED_EXIT_CODE
            and verdict.fixture_errors
            and fixture_errors is not None
            and mutant_name
        ):
            fixture_errors.write(mutant_name, verdict.fixture_errors)
        return exit_code
    finally:
        # The worker leaves through ``os._exit``, which drops buffered output.
        for stream in (sys.stdout, sys.stderr):
            with contextlib.suppress(OSError, ValueError):
                stream.flush()


@dataclass(frozen=True)
class Verdict:
    """The fields mutmut registers from a worker result."""

    mutant_name: str
    exit_code: int | None
    duration: float


@dataclass(frozen=True)
class _Job:
    mutant_name: str
    tests: list[str]
    cpu_time_limit: int
    estimated_time: float
    # A confirmation round: tests of the mutant's order run before it, the count
    # after it, and its bound.
    done: int = 0
    end: int = 0
    bound: float = 0.0

    @property
    def subset(self) -> tuple[str, ...]:
        return tuple(sorted(self.tests))


def _mutant_module(mutant_name: str) -> str:
    """Return the dotted module of a mutant, without its class and function."""

    function = _function_name(mutant_name)
    mangled = re.search(r"\.x[_ǁ]", function)
    return function[: mangled.start()] if mangled else function


def _is_own_test_file(test_id: str, module: str) -> bool:
    """Tell whether a test's file is named after the mutant's module."""

    stem = PurePosixPath(test_id.partition("::")[0]).stem.split("_")
    name = module.rpartition(".")[2]
    return all(word in stem for word in name.split("_") if word)


class ConfirmationSelection:
    """The order in which a confirmation runs a mutant's mapped tests.

    A test is more specific when its file is named after the mutant's module,
    then when it reaches fewer functions, then when it is faster. A round takes
    the next tests of that order while their measured seconds fit its bound, at
    least one. mutmut itself runs the tests of a part fastest first.
    """

    def __init__(
        self, stats: Mapping[str, Any], *, first_round_seconds: float | None = None
    ) -> None:
        self.first_round_seconds = (
            FIRST_ROUND_SECONDS if first_round_seconds is None else first_round_seconds
        )
        self._tests: Mapping[str, Sequence[str]] = stats[
            "tests_by_mangled_function_name"
        ]
        self._durations: Mapping[str, float] = stats["duration_by_test"]
        self._reached = Counter(
            test for tests in self._tests.values() for test in set(tests)
        )
        self._orders: dict[tuple[str, str], list[str]] = {}

    def order(self, mutant_name: str) -> list[str]:
        """Return the mutant's whole map, most specific test first."""

        function = _function_name(mutant_name)
        module = _mutant_module(mutant_name)
        key = (function, module)
        if key not in self._orders:
            self._orders[key] = sorted(
                set(self._tests.get(function, ())),
                key=lambda test: (
                    not _is_own_test_file(test, module),
                    self._reached[test],
                    self._durations[test],
                    test,
                ),
            )
        return self._orders[key]

    def seconds(self, tests: Sequence[str]) -> float:
        return math.fsum(self._durations[test] for test in tests)

    def part(
        self, mutant_name: str, done: int, bound_seconds: float
    ) -> tuple[list[str], float, int]:
        """Return the next tests after ``done``, their seconds and the new count."""

        ordered = self.order(mutant_name)
        end = done
        total = 0.0
        while end < len(ordered):
            duration = self._durations[ordered[end]]
            if end > done and total + duration > bound_seconds:
                break
            total += duration
            end += 1
        return ordered[done:end], total, end

    def record(self, mutant_name: str, done: int) -> dict[str, float | int]:
        """Describe how much of its map a mutant ran with ``done`` tests."""

        ordered = self.order(mutant_name)
        return {
            "mapped_tests": len(ordered),
            "mapped_seconds": self.seconds(ordered),
            "run_tests": done,
            "run_seconds": self.seconds(ordered[:done]),
        }


class ControlledRunner:
    """mutmut's mutant runner, behind the control and the confirmation box.

    mutmut submits mutants and collects one result for each. The per-mutant CPU
    and wall limits stay inside the wrapped runner's ``submit``.
    """

    def __init__(
        self,
        inner: Any,
        *,
        fixture_errors: FixtureErrors,
        allowance_seconds: float,
        wall_multiplier: float,
        deadline: float | None = None,
        clock: Callable[[], float] = time.monotonic,
        selection: ConfirmationSelection | None = None,
        on_round: Callable[[Mapping[str, Mapping[str, float | int]]], None]
        | None = None,
    ) -> None:
        self.inner = inner
        self._on_round = on_round
        self._selection = selection
        self._max_workers: int = inner.max_workers
        self.fixture_errors = fixture_errors
        self._allowance = allowance_seconds
        self._wall_multiplier = wall_multiplier
        self._deadline = deadline
        self._clock = clock
        self._passed: set[tuple[str, ...]] = set()
        self._controls: dict[str, tuple[str, ...]] = {}
        self._queue: deque[_Job] = deque()
        self._running: dict[str, _Job] = {}
        self._ready: list[Any] = []
        self._retries: list[tuple[_Job, Any, list[list[str]]]] = []
        self.control_runs = 0
        self.not_started: list[str] = []
        self.rounds: dict[str, dict[str, float | int]] = {}
        self._later: list[_Job] = []
        self._ordered = False

    def __getattr__(self, name: str) -> Any:
        return getattr(self.inner, name)

    @property
    def cut_maps(self) -> list[str]:
        """The survivors of a round whose map did not all run."""

        return [
            name
            for name, record in self.rounds.items()
            if record["run_tests"] < record["mapped_tests"]
        ]

    @property
    def _rounds(self) -> ConfirmationSelection:
        if self._selection is None:
            raise RuntimeError("only a confirmation runs in rounds")
        return self._selection

    def run_clean_tests(self, tests: Any) -> int:
        # Every subset's control runs these tests in a worker. A boxed run cannot
        # also pay for their whole union in the parent.
        if self._deadline is not None:
            return 0
        return int(self.inner.run_clean_tests(tests=tests))

    def submit(
        self,
        mutant_name: str,
        tests: list[str],
        cpu_time_limit: int,
        estimated_time: float,
    ) -> None:
        if self._selection is None or not tests:
            self._queue.append(
                _Job(mutant_name, list(tests), cpu_time_limit, estimated_time)
            )
            self._launch()
            return
        # The rounds order the mutants themselves, so none starts before mutmut
        # has submitted them all.
        first = self._selection.first_round_seconds
        self._queue.append(self._round_job(mutant_name, cpu_time_limit, 0, first))

    def _round_job(
        self, mutant_name: str, cpu_time_limit: int, done: int, bound: float
    ) -> _Job:
        tests, seconds, end = self._rounds.part(mutant_name, done, bound)
        return _Job(mutant_name, tests, cpu_time_limit, seconds, done, end, bound)

    def _remaining_seconds(self, job: _Job) -> float:
        ordered = self._rounds.order(job.mutant_name)
        return self._rounds.seconds(ordered[job.done :])

    def has_capacity(self) -> bool:
        # A queued job waits for its control; it must not hold back a worker
        # that the next mutant's control could use.
        return self._selection is not None or self._busy() < self._max_workers

    def pending_count(self) -> int:
        return (
            len(self._queue)
            + len(self._running)
            + len(self._retries)
            + len(self._ready)
            + len(self._later)
        )

    def wait_for_result(self, timeout: float | None = None) -> Any:
        if self._selection is not None and not self._ordered:
            self._ordered = True
            self._queue = deque(
                sorted(
                    self._queue,
                    key=lambda job: (job.estimated_time, job.mutant_name),
                )
            )
        while True:
            if not self._queue and self._later:
                # The next round, cheapest remaining map first.
                self._queue.extend(
                    sorted(
                        self._later,
                        key=lambda job: (
                            self._remaining_seconds(job),
                            job.mutant_name,
                        ),
                    )
                )
                self._later.clear()
            self._launch()
            if self._ready:
                return self._ready.pop(0)
            if self._busy():
                self._collect()
            elif self._retries:
                self._retry_alone()
            else:
                raise RuntimeError("no mutation result is pending")

    def _busy(self) -> int:
        return len(self._running) + len(self._controls)

    def _fits(self, job: _Job, *, runs: int = 1) -> bool:
        if self._deadline is None:
            return True
        # A confirmation round has an end; its tests take longer than measured.
        factor = _WALL_PER_TEST_SECOND if job.end else 1.0
        needed = runs * (job.estimated_time * factor + self._allowance)
        return self._clock() + needed <= self._deadline

    def _fitted(self, job: _Job) -> _Job:
        """Return a round's job, shortened if only a part of it still fits."""

        if self._deadline is None or not job.end:
            return job
        known = job.subset in self._passed or job.subset in self._controls.values()
        if self._fits(job, runs=1 if known else 2):
            return job
        # A shorter round has its own tests, so it needs its own control.
        room = (self._deadline - self._clock()) / 2 - self._allowance
        if room <= 0:
            return job
        shorter = self._round_job(
            job.mutant_name,
            job.cpu_time_limit,
            job.done,
            room / _WALL_PER_TEST_SECOND,
        )
        return shorter if self._fits(shorter, runs=2) else job

    def _skip(self, job: _Job) -> None:
        if not job.done:
            # None of its mapped tests ran: it has no verdict.
            self.not_started.append(job.mutant_name)
            self._ready.append(Verdict(job.mutant_name, None, 0.0))
            return
        # It survived every round that the box had time for.
        self._ready.append(Verdict(job.mutant_name, _SURVIVED_EXIT_CODE, 0.0))

    def _record_round(self, job: _Job) -> None:
        """Keep what a survivor has run, before anything reads its verdict."""

        if self._selection is None or not job.tests:
            return
        self.rounds[job.mutant_name] = self._rounds.record(job.mutant_name, job.end)
        if self._on_round is not None:
            self._on_round(self.rounds)

    def _go_on(self, job: _Job) -> bool:
        """Queue the next round of a mutant that survived, while its map has one."""

        if self._selection is None or not job.tests:
            return False
        if job.end >= len(self._selection.order(job.mutant_name)):
            return False
        self._later.append(
            self._round_job(
                job.mutant_name,
                job.cpu_time_limit,
                job.end,
                job.bound * _ROUND_GROWTH,
            )
        )
        return True

    def _bounded_estimate(self, estimated_time: float) -> float:
        """Return the estimate that keeps a late worker's wall limit bounded.

        mutmut ends a worker after ``(estimate + allowance) * multiplier``
        seconds and records a timeout. Without this a mutant that hangs late in
        the box would outlive the job step, which loses the run's evidence.
        """
        if self._deadline is None:
            return estimated_time
        wall = self._deadline + _LATE_WORKER_SECONDS - self._clock()
        return min(estimated_time, wall / self._wall_multiplier - self._allowance)

    def _start(self, name: str, job: _Job) -> None:
        estimate = self._bounded_estimate(job.estimated_time)
        self.inner.submit(name, job.tests, job.cpu_time_limit, estimate)

    def _launch(self) -> None:
        waiting: deque[_Job] = deque()
        for queued in self._queue:
            job = self._fitted(queued)
            subset = job.subset
            free = self._busy() < self._max_workers
            # Without tests mutmut runs nothing, so there is nothing to control.
            passed = not subset or subset in self._passed
            if not self._fits(job):
                self._skip(job)
            elif passed and free:
                self._running[job.mutant_name] = job
                self._start(job.mutant_name, job)
            elif passed or subset in self._controls.values() or not free:
                waiting.append(job)
            elif not self._fits(job, runs=2):
                self._skip(job)
            else:
                name = self._next_control_name()
                self._controls[name] = subset
                self._start_control(name, job)
                waiting.append(job)
        self._queue = waiting

    def _next_control_name(self) -> str:
        self.control_runs += 1
        return f"{CONTROL_NAME_PREFIX}{self.control_runs}"

    def _start_control(self, name: str, job: _Job) -> None:
        for stream in (sys.stdout, sys.stderr):
            stream.flush()
        debug = self.inner.debug
        self.inner.debug = True  # keep a control's pytest output in the shard log
        try:
            self._start(name, job)
        finally:
            self.inner.debug = debug

    def _collect(self) -> None:
        result = self.inner.wait_for_result()
        subset = self._controls.pop(result.mutant_name, None)
        if subset is not None:
            if result.exit_code != _SURVIVED_EXIT_CODE:
                self.inner.stop_all_workers()
                raise ControlFailed(
                    "the unmutated-code control failed in a mutation worker "
                    f"(exit code {result.exit_code}) for {len(subset)} tests "
                    f"starting with {list(subset[:3])}; this run has no mutation score"
                )
            self._passed.add(subset)
            return
        job = self._running.pop(result.mutant_name)
        errors = (
            self.fixture_errors.read(job.mutant_name)
            if result.exit_code == UNJUDGED_EXIT_CODE
            else None
        )
        if errors:
            self._retries.append((job, result, errors))
        elif result.exit_code != _SURVIVED_EXIT_CODE:
            self._ready.append(result)
        else:
            self._record_round(job)
            if not self._go_on(job):
                self._ready.append(result)

    def _retry_alone(self) -> None:
        """Repeat one fixture error with no other worker running."""

        job, first, errors = self._retries.pop(0)
        if self._fits(job, runs=2):
            self._start_control(self._next_control_name(), job)
            if self.inner.wait_for_result().exit_code == _SURVIVED_EXIT_CODE:
                self.fixture_errors.discard(job.mutant_name)
                self._start(job.mutant_name, job)
                second = self.inner.wait_for_result()
                if (
                    second.exit_code == UNJUDGED_EXIT_CODE
                    and self.fixture_errors.read(job.mutant_name) == errors
                ):
                    print(
                        f"    {job.mutant_name}: the same fixture errors again "
                        "alone and the unmutated control passed: killed"
                    )
                    self._ready.append(
                        Verdict(job.mutant_name, KILLED_EXIT_CODE, second.duration)
                    )
                    return
        self._ready.append(first)


def _function_name(mutant_name: str) -> str:
    return mutant_name.replace("__init__.", "").partition("__mutmut_")[0]


def estimated_seconds(
    mutant_names: Sequence[str], stats: dict[str, Any]
) -> dict[str, float]:
    """Return each mutant's summed test time under the loaded stats map."""

    tests_by_function = stats["tests_by_mangled_function_name"]
    durations = stats["duration_by_test"]
    return {
        name: math.fsum(
            durations[test] for test in tests_by_function.get(_function_name(name), ())
        )
        for name in mutant_names
    }


def reset_survivor_verdicts(cli: Any, mutant_names: Sequence[str]) -> None:
    """Forget the first pass's verdict of the survivors before the second one.

    A survivor that the second pass does not reach must stay without a verdict
    instead of keeping "survived".
    """

    if not mutant_names:
        return
    get_mutmut_config(cli)
    found, _ = cli.collect_source_file_mutation_data(mutant_names=list(mutant_names))
    wanted = set(mutant_names)
    selected = [(data, name, code) for data, name, code in found if name in wanted]
    if len(selected) != len(wanted) or any(
        code != _SURVIVED_EXIT_CODE for _, _, code in selected
    ):
        raise RuntimeError(
            "a confirmation needs exactly survivors of the previous pass"
        )
    for data, name, _ in selected:
        data.exit_code_by_key[name] = None
    for data in {id(data): data for data, _, _ in selected}.values():
        data.save()


def prepare_confirmation(
    cli: Any,
    mutant_names: Sequence[str],
    *,
    stats: dict[str, Any],
    box_seconds: float,
    allowance_seconds: float,
    report_path: Path,
    selection: ConfirmationSelection | None = None,
) -> list[str]:
    """Reset the survivors, record their costs and the plan of the rounds."""

    estimates = estimated_seconds(mutant_names, stats)
    selection = selection or ConfirmationSelection(stats)
    reset_survivor_verdicts(cli, mutant_names)
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text(
        json.dumps(
            {
                "schema_version": 2,
                "first_round_seconds": selection.first_round_seconds,
                "rounds": {},
                "box_seconds": box_seconds,
                "allowance_seconds": allowance_seconds,
                "survivors": estimates,
            },
            sort_keys=True,
        ),
        encoding="utf-8",
    )
    print(
        f"confirmation of {len(mutant_names)} survivors in rounds, "
        f"in a box of {box_seconds:.0f}s"
    )
    return list(mutant_names)


def write_round_records(
    report_path: Path, rounds: Mapping[str, Mapping[str, float | int]]
) -> None:
    """Put what the survivors have run into the confirmation report.

    The report is replaced in one step: a run that is killed leaves the records
    of every round that ended.
    """

    report = json.loads(report_path.read_text(encoding="utf-8"))
    report["rounds"] = dict(rounds)
    staged = report_path.with_name(report_path.name + ".new")
    staged.write_text(json.dumps(report, sort_keys=True), encoding="utf-8")
    os.replace(staged, report_path)
