"""Temporal verifies JWT signing keys only over TLS from the internal edge.

Temporal's claim mapper trusts whatever keys its JWKS source returns, so the
source must be an https URL whose certificate chains to a trust anchor that
Temporal itself receives. Both Compose stacks serve that URL from Caddy's
internal TLS listener (caddy:8443) and copy only the public root certificate
into a read-only volume. The caddy_data volume also holds the CA private key,
so Temporal must never mount it.
"""

from __future__ import annotations

import copy
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
TEMPORAL_ENTRYPOINT = ROOT / "services" / "temporal" / "entrypoint.sh"
TEMPORAL_CONFIG = ROOT / "services" / "temporal" / "config.yaml"
JWKS_URL = "https://caddy:8443/.well-known/jwks.json"
COMPOSE_STACKS = {
    "docker-compose.yml": ROOT / "docker-compose.yml",
    "docker-compose.full.yml": ROOT / "docker-compose.full.yml",
}


def _compose(relative_path: str) -> dict:
    # Compose merge tags are not YAML; the sibling compose contracts strip them the same way.
    source = COMPOSE_STACKS[relative_path].read_text(encoding="utf-8")
    return yaml.safe_load(source.replace("!override", "").replace("!reset", ""))


def _volume_sources(service: dict) -> set[str]:
    sources: set[str] = set()
    for volume in service.get("volumes", []):
        if isinstance(volume, str):
            sources.add(volume.split(":", 1)[0])
        else:
            sources.add(str(volume.get("source", "")))
    return sources


def _dependency_conditions(service: dict) -> dict[str, str]:
    return {
        name: (spec or {}).get("condition", "")
        for name, spec in service.get("depends_on", {}).items()
    }


def _assert_ca_exporter_confinement(exporter: dict) -> None:
    """Keep permission to read Caddy's private directory narrowly bounded."""
    assert exporter["user"] == "0:0"
    assert exporter["network_mode"] == "none"
    assert exporter["read_only"] is True
    assert exporter["cap_drop"] == ["ALL"]
    assert exporter["cap_add"] == ["DAC_READ_SEARCH"]
    assert exporter["security_opt"] == ["no-new-privileges:true"]


@pytest.mark.parametrize("relative_path", COMPOSE_STACKS)
def test_ca_exporter_has_only_the_read_search_capability(relative_path: str) -> None:
    _assert_ca_exporter_confinement(
        _compose(relative_path)["services"]["temporal-jwks-ca"]
    )


@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("user", "1000:1000"),
        ("network_mode", "bridge"),
        ("read_only", False),
        ("cap_drop", []),
        ("cap_add", []),
        ("cap_add", ["DAC_OVERRIDE"]),
        ("cap_add", ["DAC_READ_SEARCH", "SYS_ADMIN"]),
        ("security_opt", []),
    ],
)
def test_ca_exporter_confinement_rejects_missing_or_extra_privilege(
    key: str, value: object
) -> None:
    exporter = copy.deepcopy(
        _compose("docker-compose.full.yml")["services"]["temporal-jwks-ca"]
    )
    exporter[key] = value
    with pytest.raises(AssertionError):
        _assert_ca_exporter_confinement(exporter)


def test_temporal_config_fetches_keys_from_rendered_url_and_uses_default_authorizer() -> (
    None
):
    config = yaml.safe_load(TEMPORAL_CONFIG.read_text(encoding="utf-8"))
    authorization = config["global"]["authorization"]
    assert authorization["jwtKeyProvider"]["keySourceURIs"] == ["${TEMPORAL_JWKS_URL}"]
    assert authorization["claimMapper"] == "default"
    assert authorization["authorizer"] == "default"


@pytest.mark.parametrize(
    "jwks_url",
    [
        "http://backend:8000/.well-known/jwks.json",
        "https:/caddy/.well-known/jwks.json",
        "caddy:8443/.well-known/jwks.json",
        "https://caddy:8443/a|b",
        "https://caddy:8443/a b",
    ],
)
def test_temporal_entrypoint_refuses_to_start_without_an_https_jwks_url(
    jwks_url: str, tmp_path: Path
) -> None:
    """Plain HTTP, scheme-less or unsafe JWKS URLs exit before temporal-server runs."""
    shell = shutil.which("sh")
    assert shell, "POSIX sh is required to exercise the Temporal entrypoint"
    env = {
        "PATH": os.environ.get("PATH", ""),
        "POSTGRES_USER": "temporal",
        "POSTGRES_PWD": tmp_path.name,
        "TEMPORAL_JWKS_URL": jwks_url,
        "TEMPORAL_JWKS_CA_FILE": str(tmp_path / "missing-root.crt"),
    }
    result = subprocess.run(  # noqa: S603 - fixed shell running the repository entrypoint
        [shell, str(TEMPORAL_ENTRYPOINT)],
        capture_output=True,
        env=env,
        check=False,
        timeout=30,
    )
    assert result.returncode != 0
    assert b"temporal-server" not in result.stdout


