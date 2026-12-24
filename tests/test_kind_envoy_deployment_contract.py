"""Static contract for the prepared kind + Envoy Gateway deployment (ADR-060).

Nothing here needs a cluster. The tests render the Helm chart with the kind
overlay, parse the edge and dependency manifests, and compare them with the
sources they were derived from: the Caddyfile, the Compose files, the existing
kind proofs and the chart's own policies. They are the only evidence the profile
has until its first run, so each one names the failure it prevents.
"""

from __future__ import annotations

import asyncio
import copy
import functools
import ipaddress
import json
import os
import re
import shlex
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import pytest
import yaml

from tests.test_gateway_api_helm_contract import _render

ROOT = Path(__file__).resolve().parents[1]
KIND = ROOT / "deploy" / "kind"
CHART = ROOT / "charts" / "university-ecosystem"
SCRIPT = KIND / "ue-kind.sh"
ADR = ROOT / "docs" / "adr" / "ADR-060-envoy-gateway-kind-deployment.md"
CADDYFILE = ROOT / "services" / "caddy" / "Caddyfile"

DIGEST = "sha256:" + "d" * 64
TENANT = "00000000-0000-4000-8000-000000000000"
RELEASE = "ue"
CONNECTIONS_OBJECT = "university-connections"
NAMESPACE = "university-ecosystem"
ENVOY_PEER = {
    "app.kubernetes.io/managed-by": "envoy-gateway",
    "gateway.envoyproxy.io/owning-gateway-name": "ue",
    "gateway.envoyproxy.io/owning-gateway-namespace": NAMESPACE,
}


def _read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def _load_all(path: Path) -> list[dict[str, Any]]:
    return [doc for doc in yaml.safe_load_all(_read(path)) if isinstance(doc, dict)]


def _kind_manifests(directory: str) -> list[dict[str, Any]]:
    documents: list[dict[str, Any]] = []
    for path in sorted((KIND / directory).glob("*.yaml")):
        documents.extend(_load_all(path))
    return documents


def _pins() -> dict[str, str]:
    pins: dict[str, str] = {}
    for line in _read(KIND / "pins.env").splitlines():
        if not line or line.startswith("#"):
            continue
        key, _, value = line.partition("=")
        assert re.fullmatch(r"[A-Z][A-Z0-9_]*", key), line
        pins[key] = value
    return pins


def _shell_constant(path: Path, name: str) -> str:
    match = re.search(rf'^readonly {name}="([^"]+)"', _read(path), re.MULTILINE)
    assert match is not None, f"{name} is not declared in {path.name}"
    return match.group(1)


def _python_constant(path: Path, name: str) -> str:
    match = re.search(rf'^{name} = "([^"]+)"', _read(path), re.MULTILINE)
    assert match is not None, f"{name} is not declared in {path.name}"
    return match.group(1)


def _script_function(name: str) -> str:
    """The body of a top-level function in ue-kind.sh."""
    match = re.search(
        rf"^{name}\(\) \{{\n(.*?)^\}}\n", _read(SCRIPT), re.MULTILINE | re.DOTALL
    )
    assert match is not None, f"{name} is not defined in {SCRIPT.name}"
    return match.group(1)


def _logical_lines(body: str) -> list[str]:
    """Shell lines with backslash continuations joined."""
    lines: list[str] = []
    pending = ""
    for line in body.splitlines():
        if line.endswith("\\"):
            pending += line[:-1].strip() + " "
            continue
        lines.append(pending + line.strip())
        pending = ""
    return lines


def _expand_shell_variables(text: str) -> str:
    """Resolve ${NAME} references the way the pinned script would see them."""

    def value(match: re.Match[str]) -> str:
        name = match.group(1)
        if name == "SCRIPT_DIR":
            return str(KIND)
        if name == "tenant_id":
            return TENANT
        if name == "IMAGE_REPOSITORY_PREFIX":
            return _shell_constant(SCRIPT, name)
        # One synthetic digest stands for every first-party image.
        if re.fullmatch(r"UE_KIND_[A-Z_]+_DIGEST", name):
            return DIGEST
        pins = _pins()
        assert name in pins, f"${{{name}}} is neither a pin nor a known script value"
        return pins[name]

    return re.sub(r"\$\{(\w+)\}", value, text)


def _app_chart_args() -> list[str]:
    """The arguments app_chart_args prints in ue-kind.sh, read from the script itself."""
    statement = next(
        line
        for line in _logical_lines(_script_function("app_chart_args"))
        if line.startswith("printf '%s\\n'")
    )
    words = shlex.split(statement)
    assert words[:2] == ["printf", "%s\\n"]
    args = [_expand_shell_variables(word) for word in words[2:]]
    assert args[0] == "--values"
    # _render names the release "gateway-contract"; the edge manifests address the
    # Services of release "ue". The override makes the workload names equal.
    return [*args, "--set-string", "fullnameOverride=ue-university-ecosystem"]


@dataclass(frozen=True)
class _GeneratedFile:
    """One `printf FORMAT ARGS > "${dir}/PATH"` of generate_secret_files."""

    format: str
    arguments: list[str]


def _generated_files() -> dict[str, _GeneratedFile]:
    """The files the script writes with printf, keyed by their path under the temp dir.

    An argument is recorded by what it reads: the path of another generated file
    ($(< "${dir}/PATH")) or the name of a shell variable ($name).
    """
    files: dict[str, _GeneratedFile] = {}
    for line in _logical_lines(_script_function("generate_secret_files")):
        match = re.fullmatch(r"printf '([^']*)'(.*?) > \"\$\{dir\}/([^\"]+)\"", line)
        if match is None:
            continue
        template, arguments, path = match.groups()
        sources = re.findall(r'"\$\(< "\$\{dir\}/([^"]+)"\)"|"\$(\w+)"', arguments)
        files[path] = _GeneratedFile(template, [file or name for file, name in sources])
    return files


def _render_generated(generated: _GeneratedFile) -> str:
    """printf's output, each argument replaced by a marker naming what it reads."""
    values = tuple(f"<{name}>" for name in generated.arguments)
    return generated.format.replace("\\n", "\n") % values


def _mount_path(pod: dict[str, Any], container: dict[str, Any], secret: str) -> str:
    """Where `container` mounts the projected volume that carries Secret `secret`."""
    volumes = [
        volume["name"]
        for volume in pod["volumes"]
        if any(
            source.get("secret", {}).get("name") == secret
            for source in volume.get("projected", {}).get("sources", [])
        )
    ]
    assert len(volumes) == 1, secret
    mounts = [m for m in container["volumeMounts"] if m["name"] == volumes[0]]
    assert len(mounts) == 1, secret
    assert mounts[0]["readOnly"] is True, secret
    return mounts[0]["mountPath"]


@functools.lru_cache(maxsize=1)
def _rendered() -> tuple[dict[str, Any], ...]:
    result = _render(*_app_chart_args())
    assert result.returncode == 0, result.stderr
    return tuple(
        doc for doc in yaml.safe_load_all(result.stdout) if isinstance(doc, dict)
    )


def _pod_specs(documents: list[dict[str, Any]]) -> list[tuple[str, dict[str, Any]]]:
    specs = []
    for doc in documents:
        kind = doc.get("kind")
        if kind in ("Deployment", "StatefulSet", "Job"):
            specs.append((doc["metadata"]["name"], doc["spec"]["template"]["spec"]))
        elif kind == "CronJob":
            template = doc["spec"]["jobTemplate"]["spec"]["template"]
            specs.append((doc["metadata"]["name"], template["spec"]))
    return specs


def _service_ports(documents: list[dict[str, Any]]) -> set[tuple[str, int]]:
    return {
        (doc["metadata"]["name"], int(port["port"]))
        for doc in documents
        if doc.get("kind") == "Service"
        for port in doc["spec"]["ports"]
    }


# --- pins ------------------------------------------------------------------


def test_tool_and_cluster_pins_equal_the_existing_kind_proofs() -> None:
    pins = _pins()
    netpol = ROOT / "scripts" / "k8s" / "networkpolicy_runtime_proof.sh"
    mtls = ROOT / "scripts" / "kind" / "internal_mtls_proof.sh"
    for name in ("KIND_VERSION", "KUBECTL_VERSION", "HELM_VERSION"):
        assert (
            pins[name] == _shell_constant(netpol, name) == _shell_constant(mtls, name)
        )
    assert pins["KIND_NODE_IMAGE"] == _shell_constant(netpol, "NODE_IMAGE")
    assert pins["CALICO_SHA256"] == "sha256:" + _shell_constant(netpol, "CALICO_SHA256")
    assert pins["CALICO_URL"] == _shell_constant(netpol, "CALICO_URL")
    deploy_workflow = _read(ROOT / ".github" / "workflows" / "deploy.yml")
    assert f"HELM_VERSION: {pins['HELM_VERSION']}" in deploy_workflow


def test_gateway_stack_pins_equal_the_existing_gateway_helper() -> None:
    pins = _pins()
    helper = ROOT / "scripts" / "kind_gateway_api.py"
    assert pins["GATEWAY_API_VERSION"] == _python_constant(
        helper, "GATEWAY_API_BUNDLE_VERSION"
    )
    assert pins["ENVOY_GATEWAY_VERSION"] == _python_constant(
        helper, "ENVOY_GATEWAY_VERSION"
    )
    assert pins["CERT_MANAGER_VERSION"] == _python_constant(
        helper, "CERT_MANAGER_VERSION"
    )
    assert pins["ENVOY_GATEWAY_CHART"] == _python_constant(
        helper, "CONTROLLER_HELM_CHART"
    )
    assert pins["ENVOY_GATEWAY_CRDS_CHART"] == _python_constant(
        helper, "CRD_HELM_CHART"
    )
    assert pins["CERT_MANAGER_CHART"] == _python_constant(
        helper, "CERT_MANAGER_HELM_CHART"
    )
    prerequisites = _read(ROOT / "scripts" / "check_gateway_api_prerequisites.sh")
    assert f'"{pins["ENVOY_GATEWAY_VERSION"]}"' in prerequisites
    assert f"{pins['GATEWAY_API_VERSION']}|standard" in prerequisites


def test_oci_chart_digests_are_pinned() -> None:
    pins = _pins()
    for name in (
        "ENVOY_GATEWAY_CRDS_CHART_DIGEST",
        "ENVOY_GATEWAY_CHART_DIGEST",
        "CERT_MANAGER_CHART_DIGEST",
    ):
        assert re.fullmatch(r"sha256:[0-9a-f]{64}", pins[name]), name


