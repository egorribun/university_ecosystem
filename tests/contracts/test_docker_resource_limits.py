"""Regression contracts for bounded Docker Compose resource usage."""

from __future__ import annotations

import tomllib
from pathlib import Path

from tests.test_production_compose_env_contract import _ComposeLoader

ROOT = Path(__file__).resolve().parents[2]


def _compose(name: str) -> dict:
    # Strip only Compose's existing !override marker, then preserve !reset as a
    # typed value with the narrowly scoped loader used by the Compose contracts.
    source = (ROOT / name).read_text(encoding="utf-8").replace("!override", "")
    loader = _ComposeLoader(source)
    try:
        return loader.get_single_data()
    finally:
        loader.dispose()


def _limits(compose_name: str, service_name: str) -> dict:
    service = _compose(compose_name)["services"][service_name]
    return service["deploy"]["resources"]["limits"]


def test_default_and_full_compose_bound_every_declared_service() -> None:
    for compose_name in ("docker-compose.yml", "docker-compose.full.yml"):
        services = _compose(compose_name)["services"]
        for service_name, service in services.items():
            limits = (service.get("deploy") or {}).get("resources", {}).get("limits")
            assert limits and limits.get("cpus") and limits.get("memory"), (
                compose_name,
                service_name,
            )


def test_observability_override_bounds_every_service_it_introduces() -> None:
    services = _compose("docker-compose.observability.yml")["services"]
    for service_name in (
        "tempo",
        "loki",
        "loki-healthprobe",
        "alloy",
        "grafana",
        "prometheus",
        "redis-exporter",
    ):
        limits = (
            (services[service_name].get("deploy") or {})
            .get("resources", {})
            .get("limits")
        )
        assert limits and limits.get("cpus") and limits.get("memory"), service_name


def test_ephemeral_test_and_sandbox_stacks_are_bounded() -> None:
    for compose_name in ("docker-compose.test.yml", "docker-compose.sandbox.yml"):
        services = _compose(compose_name)["services"]
        for service_name, service in services.items():
            limits = (service.get("deploy") or {}).get("resources", {}).get("limits")
            assert limits and limits.get("cpus") and limits.get("memory"), (
                compose_name,
                service_name,
            )


def test_production_pooler_has_a_memory_ceiling() -> None:
    limits = _limits("docker-compose.prod.yml", "pgbouncer")
    assert limits == {"cpus": "0.25", "memory": "128M"}


def test_docker_context_excludes_quality_caches_and_reports() -> None:
    required_patterns = {"**/.cache/", "**/artifacts/", "**/.root-*/"}
    for name in (".dockerignore",):
        patterns = {
            line.strip()
            for line in (ROOT / name).read_text(encoding="utf-8").splitlines()
            if line.strip() and not line.lstrip().startswith("#")
        }
        assert required_patterns <= patterns, name


def test_backend_image_keeps_the_shared_static_directory_empty() -> None:
    """Two containers that fill one new volume from image files collide at creation."""
    ignored = (ROOT / ".dockerignore").read_text(encoding="utf-8").splitlines()
    dockerfile = (ROOT / "backend.Dockerfile").read_text(encoding="utf-8")

    assert "app/static/" in ignored
    assert "mkdir -p /app/cache /app/app/static " in dockerfile


def test_mutmut_isolation_copies_all_compose_contract_inputs() -> None:
    config = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))
    copied_paths = set(config["tool"]["mutmut"]["also_copy"])
    required_paths = {
        "pyproject.toml",
        "docker-compose.yml",
        "docker-compose.full.yml",
        "docker-compose.infra.yml",
        "docker-compose.go.yml",
        "docker-compose.ci-loadtest.yml",
        "docker-compose.observability.yml",
        "docker-compose.prod.yml",
        "docker-compose.sandbox.yml",
        "docker-compose.test.yml",
    }
    assert required_paths <= copied_paths
