from __future__ import annotations

import gc
import json
import os
import subprocess
import sys
import weakref
from pathlib import Path
from types import SimpleNamespace

import pytest

import scripts.run_mutmut_with_stats as run_module
from scripts.mutmut_stats_shard import _stats_selection_args
from scripts.run_mutmut_with_stats import run_mutmut_from_stats

PROJECT_ROOT = Path(__file__).resolve().parents[1]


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
    monkeypatch.setattr(run_module, "_MUTATION_CACHE_DIR_BY_PID", {})
    monkeypatch.setattr(run_module, "_MUTATION_OWNED_CACHE_DIR_BY_PID", {})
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


def test_rebound_worker_database_passes_the_harness_reset_guard() -> None:
    """A worker's environment, settings and engine must name one database.

    The guard compares them before any reset. A worker that rebinds only the
    settings fails every test during setup, which mutmut records as a kill.
    """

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
        "from tests.fixtures.database.database import _authorized_reset_engine; "
        "parent=_authorized_reset_engine(); "
        "import scripts.run_mutmut_with_stats as runner; "
        "new_dir=runner._isolate_mutation_child_database(); "
        "child=_authorized_reset_engine(); "
        "assert child.url != parent.url; "
        "assert child.url.database.startswith(new_dir.as_posix()); "
        "assert os.environ['DATABASE_URL'] == "
        "os.environ['UNIVERSITY_ECOSYSTEM_PYTEST_AUTO_DATABASE_URL']; "
        "runner._cleanup_mutation_child_resources(new_dir); "
        "assert not new_dir.exists()"
    )
    process = subprocess.run(  # noqa: S603 - fixed interpreter and inline probe
        [sys.executable, "-c", command],
        cwd=PROJECT_ROOT,
        env=environment,
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )

    assert process.returncode == 0, process.stdout + process.stderr


_VERDICT_PROBE = """
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, sys.argv[1])
from scripts.run_mutmut_with_stats import _run_judged_tests

BROKEN = "import pytest\\n@pytest.fixture\\ndef broken():\\n    raise OSError\\n"
SCENARIOS = {
    "passed": "def test_ok():\\n    pass\\n",
    "failed": "def test_bad():\\n    assert False\\n",
    "setup_error": BROKEN + "def test_needs(broken):\\n    pass\\n",
    "teardown_error": (
        "import pytest\\n@pytest.fixture\\ndef leaky():\\n    yield\\n"
        "    raise OSError\\ndef test_needs(leaky):\\n    pass\\n"
    ),
    "setup_error_then_failure": (
        BROKEN + "def test_needs(broken):\\n    pass\\n"
        "def test_bad():\\n    assert False\\n"
    ),
    "stops_at_first_failure": (
        "from pathlib import Path\\ndef test_bad():\\n    assert False\\n"
        "def test_later():\\n    Path('later-ran').touch()\\n"
    ),
    "import_error": "import a_module_that_does_not_exist\\n",
    "usage_error": None,
}


class Runner:
    def __init__(self, target):
        self.target = target
        self._pytest_add_cli_args = []

    def execute_pytest(self, params, **kwargs):
        code = int(pytest.main(params + self._pytest_add_cli_args, **kwargs))
        if code == 4:
            raise RuntimeError("mutmut rejects a usage error")
        return code


def run_tests(runner, *, mutant_name, tests):
    params = ["--rootdir=.", "-x", "-q", "-p", "no:cacheprovider", *tests]
    return runner.execute_pytest(params)


results = {}
for name, source in SCENARIOS.items():
    target = f"test_{name}.py"
    if source is not None:
        Path(target).write_text(source, encoding="utf-8")
    results[name] = _run_judged_tests(
        run_tests, Runner(target), mutant_name="", tests=[target]
    )
results["later_test_ran"] = Path("later-ran").exists()
Path("verdicts.json").write_text(json.dumps(results), encoding="utf-8")
"""


def test_a_worker_reports_a_kill_only_for_a_failed_test(tmp_path) -> None:
    """Setup, teardown, import and usage errors are not kills."""

    (tmp_path / "pytest.ini").write_text("[pytest]\n", encoding="utf-8")
    process = subprocess.run(  # noqa: S603 - fixed interpreter and inline probe
        [sys.executable, "-c", _VERDICT_PROBE, str(PROJECT_ROOT)],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        timeout=180,
        check=False,
    )

    assert process.returncode == 0, process.stdout + process.stderr
    verdicts = json.loads((tmp_path / "verdicts.json").read_text(encoding="utf-8"))
    unjudged = run_module._UNJUDGED_EXIT_CODE
    assert verdicts == {
        "passed": 0,
        "failed": 1,
        "setup_error": unjudged,
        "teardown_error": unjudged,
        "setup_error_then_failure": 1,
        "stops_at_first_failure": 1,
        "import_error": unjudged,
        "usage_error": unjudged,
        "later_test_ran": False,
    }


class _ControlRunner:
    """The two calls of mutmut's fork runner that start and reap a worker."""

    def __init__(self, exit_code: int) -> None:
        self.exit_code = exit_code
        self.debug = False
        self.submitted: list[tuple[str, list[str], int, float, bool]] = []

    def submit(self, name, tests, cpu_limit, estimated) -> None:
        self.submitted.append((name, list(tests), cpu_limit, estimated, self.debug))

    def wait_for_result(self) -> SimpleNamespace:
        return SimpleNamespace(exit_code=self.exit_code)


