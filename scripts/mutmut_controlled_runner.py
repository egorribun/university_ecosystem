"""mutmut's worker pool with the unmutated control and the confirmation box.

mutmut reads a worker's exit code as the verdict on its mutant. These rules keep
that verdict honest:

* before the first mutant of a distinct test subset starts, one worker runs the
  same subset on unmutated code (same fork, environment, database, command line
  and parallel load) and has to pass it, otherwise the run has no score;
* a worker reports a kill only for a test that failed. A fixture error is
  repeated once, alone, after the other workers finished: it is a kill only if
  the unmutated control passes alone and the mutant raises the same errors again;
* the PostgreSQL pass (``confirm_kills``) is stricter, see
  ``ConfirmingWorkerVerdict``: doubt is no verdict, and a failed test is a kill
  only if it fails the same way alone and the control passes again;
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
import errno
import hashlib
import json
import math
import os
import re
import sys
import time
import traceback
from collections import Counter, deque
from collections.abc import Callable, Generator, Iterator, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any

import pytest

from scripts.mutmut_universe import get_mutmut_config

KILLED_EXIT_CODE = 1
# mutmut's own "suspicious": the worker could not judge the code. It is not a
# kill, and the score gate rejects it.
UNJUDGED_EXIT_CODE = 35
_SURVIVED_EXIT_CODE = 0
# pytest's codes that the primary run records as they are (5 is "no tests").
_PYTEST_PASSED_EXIT_CODES = frozenset({_SURVIVED_EXIT_CODE, 5})
_NON_EVIDENCE_MUTMUT_CODES = frozenset({3, 37})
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
_INFRA_EXCEPTION_TYPES = frozenset(
    {
        ("tests.fixtures.owned_baseline_postgres", "OwnedPostgresError"),
        ("scripts.quality.render_live_alembic_sql", "LiveRenderError"),
        ("docker.errors", "DockerException"),
        ("requests.exceptions", "RequestException"),
        ("urllib3.exceptions", "HTTPError"),
        ("httpx", "TransportError"),
        ("httpx", "TimeoutException"),
        ("httpcore", "NetworkError"),
        ("httpcore", "TimeoutException"),
        ("httpcore", "ProtocolError"),
        ("subprocess", "SubprocessError"),
        ("sqlalchemy.exc", "TimeoutError"),
        ("sqlalchemy.exc", "DisconnectionError"),
        ("sqlalchemy.exc", "InterfaceError"),
        ("builtins", "MemoryError"),
        ("asyncpg.exceptions", "PostgresConnectionError"),
        ("asyncpg.exceptions", "InsufficientResourcesError"),
        ("asyncpg.exceptions", "OperatorInterventionError"),
        ("asyncpg.exceptions", "AdminShutdownError"),
        ("asyncpg.exceptions", "CrashShutdownError"),
        ("asyncpg.exceptions", "CannotConnectNowError"),
        ("asyncpg.exceptions", "DatabaseDroppedError"),
        ("asyncpg.exceptions", "QueryCanceledError"),
        ("asyncpg.exceptions", "LockNotAvailableError"),
        ("asyncpg.exceptions", "PostgresIOError"),
        ("asyncpg.exceptions._base", "InterfaceError"),
        ("asyncpg.exceptions._base", "InternalClientError"),
    }
)
_INFRA_MODULE_PREFIXES = ("docker.", "testcontainers.")
_INFRA_SQLSTATE_PREFIXES = ("08", "53", "XX")
# Excludes 58P01/58P02 (pgvector startup kill), 0A000, 25P02, 40P01, 40001, 42501.
_INFRA_SQLSTATES = frozenset(
    {
        "57014",
        "55P03",
        "57P01",
        "57P02",
        "57P03",
        "57P04",
        "57P05",
        "25P03",
        "25P04",
        "58000",
        "58030",
    }
)
_INFRA_TIMEOUT_MODULES = (
    "asyncpg",
    "psycopg",
    "psycopg_pool",
    "sqlalchemy.pool",
    "sqlalchemy.dialects",
    "sqlalchemy.engine",
    "socket",
    "ssl",
    "http",
    "urllib3",
    "requests",
    "httpx",
    "httpcore",
    "anyio",
    "docker",
    "subprocess",
    "testcontainers",
    "tests.fixtures.owned_baseline_postgres",
    "scripts.quality.render_live_alembic_sql",
)
_INFRA_TIMEOUT_PATH_PARTS = tuple(
    f"/{name.replace('.', '/')}" for name in _INFRA_TIMEOUT_MODULES
)
_INFRA_ERRNOS = frozenset(
    code
    for name in (
        "ENOSPC",
        "ENOMEM",
        "EMFILE",
        "ENFILE",
        "EIO",
        "EDQUOT",
        "EROFS",
        "ECONNREFUSED",
        "ECONNRESET",
        "ECONNABORTED",
        "EPIPE",
        "ETIMEDOUT",
        "EHOSTUNREACH",
        "ENETUNREACH",
        "EADDRINUSE",
        "EADDRNOTAVAIL",
    )
    if (code := getattr(errno, name, None)) is not None
)
_INFRA_SQLITE_CODES = frozenset({5, 6, 7, 10, 11, 13, 14, 15})
_FOREIGN_PATH_PARTS = frozenset(
    {".venv", "site-packages", "dist-packages", "_pytest", "pluggy"}
)

FixtureError = tuple[str, str, str]


@dataclass(frozen=True)
class ExceptionSignature:
    """Message-free identity of a call-phase exception and its code place."""

    exc_type: str
    place: tuple[str, str, int] | None
    sqlstate: str | None = None
    cause: ExceptionSignature | None = None
    members: tuple[ExceptionSignature, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        return {
            "exc_type": self.exc_type,
            "place": list(self.place) if self.place is not None else None,
            "sqlstate": self.sqlstate,
            "cause": self.cause.to_dict() if self.cause is not None else None,
            "members": [member.to_dict() for member in self.members],
        }

    @classmethod
    def from_dict(cls, payload: Mapping[str, Any]) -> ExceptionSignature:
        raw_place = payload["place"]
        place = (
            (str(raw_place[0]), str(raw_place[1]), int(raw_place[2]))
            if raw_place is not None
            else None
        )
        raw_cause = payload.get("cause")
        raw_sqlstate = payload.get("sqlstate")
        return cls(
            exc_type=str(payload["exc_type"]),
            place=place,
            sqlstate=str(raw_sqlstate) if raw_sqlstate is not None else None,
            cause=cls.from_dict(raw_cause) if raw_cause is not None else None,
            members=tuple(cls.from_dict(item) for item in payload.get("members", ())),
        )


@dataclass(frozen=True)
class CallFailure:
    """The failing test nodeid and message-free failure signature of a worker."""

    nodeid: str
    signature: ExceptionSignature

    def to_dict(self) -> dict[str, Any]:
        return {"nodeid": self.nodeid, "signature": self.signature.to_dict()}

    @classmethod
    def from_dict(cls, payload: Mapping[str, Any]) -> CallFailure:
        return cls(
            nodeid=str(payload["nodeid"]),
            signature=ExceptionSignature.from_dict(payload["signature"]),
        )


class ControlFailed(RuntimeError):
    """The unmutated code did not pass in a worker."""


def _fixture_error(report: Any) -> FixtureError:
    """Identify an error outside a test call without its run-specific numbers."""

    crash = getattr(report.longrepr, "reprcrash", None)
    message = getattr(crash, "message", None)
    if not message:
        message = str(report.longrepr).strip().rsplit("\n", 1)[-1]
    return (report.nodeid, report.when, _VOLATILE_PATTERN.sub("#", message))


def _normalize_nodeid(nodeid: str) -> str:
    """Normalize a pytest nodeid across path separators and mutmut's ``mutants/`` cwd."""

    path_part, sep, rest = nodeid.partition("::")
    normalized = PurePosixPath(path_part.replace("\\", "/")).as_posix()
    normalized = normalized.removeprefix("mutants/")
    return f"{normalized}{sep}{rest}" if sep else normalized


