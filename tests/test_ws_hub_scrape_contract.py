"""Prometheus scrapes ws-hub over the ``internal`` network and nowhere else.

The metrics listener binds the name ``ws-hub-metrics``, a network alias that
exists on ``internal`` only, so Docker resolves it to the address of that
network. ws-hub's other networks cannot reach the unauthenticated endpoint.
"""

from __future__ import annotations

import asyncio
import copy
import re
from pathlib import Path
from typing import TYPE_CHECKING, Any

import pytest
import yaml

from app.api.internal import INTERNAL_ROUTE_PREFIXES
from app.core.internal_access import (
    PRESENCE_CALLBACK_PATH,
    ROOM_JOIN_CALLBACK_PATH,
    InternalAccessMiddleware,
)
from tests.test_s3_cutover_compose_contract import _compose

if TYPE_CHECKING:
    from collections.abc import MutableMapping

ROOT = Path(__file__).resolve().parents[1]
PROMETHEUS_CONFIG = ROOT / "infrastructure" / "observability" / "prometheus.yml"
WS_HUB_METRICS_PORT = 9108
# Resolves only on the internal network: see the module docstring.
METRICS_ENDPOINT = f"ws-hub-metrics:{WS_HUB_METRICS_PORT}"


def _network_names(service: dict[str, Any]) -> set[str]:
    configured = service.get("networks") or []
    return set(configured if isinstance(configured, list) else configured.keys())


def _networks_with_alias(service: dict[str, Any], alias: str) -> set[str]:
    configured = service.get("networks")
    if not isinstance(configured, dict):
        return set()
    return {
        name
        for name, options in configured.items()
        if alias in ((options or {}).get("aliases") or [])
    }


def _publishes_port(service: dict[str, Any], target_port: int) -> bool:
    target = str(target_port)
    for entry in service.get("ports") or []:
        if isinstance(entry, dict):
            if (
                str(entry.get("target")) == target
                or str(entry.get("published")) == target
            ):
                return True
        elif isinstance(entry, str):
            spec = entry.split("/", 1)[0]
            if spec.startswith("[") and "]:" in spec:
                spec = spec.split("]:", 1)[1]
            if target in spec.split(":"):
                return True
    return False


def _merge_compose(base: dict[str, Any], overlay: dict[str, Any]) -> dict[str, Any]:
    merged = copy.deepcopy(base)
    if not isinstance(merged.get("networks"), dict):
        merged["networks"] = {}
    for network_name, network_config in (overlay.get("networks") or {}).items():
        merged["networks"][network_name] = copy.deepcopy(network_config)

    if not isinstance(merged.get("services"), dict):
        merged["services"] = {}
    for service_name, overlay_service in (overlay.get("services") or {}).items():
        if not isinstance(overlay_service, dict):
            continue
        if service_name not in merged["services"]:
            merged["services"][service_name] = copy.deepcopy(overlay_service)
            continue
        base_service = merged["services"][service_name]
        overlay_env = overlay_service.get("environment")
        if isinstance(overlay_env, dict):
            if not isinstance(base_service.get("environment"), dict):
                base_service["environment"] = {}
            base_service["environment"].update(copy.deepcopy(overlay_env))
        if "networks" in overlay_service:
            overlay_nets = overlay_service["networks"]
            base_nets = base_service.get("networks")
            if isinstance(overlay_nets, list) and isinstance(base_nets, list):
                base_service["networks"] = list(
                    dict.fromkeys([*base_nets, *overlay_nets])
                )
            elif isinstance(overlay_nets, dict) or isinstance(base_nets, dict):
                base_map: dict[str, Any] = (
                    copy.deepcopy(base_nets)
                    if isinstance(base_nets, dict)
                    else dict.fromkeys(base_nets or [])
                )
                overlay_map: dict[str, Any] = (
                    copy.deepcopy(overlay_nets)
                    if isinstance(overlay_nets, dict)
                    else dict.fromkeys(overlay_nets or [])
                )
                base_map.update(overlay_map)
                base_service["networks"] = base_map
            else:
                base_service["networks"] = copy.deepcopy(overlay_nets)
        if "ports" in overlay_service:
            overlay_ports = overlay_service["ports"]
            base_ports = base_service.get("ports")
            if isinstance(overlay_ports, list) and isinstance(base_ports, list):
                base_service["ports"] = [*base_ports, *copy.deepcopy(overlay_ports)]
            else:
                base_service["ports"] = copy.deepcopy(overlay_ports)
    return merged


