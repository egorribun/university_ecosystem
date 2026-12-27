from __future__ import annotations

import gc
import importlib
import json
import multiprocessing
import os
import signal
import subprocess
import sys
import weakref
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

import scripts.run_mutmut_with_stats as run_module
from scripts.mutmut_controlled_runner import UNJUDGED_EXIT_CODE, ControlFailed
from scripts.mutmut_stats_shard import _stats_selection_args
from scripts.run_mutmut_with_stats import run_mutmut_from_stats

PROJECT_ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture(autouse=True)
def _empty_cache_registry(monkeypatch) -> None:
    """The runner keeps one pytest cache folder per process id for good.

    A test that asks for one would otherwise get the folder of an earlier test.
    """
    monkeypatch.setattr(run_module, "_MUTATION_CACHE_DIR_BY_PID", {})
    monkeypatch.setattr(run_module, "_MUTATION_OWNED_CACHE_DIR_BY_PID", {})


@pytest.mark.parametrize("isolation", ["forkserver", "unknown", None])
def test_execution_rejects_unsupported_isolation_before_hooks(
    tmp_path, monkeypatch, isolation
) -> None:
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(run_module, "_require_precomputed_stats", lambda: None)
    config = SimpleNamespace(process_isolation=isolation)
    cli = SimpleNamespace(config=lambda: config)
    with pytest.raises(RuntimeError, match="requires fork process isolation"):
        run_mutmut_from_stats(
            mutant_names=("module.fn_mutmut_1",), max_children=1, mutmut_cli=cli
        )
    assert config.process_isolation is isolation
    assert list(tmp_path.iterdir()) == []


def test_mutation_worker_atfork_guard_skips_dead_otel_weakmethod(
    monkeypatch,
) -> None:
    """A dead OTel weak callback must not raise from a mutation fork."""

    registered: list[dict[str, object]] = []
    monkeypatch.setattr(
        run_module.os,
        "register_at_fork",
        lambda **kwargs: registered.append(kwargs),
        raising=False,
    )
    monkeypatch.setattr(run_module, "_ATFORK_GUARD_INSTALLED", False)
    monkeypatch.setattr(run_module, "_ATFORK_ORIGINAL", None)

    run_module.install_mutation_atfork_guard()

    class Target:
        def callback(self) -> str:
            return "alive"

    target = Target()
    weak_method = weakref.WeakMethod(target.callback)
    callback = lambda: weak_method()()  # noqa: E731 - mirrors the OTel callback
    run_module.os.register_at_fork(after_in_child=callback)

    guarded = registered[0]["after_in_child"]
    assert callable(guarded)
    assert guarded() == "alive"

    del target
    gc.collect()
    assert guarded() is None

    run_module.restore_mutation_atfork_guard()


def test_mutation_worker_atfork_guard_preserves_unrelated_callbacks() -> None:
    """Callbacks without weak targets and their failures remain untouched."""

    called: list[str] = []

    def callback() -> str:
        called.append("called")
        return "result"

    guarded = run_module._guard_atfork_callback(callback)
    assert guarded is callback
    assert guarded() == "result"
    assert called == ["called"]

    def failing_callback() -> None:
        raise TypeError("unrelated callback failure")

    guarded_failure = run_module._guard_atfork_callback(failing_callback)
    with pytest.raises(TypeError, match="unrelated callback failure"):
        guarded_failure()


def test_mutation_worker_atfork_guard_omits_unset_callbacks(monkeypatch) -> None:
    """Python 3.14's native API requires absent callbacks to be omitted."""

    registered: list[dict[str, object]] = []

    def strict_register(**kwargs: object) -> None:
        if any(value is None for value in kwargs.values()):
            raise TypeError("callbacks must be callable when supplied")
        registered.append(kwargs)

    monkeypatch.setattr(
        run_module.os, "register_at_fork", strict_register, raising=False
    )
    monkeypatch.setattr(run_module, "_ATFORK_GUARD_INSTALLED", False)
    monkeypatch.setattr(run_module, "_ATFORK_ORIGINAL", None)

    run_module.install_mutation_atfork_guard()
    try:
        run_module.os.register_at_fork()
        assert registered == [{}]

        def before() -> None:
            return None

        def after_in_parent() -> None:
            return None

        run_module.os.register_at_fork(before=before, after_in_parent=after_in_parent)
        assert registered[1] == {"before": before, "after_in_parent": after_in_parent}
    finally:
        run_module.restore_mutation_atfork_guard()


def test_mutation_worker_installs_atfork_guard_before_running_mutmut(
    monkeypatch,
) -> None:
    """The guard must be active before mutmut can import/collect the app."""

    events: list[str] = []
    monkeypatch.setattr(
        run_module,
        "_parse_args",
        lambda: SimpleNamespace(
            mutant_names=("app.fn__mutmut_1",),
            max_children=2,
            reuse_generated_universe=True,
            confirm_survivors=None,
            box_seconds=1500,
        ),
    )
    monkeypatch.setattr(
        run_module,
        "install_mutation_atfork_guard",
        lambda: events.append("guard"),
    )
    monkeypatch.setattr(
        run_module,
        "run_mutmut_from_stats",
        lambda **_: events.append("run"),
    )

    run_module.main()

    assert events == ["guard", "run"]


def test_confirmation_box_defaults_to_forty_minutes(monkeypatch) -> None:
    monkeypatch.setattr(sys, "argv", ["run_mutmut_with_stats.py", "app.fn__mutmut_1"])

    assert run_module._parse_args().box_seconds == 2400


def test_mutation_worker_guard_covers_finite_otel_reader(monkeypatch) -> None:
    """Exercise the real SDK callback shape, not only a synthetic weak method."""

    from opentelemetry.sdk.metrics import MeterProvider
    from opentelemetry.sdk.metrics.export import (
        ConsoleMetricExporter,
        PeriodicExportingMetricReader,
    )

    registered: list[dict[str, object]] = []
    monkeypatch.setattr(
        run_module.os,
        "register_at_fork",
        lambda **kwargs: registered.append(kwargs),
        raising=False,
    )
    monkeypatch.setattr(run_module, "_ATFORK_GUARD_INSTALLED", False)
    monkeypatch.setattr(run_module, "_ATFORK_ORIGINAL", None)

    run_module.install_mutation_atfork_guard()
    reader = PeriodicExportingMetricReader(
        ConsoleMetricExporter(), export_interval_millis=60_000
    )
    provider = MeterProvider(metric_readers=[reader])
    try:
        provider.shutdown()
        assert registered
        callback = registered[0]["after_in_child"]
        assert callable(callback)
        del reader, provider
        gc.collect()
        assert callback() is None
    finally:
        run_module.restore_mutation_atfork_guard()


def test_mutation_worker_assigns_process_local_pytest_cache(
    tmp_path, monkeypatch
) -> None:
    """Forked mutmut workers must not share ``mutants/.pytest_cache``."""

    cache_root = tmp_path / "automatic-db"
    cache_root.mkdir()
    monkeypatch.setenv(run_module._AUTO_DATABASE_DIR_ENV, str(cache_root))
    runner = SimpleNamespace(
        _pytest_add_cli_args=["--timeout=120", "--cache-dir", "shared-cache"]
    )

    cache_dir = run_module._configure_process_local_pytest_cache(runner)

    assert cache_dir == (cache_root / f"mutmut-cache-{os.getpid()}").resolve()
    assert cache_dir.is_dir()
    assert runner._pytest_add_cli_args == [
        "--timeout=120",
        "-o",
        f"cache_dir={cache_dir}",
    ]


def test_mutation_worker_cache_override_is_accepted_by_pytest(
    tmp_path, monkeypatch
) -> None:
    """The isolation override must be valid pytest CLI syntax."""

    cache_root = tmp_path / "automatic-db"
    cache_root.mkdir()
    monkeypatch.setenv(run_module._AUTO_DATABASE_DIR_ENV, str(cache_root))
    runner = SimpleNamespace(_pytest_add_cli_args=[])

    cache_dir = run_module._configure_process_local_pytest_cache(runner)

    assert cache_dir is not None
    result = subprocess.run(  # noqa: S603 - fixed interpreter and test node id
        [
            sys.executable,
            "-m",
            "pytest",
            "--collect-only",
            "-q",
            "-o",
            f"cache_dir={cache_dir}",
            "tests/test_run_mutmut_with_stats.py::test_mutation_worker_cache_override_is_accepted_by_pytest",
        ],
        cwd=PROJECT_ROOT,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )

    assert result.returncode == 0, result.stdout + result.stderr