def _spec_matches_nodeid(spec: str, nodeid: str) -> bool:
    """Tell whether an executed nodeid satisfies one requested test target."""

    if nodeid == spec:
        return True
    if "::" in spec:
        return nodeid.startswith((f"{spec}::", f"{spec}["))
    return nodeid.startswith((f"{spec}::", f"{spec}/"))


def _mro_keys(exc: BaseException) -> list[tuple[str, str]]:
    return [(cls.__module__, cls.__qualname__) for cls in type(exc).__mro__]


def _is_pytest_failed(exc: BaseException) -> bool:
    keys = _mro_keys(exc)
    return ("_pytest.outcomes", "OutcomeException") in keys and any(
        qualname == "Failed" for _, qualname in keys
    )


def _canonical_exc_type(exc: BaseException) -> str:
    if _is_pytest_failed(exc):
        return "_pytest.outcomes.Failed"
    cls = type(exc)
    return f"{cls.__module__}.{cls.__qualname__}"


def _extract_sqlstate(exc: BaseException) -> str | None:
    orig = getattr(exc, "orig", None)
    orig_cause = getattr(orig, "__cause__", None) if orig is not None else None
    for candidate in (exc, orig, orig_cause):
        if candidate is None:
            continue
        code = getattr(candidate, "sqlstate", None) or getattr(
            candidate, "pgcode", None
        )
        if isinstance(code, str) and code:
            return code
    return None