def test_envoy_gateway_and_proxy_pins_match_adopted_v195_digests() -> None:
    pins = _pins()
    assert pins["GATEWAY_API_VERSION"] == "v1.6.1"
    assert pins["ENVOY_GATEWAY_VERSION"] == "v1.9.5"
    assert (
        pins["ENVOY_GATEWAY_CHART_DIGEST"]
        == "sha256:be9fb615d9d7f242d451f0909cca54cb5a672f620ff0e0a31b0ce936c022a7a6"
    )
    assert (
        pins["ENVOY_GATEWAY_CRDS_CHART_DIGEST"]
        == "sha256:4f04c38c4c84fee351cd26246f83824e6cefdaf89e7752790dbd7b3c7c415ba5"
    )
    expected_proxy = (
        "docker.io/envoyproxy/envoy:distroless-v1.39.6"
        "@sha256:1cac8b3a2f72d5a0918f54d7b49e68aae0b0ba325c2d50c8a9a3fff7a4d1f994"
    )
    assert pins["ENVOY_PROXY_IMAGE"] == expected_proxy
    proxy = next(doc for doc in _kind_manifests("edge") if doc["kind"] == "EnvoyProxy")
    container = proxy["spec"]["provider"]["kubernetes"]["envoyDeployment"]["container"]
    assert container["image"] == expected_proxy


def test_dependency_image_pins_equal_compose_and_chart() -> None:
    pins = _pins()
    compose = _read(ROOT / "docker-compose.yml") + _read(
        ROOT / "docker-compose.full.yml"
    )
    for name in (
        "POSTGRES_IMAGE",
        "SEAWEEDFS_IMAGE",
        "SPICEDB_IMAGE",
        "TEMPORAL_TOOLS_IMAGE",
        "FLAGD_IMAGE",
    ):
        assert f"image: {pins[name]}" in compose, name
    values = _read(CHART / "values.yaml")
    for name in (
        "REDIS_IMAGE_DIGEST",
        "REDIS_METRICS_IMAGE_DIGEST",
        "NATS_IMAGE_DIGEST",
    ):
        assert f"digest: {pins[name]}" in values, name


def test_every_image_in_the_kind_manifests_is_digest_pinned_and_in_the_pins() -> None:
    pins = _pins()
    known = {
        pins[name]
        for name in (
            "POSTGRES_IMAGE",
            "SEAWEEDFS_IMAGE",
            "SPICEDB_IMAGE",
            "TEMPORAL_TOOLS_IMAGE",
            "ENVOY_PROXY_IMAGE",
        )
    }
    found: set[str] = set()
    manifests = [
        *sorted((KIND / "edge").glob("*.yaml")),
        *sorted((KIND / "deps").glob("*.yaml")),
    ]
    for path in manifests:
        for reference in re.findall(
            r"^\s*image:\s*['\"]?([^\s#'\"]+)", _read(path), re.MULTILINE
        ):
            assert re.search(r"@sha256:[0-9a-f]{64}$", reference), (
                path.name,
                reference,
            )
            assert reference in known, (path.name, reference)
            found.add(reference)
    assert found == known


# --- the cluster and the script ----------------------------------------------


def _git_bash() -> str | None:
    if os.name == "nt":
        candidate = Path(r"C:\Program Files\Git\bin\bash.exe")
        return str(candidate) if candidate.is_file() else None
    return "/bin/bash" if Path("/bin/bash").is_file() else None


def test_address_pools_are_disjoint_and_the_only_trusted_proxy_ranges() -> None:
    cluster = yaml.safe_load(_read(KIND / "cluster.yaml"))
    pod_subnet = ipaddress.ip_network(cluster["networking"]["podSubnet"], strict=True)
    service_subnet = ipaddress.ip_network(
        cluster["networking"]["serviceSubnet"], strict=True
    )
    edge = _kind_manifests("edge")
    pools = {
        doc["metadata"]["name"]: doc
        for doc in edge
        if doc.get("kind") == "IPPool"
        and doc.get("apiVersion") == "crd.projectcalico.org/v1"
    }
    assert set(pools) == {
        "default-ipv4-ippool",
        "ue-kind-envoy-pool",
        "ue-kind-gateway-pool",
    }
    default_pool = ipaddress.ip_network(
        pools["default-ipv4-ippool"]["spec"]["cidr"], strict=True
    )
    envoy_spec = pools["ue-kind-envoy-pool"]["spec"]
    envoy_pool = ipaddress.ip_network(envoy_spec["cidr"], strict=True)

    assert default_pool.subnet_of(pod_subnet) and default_pool != pod_subnet
    assert envoy_pool.subnet_of(pod_subnet) and envoy_pool != pod_subnet
    assert not default_pool.overlaps(envoy_pool)
    assert not default_pool.overlaps(service_subnet)
    assert not envoy_pool.overlaps(service_subnet)
    assert envoy_spec["nodeSelector"] == "!all()"
    assert envoy_spec["allowedUses"] == ["Workload"]

    gateway_spec = pools["ue-kind-gateway-pool"]["spec"]
    gateway_pool = ipaddress.ip_network(gateway_spec["cidr"], strict=True)
    assert gateway_pool.subnet_of(pod_subnet)
    assert not gateway_pool.overlaps(default_pool)
    assert not gateway_pool.overlaps(envoy_pool)
    assert gateway_spec["nodeSelector"] == "!all()"
    assert gateway_spec["allowedUses"] == ["Workload"]

    # A namespace annotation would hand the pool to the controller too.
    assert not [doc for doc in edge if doc.get("kind") == "Namespace"]
    proxy = next(doc for doc in edge if doc["kind"] == "EnvoyProxy")
    pod_annotations = proxy["spec"]["provider"]["kubernetes"]["envoyDeployment"]["pod"][
        "annotations"
    ]
    assert (
        pod_annotations["cni.projectcalico.org/ipv4pools"] == '["ue-kind-envoy-pool"]'
    )

    values = yaml.safe_load(_read(KIND / "values-kind.yaml"))
    envoy, gateway = str(envoy_pool), str(gateway_pool)
    # Each hop trusts only the hop before it: Envoy before the gateway and
    # ws-hub; Envoy (/.well-known, /static) or the gateway (/api) before the API.
    expected = {
        "gateway": [envoy],
        "wsHub": [envoy],
        "backend": [envoy, gateway],
    }
    for component, trusted in expected.items():
        assert values[component]["config"]["trustedProxies"] == trusted, component
    assert values["gateway"]["podAnnotations"] == {
        "cni.projectcalico.org/ipv4pools": '["ue-kind-gateway-pool"]'
    }

    rendered_checks = {
        "gateway": ("GATEWAY_TRUSTED_PROXIES", envoy),
        "ws-hub": ("TRUSTED_PROXIES", envoy),
        "backend": ("TRUSTED_PROXIES", f"{envoy},{gateway}"),
    }
    seen: set[str] = set()
    for doc in _rendered():
        if doc["kind"] != "Deployment":
            continue
        component = doc["metadata"]["labels"].get("app.kubernetes.io/component")
        if component not in rendered_checks:
            continue
        env = {
            item["name"]: item.get("value", "")
            for container in doc["spec"]["template"]["spec"]["containers"]
            for item in container.get("env", [])
        }
        name, value = rendered_checks[component]
        assert env[name] == value, component
        seen.add(component)
    assert seen == set(rendered_checks)

    assert _shell_constant(SCRIPT, "ENVOY_IPPOOL_CIDR") == envoy
    assert _shell_constant(SCRIPT, "GATEWAY_IPPOOL_CIDR") == gateway
    calico_body = _script_function("install_calico")
    assert "00-ippool.yaml" in calico_body
    assert calico_body.index("00-ippool.yaml") < calico_body.index(
        "rollout status daemonset/calico-node"
    )


def test_only_the_two_proxy_workloads_may_request_a_trusted_pool() -> None:
    edge = _kind_manifests("edge")
    (policy,) = [d for d in edge if d["kind"] == "ValidatingAdmissionPolicy"]
    (binding,) = [d for d in edge if d["kind"] == "ValidatingAdmissionPolicyBinding"]

    assert binding["spec"] == {
        "policyName": policy["metadata"]["name"],
        "validationActions": ["Deny"],
    }
    spec = policy["spec"]
    assert spec["failurePolicy"] == "Fail"
    (rule,) = spec["matchConstraints"]["resourceRules"]
    assert rule["resources"] == ["pods", "namespaces"]
    assert rule["operations"] == ["CREATE", "UPDATE"]
    variables = {item["name"]: item["expression"] for item in spec["variables"]}
    for annotation in ("ipv4pools", "ipv6pools", "ipAddrs", "floatingIPs"):
        assert f"cni.projectcalico.org/{annotation}" in variables["addressRequests"]
    for literal in (
        "'envoy-gateway-system'",
        "'university-ecosystem'",
        """'["ue-kind-envoy-pool"]'""",
        """'["ue-kind-gateway-pool"]'""",
    ):
        assert literal in variables["ownPool"], literal
    assert "05-address-pools.yaml" in _script_function("apply_edge_platform")


def _run_bash_helper(
    bash: str, script: str, env: dict[str, str] | None = None
) -> tuple[int, str, str]:
    """Run a fixed local bash probe via asyncio subprocess."""
    if sys.platform == "win32":
        loop = asyncio.ProactorEventLoop()
    else:
        loop = asyncio.new_event_loop()
    try:

        async def _execute() -> tuple[int, str, str]:
            process = await asyncio.create_subprocess_exec(
                bash,
                "-c",
                script,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env=env,
            )
            stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=10)
            return (
                int(process.returncode or 0),
                stdout.decode("utf-8", errors="replace"),
                stderr.decode("utf-8", errors="replace"),
            )

        return loop.run_until_complete(_execute())
    finally:
        loop.close()


def test_script_ip_in_cidr_helper_matches_only_pool_addresses() -> None:
    bash = _git_bash()
    assert bash is not None, "Git Bash is required for ue-kind.sh helper tests"
    helper = _script_function("ip_in_cidr")
    probe = f"""set -euo pipefail
ip_in_cidr() {{
{helper}
}}
ip_in_cidr 192.168.128.0 192.168.128.0/24
ip_in_cidr 192.168.128.1 192.168.128.0/24
ip_in_cidr 192.168.128.254 192.168.128.0/24
! ip_in_cidr 192.168.0.10 192.168.128.0/24
! ip_in_cidr 192.168.127.255 192.168.128.0/24
! ip_in_cidr 192.168.129.0 192.168.128.0/24
! ip_in_cidr 10.96.0.1 192.168.128.0/24
! ip_in_cidr 192.168.128.256 192.168.128.0/24
! ip_in_cidr not-an-ip 192.168.128.0/24
! ip_in_cidr 192.168.128.1 192.168.128.0/33
"""
    returncode, _, stderr = _run_bash_helper(bash, probe)
    assert returncode == 0, stderr


