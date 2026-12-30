"""Production Compose runs the Go services in production mode over internal TLS (ADR-058)."""

from __future__ import annotations

import asyncio
import os
import re
import shutil
from pathlib import Path
from typing import Any

import pytest
import yaml

from scripts import generate_internal_tls as tls
from tests.test_s3_cutover_compose_contract import (
    _compose_config_result,
    _production_secret_source_overrides,
    _rendered,
)

ROOT = Path(__file__).resolve().parents[1]
BASE = "docker-compose.yml"
GO = "docker-compose.go.yml"
PROD = "docker-compose.prod.yml"
PROD_TLS = "docker-compose.prod-tls.yml"
OBSERVABILITY = "docker-compose.observability.yml"
BACKUP_ALERTS = "docker-compose.backup-alerts.yml"
THREE_FILES = (BASE, GO, PROD)
FOUR_FILES = (BASE, GO, PROD, PROD_TLS)
SIX_FILES = (BASE, GO, PROD, PROD_TLS, OBSERVABILITY, BACKUP_ALERTS)
TEMPO_LOOPBACK_PORTS = {
    ("127.0.0.1", "3200", 3200),
    ("127.0.0.1", "4317", 4317),
    ("127.0.0.1", "4318", 4318),
}
CA_SECRET = "/run/secrets/internal_tls_ca"
HMAC_SECRET = "/run/secrets/internal_hmac_secret"
GATEWAY_URI = "spiffe://university.ecosystem/ns/default/sa/gateway"
HEALTH_URI = "spiffe://university.ecosystem/ns/default/sa/file-processor-health"
TLS_DIR = "/etc/university/synthetic-tls"


def _overrides(tmp_path: Path) -> dict[str, str]:
    overrides = _production_secret_source_overrides(tmp_path)
    overrides.update(
        {
            "INTERNAL_TLS_SOURCE_DIR": TLS_DIR,
            "GATEWAY_TRUSTED_PROXIES": "10.210.12.0/24",
            "WS_HUB_TRUSTED_PROXIES": "10.210.12.0/24",
        }
    )
    return overrides


@pytest.fixture(scope="module")
def renders(tmp_path_factory: pytest.TempPathFactory) -> dict[str, dict[str, Any]]:
    tmp_path = tmp_path_factory.mktemp("prod-tls")
    overrides = _overrides(tmp_path)
    return {
        "three": _rendered(
            tmp_path,
            "tls-three",
            *THREE_FILES,
            # The temporal profile keeps the on-request services under contract.
            profiles=("prod", "temporal"),
            environment_overrides=overrides,
        ),
        "four": _rendered(
            tmp_path,
            "tls-four",
            *FOUR_FILES,
            profiles=("prod", "temporal"),
            environment_overrides=overrides,
        ),
    }


def _service(model: dict[str, Any], name: str) -> dict[str, Any]:
    return model["services"][name]


def _secrets(service: dict[str, Any]) -> set[str]:
    return {str(secret["source"]) for secret in service.get("secrets", [])}


# ---------------------------------------------------------------- production mode


def test_gateway_ws_hub_and_file_processor_run_in_production_mode(
    renders: dict[str, dict[str, Any]],
) -> None:
    model = renders["four"]

    assert _service(model, "gateway")["environment"]["VITE_ENVIRONMENT"] == "production"
    assert _service(model, "ws-hub")["environment"]["VITE_ENVIRONMENT"] == "production"
    assert (
        _service(model, "file-processor")["environment"]["FP_ENVIRONMENT"]
        == "production"
    )


def test_without_the_tls_overlay_the_gateway_and_hub_are_still_production(
    renders: dict[str, dict[str, Any]],
) -> None:
    """Omitting the fourth file must fail at startup, not run in development mode."""
    model = renders["three"]

    assert _service(model, "gateway")["environment"]["VITE_ENVIRONMENT"] == "production"
    assert _service(model, "gateway")["environment"]["GRPC_USE_TLS"] == "false"
    assert _service(model, "ws-hub")["environment"]["VITE_ENVIRONMENT"] == "production"


def test_proxy_trust_reaches_the_gateway_and_hub_in_both_stacks(
    renders: dict[str, dict[str, Any]],
) -> None:
    for name in ("three", "four"):
        model = renders[name]
        assert (
            _service(model, "gateway")["environment"]["GATEWAY_TRUSTED_PROXIES"]
            == "10.210.12.0/24"
        )
        assert (
            _service(model, "ws-hub")["environment"]["TRUSTED_PROXIES"]
            == "10.210.12.0/24"
        )