def _iter_frames(tb: Any) -> Iterator[Any]:
    current = tb
    while current is not None:
        yield current
        current = current.tb_next


def _frame_matches_modules(
    tb: Any, modules: tuple[str, ...], path_parts: tuple[str, ...]
) -> bool:
    for frame_tb in _iter_frames(tb):
        frame = frame_tb.tb_frame
        module = frame.f_globals.get("__name__", "")
        if isinstance(module, str) and any(
            module == prefix or module.startswith(f"{prefix}.") for prefix in modules
        ):
            return True
        filename = frame.f_code.co_filename.replace("\\", "/")
        if any(part in filename for part in path_parts):
            return True
    return False


def _owned_place_for_frame(
    frame_tb: Any, *, cwd: Path, has_repo_dirs: bool
) -> tuple[str, str, int] | None:
    frame = frame_tb.tb_frame
    code = frame.f_code
    if code.co_name == "_mutmut_trampoline":
        return None
    raw_path = Path(code.co_filename)
    if any(part in _FOREIGN_PATH_PARTS for part in raw_path.parts):
        return None
    try:
        relative = raw_path.resolve().relative_to(cwd).as_posix()
    except ValueError:
        return None
    relative = relative.removeprefix("mutants/")
    if has_repo_dirs:
        if not relative.startswith(("app/", "tests/")):
            return None
    elif not relative.endswith(".py"):
        return None
    return (relative, code.co_qualname, int(frame_tb.tb_lineno))


def _deepest_owned_place(tb: Any) -> tuple[str, str, int] | None:
    cwd = Path.cwd().resolve()
    has_repo_dirs = (cwd / "app").is_dir() or (cwd / "tests").is_dir()
    found: tuple[str, str, int] | None = None
    for frame_tb in _iter_frames(tb):
        place = _owned_place_for_frame(frame_tb, cwd=cwd, has_repo_dirs=has_repo_dirs)
        if place is not None:
            found = place
    return found


