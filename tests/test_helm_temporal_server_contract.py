"""Contracts of the in-chart Temporal server (off by default)."""

from __future__ import annotations

import asyncio
import os
import re
import shlex
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest
import yaml

from scripts.quality import helm_rendered_target_overlay
from tests.test_helm_staging_contract import CHART, _helm, _render_staging

ROOT = Path(__file__).resolve().parents[1]
FILES = CHART / "files" / "temporal"
ENABLED = (
    "fileProcessor.enabled=true",
    "temporal.server.enabled=true",
    "temporal.server.database.host=postgres.example.internal",
    "temporal.server.database.egressCIDRs[0]=198.51.100.10/32",
    "temporal.server.jwks.url=https://ue.example.internal:8443/.well-known/jwks.json",
    "temporal.server.jwks.egressCIDRs[0]=192.0.2.10/32",
    "fileProcessor.config.temporalTLSDisabled=false",
    "temporal.server.existingSecret=university-temporal-server",
    "temporal.server.namespaceInit.adminProfileSecret=university-temporal-admin",
)
ENABLED_WITHOUT_DB_CIDRS = tuple(
    entry
    for entry in ENABLED
    if not entry.startswith("temporal.server.database.egressCIDRs")
)
SERVER_STORE = "university-temporal-server"
STORE_DIR = f"/run/secrets/{SERVER_STORE}"


async def _run(args: list[str]) -> tuple[int, str, str]:
    process = await asyncio.create_subprocess_exec(
        *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
    )
    try:
        stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=60)
    except TimeoutError:
        process.kill()
        await process.wait()
        raise
    assert process.returncode is not None
    return process.returncode, stdout.decode("utf-8"), stderr.decode("utf-8")


def _template(*values: str) -> tuple[int, str, str]:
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
    return _execute(args)


def _execute(args: list[str]) -> tuple[int, str, str]:
    # Windows needs the proactor loop for subprocesses.
    if sys.platform == "win32":
        return asyncio.run(_run(args), loop_factory=asyncio.ProactorEventLoop)
    return asyncio.run(_run(args))


def _render(*values: str) -> list[dict[str, Any]]:
    status, rendered_text, errors = _template(*values)
    assert status == 0, errors
    return [doc for doc in yaml.safe_load_all(rendered_text) if doc]


def test_the_scan_overlay_renders_its_feature_profile() -> None:
    # The Semgrep overlay turns every feature on; the chart must accept its values.
    (command,) = (
        profile["command"]
        for profile in helm_rendered_target_overlay._commands(ROOT, _helm())
        if profile["name"] == "university-feature-enabled-development"
    )
    status, _, errors = _execute(command)
    assert status == 0, errors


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
    docs = _render("fileProcessor.enabled=true")
    assert not [d for d in docs if "temporal" in d["metadata"]["name"]]
    processor = _one(docs, "Deployment", "ue-university-ecosystem-file-processor")
    env = processor["spec"]["template"]["spec"]["containers"][0]["env"]
    env_names = {entry["name"] for entry in env}
    assert "SSL_CERT_FILE" not in env_names
    assert "SSL_CERT_DIR" not in env_names


