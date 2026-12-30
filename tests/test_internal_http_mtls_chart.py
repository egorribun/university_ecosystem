"""Helm contract for SPIFFE mTLS on token-bearing backend HTTP hops."""

from __future__ import annotations

import subprocess
from pathlib import PurePosixPath
from typing import Any
from uuid import UUID

import pytest

from scripts.plan_spire_registration import build_plan
from tests.test_helm_staging_contract import (
    CHART,
    STAGING_VALUES,
    _render_staging,
    _values,
)

SPIFFE_SOCKET = "unix:///spiffe-workload-api/agent.sock"
# Documentation-only destination for Helm rendering; never a deployment default.
EXTERNAL_JWKS_CIDR = "192.0.2.44/32"


def _external_jwks_args(endpoint: str) -> tuple[str, ...]:
    return (
        "--set-string",
        f"fileProcessor.config.jwksURL={endpoint}",
        "--set-string",
        f"networkPolicy.fileProcessorHTTPSEgress.egressCIDRs[0]={EXTERNAL_JWKS_CIDR}",
    )


def _deployment(resources: list[dict[str, Any]], name_suffix: str) -> dict[str, Any]:
    matches = [
        resource
        for resource in resources
        if resource["kind"] == "Deployment"
        and resource["metadata"]["name"].endswith(name_suffix)
    ]
    assert len(matches) == 1, name_suffix
    return matches[0]


def _pod_spec(deployment: dict[str, Any]) -> dict[str, Any]:
    return deployment["spec"]["template"]["spec"]


def _main_container(deployment: dict[str, Any]) -> dict[str, Any]:
    containers = _pod_spec(deployment)["containers"]
    assert len(containers) == 1
    return containers[0]


def _env(container: dict[str, Any]) -> dict[str, str]:
    return {item["name"]: item.get("value", "") for item in container.get("env", [])}


def _volume(deployment: dict[str, Any], name: str) -> dict[str, Any] | None:
    return next(
        (item for item in _pod_spec(deployment)["volumes"] if item["name"] == name),
        None,
    )


def test_backend_gunicorn_home_uses_the_writable_tmp_mount() -> None:
    resources = _render_staging(
        "--set-string",
        "global.environment=development",
        "--set-string",
        "backend.env.HOME=/home/app",
    )
    backend = _deployment(resources, "-backend")
    pod_spec = _pod_spec(backend)
    container = _main_container(backend)
    home_entries = [item for item in container["env"] if item["name"] == "HOME"]
    tmp_path = PurePosixPath("/", "tmp").as_posix()

    assert home_entries == [{"name": "HOME", "value": tmp_path}]
    assert container["securityContext"]["readOnlyRootFilesystem"] is True
    assert pod_spec["securityContext"]["runAsNonRoot"] is True
    assert pod_spec["securityContext"]["runAsUser"] == 10001

    tmp_mount = next(
        item for item in container["volumeMounts"] if item["name"] == "tmp"
    )
    assert tmp_mount["mountPath"] == tmp_path
    assert tmp_mount.get("readOnly", False) is False
    tmp_volume = _volume(backend, "tmp")
    assert tmp_volume == {
        "name": "tmp",
        "emptyDir": {"medium": "Memory", "sizeLimit": "64Mi"},
    }


def _backend_route_overrides() -> list[str]:
    """Route the public /static and /.well-known paths through the gateway instead of the backend Service."""
    overrides: list[str] = []
    for host_index, host in enumerate(_values(STAGING_VALUES)["ingress"]["hosts"]):
        for path_index, path in enumerate(host["paths"]):
            if path["service"] == "backend":
                overrides.extend(
                    [
                        "--set",
                        f"ingress.hosts[{host_index}].paths[{path_index}].service=gateway",
                    ]
                )
    return overrides


def _enabled_args(*extra: str) -> list[str]:
    return [
        "--set",
        "internalHttpMTLS.enabled=true",
        *_backend_route_overrides(),
        *extra,
    ]


def test_chart_default_keeps_mtls_disabled() -> None:
    values = _values(CHART / "values.yaml")

    assert values["internalHttpMTLS"]["enabled"] is False


