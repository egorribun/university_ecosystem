"""Exercise the PowerShell visual wrapper with a fake external Docker command."""

from __future__ import annotations

import json
import os
import shutil
import stat
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
POWERSHELL = shutil.which("pwsh")
IMAGE_PREFIX = "mcr.microsoft.com/playwright:v"
VOLUME_MOUNT = "university-ecosystem-visual-node-modules:/work/frontend/node_modules"


@pytest.mark.skipif(POWERSHELL is None, reason="PowerShell 7 (pwsh) is unavailable")
@pytest.mark.parametrize(
    "exit_codes",
    [(0, 0), (17, 0), (125, 0), (0, 17), (0, 125)],
    ids=["pass", "install-17", "install-125", "suite-17", "suite-125"],
)
@pytest.mark.parametrize("update", [False, True], ids=["verify", "update"])
def test_visual_wrapper_isolates_modules_and_preserves_docker_exit(
    tmp_path: Path, exit_codes: tuple[int, int], update: bool
) -> None:
    assert POWERSHELL is not None
    git = shutil.which("git")
    assert git is not None, "The wrapper requires Git"
    project = tmp_path / "project with spaces"
    project.mkdir()
    subprocess.run(  # noqa: S603 - initialize only the owned temporary repository
        [git, "init", "--quiet", str(project)], check=True, capture_output=True
    )
    script = project / "run-docker-visual-tests.ps1"
    shutil.copy2(ROOT / "scripts" / script.name, script)

    fake_bin = tmp_path / "fake bin"
    fake_bin.mkdir()
    command_log = tmp_path / "docker-arguments.jsonl"
    fake_script = fake_bin / "record_docker.py"
    fake_script.write_text(
        "import json, os, sys\n"
        "from pathlib import Path\n"
        "log = Path(os.environ['FAKE_DOCKER_LOG'])\n"
        "calls = log.read_text(encoding='utf-8').splitlines() if log.exists() else []\n"
        "with log.open('a', encoding='utf-8') as handle:\n"
        "    handle.write(json.dumps(sys.argv[1:]) + '\\n')\n"
        "sys.exit(int(os.environ['FAKE_DOCKER_EXITS'].split(',')[len(calls)]))\n",
        encoding="utf-8",
    )
    if os.name == "nt":
        executable = fake_bin / "docker.cmd"
        executable.write_text(
            '@echo off\n"%FAKE_DOCKER_PYTHON%" "%FAKE_DOCKER_SCRIPT%" %*\n'
            "exit /b %ERRORLEVEL%\n",
            encoding="utf-8",
        )
    else:
        executable = fake_bin / "docker"
        executable.write_text(
            '#!/bin/sh\nexec "$FAKE_DOCKER_PYTHON" "$FAKE_DOCKER_SCRIPT" "$@"\n',
            encoding="utf-8",
        )
        executable.chmod(stat.S_IRUSR | stat.S_IWUSR | stat.S_IXUSR)

    environment = os.environ.copy()
    environment.update(
        {
            "PATH": os.pathsep.join((str(fake_bin), environment.get("PATH", ""))),
            "FAKE_DOCKER_PYTHON": sys.executable,
            "FAKE_DOCKER_SCRIPT": str(fake_script),
            "FAKE_DOCKER_LOG": str(command_log),
            "FAKE_DOCKER_EXITS": ",".join(str(code) for code in exit_codes),
            # -NoProfile still uses the .NET startup cache on Unix.
            "XDG_CACHE_HOME": str(tmp_path / "powershell-cache"),
        }
    )
    completed = subprocess.run(  # noqa: S603 - actual wrapper, isolated fake Docker
        [
            POWERSHELL,
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-File",
            str(script),
            *(["-Update"] if update else []),
        ],
        cwd=project,
        env=environment,
        capture_output=True,
        text=True,
        errors="replace",
        check=False,
        timeout=30,
    )

    calls = [
        json.loads(line)
        for line in command_log.read_text(encoding="utf-8").splitlines()
    ]
    install_exit, suite_exit = exit_codes
    assert len(calls) == (1 if install_exit else 2)
    image_index = calls[0].index(
        next(arg for arg in calls[0] if arg.startswith(IMAGE_PREFIX))
    )
    container = calls[0][: image_index + 1]
    assert container[:4] == ["run", "--rm", "--init", "--ipc=host"]
    assert "-it" not in container
    mounts = [
        container[index + 1]
        for index, arg in enumerate(container)
        if arg in {"-v", "--mount"}
    ]
    assert mounts == [
        f"{str(project).replace('/', chr(92))}:/work",
        "type=tmpfs,destination=/work/node_modules",
        VOLUME_MOUNT,
    ]
    environment_flags = [
        container[index + 1] for index, arg in enumerate(container) if arg == "-e"
    ]
    assert environment_flags == [
        "CI=true",
        "VISUAL_LINUX_E2E=true",
        "SKIP_WASM_BUILD=1",
        "NODE_OPTIONS=--dns-result-order=ipv4first",
        "ROLLDOWN_WORKER_THREADS=2",
        "FRONTEND_BUILD_MAX_RSS_MB=2048",
        "FRONTEND_BUILD_MAX_OLD_SPACE_MB=1536",
    ]
    assert container[container.index("-w") + 1] == "/work/frontend"
    assert calls[0][image_index + 1 :] == ["npm", "ci", "--no-audit", "--no-fund"]
    if not install_exit:
        assert calls[1][: image_index + 1] == container
        assert calls[1][image_index + 1 :] == [
            "npx",
            "playwright",
            "test",
            "tests/e2e/visual.spec.ts",
            "--project=chromium",
            "--reporter=list,html",
            *(["--update-snapshots"] if update else []),
        ]
    expected_exit = install_exit or suite_exit
    assert completed.returncode == expected_exit, completed.stdout + completed.stderr
    assert ("Visual command finished." in completed.stdout) == (expected_exit == 0)