def _is_single_exception_infra(exc: BaseException) -> bool:
    keys = _mro_keys(exc)
    if any(key in _INFRA_EXCEPTION_TYPES for key in keys):
        return True
    if any(module.startswith(_INFRA_MODULE_PREFIXES) for module, _ in keys):
        return True
    if _is_pytest_failed(exc) and _frame_matches_modules(
        exc.__traceback__, ("pytest_timeout",), ("/pytest_timeout.py",)
    ):
        return True
    sqlstate = _extract_sqlstate(exc)
    if sqlstate is not None and (
        sqlstate.startswith(_INFRA_SQLSTATE_PREFIXES) or sqlstate in _INFRA_SQLSTATES
    ):
        return True
    if (
        ("psycopg", "OperationalError") in keys or ("psycopg", "InterfaceError") in keys
    ) and sqlstate is None:
        return True
    if ("sqlalchemy.exc", "DBAPIError") in keys and getattr(
        exc, "connection_invalidated", False
    ) is True:
        return True
    if ("sqlalchemy.exc", "OperationalError") in keys and getattr(
        exc, "orig", None
    ) is None:
        return True
    if ("sqlite3", "OperationalError") in keys and getattr(
        exc, "sqlite_errorcode", None
    ) in _INFRA_SQLITE_CODES:
        return True
    if isinstance(exc, TimeoutError):
        return _frame_matches_modules(
            exc.__traceback__, _INFRA_TIMEOUT_MODULES, _INFRA_TIMEOUT_PATH_PARTS
        )
    if isinstance(exc, EOFError):
        return _frame_matches_modules(
            exc.__traceback__,
            (*_INFRA_TIMEOUT_MODULES, "asyncio"),
            (*_INFRA_TIMEOUT_PATH_PARTS, "/asyncio"),
        )
    if isinstance(exc, OSError):
        if exc.errno in _INFRA_ERRNOS:
            return True
        if isinstance(exc, ConnectionError):
            if _frame_matches_modules(
                exc.__traceback__,
                (*_INFRA_TIMEOUT_MODULES, "asyncio"),
                (*_INFRA_TIMEOUT_PATH_PARTS, "/asyncio"),
            ):
                return True
            place = _deepest_owned_place(exc.__traceback__)
            return place is None or not place[0].startswith("tests/")
    return False


def _related_exceptions(exc: BaseException) -> Iterator[BaseException]:
    """Yield an exception, its group members and everything it was raised from."""

    seen: set[int] = set()
    stack: list[BaseException] = [exc]
    while stack:
        current = stack.pop()
        identity = id(current)
        if identity in seen:
            continue
        seen.add(identity)
        yield current
        if isinstance(current, BaseExceptionGroup):
            stack.extend(current.exceptions)
        orig = getattr(current, "orig", None)
        if isinstance(orig, BaseException):
            stack.append(orig)
        if current.__cause__ is not None:
            stack.append(current.__cause__)
        # Always walk __context__ because raise ... from None hides it on OwnedPostgresError / LiveRenderError / InventoryAccessError.
        if current.__context__ is not None:
            stack.append(current.__context__)


def _is_infrastructure_exception(exc: BaseException) -> bool:
    """Classify infrastructure failures by type, structured code, and frame only."""

    return any(_is_single_exception_infra(item) for item in _related_exceptions(exc))


def _is_doubtful_exception(exc: BaseException, *, when: str) -> bool:
    """Tell whether a failure of one test phase says nothing about the mutant.

    A wait that runs out in a fixture may as well be a slow server. In the call
    phase the wait is the test's own claim that the code finishes in time.
    """

    if _is_infrastructure_exception(exc):
        return True
    return when != "call" and any(
        isinstance(item, TimeoutError) for item in _related_exceptions(exc)
    )


