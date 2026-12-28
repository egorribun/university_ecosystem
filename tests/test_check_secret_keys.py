"""The Secret key check of a release finds a gap before a pod needs the key."""

from __future__ import annotations

import asyncio
import base64
import importlib.util
import io
import json
from pathlib import Path
from typing import Any

import pytest

from tests.test_helm_staging_contract import (
    CHART,
    STAGING_VALUES,
    _helm,
    _resolved_staging_args,
)

_SCRIPT = (
    Path(__file__).resolve().parents[1] / ".github" / "scripts" / "check_secret_keys.py"
)
_SPEC = importlib.util.spec_from_file_location("check_secret_keys_candidate", _SCRIPT)
if _SPEC is None or _SPEC.loader is None:
    raise RuntimeError("the Secret key check is unavailable")
_CHECK = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(_CHECK)

# Stands for the content of every Secret, so that a leak of it is recognisable.
_CONTENT = base64.b64encode(b"content-of-a-secret-entry").decode("ascii")


async def _rendered_contract() -> str:
    process = await asyncio.create_subprocess_exec(
        _helm(),
        "template",
        "secret-check",
        str(CHART),
        "--dependency-update=false",
        "--namespace",
        "university-ecosystem",
        "--values",
        str(STAGING_VALUES),
        *_resolved_staging_args(),
        "--set",
        "deploymentContract.enabled=true",
        "--show-only",
        "templates/deployment-contract.yaml",
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=60)
    assert process.returncode == 0, stderr.decode("utf-8", errors="replace")
    return stdout.decode("utf-8")


@pytest.fixture(scope="module")
def contract() -> str:
    return asyncio.run(_rendered_contract())


def _cluster(contract: str) -> dict[str, dict[str, str]]:
    """A cluster that holds exactly what the rendered release reads."""
    return {
        name: dict.fromkeys(keys, _CONTENT)
        for name, keys in _CHECK.contract_secrets(contract).items()
    }


def _run(
    monkeypatch: pytest.MonkeyPatch,
    contract: str,
    cluster: dict[str, dict[str, str]],
    argv: tuple[str, ...] = ("check_secret_keys.py", "campus"),
) -> tuple[int, list[tuple[str, str]]]:
    asked: list[tuple[str, str]] = []

    async def read(namespace: str, name: str) -> tuple[int, bytes, bytes]:
        asked.append((namespace, name))
        if name not in cluster:
            error = f'Error from server (NotFound): secrets "{name}" not found\n'
            return 1, b"", error.encode()
        return 0, json.dumps({"data": cluster[name]}).encode(), b""

    monkeypatch.setattr(_CHECK, "_read_secret", read)
    monkeypatch.setattr(_CHECK.sys, "stdin", io.StringIO(contract))
    return _CHECK.main(list(argv)), asked


def test_the_contract_names_every_secret_of_the_release(contract: str) -> None:
    secrets = _CHECK.contract_secrets(contract)

    assert set(secrets) == {
        "redis-credentials",
        "university-application",
        "university-connections",
        "university-internal-grpc-file-processor-server",
        "university-internal-grpc-gateway-client",
        "university-nats-config",
    }
    assert {"database-url", "migration-database-url", "notifications-database-url"} <= (
        set(secrets["university-connections"])
    )
    assert "jwt-rsa-public-key" in secrets["university-application"]


def test_a_complete_cluster_passes(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    contract: str,
) -> None:
    status, asked = _run(monkeypatch, contract, _cluster(contract))

    assert status == 0
    assert capsys.readouterr().err == ""
    assert sorted(asked) == sorted(("campus", name) for name in _cluster(contract))


def test_a_missing_and_an_empty_key_are_named_and_no_content_is_printed(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    contract: str,
) -> None:
    cluster = _cluster(contract)
    del cluster["university-connections"]["notifications-database-url"]
    cluster["university-application"]["audit-log-secret"] = ""

    status, _asked = _run(monkeypatch, contract, cluster)

    output = capsys.readouterr()
    assert status == 1
    assert output.err.splitlines() == [
        "::error::Secret 'university-application' is missing non-empty key "
        "'audit-log-secret'.",
        "::error::Secret 'university-connections' is missing non-empty key "
        "'notifications-database-url'.",
    ]
    assert _CONTENT not in output.err + output.out


def test_a_secret_that_cannot_be_read_fails_the_check(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    contract: str,
) -> None:
    cluster = _cluster(contract)
    del cluster["university-nats-config"]

    status, _asked = _run(monkeypatch, contract, cluster)

    assert status == 1
    assert "'university-nats-config' cannot be read" in capsys.readouterr().err


_PAIR = (
    '  application-secret-name: "app"\n'
    '  application-secret-keys.json: "[\\"jwt-secret\\"]"\n'
    '  connection-secret-name: "connections"\n'
    '  connection-secret-keys.json: "[\\"database-url\\"]"\n'
)


@pytest.mark.parametrize(
    "text",
    [
        "",
        "kind: ConfigMap\n",
        _PAIR.replace('  connection-secret-name: "connections"\n', ""),
        _PAIR.replace('  connection-secret-keys.json: "[\\"database-url\\"]"\n', ""),
        _PAIR.replace('"[\\"database-url\\"]"', '"[]"'),
        _PAIR.replace('"[\\"database-url\\"]"', '"[1]"'),
        _PAIR.replace('"connections"', '""'),
        _PAIR.replace('"connections"', "not-quoted"),
        _PAIR + '  connection-secret-name: "other"\n',
    ],
)
def test_input_that_is_not_a_contract_fails_before_the_cluster_is_asked(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], text: str
) -> None:
    status, asked = _run(monkeypatch, text, {})

    assert (status, asked) == (1, [])
    assert capsys.readouterr().err.startswith("::error::The check could not run")


def test_two_entries_of_one_secret_join_their_keys() -> None:
    shared = _PAIR.replace('"connections"', '"app"')

    assert _CHECK.contract_secrets(shared) == {"app": ["database-url", "jwt-secret"]}


@pytest.mark.parametrize("argv", [("check",), ("check", ""), ("check", "a", "b")])
def test_the_namespace_is_required(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    argv: tuple[str, ...],
) -> None:
    status, asked = _run(monkeypatch, _PAIR, {}, argv)

    assert (status, asked) == (2, [])
    assert "Usage:" in capsys.readouterr().err


def test_the_cluster_is_asked_for_one_named_secret_at_a_time(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[tuple[Any, ...]] = []

    class _Process:
        async def communicate(self) -> tuple[bytes, bytes]:
            return b'{"data": {}}', b""

        async def wait(self) -> int:
            return 0

    async def spawn(*argv: str, **_options: Any) -> _Process:
        calls.append(argv)
        return _Process()

    monkeypatch.setattr(_CHECK.shutil, "which", lambda name: f"/tools/{name}")
    monkeypatch.setattr(_CHECK.asyncio, "create_subprocess_exec", spawn)

    result = asyncio.run(_CHECK._read_secret("campus", "university-connections"))

    assert result == (0, b'{"data": {}}', b"")
    assert calls == [
        (
            "/tools/kubectl",
            "get",
            "secret",
            "university-connections",
            "--namespace",
            "campus",
            "--request-timeout=30s",
            "-o",
            "json",
        )
    ]