def test_allowed_origins_match_between_gateway_and_ws_hub_in_both_stacks(
    renders: dict[str, dict[str, Any]],
) -> None:
    for name in ("three", "four"):
        model = renders[name]
        gateway_origins = _service(model, "gateway")["environment"]["ALLOWED_ORIGINS"]
        ws_hub_origins = _service(model, "ws-hub")["environment"]["ALLOWED_ORIGINS"]
        assert gateway_origins == ws_hub_origins, name
        assert "localhost" not in gateway_origins, name


@pytest.mark.parametrize(
    "missing", ["GATEWAY_TRUSTED_PROXIES", "WS_HUB_TRUSTED_PROXIES"]
)
@pytest.mark.parametrize("files", [THREE_FILES, FOUR_FILES])
def test_rendering_fails_while_a_go_proxy_trust_list_is_missing(
    tmp_path: Path, missing: str, files: tuple[str, ...]
) -> None:
    result = _compose_config_result(
        tmp_path,
        "tls-missing-proxy",
        *files,
        profiles=("prod",),
        environment_overrides=_overrides(tmp_path),
        unset_environment=(missing,),
    )

    assert result.returncode != 0
    assert missing in result.stderr


def test_the_environment_difference_from_the_three_file_stack_is_exactly_the_tls_wiring(
    renders: dict[str, dict[str, Any]],
) -> None:
    """`!override` restates each environment; nothing else may drift or vanish."""
    expected = {
        "gateway": {
            "dropped": {
                "INTERNAL_HMAC_SECRET",
                "FILE_PROCESSING_CAPABILITY_SECRET",
            },
            "added": {
                "GRPC_CA_FILE",
                "GRPC_CLIENT_CERT_FILE",
                "GRPC_CLIENT_KEY_FILE",
                "GRPC_SERVER_NAME",
                "GRPC_CLIENT_IDENTITY_URI",
                "INTERNAL_HMAC_SECRET_FILE",
                "FILE_PROCESSING_CAPABILITY_SECRET_FILE",
                "SSL_CERT_FILE",
            },
            "changed": {"GRPC_USE_TLS"},
        },
        "ws-hub": {
            "dropped": {
                "WS_HUB_INTERNAL_SECRET",
                "INTERNAL_AUTH_TOKEN",
                "OTEL_EXPORTER_OTLP_INSECURE",
            },
            "added": {
                "WS_HUB_INTERNAL_SECRET_FILE",
                "INTERNAL_AUTH_TOKEN_FILE",
                "SSL_CERT_FILE",
            },
            "changed": set(),
        },
        "file-processor": {
            "dropped": {"FP_PROCESSING_CAPABILITY_SECRET"},
            "added": {
                "FP_MINIO_SECURE",
                "FP_PROCESSING_CAPABILITY_SECRET_FILE",
                "FP_GRPC_TLS_CERT_FILE",
                "FP_GRPC_TLS_KEY_FILE",
                "FP_GRPC_CLIENT_CA_FILE",
                "FP_GRPC_ALLOWED_CLIENT_URIS",
                "SSL_CERT_FILE",
            },
            "changed": {
                "FP_ENVIRONMENT",
                "FP_OTLP_INSECURE",
                "FP_TEMPORAL_TLS_DISABLED",
            },
        },
    }
    for name, delta in expected.items():
        before = _service(renders["three"], name)["environment"]
        after = _service(renders["four"], name)["environment"]
        assert set(before) - set(after) == delta["dropped"], name
        assert set(after) - set(before) == delta["added"], name
        assert {
            key for key in set(before) & set(after) if before[key] != after[key]
        } == delta["changed"], name


# ---------------------------------------------------------------- Go validators


def test_the_gateway_satisfies_conventional_grpc_mtls_validation(
    renders: dict[str, dict[str, Any]],
) -> None:
    """Mirrors validateConfig and validateConventionalGRPCConfig in the gateway."""
    gateway = _service(renders["four"], "gateway")
    environment = gateway["environment"]

    assert environment["GRPC_USE_TLS"] == "true"
    assert (
        environment["GRPC_CLIENT_IDENTITY_URI"] == GATEWAY_URI == tls.GATEWAY_CLIENT_URI
    )
    assert environment["GRPC_SERVER_NAME"] == "file-processor"
    for variable in (
        "GRPC_CA_FILE",
        "GRPC_CLIENT_CERT_FILE",
        "GRPC_CLIENT_KEY_FILE",
        "SSL_CERT_FILE",
    ):
        path = environment[variable]
        assert path.startswith("/run/secrets/"), variable
        assert path.rsplit("/", 1)[1] in _secrets(gateway), variable
    assert environment["JWT_ISSUER"], "release mode needs an explicit issuer"