def _extract_exception_signature(
    exc: BaseException, _seen: set[int] | None = None
) -> ExceptionSignature:
    seen = set() if _seen is None else _seen
    seen.add(id(exc))
    place = _deepest_owned_place(exc.__traceback__)
    if isinstance(exc, BaseExceptionGroup):
        children = [
            _extract_exception_signature(member, seen)
            for member in exc.exceptions
            if id(member) not in seen
        ]
        unique = {
            json.dumps(child.to_dict(), sort_keys=True): child for child in children
        }
        return ExceptionSignature(
            exc_type=_canonical_exc_type(exc),
            place=place,
            members=tuple(unique[key] for key in sorted(unique)),
        )
    cause: ExceptionSignature | None = None
    next_exc: BaseException | None = exc.__cause__
    if next_exc is None:
        orig = getattr(exc, "orig", None)
        if isinstance(orig, BaseException):
            next_exc = orig
        elif not exc.__suppress_context__:
            next_exc = exc.__context__
    if next_exc is not None and id(next_exc) not in seen:
        cause = _extract_exception_signature(next_exc, seen)
    return ExceptionSignature(
        exc_type=_canonical_exc_type(exc),
        place=place,
        sqlstate=_extract_sqlstate(exc),
        cause=cause,
    )


def _has_owned_place(signature: ExceptionSignature) -> bool:
    if signature.place is not None:
        return True
    if signature.cause is not None and _has_owned_place(signature.cause):
        return True
    if signature.members:
        return all(_has_owned_place(member) for member in signature.members)
    return False


class WorkerVerdict:
    """Pytest plugin of one mutation worker: did a test itself fail?

    These are the rules of the primary run and of the full-map confirmation: a
    skipped test is no concern of theirs, and a test that pytest-timeout ends
    has failed.
    """

    # Only the rules of the PostgreSQL pass ever set these two.
    infra_failure = False
    call_failure: CallFailure | None = None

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


class ConfirmingWorkerVerdict(WorkerVerdict):
    """The stricter rules of the PostgreSQL pass (``confirm_kills``).

    Its tests depend on a server, so doubt is never a verdict: every expected
    test has to run and pass for a survivor, and a failure of the
    infrastructure is neither a kill nor evidence.
    """

    def __init__(self, expected_tests: Sequence[str]) -> None:
        super().__init__()
        self.expected_tests = tuple(_normalize_nodeid(test) for test in expected_tests)
        self.skipped_tests: list[str] = []
        self.deselected_count = 0
        self.passed_calls: set[str] = set()
        self.collected_nodeids: list[str] = []
        self._collection_finished = False
        self._captured_errors: dict[
            tuple[str, str], tuple[bool, ExceptionSignature | None]
        ] = {}

    def pytest_collection_finish(self, session: Any) -> None:
        self._collection_finished = True
        self.collected_nodeids = [
            _normalize_nodeid(item.nodeid) for item in session.items
        ]

    def pytest_deselected(self, items: Sequence[Any]) -> None:
        self.deselected_count += len(items)

    def pytest_collectreport(self, report: Any) -> None:
        if getattr(report, "skipped", False):
            self.skipped_tests.append(_normalize_nodeid(report.nodeid))

    @pytest.hookimpl(hookwrapper=True)
    def pytest_runtest_makereport(self, item: Any, call: Any) -> Generator[None, Any]:
        outcome = yield
        report = outcome.get_result()
        excinfo = getattr(call, "excinfo", None)
        if report.failed and excinfo is not None:
            exc = excinfo.value
            if _is_doubtful_exception(exc, when=report.when):
                self._captured_errors[(report.nodeid, report.when)] = (True, None)
            else:
                self._captured_errors[(report.nodeid, report.when)] = (
                    False,
                    _extract_exception_signature(exc),
                )

    def pytest_runtest_logreport(self, report: Any) -> None:
        captured = self._captured_errors.pop((report.nodeid, report.when), None)
        if report.failed:
            if captured is not None and captured[0]:
                self.infra_failure = True
                self.failed_test = False
                self.call_failure = None
                self.fixture_errors.clear()
                if self._session is not None:
                    self._session.shouldfail = "infrastructure failure"
                return
            if self.infra_failure:
                return
            if report.when == "call":
                signature = captured[1] if captured is not None else None
                if signature is None or not _has_owned_place(signature):
                    return
                self.failed_test = True
                self.call_failure = CallFailure(
                    _normalize_nodeid(report.nodeid), signature
                )
                self._session.shouldfail = "stopping at the first failed test"
            else:
                self.fixture_errors.append(_fixture_error(report))
            return
        if getattr(report, "skipped", False) or hasattr(report, "wasxfail"):
            self.skipped_tests.append(_normalize_nodeid(report.nodeid))
        elif report.when == "call" and getattr(report, "passed", False):
            self.passed_calls.add(_normalize_nodeid(report.nodeid))

    def _passed_cleanly(self, pytest_exit_code: int) -> bool:
        if (
            pytest_exit_code != _SURVIVED_EXIT_CODE
            or self.fixture_errors
            or self.skipped_tests
            or self.deselected_count > 0
            or not self.passed_calls
        ):
            return False
        if self._collection_finished and (
            not self.collected_nodeids
            or not set(self.collected_nodeids) <= self.passed_calls
        ):
            return False
        return all(
            any(_spec_matches_nodeid(spec, nodeid) for nodeid in self.passed_calls)
            for spec in self.expected_tests
        )

    def exit_code(self, pytest_exit_code: int) -> int:
        """Translate pytest's exit code into the verdict mutmut records."""

        if self.infra_failure:
            return UNJUDGED_EXIT_CODE
        if self.failed_test:
            return KILLED_EXIT_CODE
        if self._passed_cleanly(pytest_exit_code):
            return _SURVIVED_EXIT_CODE
        return UNJUDGED_EXIT_CODE