def test_cluster_config_matches_the_script_and_the_edge_service() -> None:
    config = yaml.safe_load(_read(KIND / "cluster.yaml"))
    script = _read(SCRIPT)
    assert config["name"] == _shell_constant(SCRIPT, "CLUSTER_NAME")
    networking = config["networking"]
    assert networking["disableDefaultCNI"] is True
    assert networking["podSubnet"] == "192.168.0.0/16"
    assert networking["apiServerAddress"] == "127.0.0.1"
    mappings = {
        item["containerPort"]: item for item in config["nodes"][0]["extraPortMappings"]
    }
    assert {item["listenAddress"] for item in mappings.values()} == {"127.0.0.1"}
    assert mappings[30443]["hostPort"] == int(_shell_constant(SCRIPT, "HTTPS_PORT"))
    assert mappings[30080]["hostPort"] == int(_shell_constant(SCRIPT, "HTTP_PORT"))
    proxy = next(doc for doc in _kind_manifests("edge") if doc["kind"] == "EnvoyProxy")
    service = proxy["spec"]["provider"]["kubernetes"]["envoyService"]
    assert service["type"] == "NodePort"
    node_ports = {
        item["port"]: item["nodePort"]
        for item in service["patch"]["value"]["spec"]["ports"]
    }
    assert node_ports == {443: 30443, 80: 30080}
    assert '--name "$CLUSTER_NAME"' in script
    assert '--config "${SCRIPT_DIR}/cluster.yaml"' in script


def test_script_only_ever_acts_on_the_cluster_it_created() -> None:
    script = _read(SCRIPT)
    code = "\n".join(
        line for line in script.splitlines() if not line.lstrip().startswith("#")
    )
    assert code.count("set -euo pipefail") == 1
    assert _shell_constant(SCRIPT, "CLUSTER_NAME") == "ue-v11-kind"
    deletes = re.findall(r"kind delete cluster[^\n]*", code)
    assert deletes == [
        'kind delete cluster --name "$CLUSTER_NAME" --kubeconfig "$KUBECONFIG_FILE"'
    ]
    create = code[code.index("kind create cluster") :].split("\n", 3)[:3]
    assert '--name "$CLUSTER_NAME"' in create[0]
    assert '--kubeconfig "$KUBECONFIG_FILE"' in "".join(create)
    down = code[code.index("cmd_down() {") :]
    assert down.split("\n", 1)[1].lstrip().startswith("assert_owned")
    owned = code[code.index("assert_owned() {") : code.index("rand_hex() {")]
    for needle in (
        "OWNER_FILE",
        "OWNER_CONFIGMAP",
        "cluster_exists",
        "NODE_CONTAINER_ID",
    ):
        assert needle in owned
    # Never the user's kubeconfig or current context, never a bulk delete.
    for forbidden in (
        "use-context",
        "current-context",
        "kubectl config",
        "~/.kube",
        ".kube/config",
        "kubectl delete",
        "export KUBECONFIG",
        "kind delete clusters",
        "kind delete cluster --all",
    ):
        assert forbidden not in code, forbidden
    # Cluster-wide only to read the Pod addresses of the owned cluster.
    assert [line for line in code.splitlines() if "--all-namespaces" in line] == [
        line
        for line in code.splitlines()
        if "kc get pods --all-namespaces -o 'jsonpath=" in line
    ]
    assert code.count("--all-namespaces") == 1
    # Every cluster call goes through the wrappers that pin kubeconfig and context.
    assert (
        'kc() { kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" "$@"; }'
        in code
    )
    assert (
        'hm() { helm --kubeconfig "$KUBECONFIG_FILE" --kube-context "$CONTEXT" "$@"; }'
        in code
    )
    allowed = {"kubectl": {"version"}, "helm": {"template", "pull", "version"}}
    for line in code.splitlines():
        stripped = line.strip()
        if stripped.startswith(("kc()", "hm()", "need ", "die ", "log ")):
            continue
        for match in re.finditer(r"(?<![\w-])(kubectl|helm) ([a-z-]+)", stripped):
            tool, verb = match.groups()
            assert verb in allowed[tool], stripped
    assert "umask 077" in code
    assert "trap cleanup EXIT" in code


# --- failure and rollback drill, verify --------------------------------------

BAD_DIGEST = "sha256:" + "0" * 64
FRONTEND = "deployment/ue-university-ecosystem-frontend"


@dataclass
class FakeCluster:
    """Answers of the fake binaries that one drill or verify run sees."""

    owner_mode: str = "valid"
    upgrade_exit: int = 1
    rollback_exit: int = 0
    wait_reason: str = "ImagePullBackOff"
    interrupt: bool = False
    history: tuple[str, ...] = ("2 superseded", "3 deployed")
    envoy_ips: str = "192.168.128.10"
    gateway_ips: str = "192.168.129.20"
    other_ips: str = "192.168.0.30"
    available_replicas: int = 1
    stale_access_log: bool = False
    rollback_keeps_image: bool = False


def _fake_cluster_env(
    tmp_path: Path, cluster: FakeCluster
) -> tuple[dict[str, str], Path]:
    bin_dir = tmp_path / "bin"
    state_dir = tmp_path / "state"
    call_log = tmp_path / "calls.log"
    bin_dir.mkdir(parents=True)
    state_dir.mkdir()
    call_log.write_text("", encoding="utf-8", newline="\n")

    owner_cm = {
        "valid": "printf 'abcdef012345'",
        "missing_owner": "printf 'abcdef012345'",
        "mismatch": "printf '999999999999'",
    }[cluster.owner_mode]

    def _write_fake(name: str, body: str) -> None:
        path = bin_dir / name
        path.write_text(
            "#!/usr/bin/env bash\n"
            "set -euo pipefail\n"
            f'printf \'%s %s\\n\' "{name}" "$*" >> "$CALL_LOG"\n'
            f"{body}\n",
            encoding="utf-8",
            newline="\n",
        )
        path.chmod(0o755)

    _write_fake(
        "kind",
        "case \"$*\" in *'get clusters'*) printf 'ue-v11-kind\\n' ;; esac",
    )
    _write_fake("docker", "case \"$*\" in inspect*) printf 'node-123\\n' ;; esac")
    _write_fake(
        "openssl",
        'case "$*" in\n'
        "  *'rand -base64 16'*) printf 'AAAAAAAAAAAAAAAAAAAAAA==\\n' ;;\n"
        "  *'rand -hex'*) printf '%06d%06d\\n' \"$RANDOM\" \"$RANDOM\" ;;\n"
        "esac",
    )
    _write_fake("sleep", "exit 0")
    _write_fake(
        "curl",
        'for arg in "$@"; do\n'
        '  case "$arg" in "User-Agent: "*) printf \'%s\' "${arg#User-Agent: }" > "$FAKE_STATE/agent" ;; esac\n'
        "done\n"
        'if [[ " $* " == *" --head "* ]]; then\n'
        "  printf 'HTTP/2 200\\r\\n'\n"
        "  printf 'Strict-Transport-Security: "
        "max-age=31536000; includeSubDomains; preload\\r\\n'\n"
        "  printf 'X-Content-Type-Options: nosniff\\r\\n'\n"
        "  printf 'X-Frame-Options: DENY\\r\\n'\n"
        "  printf 'Referrer-Policy: no-referrer\\r\\n\\r\\n'\n"
        "fi\n"
        'if [[ " $* " == *" --write-out"* ]]; then\n'
        '  case "$*" in\n'
        "    *'http://'*) printf '308' ;;\n"
        "    *TRACE*) printf '405' ;;\n"
        "    *'Upgrade: websocket'*) printf '401' ;;\n"
        "    *chat_attachments*|*POST*) printf '404' ;;\n"
        "    *) printf '200' ;;\n"
        "  esac\n"
        "fi",
    )
    all_ips = f"{cluster.envoy_ips} {cluster.gateway_ips} {cluster.other_ips}"
    _write_fake(
        "kubectl",
        'bad=0; [[ -f "$FAKE_STATE/upgraded" ]] && bad=1\n'
        'case " $* " in\n'
        f"  *'get configmap ue-kind-owner'*) {owner_cm} ;;\n"
        "  *'get secret ue-kind-tls'*) printf 'ZmFrZS1jZXJ0' ;;\n"
        f"  *'--all-namespaces'*) printf '{all_ips}' ;;\n"
        "  *'get deployment ue-university-ecosystem-frontend'*availableReplicas*)\n"
        f"    printf '{cluster.available_replicas}' ;;\n"
        "  *'get deployment ue-university-ecosystem-frontend'*)\n"
        f"    if [[ \"$bad\" == 1 ]]; then printf 'frontend@{BAD_DIGEST}'; else printf 'frontend@good'; fi ;;\n"
        "  *'get pods'*component=frontend*)\n"
        "    printf 'frontend@good \\n'\n"
        f"    [[ \"$bad\" == 0 ]] || printf 'frontend@{BAD_DIGEST} {cluster.wait_reason}\\n' ;;\n"
        "  *'get pods'*managed-by=envoy-gateway*)\n"
        '    case "$*" in\n'
        f"      *status.podIP*) printf '{cluster.envoy_ips}' ;;\n"
        "      *) printf 'envoy-pod-1 1/1 Running 0 1m\\n' ;;\n"
        "    esac ;;\n"
        "  *'get pods'*component=gateway*status.podIP*)\n"
        f"    printf '{cluster.gateway_ips}' ;;\n"
        "  *'get pods'*component=backend*) printf 'ue-backend-pod-1' ;;\n"
        "  *'get pods'*component=ws-hub*) printf 'ue-ws-hub-pod-1' ;;\n"
        "  *'get deployments,statefulsets'*)\n"
        "    printf 'deployment.apps/ue-university-ecosystem-backend\\n'\n"
        "    printf 'deployment.apps/ue-university-ecosystem-ws-hub\\n' ;;\n"
        "  *' logs '*)\n"
        '    agent="$(< "$FAKE_STATE/agent")"\n'
        + ('    agent="an-earlier-probe"\n' if cluster.stale_access_log else "")
        + '    printf \'"GET HTTP/1.1" "httproute/ws" 401 "%s"\\n\' "$agent" ;;\n'
        "esac",
    )
    history = "".join(
        f"printf '%s\\t%s\\t%s\\n' {line.split()[0]} date {line.split()[1]}\n"
        for line in cluster.history
    )
    interrupt = 'kill -INT "$PPID"; ' if cluster.interrupt else ""
    _write_fake(
        "helm",
        'case " $* " in\n'
        "  *' history '*)\n"
        "    printf 'REVISION\\tUPDATED\\tSTATUS\\n'\n"
        f"    {history}    ;;\n"
        "  *' upgrade '*)\n"
        f'    : > "$FAKE_STATE/upgraded"; {interrupt}exit {cluster.upgrade_exit} ;;\n'
        "  *' rollback '*)\n"
        + ("" if cluster.rollback_keeps_image else '    rm -f "$FAKE_STATE/upgraded"\n')
        + f"    exit {cluster.rollback_exit} ;;\n"
        "esac",
    )

    (state_dir / "kubeconfig").write_text("", encoding="utf-8", newline="\n")
    if cluster.owner_mode != "missing_owner":
        (state_dir / "owner.env").write_text(
            "".join(
                f"{key}={value}\n"
                for key, value in (
                    ("CLUSTER_NAME", "ue-v11-kind"),
                    ("RUN_ID", "abcdef012345"),
                    ("NODE_CONTAINER_ID", "node-123"),
                    ("TENANT_ID", TENANT),
                )
            ),
            encoding="utf-8",
            newline="\n",
        )

    env = os.environ.copy()
    env.update(
        {
            "CALL_LOG": call_log.as_posix(),
            "FAKE_STATE": tmp_path.as_posix(),
            "FAKE_BIN_DIR": bin_dir.as_posix(),
            "UE_KIND_STATE_DIR": state_dir.as_posix(),
            **{
                f"UE_KIND_{name}_DIGEST": DIGEST
                for name in (
                    "BACKEND",
                    "FRONTEND",
                    "GATEWAY",
                    "WS_HUB",
                    "FILE_PROCESSOR",
                )
            },
        }
    )
    return env, call_log


