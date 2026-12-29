"""Contract tests for Compose overlay networking, Tempo TLS/volume, and OTEL names."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from tests.test_production_compose_env_contract import _ComposeLoader

ROOT = Path(__file__).resolve().parents[1]


def _compose(relative_path: str) -> dict[str, Any]:
    source = (ROOT / relative_path).read_text(encoding="utf-8").replace("!override", "")
    loader = _ComposeLoader(source)
    try:
        return loader.get_single_data()
    finally:
        loader.dispose()


def test_ci_loadtest_ws_hub_declares_revocation_net() -> None:
    networks = set(
        _compose("docker-compose.ci-loadtest.yml")["services"]["ws-hub"]["networks"]
    )

    assert {"internal", "public", "revocation_net", "cache_net"} <= networks


def test_prod_outbox_worker_shares_service_net_with_minio() -> None:
    prod_worker = _compose("docker-compose.prod.yml")["services"]["outbox-worker"]
    base_minio = _compose("docker-compose.yml")["services"]["minio"]

    assert "minio" in str(prod_worker["environment"]["STORAGE_S3_ENDPOINT_URL"])
    assert "service_net" in base_minio["networks"]
    assert "service_net" in prod_worker.get("networks", [])


def test_observability_tempo_preserves_tls_config_path_and_base_volume() -> None:
    observability = _compose("docker-compose.observability.yml")
    tempo = observability["services"]["tempo"]

    # The command, the configuration mount and the tempo_data volume all come
    # from the base file; a mount here could replace the TLS configuration.
    assert "command" not in tempo
    assert "volumes" not in tempo
    assert "tempo-data" not in observability.get("volumes", {})


def test_observability_notifications_worker_matches_loki_compose_service() -> None:
    for relative_path in (
        "docker-compose.observability.yml",
        "docker-compose.prod.yml",
    ):
        services = _compose(relative_path)["services"]
        assert (
            services.get("notifications-worker", {})
            .get("environment", {})
            .get("OTEL_SERVICE_NAME")
            == "notifications-worker"
        )


def test_observability_backend_matches_loki_compose_service() -> None:
    assert (
        _compose("docker-compose.observability.yml")["services"]["backend"][
            "environment"
        ].get("OTEL_SERVICE_NAME")
        == "backend"
    )
