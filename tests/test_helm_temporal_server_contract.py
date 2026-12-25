"""Contracts of the in-chart Temporal server (off by default)."""

from __future__ import annotations

import subprocess
from pathlib import Path
from typing import Any

import pytest
import yaml

from tests.test_helm_staging_contract import CHART, _helm

ROOT = Path(__file__).resolve().parents[1]
FILES = CHART / "files" / "temporal"
ENABLED = (
    "temporal.server.enabled=true",
    "temporal.server.database.host=postgres.example.internal",
    "temporal.server.jwks.url=https://ue.example.internal:8443/.well-known/jwks.json",
    "temporal.server.jwks.egressCIDRs[0]=192.0.2.10/32",
    "fileProcessor.config.temporalTLSDisabled=false",
    "temporal.server.existingSecret=university-temporal-server",
    "temporal.server.namespaceInit.adminProfileSecret=university-temporal-admin",
)
SERVER_STORE = "university-temporal-server"
STORE_DIR = f"/run/secrets/{SERVER_STORE}"


def _template(*values: str) -> subprocess.CompletedProcess[str]:
    args = [
        _helm(),
        "template",
        "ue",
        str(CHART),
        "--namespace",
        "university-ecosystem",
        "--set",
        "global.environment=development",
        "--set",
        "connections.existingSecret=university-connections",
        "--set",
        "applicationSecrets.existingSecret=university-application",
    ]
    for value in values:
        args.extend(("--set", value))
    return subprocess.run(  # noqa: S603 - fixed local Helm executable and arguments
        args, capture_output=True, text=True, encoding="utf-8", check=False
    )


def _render(*values: str) -> list[dict[str, Any]]:
    result = _template(*values)
    assert result.returncode == 0, result.stderr
    return [doc for doc in yaml.safe_load_all(result.stdout) if doc]


def _one(docs: list[dict[str, Any]], kind: str, name: str) -> dict[str, Any]:
    (found,) = [d for d in docs if d["kind"] == kind and d["metadata"]["name"] == name]
    return found


def _compose_images() -> dict[str, str]:
    compose = yaml.safe_load((ROOT / "docker-compose.yml").read_text(encoding="utf-8"))
    return {name: svc.get("image", "") for name, svc in compose["services"].items()}


@pytest.fixture(scope="module")
def rendered() -> list[dict[str, Any]]:
    return _render(*ENABLED)


@pytest.mark.parametrize(
    ("copy", "source"),
    [
        ("config.yaml", "services/temporal/config.yaml"),
        ("entrypoint.sh", "services/temporal/entrypoint.sh"),
        ("namespace-init.sh", "scripts/temporal/namespace-init.sh"),
    ],
)
def test_chart_files_are_copies_of_the_compose_files(copy: str, source: str) -> None:
    assert (FILES / copy).read_bytes() == (ROOT / source).read_bytes()


def test_server_is_off_by_default() -> None:
    docs = _render()
    assert not [d for d in docs if "temporal" in d["metadata"]["name"]]
    processor = _one(docs, "Deployment", "ue-university-ecosystem-file-processor")
    env = processor["spec"]["template"]["spec"]["containers"][0]["env"]
    assert "SSL_CERT_FILE" not in {entry["name"] for entry in env}


def test_config_replaces_only_the_database_and_shard_count(
    rendered: list[dict[str, Any]],
) -> None:
    config = _one(rendered, "ConfigMap", "ue-university-ecosystem-temporal")["data"]
    source = (FILES / "config.yaml").read_text(encoding="utf-8")
    assert config["docker.yaml"] == source.replace(
        "postgres:5432", "postgres.example.internal:5432"
    )
    parsed = yaml.safe_load(config["docker.yaml"])
    assert parsed["global"]["authorization"]["authorizer"] == "default"
    assert (
        parsed["clusterMetadata"]["clusterInformation"]["active"]["rpcAddress"]
        == "temporal:7233"
    )