def _run_script(
    tmp_path: Path, command: str, **answers: Any
) -> tuple[int, str, list[str]]:
    bash = _git_bash()
    assert bash is not None, "Git Bash is required for ue-kind.sh tests"
    env, call_log = _fake_cluster_env(tmp_path, FakeCluster(**answers))
    probe = (
        "set -euo pipefail\n"
        'fake_bin="$FAKE_BIN_DIR"\n'
        "if command -v cygpath >/dev/null 2>&1; then\n"
        '  fake_bin="$(cygpath -u "$FAKE_BIN_DIR")"\n'
        "fi\n"
        'export PATH="${fake_bin}:${PATH}"\n'
        f'exec "$BASH" {shlex.quote(SCRIPT.as_posix())} {command}\n'
    )
    returncode, stdout, stderr = _run_bash_helper(bash, probe, env=env)
    calls = call_log.read_text(encoding="utf-8").splitlines()
    return returncode, stdout + stderr, calls


def _index(calls: list[str], *parts: str) -> list[int]:
    return [
        number
        for number, line in enumerate(calls)
        if all(part in f" {line} " for part in parts)
    ]


def _rollbacks(calls: list[str]) -> list[str]:
    return [line for line in calls if " rollback " in line]


def _mutations(calls: list[str]) -> list[str]:
    return [
        line
        for line in calls
        if any(part in line for part in ("delete pod", " upgrade ", " rollback "))
    ]


@pytest.mark.parametrize("owner_mode", ["missing_owner", "mismatch"])
def test_drill_refuses_unowned_cluster_without_mutating(
    tmp_path: Path, owner_mode: str
) -> None:
    returncode, _, calls = _run_script(tmp_path, "drill", owner_mode=owner_mode)

    assert returncode != 0
    assert not _mutations(calls)


def test_drill_breaks_a_deployment_proves_the_reason_and_rolls_back(
    tmp_path: Path,
) -> None:
    returncode, output, calls = _run_script(tmp_path, "drill")

    assert returncode == 0, output
    # The revision is noted before the drill changes anything.
    assert _index(calls, " history ")[0] < _index(calls, "delete pod")[0]
    assert _index(calls, "delete pod ue-backend-pod-1")
    assert _index(calls, "delete pod ue-ws-hub-pod-1")
    (upgrade,) = _index(calls, " upgrade ue ")
    # The migration hook runs the backend image, so only the frontend breaks.
    assert f"frontend.image.digest={BAD_DIGEST}" in calls[upgrade]
    assert f"backend.image.digest={BAD_DIGEST}" not in calls[upgrade]
    (rollback,) = _index(calls, " rollback ue 3 ")
    for evidence in (
        ("get deployment ue-university-ecosystem-frontend", "containers"),
        ("get pods", "component=frontend", "waiting.reason"),
        ("availableReplicas",),
    ):
        assert any(upgrade < i < rollback for i in _index(calls, *evidence)), evidence
    # The old pods answer through the edge while the bad release is in place.
    assert any(upgrade < i < rollback for i in _index(calls, "curl ", "/login"))
    assert any(i > rollback for i in _index(calls, "rollout status"))
    assert any(i > rollback for i in _index(calls, " logs "))


@pytest.mark.parametrize(
    "answers",
    [
        {"upgrade_exit": 0},
        {"wait_reason": "CrashLoopBackOff"},
        {"wait_reason": ""},
        {"available_replicas": 0},
    ],
    ids=["upgrade-succeeds", "other-reason", "no-reason", "old-pods-gone"],
)
def test_drill_fails_on_anything_but_the_expected_failure_and_rolls_back(
    tmp_path: Path, answers: dict[str, Any]
) -> None:
    returncode, output, calls = _run_script(tmp_path, "drill", **answers)

    assert returncode != 0, output
    assert _rollbacks(calls) == [calls[_index(calls, " rollback ue 3 ")[0]]]


def test_interrupted_drill_still_rolls_back(tmp_path: Path) -> None:
    returncode, output, calls = _run_script(tmp_path, "drill", interrupt=True)

    assert returncode != 0, output
    assert len(_rollbacks(calls)) == 1, calls
    assert " rollback ue 3 " in _rollbacks(calls)[0]


def test_drill_repeats_after_a_release_was_left_failed(tmp_path: Path) -> None:
    returncode, output, calls = _run_script(
        tmp_path, "drill", history=("3 deployed", "4 failed")
    )

    assert returncode == 0, output
    rollbacks = _index(calls, " rollback ue 3 ")
    assert len(rollbacks) == 2
    assert rollbacks[0] < _index(calls, "delete pod")[0]


def test_drill_stops_without_a_deployed_revision(tmp_path: Path) -> None:
    returncode, _, calls = _run_script(tmp_path, "drill", history=("1 failed",))

    assert returncode != 0
    assert not _mutations(calls)


def test_drill_fails_when_the_rollback_leaves_the_frontend_image(
    tmp_path: Path,
) -> None:
    returncode, output, calls = _run_script(
        tmp_path, "drill", rollback_keeps_image=True
    )

    assert returncode != 0, output
    assert "rollback left" in output
    assert _rollbacks(calls)


def test_drill_fails_when_helm_rollback_fails(tmp_path: Path) -> None:
    returncode, output, calls = _run_script(tmp_path, "drill", rollback_exit=1)

    assert returncode != 0, output
    assert _rollbacks(calls)


def test_verify_passes_and_probes_the_api_through_the_gateway(tmp_path: Path) -> None:
    returncode, output, calls = _run_script(tmp_path, "verify")

    assert returncode == 0, output
    assert _index(calls, "curl ", "/api/v1/push/vapid-public-key")


@pytest.mark.parametrize(
    "answers",
    [
        {"envoy_ips": "192.168.0.10"},
        {"envoy_ips": ""},
        {"gateway_ips": "192.168.0.11"},
        {"gateway_ips": ""},
        {"other_ips": "192.168.128.200"},
        {"other_ips": "192.168.129.200"},
        {"stale_access_log": True},
    ],
    ids=[
        "envoy-outside",
        "no-envoy",
        "gateway-outside",
        "no-gateway",
        "stranger-in-envoy-pool",
        "stranger-in-gateway-pool",
        "only-an-older-probe-logged",
    ],
)
def test_verify_fails(tmp_path: Path, answers: dict[str, Any]) -> None:
    returncode, output, _ = _run_script(tmp_path, "verify", **answers)

    assert returncode != 0, output
    assert "FAIL" in output


def test_script_writes_no_empty_credential_file() -> None:
    # The application rejects an empty *_FILE ("must not be empty"), which stopped
    # the migration Job in the first real run, so every generated file has content.
    code = "\n".join(
        line for line in _read(SCRIPT).splitlines() if not line.lstrip().startswith("#")
    )
    assert re.search(r"^\s*:\s*>", code, re.MULTILINE) is None
    assert 'elasticsearch-password"' in code


def test_script_never_puts_a_generated_secret_in_an_argument() -> None:
    code = _read(SCRIPT)
    literal = code.replace('--from-literal "run-id=', "").replace(
        '--from-literal "cluster=', ""
    )
    assert "--from-literal" not in literal
    assert "create secret generic" in code
    assert "--from-file" in code
    assert "set -x" not in code
    admin = code[code.index("cmd_create_admin() {") : code.index("cmd_down() {")]
    assert "read -r -s" in admin
    assert "exec -i" in admin
    assert 'ADMIN_PASSWORD="' not in admin


def test_script_secret_keys_cover_the_chart_contract() -> None:
    result = _render(
        *_app_chart_args(),
        "--set",
        "deploymentContract.enabled=true",
        "--show-only",
        "templates/deployment-contract.yaml",
    )
    assert result.returncode == 0, result.stderr
    contract = yaml.safe_load(result.stdout)["data"]
    application = set(json.loads(contract["application-secret-keys.json"]))
    connections = set(json.loads(contract["connection-secret-keys.json"]))
    script = _read(SCRIPT)
    generated = set(
        re.findall(r'"\$\{dir\}/(?:application|connections)/([a-z0-9-]+)"', script)
    )
    loop = re.search(r"for key in (.+?); do", script, re.DOTALL)
    assert loop is not None
    generated |= set(re.findall(r"[a-z0-9]+(?:-[a-z0-9]+)+", loop.group(1)))
    assert application <= generated, application - generated
    assert connections <= generated, connections - generated
    assert contract["redis-secret-name"] == "redis-credentials"
    assert contract["redis-secret-keys.json"] == '["redis-password"]'
    assert "revocation-redis-password" in script
    # The host is "<release>-revocation-redis-master"; _render's release differs.
    assert contract["revocation-redis-service-host"].endswith(
        "-revocation-redis-master"
    )
    assert "${RELEASE}-revocation-redis-master" in script


