"""Only the local stand is ever loaded: every entry of the tooling refuses others."""

from __future__ import annotations

import asyncio
import http.client
import json
import os
import shutil
import sys
from pathlib import Path

import pytest

from scripts.loadtest import cli, preflight, probe, seed, targets
from tests.test_ws_load_preflight import _check_by_name, _fake_probes

ROOT = Path(__file__).resolve().parents[1]
CASES = json.loads(
    (
        ROOT / "tests" / "performance" / "ws_load" / "helpers" / "target_cases.json"
    ).read_text(encoding="utf-8")
)
LOCAL = CASES["local"]
REFUSED = CASES["refused"]
FOREIGN = "http://api.example.com"


@pytest.mark.parametrize("authority", LOCAL)
def test_the_local_stand_is_accepted(authority: str) -> None:
    for scheme in ("http", "ws"):
        url = f"{scheme}://{authority}"
        assert targets.require_local_url(url, {scheme}, "URL") == url


@pytest.mark.parametrize("authority", REFUSED)
def test_everything_else_is_refused_without_quoting_it(authority: str) -> None:
    with pytest.raises(targets.TargetError) as caught:
        targets.require_local_url(f"http://{authority}", {"http"}, "API_BASE_URL")
    assert str(caught.value) == (
        "API_BASE_URL must be a http URL of the local stand "
        "(localhost, 127.0.0.0/8 or [::1], without user info)"
    )


@pytest.mark.parametrize("authority", REFUSED)
def test_seed_and_probe_refuse_on_their_own(authority: str) -> None:
    for scheme in ("http", "https"):
        with pytest.raises(seed.SeedError, match="local stand"):
            seed.HttpTransport(f"{scheme}://{authority}")
    with pytest.raises(probe.ProbeError, match="local stand"):
        probe.make_fetcher(f"http://{authority}/metrics")


class _Redirect:
    status = 302

    def __init__(self) -> None:
        self.msg = http.client.HTTPMessage()
        self.msg["Location"] = f"{FOREIGN}/next"

    def read(self, _limit: int) -> bytes:
        return b""


def _redirecting_connections(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    opened: list[str] = []

    class Connection:
        def __init__(self, host: str, port: int | None, timeout: float) -> None:
            opened.append(host)

        def request(self, *_args: object, **_kwargs: object) -> None:
            return None

        def getresponse(self) -> _Redirect:
            return _Redirect()

        def close(self) -> None:
            return None

    monkeypatch.setattr(http.client, "HTTPConnection", Connection)
    return opened


def test_no_redirect_and_no_environment_proxy_leads_away(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "ALL_PROXY"):
        monkeypatch.setenv(name, "http://proxy.example.com:3128")
    opened = _redirecting_connections(monkeypatch)
    seeder = seed.Seeder(seed.HttpTransport("http://127.0.0.1:18000"), "r1")

    with pytest.raises(seed.SeedError, match="HTTP 302"):
        seeder.create_user(0)
    with pytest.raises(probe.ProbeError, match="HTTP 302"):
        probe.make_fetcher("http://127.0.0.1:19108/metrics")()

    assert opened == ["127.0.0.1", "127.0.0.1"]


@pytest.mark.parametrize("name", sorted(targets.TARGET_SCHEMES))
def test_preflight_fails_on_a_foreign_target_in_the_environment(name: str) -> None:
    scheme = "ws" if name == "WS_URL" else "http"
    result = preflight.run_preflight(
        scenario="steady_fanout",
        profile="smoke",
        project="ue-wsload-t1",
        probes=_fake_probes(env={name: f"{scheme}://lab.example.com:8000"}),
    )
    check = _check_by_name(result, "targets")
    assert check["status"] == "fail"
    assert name in check["detail"]
    assert "example.com" not in check["detail"]
    assert result["ok"] is False


def test_preflight_accepts_local_targets() -> None:
    env = {
        "API_BASE_URL": "http://127.0.0.1:18000",
        "WS_URL": "ws://localhost:8083",
        "WS_LOAD_METRICS_URL": "http://[::1]:19108/metrics",
    }
    result = preflight.run_preflight(
        scenario="steady_fanout",
        profile="smoke",
        project="ue-wsload-t2",
        probes=_fake_probes(env=env),
    )
    assert _check_by_name(result, "targets")["status"] == "ok"


def _target_args(**foreign: str) -> list[str]:
    values = {
        "--api-base-url": "http://127.0.0.1:18000",
        "--ws-url": "ws://127.0.0.1:8083",
        "--metrics-url": "http://127.0.0.1:19108/metrics",
        **{f"--{key.replace('_', '-')}": value for key, value in foreign.items()},
    }
    return ["targets", *(part for pair in values.items() for part in pair)]


def test_targets_command_checks_all_three(capsys: pytest.CaptureFixture[str]) -> None:
    assert cli.main(_target_args()) == cli.EXIT_OK
    for key, value in (
        ("api_base_url", FOREIGN),
        ("ws_url", "ws://hub.example.com"),
        ("metrics_url", "http://10.0.0.1/metrics"),
    ):
        assert cli.main(_target_args(**{key: value})) == cli.EXIT_INVALID
        assert "local stand" in capsys.readouterr().err


def _bash() -> str:
    if sys.platform != "win32":
        return shutil.which("bash") or "bash"
    # The bash on PATH may be the WSL launcher; the runner needs Git Bash.
    git = shutil.which("git")
    assert git is not None
    return next(
        str(root / "bin" / "bash.exe")
        for root in Path(git).resolve().parents
        if (root / "usr" / "bin" / "bash.exe").is_file()
    )


async def _run_runner(env: dict[str, str], *args: str) -> tuple[int | None, str]:
    process = await asyncio.create_subprocess_exec(
        _bash(),
        "scripts/loadtest/run_scenario.sh",
        *args,
        cwd=ROOT,
        env=env,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.PIPE,
    )
    _, stderr = await asyncio.wait_for(process.communicate(), timeout=120)
    return process.returncode, stderr.decode("utf-8", errors="replace")


@pytest.mark.parametrize(
    ("name", "url", "refused"),
    [
        ("API_BASE_URL", FOREIGN, True),
        ("WS_URL", "ws://127.0.0.1.example.com", True),
        ("WS_LOAD_METRICS_URL", "http://2130706433/metrics", True),
        ("API_BASE_URL", "http://[::1]:18000", False),
    ],
)
def test_the_runner_refuses_before_it_creates_anything(
    tmp_path: Path, name: str, url: str, refused: bool
) -> None:
    env = {
        **os.environ,
        "LOADTEST_PYTHON": Path(sys.executable).as_posix(),
        "API_BASE_URL": "http://127.0.0.1:18000",
        "WS_URL": "ws://127.0.0.1:8083",
        "WS_LOAD_METRICS_URL": "http://127.0.0.1:19108/metrics",
        # Without the confirmation the runner stops right after the target check.
        "WS_LOAD_DISPOSABLE_TARGET_CONFIRMATION": "",
        name: url,
    }
    out_root = tmp_path / "out"
    returncode, stderr = asyncio.run(
        _run_runner(
            env,
            "--scenario",
            "steady_fanout",
            "--run-id",
            "t1",
            "--out-root",
            out_root.as_posix(),
        )
    )
    assert returncode == 2
    assert ("local stand" in stderr) is refused
    assert ("WS_LOAD_DISPOSABLE_TARGET_CONFIRMATION" in stderr) is not refused
    assert not out_root.exists()
