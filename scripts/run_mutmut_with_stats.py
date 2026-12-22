#!/usr/bin/env python3
"""Run mutmut with a precomputed stats map in a fresh pytest process.

Mutmut reloads an existing ``mutants/mutmut-stats.json`` and then normally
uses ``pytest.main(--collect-only)`` to discover new tests before its clean
baseline.  Pytest does not support repeated in-process invocations for this
suite: imported test modules and dependencies remain cached.  CI has already
created a complete, same-revision stats map in a separate process, so reuse
its test IDs for that discovery check and leave the clean baseline as this
process's first pytest invocation. For an exact shard, the forced-fail check
is scoped to the same mapped test union mutmut uses for its clean baseline and
mutation children. Before the first mutant, one forked worker runs that union on
unmutated code exactly as a mutant's worker would and has to pass it, and a
worker in which no test itself failed is never reported as a kill.
``--reuse-generated-universe`` additionally validates the
planner's content-addressed source/metadata snapshot and skips only mutmut's
duplicate source-generation phase. Watchdogs, exact selection, and result
persistence remain mutmut's own dependency-pinned implementation.
"""

from __future__ import annotations

import argparse
import contextlib
import json
import math
import os
import shutil
import sys
import tempfile
import traceback
import weakref
from collections.abc import Callable, Sequence
from contextlib import contextmanager
from pathlib import Path
from typing import Any

if not __package__:  # pragma: no cover - direct CI script entry point
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from scripts.mutmut_universe import (
    load_reused_generation_stats,
    require_mutmut_fork_isolation,
    validate_universe_manifest,
)

_STATS_PATH = Path("mutants/mutmut-stats.json")
_REQUIRED_STATS_KEYS = frozenset(
    {"tests_by_mangled_function_name", "duration_by_test", "stats_time"}
)

# OpenTelemetry 1.41 registers an ``after_in_child`` callback containing a
# WeakMethod for every finite PeriodicExportingMetricReader.  Its callback is
# left registered after shutdown and raises ``TypeError`` when a mutmut fork
# runs after the reader has been collected.  The guard below is installed only
# by this mutation runner (never by application startup) and changes no test or
# mutant selection: callbacks with a live target behave exactly as before,
# while a callback whose weak target is gone is safely a no-op.
_ATFORK_ORIGINAL: Any | None = None
_ATFORK_GUARD_INSTALLED = False

# ``mutmut`` forks each mutant after pytest has imported the application.  The
# test bootstrap therefore has already selected one automatic SQLite file and
# constructed a SQLAlchemy engine in the parent.  Forked children must never
# reuse either object: SQLite's WAL/journal state and inherited async engine
# pools are process-local resources.  These names intentionally mirror the
# bootstrap's private contract; they are only consumed when the harness owns
# the database (an explicit caller database is never rewritten here).
_AUTO_DATABASE_URL_ENV = "UNIVERSITY_ECOSYSTEM_PYTEST_AUTO_DATABASE_URL"
_AUTO_DATABASE_DIR_ENV = "UNIVERSITY_ECOSYSTEM_PYTEST_AUTO_DATABASE_DIR"
_DATABASE_MODE_ENV = "UNIVERSITY_ECOSYSTEM_PYTEST_DATABASE_MODE"
_MUTATION_CACHE_PREFIX = "mutmut-cache-"
_MUTATION_CACHE_DIR_BY_PID: dict[int, Path] = {}
_MUTATION_OWNED_CACHE_DIR_BY_PID: dict[int, tuple[Path, Path]] = {}

# mutmut reads a worker's exit code as the verdict on its mutant, and pytest exits
# with 1 both when a test fails and when a fixture fails before any test ran. A
# worker that could not judge the code reports mutmut's own "suspicious" code: it
# is not a kill, and the score gate rejects it.
_KILLED_EXIT_CODE = 1
_UNJUDGED_EXIT_CODE = 35
_PYTEST_PASSED_EXIT_CODES = frozenset({0, 5})
_PYTEST_USAGE_ERROR_EXIT_CODE = 4
# No trampoline matches the empty name, so this worker runs the original code.
_CONTROL_MUTANT_NAME = ""


