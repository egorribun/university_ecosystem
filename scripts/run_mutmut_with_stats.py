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
mutation children. The clean baseline and the forced-fail check run in child
processes: no test runs in the process that forks the mutants, which only
collects the selected tests. Mutants run through ``scripts.mutmut_controlled_runner``: an
unmutated control per test subset, and a kill only for a test that failed.
``--reuse-generated-universe`` additionally validates the
planner's content-addressed source/metadata snapshot and skips only mutmut's
duplicate source-generation phase. ``--confirm-survivors`` is the second pass
over the first pass's survivors under the full map, inside a time box; before
it, ``scripts.mutmut_postgres_pass`` asks the PostgreSQL tests about the
survivors of the modules they cover, out of the same box. Watchdogs,
exact selection, and result persistence remain mutmut's own dependency-pinned
implementation.
"""

from __future__ import annotations

import argparse
import importlib
import json
import os
import shutil
import sys
import tempfile
import time
import traceback
import weakref
from collections.abc import Callable, Mapping, Sequence
from contextlib import contextmanager, suppress
from pathlib import Path
from typing import Any

if not __package__:  # pragma: no cover - direct CI script entry point
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from scripts import mutmut_postgres_pass
from scripts.mutmut_controlled_runner import (
    UNJUDGED_EXIT_CODE,
    ConfirmationSelection,
    ControlledRunner,
    FixtureErrors,
    prepare_confirmation,
    run_judged_tests,
    write_round_records,
)
from scripts.mutmut_universe import (
    get_mutmut_config,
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
_CONFIRMATION_BOX_SECONDS = 2400
_MUTATION_CACHE_DIR_BY_PID: dict[int, Path] = {}
_MUTATION_OWNED_CACHE_DIR_BY_PID: dict[int, tuple[Path, Path]] = {}
_UNFINISHED_CHILD_EXIT_CODE = 70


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


def _rebind_child_database(database_url: str) -> None:
    """Point the environment, the settings and the engine of a worker at one file."""

    from app.core.config import settings

    settings.database_url = database_url
    # The harness authorizes a database reset only while the environment, the
    # settings and the engine name one database. A worker that rebinds only the
    # settings fails every test during setup, which mutmut records as a kill.
    os.environ["DATABASE_URL"] = database_url
    os.environ.pop("DATABASE_URL_FILE", None)
    # A worker database never has a read replica.  Clearing this prevents an
    # inherited replica engine from reintroducing a shared path.
    settings.database_read_replica_url = None


def _isolate_mutation_child_database() -> Path | None:
    """Allocate a fresh harness SQLite file for a forked mutmut worker.

    Returns the owned directory so the caller can remove it before mutmut's
    child uses ``os._exit`` (which does not run atexit handlers).  A worker of
    the PostgreSQL pass gets its own copy of the migrated database instead;
    other explicit databases are intentionally untouched.
    """

    postgres_url = mutmut_postgres_pass.worker_database_url()
    if postgres_url is not None:
        # First, as for SQLite below: the harness sets the test environment, and
        # settings built before it would keep telemetry on in every worker.
        importlib.import_module("tests.conftest")
        _dispose_inherited_database()
        _rebind_child_database(postgres_url)
        return None
    if os.environ.get(_DATABASE_MODE_ENV) != "harness-sqlite":
        return None
    if not os.environ.get(_AUTO_DATABASE_URL_ENV):
        return None

    import tests.conftest as test_bootstrap

    _dispose_inherited_database()
    worker_id = os.environ.get("PYTEST_XDIST_WORKER")
    database_url = test_bootstrap._create_automatic_sqlite_database_url(worker_id)

    _rebind_child_database(database_url)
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
    try:
        mutmut_postgres_pass.drop_worker_database()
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


def _unjudged_worker(error: BaseException) -> int:
    """End a real worker without a verdict.

    Its exit code is the verdict, and an escaping exception would end it with
    the code of a kill.
    """

    with suppress(OSError, ValueError):
        traceback.print_exception(error)
    with suppress(OSError, ValueError):
        sys.stderr.flush()
    return UNJUDGED_EXIT_CODE


def _parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--max-children", type=int, default=2)
    parser.add_argument(
        "--reuse-generated-universe",
        action="store_true",
        help="reuse and validate the planner-created mutmut source universe",
    )
    parser.add_argument(
        "--confirm-survivors",
        type=Path,
        metavar="REPORT",
        help="run the named survivors of the previous pass again, inside a time box",
    )
    parser.add_argument(
        "--box-seconds",
        type=int,
        default=_CONFIRMATION_BOX_SECONDS,
        help="time box of --confirm-survivors",
    )
    parser.add_argument("mutant_names", nargs="*")
    args = parser.parse_args()
    if args.max_children < 1:
        parser.error("--max-children must be positive")
    if args.box_seconds < 1:
        parser.error("--box-seconds must be positive")
    if args.confirm_survivors is not None and (
        args.reuse_generated_universe or not args.mutant_names
    ):
        parser.error("--confirm-survivors needs survivor names and no reused universe")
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


def _run_tests_in_child(run_tests: Callable[[], int]) -> int:
    """Return the pytest exit code of a test run that happens in a child.

    mutmut runs the clean tests and the forced-fail check in the process that
    then forks every mutant. Tests run there leave their threads and logging
    handlers to all of them, and a fork beside busy gRPC threads can abort in
    the child.
    """

    from mutmut.core import MutmutProgrammaticFailException

    for stream in (sys.stdout, sys.stderr):
        with suppress(OSError, ValueError):
            stream.flush()
    pid = os.fork()
    if pid == 0:
        code = _UNFINISHED_CHILD_EXIT_CODE
        try:
            # mutmut captures the parent's output in memory, which the child
            # cannot reach: write to the log itself.
            sys.stdout, sys.stderr = sys.__stdout__, sys.__stderr__
            code = run_tests()
        except MutmutProgrammaticFailException:
            # A mutated function ran while pytest imported it: the forced failure.
            code = 1
        except BaseException:
            traceback.print_exc()
        finally:
            # ``os._exit`` drops buffered output.
            for stream in (sys.stdout, sys.stderr):
                with suppress(OSError, ValueError):
                    stream.flush()
            os._exit(code)
    code = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
    if code < 0 or code == _UNFINISHED_CHILD_EXIT_CODE:
        raise RuntimeError(f"the tests in a child did not finish (exit code {code})")
    return code


def _import_selected_tests(runner: Any, tests: Sequence[str]) -> None:
    """Import the selected tests once, so that every mutant inherits them.

    A mutant that breaks an import is then still judged by the tests that call
    the function, not by a session that cannot start. What an import configures
    reaches every mutant too, so nothing may capture here: a log handler bound to
    a capture stream fails in the children once that stream is closed.
    """

    from mutmut.mutation.trampoline import set_mutant_under_test
    from mutmut.utils.file_utils import change_cwd

    set_mutant_under_test("")
    captured = sys.stdout, sys.stderr
    # mutmut captures the parent's output too.
    sys.stdout, sys.stderr = sys.__stdout__, sys.__stderr__
    try:
        # Like ``PytestRunner.run_tests``: the test ids are those of the copy.
        with change_cwd("mutants"):
            exit_code = runner.execute_pytest(
                [
                    *runner._pytest_args_regular_run(tests),
                    "--collect-only",
                    "--capture=no",
                ]
            )
    finally:
        sys.stdout, sys.stderr = captured
    if exit_code != 0:
        raise RuntimeError(f"cannot collect the selected tests (exit code {exit_code})")


def run_mutmut_from_stats(
    *,
    mutant_names: Sequence[str],
    max_children: int,
    mutmut_cli: Any | None = None,
    reuse_generated_universe: bool = False,
    confirmation_report: Path | None = None,
    box_seconds: int = _CONFIRMATION_BOX_SECONDS,
    confirm_kills: bool = False,
) -> None:
    """Run an exact mutmut shard with reused stats and matching forced-fail scope.

    With ``confirmation_report`` the names are survivors of the previous pass:
    their verdicts are reset, and only those the time box can hold are run.
    """

    deadline = None if confirmation_report is None else time.monotonic() + box_seconds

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

    confirm_pg_kills = confirm_kills or bool(
        os.environ.get(mutmut_postgres_pass.TEMPLATE_ENV)
    )
    selected_mutants = tuple(mutant_names)
    selections: list[ConfirmationSelection] = []
    pg_unrun = (
        {}
        if confirmation_report is None
        else mutmut_postgres_pass.load_unrun(confirmation_report)
    )
    get_runner: Any = getattr(cli, "get_mutant_runner", None)
    if mutmut_cli is None and (
        get_runner is None or not hasattr(cli.PytestRunner, "execute_pytest")
    ):
        raise RuntimeError(
            "mutmut no longer offers the hooks of the unmutated-code control"
        )
    pools: list[ControlledRunner] = []
    verdict_directories: list[tempfile.TemporaryDirectory[str]] = []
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

    def _runs_in_a_child(runner: Any) -> bool:
        # Lightweight fakes of contract tests run no pytest and need no child.
        return hasattr(runner, "execute_pytest") and hasattr(os, "fork")

    def _run_selected_forced_fail(runner: Any) -> Any:
        tests = cli.tests_for_mutant_names(selected_mutants)
        exit_code = runner.run_tests(mutant_name=None, tests=tests)
        if not _runs_in_a_child(runner):
            return exit_code
        # Only a failed test or the programmatic failure proves the check; an
        # interrupted, broken or empty session does not.
        if exit_code not in (0, 1):
            raise RuntimeError(f"the forced-fail check broke (exit code {exit_code})")
        # The clean tests and this check ran in children. Import once here.
        _import_selected_tests(runner, tests)
        return exit_code

    def _run_process_isolated_tests(
        runner: Any, *, mutant_name: str | None, tests: Sequence[str]
    ) -> int:
        if original_run_tests is None:
            raise RuntimeError("mutmut PytestRunner does not implement run_tests")
        if os.getpid() == parent_pid and _runs_in_a_child(runner):

            def run_tests() -> int:
                database_dir: Path | None = None
                try:
                    database_dir = _prepare_runner_process(runner)
                    return int(
                        original_run_tests(runner, mutant_name=mutant_name, tests=tests)
                    )
                finally:
                    # The forced-fail check leaves the mutant at "fail", and the
                    # cleanup imports the application: without this it raises and
                    # the child counts as unfinished.
                    from mutmut.mutation.trampoline import set_mutant_under_test

                    set_mutant_under_test("")
                    _cleanup_mutation_child_resources(database_dir)

            exit_code = _run_tests_in_child(run_tests)
            _prepare_runner_process(runner)
            return exit_code
        database_dir: Path | None = None
        try:
            database_dir = _prepare_runner_process(runner)
            if os.getpid() != parent_pid and hasattr(runner, "execute_pytest"):
                result = run_judged_tests(
                    original_run_tests,
                    runner,
                    mutant_name=mutant_name,
                    tests=tests,
                    # The pool exists before the first worker is forked.
                    fixture_errors=pools[-1].fixture_errors if pools else None,
                    call_failures=pools[-1].call_failures if pools else None,
                    confirm_kills=confirm_pg_kills,
                )
            else:
                result = int(
                    original_run_tests(runner, mutant_name=mutant_name, tests=tests)
                )
        except BaseException as primary:
            if os.getpid() != parent_pid:
                if confirm_pg_kills and pools and mutant_name:
                    pools[-1].fixture_errors.discard(mutant_name)
                    pools[-1].call_failures.discard(mutant_name)
                try:
                    _cleanup_mutation_child_resources(database_dir)
                except BaseException as cleanup:
                    group = BaseExceptionGroup(
                        "mutmut test execution and cleanup failed", [primary, cleanup]
                    )
                    if hasattr(runner, "execute_pytest"):
                        return _unjudged_worker(group)
                    raise group from primary
                if hasattr(runner, "execute_pytest"):
                    return _unjudged_worker(primary)
            raise
        else:
            if os.getpid() != parent_pid:
                try:
                    _cleanup_mutation_child_resources(database_dir)
                except BaseException as cleanup:
                    if confirm_pg_kills and pools and mutant_name:
                        pools[-1].fixture_errors.discard(mutant_name)
                        pools[-1].call_failures.discard(mutant_name)
                    if not hasattr(runner, "execute_pytest"):
                        raise
                    return _unjudged_worker(cleanup)
            return result

    def _controlled_runner(max_workers: int) -> ControlledRunner:
        directory = tempfile.TemporaryDirectory(prefix="mutmut-verdicts-")
        verdict_directories.append(directory)
        on_round: Any = None
        if confirmation_report is not None:
            report_file = confirmation_report

            def _record_rounds(
                rounds: Mapping[str, Mapping[str, float | int]],
            ) -> None:
                write_round_records(
                    report_file,
                    mutmut_postgres_pass.apply_unrun(rounds, pg_unrun),
                )

            on_round = _record_rounds
        extra_options: dict[str, Any] = (
            {"late_worker_seconds": 0.0} if confirm_pg_kills else {}
        )
        pool = ControlledRunner(
            get_runner(max_workers),
            fixture_errors=FixtureErrors(Path(directory.name)),
            allowance_seconds=get_mutmut_config(cli).timeout_constant,
            wall_multiplier=get_mutmut_config(cli).timeout_multiplier,
            deadline=deadline,
            selection=selections[-1] if selections else None,
            on_round=on_round,
            confirm_kills=confirm_pg_kills,
            **extra_options,
        )
        pools.append(pool)
        return pool

    if get_runner is not None:
        cli.get_mutant_runner = _controlled_runner
    cli.PytestRunner.list_all_tests = _reuse_precomputed_test_ids
    cli.PytestRunner.run_forced_fail = _run_selected_forced_fail
    if original_run_tests is not None:
        cli.PytestRunner.run_tests = _run_process_isolated_tests
    try:
        # The dependency-pinned upstream `_run` still owns all mutation
        # phases. The temporary hooks reuse redundant collection and align
        # forced-fail with mutmut's exact clean/mutation test selection.
        with _reuse_universe():
            if confirmation_report is not None:
                stats = json.loads(_STATS_PATH.read_text(encoding="utf-8"))
                selections.append(ConfirmationSelection(stats))
                selected_mutants = tuple(
                    prepare_confirmation(
                        cli,
                        selected_mutants,
                        stats=stats,
                        selection=selections[-1],
                        box_seconds=box_seconds,
                        allowance_seconds=get_mutmut_config(cli).timeout_constant,
                        report_path=confirmation_report,
                    )
                )
                if not selected_mutants:
                    return
            cli._run(selected_mutants, max_children=max_children)
    finally:
        cli.PytestRunner.list_all_tests = original_list_all_tests
        cli.PytestRunner.run_forced_fail = original_run_forced_fail
        if original_run_tests is not None:
            cli.PytestRunner.run_tests = original_run_tests
        if get_runner is not None:
            cli.get_mutant_runner = get_runner
        for directory in verdict_directories:
            directory.cleanup()
    if get_runner is not None and not pools:
        raise RuntimeError(
            "mutmut finished without the controlled worker pool; refusing its results"
        )
    for pool in pools:
        print(
            f"    {pool.control_runs} unmutated-code controls passed; "
            f"{len(pool.not_started)} mutants not started inside the box; "
            f"{len(pool.cut_maps)} survivors with a cut map"
        )


def _ask_postgres_tests(args: argparse.Namespace) -> tuple[Sequence[str], int]:
    """Return the survivors and the rest of the box after the PostgreSQL pass."""

    mutmut_postgres_pass.clear_pass_report(args.confirm_survivors)
    if not mutmut_postgres_pass.candidates(args.mutant_names):
        mutmut_postgres_pass.report_no_candidates()
        return args.mutant_names, args.box_seconds
    started = time.monotonic()

    def confirm(mutant_names: list[str], seconds: int, report_path: Path) -> None:
        run_mutmut_from_stats(
            mutant_names=mutant_names,
            max_children=args.max_children,
            confirmation_report=report_path,
            box_seconds=seconds,
            confirm_kills=True,
        )

    survivors = mutmut_postgres_pass.run_postgres_pass(
        args.mutant_names,
        cli=_load_mutmut_cli(),
        confirm=confirm,
        box_seconds=args.box_seconds,
        report_path=args.confirm_survivors,
    )
    return survivors, max(1, args.box_seconds - int(time.monotonic() - started))


def main() -> None:
    args = _parse_args()
    # Install before mutmut imports/collects the application so forked test
    # workers inherit the narrow OTel lifecycle guard.
    install_mutation_atfork_guard()
    mutant_names, box_seconds = args.mutant_names, args.box_seconds
    if args.confirm_survivors is not None:
        mutant_names, box_seconds = _ask_postgres_tests(args)
    run_mutmut_from_stats(
        mutant_names=mutant_names,
        max_children=args.max_children,
        reuse_generated_universe=args.reuse_generated_universe,
        confirmation_report=args.confirm_survivors,
        box_seconds=box_seconds,
    )


if __name__ == "__main__":
    main()
