"""The production deploy guides' generator and runbook lines do what the guides say.

``docs/DEPLOY.md`` and ``docs/DEPLOY.en.md`` hand the operator a script that writes
every secret file and ``.env``, and a command that keeps the partitions of the audit
and notification tables alive. These contracts run that script and check that command
against the stack it targets, so a documented equality or schedule cannot drift from
what an operator actually gets.
"""

from __future__ import annotations

import asyncio
import os
import re
import shutil
from collections.abc import Callable
from pathlib import Path
from typing import NamedTuple

import pytest

from tests.test_production_compose_deployment import DOCUMENTED_FILES, ROOT, _model

_DOCUMENTS = ("DEPLOY.md", "DEPLOY.en.md")
_FENCED_BASH = re.compile(r"```bash\n(.*?)\n```", re.DOTALL)
_BASELINE = ROOT / "alembic" / "versions" / "202611020000_mvp_baseline.py"
_MINIMUM_SECRET_LENGTH = 32


def _generator_script(document: str) -> str:
    text = (ROOT / "docs" / document).read_text(encoding="utf-8")
    scripts = [
        block
        for block in _FENCED_BASH.findall(text)
        if block.startswith("set -eu") and "openssl genrsa" in block
    ]
    assert len(scripts) == 1, f"{document} must contain exactly one secret generator"
    return scripts[0]


class _Generated(NamedTuple):
    env_value: bytes
    hub_file: bytes
    token_file: bytes