def test_flag_off_keeps_plaintext_backend_contract() -> None:
    resources = _render_staging()

    backend = _deployment(resources, "-backend")
    container = _main_container(backend)
    assert container["startupProbe"]["httpGet"]["path"] == "/health/ready"
    assert container["livenessProbe"]["httpGet"]["path"] == "/health/live"
    assert "exec" not in container["readinessProbe"]
    assert "GUNICORN_CMD_ARGS" not in _env(container)
    assert _volume(backend, "internal-http-mtls") is None

    gateway_env = _env(_main_container(_deployment(resources, "-gateway")))
    assert gateway_env["BACKEND_URL"].startswith("http://")
    assert "INTERNAL_HTTP_MTLS_ENABLED" not in gateway_env
    ws_hub_env = _env(_main_container(_deployment(resources, "-ws-hub")))
    assert ws_hub_env["BACKEND_INTERNAL_URL"].startswith("http://")
    assert "SPIFFE_ENABLED" not in ws_hub_env


def test_flag_off_keeps_public_static_and_well_known_on_the_plaintext_backend() -> None:
    ingress = next(
        resource for resource in _render_staging() if resource["kind"] == "Ingress"
    )
    services = {
        path["path"]: path["backend"]["service"]["name"]
        for path in ingress["spec"]["rules"][0]["http"]["paths"]
    }
    assert services["/static"].endswith("-backend")
    assert services["/.well-known"].endswith("-backend")


def test_flag_on_routes_public_static_and_well_known_through_the_gateway() -> None:
    # The flag alone is enough: no per-path overrides are needed any more.
    ingress = next(
        resource
        for resource in _render_staging("--set", "internalHttpMTLS.enabled=true")
        if resource["kind"] == "Ingress"
    )
    services = {
        path["path"]: path["backend"]["service"]["name"]
        for path in ingress["spec"]["rules"][0]["http"]["paths"]
    }
    assert services["/static"].endswith("-gateway")
    assert services["/.well-known"].endswith("-gateway")
    assert not any(name.endswith("-backend") for name in services.values())


def test_flag_on_refuses_any_other_public_route_on_the_plaintext_backend() -> None:
    with pytest.raises(subprocess.CalledProcessError) as error:
        _render_staging(
            *_enabled_args(),
            "--set",
            "ingress.hosts[0].paths[0].service=backend",
        )

    assert "targets the backend Service" in error.value.stderr
    assert "/api" in error.value.stderr


def test_production_requires_internal_http_mtls_enabled() -> None:
    with pytest.raises(subprocess.CalledProcessError) as error:
        _render_staging(
            "--set-string",
            "global.environment=production",
            "--set-string",
            "ingress.issuer.kind=ClusterIssuer",
            "--set-string",
            "ingress.issuer.name=letsencrypt-prod",
        )

    assert "internalHttpMTLS.enabled=true is required in production" in (
        error.value.stderr
    )


def test_production_renders_with_internal_http_mtls_enabled() -> None:
    resources = _render_staging(
        *_enabled_args(),
        "--set-string",
        "global.environment=production",
        "--set-string",
        "ingress.issuer.kind=ClusterIssuer",
        "--set-string",
        "ingress.issuer.name=letsencrypt-prod",
    )

    backend = _deployment(resources, "-backend")
    assert _env(_main_container(backend))["INTERNAL_HTTP_MTLS_ENABLED"] == "true"
    gateway_env = _env(_main_container(_deployment(resources, "-gateway")))
    assert gateway_env["BACKEND_URL"].startswith("https://")