class FixtureErrors:
    """The fixture errors a worker saw, handed to the parent through files."""

    def __init__(self, directory: Path) -> None:
        self._directory = directory

    @property
    def directory(self) -> Path:
        return self._directory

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


class CallFailures:
    """The non-infrastructure call failure a worker saw, handed to the parent."""

    def __init__(self, directory: Path) -> None:
        self._directory = directory

    def _path(self, mutant_name: str) -> Path:
        digest = hashlib.sha256(mutant_name.encode("utf-8")).hexdigest()
        return self._directory / f"call-{digest}.json"

    def write(self, mutant_name: str, failure: CallFailure) -> None:
        target = self._path(mutant_name)
        staged = target.with_name(target.name + ".new")
        staged.write_text(
            json.dumps(failure.to_dict(), sort_keys=True), encoding="utf-8"
        )
        os.replace(staged, target)

    def read(self, mutant_name: str) -> CallFailure | None:
        try:
            payload = json.loads(self._path(mutant_name).read_text(encoding="utf-8"))
            return CallFailure.from_dict(payload)
        except (
            FileNotFoundError,
            json.JSONDecodeError,
            KeyError,
            TypeError,
            ValueError,
        ):
            return None

    def discard(self, mutant_name: str) -> None:
        self._path(mutant_name).unlink(missing_ok=True)