def _callback_weak_references(callback: Any) -> tuple[weakref.ReferenceType[Any], ...]:
    """Return weak references captured by a callback closure."""

    closure = getattr(callback, "__closure__", None)
    if not closure:
        return ()
    references: list[weakref.ReferenceType[Any]] = []
    for cell in closure:
        try:
            value = cell.cell_contents
        except ValueError:
            continue
        if isinstance(value, weakref.ReferenceType):
            references.append(value)
    return tuple(references)


def _guard_atfork_callback(callback: Any) -> Any:
    """Avoid invoking an upstream callback after its weak target was collected."""

    references = _callback_weak_references(callback)
    if not references:
        return callback

    def guarded_callback() -> Any:
        if any(reference() is None for reference in references):
            return None
        return callback()

    return guarded_callback


def install_mutation_atfork_guard() -> None:
    """Install the mutation-only OpenTelemetry weak-callback compatibility guard."""

    global _ATFORK_GUARD_INSTALLED, _ATFORK_ORIGINAL
    if _ATFORK_GUARD_INSTALLED:
        return
    original = getattr(os, "register_at_fork", None)
    if original is None:
        return

    def register_at_fork_guarded(
        *, before: Any = None, after_in_parent: Any = None, after_in_child: Any = None
    ) -> Any:
        callbacks: dict[str, Any] = {}
        if before is not None:
            callbacks["before"] = before
        if after_in_parent is not None:
            callbacks["after_in_parent"] = after_in_parent
        if after_in_child is not None:
            callbacks["after_in_child"] = _guard_atfork_callback(after_in_child)
        return original(**callbacks)

    _ATFORK_ORIGINAL = original
    os.register_at_fork = register_at_fork_guarded  # type: ignore[attr-defined]
    _ATFORK_GUARD_INSTALLED = True


def restore_mutation_atfork_guard() -> None:
    """Restore the process-global fork registration function for unit tests."""

    global _ATFORK_GUARD_INSTALLED, _ATFORK_ORIGINAL
    if _ATFORK_ORIGINAL is not None:
        os.register_at_fork = _ATFORK_ORIGINAL  # type: ignore[attr-defined]
    _ATFORK_ORIGINAL = None
    _ATFORK_GUARD_INSTALLED = False


def _configure_process_local_pytest_cache(runner: Any) -> Path | None:
    """Give this mutmut process a private pytest cache directory.

    Pytest's default ``.pytest_cache`` lives below ``mutants/`` and is shared
    by all forked mutant workers.  Most cache writes are harmless, but a
    process-local path removes the race and makes a cache failure fail only the
    owning worker.  The path is placed below the harness database directory so
    the existing sentinel-protected cleanup owns both resources.
    """

    pytest_args = getattr(runner, "_pytest_add_cli_args", None)
    if not isinstance(pytest_args, list):
        # Lightweight fakes used by contract tests do not model mutmut's
        # PytestRunner.  Do not alter their behavior or global test options.
        return None

    process_id = os.getpid()
    cache_dir = _MUTATION_CACHE_DIR_BY_PID.get(process_id)
    if cache_dir is None:
        database_dir_value = os.environ.get(_AUTO_DATABASE_DIR_ENV)
        if database_dir_value:
            cache_dir = (
                Path(database_dir_value).resolve()
                / f"{_MUTATION_CACHE_PREFIX}{process_id}"
            )
            cache_dir.mkdir(parents=True, exist_ok=True)
        else:
            cache_dir = Path(
                tempfile.mkdtemp(prefix=f"{_MUTATION_CACHE_PREFIX}{process_id}-")
            ).resolve()
            _MUTATION_OWNED_CACHE_DIR_BY_PID[process_id] = (cache_dir, cache_dir.parent)
        _MUTATION_CACHE_DIR_BY_PID[process_id] = cache_dir

    filtered_args: list[str] = []
    skip_next = False
    for index, arg in enumerate(pytest_args):
        if skip_next:
            skip_next = False
            continue
        if arg in {"--cache-dir", "-o", "--override-ini"}:
            # Remove the legacy unsupported flag and any stale cache_dir
            # override.  ``-o``/``--override-ini`` may also configure other
            # pytest options, which must remain untouched.
            if arg == "--cache-dir":
                skip_next = True
                continue
            next_index = index + 1
            if next_index < len(pytest_args) and pytest_args[next_index].startswith(
                "cache_dir="
            ):
                skip_next = True
                continue
            filtered_args.append(arg)
            continue
        if arg.startswith("--cache-dir="):
            continue
        if arg.startswith("--override-ini=") and arg.removeprefix(
            "--override-ini="
        ).startswith("cache_dir="):
            continue
        filtered_args.append(arg)
    # ``cache_dir`` is a pytest ini option, not a native CLI flag.  Passing
    # ``--cache-dir`` makes pytest return exit code 4 (usage error), which
    # mutmut reports as ``BadTestExecutionCommandsException`` before any
    # mutation can start.  Use pytest's documented ``-o name=value`` override
    # so every isolated process gets a private cache without invalid CLI args.
    filtered_args.extend(["-o", f"cache_dir={cache_dir}"])
    runner._pytest_add_cli_args = filtered_args
    return cache_dir