def test_pods_use_the_compose_images_and_are_hardened(
    rendered: list[dict[str, Any]],
) -> None:
    images = _compose_images()
    server = _one(rendered, "Deployment", "ue-university-ecosystem-temporal")
    job = _one(rendered, "Job", "ue-university-ecosystem-temporal-schema")
    server_spec = server["spec"]["template"]["spec"]
    job_spec = job["spec"]["template"]["spec"]
    containers = [*server_spec["containers"], *job_spec["containers"]]
    assert [c["image"] for c in containers] == [
        images["temporal"],
        images["temporal-namespace-init"],
        images["temporal-admin-tools"],
    ]
    for spec in (server_spec, job_spec):
        assert spec["securityContext"]["runAsNonRoot"] is True
        assert spec["securityContext"]["runAsUser"] == 1000
        assert spec["automountServiceAccountToken"] is False
    for container in containers:
        context = container["securityContext"]
        assert context["readOnlyRootFilesystem"] is True
        assert context["allowPrivilegeEscalation"] is False
        assert context["capabilities"] == {"drop": ["ALL"]}
        assert set(container["resources"]) == {"requests", "limits"}
        assert not [e for e in container["env"] if "valueFrom" in e]
    server_container, init = server_spec["containers"]
    assert {"startupProbe", "readinessProbe", "livenessProbe"} <= set(server_container)
    assert "readinessProbe" in init


def test_one_replica_without_a_disruption_budget(
    rendered: list[dict[str, Any]],
) -> None:
    server = _one(rendered, "Deployment", "ue-university-ecosystem-temporal")
    assert server["spec"]["replicas"] == 1
    assert server["spec"]["strategy"] == {"type": "Recreate"}
    assert not [
        d
        for d in rendered
        if d["kind"] == "PodDisruptionBudget" and "temporal" in d["metadata"]["name"]
    ]


def test_server_keeps_authorization_and_frontend_tls(
    rendered: list[dict[str, Any]],
) -> None:
    server = _one(rendered, "Deployment", "ue-university-ecosystem-temporal")
    container, init = server["spec"]["template"]["spec"]["containers"]
    env = {entry["name"]: entry["value"] for entry in container["env"]}
    assert env["TEMPORAL_FRONTEND_TLS_CERT_FILE"] == f"{STORE_DIR}/tls.crt"
    assert env["TEMPORAL_FRONTEND_TLS_KEY_FILE"] == f"{STORE_DIR}/tls.key"
    assert env["TEMPORAL_JWKS_URL"].startswith("https://")
    assert "POSTGRES_PWD" not in env
    assert "--allow-no-auth" not in yaml.safe_dump(server)
    assert {e["name"] for e in init["env"]} == {"TEMPORAL_TLS_CA_FILE"}

    service = _one(rendered, "Service", "temporal")
    assert [p["port"] for p in service["spec"]["ports"]] == [7233, 8000]


def test_secrets_are_mounted_files_with_the_least_keys(
    rendered: list[dict[str, Any]],
) -> None:
    server = _one(rendered, "Deployment", "ue-university-ecosystem-temporal")
    volumes = {
        v["name"]: v["secret"]
        for v in server["spec"]["template"]["spec"]["volumes"]
        if "secret" in v
    }
    keys = {n: {i["key"] for i in v["items"]} for n, v in volumes.items()}
    assert keys == {
        "secret-temporal": {"db-password", "jwks-ca.crt", "tls.crt", "tls.key"},
        "namespace-ca": {"ca.crt"},
        "worker-token": {"temporal-api-key"},
        "admin-profile": {"profile.toml"},
    }
    assert volumes["admin-profile"]["optional"] is True
    job = _one(rendered, "Job", "ue-university-ecosystem-temporal-schema")
    (job_secret,) = [
        v["secret"] for v in job["spec"]["template"]["spec"]["volumes"] if "secret" in v
    ]
    assert [i["key"] for i in job_secret["items"]] == ["db-password"]