def test_script_sets_the_tenant_id_through_the_chart_value() -> None:
    script = _read(SCRIPT)
    assert re.search(r"^    mvpTenantId:", _read(CHART / "values.yaml"), re.MULTILINE)
    assert '--set-string "backend.config.mvpTenantId=${tenant_id}"' in script
    # The chart drops these keys from the generic env maps; they must not return.
    assert "backend.env.MVP_TENANT_ID" not in script
    assert "outboxWorker.env.MVP_TENANT_ID" not in script
    assert "app.services.tenant_bootstrap" in script
    assert "partition-maintenance" in script
    names = {"backend", "outbox-worker"}
    seen = set()
    for doc in _rendered():
        if doc["kind"] != "Deployment":
            continue
        component = doc["metadata"]["labels"].get("app.kubernetes.io/component")
        if component not in names:
            continue
        env = {
            item["name"]: item.get("value")
            for container in doc["spec"]["template"]["spec"]["containers"]
            for item in container.get("env", [])
        }
        assert env.get("MVP_TENANT_ID") == TENANT, component
        seen.add(component)
    assert seen == names


# --- what the script installs and applies -------------------------------------

# Every other API group must be a CRD that ue-kind.sh installs before it applies an
# object of that group: the group maps to the function and the chart setting that
# bring the CRD in.
CORE_API_GROUPS = {
    "",
    "apps",
    "batch",
    "networking.k8s.io",
    "policy",
    "rbac.authorization.k8s.io",
    "admissionregistration.k8s.io",
}
INSTALLED_CRD_GROUPS = {
    "crd.projectcalico.org": ("install_calico", "ippools.crd.projectcalico.org"),
    "gateway.networking.k8s.io": (
        "install_envoy_gateway",
        "crds.gatewayAPI.enabled=true",
    ),
    "gateway.envoyproxy.io": (
        "install_envoy_gateway",
        "crds.envoyGateway.enabled=true",
    ),
    "cert-manager.io": ("install_cert_manager", "crds.enabled=true"),
}


def _document_id(doc: dict[str, Any]) -> tuple[str, str, str]:
    return doc["apiVersion"], doc["kind"], doc["metadata"]["name"]


def _flagd_documents() -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """The base documents of k8s/flagd and what deploy/kind/flagd leaves of them.

    Kustomize is not needed for this: the overlay only lists one base directory and
    deletes an object by name, which is all this reads.
    """
    overlay = yaml.safe_load(_read(KIND / "flagd" / "kustomization.yaml"))
    base_documents: list[dict[str, Any]] = []
    for resource in overlay["resources"]:
        base = (KIND / "flagd" / resource).resolve()
        for name in yaml.safe_load(_read(base / "kustomization.yaml"))["resources"]:
            base_documents.extend(_load_all(base / name))
    deleted = set()
    for patch in overlay["patches"]:
        body = yaml.safe_load(patch["patch"])
        target = patch["target"]
        assert isinstance(body, dict)
        assert body["$patch"] == "delete"
        deleted.add(_document_id(body))
        assert (target["kind"], target["name"]) == (
            body["kind"],
            body["metadata"]["name"],
        )
    kept = [
        copy.deepcopy(doc) for doc in base_documents if _document_id(doc) not in deleted
    ]
    assert deleted <= {_document_id(doc) for doc in base_documents}
    return base_documents, kept


def test_flagd_overlay_only_drops_the_service_monitor() -> None:
    script = _read(SCRIPT)
    assert 'kc apply -k "${SCRIPT_DIR}/flagd"' in script
    assert "k8s/flagd" not in script.replace("(k8s/flagd)", "")
    base, kept = _flagd_documents()
    # The ServiceMonitor CRD (Prometheus Operator) is not installed by the script.
    assert {doc["kind"] for doc in base} - {doc["kind"] for doc in kept} == {
        "ServiceMonitor"
    }
    assert {doc["kind"] for doc in kept} == {"Deployment", "Service", "NetworkPolicy"}
    # Nothing else is changed: the Service keeps its name and the chart's default
    # flagd host reaches it.
    service = next(doc for doc in kept if doc["kind"] == "Service")
    assert service["metadata"]["name"] == "flagd"
    values = yaml.safe_load(_read(KIND / "values-kind.yaml"))
    assert "flagdHost" not in values["backend"]["config"]
    backend = next(
        doc
        for doc in _rendered()
        if doc["kind"] == "Deployment"
        and doc["metadata"]["labels"].get("app.kubernetes.io/component") == "backend"
    )
    env = {
        item["name"]: item.get("value")
        for item in backend["spec"]["template"]["spec"]["containers"][0]["env"]
    }
    assert env["FLAGD_HOST"] == service["metadata"]["name"] == "flagd"


def _setting_env_names() -> set[str]:
    from app.core.config import Settings

    names: set[str] = set()
    for name, field in Settings.model_fields.items():
        names.add(name.upper())
        alias = field.validation_alias
        if isinstance(alias, str):
            names.add(alias.upper())
        else:
            names.update(
                choice.upper()
                for choice in getattr(alias, "choices", ())
                if isinstance(choice, str)
            )
    return names


def test_chart_pods_skip_service_links_so_flagd_keeps_its_name() -> None:
    # Every pod of a namespace gets NAME_PORT=tcp://ip:port for each Service NAME
    # unless it sets enableServiceLinks: false. A Service called "flagd" produced
    # FLAGD_PORT, which Settings.flagd_port cannot parse as an integer; the
    # migration Job crashed on it in the first real run. The chart's pods now opt
    # out, which is why the flagd Service keeps its name.
    names = _setting_env_names()
    assert {"FLAGD_PORT", "FLAGD_HOST"} <= names
    services = {
        doc["metadata"]["name"]
        for source in (_kind_manifests("deps"), _flagd_documents()[1], _rendered())
        for doc in source
        if doc["kind"] == "Service"
    }
    assert {"flagd", "postgres", "minio", "spicedb", "temporal"} <= services
    clashing = {
        service
        for service in services
        for prefix in [service.upper().replace("-", "_")]
        if any(
            name == f"{prefix}_PORT"
            or name.startswith((f"{prefix}_PORT_", f"{prefix}_SERVICE_"))
            for name in names
        )
    }
    assert clashing == {"flagd"}
    pods = _pod_specs(_rendered())
    assert {name for name, _ in pods} >= {
        f"{RELEASE}-university-ecosystem-backend",
        f"{RELEASE}-university-ecosystem-ws-hub",
    }
    for name, spec in pods:
        assert spec.get("enableServiceLinks") is False, name


def test_every_applied_kind_is_core_or_a_crd_the_script_installs() -> None:
    sources = {
        "deploy/kind/deps": _kind_manifests("deps"),
        "deploy/kind/edge": _kind_manifests("edge"),
        "deploy/kind/flagd": _flagd_documents()[1],
        "the application chart": list(_rendered()),
    }
    groups_used: set[str] = set()
    for source, documents in sources.items():
        assert documents, source
        for doc in documents:
            group = doc["apiVersion"].rpartition("/")[0]
            if group in CORE_API_GROUPS:
                continue
            groups_used.add(group)
            assert group in INSTALLED_CRD_GROUPS, (
                f"{source}: {doc['kind']} ({doc['apiVersion']}) needs a CRD "
                "that ue-kind.sh does not install"
            )
    assert groups_used == set(INSTALLED_CRD_GROUPS)
    for group, (function, setting) in INSTALLED_CRD_GROUPS.items():
        assert setting in _script_function(function), group
    up = _script_function("cmd_up")
    for install in ("install_envoy_gateway", "install_cert_manager"):
        for apply in ("apply_edge_platform", "apply_dependencies", "install_releases"):
            assert up.index(install) < up.index(apply), (install, apply)


def test_helm_installs_are_skipped_only_for_a_deployed_release() -> None:
    for function, release in (
        ("install_envoy_gateway", "eg"),
        ("install_cert_manager", "cert-manager"),
    ):
        body = _script_function(function)
        # A namespace survives a timed-out install; only the release status counts.
        assert "get namespace" not in body, function
        assert f"release_deployed {release} " in body, function
        assert f"hm upgrade --install {release} " in body, function
        assert f"hm install {release} " not in body, function
    status = _script_function("release_deployed")
    assert "--deployed" in status
    assert "kubectl get" not in status
    eg = _script_function("install_envoy_gateway")
    # The controller starts only after every CRD it reads is Established.
    assert eg.index("condition=Established") < eg.index("hm upgrade --install eg ")
    assert "-o name" in eg


def test_ws_hub_is_restarted_after_the_release_redis_is_ready() -> None:
    # ws-hub dials Redis once at start-up and never recovers when that fails, and
    # Redis starts in the same release, so the first real run left it at 503.
    body = _script_function("install_releases")
    install = body.index('hm upgrade --install "$RELEASE"')
    install_command = " ".join(body[install:].splitlines()[:2])
    assert "--wait" not in install_command
    redis = body.index('rollout status "statefulset/${RELEASE}-redis-master"')
    restart = body.index(
        'rollout restart "deployment/${RELEASE}-university-ecosystem-ws-hub"'
    )
    final_wait = body.index("wait_for_release_workloads")
    assert install < redis < restart < final_wait
    assert 'rollout status "$workload"' in _script_function(
        "wait_for_release_workloads"
    )
    # The restart only works around released v1.0.1 ws-hub images, which lack the
    # Redis dial retry; the marker tells the next editor when to drop it.
    assert "REMOVE WHEN the deployed ws-hub image includes the Redis dial retry" in body
    rendered = _rendered()
    deployments = {
        doc["metadata"]["name"]
        for doc in rendered
        if doc["kind"] == "Deployment"
        and doc["metadata"]["labels"].get("app.kubernetes.io/component") == "ws-hub"
    }
    assert deployments == {f"{RELEASE}-university-ecosystem-ws-hub"}
    statefulsets = {
        doc["metadata"]["name"] for doc in rendered if doc["kind"] == "StatefulSet"
    }
    assert any(name.endswith("-redis-master") for name in statefulsets)