def test_mutation_worker_replaces_stale_cache_overrides(tmp_path, monkeypatch) -> None:
    """Repeated parent/child setup must leave one private cache override."""

    cache_root = tmp_path / "automatic-db"
    cache_root.mkdir()
    monkeypatch.setenv(run_module._AUTO_DATABASE_DIR_ENV, str(cache_root))
    runner = SimpleNamespace(
        _pytest_add_cli_args=[
            "-o",
            "cache_dir=shared-cache",
            "-o",
            "console_output_style=classic",
            "--override-ini",
            "cache_dir=split-legacy-cache",
            "--cache-dir=/tmp/inline-legacy-cache",
            "--override-ini=cache_dir=legacy-cache",
        ]
    )

    cache_dir = run_module._configure_process_local_pytest_cache(runner)

    assert cache_dir is not None
    assert runner._pytest_add_cli_args == [
        "-o",
        "console_output_style=classic",
        "-o",
        f"cache_dir={cache_dir}",
    ]


def test_mutation_worker_database_isolation_preserves_explicit_database(
    monkeypatch,
) -> None:
    """The mutation-only rebind must never rewrite an explicit database."""

    explicit_url = "sqlite+aiosqlite:///./explicit.db"
    monkeypatch.setenv(run_module._DATABASE_MODE_ENV, "explicit")
    monkeypatch.setenv(run_module._AUTO_DATABASE_URL_ENV, explicit_url)

    assert run_module._isolate_mutation_child_database() is None


def test_mutation_worker_rebinds_and_cleans_owned_sqlite_in_fresh_process() -> None:
    """A worker gets a new owned file and leaves no fork-only artifacts."""

    environment = os.environ.copy()
    for variable in (
        "DATABASE_URL",
        run_module._AUTO_DATABASE_URL_ENV,
        run_module._AUTO_DATABASE_DIR_ENV,
        run_module._DATABASE_MODE_ENV,
        "UNIVERSITY_ECOSYSTEM_PYTEST_EXTERNAL_DATABASE_URL",
    ):
        environment.pop(variable, None)
    command = (
        "import os; import tests.conftest; "
        "old=os.environ['UNIVERSITY_ECOSYSTEM_PYTEST_AUTO_DATABASE_URL']; "
        "import scripts.run_mutmut_with_stats as runner; "
        "new_dir=runner._isolate_mutation_child_database(); "
        "assert new_dir is not None; "
        "assert os.environ['UNIVERSITY_ECOSYSTEM_PYTEST_AUTO_DATABASE_URL'] != old; "
        "runner._cleanup_mutation_child_database(new_dir); "
        "assert not new_dir.exists()"
    )
    process = subprocess.run(  # noqa: S603 - fixed interpreter and inline probe
        [sys.executable, "-c", command],
        cwd=PROJECT_ROOT,
        env=environment,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )

    assert process.returncode == 0, process.stdout + process.stderr


class _FakeListAllTestsResult:
    def __init__(self, *, ids: set[str]) -> None:
        self.ids = ids


class _FakePytestRunner:
    def list_all_tests(self) -> str:
        return "unexpected pytest collection"

    def run_forced_fail(self) -> int:
        return 1


def test_single_full_stats_shard_preserves_the_normal_mutmut_config_fingerprint() -> (
    None
):
    """The full gate must load its stats instead of invalidating them immediately."""

    assert _stats_selection_args(shard_id=0, num_shards=1) == ()
    assert _stats_selection_args(shard_id=2, num_shards=4) == (
        "--shard-id=2",
        "--num-shards=4",
    )


def _write_complete_stats(tmp_path) -> None:
    (tmp_path / "mutants").mkdir()
    (tmp_path / "mutants/mutmut-stats.json").write_text(
        json.dumps(
            {
                "tests_by_mangled_function_name": {
                    "app.fn": ["tests/test_fn.py::test_fn"]
                },
                "duration_by_test": {"tests/test_fn.py::test_fn": 0.1},
                "stats_time": 0.1,
            }
        ),
        encoding="utf-8",
    )


@pytest.mark.parametrize("sentinel_valid", [True, False], ids=["valid", "invalid-utf8"])
@pytest.mark.parametrize("in_child", [False, True])
@pytest.mark.parametrize("cleanup_fails", [False, True])
@pytest.mark.parametrize("fails", [False, True])
@pytest.mark.parametrize("allocates", [False, True])
def test_runner_cleans_late_child_database_and_fallback_cache(
    tmp_path, monkeypatch, fails, allocates, cleanup_fails, in_child, sentinel_valid
) -> None:
    """Late bootstrap allocations must be gone before a child uses os._exit."""
    _write_complete_stats(tmp_path)
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv(run_module._AUTO_DATABASE_URL_ENV, raising=False)
    monkeypatch.delenv(run_module._AUTO_DATABASE_DIR_ENV, raising=False)
    monkeypatch.delenv(run_module._DATABASE_MODE_ENV, raising=False)
    monkeypatch.delitem(sys.modules, "tests.conftest", raising=False)
    cache_root = tmp_path / "cache-root"
    cache_root.mkdir()
    monkeypatch.setattr(run_module.tempfile, "tempdir", str(cache_root))
    database_root = tmp_path / "owned-root"
    database_root.mkdir()
    parent_pid = os.getpid()
    child_pid = parent_pid + 10000 if in_child else parent_pid
    database_dir = database_root / f"pytest-{child_pid}-late"
    failure = RuntimeError("original test failure")
    cleanup_failure = OSError("fixture cleanup denied")
    original_rmtree = run_module.shutil.rmtree

    def cleanup(path):
        if cleanup_fails:
            raise cleanup_failure
        return original_rmtree(path)

    monkeypatch.setattr(run_module.shutil, "rmtree", cleanup)
    disposed = []
    monkeypatch.setattr(
        run_module, "_dispose_inherited_database", lambda: disposed.append(True)
    )

    class Runner:
        def __init__(self):
            self._pytest_add_cli_args = []

        def list_all_tests(self):
            return None

        def run_forced_fail(self):
            return 1

        def run_tests(self, *, mutant_name, tests):
            if not allocates:
                if fails:
                    raise failure
                return 1
            database_dir.mkdir()
            (database_dir / ".pytest-owned").write_text(
                f"university-ecosystem-pytest:{child_pid}:{database_dir.name}\n",
                encoding="utf-8",
            )
            if not sentinel_valid:
                (database_dir / ".pytest-owned").write_bytes(b"\xff")
            (database_dir / "test.db").write_bytes(b"actual owned fixture bytes")
            monkeypatch.setitem(
                sys.modules,
                "tests.conftest",
                SimpleNamespace(_AUTO_DATABASE_ROOT=database_root),
            )
            monkeypatch.setenv(run_module._DATABASE_MODE_ENV, "harness-sqlite")
            monkeypatch.setenv(
                run_module._AUTO_DATABASE_URL_ENV,
                f"sqlite+aiosqlite:///{database_dir}/test.db",
            )
            monkeypatch.setenv(run_module._AUTO_DATABASE_DIR_ENV, str(database_dir))
            if fails:
                raise failure
            return 1

    def execute(names, max_children):
        with monkeypatch.context() as child:
            child.setattr(run_module.os, "getpid", lambda: child_pid)
            Runner().run_tests(mutant_name=names[0], tests=())

    cli = SimpleNamespace(
        config=lambda: SimpleNamespace(process_isolation="fork"),
        PytestRunner=Runner,
        _run=execute,
    )
    if not in_child:
        if fails:
            with pytest.raises(RuntimeError) as raised:
                run_mutmut_from_stats(
                    mutant_names=("app.fn__mutmut_1",), max_children=1, mutmut_cli=cli
                )
            assert raised.value is failure
        else:
            run_mutmut_from_stats(
                mutant_names=("app.fn__mutmut_1",), max_children=1, mutmut_cli=cli
            )
        assert database_dir.exists() is allocates
        assert len(list(cache_root.iterdir())) == 1
        assert disposed == []
        return
    if cleanup_fails:
        with pytest.raises(BaseExceptionGroup) as raised:
            run_mutmut_from_stats(
                mutant_names=("app.fn__mutmut_1",), max_children=1, mutmut_cli=cli
            )
        if fails:
            assert raised.value.exceptions[0] is failure
            assert raised.value.__cause__ is failure
            cleanup_group = raised.value.exceptions[1]
        else:
            cleanup_group = raised.value
        assert isinstance(cleanup_group, BaseExceptionGroup)
        assert all(error is cleanup_failure for error in cleanup_group.exceptions)
        assert len(cleanup_group.exceptions) == (
            2 if allocates and sentinel_valid else 1
        )
        assert database_dir.exists() is allocates
        assert len(list(cache_root.iterdir())) == 1
        return
    if fails:
        with pytest.raises(RuntimeError) as raised:
            run_mutmut_from_stats(
                mutant_names=("app.fn__mutmut_1",), max_children=1, mutmut_cli=cli
            )
        assert raised.value is failure
    else:
        run_mutmut_from_stats(
            mutant_names=("app.fn__mutmut_1",), max_children=1, mutmut_cli=cli
        )
    assert database_dir.exists() is (allocates and not sentinel_valid)
    assert list(cache_root.iterdir()) == []
    assert disposed == ([True] if allocates and sentinel_valid else [])