def test_the_file_processor_satisfies_release_validation(
    renders: dict[str, dict[str, Any]],
) -> None:
    """Mirrors validateReleaseConfig in the file-processor."""
    processor = _service(renders["four"], "file-processor")
    environment = processor["environment"]

    assert environment["FP_MINIO_SECURE"] == "true"
    assert environment["FP_TEMPORAL_TLS_DISABLED"] == "false"
    assert environment["FP_OTLP_INSECURE"] == "false"
    assert environment["FP_GRPC_ALLOWED_CLIENT_URIS"].split(",") == [
        GATEWAY_URI,
        HEALTH_URI,
    ]
    assert HEALTH_URI == tls.HEALTH_CLIENT_URI
    assert environment["FP_MINIO_ACCESS_KEY"] and environment["FP_MINIO_SECRET_KEY"]
    for variable in (
        "FP_GRPC_TLS_CERT_FILE",
        "FP_GRPC_TLS_KEY_FILE",
        "FP_GRPC_CLIENT_CA_FILE",
        "SSL_CERT_FILE",
    ):
        assert environment[variable].rsplit("/", 1)[1] in _secrets(processor), variable
    assert "gateway_grpc_client_key" not in _secrets(processor)


def test_the_file_processor_health_probe_presents_its_own_identity(
    renders: dict[str, dict[str, Any]],
) -> None:
    processor = _service(renders["four"], "file-processor")
    probe = processor["healthcheck"]["test"]

    assert probe[:2] == ["CMD", "/usr/local/bin/grpc_health_probe"]
    assert "-tls" in probe
    assert "-addr=127.0.0.1:50051" in probe
    assert "-tls-server-name=file-processor" in probe
    assert f"-tls-ca-cert={CA_SECRET}" in probe
    assert "-tls-client-cert=/run/secrets/file_processor_health_client_cert" in probe
    assert "-tls-client-key=/run/secrets/file_processor_health_client_key" in probe


def test_ws_hub_exports_traces_over_tls_and_keeps_its_token_guard(
    renders: dict[str, dict[str, Any]],
) -> None:
    service = _service(renders["four"], "ws-hub")
    hub = service["environment"]

    assert "OTEL_EXPORTER_OTLP_INSECURE" not in hub
    assert hub["SSL_CERT_FILE"] == CA_SECRET
    # Production mode requires INTERNAL_AUTH_TOKEN; the hub resolves it, and its
    # internal secret, from the file secrets it mounts.
    assert hub["INTERNAL_AUTH_TOKEN_FILE"] == "/run/secrets/internal_auth_token"
    assert hub["WS_HUB_INTERNAL_SECRET_FILE"] == "/run/secrets/ws_hub_internal_secret"
    assert {"internal_auth_token", "ws_hub_internal_secret"} <= _secrets(service)


# ---------------------------------------------------------------- one HMAC source


def test_every_internal_hmac_consumer_reads_the_one_file_secret(
    renders: dict[str, dict[str, Any]],
) -> None:
    model = renders["four"]
    consumers = {
        "backend": "INTERNAL_HMAC_SECRET_FILE",
        "gateway": "INTERNAL_HMAC_SECRET_FILE",
        "file-processor": "FP_PROCESSING_CAPABILITY_SECRET_FILE",
    }

    for name, variable in consumers.items():
        service = _service(model, name)
        assert service["environment"][variable] == HMAC_SECRET, name
        assert "internal_hmac_secret" in _secrets(service), name
    gateway = _service(model, "gateway")["environment"]
    assert gateway["FILE_PROCESSING_CAPABILITY_SECRET_FILE"] == HMAC_SECRET
    for name, plain in (
        ("backend", "INTERNAL_HMAC_SECRET"),
        ("gateway", "INTERNAL_HMAC_SECRET"),
        ("gateway", "FILE_PROCESSING_CAPABILITY_SECRET"),
        ("file-processor", "FP_PROCESSING_CAPABILITY_SECRET"),
    ):
        assert plain not in _service(model, name)["environment"], (name, plain)


def test_helm_feeds_all_three_consumers_from_one_secret_key() -> None:
    templates = ROOT / "charts" / "university-ecosystem" / "templates"
    gateway = (templates / "gateway-deployment.yaml").read_text(encoding="utf-8")
    processor = (templates / "file-processor-deployment.yaml").read_text(
        encoding="utf-8"
    )
    backend = (templates / "backend-deployment.yaml").read_text(encoding="utf-8")

    assert re.search(
        r"INTERNAL_HMAC_SECRET_FILE\s+value:[^\n]*internal-hmac-secret", gateway
    )
    assert re.search(
        r"FILE_PROCESSING_CAPABILITY_SECRET_FILE\s+value:[^\n]*internal-hmac-secret",
        gateway,
    )
    assert re.search(
        r"FP_PROCESSING_CAPABILITY_SECRET_FILE\s+value:[^\n]*internal-hmac-secret",
        processor,
    )
    assert '"INTERNAL_HMAC_SECRET" "internal-hmac-secret"' in backend


