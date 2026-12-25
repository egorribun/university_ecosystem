"""Client address through the kind chain: client, Envoy, gateway, backend.

Rate limits and the lockout by email and address are keyed by what the backend's
``resolve_client_ip`` returns. The cases are shared with the Go gateway test
(``services/gateway/cmd/gateway/client_ip_chain_test.go``), which proves the
gateway really sends each ``backend_xff`` given here.
"""

from __future__ import annotations

import ipaddress
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
import yaml
from starlette.requests import Request

from app.core.ratelimit import utils

ROOT = Path(__file__).resolve().parents[1]
CHAIN = json.loads(
    (ROOT / "services/gateway/cmd/gateway/testdata/client_ip_chain.json").read_text(
        encoding="utf-8"
    )
)
VALUES = yaml.safe_load(
    (ROOT / "deploy/kind/values-kind.yaml").read_text(encoding="utf-8")
)


def _ipv4(cidrs: list[str]) -> list[str]:
    return [cidr for cidr in cidrs if ipaddress.ip_network(cidr).version == 4]


def _resolve(
    monkeypatch: pytest.MonkeyPatch, trusted: list[str], peer: str, xff: str
) -> str:
    monkeypatch.setattr(
        utils, "settings", SimpleNamespace(trusted_proxies_list=trusted)
    )
    headers = [(b"x-forwarded-for", xff.encode("ascii"))] if xff else []
    request = Request({"type": "http", "headers": headers, "client": (peer, 45678)})
    return utils.resolve_client_ip(request)


def test_the_kind_profile_trusts_the_addresses_the_cases_use() -> None:
    gateway = VALUES["gateway"]["config"]["trustedProxies"]
    backend = VALUES["backend"]["config"]["trustedProxies"]

    assert gateway == _ipv4(CHAIN["gateway_trusted_proxies"])
    assert backend == _ipv4(CHAIN["backend_trusted_proxies"])


@pytest.mark.parametrize("case", CHAIN["cases"], ids=lambda case: case["name"])
def test_backend_sees_the_real_client_address(
    monkeypatch: pytest.MonkeyPatch, case: dict[str, Any]
) -> None:
    peer = case["peer"]
    if case["via"] == "gateway":
        version = "ipv6" if ":" in peer else "ipv4"
        peer = CHAIN["gateway_pod"][version]
    trusted = [
        *VALUES["backend"]["config"]["trustedProxies"],
        *(
            cidr
            for cidr in CHAIN["backend_trusted_proxies"]
            if ipaddress.ip_network(cidr).version == 6
        ),
    ]

    assert _resolve(monkeypatch, trusted, peer, case["backend_xff"]) == case["client"]