@pytest.mark.parametrize(
    "ownership",
    [
        "parent",
        "foreign-root",
        "wrong-sentinel",
        "unloaded",
        "directory-symlink",
        "sentinel-symlink",
        "root-symlink",
    ],
)
def test_cleanup_does_not_delete_unowned_or_import_bootstrap(
    tmp_path, monkeypatch, ownership
) -> None:
    root = tmp_path / "owned-root"
    root.mkdir()
    pid = os.getpid() - 1 if ownership == "parent" else os.getpid()
    directory = root / f"pytest-{pid}-fixture"
    directory.mkdir()
    sentinel = directory / ".pytest-owned"
    sentinel.write_text(
        "foreign owner"
        if ownership == "wrong-sentinel"
        else f"university-ecosystem-pytest:{pid}:{directory.name}\n",
        encoding="utf-8",
    )
    original_is_symlink = Path.is_symlink
    rejected_path = {
        "directory-symlink": directory,
        "sentinel-symlink": sentinel,
        "root-symlink": root,
    }.get(ownership)
    if rejected_path is not None:
        monkeypatch.setattr(
            Path,
            "is_symlink",
            lambda path: path == rejected_path or original_is_symlink(path),
        )
    if ownership == "unloaded":
        monkeypatch.delitem(sys.modules, "tests.conftest", raising=False)
    else:
        monkeypatch.setitem(
            sys.modules,
            "tests.conftest",
            SimpleNamespace(
                _AUTO_DATABASE_ROOT=tmp_path if ownership == "foreign-root" else root,
            ),
        )
    run_module._cleanup_mutation_child_database(directory)
    assert directory.is_dir()
    assert sentinel.is_file()
    if ownership == "unloaded":
        assert "tests.conftest" not in sys.modules


def test_run_mutmut_from_stats_skips_the_second_in_process_pytest_collection(
    tmp_path, monkeypatch
) -> None:
    """The clean baseline must be the first pytest invocation in this process."""

    _write_complete_stats(tmp_path)
    monkeypatch.chdir(tmp_path)
    original_list_all_tests = _FakePytestRunner.list_all_tests
    original_run_forced_fail = _FakePytestRunner.run_forced_fail
    observed: dict[str, object] = {}

    def _run(mutant_names: tuple[str, ...], max_children: int) -> None:
        observed["mutant_names"] = mutant_names
        observed["max_children"] = max_children
        observed["stats_ids"] = _FakePytestRunner().list_all_tests().ids

    fake_cli = SimpleNamespace(
        PytestRunner=_FakePytestRunner,
        collected_test_names=lambda: {"tests/test_fn.py::test_fn"},
        _run=_run,
    )

    run_mutmut_from_stats(
        mutant_names=("app.fn__mutmut_1",), max_children=2, mutmut_cli=fake_cli
    )

    assert observed == {
        "mutant_names": ("app.fn__mutmut_1",),
        "max_children": 2,
        "stats_ids": {"tests/test_fn.py::test_fn"},
    }
    assert _FakePytestRunner.list_all_tests is original_list_all_tests
    assert _FakePytestRunner.run_forced_fail is original_run_forced_fail


def test_run_mutmut_from_stats_scopes_forced_fail_to_selected_mutant_tests(
    tmp_path, monkeypatch
) -> None:
    """Forced-fail must validate the same exact test union as the shard."""

    _write_complete_stats(tmp_path)
    monkeypatch.chdir(tmp_path)
    observed: dict[str, object] = {}

    class _Runner:
        def list_all_tests(self) -> str:
            return "unexpected pytest collection"

        def run_tests(self, *, mutant_name: str | None, tests: object) -> int:
            observed["forced_fail_tests"] = set(tests)
            observed["forced_fail_mutant_name"] = mutant_name
            return 1

        def run_forced_fail(self) -> int:
            return self.run_tests(mutant_name=None, tests=())

    original_run_forced_fail = _Runner.run_forced_fail

    def _run(mutant_names: tuple[str, ...], max_children: int) -> None:
        observed["mutant_names"] = mutant_names
        observed["max_children"] = max_children
        _Runner().run_forced_fail()

    def tests_for_mutant_names(names: tuple[str, ...]) -> set[str]:
        observed["tests_for_mutant_names_argument"] = names
        return {
            "tests/test_alpha.py::test_alpha",
            "tests/test_beta.py::test_beta",
        }

    fake_cli = SimpleNamespace(
        PytestRunner=_Runner,
        ListAllTestsResult=_FakeListAllTestsResult,
        collected_test_names=lambda: {"tests/test_fn.py::test_fn"},
        tests_for_mutant_names=tests_for_mutant_names,
        _run=_run,
    )

    run_mutmut_from_stats(
        mutant_names=("app.alpha__mutmut_1", "app.beta__mutmut_2"),
        max_children=2,
        mutmut_cli=fake_cli,
    )

    assert observed == {
        "mutant_names": ("app.alpha__mutmut_1", "app.beta__mutmut_2"),
        "max_children": 2,
        "tests_for_mutant_names_argument": (
            "app.alpha__mutmut_1",
            "app.beta__mutmut_2",
        ),
        "forced_fail_tests": {
            "tests/test_alpha.py::test_alpha",
            "tests/test_beta.py::test_beta",
        },
        "forced_fail_mutant_name": None,
    }
    assert _Runner.run_forced_fail is original_run_forced_fail


def test_run_mutmut_from_stats_preserves_mutmuts_falsy_empty_selection(
    tmp_path, monkeypatch
) -> None:
    """An empty exact selection remains mutmut's configured full-universe case."""

    _write_complete_stats(tmp_path)
    monkeypatch.chdir(tmp_path)
    observed: dict[str, object] = {}

    class _Runner:
        def list_all_tests(self) -> str:
            return "unexpected pytest collection"

        def run_tests(self, *, mutant_name: str | None, tests: object) -> int:
            observed["forced_fail_tests"] = tests
            observed["forced_fail_mutant_name"] = mutant_name
            return 1

        def run_forced_fail(self) -> int:
            return self.run_tests(mutant_name=None, tests=("unexpected",))

    def tests_for_mutant_names(names: tuple[str, ...]) -> tuple[()]:
        observed["tests_for_mutant_names_argument"] = names
        return ()

    def _run(mutant_names: tuple[str, ...], max_children: int) -> None:
        observed["mutant_names"] = mutant_names
        observed["max_children"] = max_children
        _Runner().run_forced_fail()

    fake_cli = SimpleNamespace(
        PytestRunner=_Runner,
        ListAllTestsResult=_FakeListAllTestsResult,
        collected_test_names=lambda: {"tests/test_fn.py::test_fn"},
        tests_for_mutant_names=tests_for_mutant_names,
        _run=_run,
    )

    run_mutmut_from_stats(mutant_names=(), max_children=2, mutmut_cli=fake_cli)

    assert observed == {
        "mutant_names": (),
        "max_children": 2,
        "tests_for_mutant_names_argument": (),
        "forced_fail_tests": (),
        "forced_fail_mutant_name": None,
    }