def test_script_has_no_pipeline_that_can_fail_through_sigpipe() -> None:
    code = "\n".join(
        line for line in _read(SCRIPT).splitlines() if not line.lstrip().startswith("#")
    )
    # Under `set -o pipefail` a reader that exits early (grep -q) makes the
    # producer fail with SIGPIPE, so a match can be reported as a failure.
    assert re.search(r"\|\s*grep\s+-\w*q", code) is None
    assert "get clusters 2>/dev/null)" in _script_function("cluster_exists")
    verify = _script_function("cmd_verify")
    assert 'access_log="$(kc' in verify
    assert "ue-kind-probe-ticket" in verify
    # An empty or unreadable log must fail instead of passing without evidence.
    assert '"GET HTTP/1.1" "' in verify
    assert verify.index('if [[ "$line" != ') < verify.index("ue-kind-probe-ticket'")


# --- the values overlay --------------------------------------------------------


def _backend_probes(documents: Any) -> list[dict[str, Any]]:
    """Every probe of the backend container in the rendered documents."""
    probes = []
    pods = _pod_specs([doc for doc in documents if isinstance(doc, dict)])
    for name, spec in pods:
        for container in spec["containers"]:
            if container["name"] != "backend" or not name.endswith("-backend"):
                continue
            probes += [
                container[key]
                for key in ("startupProbe", "livenessProbe", "readinessProbe")
                if key in container
            ]
    return probes


def test_backend_validates_host_headers_for_exactly_the_hosts_that_call_it() -> None:
    values = yaml.safe_load(_read(KIND / "values-kind.yaml"))["backend"]
    allowed = [host.strip() for host in values["env"]["ALLOWED_HOSTS"].split(",")]
    # A wildcard would turn Host validation off.
    assert allowed
    assert not any("*" in host for host in allowed), allowed
    public = {
        listener["hostname"]
        for doc in _kind_manifests("edge")
        if doc["kind"] == "Gateway"
        for listener in doc["spec"]["listeners"]
    } | {
        hostname
        for doc in _kind_manifests("edge")
        if doc["kind"] == "HTTPRoute"
        for hostname in doc["spec"]["hostnames"]
    }
    rendered = _rendered()
    service = next(
        doc["metadata"]["name"]
        for doc in rendered
        if doc["kind"] == "Service"
        and doc["metadata"]["labels"].get("app.kubernetes.io/component") == "backend"
    )
    probe_host = values["probeHostHeader"]
    # The edge's hostnames, the Service name that gateway, ws-hub, file-processor
    # and the frontend call, and the host the kubelet probes send.
    assert set(allowed) == public | {service, probe_host}
    # Every in-cluster URL that points at a backend Service names an allowed host.
    called = set()
    for _, spec in _pod_specs(list(rendered)):
        for container in spec["containers"]:
            for item in container.get("env", []):
                match = re.match(r"https?://([^/:]+)", str(item.get("value", "")))
                if match and match.group(1).endswith("-backend"):
                    called.add(match.group(1))
    assert called == {service}
    # The kubelet sends the pod IP as Host unless told otherwise; the API answers
    # that with 400, so each HTTP probe of the backend carries an allowed Host.
    probes = [probe for probe in _backend_probes(rendered) if "httpGet" in probe]
    assert len(probes) == 3
    for probe in probes:
        assert probe["httpGet"]["httpHeaders"] == [
            {"name": "Host", "value": probe_host}
        ]
    assert probe_host in allowed


def test_probe_host_header_is_off_by_default_in_the_chart() -> None:
    plain = _render()
    assert plain.returncode == 0, plain.stderr
    probes = _backend_probes(yaml.safe_load_all(plain.stdout))
    assert len([probe for probe in probes if "httpGet" in probe]) == 3
    assert all("httpHeaders" not in probe["httpGet"] for probe in probes)
    explicit = _render("--set-string", "backend.probeHostHeader=localhost")
    assert explicit.returncode == 0, explicit.stderr
    for probe in _backend_probes(yaml.safe_load_all(explicit.stdout)):
        assert probe["httpGet"]["httpHeaders"] == [
            {"name": "Host", "value": "localhost"}
        ]


def test_overlay_uses_neither_chart_routing_mode_and_holds_no_secret() -> None:
    values = yaml.safe_load(_read(KIND / "values-kind.yaml"))
    assert values["global"]["environment"] == "development"
    assert values["ingress"]["enabled"] is False
    assert values["gatewayApi"]["enabled"] is False
    # No file of the profile names a Secret next to a credential-shaped key: the
    # connections Secret keeps the chart default and the script passes the other.
    assert "applicationSecrets" not in values
    assert "connections" not in values
    chart_values = yaml.safe_load(_read(CHART / "values.yaml"))
    assert chart_values["connections"]["existingSecret"] == CONNECTIONS_OBJECT
    assert "applicationSecrets.existingSecret=university-application" in _read(SCRIPT)
    forbidden = {
        "jwtSecret",
        "jwtPrivateKeyPEM",
        "internalHMACSecret",
        "wsHubInternalSecret",
        "csrfHMACSecret",
        "elasticsearchPassword",
        "spicedbPresharedKey",
        "auditLogSecret",
        "tokenHMACSecret",
        "idempotencyHMACSecret",
        "rsaPublicKeyPEM",
        "minioAccessKey",
        "minioSecretKey",
        "temporalAPIKey",
        "mfaTotpEncryptionKeys",
        "mfaEmailOtpHMACKeys",
        "mfaEmailDeliveryKEKs",
        "mfaTrustedDeviceHMACKeys",
    }

    def keys(node: Any) -> set[str]:
        if isinstance(node, dict):
            return set(node) | {n for child in node.values() for n in keys(child)}
        if isinstance(node, list):
            return {n for child in node for n in keys(child)}
        return set()

    assert not keys(values) & forbidden
    assert "BEGIN" not in _read(KIND / "values-kind.yaml")


def test_overlay_relies_on_the_chart_blocking_gateway_api_mode() -> None:
    """If the chart stops blocking gatewayApi, this overlay's premise has changed."""
    validate = _read(CHART / "templates" / "validate-config.yaml")
    assert "gatewayApi.enabled is blocked" in validate
    assert (
        "ingress.enabled, ingress.className, and ingress.tls are required" in validate
    )
    assert "gatewayApi.enabled is blocked" in _read(ADR)


def test_overlay_render_has_only_digest_pinned_images_and_no_secret_objects() -> None:
    documents = list(_rendered())
    kinds = {doc["kind"] for doc in documents}
    assert "Secret" not in kinds
    assert "Ingress" not in kinds
    assert "PrometheusRule" not in kinds
    assert {"NetworkPolicy", "Deployment", "StatefulSet", "Job", "CronJob"} <= kinds
    images = [
        container["image"]
        for _, spec in _pod_specs(documents)
        for container in [*spec.get("initContainers", []), *spec["containers"]]
    ]
    assert images
    assert all(re.search(r"@sha256:[0-9a-f]{64}$", image) for image in images), images
    deployments = {
        doc["metadata"]["name"] for doc in documents if doc["kind"] == "Deployment"
    }
    assert deployments == {
        f"ue-university-ecosystem-{component}"
        for component in (
            "backend",
            "frontend",
            "gateway",
            "ws-hub",
            "file-processor",
            "outbox-worker",
        )
    }


# --- the edge ------------------------------------------------------------------


def _routes() -> list[dict[str, Any]]:
    return [doc for doc in _kind_manifests("edge") if doc["kind"] == "HTTPRoute"]


def _route(name: str) -> dict[str, Any]:
    return next(item for item in _routes() if item["metadata"]["name"] == name)


def test_every_route_backend_exists_with_that_port() -> None:
    available = _service_ports(list(_rendered()))
    for path in sorted((KIND / "deps").glob("*.yaml")):
        available |= _service_ports(_load_all(path))
    backends = {
        (ref["name"], int(ref["port"]))
        for route in _routes()
        for rule in route["spec"]["rules"]
        for ref in rule.get("backendRefs", [])
    }
    assert backends
    assert not backends - available, backends - available
    gateway = next(doc for doc in _kind_manifests("edge") if doc["kind"] == "Gateway")
    listeners = {item["name"]: item for item in gateway["spec"]["listeners"]}
    for route in _routes():
        for parent in route["spec"]["parentRefs"]:
            assert parent["name"] == gateway["metadata"]["name"]
            assert parent["sectionName"] in listeners
            assert route["spec"]["hostnames"] == [
                listeners[parent["sectionName"]]["hostname"]
            ]
    filters = {
        doc["metadata"]["name"]
        for doc in _kind_manifests("edge")
        if doc["kind"] == "HTTPRouteFilter"
    }
    used = {
        item["extensionRef"]["name"]
        for route in _routes()
        for rule in route["spec"]["rules"]
        for item in rule.get("filters", [])
        if item["type"] == "ExtensionRef"
    }
    assert used == filters


def test_every_caddy_route_has_a_gateway_api_route_or_a_recorded_gap() -> None:
    caddy = _read(CADDYFILE)
    # The second site, caddy:8443, is the internal JWKS listener for Temporal.
    caddy = caddy[: caddy.index("caddy:8443 {")]
    prefixes = {
        re.sub(r"\*$", "", re.sub(r"/\*$", "", value)) or "/"
        for value in re.findall(
            r"^\s*handle(?:_path)?\s+(/\S*)\s*\{", caddy, re.MULTILINE
        )
    }
    assert {
        "/api",
        "/ws/ticket",
        "/ws/chat",
        "/ws",
        "/static",
        "/storage",
        "/sw.js",
    } <= prefixes
    paths = {
        match["path"]["value"]
        for route in _routes()
        for rule in route["spec"]["rules"]
        for match in rule.get("matches", [])
    }
    recorded_gaps = {"/imgproxy"}
    for prefix in prefixes:
        if prefix in recorded_gaps:
            assert prefix not in paths
        else:
            assert prefix in paths, prefix
    adr = _read(ADR)
    for gap in recorded_gaps:
        assert gap.lstrip("/") in adr


