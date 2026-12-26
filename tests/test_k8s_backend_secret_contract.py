"""Contract tests for the standalone manifests kept beside the Helm chart."""

from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]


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


def test_fluent_bit_config_tails_kubernetes_namespace_log_pattern() -> None:
    """INFRA-016: Fluent Bit glob matches CRI <pod>_<namespace>_<container>-<id>.log names."""
    source = (ROOT / "k8s/logging/fluent-bit-config.yaml").read_text(encoding="utf-8")
    assert "helm install fluent-bit fluent/fluent-bit -f this-file.yaml" not in source
    configmap = yaml.safe_load(source)
    fluent_conf = configmap["data"]["fluent-bit.conf"]
    assert "/var/log/containers/*_university-ecosystem_*.log" in fluent_conf
    assert "/var/log/containers/university-ecosystem*.log" not in fluent_conf