class _WorkerVerdict:
    """Pytest plugin of one mutation worker: did a test itself fail?"""

    def __init__(self) -> None:
        self.failed_test = False
        self._session: Any = None

    def pytest_sessionstart(self, session: Any) -> None:
        self._session = session

    def pytest_runtest_logreport(self, report: Any) -> None:
        if report.when == "call" and report.failed:
            self.failed_test = True
            self._session.shouldfail = "stopping at the first failed test"

    def exit_code(self, pytest_exit_code: int) -> int:
        """Translate pytest's exit code into the verdict mutmut records."""

        if self.failed_test:
            return _KILLED_EXIT_CODE
        if pytest_exit_code in _PYTEST_PASSED_EXIT_CODES:
            return pytest_exit_code
        return _UNJUDGED_EXIT_CODE


def _run_judged_tests(
    run_tests: Callable[..., Any],
    runner: Any,
    *,
    mutant_name: str | None,
    tests: Sequence[str],
) -> int:
    """Run a worker's tests and report a kill only for a test that failed."""

    execute = runner.execute_pytest
    verdict = _WorkerVerdict()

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
        return verdict.exit_code(
            int(run_tests(runner, mutant_name=mutant_name, tests=tests))
        )
    finally:
        # The worker leaves through ``os._exit``, which drops buffered output.
        for stream in (sys.stdout, sys.stderr):
            with contextlib.suppress(OSError, ValueError):
                stream.flush()


def _require_passing_control(
    cli: Any, runner: Any, mutant_names: Sequence[str]
) -> None:
    """Fail closed unless a forked worker passes the shard's tests unmutated.

    The worker is started by the call that starts every mutant's worker, so its
    fork, database, environment and pytest command line are theirs. mutmut's own
    clean run stays in the parent and cannot see a fault that exists only in a
    worker, which would be recorded as a kill of every mutant.
    """

    mapping = cli.state().tests_by_mangled_function_name
    tests = sorted(
        cli.tests_for_mutant_names(mutant_names)
        if mutant_names
        else set().union(*mapping.values())
    )
    if not tests:
        raise RuntimeError("the unmutated-code control has no mapped tests to run")
    durations = cli.state().duration_by_test
    estimated = sum(durations[test] for test in tests)
    config = cli.config()
    cpu_limit = math.ceil(
        (estimated + config.timeout_constant) * config.timeout_multiplier * 2
    )
    sys.stdout.flush()
    sys.stderr.flush()
    debug = runner.debug
    runner.debug = True  # keep this worker's pytest output in the shard log
    try:
        runner.submit(_CONTROL_MUTANT_NAME, tests, cpu_limit, estimated)
        exit_code = runner.wait_for_result().exit_code
    finally:
        runner.debug = debug
    if exit_code != 0:
        raise RuntimeError(
            "the unmutated-code control failed in a mutation worker "
            f"(exit code {exit_code}); no mutant was executed and this run has "
            "no mutation score"
        )
    print(f"    unmutated-code control passed in a worker ({len(tests)} tests)")