def test_run_mutmut_from_stats_rejects_a_missing_stats_artifact(
    tmp_path, monkeypatch
) -> None:
    monkeypatch.chdir(tmp_path)

    with pytest.raises(RuntimeError, match=r"mutants/mutmut-stats\.json"):
        run_mutmut_from_stats(
            mutant_names=(), max_children=2, mutmut_cli=SimpleNamespace()
        )


def test_run_mutmut_from_stats_reuses_validated_universe_and_restores_hooks_on_error(
    tmp_path, monkeypatch
) -> None:
    """Reuse must bypass generation, load hashes, and restore every hook on failure."""

    _write_complete_stats(tmp_path)
    monkeypatch.chdir(tmp_path)
    observed: dict[str, object] = {}
    loaded_stats = object()

    def validate(cli: object) -> None:
        observed["validated_cli"] = cli

    def load_stats(cli: object) -> object:
        observed["loaded_cli"] = cli
        return loaded_stats

    monkeypatch.setattr(run_module, "validate_universe_manifest", validate)
    monkeypatch.setattr(run_module, "load_reused_generation_stats", load_stats)

    class _Runner:
        def list_all_tests(self) -> str:
            return "unexpected pytest collection"

        def run_forced_fail(self) -> int:
            return 1

    def original_copy() -> None:
        observed["copied"] = True

    def original_copy_also() -> None:
        observed["copied_also"] = True

    def original_create(max_children: int) -> object:
        observed["generated_max_children"] = max_children
        return object()

    def _run(_mutant_names: tuple[str, ...], max_children: int) -> None:
        observed["reuse_copy_result"] = fake_cli.copy_src_dir()
        observed["reuse_copy_also_result"] = fake_cli.copy_also_copy_files()
        observed["reuse_stats"] = fake_cli.create_mutants(max_children)
        raise RuntimeError("synthetic mutation failure")

    fake_cli = SimpleNamespace(
        PytestRunner=_Runner,
        ListAllTestsResult=_FakeListAllTestsResult,
        collected_test_names=lambda: {"tests/test_fn.py::test_fn"},
        _run=_run,
        copy_src_dir=original_copy,
        copy_also_copy_files=original_copy_also,
        create_mutants=original_create,
    )

    with pytest.raises(RuntimeError, match="synthetic mutation failure"):
        run_mutmut_from_stats(
            mutant_names=("app.fn__mutmut_1",),
            max_children=3,
            mutmut_cli=fake_cli,
            reuse_generated_universe=True,
        )

    assert observed["validated_cli"] is fake_cli
    assert observed["loaded_cli"] is fake_cli
    assert observed["reuse_stats"] is loaded_stats
    assert observed["reuse_copy_result"] is None
    assert observed["reuse_copy_also_result"] is None
    assert "copied" not in observed
    assert "copied_also" not in observed
    assert "generated_max_children" not in observed
    assert fake_cli.copy_src_dir is original_copy
    assert fake_cli.copy_also_copy_files is original_copy_also
    assert fake_cli.create_mutants is original_create


def _rebind_under_the_reset_guard() -> None:
    """Run in a fresh process: rebind a worker's database and ask the guard."""

    # Provisions the harness-owned database, as in a real mutation parent.
    importlib.import_module("tests.conftest")
    from tests.fixtures.database.database import _authorized_reset_engine

    parent = _authorized_reset_engine()
    new_dir = run_module._isolate_mutation_child_database()
    child = _authorized_reset_engine()
    assert child.url != parent.url
    assert child.url.database.startswith(new_dir.as_posix())
    assert os.environ["DATABASE_URL"] == os.environ[run_module._AUTO_DATABASE_URL_ENV]
    run_module._cleanup_mutation_child_resources(new_dir)
    assert not new_dir.exists()


def test_rebound_worker_database_passes_the_harness_reset_guard(monkeypatch) -> None:
    """A worker's environment, settings and engine must name one database.

    The guard compares them before any reset. A worker that rebinds only the
    settings fails every test during setup, which mutmut records as a kill.
    """

    for variable in (
        "DATABASE_URL",
        run_module._AUTO_DATABASE_URL_ENV,
        run_module._AUTO_DATABASE_DIR_ENV,
        run_module._DATABASE_MODE_ENV,
        "UNIVERSITY_ECOSYSTEM_PYTEST_EXTERNAL_DATABASE_URL",
    ):
        monkeypatch.delenv(variable, raising=False)
    monkeypatch.chdir(PROJECT_ROOT)
    process = multiprocessing.get_context("spawn").Process(
        target=_rebind_under_the_reset_guard
    )
    process.start()
    process.join(timeout=120)

    assert process.exitcode == 0


class _Pool:
    """mutmut's fork runner, finishing workers in the order they started."""

    def __init__(self, max_workers: int, exit_codes: dict[str, int]) -> None:
        self.max_workers = max_workers
        self.exit_codes = exit_codes
        self.debug = False
        self.running: list[str] = []
        self.started: list[str] = []
        self.stopped = False

    def submit(self, name, tests, cpu_limit, estimated) -> None:
        self.started.append(name)
        self.running.append(name)

    def wait_for_result(self, timeout=None) -> SimpleNamespace:
        name = self.running.pop(0)
        return SimpleNamespace(
            mutant_name=name, exit_code=self.exit_codes.get(name, 0), duration=1.0
        )

    def stop_all_workers(self) -> None:
        self.stopped = True


class _Meta:
    def __init__(self, exit_codes: dict[str, int | None]) -> None:
        self.exit_code_by_key = exit_codes

    def save(self) -> None:
        return None


_SUBSETS = {
    "app.alpha": ["tests/test_alpha.py::test_alpha"],
    "app.beta": ["tests/test_beta.py::test_beta"],
}


def _pool_cli(
    exit_codes: dict[str, int] | None = None,
    *,
    meta: _Meta | None = None,
    builds_pool: bool = True,
) -> SimpleNamespace:
    """A mutmut whose ``_run`` drives the pool it is given."""

    seen = SimpleNamespace(verdicts={}, ran=[], inner=[], pools=[])

    class Runner:
        def list_all_tests(self) -> None:
            return None

        def run_forced_fail(self) -> int:
            return 1

    def get_mutant_runner(max_workers: int) -> _Pool:
        seen.inner.append(_Pool(max_workers, exit_codes or {}))
        return seen.inner[-1]

    cli = SimpleNamespace(
        PytestRunner=Runner,
        get_mutant_runner=get_mutant_runner,
        config=lambda: SimpleNamespace(
            process_isolation="fork", timeout_constant=6.0, timeout_multiplier=15.0
        ),
        collect_source_file_mutation_data=lambda *, mutant_names: (
            [(meta, name, meta.exit_code_by_key[name]) for name in mutant_names],
            {},
        ),
        seen=seen,
        original_get_mutant_runner=get_mutant_runner,
    )

    def run(names, max_children) -> None:
        seen.ran.append(tuple(names))
        if not builds_pool:
            return
        pool = cli.get_mutant_runner(max_children)
        seen.pools.append(pool)

        def drain() -> None:
            result = pool.wait_for_result()
            seen.verdicts[result.mutant_name] = result.exit_code

        for name in names:
            while not pool.has_capacity():
                drain()
            pool.submit(name, _SUBSETS[name.partition("__mutmut_")[0]], 90, 1.0)
        while pool.pending_count() > 0:
            drain()

    cli._run = run
    return cli