# ---------------------------------------------------------------- the TLS hops


def test_every_secret_file_is_one_of_the_generator_outputs(
    renders: dict[str, dict[str, Any]],
) -> None:
    secrets = renders["four"]["secrets"]
    tls_secrets = {
        name: spec for name, spec in secrets.items() if "synthetic-tls" in spec["file"]
    }

    files = {Path(spec["file"]).name for spec in tls_secrets.values()}
    assert files == set(tls.OUTPUT_NAMES)
    assert len(tls_secrets) == len(tls.OUTPUT_NAMES), "one secret per generated file"


def test_the_overlay_requires_the_tls_directory(tmp_path: Path) -> None:
    result = _compose_config_result(
        tmp_path,
        "tls-no-dir",
        *FOUR_FILES,
        profiles=("prod",),
        environment_overrides=_overrides(tmp_path),
        unset_environment=("INTERNAL_TLS_SOURCE_DIR",),
    )

    assert result.returncode != 0
    assert "INTERNAL_TLS_SOURCE_DIR" in result.stderr


@pytest.mark.parametrize("files", [(BASE, PROD_TLS), (BASE, PROD, PROD_TLS)])
def test_the_overlay_cannot_render_without_the_go_overlay(
    tmp_path: Path, files: tuple[str, ...]
) -> None:
    result = _compose_config_result(
        tmp_path,
        "tls-no-go",
        *files,
        profiles=("prod",),
        environment_overrides=_overrides(tmp_path),
    )

    assert result.returncode != 0


def test_temporal_serves_its_frontend_over_tls_and_clients_trust_the_ca(
    renders: dict[str, dict[str, Any]],
) -> None:
    model = renders["four"]
    temporal = _service(model, "temporal")
    assert (
        temporal["environment"]["TEMPORAL_FRONTEND_TLS_CERT_FILE"]
        == "/run/secrets/temporal_frontend_tls_cert"
    )
    assert (
        temporal["environment"]["TEMPORAL_FRONTEND_TLS_KEY_FILE"]
        == "/run/secrets/temporal_frontend_tls_key"
    )
    assert {"temporal_frontend_tls_cert", "temporal_frontend_tls_key"} <= _secrets(
        temporal
    )
    assert (
        _service(model, "temporal-namespace-init")["environment"][
            "TEMPORAL_TLS_CA_FILE"
        ]
        == CA_SECRET
    )
    assert "internal_tls_ca" in _secrets(_service(model, "temporal-namespace-init"))
    ui = _service(model, "temporal-ui")["environment"]
    assert ui["TEMPORAL_TLS_CA"] == CA_SECRET
    assert ui["TEMPORAL_TLS_SERVER_NAME"] == "temporal"
    assert ui["TEMPORAL_TLS_ENABLE_HOST_VERIFICATION"] == "true"


def test_tempo_serves_otlp_over_tls_and_every_exporter_verifies_it(
    renders: dict[str, dict[str, Any]],
) -> None:
    model = renders["four"]
    tempo = _service(model, "tempo")
    config_mounts = [
        v for v in tempo["volumes"] if v.get("target") == "/etc/tempo.yaml"
    ]
    assert [Path(v["source"]).name for v in config_mounts] == ["tempo-tls.yaml"]
    assert {"tempo_otlp_tls_cert", "tempo_otlp_tls_key"} <= _secrets(tempo)

    backend = _service(model, "backend")["environment"]
    assert backend["OTEL_EXPORTER_OTLP_ENDPOINT"] == "https://tempo:4317"
    assert backend["OTEL_EXPORTER_OTLP_CERTIFICATE"] == CA_SECRET
    assert (
        _service(model, "gateway")["environment"]["OTEL_EXPORTER_OTLP_ENDPOINT"]
        == "tempo:4317"
    )
    assert (
        _service(model, "file-processor")["environment"]["FP_OTLP_ENDPOINT"]
        == "tempo:4317"
    )


def _tempo_config_path(command: list[str]) -> str:
    paths: list[str] = []
    index = 0
    while index < len(command):
        arg = command[index]
        if arg.startswith(("-config.file=", "--config.file=")):
            paths.append(arg.split("=", 1)[1])
        elif arg in ("-config.file", "--config.file") and index + 1 < len(command):
            paths.append(command[index + 1])
            index += 1
        index += 1
    assert len(paths) == 1, f"expected one Tempo config flag in {command!r}"
    return paths[0]


def _base_tempo_image() -> str:
    compose = yaml.safe_load((ROOT / BASE).read_text(encoding="utf-8"))
    image = compose["services"]["tempo"]["image"]
    assert isinstance(image, str) and "@sha256:" in image
    return image