def _control_cli(runner: _ControlRunner, *, runs_forced_fail: bool = True):
    mapping = {
        "app.alpha": {"tests/test_alpha.py::test_alpha"},
        "app.beta": {"tests/test_beta.py::test_beta"},
    }
    phases: list[str] = []

    class Runner:
        def list_all_tests(self) -> None:
            return None

        def run_forced_fail(self) -> int:
            return 1

    def forced_fail_test(_runner) -> None:
        phases.append("forced fail")

    cli = SimpleNamespace(
        PytestRunner=Runner,
        run_forced_fail_test=forced_fail_test,
        tests_for_mutant_names=lambda names: set().union(
            *(mapping[name.partition("__mutmut_")[0]] for name in names)
        ),
        state=lambda: SimpleNamespace(
            tests_by_mangled_function_name=mapping,
            duration_by_test={
                "tests/test_alpha.py::test_alpha": 1.5,
                "tests/test_beta.py::test_beta": 2.0,
            },
        ),
        config=lambda: SimpleNamespace(
            process_isolation="fork", timeout_constant=6.0, timeout_multiplier=15.0
        ),
    )

    def run(names, max_children) -> None:
        if runs_forced_fail:
            cli.run_forced_fail_test(runner)
        phases.append("mutants")

    cli._run = run
    return cli, phases, forced_fail_test


@pytest.mark.parametrize("selected", [("app.beta__mutmut_1",), ()])
def test_one_passing_unmutated_worker_precedes_the_mutants(
    tmp_path, monkeypatch, capsys, selected
) -> None:
    _write_complete_stats(tmp_path)
    monkeypatch.chdir(tmp_path)
    runner = _ControlRunner(exit_code=0)
    cli, phases, forced_fail_test = _control_cli(runner)

    run_mutmut_from_stats(mutant_names=selected, max_children=4, mutmut_cli=cli)

    tests = ["tests/test_beta.py::test_beta"]
    estimated = 2.0
    if not selected:
        tests.insert(0, "tests/test_alpha.py::test_alpha")
        estimated = 3.5
    cpu_limit = int((estimated + 6) * 15 * 2)
    assert runner.submitted == [("", tests, cpu_limit, estimated, True)]
    assert runner.debug is False
    assert phases == ["forced fail", "mutants"]
    assert cli.run_forced_fail_test is forced_fail_test
    assert "control passed in a worker" in capsys.readouterr().out


@pytest.mark.parametrize("exit_code", [1, 35, -11])
def test_a_failing_unmutated_worker_ends_the_run_before_any_mutant(
    tmp_path, monkeypatch, exit_code
) -> None:
    _write_complete_stats(tmp_path)
    monkeypatch.chdir(tmp_path)
    cli, phases, forced_fail_test = _control_cli(_ControlRunner(exit_code=exit_code))

    with pytest.raises(RuntimeError, match=f"exit code {exit_code}\\)"):
        run_mutmut_from_stats(
            mutant_names=("app.alpha__mutmut_1",), max_children=1, mutmut_cli=cli
        )

    assert phases == ["forced fail"]
    assert cli.run_forced_fail_test is forced_fail_test


def test_results_without_the_unmutated_worker_are_refused(
    tmp_path, monkeypatch
) -> None:
    _write_complete_stats(tmp_path)
    monkeypatch.chdir(tmp_path)
    runner = _ControlRunner(exit_code=0)
    cli, _phases, _ = _control_cli(runner, runs_forced_fail=False)

    with pytest.raises(RuntimeError, match="without the unmutated-code control"):
        run_mutmut_from_stats(
            mutant_names=("app.alpha__mutmut_1",), max_children=1, mutmut_cli=cli
        )


def test_a_mutmut_without_the_control_hooks_is_refused(tmp_path, monkeypatch) -> None:
    _write_complete_stats(tmp_path)
    monkeypatch.chdir(tmp_path)
    cli, phases, _ = _control_cli(_ControlRunner(exit_code=0))
    del cli.run_forced_fail_test
    monkeypatch.setattr(run_module, "_load_mutmut_cli", lambda: cli)

    with pytest.raises(RuntimeError, match="hooks of the unmutated-code control"):
        run_mutmut_from_stats(mutant_names=("app.alpha__mutmut_1",), max_children=1)

    assert phases == []


def test_an_exception_in_a_real_worker_is_not_a_kill(tmp_path, monkeypatch) -> None:
    """An escaping exception would end the forked process with a kill's code."""

    _write_complete_stats(tmp_path)
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv(run_module._AUTO_DATABASE_URL_ENV, raising=False)
    monkeypatch.delenv(run_module._AUTO_DATABASE_DIR_ENV, raising=False)
    monkeypatch.delenv(run_module._DATABASE_MODE_ENV, raising=False)
    parent_pid = os.getpid()
    results: list[int] = []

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
            raise RuntimeError("the worker could not start")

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

    assert results == [run_module._UNJUDGED_EXIT_CODE]