def test_mutmut_gets_the_controlled_worker_pool(tmp_path, monkeypatch, capsys) -> None:
    _write_complete_stats(tmp_path)
    monkeypatch.chdir(tmp_path)
    names = ("app.alpha__mutmut_1", "app.alpha__mutmut_2", "app.beta__mutmut_1")
    cli = _pool_cli({"app.beta__mutmut_1": 1})

    run_mutmut_from_stats(mutant_names=names, max_children=2, mutmut_cli=cli)

    assert cli.seen.verdicts == {
        "app.alpha__mutmut_1": 0,
        "app.alpha__mutmut_2": 0,
        "app.beta__mutmut_1": 1,
    }
    assert cli.seen.pools[0].control_runs == 2
    assert cli.seen.pools[0]._deadline is None
    assert cli.get_mutant_runner is cli.original_get_mutant_runner
    output = capsys.readouterr().out
    assert "2 unmutated-code controls passed; 0 mutants not started" in output


def test_a_failing_control_ends_the_run_without_a_score(tmp_path, monkeypatch) -> None:
    _write_complete_stats(tmp_path)
    monkeypatch.chdir(tmp_path)
    cli = _pool_cli({"unmutated-control-1": 1})

    with pytest.raises(ControlFailed, match="has no mutation score"):
        run_mutmut_from_stats(
            mutant_names=("app.alpha__mutmut_1",), max_children=1, mutmut_cli=cli
        )

    assert cli.seen.inner[0].stopped
    assert cli.seen.inner[0].started == ["unmutated-control-1"]
    assert cli.get_mutant_runner is cli.original_get_mutant_runner


def test_results_that_bypass_the_pool_are_refused(tmp_path, monkeypatch) -> None:
    _write_complete_stats(tmp_path)
    monkeypatch.chdir(tmp_path)

    with pytest.raises(RuntimeError, match="without the controlled worker pool"):
        run_mutmut_from_stats(
            mutant_names=("app.alpha__mutmut_1",),
            max_children=1,
            mutmut_cli=_pool_cli(builds_pool=False),
        )


def test_a_mutmut_without_the_control_hooks_is_refused(tmp_path, monkeypatch) -> None:
    _write_complete_stats(tmp_path)
    monkeypatch.chdir(tmp_path)
    cli = _pool_cli()
    del cli.get_mutant_runner
    monkeypatch.setattr(run_module, "_load_mutmut_cli", lambda: cli)

    with pytest.raises(RuntimeError, match="hooks of the unmutated-code control"):
        run_mutmut_from_stats(mutant_names=("app.alpha__mutmut_1",), max_children=1)

    assert cli.seen.ran == []