def _assert_ws_hub_scrape_contract(
    prom_config: dict[str, Any],
    services: dict[str, Any],
    networks: dict[str, Any],
) -> None:
    jobs = [
        job
        for job in prom_config.get("scrape_configs") or []
        if isinstance(job, dict) and job.get("job_name") == "ws-hub"
    ]
    assert jobs, "missing ws-hub scrape job"
    assert len(jobs) == 1, "duplicate ws-hub scrape job"
    job = jobs[0]
    assert job.get("metrics_path") == "/metrics", "ws-hub metrics_path"
    targets = {
        target
        for static_config in job.get("static_configs") or []
        if isinstance(static_config, dict)
        for target in static_config.get("targets") or []
    }
    assert targets == {METRICS_ENDPOINT}, "ws-hub scrape target"
    assert "ws-hub" in services, "missing ws-hub service"
    assert "prometheus" in services, "missing prometheus service"

    ws_hub = services["ws-hub"]
    env = ws_hub.get("environment") or {}
    metrics_addr = env.get("WS_HUB_METRICS_ADDR") if isinstance(env, dict) else None
    assert metrics_addr == METRICS_ENDPOINT, (
        "WS_HUB_METRICS_ADDR must bind the internal-network alias"
    )
    assert "internal" in _network_names(ws_hub) and "internal" in _network_names(
        services["prometheus"]
    ), "shared internal network"
    assert _networks_with_alias(ws_hub, "ws-hub-metrics") == {"internal"}, (
        "the metrics alias must exist on the internal network only"
    )
    assert (networks.get("internal") or {}).get("internal") is True, (
        "internal network must be internal: true"
    )
    assert not _publishes_port(ws_hub, WS_HUB_METRICS_PORT), (
        "ws-hub metrics port must not be published"
    )


def test_full_compose_ws_hub_scrape_contract() -> None:
    prom_config = yaml.safe_load(PROMETHEUS_CONFIG.read_text(encoding="utf-8"))
    compose = _compose("docker-compose.full.yml")
    _assert_ws_hub_scrape_contract(
        prom_config, compose["services"], compose["networks"]
    )


def test_base_plus_observability_compose_ws_hub_scrape_contract() -> None:
    prom_config = yaml.safe_load(PROMETHEUS_CONFIG.read_text(encoding="utf-8"))
    merged = _merge_compose(
        _compose("docker-compose.yml"),
        _compose("docker-compose.observability.yml"),
    )
    _assert_ws_hub_scrape_contract(prom_config, merged["services"], merged["networks"])