def test_observability_and_backup_alerts_overlays_keep_production_tempo_on_tls(
    tmp_path: Path,
) -> None:
    model = _rendered(
        tmp_path,
        "tls-six",
        *SIX_FILES,
        profiles=("prod",),
        environment_overrides=_overrides(tmp_path),
    )
    tempo = _service(model, "tempo")
    config_target = _tempo_config_path(tempo["command"])
    config_mounts = [
        mount for mount in tempo["volumes"] if mount.get("target") == config_target
    ]
    assert len(config_mounts) == 1, config_mounts
    assert config_mounts[0]["type"] == "bind"
    assert config_mounts[0].get("read_only") is True
    assert Path(config_mounts[0]["source"]).name == "tempo-tls.yaml"
    assert not any(
        Path(str(mount.get("source", ""))).name == "tempo.yaml"
        for mount in tempo["volumes"]
    )

    data_mounts = [
        mount for mount in tempo["volumes"] if mount.get("target") == "/var/tempo"
    ]
    assert len(data_mounts) == 1, data_mounts
    assert data_mounts[0]["type"] == "volume"
    assert data_mounts[0]["source"] == "tempo_data"
    assert "tempo_data" in model["volumes"]
    assert "tempo-data" not in model["volumes"]

    assert {"tempo_otlp_tls_cert", "tempo_otlp_tls_key"} <= _secrets(tempo)
    assert tempo["image"] == _base_tempo_image()
    ports = tempo["ports"]
    assert len(ports) == len(TEMPO_LOOPBACK_PORTS)
    assert {
        (binding.get("host_ip"), str(binding.get("published")), int(binding["target"]))
        for binding in ports
    } == TEMPO_LOOPBACK_PORTS
    limits = tempo["deploy"]["resources"]["limits"]
    assert float(limits["cpus"]) == 0.25
    assert int(limits["memory"]) == 512 * 1024 * 1024
    assert set(tempo["networks"]) == {"internal", "public"}

    backend = _service(model, "backend")["environment"]
    assert backend["OTEL_EXPORTER_OTLP_ENDPOINT"] == "https://tempo:4317"
    assert backend["OTEL_EXPORTER_OTLP_CERTIFICATE"] == CA_SECRET
    assert (
        _service(model, "ws-hub")["environment"]["WS_HUB_METRICS_ADDR"]
        == "ws-hub-metrics:9108"
    )


def test_base_with_observability_overlay_keeps_plaintext_tempo_ports_and_digest(
    tmp_path: Path,
) -> None:
    model = _rendered(tmp_path, "obs-dev", BASE, OBSERVABILITY)
    tempo = _service(model, "tempo")
    config_target = _tempo_config_path(tempo["command"])
    config_mounts = [
        mount for mount in tempo["volumes"] if mount.get("target") == config_target
    ]
    assert len(config_mounts) == 1, config_mounts
    assert config_mounts[0]["type"] == "bind"
    assert config_mounts[0].get("read_only") is True
    assert Path(config_mounts[0]["source"]).name == "tempo.yaml"

    data_mounts = [
        mount for mount in tempo["volumes"] if mount.get("target") == "/var/tempo"
    ]
    assert len(data_mounts) == 1, data_mounts
    assert data_mounts[0]["type"] == "volume"
    assert data_mounts[0]["source"] == "tempo_data"
    assert "tempo_data" in model["volumes"]
    assert "tempo-data" not in model["volumes"]

    assert tempo["image"] == _base_tempo_image()
    ports = tempo["ports"]
    assert len(ports) == len(TEMPO_LOOPBACK_PORTS)
    assert {
        (binding.get("host_ip"), str(binding.get("published")), int(binding["target"]))
        for binding in ports
    } == TEMPO_LOOPBACK_PORTS
    limits = tempo["deploy"]["resources"]["limits"]
    assert float(limits["cpus"]) == 0.25
    assert int(limits["memory"]) == 512 * 1024 * 1024
    assert set(tempo["networks"]) == {"internal", "public"}


def test_the_tempo_tls_config_differs_from_the_development_one_only_by_receiver_tls() -> (
    None
):
    plain = (ROOT / "infrastructure/observability/tempo.yaml").read_text(
        encoding="utf-8"
    )
    secure_text = (ROOT / "infrastructure/observability/tempo-tls.yaml").read_text(
        encoding="utf-8"
    )
    secure = yaml.safe_load(secure_text)
    development = yaml.safe_load(plain)

    for protocol in ("grpc", "http"):
        receiver = secure["distributor"]["receivers"]["otlp"]["protocols"][protocol]
        tls_block = receiver.pop("tls")
        assert tls_block == {
            "cert_file": "/run/secrets/tempo_otlp_tls_cert",
            "key_file": "/run/secrets/tempo_otlp_tls_key",
            "min_version": "1.3",
        }
    assert secure == development