def _strip_shell_comment(line: str) -> str:
    in_single = False
    in_double = False
    escaped = False
    for index, char in enumerate(line):
        if escaped:
            escaped = False
            continue
        if char == "\\" and not in_single:
            escaped = True
            continue
        if char == "'" and not in_double:
            in_single = not in_single
            continue
        if char == '"' and not in_single:
            in_double = not in_double
            continue
        if char == "#" and not in_single and not in_double:
            return line[:index]
    return line


def _active_shell_lines(source: str) -> list[str]:
    active: list[str] = []
    for raw_line in source.splitlines():
        cleaned = _strip_shell_comment(raw_line).strip()
        if cleaned:
            active.append(cleaned)
    return active


def _assert_entrypoint_jwks_trust(entrypoint: str) -> None:
    lines = _active_shell_lines(entrypoint)
    active = "\n".join(lines)
    assert (
        'TEMPORAL_JWKS_CA_FILE="${TEMPORAL_JWKS_CA_FILE:-/etc/temporal/jwks-ca/root.crt}"'
        in active
    )
    assert "until [ -s " in active
    assert "${TEMPORAL_JWKS_URL}|${TEMPORAL_JWKS_URL}|g" in active

    export_pattern = re.compile(
        r"(?:^|[;&])\s*export\s+SSL_CERT_FILE=/tmp/temporal-jwks-ca-bundle\.pem(?=\s|$|[;&])"
    )
    export_idx: int | None = None
    tail_parts: list[str] = []
    for index, line in enumerate(lines):
        match = export_pattern.search(line)
        if match is not None:
            export_idx = index
            remainder = line[match.end() :]
            if remainder:
                tail_parts.append(remainder)
            tail_parts.extend(lines[index + 1 :])
            break
    assert export_idx is not None, "Active SSL_CERT_FILE export is required"
    tail = "\n".join(tail_parts)
    assert not re.search(
        r"\bunset\b(?:\s+-[A-Za-z]+)*\s+(?:[^\n;&]*\s)?SSL_CERT_FILE\b",
        tail,
    ), "SSL_CERT_FILE must not be unset after export"
    assert not re.search(
        r"(?:^|[;&\n])\s*(?:export\s+)?SSL_CERT_FILE=",
        tail,
    ), "SSL_CERT_FILE must not be reassigned after export"

    # The renderer must not place the CA private key or the whole Caddy data
    # directory in Temporal's trust path.
    assert "caddy_data" not in active
    assert "/caddy-data" not in active


def _assert_exporter_command(command: str) -> None:
    active = "\n".join(_active_shell_lines(command))
    assert "/caddy-data/caddy/pki/authorities/local/root.crt" in active
    assert "cp " in active
    assert "root.key" not in active
    assert "/out/root.crt" in active


def test_temporal_entrypoint_trusts_only_the_mounted_jwks_root_in_addition_to_system_roots() -> (
    None
):
    entrypoint = TEMPORAL_ENTRYPOINT.read_text(encoding="utf-8")
    _assert_entrypoint_jwks_trust(entrypoint)


@pytest.mark.parametrize(
    "mutated_entrypoint",
    [
        """TEMPORAL_JWKS_CA_FILE="${TEMPORAL_JWKS_CA_FILE:-/etc/temporal/jwks-ca/root.crt}"
until [ -s "${TEMPORAL_JWKS_CA_FILE}" ]; do
  break
done
# export SSL_CERT_FILE=/tmp/temporal-jwks-ca-bundle.pem
sed -e "s|\\${TEMPORAL_JWKS_URL}|${TEMPORAL_JWKS_URL}|g" in > out
""",
        """TEMPORAL_JWKS_CA_FILE="${TEMPORAL_JWKS_CA_FILE:-/etc/temporal/jwks-ca/root.crt}"
until [ -s "${TEMPORAL_JWKS_CA_FILE}" ]; do
  break
done
export SSL_CERT_FILE=/tmp/temporal-jwks-ca-bundle.pem
unset SSL_CERT_FILE
sed -e "s|\\${TEMPORAL_JWKS_URL}|${TEMPORAL_JWKS_URL}|g" in > out
""",
        """TEMPORAL_JWKS_CA_FILE="${TEMPORAL_JWKS_CA_FILE:-/etc/temporal/jwks-ca/root.crt}"
until [ -s "${TEMPORAL_JWKS_CA_FILE}" ]; do
  break
done
export SSL_CERT_FILE=/tmp/temporal-jwks-ca-bundle.pem; unset SSL_CERT_FILE
sed -e "s|\\${TEMPORAL_JWKS_URL}|${TEMPORAL_JWKS_URL}|g" in > out
""",
        """TEMPORAL_JWKS_CA_FILE="${TEMPORAL_JWKS_CA_FILE:-/etc/temporal/jwks-ca/root.crt}"
until [ -s "${TEMPORAL_JWKS_CA_FILE}" ]; do
  break
done
export SSL_CERT_FILE=/tmp/temporal-jwks-ca-bundle.pem
SSL_CERT_FILE=
sed -e "s|\\${TEMPORAL_JWKS_URL}|${TEMPORAL_JWKS_URL}|g" in > out
""",
        """TEMPORAL_JWKS_CA_FILE="${TEMPORAL_JWKS_CA_FILE:-/etc/temporal/jwks-ca/root.crt}"
until [ -s "${TEMPORAL_JWKS_CA_FILE}" ]; do
  break
done
export SSL_CERT_FILE=/tmp/temporal-jwks-ca-bundle.pem
cat /caddy-data/caddy/pki/authorities/local/root.crt
sed -e "s|\\${TEMPORAL_JWKS_URL}|${TEMPORAL_JWKS_URL}|g" in > out
""",
    ],
)
def test_entrypoint_trust_check_rejects_commented_unset_or_caddy_data_lines(
    mutated_entrypoint: str,
) -> None:
    with pytest.raises(AssertionError):
        _assert_entrypoint_jwks_trust(mutated_entrypoint)