@pytest.mark.parametrize(
    ("mutation", "reason"),
    [
        ("missing_job", "missing ws-hub scrape job"),
        ("wrong_target", "ws-hub scrape target"),
        ("wrong_metrics_path", "ws-hub metrics_path"),
        ("missing_metrics_addr", "WS_HUB_METRICS_ADDR"),
        ("loopback_metrics_addr", "WS_HUB_METRICS_ADDR"),
        ("every_interface_metrics_addr", "WS_HUB_METRICS_ADDR"),
        ("missing_alias", "internal network only"),
        ("alias_on_public", "internal network only"),
        ("ws_hub_missing_internal", "shared internal network"),
        ("prometheus_missing_internal", "shared internal network"),
        ("non_internal_network", "internal network must be internal: true"),
        ("published_string_port", "must not be published"),
        ("published_dict_port", "must not be published"),
    ],
)
def test_ws_hub_scrape_contract_rejects_unsafe_mutations(
    mutation: str, reason: str
) -> None:
    prom_config: dict[str, Any] = {
        "scrape_configs": [
            {
                "job_name": "ws-hub",
                "metrics_path": "/metrics",
                "static_configs": [{"targets": ["ws-hub-metrics:9108"]}],
            }
        ]
    }
    services: dict[str, Any] = {
        "ws-hub": {
            "environment": {"WS_HUB_METRICS_ADDR": "ws-hub-metrics:9108"},
            "networks": {
                "internal": {"aliases": ["ws-hub-metrics"]},
                "public": None,
            },
            "ports": ["127.0.0.1:8081:8081"],
        },
        "prometheus": {"networks": ["internal"]},
    }
    networks: dict[str, Any] = {"internal": {"internal": True}}

    if mutation == "missing_job":
        prom_config["scrape_configs"] = []
    elif mutation == "wrong_target":
        prom_config["scrape_configs"][0]["static_configs"][0]["targets"] = [
            "ws-hub:8081"
        ]
    elif mutation == "wrong_metrics_path":
        prom_config["scrape_configs"][0]["metrics_path"] = "/health"
    elif mutation == "missing_metrics_addr":
        services["ws-hub"]["environment"].pop("WS_HUB_METRICS_ADDR")
    elif mutation == "loopback_metrics_addr":
        services["ws-hub"]["environment"]["WS_HUB_METRICS_ADDR"] = "127.0.0.1:9108"
    elif mutation == "every_interface_metrics_addr":
        services["ws-hub"]["environment"]["WS_HUB_METRICS_ADDR"] = ":9108"
    elif mutation == "missing_alias":
        services["ws-hub"]["networks"]["internal"] = None
    elif mutation == "alias_on_public":
        services["ws-hub"]["networks"]["public"] = {"aliases": ["ws-hub-metrics"]}
    elif mutation == "ws_hub_missing_internal":
        del services["ws-hub"]["networks"]["internal"]
    elif mutation == "prometheus_missing_internal":
        services["prometheus"]["networks"].remove("internal")
    elif mutation == "non_internal_network":
        networks["internal"]["internal"] = False
    elif mutation == "published_string_port":
        services["ws-hub"]["ports"].append("127.0.0.1:9108:9108")
    elif mutation == "published_dict_port":
        services["ws-hub"]["ports"].append(
            {"target": 9108, "published": "9108", "host_ip": "127.0.0.1"}
        )

    with pytest.raises(AssertionError, match=reason):
        _assert_ws_hub_scrape_contract(prom_config, services, networks)


class _Override:
    def __init__(self, value: Any) -> None:
        self.value = value


class _ComposeOverrideLoader(yaml.SafeLoader):
    pass


def _construct_override(loader: _ComposeOverrideLoader, node: yaml.Node) -> _Override:
    if isinstance(node, yaml.MappingNode):
        return _Override(loader.construct_mapping(node, deep=True))
    if isinstance(node, yaml.SequenceNode):
        return _Override(loader.construct_sequence(node, deep=True))
    if isinstance(node, yaml.ScalarNode):
        return _Override(loader.construct_scalar(node))
    msg = f"unsupported !override node: {type(node).__name__}"
    raise ValueError(msg)


def _construct_reset(loader: _ComposeOverrideLoader, node: yaml.Node) -> Any:
    if isinstance(node, yaml.MappingNode):
        return loader.construct_mapping(node, deep=True)
    if isinstance(node, yaml.SequenceNode):
        return loader.construct_sequence(node, deep=True)
    if isinstance(node, yaml.ScalarNode):
        return loader.construct_scalar(node)
    return None


_ComposeOverrideLoader.add_constructor("!override", _construct_override)
_ComposeOverrideLoader.add_constructor("!reset", _construct_reset)


def _load_compose_with_tags(filename: str) -> dict[str, Any]:
    text = (ROOT / filename).read_text(encoding="utf-8")
    loader = _ComposeOverrideLoader(text)
    try:
        data = loader.get_single_data()
    finally:
        loader.dispose()
    assert isinstance(data, dict)
    return data


def _merge_volume_specs(base_volumes: Any, overlay_volumes: Any) -> list[Any]:
    if not isinstance(overlay_volumes, list):
        return copy.deepcopy(base_volumes) if isinstance(base_volumes, list) else []
    merged_by_target: dict[str, Any] = {}
    passthrough: list[Any] = []
    for source in (base_volumes, overlay_volumes):
        if not isinstance(source, list):
            continue
        for entry in source:
            if isinstance(entry, str):
                parts = entry.split(":")
                if len(parts) >= 2:
                    merged_by_target[parts[1]] = entry
                    continue
            elif isinstance(entry, dict) and isinstance(entry.get("target"), str):
                merged_by_target[entry["target"]] = copy.deepcopy(entry)
                continue
            passthrough.append(copy.deepcopy(entry))
    return [*merged_by_target.values(), *passthrough]