def test_public_media_allowlist_equals_the_caddyfile() -> None:
    caddy = _read(CADDYFILE)
    match = re.search(r"path /storage/uploads/avatars/\*[^\n]+", caddy)
    assert match is not None
    allowed = {
        re.sub(r"/\*$", "", item)
        for item in match.group(0).removeprefix("path ").split()
    }
    rules = _route("ue-storage")["spec"]["rules"]
    methods: dict[str, set[str]] = {}
    for rule in (rule for rule in rules if rule.get("backendRefs")):
        # One match per rule: the Gateway API rejects ReplacePrefixMatch otherwise.
        assert len(rule["matches"]) == 1
        match = rule["matches"][0]
        prefix = match["path"]["value"]
        assert match["path"]["type"] == "PathPrefix"
        methods.setdefault(prefix, set()).add(match["method"])
        assert rule["filters"][0]["urlRewrite"]["path"] == {
            "type": "ReplacePrefixMatch",
            "replacePrefixMatch": prefix.removeprefix("/storage"),
        }
        assert rule["backendRefs"] == [
            {"group": "", "kind": "Service", "name": "minio", "port": 9000}
        ]
    assert set(methods) == allowed
    assert all(found == {"GET", "HEAD"} for found in methods.values())
    deny = [rule for rule in rules if not rule.get("backendRefs")]
    assert len(deny) == 1
    assert deny[0]["matches"] == [{"path": {"type": "PathPrefix", "value": "/storage"}}]
    assert deny[0]["filters"][0]["extensionRef"]["name"] == "ue-edge-not-found"


def test_prefix_rewrites_and_redirects_have_exactly_one_path_prefix_match() -> None:
    # Gateway API v1.6 rejects a rule whose URLRewrite or RequestRedirect uses
    # replacePrefixMatch unless it has exactly one match and that match is a
    # PathPrefix; the server-side dry run stopped the first real run on it.
    checked = 0
    for route in _routes():
        for rule in route["spec"]["rules"]:
            for filter_ in rule.get("filters", []):
                path = (
                    filter_.get("urlRewrite", {}).get("path")
                    or filter_.get("requestRedirect", {}).get("path")
                    or {}
                )
                if path.get("type") != "ReplacePrefixMatch":
                    continue
                checked += 1
                matches = rule.get("matches", [])
                assert len(matches) == 1, route["metadata"]["name"]
                assert matches[0]["path"]["type"] == "PathPrefix"
    assert checked >= 5


def test_websocket_ticket_and_chat_routes_follow_the_caddyfile() -> None:
    by_path = {
        rule["matches"][0]["path"]["value"]: rule
        for rule in _route("ue-ws")["spec"]["rules"]
    }
    ticket = by_path["/ws/ticket"]
    assert ticket["matches"][0]["path"]["type"] == "Exact"
    assert ticket["backendRefs"][0]["name"] == "ue-university-ecosystem-gateway"
    assert by_path["/ws/chat"]["filters"][0]["urlRewrite"]["path"] == {
        "type": "ReplaceFullPath",
        "replaceFullPath": "/ws",
    }
    for key in ("/ws/chat", "/ws"):
        assert by_path[key]["backendRefs"][0] == {
            "group": "",
            "kind": "Service",
            "name": "ue-university-ecosystem-ws-hub",
            "port": 8081,
        }
        # The route timeout must not cut a long-lived upgrade.
        assert by_path[key]["timeouts"]["request"] == "0s"


def test_security_headers_equal_the_caddyfile() -> None:
    caddy = _read(CADDYFILE)
    expected = {}
    for name in (
        "Strict-Transport-Security",
        "X-Content-Type-Options",
        "X-Frame-Options",
        "X-XSS-Protection",
        "Referrer-Policy",
    ):
        match = re.search(rf"^\s*header >?{name} (.+)$", caddy, re.MULTILINE)
        assert match is not None, name
        expected[name] = match.group(1).strip().strip('"')
    policy = next(
        doc for doc in _kind_manifests("edge") if doc["kind"] == "ClientTrafficPolicy"
    )
    actual = {
        item["name"]: item["value"]
        for item in policy["spec"]["headers"]["lateResponseHeaders"]["set"]
    }
    assert actual == expected
    assert policy["spec"]["tls"]["minVersion"] == "1.3"
    assert policy["spec"]["clientIPDetection"] == {
        "xForwardedFor": {"numTrustedHops": 0}
    }


def test_service_worker_route_keeps_the_caddy_headers() -> None:
    caddy = _read(CADDYFILE)
    assert 'header >Service-Worker-Allowed "/"' in caddy
    assert (
        'header >Cache-Control "no-store, no-cache, must-revalidate, max-age=0"'
        in caddy
    )
    rule = next(
        item
        for item in _route("ue-web")["spec"]["rules"]
        if item["matches"][0]["path"] == {"type": "Exact", "value": "/sw.js"}
    )
    headers = {
        header["name"]: header["value"]
        for header in rule["filters"][0]["responseHeaderModifier"]["set"]
    }
    assert headers == {
        "Service-Worker-Allowed": "/",
        "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
    }


def test_unsupported_methods_are_rejected_where_gateway_api_can_express_it() -> None:
    assert "@unsupported_method method TRACE TRACK CONNECT" in _read(CADDYFILE)
    rule = next(
        item
        for item in _route("ue-web")["spec"]["rules"]
        if any("method" in match for match in item["matches"])
    )
    assert {match["method"] for match in rule["matches"]} == {"TRACE", "CONNECT"}
    assert rule["filters"][0]["responseHeaderModifier"]["set"][0] == {
        "name": "Allow",
        "value": "GET, HEAD, OPTIONS, POST, PUT, PATCH, DELETE",
    }
    assert rule["filters"][1]["extensionRef"]["name"] == "ue-edge-method-not-allowed"
    assert "TRACK" in _read(ADR)


def test_access_log_has_no_request_path_query_or_redacted_headers() -> None:
    proxy = next(doc for doc in _kind_manifests("edge") if doc["kind"] == "EnvoyProxy")
    setting = proxy["spec"]["telemetry"]["accessLog"]["settings"][0]
    text = setting["format"]["text"]
    # A legacy reset link carries its token in the path, so no operator may
    # print the path in any spelling.
    assert "PATH" not in text.upper()
    assert "%ROUTE_NAME%" in text
    for header in ("REFERER", "LOCATION", "X-FORWARDED-FOR"):
        assert header not in text.upper()
    assert setting["sinks"][0]["file"]["path"] == "/dev/stdout"


def test_request_buffer_reaches_only_the_api_route() -> None:
    policies = [
        doc for doc in _kind_manifests("edge") if doc["kind"] == "BackendTrafficPolicy"
    ]
    buffered = [doc for doc in policies if "requestBuffer" in doc["spec"]]
    assert len(buffered) == 1
    spec = buffered[0]["spec"]
    assert spec["requestBuffer"]["limit"] == "50Mi"
    assert spec["mergeType"] == "StrategicMerge"
    assert spec["targetRefs"] == [
        {"group": "gateway.networking.k8s.io", "kind": "HTTPRoute", "name": "ue-api"}
    ]
    api = _route("ue-api")
    assert [
        m["path"]["value"] for rule in api["spec"]["rules"] for m in rule["matches"]
    ] == ["/api"]
    assert "no edge" in _read(ADR).lower()


def test_edge_network_policies_admit_exactly_the_routed_ports() -> None:
    policies = [
        doc for doc in _kind_manifests("edge") if doc["kind"] == "NetworkPolicy"
    ]
    routed = {"gateway": 8080, "ws-hub": 8081, "frontend": 3000, "backend": 8000}
    for component, port in routed.items():
        policy = next(
            doc
            for doc in policies
            if doc["spec"]["podSelector"]["matchLabels"].get(
                "app.kubernetes.io/component"
            )
            == component
        )
        rule = policy["spec"]["ingress"][0]
        peer = rule["from"][0]
        assert peer["namespaceSelector"] == {
            "matchLabels": {"kubernetes.io/metadata.name": "envoy-gateway-system"}
        }
        assert peer["podSelector"]["matchLabels"] == ENVOY_PEER
        assert [item["port"] for item in rule["ports"]] == [port]
        selector = policy["spec"]["podSelector"]["matchLabels"]
        assert selector["app.kubernetes.io/instance"] == RELEASE
    store = next(
        doc
        for doc in _kind_manifests("deps")
        if doc["kind"] == "NetworkPolicy"
        and doc["metadata"]["name"] == "ue-kind-object-store-clients"
    )
    envoy_peers = [
        peer["podSelector"]["matchLabels"]
        for peer in store["spec"]["ingress"][0]["from"]
        if "namespaceSelector" in peer
    ]
    assert envoy_peers == [ENVOY_PEER]


def test_chart_policies_still_lack_the_paths_the_supplementary_policies_add() -> None:
    """When the chart learns these paths, delete the matching supplementary policy."""
    policies = [doc for doc in _rendered() if doc["kind"] == "NetworkPolicy"]
    assert "envoy" not in json.dumps(policies).lower()
    backend = next(
        doc for doc in policies if doc["metadata"]["name"].endswith("backend-policy")
    )
    assert "minio" not in json.dumps(backend["spec"]["egress"])
    outbox = next(
        doc
        for doc in policies
        if doc["metadata"]["name"].endswith("outbox-worker-policy")
    )
    assert "minio" not in json.dumps(outbox["spec"]["egress"])
    mine = next(
        doc
        for doc in _kind_manifests("edge")
        if doc["kind"] == "NetworkPolicy"
        and doc["metadata"]["name"] == "ue-kind-backend-and-outbox-to-object-store"
    )
    assert mine["spec"]["podSelector"]["matchExpressions"][0]["values"] == [
        "backend",
        "outbox-worker",
    ]


# --- dependencies -------------------------------------------------------------


def test_dependency_pods_carry_the_labels_and_ports_the_chart_policies_select() -> None:
    chart_peers: dict[str, set[int]] = {}
    for doc in _rendered():
        if doc["kind"] != "NetworkPolicy":
            continue
        for rule in doc["spec"].get("egress", []):
            for peer in rule.get("to", []):
                labels = peer.get("podSelector", {}).get("matchLabels", {})
                name = labels.get("app.kubernetes.io/name")
                if name in {"postgresql", "spicedb", "temporal", "minio"}:
                    chart_peers.setdefault(name, set()).update(
                        int(port["port"]) for port in rule["ports"]
                    )
    assert set(chart_peers) == {"postgresql", "spicedb", "temporal", "minio"}
    deps = _kind_manifests("deps")
    services = {
        doc["spec"]["selector"]["app.kubernetes.io/name"]: doc
        for doc in deps
        if doc["kind"] == "Service"
    }
    for name, ports in chart_peers.items():
        assert {int(p["port"]) for p in services[name]["spec"]["ports"]} == ports
    workloads = [doc for doc in deps if doc["kind"] in ("StatefulSet", "Deployment")]
    labelled = {
        doc["spec"]["template"]["metadata"]["labels"]["app.kubernetes.io/name"]
        for doc in workloads
    }
    assert {"postgresql", "spicedb", "temporal", "minio"} <= labelled
    assert {"postgres", "minio", "spicedb", "temporal"} == {
        doc["metadata"]["name"] for doc in deps if doc["kind"] == "Service"
    }