def _run_generator(tmp_path: Path, script: str) -> _Generated:
    """Run the guide's script as written, with its secret directory inside `tmp_path`."""
    bash = shutil.which("bash")
    assert bash is not None, "the generator needs bash and openssl on PATH"
    secrets = tmp_path / "secrets"
    environment = {
        key: os.environ[key]
        for key in ("PATH", "SYSTEMROOT", "TEMP", "TMP", "HOME", "USERPROFILE")
        if key in os.environ
    }
    environment["S"] = secrets.as_posix()

    async def run() -> tuple[int | None, bytes]:
        process = await asyncio.create_subprocess_exec(
            bash,
            "-c",
            script,
            cwd=tmp_path,
            env=environment,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        _, stderr = await asyncio.wait_for(process.communicate(), timeout=180)
        return process.returncode, stderr

    returncode, stderr = asyncio.run(run())
    assert returncode == 0, stderr.decode("utf-8", errors="replace")[-3000:]
    dotenv = dict(
        line.partition("=")[::2]
        for line in (tmp_path / ".env").read_text(encoding="utf-8").splitlines()
    )
    return _Generated(
        dotenv["WS_HUB_INTERNAL_SECRET"].encode("utf-8"),
        (secrets / "ws_hub_internal_secret").read_bytes(),
        (secrets / "internal_auth_token").read_bytes(),
    )


def _is_one_strong_value(generated: _Generated) -> bool:
    return (
        len(generated.env_value) >= _MINIMUM_SECRET_LENGTH
        and generated.env_value == generated.hub_file == generated.token_file
    )


def _replace_once(script: str, old: str, new: str) -> str:
    assert script.count(old) == 1, f"the guide no longer contains exactly one {old!r}"
    return script.replace(old, new)


@pytest.mark.parametrize("document", _DOCUMENTS)
def test_the_generated_internal_secret_is_one_byte_identical_value(
    tmp_path: Path, document: str
) -> None:
    """`.env`, `ws_hub_internal_secret` and `internal_auth_token` carry the same bytes."""
    generated = _run_generator(tmp_path, _generator_script(document))

    assert len(generated.env_value) >= _MINIMUM_SECRET_LENGTH
    assert generated.hub_file == generated.env_value
    assert generated.token_file == generated.env_value


@pytest.mark.parametrize(
    ("old", "new"),
    [
        pytest.param(
            'put internal_auth_token "$WS_HUB_INTERNAL_SECRET"',
            'put internal_auth_token "$(rand 64)"',
            id="internal_auth_token-file",
        ),
        pytest.param(
            'put ws_hub_internal_secret "$WS_HUB_INTERNAL_SECRET"',
            'put ws_hub_internal_secret "$(rand 64)"',
            id="ws_hub_internal_secret-file",
        ),
        pytest.param(
            "WS_HUB_INTERNAL_SECRET=$WS_HUB_INTERNAL_SECRET\n",
            "WS_HUB_INTERNAL_SECRET=$(rand 64)\n",
            id="env-entry",
        ),
    ],
)
def test_a_script_that_splits_the_internal_secret_is_detected(
    tmp_path: Path, old: str, new: str
) -> None:
    """Negative control: breaking any one of the three places fails the equality check."""
    script = _replace_once(_generator_script("DEPLOY.md"), old, new)

    generated = _run_generator(tmp_path, script)

    assert not _is_one_strong_value(generated)


def _baseline_last_partition_month() -> str:
    months = re.findall(
        r"CREATE TABLE public\.\w+_(\d{4})_(\d{2}) PARTITION OF",
        _BASELINE.read_text(encoding="utf-8"),
    )
    assert months, "the baseline no longer creates monthly partitions"
    return max(f"{year}-{month}" for year, month in months)


_PARTITION_HEADING = {
    "DEPLOY.md": "### Обслуживание партиций",
    "DEPLOY.en.md": "### Partition maintenance",
}
_PARTITION_COMMAND = re.compile(
    r"docker compose --profile prod((?: -f docker-compose[\w.-]*\.yml)+)"
    r" run --rm -T migrations python -m app\.services\.partition_manager"
)


def _partition_runbook_problems(document: str, text: str) -> list[str]:
    heading = _PARTITION_HEADING[document]
    if heading not in text:
        return ["the partition maintenance section is missing"]
    section = text.split(heading, 1)[1].split("\n## ", 1)[0]
    problems: list[str] = []
    match = _PARTITION_COMMAND.search(section)
    if match is None:
        problems.append("the one-off partition maintenance command is missing")
    elif tuple(re.findall(r"-f (\S+)", match.group(1))) != DOCUMENTED_FILES:
        problems.append("the command does not use the documented Compose files")
    if _baseline_last_partition_month() not in section:
        problems.append("the last baseline partition month is not stated")
    return problems


@pytest.mark.parametrize("document", _DOCUMENTS)
def test_the_guides_document_how_to_run_recurring_partition_maintenance(
    document: str,
) -> None:
    text = (ROOT / "docs" / document).read_text(encoding="utf-8")

    assert _partition_runbook_problems(document, text) == []


@pytest.mark.parametrize(
    ("mutate", "expected"),
    [
        pytest.param(
            lambda text: text.replace(
                " run --rm -T migrations", " run --rm migrations"
            ),
            "command is missing",
            id="no-tty-flag",
        ),
        pytest.param(
            lambda text: text.replace(
                "-f docker-compose.prod-tls.yml run --rm -T", "run --rm -T"
            ),
            "documented Compose files",
            id="other-compose-files",
        ),
        pytest.param(
            lambda text: text.replace(_baseline_last_partition_month(), "2099-01"),
            "last baseline partition month",
            id="stale-horizon",
        ),
        pytest.param(
            lambda text: text.replace("### Partition maintenance", "### Maintenance"),
            "section is missing",
            id="no-section",
        ),
    ],
)
def test_a_runbook_that_drifts_from_the_stack_is_reported(
    mutate: Callable[[str], str], expected: str
) -> None:
    """Negative control: each drift the check exists for yields a problem."""
    text = (ROOT / "docs" / "DEPLOY.en.md").read_text(encoding="utf-8")
    mutated = mutate(text)
    assert mutated != text

    problems = _partition_runbook_problems("DEPLOY.en.md", mutated)

    assert any(expected in problem for problem in problems), problems


def test_the_documented_one_off_run_is_the_step_the_migrations_service_runs(
    tmp_path: Path,
) -> None:
    """The cron line repeats exactly what the stack's own `migrations` service does."""
    model, _ = _model(tmp_path, DOCUMENTED_FILES)
    migrations = model["services"]["migrations"]

    assert "python -m app.services.partition_manager" in " ".join(migrations["command"])
    assert not migrations.get("entrypoint")