def _merge_compose_with_overrides(files: tuple[str, ...]) -> dict[str, Any]:
    merged: dict[str, Any] = {"services": {}, "networks": {}}
    for filename in files:
        overlay = _load_compose_with_tags(filename)
        for network_name, network_config in (overlay.get("networks") or {}).items():
            merged["networks"][network_name] = copy.deepcopy(network_config)
        for service_name, overlay_service in (overlay.get("services") or {}).items():
            if not isinstance(overlay_service, dict):
                continue
            if service_name not in merged["services"]:
                new_service = copy.deepcopy(overlay_service)
                if isinstance(new_service.get("environment"), _Override):
                    new_service["environment"] = new_service["environment"].value
                merged["services"][service_name] = new_service
                continue
            base_service = merged["services"][service_name]
            if "environment" in overlay_service:
                overlay_env = overlay_service["environment"]
                if isinstance(overlay_env, _Override) and isinstance(
                    overlay_env.value, dict
                ):
                    base_service["environment"] = copy.deepcopy(overlay_env.value)
                elif isinstance(overlay_env, dict):
                    if not isinstance(base_service.get("environment"), dict):
                        base_service["environment"] = {}
                    base_service["environment"].update(copy.deepcopy(overlay_env))
            if "networks" in overlay_service:
                overlay_nets = overlay_service["networks"]
                base_nets = base_service.get("networks")
                if isinstance(overlay_nets, list) and isinstance(base_nets, list):
                    base_service["networks"] = list(
                        dict.fromkeys([*base_nets, *overlay_nets])
                    )
                elif isinstance(overlay_nets, dict) or isinstance(base_nets, dict):
                    base_map: dict[str, Any] = (
                        copy.deepcopy(base_nets)
                        if isinstance(base_nets, dict)
                        else dict.fromkeys(base_nets or [])
                    )
                    overlay_map: dict[str, Any] = (
                        copy.deepcopy(overlay_nets)
                        if isinstance(overlay_nets, dict)
                        else dict.fromkeys(overlay_nets or [])
                    )
                    for net_name, net_opts in overlay_map.items():
                        if net_opts is not None or net_name not in base_map:
                            base_map[net_name] = net_opts
                    base_service["networks"] = base_map
            if "volumes" in overlay_service:
                base_service["volumes"] = _merge_volume_specs(
                    base_service.get("volumes"),
                    overlay_service["volumes"],
                )
    return merged


def _call_internal_middleware(path: str, *, header_token: str | None) -> int:
    async def _ok_app(scope: MutableMapping[str, Any], receive: Any, send: Any) -> None:
        del scope, receive
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b""})

    middleware = InternalAccessMiddleware(
        _ok_app,
        allowed_ips=("127.0.0.1", "::1"),
        header_name="X-Internal-Token",
        header_token=header_token,
        internal_prefixes=INTERNAL_ROUTE_PREFIXES,
        allow_ip_fallback=True,
    )
    statuses: list[int] = []

    async def _receive() -> MutableMapping[str, Any]:
        return {"type": "http.request", "body": b"", "more_body": False}

    async def _send(message: MutableMapping[str, Any]) -> None:
        if message["type"] == "http.response.start":
            statuses.append(int(message["status"]))

    scope: dict[str, Any] = {
        "type": "http",
        "method": "POST",
        "path": path,
        "client": ("10.210.10.20", 40000),
        "headers": [(b"x-internal-token", b"shared-secret")],
    }
    asyncio.run(middleware(scope, _receive, _send))
    assert len(statuses) == 1
    return statuses[0]