def test_flag_on_wires_backend_listener_probes_and_spiffe_clients() -> None:
    resources = _render_staging(*_enabled_args())
    staging = _values(STAGING_VALUES)["internalHttpMTLS"]
    for suffix in ("-backend", "-gateway", "-ws-hub", "-file-processor"):
        assert _deployment(resources, suffix)["metadata"]["namespace"] == (
            "university-ecosystem"
        )

    backend = _deployment(resources, "-backend")
    backend_container = _main_container(backend)
    backend_env = _env(backend_container)
    assert backend_env["INTERNAL_HTTP_MTLS_ENABLED"] == "true"
    assert (
        backend_env["INTERNAL_HTTP_MTLS_SERVER_SPIFFE_ID"] == staging["backendSpiffeID"]
    )
    assert set(
        backend_env["INTERNAL_HTTP_MTLS_ALLOWED_CLIENT_SPIFFE_IDS"].split(",")
    ) == {
        staging["backendSpiffeID"],
        staging["gatewaySpiffeID"],
        staging["frontendSpiffeID"],
        staging["wsHubSpiffeID"],
        staging["fileProcessorSpiffeID"],
    }
    assert backend_env["SPIFFE_ENDPOINT_SOCKET"] == SPIFFE_SOCKET
    assert "INTERNAL_HTTP_MTLS_CERT_FILE" not in backend_env
    assert "GUNICORN_CMD_ARGS" not in backend_env
    mounts = {item["name"]: item for item in backend_container["volumeMounts"]}
    assert mounts["spiffe-workload-api"]["mountPath"] == "/spiffe-workload-api"
    assert mounts["spiffe-workload-api"]["readOnly"] is True
    assert _volume(backend, "internal-http-mtls") is None
    assert _volume(backend, "spiffe-workload-api") == {
        "name": "spiffe-workload-api",
        "csi": {"driver": "csi.spiffe.io", "readOnly": True},
    }
    for probe_name in ("startupProbe", "livenessProbe", "readinessProbe"):
        probe = backend_container[probe_name]
        assert "httpGet" not in probe, probe_name
        assert probe["exec"]["command"][:4] == [
            "python",
            "-m",
            "app.server.internal_mtls",
            "probe",
        ]
        assert probe["exec"]["command"][-2:] == ["--port", "8000"]
    assert backend_container["readinessProbe"]["timeoutSeconds"] == 5

    gateway = _deployment(resources, "-gateway")
    gateway_container = _main_container(gateway)
    gateway_env = _env(gateway_container)
    assert gateway_env["BACKEND_URL"] == "https://university-ecosystem-backend:8000"
    assert gateway_env["INTERNAL_HTTP_MTLS_ENABLED"] == "true"
    assert gateway_env["BACKEND_SPIFFE_ID"] == staging["backendSpiffeID"]
    assert gateway_env["SPIFFE_ENDPOINT_SOCKET"] == SPIFFE_SOCKET
    assert gateway_env["SPIFFE_MY_ID"] == staging["gatewaySpiffeID"]
    assert "SPIFFE_ENABLED" not in gateway_env, (
        "gRPC file-processor transport must keep its own contract"
    )
    # The public address leads back to the gateway itself, which is not ready
    # before it has the keys: only the backend can hand them out.
    assert gateway_env["JWKS_ENDPOINT"] == (
        "https://university-ecosystem-backend:8000/.well-known/jwks.json"
    )
    socket_volume = _volume(gateway, "spiffe-workload-api")
    assert socket_volume == {
        "name": "spiffe-workload-api",
        "csi": {"driver": "csi.spiffe.io", "readOnly": True},
    }
    gateway_mounts = {item["name"]: item for item in gateway_container["volumeMounts"]}
    assert gateway_mounts["spiffe-workload-api"]["mountPath"] == "/spiffe-workload-api"
    assert gateway_mounts["spiffe-workload-api"]["readOnly"] is True

    ws_hub = _deployment(resources, "-ws-hub")
    ws_hub_env = _env(_main_container(ws_hub))
    assert (
        ws_hub_env["BACKEND_INTERNAL_URL"]
        == "https://university-ecosystem-backend:8000"
    )
    assert (
        ws_hub_env["JWKS_URL"]
        == "https://university-ecosystem-backend:8000/.well-known/jwks.json"
    )
    assert ws_hub_env["SPIFFE_ENABLED"] == "true"
    assert ws_hub_env["SPIFFE_ENDPOINT_SOCKET"] == SPIFFE_SOCKET
    assert ws_hub_env["SPIFFE_MY_ID"] == staging["wsHubSpiffeID"]
    assert ws_hub_env["BACKEND_SPIFFE_ID"] == staging["backendSpiffeID"]
    assert _volume(ws_hub, "spiffe-workload-api") is not None

    file_processor = _deployment(resources, "-file-processor")
    fp_container = _main_container(file_processor)
    fp_env = _env(fp_container)
    assert fp_env["FP_JWKS_URL"].startswith("https://")
    assert fp_env["FP_INTERNAL_HTTP_MTLS_ENABLED"] == "true"
    assert fp_env["FP_BACKEND_SPIFFE_ID"] == staging["backendSpiffeID"]
    assert fp_env["FP_SPIFFE_MY_ID"] == staging["fileProcessorSpiffeID"]
    assert fp_env["FP_SPIFFE_ENDPOINT_SOCKET"] == SPIFFE_SOCKET
    assert "FP_SPIFFE_ENABLED" not in fp_env
    assert _volume(file_processor, "spiffe-workload-api") == socket_volume
    for name in ("startupProbe", "livenessProbe", "readinessProbe"):
        assert fp_container[name]["tcpSocket"] == {"port": "grpc"}