def _dispose_inherited_database() -> None:
    """Dispose inherited SQLAlchemy pools before a mutmut child rebinds SQLite."""

    from app.core import database

    for name in ("_engine", "_read_replica_engine"):
        inherited_engine = getattr(database, name, None)
        if inherited_engine is None:
            continue
        sync_engine = getattr(inherited_engine, "sync_engine", None)
        if sync_engine is not None:
            # ``close=False`` avoids closing descriptors which belong to the
            # parent after fork; replacing the child pool is the important
            # isolation boundary.  The child exits with os._exit, so this is
            # deliberately explicit rather than relying on atexit.
            sync_engine.dispose(close=False)

    database._engine = None
    database._async_session = None
    database._read_replica_engine = None
    database._read_session_factory = None


def _isolate_mutation_child_database() -> Path | None:
    """Allocate a fresh harness SQLite file for a forked mutmut worker.

    Returns the owned directory so the caller can remove it before mutmut's
    child uses ``os._exit`` (which does not run atexit handlers).  Explicit
    databases and PostgreSQL mutation runs are intentionally untouched.
    """

    if os.environ.get(_DATABASE_MODE_ENV) != "harness-sqlite":
        return None
    if not os.environ.get(_AUTO_DATABASE_URL_ENV):
        return None

    import tests.conftest as test_bootstrap

    _dispose_inherited_database()
    worker_id = os.environ.get("PYTEST_XDIST_WORKER")
    database_url = test_bootstrap._create_automatic_sqlite_database_url(worker_id)

    from app.core.config import settings

    settings.database_url = database_url
    # The harness authorizes a database reset only while the environment, the
    # settings and the engine name one database. A worker that rebinds only the
    # settings fails every test during setup, which mutmut records as a kill.
    os.environ["DATABASE_URL"] = database_url
    # An automatic harness database never has a read replica.  Clearing this
    # prevents an inherited replica engine from reintroducing a shared path.
    settings.database_read_replica_url = None
    return Path(os.environ[_AUTO_DATABASE_DIR_ENV]).resolve()


def _owned_mutation_child_database(database_dir: Path | None) -> Path | None:
    """Validate ownership without importing a bootstrap that could allocate data."""
    if database_dir is None:
        return None
    test_bootstrap = sys.modules.get("tests.conftest")
    database_root = getattr(test_bootstrap, "_AUTO_DATABASE_ROOT", None)
    if not isinstance(database_root, Path) or database_root.is_symlink():
        return None
    if database_dir.is_symlink() or database_dir.parent != database_root:
        return None
    if not database_dir.name.startswith(f"pytest-{os.getpid()}-"):
        return None
    sentinel = database_dir / ".pytest-owned"
    if sentinel.is_symlink():
        return None
    expected = f"university-ecosystem-pytest:{os.getpid()}:{database_dir.name}\n"
    try:
        if sentinel.read_text(encoding="utf-8") != expected:
            return None
    except (OSError, UnicodeError):
        return None
    return database_dir


def _cleanup_mutation_child_database(database_dir: Path | None) -> None:
    """Remove only a validated current-child directory; deletion failures are fatal."""
    owned_dir = _owned_mutation_child_database(database_dir)
    if owned_dir is not None:
        shutil.rmtree(owned_dir)


def _cleanup_mutation_child_resources(database_dir: Path | None) -> None:
    """Discover late bootstrap allocation and clean separately owned fallback cache."""
    if database_dir is None and os.environ.get(_DATABASE_MODE_ENV) == "harness-sqlite":
        late_dir = os.environ.get(_AUTO_DATABASE_DIR_ENV)
        if late_dir and os.environ.get(_AUTO_DATABASE_URL_ENV):
            database_dir = Path(late_dir)
    owned_dir = _owned_mutation_child_database(database_dir)
    failures: list[BaseException] = []
    if owned_dir is not None:
        try:
            _dispose_inherited_database()
        except BaseException as exc:
            failures.append(exc)
        try:
            _cleanup_mutation_child_database(owned_dir)
        except BaseException as exc:
            failures.append(exc)
    process_id = os.getpid()
    owned_cache = _MUTATION_OWNED_CACHE_DIR_BY_PID.pop(process_id, None)
    _MUTATION_CACHE_DIR_BY_PID.pop(process_id, None)
    if owned_cache is not None:
        cache_dir, cache_root = owned_cache
        if (
            not cache_dir.is_symlink()
            and not cache_root.is_symlink()
            and cache_dir.parent == cache_root
            and cache_dir.name.startswith(f"{_MUTATION_CACHE_PREFIX}{process_id}-")
        ):
            try:
                shutil.rmtree(cache_dir)
            except BaseException as exc:
                failures.append(exc)
    if failures:
        raise BaseExceptionGroup("mutmut child resource cleanup failed", failures)