def test_config_replaces_only_the_database_and_shard_count(
    rendered: list[dict[str, Any]],
) -> None:
    config = _one(rendered, "ConfigMap", "ue-university-ecosystem-temporal")["data"]
    source = (FILES / "config.yaml").read_text(encoding="utf-8")
    expected = (
        source.replace("postgres:5432", "postgres.example.internal:5432")
        .replace(
            "numHistoryShards: 4  # dev-sized; production uses 512+",
            "numHistoryShards: 512",
        )
        .replace(
            'connectProtocol: "tcp"',
            'connectProtocol: "tcp"\n        tls:\n          enabled: true'
            "\n          enableHostVerification: true",
        )
    )
    assert config["docker.yaml"] == expected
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
        assert container["imagePullPolicy"] == "Always"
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
    prom = yaml.safe_load((CHART / "values.yaml").read_text(encoding="utf-8"))[
        "networkPolicy"
    ]["prometheus"]
    assert metrics["from"] == [
        {
            "namespaceSelector": {"matchLabels": prom["namespaceSelector"]},
            "podSelector": {"matchLabels": prom["podSelector"]},
        }
    ]
    database, jwks, dns = policy["egress"]
    assert database == {
        "to": [{"ipBlock": {"cidr": "198.51.100.10/32"}}],
        "ports": [{"protocol": "TCP", "port": 5432}],
    }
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
    assert "SSL_CERT_FILE" not in env
    assert env["SSL_CERT_DIR"] == STORE_DIR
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
        ("fileProcessor.enabled=false", "requires fileProcessor.enabled=true"),
        ("fileProcessor.config.temporalTLSDisabled=true", "temporalTLSDisabled=false"),
        ("fileProcessor.config.temporalHost=other:7233", "temporalHost=temporal:7233"),
        ("temporal.server.image=temporalio/server:latest", "image"),
    ],
)
def test_unsafe_settings_fail_the_render(override: str, message: str) -> None:
    status, _, errors = _template(*ENABLED, override)
    assert status != 0
    assert message in errors


@pytest.mark.parametrize(
    ("values", "messages"),
    [
        (ENABLED_WITHOUT_DB_CIDRS, ("database.egressCIDRs",)),
        (
            (
                *ENABLED_WITHOUT_DB_CIDRS,
                "temporal.server.database.egressCIDRs[0]=0.0.0.0/0",
            ),
            ("egressCIDRs",),
        ),
        (
            (
                *ENABLED_WITHOUT_DB_CIDRS,
                "temporal.server.database.egressCIDRs[0]=10.0.0.0/7",
            ),
            ("egressCIDRs",),
        ),
        (
            (
                *ENABLED_WITHOUT_DB_CIDRS,
                "temporal.server.database.namespaceSelector.name=database",
            ),
            ("namespaceSelector", "podSelector"),
        ),
        (
            (
                *ENABLED_WITHOUT_DB_CIDRS,
                "temporal.server.database.podSelector.app=postgres",
            ),
            ("namespaceSelector", "podSelector"),
        ),
        (
            (
                *ENABLED,
                "temporal.server.database.namespaceSelector.name=database",
                "temporal.server.database.podSelector.app=postgres",
            ),
            ("not both",),
        ),
    ],
)
def test_database_peer_validation_rejects_invalid_configurations(
    values: tuple[str, ...], messages: tuple[str, ...]
) -> None:
    status, _, errors = _template(*values)
    assert status != 0
    for message in messages:
        assert message in errors


def test_database_egress_accepts_namespace_and_pod_selectors() -> None:
    docs = _render(
        *ENABLED_WITHOUT_DB_CIDRS,
        "temporal.server.database.namespaceSelector.name=database",
        "temporal.server.database.podSelector.app=postgres",
    )
    expected = {
        "to": [
            {
                "namespaceSelector": {"matchLabels": {"name": "database"}},
                "podSelector": {"matchLabels": {"app": "postgres"}},
            }
        ],
        "ports": [{"protocol": "TCP", "port": 5432}],
    }
    for name in ("ue-temporal-policy", "ue-temporal-schema-policy"):
        database = _one(docs, "NetworkPolicy", name)["spec"]["egress"][0]
        assert database == expected


def _database_tls(
    docs: list[dict[str, Any]],
) -> tuple[list[dict[str, Any] | None], dict[str, str], dict[str, Any]]:
    # The staging values override the full name, so match by suffix.
    (config,) = [
        d["data"]
        for d in docs
        if d["kind"] == "ConfigMap" and d["metadata"]["name"].endswith("-temporal")
    ]
    stores = yaml.safe_load(config["docker.yaml"])["persistence"]["datastores"]
    (job,) = [
        d
        for d in docs
        if d["kind"] == "Job" and d["metadata"]["name"].endswith("-temporal-schema")
    ]
    job_spec = job["spec"]["template"]["spec"]
    env = {e["name"]: e["value"] for e in job_spec["containers"][0]["env"]}
    return [store["sql"].get("tls") for store in stores.values()], env, job_spec