def test_public_jwks_override_does_not_receive_internal_workload_identity() -> None:
    endpoint = "https://issuer.example/.well-known/jwks.json"
    resources = _render_staging(*_enabled_args(*_external_jwks_args(endpoint)))
    processor = _deployment(resources, "-file-processor")
    environ = _env(_main_container(processor))
    assert environ["FP_JWKS_URL"] == endpoint
    assert "FP_INTERNAL_HTTP_MTLS_ENABLED" not in environ
    assert "FP_SPIFFE_ENABLED" not in environ
    assert _volume(processor, "spiffe-workload-api") is None
    policy = next(
        resource["spec"]
        for resource in resources
        if resource["kind"] == "NetworkPolicy"
        and resource["metadata"]["name"].endswith("-file-processor-policy")
    )
    external_rules = [
        rule
        for rule in policy["egress"]
        if any("ipBlock" in peer for peer in rule.get("to", []))
    ]
    assert external_rules == [
        {
            "to": [{"ipBlock": {"cidr": EXTERNAL_JWKS_CIDR}}],
            "ports": [{"protocol": "TCP", "port": 443}],
        }
    ]
    assert not any(
        peer.get("podSelector", {})
        .get("matchLabels", {})
        .get("app.kubernetes.io/component")
        == "backend"
        for rule in policy["egress"]
        for peer in rule.get("to", [])
    )
    backend = _deployment(resources, "-backend")
    allowed = _env(_main_container(backend))[
        "INTERNAL_HTTP_MTLS_ALLOWED_CLIENT_SPIFFE_IDS"
    ].split(",")
    staging = _values(STAGING_VALUES)["internalHttpMTLS"]
    assert set(allowed) == {
        staging["backendSpiffeID"],
        staging["gatewaySpiffeID"],
        staging["frontendSpiffeID"],
        staging["wsHubSpiffeID"],
    }


def test_public_jwks_override_requires_explicit_egress_cidrs() -> None:
    with pytest.raises(subprocess.CalledProcessError) as error:
        _render_staging(
            *_enabled_args(
                "--set-string",
                "fileProcessor.config.jwksURL=https://issuer.example/jwks",
                "--set-json",
                "networkPolicy.fileProcessorHTTPSEgress.egressCIDRs=[]",
            )
        )

    assert (
        "networkPolicy.fileProcessorHTTPSEgress.egressCIDRs must contain "
        "owner-verified CIDRs"
    ) in error.value.stderr