def test_dependency_manifests_hold_no_secret_and_run_unprivileged() -> None:
    for path in sorted(KIND.rglob("*.yaml")):
        text = _read(path)
        assert re.search(r"BEGIN [A-Z ]*PRIVATE KEY", text) is None, path.name
        for doc in _load_all(path):
            assert doc.get("kind") != "Secret", path.name
    for doc in _kind_manifests("deps"):
        if doc["kind"] not in ("StatefulSet", "Deployment", "Job"):
            continue
        spec = doc["spec"]["template"]["spec"]
        assert spec["automountServiceAccountToken"] is False
        assert spec["securityContext"]["runAsNonRoot"] is True
        assert spec["securityContext"]["seccompProfile"]["type"] == "RuntimeDefault"
        for container in [*spec.get("initContainers", []), *spec["containers"]]:
            security = container["securityContext"]
            assert security["allowPrivilegeEscalation"] is False
            assert security["capabilities"]["drop"] == ["ALL"]
            assert "limits" in container["resources"]
            for env in container.get("env", []):
                sensitive = re.search(r"PASSWORD|KEY|SECRET", env["name"])
                if sensitive and not env["name"].endswith("_FILE"):
                    assert "valueFrom" in env, env["name"]


def test_dependency_pods_are_probed_isolated_and_read_database_passwords_from_files() -> (
    None
):
    deps = _kind_manifests("deps")
    selectors = [
        doc["spec"]["podSelector"]["matchLabels"]
        for doc in deps
        if doc["kind"] == "NetworkPolicy"
    ]
    workloads = [
        doc for doc in deps if doc["kind"] in ("StatefulSet", "Deployment", "Job")
    ]
    assert {doc["metadata"]["name"] for doc in workloads} == {
        "postgres",
        "postgres-bootstrap",
        "minio",
        "spicedb",
        "temporal",
    }
    for doc in workloads:
        template = doc["spec"]["template"]
        labels = template["metadata"]["labels"]
        name = doc["metadata"]["name"]
        assert any(
            all(labels.get(key) == value for key, value in selector.items())
            for selector in selectors
        ), name
        assert template["spec"]["securityContext"]["runAsUser"] >= 10000, name
        for container in [
            *template["spec"].get("initContainers", []),
            *template["spec"]["containers"],
        ]:
            assert container["securityContext"]["readOnlyRootFilesystem"] is True, name
        if doc["kind"] != "Job":
            for container in template["spec"]["containers"]:
                assert "livenessProbe" in container, name
    by_name = {doc["metadata"]["name"]: doc for doc in workloads}
    script = _read(SCRIPT)
    ensure_block = script[script.index("ensure_secrets() {") :].split("; do", 1)[0]
    mounted: set[str] = set()
    for doc in workloads:
        spec = doc["spec"]["template"]["spec"]
        for container in [*spec.get("initContainers", []), *spec["containers"]]:
            # No credential comes from the environment: every one is a mounted file.
            for item in container.get("env", []):
                assert "valueFrom" not in item, (doc["metadata"]["name"], item["name"])
        for volume in spec.get("volumes", []):
            for source in volume.get("projected", {}).get("sources", []):
                mounted.add(source["secret"]["name"])
    assert mounted == {
        "ue-postgres-credentials",
        "ue-object-store",
        "ue-spicedb-config",
    }
    for name in mounted:
        assert f'create_secret {name} "${{WORK_DIR}}/' in script, name
        assert name in ensure_block, name
    postgres_env = {
        item["name"]: item
        for item in by_name["postgres"]["spec"]["template"]["spec"]["containers"][0][
            "env"
        ]
    }
    assert "POSTGRES_PASSWORD" not in postgres_env
    postgres_pod = by_name["postgres"]["spec"]["template"]["spec"]
    credentials_mount = _mount_path(
        postgres_pod, postgres_pod["containers"][0], "ue-postgres-credentials"
    )
    password_file = postgres_env["POSTGRES_PASSWORD_FILE"]["value"]
    assert password_file == f"{credentials_mount}/postgres-password"
    assert "postgres/postgres-password" in _generated_files()
    # A first start runs initdb: liveness waits for a startup probe that tolerates
    # five minutes, and Temporal gets the memory the existing kind proofs give it.
    postgres_container = postgres_pod["containers"][0]
    startup = postgres_container["startupProbe"]
    assert startup["periodSeconds"] * startup["failureThreshold"] >= 300
    assert "initialDelaySeconds" not in postgres_container["livenessProbe"]
    temporal = by_name["temporal"]["spec"]["template"]["spec"]["containers"][0]
    assert temporal["resources"]["limits"]["memory"] == "1Gi"
    bootstrap = by_name["postgres-bootstrap"]["spec"]["template"]["spec"]
    for item in bootstrap["containers"][0]["env"]:
        if "PASSWORD" in item["name"]:
            assert item["name"].endswith("_FILE"), item["name"]
    files = _generated_files()
    # SeaweedFS reads the S3 identity from a file, SpiceDB reads ./spicedb.env and
    # a libpq passfile; the script writes exactly those files.
    seaweed = by_name["minio"]["spec"]["template"]["spec"]
    container = seaweed["containers"][0]
    object_mount = _mount_path(seaweed, container, "ue-object-store")
    assert f"-s3.config={object_mount}/s3.json" in container["args"]
    assert {path for path in files if path.startswith("object/")} == {"object/s3.json"}
    s3 = json.loads(_render_generated(files["object/s3.json"]))
    assert s3 == {
        "identities": [
            {
                "name": "ue-kind",
                "credentials": [
                    {
                        "accessKey": "<application/minio-access-key>",
                        "secretKey": "<application/minio-secret-key>",
                    }
                ],
                "actions": ["Admin", "Read", "Write"],
            }
        ]
    }
    spicedb = by_name["spicedb"]["spec"]["template"]["spec"]
    server = spicedb["containers"][0]
    config_mount = _mount_path(spicedb, server, "ue-spicedb-config")
    assert server["workingDir"] == config_mount
    assert {path for path in files if path.startswith("spicedb/")} == {
        "spicedb/spicedb.env",
        "spicedb/pgpass",
    }
    dotenv = _render_generated(files["spicedb/spicedb.env"])
    assert dotenv.endswith("\n")
    assert dict(line.split("=", 1) for line in dotenv.splitlines()) == {
        "SPICEDB_GRPC_PRESHARED_KEY": "<application/spicedb-preshared-key>"
    }
    for container in [*spicedb["initContainers"], server]:
        names = {item["name"] for item in container["env"]}
        assert "PGPASSWORD" not in names
        assert "SPICEDB_GRPC_PRESHARED_KEY" not in names
        assert {item["name"]: item["value"] for item in container["env"]}[
            "PGPASSFILE"
        ] == f"{config_mount}/pgpass"
        assert _mount_path(spicedb, container, "ue-spicedb-config") == config_mount
    # pgpass has libpq's five fields; they name the Service, database and role the
    # datastore URI of the same pod uses, and the password is the one the bootstrap
    # Job gives that role.
    host, port, database, role, password = (
        _render_generated(files["spicedb/pgpass"]).rstrip("\n").split(":")
    )
    uri = urlsplit(next(arg for arg in server["args"] if arg.startswith("postgres://")))
    assert (uri.hostname, str(uri.port), uri.path.lstrip("/"), uri.username) == (
        host,
        port,
        database,
        role,
    )
    postgres_service = next(
        doc
        for doc in deps
        if doc["kind"] == "Service" and doc["metadata"]["name"] == host
    )
    assert str(postgres_service["spec"]["ports"][0]["port"]) == port
    assert files["postgres/ue-spicedb-password"].arguments == [password.strip("<>")]


def test_gateway_certificate_comes_from_the_issuer_in_the_edge_files() -> None:
    edge = _kind_manifests("edge")
    issuer = next(doc for doc in edge if doc["kind"] == "ClusterIssuer")
    gateway = next(doc for doc in edge if doc["kind"] == "Gateway")
    assert issuer["spec"] == {"selfSigned": {}}
    annotation = gateway["metadata"]["annotations"]["cert-manager.io/cluster-issuer"]
    assert annotation == issuer["metadata"]["name"]
    https = next(
        item for item in gateway["spec"]["listeners"] if item["name"] == "https"
    )
    assert https["tls"]["mode"] == "Terminate"
    secret = https["tls"]["certificateRefs"][0]["name"]
    # cert-manager names the Certificate after the Secret; the script waits for
    # and exports exactly that object, and never reads a private key.
    script = _read(SCRIPT)
    assert f"certificate/{secret}" in script
    assert f"get secret {secret} -o" in script
    assert "tls\\.key" not in script
    assert "config.gatewayAPI.enabled=true" in script


def test_namespace_labels_state_the_pod_security_choice() -> None:
    namespace = next(
        doc for doc in _kind_manifests("deps") if doc["kind"] == "Namespace"
    )
    labels = namespace["metadata"]["labels"]
    assert namespace["metadata"]["name"] == NAMESPACE
    assert labels["pod-security.kubernetes.io/enforce"] == "baseline"
    assert labels["pod-security.kubernetes.io/warn"] == "restricted"
    assert labels["pod-security.kubernetes.io/audit"] == "restricted"


def test_adr_is_a_proposed_draft_that_names_every_gap() -> None:
    text = _read(ADR)
    assert "Proposed" in text
    assert text.startswith("# ADR-060: ")
    assert len(list(ADR.parent.glob("ADR-060-*.md"))) == 1
    for needle in (
        "caddy:8443",
        "legacy reset",
        "Alt-Svc",
        "WS_UPGRADE_RATE_PER_MINUTE",
        "Server",
        "TRACK",
        "gatewayApi.enabled is blocked",
        "notifications-worker",
        "Temporal",
        "Open questions",
    ):
        assert needle in text, needle