def run_judged_tests(
    run_tests: Callable[..., Any],
    runner: Any,
    *,
    mutant_name: str | None,
    tests: Sequence[str],
    fixture_errors: FixtureErrors | None = None,
    call_failures: CallFailures | None = None,
    confirm_kills: bool = False,
) -> int:
    """Run a worker's tests and report a kill only for a test that failed."""

    execute = runner.execute_pytest
    original_cli_args = list(runner._pytest_add_cli_args)
    resolved_call_failures = (
        call_failures
        if call_failures is not None
        else (
            CallFailures(fixture_errors.directory)
            if fixture_errors is not None
            else None
        )
    )
    verdict = ConfirmingWorkerVerdict(tests) if confirm_kills else WorkerVerdict()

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
    runner._pytest_add_cli_args = [*original_cli_args, "--maxfail=0"]
    try:
        exit_code = verdict.exit_code(
            int(run_tests(runner, mutant_name=mutant_name, tests=tests))
        )
        if (
            exit_code == KILLED_EXIT_CODE
            and verdict.call_failure is not None
            and resolved_call_failures is not None
            and mutant_name
        ):
            resolved_call_failures.write(mutant_name, verdict.call_failure)
        elif (
            exit_code == UNJUDGED_EXIT_CODE
            and not verdict.infra_failure
            and verdict.fixture_errors
            and fixture_errors is not None
            and mutant_name
        ):
            fixture_errors.write(mutant_name, verdict.fixture_errors)
        return exit_code
    finally:
        runner.execute_pytest = execute
        runner._pytest_add_cli_args = original_cli_args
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
        call_failures: CallFailures | None = None,
        confirm_kills: bool = False,
        late_worker_seconds: float = _LATE_WORKER_SECONDS,
    ) -> None:
        self.inner = inner
        self._on_round = on_round
        self._selection = selection
        self._max_workers: int = inner.max_workers
        self.fixture_errors = fixture_errors
        self.call_failures = (
            call_failures
            if call_failures is not None
            else CallFailures(fixture_errors.directory)
        )
        self._confirm_kills = confirm_kills
        self._late_worker_seconds = late_worker_seconds
        self._allowance = allowance_seconds
        self._wall_multiplier = wall_multiplier
        self._deadline = deadline
        self._clock = clock
        self._passed: set[tuple[str, ...]] = set()
        self._controls: dict[str, tuple[str, ...]] = {}
        self._queue: deque[_Job] = deque()
        self._running: dict[str, _Job] = {}
        self._ready: list[Any] = []
        self._kill_confirmations: deque[tuple[_Job, Any, CallFailure]] = deque()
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
        return self._selection is not None or (
            not self._kill_confirmations and self._busy() < self._max_workers
        )

    def pending_count(self) -> int:
        return (
            len(self._queue)
            + len(self._running)
            + len(self._kill_confirmations)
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
            if not self._queue and not self._kill_confirmations and self._later:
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
            elif self._kill_confirmations:
                self._confirm_kill_alone()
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
        wall = max(1.0, self._deadline + self._late_worker_seconds - self._clock())
        return min(estimated_time, wall / self._wall_multiplier - self._allowance)

    def _start(self, name: str, job: _Job) -> None:
        self.call_failures.discard(name)
        self.fixture_errors.discard(name)
        estimate = self._bounded_estimate(job.estimated_time)
        self.inner.submit(name, job.tests, job.cpu_time_limit, estimate)

    def _launch(self) -> None:
        if self._kill_confirmations:
            return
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
        self.fixture_errors.discard(job.mutant_name)
        call_failure = self.call_failures.read(job.mutant_name)
        self.call_failures.discard(job.mutant_name)
        if errors:
            self._retries.append((job, result, errors))
        elif result.exit_code == KILLED_EXIT_CODE:
            if not self._confirm_kills:
                self._ready.append(result)
            elif call_failure is not None:
                self._kill_confirmations.append((job, result, call_failure))
            else:
                self._ready.append(
                    Verdict(job.mutant_name, UNJUDGED_EXIT_CODE, result.duration)
                )
        elif self._confirm_kills and result.exit_code in _NON_EVIDENCE_MUTMUT_CODES:
            self._ready.append(
                Verdict(job.mutant_name, UNJUDGED_EXIT_CODE, result.duration)
            )
        elif result.exit_code != _SURVIVED_EXIT_CODE:
            self._ready.append(result)
        else:
            self._record_round(job)
            if not self._go_on(job):
                self._ready.append(result)

    def _confirmation_job(self, job: _Job, failed_nodeid: str) -> _Job:
        normalized_target = _normalize_nodeid(failed_nodeid)
        exact = [
            test for test in job.tests if _normalize_nodeid(test) == normalized_target
        ]
        if len(exact) == 1:
            target_tests = exact
            estimated = (
                self._selection.seconds(target_tests)
                if self._selection is not None
                and target_tests[0] in self._selection._durations
                else job.estimated_time
            )
        else:
            target_tests = list(job.tests)
            estimated = job.estimated_time
        return _Job(
            job.mutant_name,
            target_tests,
            job.cpu_time_limit,
            estimated,
            job.done,
            job.end,
            job.bound,
        )

    def _confirm_kill_alone(self) -> None:
        """Repeat one call failure alone, then run the control directly afterwards."""

        job, first, first_failure = self._kill_confirmations.popleft()
        confirm_job = self._confirmation_job(job, first_failure.nodeid)
        if self._fits(confirm_job, runs=2):
            self._start(job.mutant_name, confirm_job)
            second = self.inner.wait_for_result()
            second_failure = self.call_failures.read(job.mutant_name)
            self.call_failures.discard(job.mutant_name)
            self.fixture_errors.discard(job.mutant_name)
            if (
                second.mutant_name == job.mutant_name
                and second.exit_code == KILLED_EXIT_CODE
                and second_failure == first_failure
                and self._fits(confirm_job, runs=1)
            ):
                control_name = self._next_control_name()
                self._start_control(control_name, confirm_job)
                control = self.inner.wait_for_result()
                self.call_failures.discard(control_name)
                self.fixture_errors.discard(control_name)
                if (
                    control.mutant_name == control_name
                    and control.exit_code == _SURVIVED_EXIT_CODE
                ):
                    print(
                        f"    {job.mutant_name}: confirmed {first_failure.nodeid} "
                        "alone and the unmutated control passed: killed"
                    )
                    self._ready.append(
                        Verdict(job.mutant_name, KILLED_EXIT_CODE, second.duration)
                    )
                    return
        self._ready.append(Verdict(job.mutant_name, UNJUDGED_EXIT_CODE, first.duration))

    def _retry_alone(self) -> None:
        """Repeat one fixture error with no other worker running."""

        job, first, errors = self._retries.pop(0)
        if self._fits(job, runs=2):
            if self._confirm_kills:
                self._start(job.mutant_name, job)
                second = self.inner.wait_for_result()
                repeated = self.fixture_errors.read(job.mutant_name)
                self.fixture_errors.discard(job.mutant_name)
                self.call_failures.discard(job.mutant_name)
                if (
                    second.mutant_name == job.mutant_name
                    and second.exit_code == UNJUDGED_EXIT_CODE
                    and repeated == errors
                    and self._fits(job, runs=1)
                ):
                    control_name = self._next_control_name()
                    self._start_control(control_name, job)
                    control = self.inner.wait_for_result()
                    self.fixture_errors.discard(control_name)
                    self.call_failures.discard(control_name)
                    if (
                        control.mutant_name == control_name
                        and control.exit_code == _SURVIVED_EXIT_CODE
                    ):
                        print(
                            f"    {job.mutant_name}: the same fixture errors again "
                            "alone and the unmutated control passed: killed"
                        )
                        self._ready.append(
                            Verdict(job.mutant_name, KILLED_EXIT_CODE, second.duration)
                        )
                        return
            else:
                control_name = self._next_control_name()
                self._start_control(control_name, job)
                control = self.inner.wait_for_result()
                self.fixture_errors.discard(control_name)
                self.call_failures.discard(control_name)
                if (
                    control.mutant_name == control_name
                    and control.exit_code == _SURVIVED_EXIT_CODE
                ):
                    self._start(job.mutant_name, job)
                    second = self.inner.wait_for_result()
                    repeated = self.fixture_errors.read(job.mutant_name)
                    self.fixture_errors.discard(job.mutant_name)
                    self.call_failures.discard(job.mutant_name)
                    if (
                        second.mutant_name == job.mutant_name
                        and second.exit_code == UNJUDGED_EXIT_CODE
                        and repeated == errors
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