def test_explicit_internal_jwks_preserves_exact_tcp_network_policy() -> None:
    endpoint = "https://university-ecosystem-backend:8000/.well-known/jwks.json"
    resources = _render_staging(
        *_enabled_args("--set", f"fileProcessor.config.jwksURL={endpoint}"),
        release_name="university-ecosystem",
    )
    processor = _deployment(resources, "-file-processor")
    assert _env(_main_container(processor))["FP_INTERNAL_HTTP_MTLS_ENABLED"] == "true"
    policies = {
        resource["metadata"]["name"]: resource["spec"]
        for resource in resources
        if resource["kind"] == "NetworkPolicy"
    }
    rules = policies["university-ecosystem-file-processor-policy"]["egress"]
    backend_rules = [
        rule
        for rule in rules
        if any(
            peer.get("podSelector", {})
            .get("matchLabels", {})
            .get("app.kubernetes.io/component")
            == "backend"
            for peer in rule.get("to", [])
        )
    ]
    assert len(backend_rules) == 1
    assert backend_rules[0]["ports"] == [{"protocol": "TCP", "port": 8000}]
    assert (
        backend_rules[0]["to"][0]["podSelector"]["matchLabels"][
            "app.kubernetes.io/instance"
        ]
        == "university-ecosystem"
    )


def test_disabled_optional_workloads_receive_no_backend_identity_authority() -> None:
    resources = _render_staging(
        *_enabled_args(
            "--set",
            "global.environment=development",
            "--set",
            "wsHub.enabled=false",
            "--set",
            "fileProcessor.enabled=false",
        )
    )
    backend = _deployment(resources, "-backend")
    allowed = _env(_main_container(backend))[
        "INTERNAL_HTTP_MTLS_ALLOWED_CLIENT_SPIFFE_IDS"
    ].split(",")
    staging = _values(STAGING_VALUES)["internalHttpMTLS"]
    assert set(allowed) == {
        staging["backendSpiffeID"],
        staging["gatewaySpiffeID"],
        staging["frontendSpiffeID"],
    }


@pytest.mark.parametrize(
    ("overrides", "components"),
    [
        ((), {"backend", "frontend", "gateway", "ws-hub", "file-processor"}),
        (
            _external_jwks_args("https://issuer.example/jwks"),
            {"backend", "frontend", "gateway", "ws-hub"},
        ),
        (
            (
                "--set",
                "global.environment=development",
                "--set",
                "wsHub.enabled=false",
                "--set",
                "fileProcessor.enabled=false",
            ),
            {"backend", "frontend", "gateway"},
        ),
    ],
)
def test_rendered_workloads_produce_only_exact_active_registration_entries(
    overrides: tuple[str, ...], components: set[str]
) -> None:
    resources = _render_staging(*_enabled_args(*overrides))
    parent = (
        "spiffe://university.ecosystem/spire/agent/k8s_psat/"
        f"university-cluster/{UUID(int=1)}"
    )
    plan = build_plan(
        resources,
        namespace="university-ecosystem",
        release="staging-contract",
        parent_id=parent,
    )
    assert plan["mode"] == "plan-only"
    assert {entry["component"] for entry in plan["entries"]} == components
    for entry in plan["entries"]:
        workload = _deployment(resources, f"-{entry['component']}")
        assert entry["service_account"] == _pod_spec(workload)["serviceAccountName"]
        assert entry["namespace"] == workload["metadata"]["namespace"]
        assert entry["argv"][3:5] == ["-parentID", parent]


@pytest.mark.parametrize(
    ("override", "message"),
    [
        # Malformed identifiers are rejected by values.schema.json before templating runs,
        # so the assertion names the offending JSON pointer rather than the template message.
        (
            "internalHttpMTLS.gatewaySpiffeID=not-a-spiffe-id",
            "/internalHttpMTLS/gatewaySpiffeID",
        ),
        (
            "internalHttpMTLS.backendSpiffeID=spiffe://university.ecosystem/ns/x/sa/app/extra/../",
            "/internalHttpMTLS/backendSpiffeID",
        ),
        (
            "internalHttpMTLS.workloadAPI.csiDriver=",
            "/internalHttpMTLS/workloadAPI/csiDriver",
        ),
        ("internalHttpMTLS.trustDomain=", "internalHttpMTLS.trustDomain is required"),
        (
            "internalHttpMTLS.fileProcessorSpiffeID=",
            "internalHttpMTLS.fileProcessorSpiffeID must be a canonical SPIFFE ID",
        ),
    ],
)
def test_flag_on_requires_identities_and_workload_api(
    override: str, message: str
) -> None:
    with pytest.raises(subprocess.CalledProcessError) as error:
        _render_staging(*_enabled_args("--set", override))

    assert message in error.value.stderr


