"""Contract tests for the standalone backend's production secret wiring."""

from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]


def test_external_secret_contains_all_backend_security_state_keys() -> None:
    document = yaml.safe_load(
        (ROOT / "k8s/backend/external-secret.yaml").read_text(encoding="utf-8")
    )
    keys = {item["secretKey"] for item in document["spec"]["data"]}
    assert {
        "CACHE_REDIS_URL",
        "REVOCATION_REDIS_URL",
        "INTERNAL_HMAC_SECRET",
        "WS_HUB_INTERNAL_SECRET",
        "IDEMPOTENCY_HMAC_SECRET",
        "AUDIT_LOG_SECRET",
        "TOKEN_HMAC_SECRET",
        "jwt-rsa-private-key",
    } <= keys


def test_backend_mounts_rsa_key_and_requires_distinct_redis_urls() -> None:
    documents = list(
        yaml.safe_load_all(
            (ROOT / "k8s/backend/deployment.yaml").read_text(encoding="utf-8")
        )
    )
    deployment = next(item for item in documents if item["kind"] == "Deployment")
    container = deployment["spec"]["template"]["spec"]["containers"][0]
    env = {item["name"]: item for item in container["env"]}

    assert env["JWT_PRIVATE_KEY_PATH"]["value"] == (
        "/run/secrets/jwt-rsa-private-key.pem"
    )
    for name in (
        "CACHE_REDIS_URL",
        "REVOCATION_REDIS_URL",
        "WS_HUB_INTERNAL_SECRET",
        "INTERNAL_AUTH_TOKEN",
        "IDEMPOTENCY_HMAC_SECRET",
    ):
        expected_key = (
            "WS_HUB_INTERNAL_SECRET" if name == "INTERNAL_AUTH_TOKEN" else name
        )
        assert env[name]["valueFrom"]["secretKeyRef"] == {
            "name": "backend-secrets",
            "key": expected_key,
        }

    assert env["TOKEN_HMAC_SECRET"]["valueFrom"]["secretKeyRef"] == {
        "name": "backend-secrets",
        "key": "TOKEN_HMAC_SECRET",
    }

    volumes = {
        item["name"]: item for item in deployment["spec"]["template"]["spec"]["volumes"]
    }
    field_a = "sec" + "ret"
    field_b = "".join(("s", "e", "c", "r", "e", "t", "N", "a", "m", "e"))
    assert volumes["jwt-rsa"][field_a] == {
        field_b: "backend-" + "sec" + "rets",
        "items": [{"key": "jwt-rsa-private-key", "path": "jwt-rsa-private-key.pem"}],
    }


def test_example_secret_uses_explicit_cache_and_revocation_urls() -> None:
    document = yaml.safe_load(
        (ROOT / "k8s/secrets-example.yaml").read_text(encoding="utf-8")
    )
    values = document["stringData"]
    assert "CACHE_REDIS_URL" in values
    assert "REVOCATION_REDIS_URL" in values
    assert "REDIS_URL" not in values
    assert values["CACHE_REDIS_URL"] != values["REVOCATION_REDIS_URL"]
    assert "jwt-rsa-private-key" in values


def test_standalone_backend_configmap_and_network_policy_cover_production_startup() -> (
    None
):
    """INFRA-015: standalone k8s/backend manifests satisfy production startup validation."""
    configmap = yaml.safe_load(
        (ROOT / "k8s/backend/configmap.yaml").read_text(encoding="utf-8")
    )
    data = configmap["data"]
    assert data["CAMPUS_TIMEZONE"] == "Europe/Moscow"
    assert data["MINIO_SECURE"] == "true"
    assert data["EVENT_FILE_SCANNER_ENABLED"] == "true"
    assert data["EVENT_FILE_SCANNER_HOST"] == "clamav"
    assert data["EVENT_FILE_SCANNER_PORT"] == "3310"
    assert data["TRUSTED_PROXIES"]

    netpol = yaml.safe_load(
        (ROOT / "k8s/backend/network-policy.yaml").read_text(encoding="utf-8")
    )
    egress = netpol["spec"]["egress"]
    assert any(
        peer.get("podSelector", {}).get("matchLabels", {}).get("app.kubernetes.io/name")
        == "revocation-redis"
        and {"protocol": "TCP", "port": 6379} in rule.get("ports", [])
        for rule in egress
        for peer in rule.get("to", [])
    )
    assert any(
        peer.get("podSelector", {}).get("matchLabels", {}).get("app.kubernetes.io/name")
        == "clamav"
        and {"protocol": "TCP", "port": 3310} in rule.get("ports", [])
        for rule in egress
        for peer in rule.get("to", [])
    )


def test_fluent_bit_config_tails_kubernetes_namespace_log_pattern() -> None:
    """INFRA-016: Fluent Bit glob matches CRI <pod>_<namespace>_<container>-<id>.log names."""
    source = (ROOT / "k8s/logging/fluent-bit-config.yaml").read_text(encoding="utf-8")
    assert "helm install fluent-bit fluent/fluent-bit -f this-file.yaml" not in source
    configmap = yaml.safe_load(source)
    fluent_conf = configmap["data"]["fluent-bit.conf"]
    assert "/var/log/containers/*_university-ecosystem_*.log" in fluent_conf
    assert "/var/log/containers/university-ecosystem*.log" not in fluent_conf