def test_database_connections_use_verified_tls_by_default(
    rendered: list[dict[str, Any]],
) -> None:
    stores, env, _ = _database_tls(rendered)
    assert stores == [{"enabled": True, "enableHostVerification": True}] * 2
    assert env["SQL_TLS"] == "true"
    assert "SQL_TLS_CA_FILE" not in env
    assert "SQL_TLS_DISABLE_HOST_VERIFICATION" not in env


def test_database_ca_reaches_the_server_and_the_schema_job() -> None:
    docs = _render(*ENABLED, "temporal.server.database.tls.caKey=db-ca.crt")
    stores, env, job_spec = _database_tls(docs)
    ca_file = f"{STORE_DIR}/db-ca.crt"
    assert [store["caFile"] for store in stores] == [ca_file] * 2
    assert env["SQL_TLS_CA_FILE"] == ca_file
    server = _one(docs, "Deployment", "ue-university-ecosystem-temporal")
    for spec in (server["spec"]["template"]["spec"], job_spec):
        (mounted,) = [
            v["secret"] for v in spec["volumes"] if v["name"] == "secret-temporal"
        ]
        assert "db-ca.crt" in {item["key"] for item in mounted["items"]}


def test_database_tls_can_be_switched_off_only_in_development() -> None:
    docs = _render(*ENABLED, "temporal.server.database.tls.enabled=false")
    stores, env, _ = _database_tls(docs)
    assert stores == [None, None]
    assert not [name for name in env if name.startswith("SQL_TLS")]


def test_development_can_disable_database_host_verification_while_keeping_tls() -> None:
    docs = _render(*ENABLED, "temporal.server.database.tls.hostVerification=false")
    stores, env, _ = _database_tls(docs)
    assert stores == [{"enabled": True, "enableHostVerification": False}] * 2
    assert env["SQL_TLS"] == "true"
    assert env["SQL_TLS_DISABLE_HOST_VERIFICATION"] == "true"
    assert "SQL_TLS_CA_FILE" not in env


def _render_profile(environment: str, *values: str) -> list[dict[str, Any]]:
    """A complete staging/production render with the Temporal server on."""

    extra = ["--set", f"global.environment={environment}"]
    if environment == "production":
        extra.extend(("--set", "ingress.issuer.kind=ClusterIssuer"))
        extra.extend(("--set", "ingress.issuer.name=letsencrypt-prod"))
        extra.extend(("--set", "internalHttpMTLS.enabled=true"))
    for value in (*ENABLED, *values):
        extra.extend(("--set", value))
    extra.extend(("--set-string", "fileProcessor.config.temporalHost=temporal:7233"))
    return _render_staging(*extra, release_name="ue")


@pytest.mark.parametrize("environment", ["staging", "production"])
def test_production_profiles_refuse_unverified_database_tls(environment: str) -> None:
    stores, env, _ = _database_tls(_render_profile(environment))
    assert stores == [{"enabled": True, "enableHostVerification": True}] * 2
    assert env["SQL_TLS"] == "true"
    for setting in ("enabled", "hostVerification"):
        with pytest.raises(subprocess.CalledProcessError) as refused:
            _render_profile(
                environment, f"temporal.server.database.tls.{setting}=false"
            )
        assert "must be true in staging/production" in refused.value.stderr


def test_shard_count_can_be_chosen_per_installation() -> None:
    docs = _render(*ENABLED, "temporal.server.numHistoryShards=16")
    config = _one(docs, "ConfigMap", "ue-university-ecosystem-temporal")["data"]
    assert (
        yaml.safe_load(config["docker.yaml"])["persistence"]["numHistoryShards"] == 16
    )


def test_schema_job_may_reach_only_the_database_and_dns(
    rendered: list[dict[str, Any]],
) -> None:
    policy = _one(rendered, "NetworkPolicy", "ue-temporal-schema-policy")["spec"]
    database, dns = policy["egress"]
    assert database == {
        "to": [{"ipBlock": {"cidr": "198.51.100.10/32"}}],
        "ports": [{"protocol": "TCP", "port": 5432}],
    }
    assert set(dns) == {"to", "ports"}
    assert {p["port"] for p in dns["ports"]} == {53}