def test_values_schema_rejects_unknown_internal_http_mtls_keys() -> None:
    with pytest.raises(subprocess.CalledProcessError) as error:
        _render_staging(*_enabled_args("--set", "internalHttpMTLS.unexpected=true"))

    assert "unexpected" in error.value.stderr


def test_production_deploy_branch_turns_internal_mtls_on() -> None:
    """The production Helm release sets the flag; staging remains opt-in."""
    script = (CHART.parents[1] / ".github" / "scripts" / "deploy-helm.sh").read_text(
        encoding="utf-8"
    )
    assert script.count("internalHttpMTLS.enabled=true") == 1
    production_block = (
        'if [[ "$DEPLOY_ENVIRONMENT" == "production" ]]; then\n'
        '    release_args+=(--set "internalHttpMTLS.enabled=true")\n'
        "  fi\n"
    )
    assert production_block in script


def _network_policy(resources: list[dict[str, Any]], suffix: str) -> dict[str, Any]:
    matches = [
        resource
        for resource in resources
        if resource.get("kind") == "NetworkPolicy"
        and resource["metadata"]["name"].endswith(suffix)
    ]
    assert len(matches) == 1, suffix
    return matches[0]


def _peer_components(
    rules: list[dict[str, Any]], direction_key: str
) -> list[tuple[str, int]]:
    results: list[tuple[str, int]] = []
    for rule in rules:
        ports = [
            int(p["port"]) for p in rule.get("ports", []) if p.get("protocol") == "TCP"
        ]
        for peer in rule.get(direction_key, []):
            component = (
                peer.get("podSelector", {})
                .get("matchLabels", {})
                .get("app.kubernetes.io/component")
            )
            if component:
                for port in ports:
                    results.append((component, port))
    return results


def test_flag_off_allows_frontend_ssr_ingress_to_backend() -> None:
    """INFRA-002: plaintext staging/dev allows frontend SSR to reach backend symmetrically."""
    resources = _render_staging(release_name="university-ecosystem")

    frontend_env = _env(_main_container(_deployment(resources, "-frontend")))
    assert frontend_env["BACKEND_ORIGIN"] == "http://university-ecosystem-backend:8000"

    frontend_policy = _network_policy(resources, "-frontend-policy")["spec"]
    backend_policy = _network_policy(resources, "-backend-policy")["spec"]
    assert ("backend", 8000) in _peer_components(frontend_policy["egress"], "to")
    assert ("frontend", 8000) in _peer_components(backend_policy["ingress"], "from")


def test_flag_on_wires_frontend_ssr_proxy_with_symmetric_network_policies() -> None:
    """With internalHttpMTLS enabled, frontend SSR dials loopback ssr-proxy to backend."""
    resources = _render_staging(
        *_enabled_args(
            "--set-string",
            "global.environment=production",
            "--set-string",
            "ingress.issuer.kind=ClusterIssuer",
            "--set-string",
            "ingress.issuer.name=letsencrypt-prod",
        ),
        release_name="university-ecosystem",
    )

    frontend = _deployment(resources, "-frontend")
    containers = {c["name"]: c for c in _pod_spec(frontend)["containers"]}
    assert set(containers) == {"frontend", "ssr-proxy"}
    assert _env(containers["frontend"])["BACKEND_ORIGIN"] == "http://127.0.0.1:18000"
    proxy_env = _env(containers["ssr-proxy"])
    assert proxy_env["SSR_MTLS_ENABLED"] == "true"
    assert (
        proxy_env["SSR_BACKEND_ORIGIN"] == "https://university-ecosystem-backend:8000"
    )
    assert proxy_env["SPIFFE_ENDPOINT_SOCKET"] == SPIFFE_SOCKET

    frontend_policy = _network_policy(resources, "-frontend-policy")["spec"]
    gateway_policy = _network_policy(resources, "-gateway-policy")["spec"]
    backend_policy = _network_policy(resources, "-backend-policy")["spec"]

    assert ("backend", 8000) in _peer_components(frontend_policy["egress"], "to")
    assert ("gateway", 8080) not in _peer_components(frontend_policy["egress"], "to")
    assert ("frontend", 8000) in _peer_components(backend_policy["ingress"], "from")
    assert ("frontend", 8080) not in _peer_components(gateway_policy["ingress"], "from")


