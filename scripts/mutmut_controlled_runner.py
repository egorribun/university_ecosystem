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
  that hangs is ended by mutmut's wall limit, as a timeout, soon after the box.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import math
import re
import sys
import time
import traceback
from collections import deque
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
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

    @property
    def subset(self) -> tuple[str, ...]:
        return tuple(sorted(self.tests))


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
    ) -> None:
        self.inner = inner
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

    def __getattr__(self, name: str) -> Any:
        return getattr(self.inner, name)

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
        self._queue.append(
            _Job(mutant_name, list(tests), cpu_time_limit, estimated_time)
        )
        self._launch()

    def has_capacity(self) -> bool:
        # A queued job waits for its control; it must not hold back a worker
        # that the next mutant's control could use.
        return self._busy() < self._max_workers

    def pending_count(self) -> int:
        return (
            len(self._queue)
            + len(self._running)
            + len(self._retries)
            + len(self._ready)
        )

    def wait_for_result(self, timeout: float | None = None) -> Any:
        while True:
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
        needed = runs * (job.estimated_time + self._allowance)
        return self._clock() + needed <= self._deadline

    def _skip(self, job: _Job) -> None:
        self.not_started.append(job.mutant_name)
        self._ready.append(Verdict(job.mutant_name, None, 0.0))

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
        for job in self._queue:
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
        else:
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
) -> list[str]:
    """Reset the survivors, record their costs and return those that can fit."""

    estimates = estimated_seconds(mutant_names, stats)
    reset_survivor_verdicts(cli, mutant_names)
    affordable = [
        name
        for name in mutant_names
        if estimates[name] + allowance_seconds <= box_seconds
    ]
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "box_seconds": box_seconds,
                "allowance_seconds": allowance_seconds,
                "survivors": estimates,
            },
            sort_keys=True,
        ),
        encoding="utf-8",
    )
    print(
        f"confirmation of {len(mutant_names)} survivors in a box of "
        f"{box_seconds:.0f}s: {len(mutant_names) - len(affordable)} cannot fit at all"
    )
    return affordable