def test_pod_profile_and_sidecar_wrapper(rendered: list[dict[str, Any]]) -> None:
    server = _one(rendered, "Deployment", "ue-university-ecosystem-temporal")
    job = _one(rendered, "Job", "ue-university-ecosystem-temporal-schema")
    for doc in (server, job):
        profile = doc["spec"]["template"]["spec"]["securityContext"]["seccompProfile"]
        assert profile == {"type": "RuntimeDefault"}
    script = server["spec"]["template"]["spec"]["containers"][1]["args"][0]
    assert (
        script.split()
        == (
            "set -eu /bin/sh /etc/temporal/scripts/namespace-init.sh"
            " : > /tmp/namespace-ready exec sleep infinity"
        ).split()
    )


# Stands for the CLI: the frontend refuses the first calls because it is not
# listening yet; after that the worker token works once the namespace exists, and
# the admin profile works only while its token lives.
_FAKE_TEMPORAL = """#!/bin/sh
state='@STATE@'
calls=0
[ -f "$state/calls" ] && read -r calls < "$state/calls"
echo $((calls + 1)) > "$state/calls"
fail_calls=2
[ -f "$state/fail-calls" ] && read -r fail_calls < "$state/fail-calls"
[ "$calls" -ge "$fail_calls" ] || exit 1
case "$*" in
  *worker.toml*"namespace describe"* | *"namespace describe"*worker.toml*)
    [ -e "$state/namespace" ] ;;
  *)
    [ -e "$state/admin-valid" ] || exit 1
    case "$*" in
      *"cluster health"*)
        if [ -e "$state/expire-admin-on-health" ]; then
          rm -f "$state/admin-valid"
        else
          :
        fi ;;
      *"namespace create"*) : > "$state/namespace" ;;
      *) [ -e "$state/namespace" ] ;;
    esac ;;
esac
"""


def _run_namespace_init(tmp_path: Path, *present: str, fail_calls: int = 2) -> int:
    """Run the sidecar script with its fixed paths moved below ``tmp_path``."""

    root = tmp_path.as_posix()
    for name in ("runtime", "bootstrap", "worker", "state"):
        (tmp_path / name).mkdir()
    (tmp_path / "bootstrap" / "profile.toml").write_text("kept", encoding="utf-8")
    (tmp_path / "worker" / "token").write_text("a.b.c", encoding="utf-8")
    for name in present:
        (tmp_path / "state" / name).touch()
    if fail_calls != 2:
        (tmp_path / "state" / "fail-calls").write_text(
            f"{fail_calls}\n", encoding="utf-8", newline="\n"
        )
    fake = tmp_path / "temporal"
    fake.write_text(
        _FAKE_TEMPORAL.replace("@STATE@", f"{root}/state"),
        encoding="utf-8",
        newline="\n",
    )
    source = (ROOT / "scripts/temporal/namespace-init.sh").read_text(encoding="utf-8")
    for old, new in (
        ("set -eu\n", "set -eu\nid() { echo 1000; }\nsleep() { :; }\n"),
        ("/run/temporal-bootstrap-runtime", f"{root}/runtime"),
        ("/run/temporal-bootstrap/", f"{root}/bootstrap/"),
        ("/run/temporal-worker/", f"{root}/worker/"),
        ("HOME=/tmp temporal ", f"HOME=/tmp sh '{fake.as_posix()}' "),
    ):
        assert old in source, old
        source = source.replace(old, new)
    script = tmp_path / "namespace-init.sh"
    script.write_text(source, encoding="utf-8", newline="\n")
    git_sh = Path("C:/Program Files/Git/bin/sh.exe")
    shell = shutil.which("sh") or (
        str(git_sh) if sys.platform == "win32" and git_sh.is_file() else None
    )
    assert shell, "POSIX sh is required to exercise the namespace script"
    args = [shell, script.as_posix()]
    if sys.platform == "win32":
        status, _, _ = asyncio.run(_run(args), loop_factory=asyncio.ProactorEventLoop)
    else:
        status, _, _ = asyncio.run(_run(args))
    return status