def _parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--max-children", type=int, default=2)
    parser.add_argument(
        "--reuse-generated-universe",
        action="store_true",
        help="reuse and validate the planner-created mutmut source universe",
    )
    parser.add_argument("mutant_names", nargs="*")
    args = parser.parse_args()
    if args.max_children < 1:
        parser.error("--max-children must be positive")
    return args


def _require_precomputed_stats(path: Path = _STATS_PATH) -> None:
    """Fail closed unless the preceding stats job produced usable metadata."""

    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise RuntimeError(
            "mutmut requires a precomputed mutants/mutmut-stats.json artifact"
        ) from exc
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"mutmut stats artifact is not valid JSON: {path}") from exc

    if not isinstance(payload, dict):
        raise RuntimeError(f"mutmut stats artifact must be a JSON object: {path}")
    missing = _REQUIRED_STATS_KEYS - payload.keys()
    if missing:
        raise RuntimeError(
            f"mutmut stats artifact is missing required keys: {sorted(missing)}"
        )
    if not isinstance(payload["tests_by_mangled_function_name"], dict):
        raise RuntimeError(
            "mutmut stats artifact has an invalid mutant-to-test mapping"
        )
    if not isinstance(payload["duration_by_test"], dict):
        raise RuntimeError("mutmut stats artifact has an invalid test-duration mapping")
    if not payload["tests_by_mangled_function_name"]:
        raise RuntimeError("mutmut stats artifact has no mutant-to-test mappings")
    if not payload["duration_by_test"]:
        raise RuntimeError("mutmut stats artifact has no active tests")


def _load_mutmut_cli() -> Any:
    """Load mutmut lazily so local Windows contract tests stay runnable."""

    try:
        from mutmut import __main__ as mutmut_cli
    except SystemExit as exc:  # mutmut exits with a platform hint on Windows
        raise RuntimeError("run the mutmut gate in Linux CI") from exc
    return mutmut_cli