def test_entrypoint_trust_check_ignores_commented_caddy_data_reference() -> None:
    entrypoint = (
        'TEMPORAL_JWKS_CA_FILE="${TEMPORAL_JWKS_CA_FILE:-/etc/temporal/jwks-ca/root.crt}"\n'
        'until [ -s "${TEMPORAL_JWKS_CA_FILE}" ]; do\n'
        "  break\n"
        "done\n"
        "export SSL_CERT_FILE=/tmp/temporal-jwks-ca-bundle.pem\n"
        "# Never reference caddy_data or /caddy-data here\n"
        'sed -e "s|\\${TEMPORAL_JWKS_URL}|${TEMPORAL_JWKS_URL}|g" in > out\n'
    )
    _assert_entrypoint_jwks_trust(entrypoint)


@pytest.mark.parametrize(
    "mutated_command",
    [
        '# src=/caddy-data/caddy/pki/authorities/local/root.crt\ncp "$src" /out/root.crt\n',
        'src=/caddy-data/caddy/pki/authorities/local/root.crt\n# cp "$src" /out/root.crt\n',
    ],
)
def test_exporter_command_check_rejects_commented_copy_wiring(
    mutated_command: str,
) -> None:
    with pytest.raises(AssertionError):
        _assert_exporter_command(mutated_command)


@pytest.mark.parametrize("relative_path", COMPOSE_STACKS)
def test_compose_temporal_gets_https_jwks_url_and_only_the_public_root(
    relative_path: str,
) -> None:
    services = _compose(relative_path)["services"]
    temporal = services["temporal"]
    assert temporal["environment"]["TEMPORAL_JWKS_URL"] == JWKS_URL
    assert temporal["entrypoint"] == [
        "/bin/sh",
        "/etc/temporal/entrypoint.sh",
    ]

    trust_mounts = [
        volume
        for volume in temporal["volumes"]
        if isinstance(volume, str)
        and volume.startswith("temporal")
        and ":/etc/temporal/jwks-ca" in volume
    ]
    assert trust_mounts, "Temporal must mount the JWKS trust anchor volume"
    assert trust_mounts[0].endswith(":ro")
    anchor_volume = trust_mounts[0].split(":", 1)[0]

    caddy_data_volumes = {
        name for name in _volume_sources(temporal) if "caddy" in name.lower()
    }
    assert caddy_data_volumes == set(), "Temporal must not mount Caddy's CA state"

    conditions = _dependency_conditions(temporal)
    assert conditions.get("caddy") == "service_started"
    assert conditions.get("temporal-jwks-ca") == "service_completed_successfully"

    exporter = services["temporal-jwks-ca"]
    assert exporter["network_mode"] == "none"
    assert exporter["restart"] == "no"
    assert exporter["depends_on"]["caddy"]["condition"] == "service_started"
    exporter_volumes = exporter["volumes"]
    assert any(
        isinstance(volume, str)
        and volume.endswith(":ro")
        and volume.split(":", 1)[0] in {"caddy_data", "caddy-data"}
        and ":/caddy-data" in volume
        for volume in exporter_volumes
    ), "the exporter reads Caddy's state read-only"
    assert f"{anchor_volume}:/out" in exporter_volumes

    command = "\n".join(exporter["command"])
    _assert_exporter_command(command)

    declared_volumes = _compose(relative_path)["volumes"]
    assert anchor_volume in declared_volumes


@pytest.mark.parametrize("relative_path", COMPOSE_STACKS)
def test_compose_caddy_serves_the_jwks_listener_on_the_temporal_network(
    relative_path: str,
) -> None:
    services = _compose(relative_path)["services"]
    caddy = services["caddy"]
    temporal_networks = set(services["temporal"]["networks"])
    assert temporal_networks & set(caddy["networks"]), (
        "Temporal and Caddy must share a network for the JWKS listener"
    )
    # The internal listener is reachable inside the stack and never published.
    for port in caddy.get("ports", []):
        assert "8443" not in str(port)