def test_base_compose_internal_auth_token_allows_ws_hub_callbacks_through_middleware() -> (
    None
):
    assert _call_internal_middleware(ROOM_JOIN_CALLBACK_PATH, header_token=None) == 401
    assert _call_internal_middleware(PRESENCE_CALLBACK_PATH, header_token=None) == 403

    base = _compose("docker-compose.yml")
    go = _compose("docker-compose.go.yml")
    base_backend_env = base["services"]["backend"]["environment"]
    base_hub_env = base["services"]["ws-hub"]["environment"]
    go_backend_env = go["services"]["backend"]["environment"]

    assert "INTERNAL_AUTH_TOKEN" in base_backend_env
    assert (
        base_backend_env["INTERNAL_AUTH_TOKEN"] == base_hub_env["INTERNAL_AUTH_TOKEN"]
    )
    assert (
        base_backend_env["INTERNAL_AUTH_TOKEN"] == go_backend_env["INTERNAL_AUTH_TOKEN"]
    )

    assert (
        _call_internal_middleware(ROOM_JOIN_CALLBACK_PATH, header_token="shared-secret")
        == 200
    )
    assert (
        _call_internal_middleware(PRESENCE_CALLBACK_PATH, header_token="shared-secret")
        == 200
    )


def test_prod_tls_followed_by_observability_preserves_ws_hub_metrics_addr_and_guides_require_it() -> (
    None
):
    merged = _merge_compose_with_overrides(
        (
            "docker-compose.yml",
            "docker-compose.go.yml",
            "docker-compose.prod.yml",
            "docker-compose.prod-tls.yml",
            "docker-compose.observability.yml",
        )
    )
    ws_hub = merged["services"]["ws-hub"]
    ws_hub_env = ws_hub["environment"]
    assert ws_hub_env["WS_HUB_METRICS_ADDR"] == METRICS_ENDPOINT
    assert (
        ws_hub_env["WS_HUB_INTERNAL_SECRET_FILE"]
        == "/run/secrets/ws_hub_internal_secret"
    )
    assert ws_hub_env["INTERNAL_AUTH_TOKEN_FILE"] == "/run/secrets/internal_auth_token"
    assert "WS_HUB_INTERNAL_SECRET" not in ws_hub_env
    assert "INTERNAL_AUTH_TOKEN" not in ws_hub_env
    assert "ws-hub-metrics" in ws_hub["networks"]["internal"]["aliases"]

    tempo_etc_mounts = [
        entry.split(":")[0]
        for entry in merged["services"]["tempo"]["volumes"]
        if isinstance(entry, str)
        and len(entry.split(":")) >= 2
        and entry.split(":")[1] == "/etc/tempo.yaml"
    ]
    assert [Path(src).name for src in tempo_etc_mounts] == ["tempo-tls.yaml"]

    merged_obs_first = _merge_compose_with_overrides(
        (
            "docker-compose.yml",
            "docker-compose.go.yml",
            "docker-compose.prod.yml",
            "docker-compose.observability.yml",
            "docker-compose.prod-tls.yml",
        )
    )
    assert (
        "WS_HUB_METRICS_ADDR"
        not in merged_obs_first["services"]["ws-hub"]["environment"]
    )

    tls_header = " ".join(
        (ROOT / "docker-compose.prod-tls.yml")
        .read_text(encoding="utf-8")
        .split("\nsecrets:\n", 1)[0]
        .split()
    )
    assert "Layer this file last," not in tls_header
    assert "docker-compose.observability.yml" in tls_header
    assert re.search(
        r"docker-compose\.observability\.yml.{0,80}after.{0,40}"
        r"docker-compose\.prod-tls\.yml",
        tls_header,
        re.IGNORECASE,
    )

    en_text = " ".join((ROOT / "docs/DEPLOY.en.md").read_text(encoding="utf-8").split())
    ru_text = " ".join((ROOT / "docs/DEPLOY.md").read_text(encoding="utf-8").split())
    assert "comes last):" not in en_text
    assert "docker-compose.observability.yml" in en_text
    assert re.search(
        r"docker-compose\.observability\.yml.{0,120}after.{0,40}"
        r"docker-compose\.prod-tls\.yml",
        en_text,
        re.IGNORECASE,
    )
    assert "идёт последним):" not in ru_text
    assert "docker-compose.observability.yml" in ru_text
    assert re.search(
        r"docker-compose\.observability\.yml.{0,120}после.{0,40}"
        r"docker-compose\.prod-tls\.yml",
        ru_text,
        re.IGNORECASE,
    )