def test_the_object_store_serves_https_and_its_clients_verify_it(
    renders: dict[str, dict[str, Any]],
) -> None:
    model = renders["four"]
    store = _service(model, "minio")
    assert store["command"][:3] == ["mini", "-dir=/data", "-s3.port=9000"]
    assert "-s3.cert.file=/run/secrets/object_storage_tls_cert" in store["command"]
    assert "-s3.key.file=/run/secrets/object_storage_tls_key" in store["command"]
    probe = " ".join(store["healthcheck"]["test"])
    assert "https://localhost:9000/status" in probe
    assert f"SSL_CERT_FILE={CA_SECRET}" in probe
    init = _service(model, "minio-init")
    assert "https://minio:9000/status" in init["command"][0]
    assert f"SSL_CERT_FILE={CA_SECRET}" in init["command"][0]
    caddy = _service(model, "caddy")
    assert (
        caddy["environment"]["STORAGE_UPSTREAM_TLS"]
        == f"tls_trust_pool file {CA_SECRET}"
    )
    assert "internal_tls_ca" in _secrets(caddy)


def test_the_caddy_hook_is_empty_in_development_stacks() -> None:
    for relative in ("services/caddy/Caddyfile", "infrastructure/Caddyfile"):
        text = (ROOT / relative).read_text(encoding="utf-8")
        assert (
            "{$STORAGE_UPSTREAM_TLS}" in text and "{$STORAGE_UPSTREAM_TLS:" not in text
        ), relative
    for relative in ("docker-compose.yml", "docker-compose.full.yml", GO):
        assert "STORAGE_UPSTREAM_TLS" not in (ROOT / relative).read_text(
            encoding="utf-8"
        ), relative


# ---------------------------------------------------------------- development stays plaintext


def test_development_and_live_stacks_never_include_the_production_overlays() -> None:
    from scripts import live_stand

    assert not {PROD, PROD_TLS} & set(live_stand.COMPOSE_FILES)
    launcher = (ROOT / "start-docker.ps1").read_text(encoding="utf-8")
    assert "prod-tls" not in launcher
    for relative in (
        "docker-compose.full.yml",
        "docker-compose.live.yml",
        "docker-compose.test.yml",
        GO,
    ):
        text = (ROOT / relative).read_text(encoding="utf-8")
        assert "INTERNAL_TLS_SOURCE_DIR" not in text, relative


def test_the_go_overlay_and_full_stack_stay_explicitly_non_production(
    tmp_path: Path,
) -> None:
    development = _rendered(
        tmp_path,
        "tls-dev",
        BASE,
        GO,
        profiles=("temporal",),
        environment_overrides=_overrides(tmp_path),
        unset_environment=("ENVIRONMENT",),
    )
    full = _rendered(
        tmp_path,
        "tls-full",
        "docker-compose.full.yml",
        profiles=("temporal",),
        environment_overrides=_overrides(tmp_path),
        unset_environment=("ENVIRONMENT",),
    )

    gateway = _service(development, "gateway")["environment"]
    assert gateway["GRPC_USE_TLS"] == "false"
    assert gateway["VITE_ENVIRONMENT"] == "development"
    processor = _service(development, "file-processor")["environment"]
    assert processor["FP_ENVIRONMENT"] == "development"
    assert processor["FP_TEMPORAL_TLS_DISABLED"] == "true"
    assert _service(full, "gateway")["environment"]["GRPC_USE_TLS"] == "false"
    assert _service(full, "file-processor")["environment"]["FP_OTLP_INSECURE"] == "true"
    assert "VITE_ENVIRONMENT" not in _service(full, "gateway")["environment"]


def test_the_gateway_audience_is_configurable_and_matches_the_backend() -> None:
    for relative in (BASE, GO, "docker-compose.full.yml"):
        source = (ROOT / relative).read_text(encoding="utf-8")
        assert "JWT_AUDIENCE: university-ecosystem-api" not in source, relative
        assert re.search(
            r"JWT_AUDIENCE: \"?\$\{JWT_AUDIENCE:-university-ecosystem-api\}", source
        ), relative


def test_the_gateway_does_not_advertise_an_unpublished_http3_port() -> None:
    gateway_main = (ROOT / "services/gateway/cmd/gateway/main.go").read_text(
        encoding="utf-8"
    )
    assert "AltSvc" not in gateway_main
    assert "http3" not in gateway_main
    for relative in (BASE, GO, "docker-compose.full.yml", PROD_TLS):
        source = (ROOT / relative).read_text(encoding="utf-8")
        assert "GATEWAY_H3_ENABLED" not in source, relative


