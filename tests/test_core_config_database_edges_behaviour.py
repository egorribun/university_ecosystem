from __future__ import annotations

import builtins
import io

import pytest

from app.core.config import database

_V2_CPU_MAX = "/sys/fs/cgroup/cpu.max"
_V1_QUOTA = "/sys/fs/cgroup/cpu/cpu.cfs_quota_us"
_V1_PERIOD = "/sys/fs/cgroup/cpu/cpu.cfs_period_us"


def _serve_cgroup_files(
    monkeypatch: pytest.MonkeyPatch,
    files: dict[str, str | type[Exception]],
) -> None:
    """Serve configured cgroup files and delegate every other open call."""
    real_open = builtins.open

    def fake_open(path, *args, **kwargs):
        if isinstance(path, str) and path.startswith("/sys/fs/cgroup/"):
            if path not in files:
                raise FileNotFoundError(path)
            entry = files[path]
            if isinstance(entry, type) and issubclass(entry, Exception):
                raise entry(path)
            return io.StringIO(entry)
        return real_open(path, *args, **kwargs)

    monkeypatch.setattr(builtins, "open", fake_open)


@pytest.mark.parametrize(
    ("cpu_max", "expected"),
    [
        ("1 100000\n", 1),
        ("1 1\n", 1),
        ("150000 100000\n", 1),
        ("200000 100000\n", 2),
        ("3200000 100000\n", 32),
        ("3300000 100000\n", 32),
    ],
)
def test_cgroup_cpu_count_v2_boundaries_and_precedence(
    monkeypatch: pytest.MonkeyPatch,
    cpu_max: str,
    expected: int,
) -> None:
    _serve_cgroup_files(
        monkeypatch,
        {
            _V2_CPU_MAX: cpu_max,
            _V1_QUOTA: "700000\n",
            _V1_PERIOD: "100000\n",
        },
    )
    monkeypatch.setattr(
        database.os,
        "sched_getaffinity",
        lambda _pid: {0, 1, 2, 3, 4},
        raising=False,
    )
    monkeypatch.setattr(database.os, "cpu_count", lambda: 9)

    result = database._cgroup_aware_cpu_count()

    assert result == expected
    assert type(result) is int


@pytest.mark.parametrize(
    "v2_entry",
    [
        "",
        "max 100000\n",
        "100000\n",
        "100000 100000 extra\n",
        "abc 100000\n",
        "100000 xyz\n",
        "0 100000\n",
        "-1 100000\n",
        "100000 0\n",
        "100000 -1\n",
        FileNotFoundError,
        OSError,
        ValueError,
    ],
)
def test_cgroup_cpu_count_v2_unusable_falls_back_to_v1(
    monkeypatch: pytest.MonkeyPatch,
    v2_entry: str | type[Exception],
) -> None:
    _serve_cgroup_files(
        monkeypatch,
        {
            _V2_CPU_MAX: v2_entry,
            _V1_QUOTA: "300000\n",
            _V1_PERIOD: "100000\n",
        },
    )
    monkeypatch.setattr(
        database.os,
        "sched_getaffinity",
        lambda _pid: {0, 1, 2, 3, 4},
        raising=False,
    )
    monkeypatch.setattr(database.os, "cpu_count", lambda: 9)

    assert database._cgroup_aware_cpu_count() == 3


@pytest.mark.parametrize(
    ("quota", "period", "expected"),
    [
        ("1\n", "100000\n", 1),
        ("1\n", "1\n", 1),
        ("50000\n", "100000\n", 1),
        ("150000\n", "100000\n", 1),
        ("200000\n", "100000\n", 2),
        ("32\n", "1\n", 32),
        ("33\n", "1\n", 32),
    ],
)
def test_cgroup_cpu_count_v1_boundaries_and_precedence(
    monkeypatch: pytest.MonkeyPatch,
    quota: str,
    period: str,
    expected: int,
) -> None:
    _serve_cgroup_files(
        monkeypatch,
        {
            _V1_QUOTA: quota,
            _V1_PERIOD: period,
        },
    )
    monkeypatch.setattr(
        database.os,
        "sched_getaffinity",
        lambda _pid: {0, 1, 2, 3, 4},
        raising=False,
    )
    monkeypatch.setattr(database.os, "cpu_count", lambda: 9)

    result = database._cgroup_aware_cpu_count()

    assert result == expected
    assert type(result) is int