def test_schema_job_runs_before_the_release_with_its_own_isolation(
    rendered: list[dict[str, Any]],
) -> None:
    job = _one(rendered, "Job", "ue-university-ecosystem-temporal-schema")
    policy = _one(rendered, "NetworkPolicy", "ue-temporal-schema-policy")
    for doc, weight in ((policy, "-20"), (job, "-10")):
        annotations = doc["metadata"]["annotations"]
        assert annotations["helm.sh/hook"] == "pre-install,pre-upgrade"
        assert annotations["helm.sh/hook-weight"] == weight
    labels = job["spec"]["template"]["metadata"]["labels"]
    assert policy["spec"]["podSelector"]["matchLabels"].items() <= labels.items()
    assert policy["spec"]["ingress"] == []
    script = job["spec"]["template"]["spec"]["containers"][0]["args"][0]
    assert "setup-schema -v 0.0" in script
    assert "temporal_visibility:visibility" in script
    assert "--pw" not in script


def test_network_policy_admits_only_the_file_processor_and_prometheus(
    rendered: list[dict[str, Any]],
) -> None:
    policy = _one(rendered, "NetworkPolicy", "ue-temporal-policy")["spec"]
    assert policy["policyTypes"] == ["Ingress", "Egress"]
    processor, metrics = policy["ingress"]
    assert processor["ports"] == [{"protocol": "TCP", "port": 7233}]
    (peer,) = processor["from"]
    assert set(peer) == {"podSelector"}
    assert (
        peer["podSelector"]["matchLabels"]["app.kubernetes.io/component"]
        == "file-processor"
    )
    assert metrics["ports"] == [{"protocol": "TCP", "port": 8000}]
    database, jwks, dns = policy["egress"]
    assert database["ports"] == [{"protocol": "TCP", "port": 5432}]
    assert jwks == {
        "to": [{"ipBlock": {"cidr": "192.0.2.10/32"}}],
        "ports": [{"protocol": "TCP", "port": 8443}],
    }
    assert {p["port"] for p in dns["ports"]} == {53}
    processor_policy = _one(rendered, "NetworkPolicy", "ue-file-processor-policy")
    server = _one(rendered, "Deployment", "ue-university-ecosystem-temporal")
    labels = server["spec"]["template"]["metadata"]["labels"]
    assert any(
        peer.get("podSelector", {}).get("matchLabels", {}).items() <= labels.items()
        and rule["ports"] == [{"protocol": "TCP", "port": 7233}]
        for rule in processor_policy["spec"]["egress"]
        for peer in rule.get("to", [])
        if peer.get("podSelector", {}).get("matchLabels")
    )


def test_file_processor_trusts_the_temporal_certificate_authority(
    rendered: list[dict[str, Any]],
) -> None:
    processor = _one(rendered, "Deployment", "ue-university-ecosystem-file-processor")
    spec = processor["spec"]["template"]["spec"]
    env = {e["name"]: e.get("value") for e in spec["containers"][0]["env"]}
    assert env["SSL_CERT_FILE"] == f"{STORE_DIR}/ca.crt"
    (volume,) = [
        v["secret"]
        for v in spec["volumes"]
        if v.get("secret", {}).get("secretName") == SERVER_STORE
    ]
    assert [i["key"] for i in volume["items"]] == ["ca.crt"]


@pytest.mark.parametrize(
    ("override", "message"),
    [
        ("temporal.server.database.host=", "database.host must be set"),
        ("temporal.server.jwks.url=http://ue.example.internal/jwks", "https URL"),
        ("temporal.server.jwks.egressCIDRs=null", "egressCIDRs"),
        ("temporal.server.jwks.egressCIDRs[0]=0.0.0.0/0", "egressCIDRs"),
        ("fileProcessor.config.temporalTLSDisabled=true", "temporalTLSDisabled=false"),
        ("fileProcessor.config.temporalHost=other:7233", "temporalHost=temporal:7233"),
        ("temporal.server.image=temporalio/server:latest", "image"),
    ],
)
def test_unsafe_settings_fail_the_render(override: str, message: str) -> None:
    result = _template(*ENABLED, override)
    assert result.returncode != 0
    assert message in result.stderr