def run_mutmut_from_stats(
    *,
    mutant_names: Sequence[str],
    max_children: int,
    mutmut_cli: Any | None = None,
    reuse_generated_universe: bool = False,
) -> None:
    """Run an exact mutmut shard with reused stats and matching forced-fail scope."""

    if max_children < 1:
        raise ValueError("max_children must be positive")
    _require_precomputed_stats()
    cli = mutmut_cli or _load_mutmut_cli()
    require_mutmut_fork_isolation(cli)

    @contextmanager
    def _reuse_universe() -> Any:
        """Skip only mutmut's duplicate generation after fail-closed validation."""

        if not reuse_generated_universe:
            yield
            return

        validate_universe_manifest(cli)
        originals = {
            name: getattr(cli, name)
            for name in ("copy_src_dir", "copy_also_copy_files", "create_mutants")
        }

        def _reuse_create_mutants(_max_children: int) -> Any:
            return load_reused_generation_stats(cli)

        def _skip_generation_copy() -> None:
            return None

        # ``mutmut._run`` resolves these names on its module, so replacing them
        # for this bounded call avoids a second full source/metadata generation.
        cli.copy_src_dir = _skip_generation_copy
        cli.copy_also_copy_files = _skip_generation_copy
        cli.create_mutants = _reuse_create_mutants
        try:
            yield
        finally:
            for name, original in originals.items():
                setattr(cli, name, original)

    selected_mutants = tuple(mutant_names)
    forced_fail_test: Any = getattr(cli, "run_forced_fail_test", None)
    if mutmut_cli is None and (
        forced_fail_test is None or not hasattr(cli.PytestRunner, "execute_pytest")
    ):
        raise RuntimeError(
            "mutmut no longer offers the hooks of the unmutated-code control"
        )
    control_passed = False
    original_list_all_tests = cli.PytestRunner.list_all_tests
    original_run_forced_fail = cli.PytestRunner.run_forced_fail
    original_run_tests = getattr(cli.PytestRunner, "run_tests", None)
    parent_pid = os.getpid()

    def _prepare_runner_process(runner: Any) -> Path | None:
        """Apply all process-local resources before a pytest invocation."""

        if os.getpid() == parent_pid:
            _configure_process_local_pytest_cache(runner)
            return None
        database_dir = _isolate_mutation_child_database()
        _configure_process_local_pytest_cache(runner)
        return database_dir

    def _reuse_precomputed_test_ids(_runner: Any) -> Any:
        from mutmut.runners.harness import ListAllTestsResult

        _prepare_runner_process(_runner)
        return ListAllTestsResult(ids=set(cli.collected_test_names()))

    def _run_selected_forced_fail(runner: Any) -> Any:
        return runner.run_tests(
            mutant_name=None,
            tests=cli.tests_for_mutant_names(selected_mutants),
        )

    def _run_process_isolated_tests(
        runner: Any, *, mutant_name: str | None, tests: Sequence[str]
    ) -> int:
        database_dir: Path | None = None
        try:
            database_dir = _prepare_runner_process(runner)
            if original_run_tests is None:
                raise RuntimeError("mutmut PytestRunner does not implement run_tests")
            if os.getpid() != parent_pid and hasattr(runner, "execute_pytest"):
                result = _run_judged_tests(
                    original_run_tests, runner, mutant_name=mutant_name, tests=tests
                )
            else:
                result = int(
                    original_run_tests(runner, mutant_name=mutant_name, tests=tests)
                )
        except BaseException as primary:
            if os.getpid() != parent_pid:
                try:
                    _cleanup_mutation_child_resources(database_dir)
                except BaseException as cleanup:
                    raise BaseExceptionGroup(
                        "mutmut test execution and cleanup failed", [primary, cleanup]
                    ) from primary
                if hasattr(runner, "execute_pytest"):
                    # A real worker's exit code is a verdict, and an escaping
                    # exception would exit with the code of a kill.
                    traceback.print_exc()
                    return _UNJUDGED_EXIT_CODE
            raise
        else:
            if os.getpid() != parent_pid:
                _cleanup_mutation_child_resources(database_dir)
            return result

    def _forced_fail_then_control(runner: Any) -> None:
        nonlocal control_passed
        forced_fail_test(runner)
        _require_passing_control(cli, runner, selected_mutants)
        control_passed = True

    if forced_fail_test is not None:
        cli.run_forced_fail_test = _forced_fail_then_control
    cli.PytestRunner.list_all_tests = _reuse_precomputed_test_ids
    cli.PytestRunner.run_forced_fail = _run_selected_forced_fail
    if original_run_tests is not None:
        cli.PytestRunner.run_tests = _run_process_isolated_tests
    try:
        # The dependency-pinned upstream `_run` still owns all mutation
        # phases. The temporary hooks reuse redundant collection and align
        # forced-fail with mutmut's exact clean/mutation test selection.
        with _reuse_universe():
            cli._run(selected_mutants, max_children=max_children)
    finally:
        cli.PytestRunner.list_all_tests = original_list_all_tests
        cli.PytestRunner.run_forced_fail = original_run_forced_fail
        if original_run_tests is not None:
            cli.PytestRunner.run_tests = original_run_tests
        if forced_fail_test is not None:
            cli.run_forced_fail_test = forced_fail_test
    if forced_fail_test is not None and not control_passed:
        raise RuntimeError(
            "mutmut finished without the unmutated-code control; refusing its results"
        )


def main() -> None:
    args = _parse_args()
    # Install before mutmut imports/collects the application so forked test
    # workers inherit the narrow OTel lifecycle guard.
    install_mutation_atfork_guard()
    run_mutmut_from_stats(
        mutant_names=args.mutant_names,
        max_children=args.max_children,
        reuse_generated_universe=args.reuse_generated_universe,
    )


if __name__ == "__main__":
    main()