# ---------------------------------------------------------------- scripts and docs


def test_the_temporal_entrypoint_renders_and_guards_the_frontend_tls_paths() -> None:
    entrypoint = (ROOT / "services/temporal/entrypoint.sh").read_text(encoding="utf-8")
    config = yaml.safe_load(
        (ROOT / "services/temporal/config.yaml").read_text(encoding="utf-8")
    )

    assert config["global"]["tls"]["frontend"]["server"] == {
        "certFile": "${TEMPORAL_FRONTEND_TLS_CERT_FILE}",
        "keyFile": "${TEMPORAL_FRONTEND_TLS_KEY_FILE}",
        "requireClientAuth": False,
    }
    for variable in (
        "TEMPORAL_FRONTEND_TLS_CERT_FILE",
        "TEMPORAL_FRONTEND_TLS_KEY_FILE",
    ):
        assert f"s|\\${{{variable}}}|${{{variable}}}|g" in entrypoint
        assert f': "${{{variable}:=}}"' in entrypoint
    assert "must be set together" in entrypoint


def _run_temporal_entrypoint(environment: dict[str, str]) -> tuple[int | None, bytes]:
    """Run the entrypoint with exactly ``environment``; return its status and stderr."""
    shell = shutil.which("sh")
    assert shell, "POSIX sh is required to exercise the Temporal entrypoint"

    async def run() -> tuple[int | None, bytes]:
        process = await asyncio.create_subprocess_exec(
            shell,
            str(ROOT / "services/temporal/entrypoint.sh"),
            env=environment,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        _, stderr = await asyncio.wait_for(process.communicate(), timeout=30)
        return process.returncode, stderr

    return asyncio.run(run())


@pytest.mark.parametrize(
    ("environment", "message"),
    [
        ({"TEMPORAL_FRONTEND_TLS_CERT_FILE": "/c.pem"}, "must be set together"),
        ({"TEMPORAL_FRONTEND_TLS_KEY_FILE": "/k.pem"}, "must be set together"),
        (
            {
                "TEMPORAL_FRONTEND_TLS_CERT_FILE": "/no/such.crt",
                "TEMPORAL_FRONTEND_TLS_KEY_FILE": "/no/such.key",
            },
            "missing, empty or unreadable",
        ),
        (
            {
                "TEMPORAL_FRONTEND_TLS_CERT_FILE": "/a b.crt",
                "TEMPORAL_FRONTEND_TLS_KEY_FILE": "/k.key",
            },
            "does not accept",
        ),
    ],
)
def test_the_temporal_entrypoint_refuses_a_half_configured_frontend_certificate(
    tmp_path: Path, environment: dict[str, str], message: str
) -> None:
    root_ca = tmp_path / "root.crt"
    root_ca.write_text("synthetic trust anchor\n", encoding="utf-8")

    status, stderr = _run_temporal_entrypoint(
        {
            "PATH": os.environ.get("PATH", ""),
            "POSTGRES_USER": "temporal",
            "POSTGRES_PWD": tmp_path.name,
            "TEMPORAL_JWKS_URL": "https://caddy:8443/.well-known/jwks.json",
            "TEMPORAL_JWKS_CA_FILE": str(root_ca),
            "TEMPORAL_SERVICES": "frontend,history,matching,worker,internal-frontend",
            **environment,
        }
    )

    assert status == 1
    assert message.encode() in stderr


def test_the_namespace_initializer_switches_to_tls_only_with_a_trust_anchor() -> None:
    script = (ROOT / "scripts/temporal/namespace-init.sh").read_text(encoding="utf-8")

    assert "tls_ca=${TEMPORAL_TLS_CA_FILE:-}" in script
    assert '--tls --tls-ca-path "$tls_ca" --tls-server-name temporal' in script
    assert script.count("--tls=false") == 1, (
        "plaintext is only the development branch of run_temporal"
    )
    assert "TLS trust anchor unavailable" in script


@pytest.mark.parametrize("document", ["docs/DEPLOY.en.md", "docs/DEPLOY.md"])
def test_the_deployment_guides_document_the_four_file_command_and_tls_steps(
    document: str,
) -> None:
    text = (ROOT / document).read_text(encoding="utf-8")
    command = (
        "docker compose --profile prod -f docker-compose.yml -f docker-compose.go.yml "
        "-f docker-compose.prod.yml -f docker-compose.prod-tls.yml"
    )

    assert command in text
    assert "-f docker-compose.go.yml -f docker-compose.prod.yml up -d" not in text, (
        "the three-file production command must not remain documented"
    )
    for needle in (
        "scripts/generate_internal_tls.py",
        "INTERNAL_TLS_SOURCE_DIR",
        "GATEWAY_TRUSTED_PROXIES",
        "WS_HUB_TRUSTED_PROXIES",
        "ADR-058",
    ):
        assert needle in text, needle
    for name in tls.OUTPUT_NAMES:
        # Certificate stems are documented as a table, not per file.
        assert (
            name.removesuffix(".crt").removesuffix(".key") in text
            or name == tls.CA_CERT_NAME
        )


def test_observability_keeps_tempo_on_its_tls_configuration(tmp_path: Path) -> None:
    """A plaintext receiver would refuse every exporter of the TLS stack."""
    model = _rendered(
        tmp_path,
        "tls-observed",
        *FOUR_FILES,
        OBSERVABILITY,
        profiles=("prod",),
        environment_overrides=_overrides(tmp_path),
    )
    tempo = _service(model, "tempo")

    assert tempo["command"] == ["-config.file=/etc/tempo.yaml"]
    mounts = {volume["target"]: volume["source"] for volume in tempo["volumes"]}
    assert Path(mounts["/etc/tempo.yaml"]).name == "tempo-tls.yaml"
    assert mounts["/var/tempo"] == "tempo_data"
    assert (
        _service(model, "ws-hub")["environment"]["WS_HUB_METRICS_ADDR"]
        == "ws-hub-metrics:9108"
    )


@pytest.mark.parametrize("document", ["docs/DEPLOY.en.md", "docs/DEPLOY.md"])
def test_deployment_guides_cover_all_prod_secret_files_and_temporal_acls(
    document: str,
) -> None:
    prod_compose = (ROOT / PROD).read_text(encoding="utf-8")
    secrets_start = prod_compose.index("\nsecrets:\n")
    services_start = prod_compose.index("\nservices:\n", secrets_start)
    secrets_block = prod_compose[secrets_start:services_start]
    required_sources = set(
        re.findall(r"\$\{([A-Z0-9_]+_SOURCE_FILE):\?", secrets_block)
    )
    assert len(required_sources) >= 25
    assert "UE_BACKUP_DB_PASSWORD_SOURCE_FILE" in required_sources

    text = (ROOT / document).read_text(encoding="utf-8")
    bootstrap_fence = "```bash\nset -eu"
    assert bootstrap_fence in text, document
    overview, remainder = text.split(bootstrap_fence, 1)
    missing_sources = sorted(name for name in required_sources if name not in overview)
    assert not missing_sources, (
        f"{document} omits secret source variables before the bootstrap script: "
        f"{missing_sources}"
    )

    assert "\n```\n" in remainder, document
    _, after_script = remainder.split("\n```\n", 1)
    assert "\n### Tenant" in after_script, document
    acl_section = after_script.split("\n### Tenant", 1)[0]
    normalized_acl = " ".join(acl_section.split())

    for target in (".secrets/jwt_rs256.pub.pem", ".secrets/temporal_api_key"):
        assert re.search(
            rf"setfacl\s+-m\s+[^`;&]*\bu:65532:r\b[^`;&]*{re.escape(target)}",
            normalized_acl,
        ), f"{document} omits UID 65532 read ACL for {target}"
    assert re.search(
        r"setfacl\s+-m\s+[^`;&]*\bu:65532:x\b[^`;&]*\.secrets\b",
        normalized_acl,
    ) or re.search(
        r"(?:execute\s*\(`x`\)|право\s+выполнения\s*\(`x`\))(?:(?!\.\s).)*\.secrets\b",
        normalized_acl,
    ), f"{document} omits execute ACL on .secrets for UID 65532"

    for target in (".secrets/temporal_api_key", ".temporal-bootstrap/profile.toml"):
        assert re.search(
            rf"setfacl\s+-m\s+[^`;&]*\bu:1000:r\b[^`;&]*{re.escape(target)}",
            normalized_acl,
        ), f"{document} omits UID 1000 read ACL for {target}"

    assert re.search(
        r"setfacl\s+-m\s+[^`;&]*\bu:10001:r\b[^`;&]*\.secrets/jwt_rs256\.pem\b",
        normalized_acl,
    ), f"{document} omits UID 10001 read ACL for .secrets/jwt_rs256.pem"
    assert re.search(
        r"setfacl\s+-m\s+[^`;&]*\bu:10001:x\b[^`;&]*\.secrets(?![/\w-])",
        normalized_acl,
    ), f"{document} omits UID 10001 execute ACL on .secrets"
    for target in (".secrets", ".temporal-bootstrap"):
        assert re.search(
            rf"setfacl\s+-m\s+[^`;&]*\bu:1000:x\b[^`;&]*{re.escape(target)}(?![/\w-])",
            normalized_acl,
        ), f"{document} omits UID 1000 execute ACL on {target}"