def test_restart_with_an_expired_admin_profile_ends_on_the_worker_token(
    tmp_path: Path,
) -> None:
    assert _run_namespace_init(tmp_path, "namespace") == 0


def test_restart_retries_past_startup_refusals_with_expired_admin_profile(
    tmp_path: Path,
) -> None:
    assert _run_namespace_init(tmp_path, "namespace", fail_calls=3) == 0


def test_admin_expiry_after_health_check_falls_back_to_worker_token(
    tmp_path: Path,
) -> None:
    assert (
        _run_namespace_init(
            tmp_path,
            "namespace",
            "admin-valid",
            "expire-admin-on-health",
            fail_calls=1,
        )
        == 0
    )


def test_first_start_creates_the_namespace_with_a_live_admin_profile(
    tmp_path: Path,
) -> None:
    assert _run_namespace_init(tmp_path, "admin-valid") == 0
    assert (tmp_path / "state" / "namespace").exists()


def test_neither_credential_working_fails_the_start(tmp_path: Path) -> None:
    assert _run_namespace_init(tmp_path) == 1


_COMPOSE_TAG_RE = re.compile(
    r"(?m)^([ \t]*(?:-[ \t]+|[^#\r\n:]+:[ \t]+))"
    r"!(?:override|reset)(?=[ \t]|$)"
)

_STUB_TEMPORAL_SQL_TOOL = """#!/bin/sh
set -eu

db=""
subcmd=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --db)
      if [ "$#" -lt 2 ]; then
        printf '%s\\n' "ERROR: missing value for --db" >&2
        exit 2
      fi
      db="$2"
      shift 2
      ;;
    --db=*)
      db="${1#--db=}"
      shift
      ;;
    setup-schema|update-schema)
      subcmd="$1"
      shift
      ;;
    --plugin|--ep|-p|-u|--pw|-d|-v|--tls-ca-file)
      if [ "$#" -ge 2 ]; then
        shift 2
      else
        shift
      fi
      ;;
    *)
      shift
      ;;
  esac
done

if [ -z "$db" ] || [ -z "$subcmd" ]; then
  printf '%s\\n' "ERROR: expected --db <name> and setup-schema|update-schema" >&2
  exit 2
fi

printf '%s:%s\\n' "$db" "$subcmd" >> "$STUB_STATE_DIR/calls.log"

case "$subcmd" in
  update-schema)
    if [ "${STUB_MODE:-}" = "connection_error" ]; then
      printf '%s\\n' "ERROR: connection refused" >&2
      exit 1
    fi
    if [ -f "$STUB_STATE_DIR/$db.initialized" ]; then
      exit 0
    fi
    msg='ERROR: relation "schema_version" does not exist (SQLSTATE 42P01)'
    printf '%s\\n' "$msg" >&2
    exit 1
    ;;
  setup-schema)
    if [ -f "$STUB_STATE_DIR/$db.initialized" ]; then
      msg='ERROR: relation "schema_version" already exists (SQLSTATE 42P07)'
      printf '%s\\n' "$msg" >&2
      exit 1
    fi
    : > "$STUB_STATE_DIR/$db.initialized"
    exit 0
    ;;
esac
"""


def _posix_sh() -> str:
    shell = shutil.which("sh")
    if shell:
        return shell
    git_sh = Path(r"C:\Program Files\Git\bin\sh.exe")
    if git_sh.exists():
        return str(git_sh)
    raise AssertionError("POSIX sh is required to run schema bootstrap scripts")


def _compose_bootstrap_script(filename: str) -> str:
    text = (ROOT / filename).read_text(encoding="utf-8")
    cleaned = _COMPOSE_TAG_RE.sub(r"\1", text)
    compose = yaml.safe_load(cleaned)
    assert isinstance(compose, dict)
    command = compose["services"]["temporal-admin-tools"]["command"]
    assert isinstance(command, list) and command
    script = command[0]
    assert isinstance(script, str)
    return script.replace("$$", "$")