@pytest.mark.parametrize(
    "files",
    [
        {_V1_QUOTA: "\n", _V1_PERIOD: "100000\n"},
        {_V1_QUOTA: "0\n", _V1_PERIOD: "100000\n"},
        {_V1_QUOTA: "-1\n", _V1_PERIOD: "100000\n"},
        {_V1_QUOTA: "100000\n", _V1_PERIOD: "0\n"},
        {_V1_QUOTA: "100000\n", _V1_PERIOD: "-1\n"},
        {_V1_QUOTA: "200000\n"},
        {_V1_QUOTA: "bad\n", _V1_PERIOD: "100000\n"},
        {_V1_QUOTA: "200000\n", _V1_PERIOD: "bad\n"},
        {_V1_QUOTA: OSError, _V1_PERIOD: "100000\n"},
        {_V1_QUOTA: "200000\n", _V1_PERIOD: OSError},
        {_V1_QUOTA: "200000\n", _V1_PERIOD: ValueError},
    ],
)
def test_cgroup_cpu_count_v1_unusable_falls_back_to_affinity(
    monkeypatch: pytest.MonkeyPatch,
    files: dict[str, str | type[Exception]],
) -> None:
    _serve_cgroup_files(monkeypatch, files)
    monkeypatch.setattr(
        database.os,
        "sched_getaffinity",
        lambda _pid: {0, 1, 2, 3},
        raising=False,
    )
    monkeypatch.setattr(database.os, "cpu_count", lambda: 9)

    assert database._cgroup_aware_cpu_count() == 4


@pytest.mark.parametrize(
    ("cpus", "expected"),
    [
        (set(), 1),
        ({0}, 1),
        ({2, 5}, 2),
        ({0, 1, 2}, 3),
        (set(range(32)), 32),
        (set(range(64)), 32),
    ],
)
def test_cgroup_cpu_count_affinity_clamping_and_pid(
    monkeypatch: pytest.MonkeyPatch,
    cpus: set[int],
    expected: int,
) -> None:
    _serve_cgroup_files(monkeypatch, {})
    seen_pids: list[int] = []

    def fake_affinity(pid: int) -> set[int]:
        seen_pids.append(pid)
        return cpus

    monkeypatch.setattr(
        database.os,
        "sched_getaffinity",
        fake_affinity,
        raising=False,
    )
    monkeypatch.setattr(database.os, "cpu_count", lambda: 9)

    result = database._cgroup_aware_cpu_count()

    assert result == expected
    assert type(result) is int
    assert seen_pids == [0]


@pytest.mark.parametrize(
    "mode",
    [
        "missing",
        "none",
        AttributeError,
        NotImplementedError,
        OSError,
    ],
)
def test_cgroup_cpu_count_affinity_unavailable_falls_back_to_host_count(
    monkeypatch: pytest.MonkeyPatch,
    mode: str | type[Exception],
) -> None:
    _serve_cgroup_files(monkeypatch, {})
    if isinstance(mode, type):

        def failing_affinity(_pid: int) -> set[int]:
            raise mode("affinity unavailable")

        monkeypatch.setattr(
            database.os,
            "sched_getaffinity",
            failing_affinity,
            raising=False,
        )
    elif mode == "missing":
        monkeypatch.delattr(database.os, "sched_getaffinity", raising=False)
    else:
        monkeypatch.setattr(database.os, "sched_getaffinity", None, raising=False)
    monkeypatch.setattr(database.os, "cpu_count", lambda: 6)

    assert database._cgroup_aware_cpu_count() == 6


@pytest.mark.parametrize(
    ("host_cpus", "expected"),
    [
        (None, 2),
        (0, 2),
        (1, 1),
        (4, 4),
        (32, 32),
        (64, 32),
    ],
)
def test_cgroup_cpu_count_host_fallback_boundaries(
    monkeypatch: pytest.MonkeyPatch,
    host_cpus: int | None,
    expected: int,
) -> None:
    _serve_cgroup_files(monkeypatch, {})
    monkeypatch.delattr(database.os, "sched_getaffinity", raising=False)
    monkeypatch.setattr(database.os, "cpu_count", lambda: host_cpus)

    result = database._cgroup_aware_cpu_count()

    assert result == expected
    assert type(result) is int