def test_ssr_proxy_probes_look_only_at_the_proxy_itself() -> None:
    """A backend or database outage must not unready or restart frontend pods."""
    resources = _render_staging(*_enabled_args(), release_name="university-ecosystem")
    frontend = _deployment(resources, "-frontend")
    proxy = next(
        c for c in _pod_spec(frontend)["containers"] if c["name"] == "ssr-proxy"
    )

    for probe in ("startupProbe", "readinessProbe", "livenessProbe"):
        assert proxy[probe]["exec"]["command"] == ["/ssr-proxy", "live"], probe


def test_flag_off_frontend_render_carries_nothing_of_the_ssr_proxy() -> None:
    plaintext = (
        "--set",
        "internalHttpMTLS.enabled=false",
    )
    resources = _render_staging(*plaintext, release_name="university-ecosystem")
    changed = _render_staging(
        *plaintext,
        "--set-string",
        "internalHttpMTLS.frontendSpiffeID=spiffe://university.ecosystem/unused",
        "--set",
        "frontend.ssrProxyResources.requests.cpu=999m",
        release_name="university-ecosystem",
    )

    frontend = _deployment(resources, "-frontend")
    assert frontend == _deployment(changed, "-frontend")
    assert "namespace" not in frontend["metadata"]
    assert [c["name"] for c in _pod_spec(frontend)["containers"]] == ["frontend"]
    assert [v["name"] for v in _pod_spec(frontend)["volumes"]] == ["tmp"]
    # The rendered comment is part of the unchanged plaintext output.
    template = (CHART / "templates" / "network-policy.yaml").read_text(encoding="utf-8")
    assert (
        "    {{- if not .Values.internalHttpMTLS.enabled }}\n"
        "    # Node SSR frontend reaches the backend directly when "
        "internalHttpMTLS is disabled.\n"
    ) in template
    frontend_template = (CHART / "templates" / "frontend-deployment.yaml").read_text(
        encoding="utf-8"
    )
    # Helm prints template comments, so the flag-off text is part of the render.
    assert (
        "            {{- if not .Values.internalHttpMTLS.enabled }}\n"
        "            # Node SSR requests and JWKS discovery use the in-cluster backend when\n"
        "            # plaintext is enabled.\n"
    ) in frontend_template


def test_gateway_pod_annotations_are_optional_and_rendered() -> None:
    pool = "cni.projectcalico.org/ipv4pools"
    plain = _deployment(_render_staging(), "-gateway")
    annotated = _deployment(
        _render_staging(
            "--set-json", f'gateway.podAnnotations={{"{pool}": "[\\"a-pool\\"]"}}'
        ),
        "-gateway",
    )

    before = plain["spec"]["template"]["metadata"]["annotations"]
    after = annotated["spec"]["template"]["metadata"]["annotations"]
    assert after == {**before, pool: '["a-pool"]'}


def test_flag_on_does_not_require_external_gateway_jwks_cidrs_in_production() -> None:
    resources = _render_staging(
        *_enabled_args(
            "--set-string",
            "global.environment=production",
            "--set-string",
            "ingress.issuer.kind=ClusterIssuer",
            "--set-string",
            "ingress.issuer.name=letsencrypt-prod",
        ),
        gateway_jwks_cidr=None,
    )
    gateway_policy = _network_policy(resources, "-gateway-policy")["spec"]
    assert not any(
        port.get("port") in (443, "443")
        for rule in gateway_policy.get("egress", [])
        for port in rule.get("ports", [])
    )


def test_flag_on_omits_gateway_external_jwks_egress_even_when_cidrs_are_supplied() -> (
    None
):
    resources = _render_staging(*_enabled_args())
    gateway_policy = _network_policy(resources, "-gateway-policy")["spec"]
    assert not any(
        port.get("port") in (443, "443")
        for rule in gateway_policy.get("egress", [])
        for port in rule.get("ports", [])
    )