async def _run_with_env(args: list[str], env: dict[str, str]) -> tuple[int, str, str]:
    process = await asyncio.create_subprocess_exec(
        *args,
        env=env,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=30)
    except TimeoutError:
        process.kill()
        await process.wait()
        raise
    assert process.returncode is not None
    return process.returncode, stdout.decode("utf-8"), stderr.decode("utf-8")


def _run_bootstrap(
    script: str,
    bin_dir: Path,
    state_dir: Path,
    *,
    sql_credential: str,
    stub_mode: str = "",
) -> tuple[int, str, str]:
    env = os.environ.copy()
    existing_path = env.get("PATH", "")
    env["PATH"] = (
        f"{bin_dir}{os.pathsep}{existing_path}" if existing_path else str(bin_dir)
    )
    env["STUB_STATE_DIR"] = state_dir.as_posix()
    env["STUB_MODE"] = stub_mode
    env["SQL_USER"] = "ue_temporal"
    env["SQL_PASSWORD"] = sql_credential
    args = [_posix_sh(), "-c", script.replace("\r\n", "\n")]
    if sys.platform == "win32":
        return asyncio.run(
            _run_with_env(args, env), loop_factory=asyncio.ProactorEventLoop
        )
    return asyncio.run(_run_with_env(args, env))


@pytest.mark.parametrize(
    "source",
    ["helm", "docker-compose.yml", "docker-compose.full.yml"],
)
def test_schema_bootstrap_is_idempotent_and_propagates_errors(
    source: str,
    rendered: list[dict[str, Any]],
    tmp_path: Path,
) -> None:
    password_file = tmp_path / "db-password"
    password_file.write_text(f"stub-{tmp_path.name}", encoding="utf-8", newline="\n")
    sql_credential = password_file.read_text(encoding="utf-8")

    if source == "helm":
        job = _one(rendered, "Job", "ue-university-ecosystem-temporal-schema")
        script = job["spec"]["template"]["spec"]["containers"][0]["args"][0]
        secret_path = f"{STORE_DIR}/db-password"
        assert secret_path in script
        script = script.replace(secret_path, shlex.quote(password_file.as_posix()))
    else:
        script = _compose_bootstrap_script(source)

    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    stub = bin_dir / "temporal-sql-tool"
    stub.write_text(_STUB_TEMPORAL_SQL_TOOL, encoding="utf-8", newline="\n")
    stub.chmod(0o755)

    state_dir = tmp_path / "state"
    state_dir.mkdir()
    calls_log = state_dir / "calls.log"

    first_rc, _, first_err = _run_bootstrap(
        script, bin_dir, state_dir, sql_credential=sql_credential
    )
    assert first_rc == 0, first_err
    first_calls = calls_log.read_text(encoding="utf-8").splitlines()
    for db in ("temporal", "temporal_visibility"):
        assert (state_dir / f"{db}.initialized").exists()
        assert [line for line in first_calls if line.startswith(f"{db}:")] == [
            f"{db}:update-schema",
            f"{db}:setup-schema",
            f"{db}:update-schema",
        ]
    assert len(first_calls) == 6

    calls_log.write_text("", encoding="utf-8", newline="\n")
    second_rc, _, second_err = _run_bootstrap(
        script, bin_dir, state_dir, sql_credential=sql_credential
    )
    assert second_rc == 0, second_err
    second_calls = calls_log.read_text(encoding="utf-8").splitlines()
    assert not [call for call in second_calls if call.endswith(":setup-schema")]
    assert second_calls == [
        "temporal:update-schema",
        "temporal_visibility:update-schema",
    ]

    error_state_dir = tmp_path / "state-error"
    error_state_dir.mkdir()
    error_rc, _, error_err = _run_bootstrap(
        script,
        bin_dir,
        error_state_dir,
        sql_credential=sql_credential,
        stub_mode="connection_error",
    )
    assert error_rc != 0
    assert "connection refused" in error_err
    error_calls_log = error_state_dir / "calls.log"
    error_calls = (
        error_calls_log.read_text(encoding="utf-8").splitlines()
        if error_calls_log.exists()
        else []
    )
    assert error_calls
    assert not [call for call in error_calls if call.endswith(":setup-schema")]