def test_a_confirmation_runs_what_fits_the_box_and_records_the_rest(
    tmp_path, monkeypatch
) -> None:
    mutants = tmp_path / "mutants"
    mutants.mkdir()
    (mutants / "mutmut-stats.json").write_text(
        json.dumps(
            {
                "tests_by_mangled_function_name": {
                    "app.alpha": _SUBSETS["app.alpha"],
                    "app.beta": _SUBSETS["app.beta"],
                },
                "duration_by_test": {
                    "tests/test_alpha.py::test_alpha": 2.0,
                    "tests/test_beta.py::test_beta": 900.0,
                },
                "stats_time": 902.0,
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.chdir(tmp_path)
    survivors = ("app.alpha__mutmut_1", "app.beta__mutmut_1")
    meta = _Meta(dict.fromkeys(survivors, 0))
    cli = _pool_cli(meta=meta)
    report = tmp_path / "evidence" / "confirmation.json"

    run_mutmut_from_stats(
        mutant_names=survivors,
        max_children=2,
        mutmut_cli=cli,
        confirmation_report=report,
        box_seconds=600,
    )

    # Both are handed to the rounds; only the first one's tests fit the box.
    assert cli.seen.ran == [survivors]
    assert cli.seen.verdicts == {
        "app.alpha__mutmut_1": 0,
        "app.beta__mutmut_1": None,
    }
    assert cli.seen.pools[0]._deadline is not None
    # Both first verdicts are gone, including the one that cannot fit.
    assert meta.exit_code_by_key == dict.fromkeys(survivors)
    written = json.loads(report.read_text(encoding="utf-8"))
    assert written["survivors"] == {
        "app.alpha__mutmut_1": 2.0,
        "app.beta__mutmut_1": 900.0,
    }
    assert written["rounds"] == {
        "app.alpha__mutmut_1": {
            "mapped_tests": 1,
            "mapped_seconds": 2.0,
            "run_tests": 1,
            "run_seconds": 2.0,
        }
    }


def test_a_confirmation_that_cannot_fit_anything_starts_nothing(
    tmp_path, monkeypatch
) -> None:
    _write_complete_stats(tmp_path)
    monkeypatch.chdir(tmp_path)
    meta = _Meta({"app.alpha__mutmut_1": 0})
    cli = _pool_cli(meta=meta)

    run_mutmut_from_stats(
        mutant_names=("app.alpha__mutmut_1",),
        max_children=1,
        mutmut_cli=cli,
        confirmation_report=tmp_path / "confirmation.json",
        box_seconds=1,
    )

    # No test of it ran, so it has no verdict.
    assert cli.seen.verdicts == {"app.alpha__mutmut_1": None}
    assert cli.seen.pools[0].rounds == {}
    assert meta.exit_code_by_key == {"app.alpha__mutmut_1": None}


@pytest.mark.parametrize(
    "arguments",
    [
        ["--confirm-survivors", "report.json"],
        ["--confirm-survivors", "report.json", "--reuse-generated-universe", "a"],
        ["--box-seconds", "0"],
    ],
    ids=["no-survivors", "reused-universe", "empty-box"],
)
def test_confirmation_arguments_fail_closed(monkeypatch, arguments) -> None:
    monkeypatch.setattr(sys, "argv", ["run_mutmut_with_stats.py", *arguments])

    with pytest.raises(SystemExit):
        run_module._parse_args()


@pytest.mark.parametrize("cleanup_fails", [False, True], ids=["test", "cleanup"])
@pytest.mark.parametrize("fails", [False, True], ids=["passes", "raises"])
def test_an_exception_in_a_real_worker_is_not_a_kill(
    tmp_path, monkeypatch, fails, cleanup_fails
) -> None:
    """An escaping exception would end the forked process with a kill's code.

    That holds for the test run and for the cleanup after it, also when the
    mutant survived.
    """

    _write_complete_stats(tmp_path)
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv(run_module._AUTO_DATABASE_URL_ENV, raising=False)
    monkeypatch.delenv(run_module._AUTO_DATABASE_DIR_ENV, raising=False)
    monkeypatch.delenv(run_module._DATABASE_MODE_ENV, raising=False)
    parent_pid = os.getpid()
    results: list[int] = []

    def cleanup(database_dir) -> None:
        if cleanup_fails:
            raise OSError("the worker's directory is busy")

    monkeypatch.setattr(run_module, "_cleanup_mutation_child_resources", cleanup)
    monkeypatch.setattr(
        run_module,
        "run_judged_tests",
        lambda run_tests, runner, **kwargs: run_tests(
            runner, mutant_name=kwargs["mutant_name"], tests=kwargs["tests"]
        ),
    )

    class Runner:
        def __init__(self) -> None:
            self._pytest_add_cli_args: list[str] = []

        def list_all_tests(self) -> None:
            return None

        def run_forced_fail(self) -> int:
            return 1

        def execute_pytest(self, params) -> int:
            return 0

        def run_tests(self, *, mutant_name, tests) -> int:
            if fails:
                raise RuntimeError("the worker could not start")
            return 0

    def execute(names, max_children) -> None:
        with monkeypatch.context() as child:
            child.setattr(run_module.os, "getpid", lambda: parent_pid + 10_000)
            results.append(Runner().run_tests(mutant_name=names[0], tests=()))

    cli = SimpleNamespace(
        config=lambda: SimpleNamespace(process_isolation="fork"),
        PytestRunner=Runner,
        _run=execute,
    )

    run_mutmut_from_stats(
        mutant_names=("app.fn__mutmut_1",), max_children=1, mutmut_cli=cli
    )

    expected = UNJUDGED_EXIT_CODE if fails or cleanup_fails else 0
    assert results == [expected]


def test_a_confirmation_asks_the_postgres_tests_first(monkeypatch) -> None:
    """The survivors those tests kill leave the box, and so does the time spent."""

    args = SimpleNamespace(
        mutant_names=("app.a.fn__mutmut_1", "app.a.fn__mutmut_2"),
        max_children=4,
        reuse_generated_universe=False,
        confirm_survivors=Path("confirmation.json"),
        box_seconds=2400,
    )
    runs: list[dict[str, Any]] = []
    clock = iter([100.0, 400.0])
    pg = run_module.mutmut_postgres_pass

    def ask(names, *, confirm, **options):
        assert options == {
            "cli": "cli",
            "box_seconds": 2400,
            "report_path": Path("confirmation.json"),
        }
        confirm(list(names), 600, Path("postgres-pass-rounds.json"))
        return [names[1]]

    monkeypatch.setattr(run_module, "_parse_args", lambda: args)
    monkeypatch.setattr(run_module, "install_mutation_atfork_guard", lambda: None)
    monkeypatch.setattr(run_module, "_load_mutmut_cli", lambda: "cli")
    monkeypatch.setattr(pg, "candidates", list)
    monkeypatch.setattr(pg, "run_postgres_pass", ask)
    monkeypatch.setattr(run_module.time, "monotonic", lambda: next(clock))
    monkeypatch.setattr(
        run_module, "run_mutmut_from_stats", lambda **options: runs.append(options)
    )

    run_module.main()

    assert runs[0] == {
        "mutant_names": list(args.mutant_names),
        "max_children": 4,
        "confirmation_report": Path("postgres-pass-rounds.json"),
        "box_seconds": 600,
        "confirm_kills": True,
    }
    assert runs[1]["mutant_names"] == ["app.a.fn__mutmut_2"]
    assert runs[1]["confirmation_report"] == Path("confirmation.json")
    assert runs[1]["box_seconds"] == 2100


def test_unrun_postgres_tests_are_written_on_every_confirmation_round(
    tmp_path, monkeypatch
) -> None:
    mutants = tmp_path / "mutants"
    mutants.mkdir()
    (mutants / "mutmut-stats.json").write_text(
        json.dumps(
            {
                "tests_by_mangled_function_name": {
                    "app.alpha": _SUBSETS["app.alpha"],
                },
                "duration_by_test": {
                    "tests/test_alpha.py::test_alpha": 2.0,
                },
                "stats_time": 2.0,
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.chdir(tmp_path)
    report = tmp_path / "confirmation.json"
    report.with_name("postgres-pass.json").write_text(
        json.dumps(
            {
                "unrun": {
                    "app.alpha__mutmut_1": {"tests": 2, "seconds": 4.0},
                }
            }
        ),
        encoding="utf-8",
    )
    meta = _Meta({"app.alpha__mutmut_1": 0})
    cli = _pool_cli(meta=meta)
    original_run = cli._run

    def run_and_abort(names, max_children):
        original_run(names, max_children)
        raise ControlFailed("late control failed")

    cli._run = run_and_abort

    with pytest.raises(ControlFailed, match="late control failed"):
        run_mutmut_from_stats(
            mutant_names=("app.alpha__mutmut_1",),
            max_children=1,
            mutmut_cli=cli,
            confirmation_report=report,
            box_seconds=600,
        )

    written = json.loads(report.read_text(encoding="utf-8"))
    assert written["rounds"]["app.alpha__mutmut_1"] == {
        "mapped_tests": 3,
        "mapped_seconds": 6.0,
        "run_tests": 1,
        "run_seconds": 2.0,
    }


def test_confirmation_with_no_postgres_candidates_clears_stale_postgres_pass_report(
    tmp_path, monkeypatch
) -> None:
    report = tmp_path / "confirmation.json"
    stale = report.with_name("postgres-pass.json")
    stale.write_text("{}", encoding="utf-8")
    args = SimpleNamespace(
        mutant_names=("app.a.fn__mutmut_1",),
        box_seconds=2400,
        confirm_survivors=report,
    )
    monkeypatch.setattr(
        run_module.mutmut_postgres_pass, "candidates", lambda _names: []
    )
    monkeypatch.setattr(
        run_module, "_load_mutmut_cli", lambda: pytest.fail("mutmut not needed")
    )

    assert run_module._ask_postgres_tests(args) == (args.mutant_names, 2400)
    assert not stale.exists()


def test_all_survivors_killed_by_postgres_pass_finishes_cleanly(
    tmp_path, monkeypatch
) -> None:
    _write_complete_stats(tmp_path)
    monkeypatch.chdir(tmp_path)
    report = tmp_path / "confirmation.json"
    args = SimpleNamespace(
        mutant_names=("app.alpha__mutmut_1",),
        max_children=1,
        reuse_generated_universe=False,
        confirm_survivors=report,
        box_seconds=600,
    )
    cli = _pool_cli(meta=_Meta({"app.alpha__mutmut_1": 1}))
    cli.PytestRunner.execute_pytest = lambda *_a, **_k: 0
    monkeypatch.setattr(run_module, "_parse_args", lambda: args)
    monkeypatch.setattr(run_module, "install_mutation_atfork_guard", lambda: None)
    monkeypatch.setattr(run_module, "_load_mutmut_cli", lambda: cli)
    monkeypatch.setattr(run_module.mutmut_postgres_pass, "candidates", list)
    monkeypatch.setattr(
        run_module.mutmut_postgres_pass,
        "run_postgres_pass",
        lambda *_a, **_k: [],
    )

    run_module.main()

    assert cli.seen.ran == []
    assert json.loads(report.read_text(encoding="utf-8"))["rounds"] == {}


def test_ask_postgres_tests_clamps_remaining_box_to_one_second(
    tmp_path, monkeypatch
) -> None:
    report = tmp_path / "confirmation.json"
    args = SimpleNamespace(
        mutant_names=("app.a.fn__mutmut_1",),
        max_children=1,
        confirm_survivors=report,
        box_seconds=100,
    )
    clock = iter([10.0, 500.0])
    monkeypatch.setattr(run_module, "_load_mutmut_cli", lambda: "cli")
    monkeypatch.setattr(run_module.mutmut_postgres_pass, "candidates", list)
    monkeypatch.setattr(
        run_module.mutmut_postgres_pass,
        "run_postgres_pass",
        lambda names, **_k: list(names),
    )
    monkeypatch.setattr(run_module.time, "monotonic", lambda: next(clock))

    assert run_module._ask_postgres_tests(args) == (["app.a.fn__mutmut_1"], 1)


def test_a_confirmation_without_covered_modules_loads_nothing(
    tmp_path, monkeypatch
) -> None:
    args = SimpleNamespace(
        mutant_names=("app.a.fn__mutmut_1",),
        box_seconds=2400,
        confirm_survivors=tmp_path / "confirmation.json",
    )
    monkeypatch.setattr(
        run_module.mutmut_postgres_pass, "candidates", lambda _names: []
    )
    monkeypatch.setattr(
        run_module, "_load_mutmut_cli", lambda: pytest.fail("mutmut not needed")
    )

    assert run_module._ask_postgres_tests(args) == (args.mutant_names, 2400)


def test_ask_postgres_tests_prints_one_line_when_no_survivor_has_a_postgres_test(
    tmp_path, monkeypatch, capsys
) -> None:
    args = SimpleNamespace(
        mutant_names=("app.a.fn__mutmut_1",),
        box_seconds=2400,
        confirm_survivors=tmp_path / "confirmation.json",
    )
    monkeypatch.setattr(
        run_module.mutmut_postgres_pass, "candidates", lambda _names: []
    )
    monkeypatch.setattr(
        run_module, "_load_mutmut_cli", lambda: pytest.fail("mutmut not needed")
    )

    assert run_module._ask_postgres_tests(args) == (args.mutant_names, 2400)
    assert capsys.readouterr().out.splitlines() == [
        "    PostgreSQL tests: no survivor has a PostgreSQL test"
    ]


@pytest.mark.parametrize("via_env", [False, True])
def test_run_mutmut_from_stats_enables_confirm_kills_and_zero_late_window(
    tmp_path, monkeypatch, via_env: bool
) -> None:
    _write_complete_stats(tmp_path)
    monkeypatch.chdir(tmp_path)
    if via_env:
        monkeypatch.setenv(
            run_module.mutmut_postgres_pass.TEMPLATE_ENV, "test_template"
        )
    else:
        monkeypatch.delenv(run_module.mutmut_postgres_pass.TEMPLATE_ENV, raising=False)
    cli = _pool_cli(meta=_Meta({"app.alpha__mutmut_1": 0}))

    run_mutmut_from_stats(
        mutant_names=("app.alpha__mutmut_1",),
        max_children=1,
        mutmut_cli=cli,
        confirm_kills=not via_env,
    )

    pool = cli.seen.pools[0]
    assert pool._confirm_kills is True
    assert pool._late_worker_seconds == 0.0


@pytest.mark.parametrize("confirm_kills", [False, True])
@pytest.mark.parametrize("raise_in_test", [False, True])
def test_cleanup_failure_discards_verdict_files_and_tolerates_broken_stderr(
    tmp_path, monkeypatch, raise_in_test: bool, confirm_kills: bool
) -> None:
    """Only the PostgreSQL pass drops them: the primary run still repeats a
    recorded fixture error alone."""
    from scripts.mutmut_controlled_runner import CallFailure, ExceptionSignature

    _write_complete_stats(tmp_path)
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv(run_module._AUTO_DATABASE_URL_ENV, raising=False)
    monkeypatch.delenv(run_module._AUTO_DATABASE_DIR_ENV, raising=False)
    monkeypatch.delenv(run_module._DATABASE_MODE_ENV, raising=False)
    monkeypatch.delenv(run_module.mutmut_postgres_pass.TEMPLATE_ENV, raising=False)
    parent_pid = os.getpid()
    results: list[int] = []
    seen_stores: dict[str, Any] = {}

    class _BrokenStderr:
        def write(self, _text: str) -> int:
            raise BrokenPipeError("closed")

        def flush(self) -> None:
            raise BrokenPipeError("closed")

    monkeypatch.setattr(run_module.sys, "stderr", _BrokenStderr())

    def fail_cleanup(_database_dir) -> None:
        raise OSError("drop worker db failed")

    monkeypatch.setattr(run_module, "_cleanup_mutation_child_resources", fail_cleanup)

    def fake_judged(run_tests, runner, **kwargs) -> int:
        seen_stores["mode"] = kwargs["confirm_kills"]
        fixture_store = kwargs["fixture_errors"]
        call_store = kwargs["call_failures"]
        seen_stores["fixture"] = fixture_store
        seen_stores["call"] = call_store
        fixture_store.write(
            kwargs["mutant_name"], [("tests/test_fn.py::test_fn", "setup", "OSError")]
        )
        call_store.write(
            kwargs["mutant_name"],
            CallFailure(
                nodeid="tests/test_fn.py::test_fn",
                signature=ExceptionSignature(
                    exc_type="builtins.AssertionError",
                    place=("tests/test_fn.py", "test_fn", 1),
                ),
            ),
        )
        if raise_in_test:
            raise RuntimeError("worker crashed")
        return 1

    monkeypatch.setattr(run_module, "run_judged_tests", fake_judged)

    class Runner:
        def __init__(self) -> None:
            self._pytest_add_cli_args: list[str] = []

        def list_all_tests(self) -> None:
            return None

        def run_forced_fail(self) -> int:
            return 1

        def execute_pytest(self, params) -> int:
            return 1

        def run_tests(self, *, mutant_name, tests) -> int:
            return 1

    def execute(names, max_children) -> None:
        pool = cli.get_mutant_runner(max_children)
        cli.seen.pools.append(pool)
        with monkeypatch.context() as child:
            child.setattr(run_module.os, "getpid", lambda: parent_pid + 10_000)
            results.append(Runner().run_tests(mutant_name=names[0], tests=()))
        seen_stores["fixture_after"] = seen_stores["fixture"].read(names[0])
        seen_stores["call_after"] = seen_stores["call"].read(names[0])

    cli = SimpleNamespace(
        config=lambda: SimpleNamespace(
            process_isolation="fork", timeout_constant=6.0, timeout_multiplier=15.0
        ),
        PytestRunner=Runner,
        get_mutant_runner=lambda max_workers: _Pool(max_workers, {}),
        _run=execute,
        seen=SimpleNamespace(pools=[]),
    )

    run_mutmut_from_stats(
        mutant_names=("app.fn__mutmut_1",),
        max_children=1,
        mutmut_cli=cli,
        confirm_kills=confirm_kills,
    )

    assert results == [UNJUDGED_EXIT_CODE]
    assert seen_stores["mode"] is confirm_kills
    assert (seen_stores["fixture_after"] is None) is confirm_kills
    assert (seen_stores["call_after"] is None) is confirm_kills


def test_a_postgres_worker_is_rebound_to_its_copy_and_drops_it(monkeypatch) -> None:
    pg = run_module.mutmut_postgres_pass
    events: list[str] = []
    url = "postgresql+asyncpg://test@127.0.0.1:1/test_copy"
    monkeypatch.setenv(run_module._DATABASE_MODE_ENV, "explicit")
    monkeypatch.setattr(pg, "worker_database_url", lambda: url)
    monkeypatch.setattr(run_module.importlib, "import_module", events.append)
    monkeypatch.setattr(pg, "drop_worker_database", lambda: events.append("drop"))
    monkeypatch.setattr(
        run_module, "_dispose_inherited_database", lambda: events.append("dispose")
    )
    monkeypatch.setattr(
        run_module, "_rebind_child_database", lambda new: events.append(new)
    )

    assert run_module._isolate_mutation_child_database() is None
    run_module._cleanup_mutation_child_resources(None)

    assert events == ["tests.conftest", "dispose", url, "drop"]


def test_a_copy_that_cannot_be_dropped_fails_the_worker(monkeypatch) -> None:
    def drop() -> None:
        raise OSError("server gone")

    monkeypatch.setenv(run_module._DATABASE_MODE_ENV, "explicit")
    monkeypatch.setattr(run_module.mutmut_postgres_pass, "drop_worker_database", drop)

    with pytest.raises(BaseExceptionGroup, match="cleanup failed"):
        run_module._cleanup_mutation_child_resources(None)


def test_rebinding_a_worker_names_one_database_and_no_replica(
    tmp_path, monkeypatch
) -> None:
    from app.core.config import settings

    url = "postgresql+asyncpg://test@127.0.0.1:1/test_copy"
    monkeypatch.setenv("DATABASE_URL", "sqlite+aiosqlite:///before.db")
    monkeypatch.setenv("DATABASE_URL_FILE", str(tmp_path / "ambient-url-file"))
    monkeypatch.setattr(settings, "database_url", "sqlite+aiosqlite:///before.db")
    monkeypatch.setattr(
        settings, "database_read_replica_url", "sqlite+aiosqlite:///replica.db"
    )

    run_module._rebind_child_database(url)

    assert (os.environ["DATABASE_URL"], settings.database_url) == (url, url)
    assert "DATABASE_URL_FILE" not in os.environ
    assert settings.database_read_replica_url is None


def test_parent_child_path_cleans_up_when_prepare_runner_fails(
    tmp_path, monkeypatch
) -> None:
    _write_complete_stats(tmp_path)
    monkeypatch.chdir(tmp_path)
    parent_pid = os.getpid()
    current_pid = [parent_pid]
    events: list[str] = []

    class _FakeTrampoline:
        @staticmethod
        def set_mutant_under_test(name: str) -> None:
            events.append(f"mutant:{name}")

    fake_mutmut = SimpleNamespace(mutation=SimpleNamespace(trampoline=_FakeTrampoline))
    monkeypatch.setitem(sys.modules, "mutmut", fake_mutmut)
    monkeypatch.setitem(sys.modules, "mutmut.mutation", fake_mutmut.mutation)
    monkeypatch.setitem(sys.modules, "mutmut.mutation.trampoline", _FakeTrampoline)
    monkeypatch.setattr(run_module.os, "fork", lambda: 0, raising=False)
    monkeypatch.setattr(run_module.os, "getpid", lambda: current_pid[0])
    monkeypatch.setattr(
        run_module.mutmut_postgres_pass,
        "worker_database_url",
        lambda: f"postgresql+asyncpg://test:{parent_pid}@127.0.0.1:55432/test_worker",
    )
    monkeypatch.setattr(
        run_module,
        "_dispose_inherited_database",
        lambda: (_ for _ in ()).throw(RuntimeError("prepare boom")),
    )
    monkeypatch.setattr(
        run_module,
        "_cleanup_mutation_child_resources",
        lambda database_dir: events.append(f"cleanup:{database_dir}"),
    )

    def run_inline(fn):
        current_pid[0] = parent_pid + 1
        try:
            return fn()
        finally:
            current_pid[0] = parent_pid

    monkeypatch.setattr(run_module, "_run_tests_in_child", run_inline)

    class _Runner:
        def __init__(self) -> None:
            self._pytest_add_cli_args: list[str] = []

        def list_all_tests(self) -> None:
            return None

        def run_forced_fail(self) -> int:
            return 1

        def execute_pytest(self, _params) -> int:
            return 0

        def run_tests(self, *, mutant_name, tests) -> int:
            return 0

    cli = SimpleNamespace(
        PytestRunner=_Runner,
        config=lambda: SimpleNamespace(
            process_isolation="fork", timeout_constant=6.0, timeout_multiplier=15.0
        ),
        _run=lambda _names, max_children: _Runner().run_tests(
            mutant_name=None, tests=["tests/test_fn.py::test_fn"]
        ),
    )

    with pytest.raises(RuntimeError, match="prepare boom"):
        run_mutmut_from_stats(
            mutant_names=("app.fn__mutmut_1",), max_children=1, mutmut_cli=cli
        )

    assert events == ["mutant:", "cleanup:None"]


def test_run_tests_in_child_exits_even_when_stream_flush_raises(monkeypatch) -> None:
    class _Exit(BaseException):
        pass

    class _BrokenStream:
        def flush(self) -> None:
            raise BrokenPipeError("closed")

        def write(self, _text: str) -> int:
            return 0

    exits: list[int] = []

    def leave(code: int) -> None:
        exits.append(code)
        raise _Exit

    monkeypatch.setitem(
        sys.modules,
        "mutmut.core",
        SimpleNamespace(
            MutmutProgrammaticFailException=type("ForceFail", (Exception,), {})
        ),
    )
    monkeypatch.setattr(run_module.os, "fork", lambda: 0, raising=False)
    monkeypatch.setattr(run_module.os, "_exit", leave)
    monkeypatch.setattr(run_module.sys, "stdout", _BrokenStream())
    monkeypatch.setattr(run_module.sys, "stderr", _BrokenStream())
    monkeypatch.setattr(run_module.sys, "__stdout__", _BrokenStream())
    monkeypatch.setattr(run_module.sys, "__stderr__", _BrokenStream())

    with pytest.raises(_Exit):
        run_module._run_tests_in_child(lambda: 0)

    assert exits == [0]


@pytest.mark.skipif(not hasattr(os, "fork"), reason="mutmut forks its workers")
@pytest.mark.parametrize(
    ("clean", "forced", "refusal"),
    [
        (0, 1, None),
        (0, "programmatic", None),
        (0, 0, None),
        (1, 1, "clean tests failed: 1"),
        ("killed", 1, r"did not finish \(exit code -9\)"),
        ("error", 1, r"did not finish \(exit code 70\)"),
        (0, "killed", r"did not finish \(exit code -9\)"),
        (0, 2, r"check broke \(exit code 2\)"),
        (0, 3, r"check broke \(exit code 3\)"),
        (0, 4, r"check broke \(exit code 4\)"),
        (0, 5, r"check broke \(exit code 5\)"),
    ],
)
def test_no_test_runs_in_the_process_that_forks_mutants(
    tmp_path, monkeypatch, clean, forced, refusal
) -> None:
    """A test run there would leave threads and handlers to every forked mutant."""

    from mutmut.core import MutmutProgrammaticFailException
    from mutmut.mutation import trampoline

    _write_complete_stats(tmp_path)
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv(run_module._DATABASE_MODE_ENV, raising=False)
    monkeypatch.setenv("MUTANT_UNDER_TEST", "")
    # The harness sets mutmut's process-local mutant; give it back afterwards.
    monkeypatch.setattr(trampoline, "_mutant_under_test", trampoline._mutant_under_test)

    def cleanup(database_dir) -> None:
        # The real cleanup imports the application, which raises under "fail".
        if os.environ["MUTANT_UNDER_TEST"] == "fail":
            raise MutmutProgrammaticFailException

    monkeypatch.setattr(run_module, "_cleanup_mutation_child_resources", cleanup)
    log = tmp_path / "ran"
    collected: list[list[str]] = []
    observed: list[int] = []

    class Runner:
        def __init__(self) -> None:
            self._pytest_add_cli_args: list[str] = []

        def list_all_tests(self) -> None:
            return None

        def run_forced_fail(self) -> int:
            return 1

        def execute_pytest(self, params) -> int:
            # A handler configured now must not hold a stream that gets closed.
            assert sys.stdout is sys.__stdout__ and sys.stderr is sys.__stderr__
            collected.append(params)
            return 0

        def _pytest_args_regular_run(self, tests) -> list[str]:
            return [*tests]

        def run_tests(self, *, mutant_name, tests) -> int:
            forcing = os.environ["MUTANT_UNDER_TEST"] == "fail"
            with log.open("a", encoding="utf-8") as ran:
                ran.write(f"{os.getpid()}\n")
            outcome = forced if forcing else clean
            if outcome == "programmatic":
                raise MutmutProgrammaticFailException
            if outcome == "error":
                raise RuntimeError("the run could not start")
            if outcome == "killed":
                os.kill(os.getpid(), signal.SIGKILL)
            return outcome

    class ForkRunner:
        """mutmut's fork runner: both checks call the pytest runner directly."""

        max_workers = 1
        test_runner = Runner()

        def run_clean_tests(self, tests) -> int:
            return self.test_runner.run_tests(mutant_name=None, tests=tests)

        def run_forced_fail(self) -> int:
            return self.test_runner.run_forced_fail()

    def execute(names, max_children) -> None:
        # The order of mutmut's ``_run``: clean tests, then the forced failure.
        runner = cli.get_mutant_runner(max_children)
        code = runner.run_clean_tests(tests=["tests/test_fn.py::test_fn"])
        if code != 0:
            raise RuntimeError(f"clean tests failed: {code}")
        os.environ["MUTANT_UNDER_TEST"] = "fail"
        observed.append(runner.run_forced_fail())

    cli = SimpleNamespace(
        config=lambda: SimpleNamespace(
            process_isolation="fork", timeout_constant=6.0, timeout_multiplier=15.0
        ),
        PytestRunner=Runner,
        get_mutant_runner=lambda max_workers: ForkRunner(),
        tests_for_mutant_names=lambda names: ["tests/test_fn.py::test_fn"],
        _run=execute,
    )

    def run() -> None:
        run_mutmut_from_stats(
            mutant_names=("app.fn__mutmut_1",), max_children=1, mutmut_cli=cli
        )

    if refusal is None:
        run()
        assert observed == [0 if forced == 0 else 1]
        assert collected == [
            ["tests/test_fn.py::test_fn", "--collect-only", "--capture=no"]
        ]
    else:
        with pytest.raises(RuntimeError, match=refusal):
            run()
        assert collected == []
    pids = log.read_text(encoding="utf-8").split()
    assert len(pids) == (2 if clean == 0 else 1)
    assert str(os.getpid()) not in pids
