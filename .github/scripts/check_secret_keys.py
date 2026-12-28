"""Check that every Secret of a release holds every key the chart reads.

Usage: ``check_secret_keys.py <namespace>``, with the rendered deployment contract
(``templates/deployment-contract.yaml``) on stdin. It asks the cluster for each
Secret the contract names and prints the names of what is missing, never a value.

A missing key stops a release only when its pod is created. The upgrade from 1.0
deletes the application first, so the key has to be found before that.
"""

from __future__ import annotations

import asyncio
import json
import re
import shutil
import sys

_PAIRED_LINE = re.compile(
    r"\s*(?P<prefix>[a-z0-9-]*)secret-(?P<field>name|keys\.json):\s*(?P<value>\S.*)"
)
# Every release reads these two, so a contract without them is not one.
_ALWAYS_READ = ("application-", "connection-")


def contract_secrets(contract: str) -> dict[str, list[str]]:
    """Map every Secret of the contract to the keys the release reads from it."""
    fields: dict[str, dict[str, str]] = {"name": {}, "keys.json": {}}
    for line in contract.splitlines():
        match = _PAIRED_LINE.fullmatch(line.rstrip())
        if match is None:
            continue
        values = fields[match["field"]]
        if match["prefix"] in values:
            raise ValueError(f"{match['prefix']}secret-{match['field']} appears twice")
        values[match["prefix"]] = json.loads(match["value"])
    names, listed = fields["name"], fields["keys.json"]
    for prefix in _ALWAYS_READ:
        if prefix not in names:
            raise ValueError(f"{prefix}secret-name is absent")

    secrets: dict[str, list[str]] = {}
    for prefix, name in names.items():
        if prefix not in listed:
            raise ValueError(f"{prefix}secret-keys.json is absent")
        keys = json.loads(listed[prefix])
        if not name or not keys or not all(isinstance(key, str) for key in keys):
            raise ValueError(f"{prefix}secret has no name or no keys")
        secrets[name] = sorted({*secrets.get(name, []), *keys})
    return secrets


async def _read_secret(namespace: str, name: str) -> tuple[int, bytes, bytes]:
    process = await asyncio.create_subprocess_exec(
        shutil.which("kubectl") or "kubectl",
        "get",
        "secret",
        name,
        "--namespace",
        namespace,
        "--request-timeout=30s",
        "-o",
        "json",
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    stdout, stderr = await process.communicate()
    return await process.wait(), stdout, stderr


async def missing(namespace: str, secrets: dict[str, list[str]]) -> list[str]:
    """Say which Secrets cannot be read and which keys are absent or empty."""
    problems: list[str] = []
    for name, keys in secrets.items():
        status, stdout, stderr = await _read_secret(namespace, name)
        if status != 0:
            reason = stderr.decode("utf-8", errors="replace").strip()
            problems.append(f"Secret '{name}' cannot be read: {reason}")
            continue
        data = json.loads(stdout).get("data") or {}
        problems.extend(
            f"Secret '{name}' is missing non-empty key '{key}'."
            for key in keys
            if not data.get(key)
        )
    return problems


def main(argv: list[str]) -> int:
    if len(argv) != 2 or not argv[1]:
        print(
            "Usage: check_secret_keys.py <namespace> < deployment-contract.yaml",
            file=sys.stderr,
        )
        return 2
    try:
        secrets = contract_secrets(sys.stdin.read())
        problems = asyncio.run(missing(argv[1], secrets))
    except ValueError as error:
        print(f"::error::The check could not run: {error}", file=sys.stderr)
        return 1
    for problem in problems:
        print(f"::error::{problem}", file=sys.stderr)
    if problems:
        return 1
    print(f"Every key of the {len(secrets)} Secrets of the release is present.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
