"""The settings a Helm release needs before its Python workloads can do their job.

Mail, Web Push, object storage and the first-install migration Secret are each
rendered with the values the chart README documents.
"""

from __future__ import annotations

import json
import re
import subprocess
from pathlib import Path

import pytest
import yaml

from app.core.config.notifications import validate_api_smtp_configuration
from tests.test_helm_network_egress_guards import (
    _deploy_environment,
    _render,
    _rendered,
    _run_deploy_render,
)
from tests.test_helm_staging_contract import ROOT, _render_staging

MAIL_PEER = "192.0.2.25/32"
MAIL_SENDER = "University <no-reply@university.example.org>"
MAIL = (
    "--set-string",
    "smtp.host=smtp.example.org",
    "--set-string",
    "smtp.user=university-mailer",
    "--set-string",
    f"smtp.from={MAIL_SENDER}",
    "--set-json",
    f"smtp.egressCIDRs={json.dumps([MAIL_PEER])}",
)
# The shape of a key: "B" and 86 more characters.
PUSH_PUBLIC = "BContractRenderPublicPoint".ljust(87, "A")
PUSH_SUBJECT = "mailto:admin@university.example.org"
PUSH = (
    "--set-string",
    f"webPush.publicKey={PUSH_PUBLIC}",
    "--set-string",
    f"webPush.subject={PUSH_SUBJECT}",
)
PRODUCTION = (
    "--set-string",
    "global.environment=production",
    "--set-string",
    "ingress.issuer.kind=ClusterIssuer",
    "--set-string",
    "ingress.issuer.name=letsencrypt-prod",
    "--set",
    "internalHttpMTLS.enabled=true",
)
ENVIRONMENTS = {"staging": (), "production": PRODUCTION}
PYTHON_WORKLOADS = ("backend", "outbox-worker")
STORE_PORT = 9000
# A development install may let the chart own the application Secret; every value
# here is a placeholder.
CHART_OWNED_SECRET = (
    "--set-string",
    "applicationSecrets.existingSecret=",
    *(
        item
        for name in (
            "gateway.config.jwtSecret",
            "backend.config.jwtPrivateKeyPEM",
            "backend.config.internalHMACSecret",
            "backend.config.wsHubInternalSecret",
            "backend.config.csrfHMACSecret",
            "backend.config.spicedbPresharedKey",
            "backend.config.auditLogSecret",
            "backend.config.tokenHMACSecret",
            "backend.config.idempotencyHMACSecret",
            "backend.config.mfaTotpEncryptionKeys",
            "backend.config.mfaTotpActiveEncryptionKeyId",
            "backend.config.mfaEmailOtpHMACKeys",
            "backend.config.mfaEmailOtpActiveHMACKeyId",
            "backend.config.mfaEmailDeliveryKEKs",
            "backend.config.mfaEmailDeliveryActiveKEKId",
            "backend.config.mfaTrustedDeviceHMACKeys",
            "backend.config.mfaTrustedDeviceActiveHMACKeyId",
            "fileProcessor.config.rsaPublicKeyPEM",
            "fileProcessor.config.minioAccessKey",
            "fileProcessor.config.minioSecretKey",
            "fileProcessor.config.temporalAPIKey",
        )
        for item in ("--set-string", f"{name}=contract-placeholder")
    ),
)
COMPONENTS = {
    "backend": "backend",
    "gateway": "gateway",
    "frontend": "frontend",
    "wsHub": "ws-hub",
    "fileProcessor": "file-processor",
    "outboxWorker": "outbox-worker",
    "notificationsWorker": "notifications-worker",
    "backup": "backup",
    "partitionMaintenance": "partition-maintenance",
}
ROLE_ANNOTATION = "eks.amazonaws.com/role-arn"


def _mapping(value: object) -> dict[str, object]:
    assert isinstance(value, dict), f"expected mapping, got {type(value).__name__}"
    return value


def _optional_mapping(value: object) -> dict[str, object]:
    if value is None:
        return {}
    return _mapping(value)


def _items(value: object) -> list[object]:
    assert isinstance(value, list), f"expected list, got {type(value).__name__}"
    return value


def _text(value: object) -> str:
    assert isinstance(value, str), f"expected str, got {type(value).__name__}"
    return value


def _release(environment: str, *extra: str) -> list[dict[str, object]]:
    return [
        _mapping(doc)
        for doc in _render_staging(
            *MAIL,
            "--set",
            "deploymentContract.enabled=true",
            *ENVIRONMENTS[environment],
            *extra,
        )
    ]


def _dev_rendered(*extra: str) -> list[dict[str, object]]:
    return [_mapping(doc) for doc in _rendered(*extra)]


def _documents(result: subprocess.CompletedProcess[str]) -> list[dict[str, object]]:
    assert result.returncode == 0, result.stderr
    return [_mapping(item) for item in yaml.safe_load_all(result.stdout) if item]


def _metadata(doc: dict[str, object]) -> dict[str, object]:
    return _mapping(doc["metadata"])


def _spec(doc: dict[str, object]) -> dict[str, object]:
    return _mapping(doc["spec"])


def _pod_template(doc: dict[str, object]) -> dict[str, object]:
    spec = _spec(doc)
    if doc["kind"] == "CronJob":
        spec = _mapping(_mapping(spec["jobTemplate"])["spec"])
    return _mapping(spec["template"])


def _workload(docs: list[dict[str, object]], component: str) -> dict[str, object]:
    (found,) = [
        doc
        for doc in docs
        if doc["kind"] in {"Deployment", "Job"}
        and _optional_mapping(_metadata(_pod_template(doc)).get("labels")).get(
            "app.kubernetes.io/component"
        )
        == component
    ]
    return found


def _env(docs: list[dict[str, object]], component: str) -> dict[str, str]:
    pod_spec = _mapping(_pod_template(_workload(docs, component))["spec"])
    (container_obj,) = _items(pod_spec["containers"])
    container = _mapping(container_obj)
    entries = [_mapping(entry) for entry in _items(container["env"])]
    names = [_text(entry["name"]) for entry in entries]
    assert len(names) == len(set(names)), f"{component}: duplicate env names"
    return {_text(entry["name"]): _text(entry.get("value", "")) for entry in entries}


def _mounted_keys(docs: list[dict[str, object]], component: str) -> dict[str, set[str]]:
    pod_spec = _mapping(_pod_template(_workload(docs, component))["spec"])
    mounted: dict[str, set[str]] = {}
    for volume_obj in _items(pod_spec["volumes"]):
        volume = _mapping(volume_obj)
        if "secret" not in volume:
            continue
        secret = _mapping(volume["secret"])
        secret_name = _text(secret["secretName"])
        mounted[secret_name] = {
            _text(_mapping(item)["key"]) for item in _items(secret["items"])
        }
    return mounted


def _contract_keys(docs: list[dict[str, object]], entry: str) -> set[str]:
    (contract,) = [
        doc
        for doc in docs
        if doc["kind"] == "ConfigMap"
        and _text(_metadata(doc)["name"]).endswith("-deployment-contract")
    ]
    data = _mapping(contract["data"])
    return {_text(item) for item in _items(json.loads(_text(data[entry])))}


def _ports(rule: dict[str, object]) -> list[object]:
    raw_ports = rule.get("ports")
    if raw_ports is None:
        return []
    return [_mapping(item)["port"] for item in _items(raw_ports)]


def _egress_on(
    docs: list[dict[str, object]], component: str, port: int
) -> list[dict[str, object]]:
    (policy,) = [
        doc
        for doc in docs
        if doc["kind"] == "NetworkPolicy"
        and _text(_metadata(doc)["name"]).endswith(f"-{component}-policy")
    ]
    rules = [_mapping(rule) for rule in _items(_spec(policy)["egress"])]
    return [rule for rule in rules if port in _ports(rule)]


def _policies_opening(docs: list[dict[str, object]], port: int) -> set[str]:
    opened: set[str] = set()
    for doc in docs:
        if doc["kind"] != "NetworkPolicy":
            continue
        raw_egress = _spec(doc).get("egress")
        if raw_egress is None:
            continue
        for rule_obj in _items(raw_egress):
            if port in _ports(_mapping(rule_obj)):
                opened.add(_text(_metadata(doc)["name"]).split("-contract-", 1)[-1])
    return opened


def _tcp(port: int) -> list[dict[str, object]]:
    return [{"protocol": "TCP", "port": port}]


# --- mail ---------------------------------------------------------------------


@pytest.mark.parametrize("environment", sorted(ENVIRONMENTS))
@pytest.mark.parametrize("component", PYTHON_WORKLOADS)
def test_release_workloads_receive_the_declared_mail_server(
    environment: str, component: str
) -> None:
    docs = _release(environment)
    env = _env(docs, component)

    assert env["SMTP_HOST"] == "smtp.example.org"
    assert env["SMTP_PORT"] == "587"
    assert env["SMTP_SECURITY"] == "starttls"
    assert env["SMTP_USER"] == "university-mailer"
    assert env["MAIL_FROM"] == MAIL_SENDER
    assert env["SMTP_PASSWORD_FILE"] == (
        "/run/secrets/university-application/smtp-password"
    )
    assert "SMTP_PASSWORD" not in env
    assert "smtp-password" in _mounted_keys(docs, component)["university-application"]
    # The start-up check that stopped every staging and production API pod.
    validate_api_smtp_configuration(
        environment=env["ENVIRONMENT"],
        smtp_host=env["SMTP_HOST"],
        smtp_port=int(env["SMTP_PORT"]),
    )
    assert "smtp-password" in _contract_keys(docs, f"{component}-secret-keys.json")
    assert "smtp-password" in _contract_keys(docs, "application-secret-keys.json")


@pytest.mark.parametrize("environment", sorted(ENVIRONMENTS))
def test_only_the_mail_senders_may_leave_for_the_mail_server(environment: str) -> None:
    docs = _release(environment)

    assert _policies_opening(docs, 587) == {"backend-policy", "outbox-worker-policy"}
    for component in PYTHON_WORKLOADS:
        assert _egress_on(docs, component, 587) == [
            {"to": [{"ipBlock": {"cidr": MAIL_PEER}}], "ports": _tcp(587)}
        ]


def test_mail_relay_inside_the_cluster_is_reached_through_its_selectors() -> None:
    docs = _release(
        "staging",
        "--set-string",
        "smtp.host=postfix.mail.svc.cluster.local",
        "--set",
        "smtp.port=2525",
        "--set-json",
        "smtp.egressCIDRs=[]",
        "--set-json",
        'smtp.namespaceSelector={"kubernetes.io/metadata.name":"mail"}',
        "--set-json",
        'smtp.podSelector={"app.kubernetes.io/name":"postfix"}',
    )
    peer = {
        "namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": "mail"}},
        "podSelector": {"matchLabels": {"app.kubernetes.io/name": "postfix"}},
    }

    for component in PYTHON_WORKLOADS:
        assert _env(docs, component)["SMTP_PORT"] == "2525"
        assert _egress_on(docs, component, 2525) == [
            {"to": [peer], "ports": _tcp(2525)}
        ]


@pytest.mark.parametrize("environment", sorted(ENVIRONMENTS))
@pytest.mark.parametrize(
    ("override", "message"),
    [
        (("--set-string", "smtp.host="), "smtp.host"),
        (("--set-string", "smtp.from="), "smtp.from"),
        (("--set-string", "smtp.from=no-address"), "smtp.from"),
        (("--set-string", "smtp.security=none"), "smtp.security"),
        (("--set-json", "smtp.egressCIDRs=[]"), "smtp.egressCIDRs"),
        (("--set-json", 'smtp.egressCIDRs=["0.0.0.0/0"]'), "smtp.egressCIDRs"),
        (("--set-json", 'smtp.podSelector={"app":"relay"}'), "smtp.podSelector"),
        (
            (
                "--set-json",
                'smtp.namespaceSelector={"kubernetes.io/metadata.name":"mail"}',
            ),
            "smtp.namespaceSelector",
        ),
        (("--set-string", "smtp.host=smtps://smtp.example.org"), "host"),
        (("--set", "smtp.port=0"), "port"),
    ],
)
def test_release_refuses_a_mail_setup_that_cannot_deliver(
    environment: str, override: tuple[str, str], message: str
) -> None:
    with pytest.raises(subprocess.CalledProcessError) as error:
        _release(environment, *override)

    assert message in error.value.stderr


def test_release_refuses_both_mail_cidrs_and_selectors() -> None:
    with pytest.raises(subprocess.CalledProcessError) as error:
        _release(
            "staging",
            "--set-json",
            'smtp.namespaceSelector={"kubernetes.io/metadata.name":"mail"}',
            "--set-json",
            'smtp.podSelector={"app":"relay"}',
        )

    assert "not both" in error.value.stderr


def test_mail_without_authentication_mounts_no_password() -> None:
    docs = _release("staging", "--set-string", "smtp.user=")

    for component in PYTHON_WORKLOADS:
        env = _env(docs, component)
        assert env["SMTP_HOST"] == "smtp.example.org"
        assert "SMTP_USER" not in env
        assert "SMTP_PASSWORD_FILE" not in env
        mounted = _mounted_keys(docs, component)["university-application"]
        assert "smtp-password" not in mounted
    assert "smtp-password" not in _contract_keys(docs, "application-secret-keys.json")


def test_development_renders_no_mail_settings_until_a_server_is_named() -> None:
    docs = _dev_rendered()

    for component in PYTHON_WORKLOADS:
        env = _env(docs, component)
        assert not [name for name in env if name.startswith("SMTP_")]
        assert "MAIL_FROM" not in env
    assert _policies_opening(docs, 587) == set()


def test_development_filters_delivery_env_overrides_from_workload_env() -> None:
    docs = _dev_rendered(
        "--set-string",
        "smtp.host=mail.dev.internal",
        "--set-json",
        f"smtp.egressCIDRs={json.dumps([MAIL_PEER])}",
        "--set-string",
        "backend.env.SMTP_PASSWORD=inline-leak",
        "--set-string",
        "outboxWorker.env.SMTP_HOST=override.example",
    )

    backend_env = _env(docs, "backend")
    worker_env = _env(docs, "outbox-worker")
    assert "SMTP_PASSWORD" not in backend_env
    assert backend_env["SMTP_HOST"] == "mail.dev.internal"
    assert worker_env["SMTP_HOST"] == "mail.dev.internal"


def test_mail_password_is_never_a_chart_value() -> None:
    result = _render(
        *CHART_OWNED_SECRET,
        "--set-string",
        "smtp.host=smtp.example.org",
        "--set-string",
        "smtp.user=university-mailer",
        "--set-json",
        f"smtp.egressCIDRs={json.dumps([MAIL_PEER])}",
    )

    assert result.returncode != 0
    assert "applicationSecrets.existingSecret" in result.stderr


# --- object storage and Web Push ----------------------------------------------


@pytest.mark.parametrize("environment", sorted(ENVIRONMENTS))
def test_outbox_worker_stores_files_like_the_api(environment: str) -> None:
    docs = _release(environment)
    api = _env(docs, "backend")
    worker = _env(docs, "outbox-worker")

    storage = {name: value for name, value in api.items() if "STORAGE_" in name}
    assert storage["STORAGE_BACKEND"] == "s3"
    assert {n: v for n, v in worker.items() if "STORAGE_" in n} == storage
    keys = {"minio-access-key", "minio-secret-key"}
    assert keys <= _mounted_keys(docs, "outbox-worker")["university-application"]
    assert keys <= _contract_keys(docs, "outbox-worker-secret-keys.json")


@pytest.mark.parametrize("environment", sorted(ENVIRONMENTS))
@pytest.mark.parametrize("component", PYTHON_WORKLOADS)
def test_web_push_keys_reach_the_api_and_the_outbox_worker(
    environment: str, component: str
) -> None:
    docs = _release(environment, *PUSH)
    env = _env(docs, component)

    assert env["VAPID_PUBLIC_KEY"] == PUSH_PUBLIC
    assert env["VAPID_SUBJECT"] == PUSH_SUBJECT
    assert env["VAPID_PRIVATE_KEY_FILE"] == (
        "/run/secrets/university-application/vapid-private-key"
    )
    assert "VAPID_PRIVATE_KEY" not in env
    mounted = _mounted_keys(docs, component)["university-application"]
    assert "vapid-private-key" in mounted
    assert "vapid-private-key" in _contract_keys(docs, f"{component}-secret-keys.json")


def test_web_push_private_key_is_never_a_chart_value() -> None:
    result = _render(*CHART_OWNED_SECRET, *PUSH)

    assert result.returncode != 0
    assert "applicationSecrets.existingSecret" in result.stderr


@pytest.mark.parametrize("environment", sorted(ENVIRONMENTS))
def test_every_process_that_creates_notifications_knows_the_web_push_keys(
    environment: str,
) -> None:
    """The backend queues no push when the process creating it has neither key."""
    python: dict[str, set[str]] = {}
    for doc in _release(environment, *PUSH):
        if doc["kind"] not in {"Deployment", "Job", "CronJob"}:
            continue
        template = _pod_template(doc)
        pod_spec = _mapping(template["spec"])
        for container_obj in _items(pod_spec["containers"]):
            container = _mapping(container_obj)
            if "/backend@" in _text(container["image"]):
                component = _text(
                    _mapping(_metadata(template)["labels"])[
                        "app.kubernetes.io/component"
                    ]
                )
                python[component] = {
                    _text(_mapping(entry)["name"]) for entry in _items(container["env"])
                }
    # Each Python workload of the chart, so a new one has to be placed here.
    # The reminder worker only records the push request, and records none
    # without both keys: without them no reminder would ever be pushed.
    creators = {"backend", "outbox-worker", "notifications-worker"}
    one_shot = {"migration", "partition-maintenance"}  # schema and partitions only
    assert set(python) == creators | one_shot
    for component in creators:
        assert {"VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY_FILE"} <= python[component]


def test_web_push_stays_off_without_a_public_key() -> None:
    docs = _release(
        "staging",
        "--set-string",
        "webPush.publicKey=",
        "--set-string",
        "webPush.subject=",
    )

    for component in PYTHON_WORKLOADS:
        assert not [n for n in _env(docs, component) if n.startswith("VAPID_")]
    assert "vapid-private-key" not in _contract_keys(
        docs, "application-secret-keys.json"
    )


@pytest.mark.parametrize(
    "override",
    [
        "webPush.subject=",
        "webPush.subject=admin@university.example.org",
        "webPush.subject=http://university.example.org",
    ],
)
def test_release_web_push_needs_a_contact_the_application_accepts(
    override: str,
) -> None:
    with pytest.raises(subprocess.CalledProcessError) as error:
        _release("staging", *PUSH, "--set-string", override)

    assert "webPush" in error.value.stderr


@pytest.mark.parametrize("component", PYTHON_WORKLOADS)
def test_api_and_outbox_worker_reach_the_in_cluster_object_store(
    component: str,
) -> None:
    # What deploy-helm.sh renders for MINIO_ENDPOINT=minio:9000.
    docs = _release(
        "staging",
        "--set-string",
        "backend.config.storageS3EndpointURL=https://minio:9000",
        "--set-string",
        "fileProcessor.config.minioEndpoint=minio:9000",
    )
    peer = {"podSelector": {"matchLabels": {"app.kubernetes.io/name": "minio"}}}

    assert _egress_on(docs, component, STORE_PORT) == [
        {"to": [peer], "ports": _tcp(STORE_PORT)}
    ]


def test_an_external_object_store_opens_no_extra_port() -> None:
    docs = _release("staging")

    for component in PYTHON_WORKLOADS:
        assert _egress_on(docs, component, STORE_PORT) == []


@pytest.mark.parametrize(
    ("endpoint", "message"),
    [
        ("https://minio", "explicit port"),
        ("https://objects.example.org:9000", "443"),
    ],
)
def test_release_refuses_an_object_store_its_policies_cannot_reach(
    endpoint: str, message: str
) -> None:
    with pytest.raises(subprocess.CalledProcessError) as error:
        _release(
            "staging",
            "--set-string",
            f"backend.config.storageS3EndpointURL={endpoint}",
        )

    assert "storageS3EndpointURL" in error.value.stderr
    assert message in error.value.stderr


# --- the first install of a chart-owned Secret ---------------------------------


def _hook_weight(doc: dict[str, object]) -> int:
    annotations = _mapping(_metadata(doc)["annotations"])
    return int(_text(annotations["helm.sh/hook-weight"]))


def test_first_install_migration_reads_a_secret_that_already_exists() -> None:
    docs = _dev_rendered(*CHART_OWNED_SECRET)
    job = _workload(docs, "migration")
    secrets = {_text(_metadata(d)["name"]): d for d in docs if d["kind"] == "Secret"}
    mounted = _mounted_keys(docs, "migration")
    (name,) = [name for name in mounted if name in secrets]
    hook = secrets[name]
    annotations = _optional_mapping(_metadata(hook).get("annotations"))
    job_annotations = _mapping(_metadata(job)["annotations"])
    delete_policy = _text(annotations["helm.sh/hook-delete-policy"])

    assert annotations.get("helm.sh/hook") == job_annotations["helm.sh/hook"]
    assert _hook_weight(hook) < _hook_weight(job)
    assert "before-hook-creation" in delete_policy
    assert "hook-succeeded" in delete_policy
    # The Secret the workloads keep stays a release resource: a hook Secret would
    # be removed and recreated on every upgrade.
    (release_secret,) = [
        secret
        for secret in secrets.values()
        if "helm.sh/hook" not in _optional_mapping(_metadata(secret).get("annotations"))
    ]
    hook_data = _mapping(hook["data"])
    release_data = _mapping(release_secret["data"])
    assert set(hook_data) == mounted[name]
    assert all(hook_data[key] == release_data[key] for key in mounted[name])


def test_disabled_migrations_render_no_migration_hook_secret() -> None:
    docs = _dev_rendered(*CHART_OWNED_SECRET, "--set", "migrations.enabled=false")

    secret_names = [_text(_metadata(d)["name"]) for d in docs if d["kind"] == "Secret"]
    assert not [name for name in secret_names if name.endswith("-migration")]


def test_an_existing_secret_needs_no_migration_copy() -> None:
    docs = _dev_rendered()

    assert not [doc for doc in docs if doc["kind"] == "Secret"]
    assert "ci-application-secrets" in _mounted_keys(docs, "migration")


# --- ServiceAccount annotations -------------------------------------------------


@pytest.mark.parametrize("values_key", sorted(COMPONENTS))
def test_service_account_annotations_reach_the_component(values_key: str) -> None:
    role = "arn:aws:iam::000000000000:role/university-contract"
    docs = _release(
        "staging",
        "--set-string",
        f"{values_key}.serviceAccount.annotations.eks\\.amazonaws\\.com/role-arn={role}",
    )
    (account,) = [
        doc
        for doc in docs
        if doc["kind"] == "ServiceAccount"
        and _optional_mapping(_metadata(doc).get("labels")).get(
            "app.kubernetes.io/component"
        )
        == COMPONENTS[values_key]
        and _metadata(doc)["name"] == f"staging-contract-{COMPONENTS[values_key]}"
    ]

    assert _metadata(account)["annotations"] == {ROLE_ANNOTATION: role}
    assert account["automountServiceAccountToken"] is False


def test_service_account_values_accept_annotations_only() -> None:
    with pytest.raises(subprocess.CalledProcessError) as error:
        _release("staging", "--set-string", "backend.serviceAccount.name=other")

    assert "serviceAccount" in error.value.stderr


def test_every_rbac_component_allows_service_account_annotations_in_schema() -> None:
    """Keep rbac.yaml, values.schema.json and README aligned on ServiceAccounts."""
    rbac = (ROOT / "charts/university-ecosystem/templates/rbac.yaml").read_text(
        encoding="utf-8"
    )
    dict_match = re.search(
        r"\$componentValuesKeys\s*:=\s*dict\b(.*?)-?\}\}",
        rbac,
        flags=re.DOTALL,
    )
    assert dict_match is not None
    pairs = [
        (item.group(1), item.group(2))
        for item in re.finditer(r'"([^"]+)"\s+"([^"]+)"', dict_match.group(1))
    ]
    assert pairs
    values_keys = [values_key for _, values_key in pairs]
    assert "notificationsWorker" in values_keys

    schema = _mapping(
        json.loads(
            (ROOT / "charts/university-ecosystem/values.schema.json").read_text(
                encoding="utf-8"
            )
        )
    )
    properties = _mapping(schema["properties"])
    expected_ref = {"$ref": "#/definitions/componentServiceAccount"}
    missing_in_schema: list[str] = []
    for values_key in values_keys:
        component_props = _mapping(_mapping(properties[values_key])["properties"])
        if component_props.get("serviceAccount") != expected_ref:
            missing_in_schema.append(values_key)
    assert not missing_in_schema, (
        f"missing componentServiceAccount schema for: {missing_in_schema}"
    )

    readme = (ROOT / "charts/university-ecosystem/README.md").read_text(
        encoding="utf-8"
    )
    sentence_match = re.search(
        r"`<component>\.serviceAccount\.annotations`.*?\.\s",
        readme,
        flags=re.DOTALL,
    )
    assert sentence_match is not None
    named = {
        item.group(1) for item in re.finditer(r"`([^`]+)`", sentence_match.group(0))
    }
    missing_in_readme = [
        values_key for values_key in values_keys if values_key not in named
    ]
    assert not missing_in_readme, (
        f"README serviceAccount.annotations sentence omits: {missing_in_readme}"
    )


# --- the deploy script -----------------------------------------------------------


def _deploy_inputs(tmp_path: Path, **overrides: str) -> dict[str, str]:
    # HELM_VALUES_FILE of a real environment names the active MFA key, the trusted
    # proxies and the JWKS peer; the pipeline inputs carry everything else.
    release_values = _mapping(
        yaml.safe_load(
            (ROOT / "charts/university-ecosystem/values-staging.yaml").read_text(
                "utf-8"
            )
        )
    )
    backend = _mapping(release_values["backend"])
    _mapping(backend["config"])["mfaTotpActiveEncryptionKeyId"] = "totp1"
    for component, proxy in (
        ("backend", "192.0.2.13/32"),
        ("gateway", "192.0.2.11/32"),
        ("wsHub", "198.51.100.12/32"),
    ):
        component_map = _mapping(release_values[component])
        existing_config = component_map.get("config")
        config = _mapping(existing_config) if existing_config is not None else {}
        component_map["config"] = config
        config["trustedProxies"] = [proxy]
    existing_np = release_values.get("networkPolicy")
    np_map = _mapping(existing_np) if existing_np is not None else {}
    release_values["networkPolicy"] = np_map
    np_map["gatewayJWKS"] = {"egressCIDRs": ["192.0.2.0/24"]}
    values_file = tmp_path / "values-release.yaml"
    values_file.write_text(yaml.safe_dump(release_values), encoding="utf-8")
    values = {
        "HELM_VALUES_FILE": str(values_file),
        "MINIO_EGRESS_CIDRS": "192.0.2.0/24",
        "SMTP_HOST": "smtp.example.org",
        "SMTP_PORT": "465",
        "SMTP_SECURITY": "ssl",
        "SMTP_USER": "university-mailer",
        "MAIL_FROM": MAIL_SENDER,
        "SMTP_EGRESS_CIDRS": MAIL_PEER,
        "VAPID_PUBLIC_KEY": PUSH_PUBLIC,
        "VAPID_SUBJECT": PUSH_SUBJECT,
    }
    values.update(overrides)
    return _deploy_environment(**values)


def test_deploy_passes_the_mail_and_push_settings_to_the_workloads(
    tmp_path: Path,
) -> None:
    docs = _documents(_run_deploy_render(_deploy_inputs(tmp_path)))

    for component in PYTHON_WORKLOADS:
        env = _env(docs, component)
        assert env["SMTP_HOST"] == "smtp.example.org"
        assert env["SMTP_PORT"] == "465"
        assert env["SMTP_SECURITY"] == "ssl"
        assert env["SMTP_USER"] == "university-mailer"
        assert env["MAIL_FROM"] == MAIL_SENDER
        assert env["VAPID_PUBLIC_KEY"] == PUSH_PUBLIC
        assert env["VAPID_SUBJECT"] == PUSH_SUBJECT
        assert _egress_on(docs, component, 465) == [
            {"to": [{"ipBlock": {"cidr": MAIL_PEER}}], "ports": _tcp(465)}
        ]


def test_deploy_splits_and_trims_multiple_mail_egress_cidrs(tmp_path: Path) -> None:
    second_peer = "198.51.100.10/32"
    docs = _documents(
        _run_deploy_render(
            _deploy_inputs(tmp_path, SMTP_EGRESS_CIDRS=f" {MAIL_PEER} , {second_peer} ")
        )
    )

    for component in PYTHON_WORKLOADS:
        assert _egress_on(docs, component, 465) == [
            {
                "to": [
                    {"ipBlock": {"cidr": MAIL_PEER}},
                    {"ipBlock": {"cidr": second_peer}},
                ],
                "ports": _tcp(465),
            }
        ]


def test_deploy_keeps_the_chart_defaults_for_unset_optional_settings(
    tmp_path: Path,
) -> None:
    result = _run_deploy_render(
        _deploy_inputs(
            tmp_path,
            SMTP_PORT="",
            SMTP_SECURITY="",
            SMTP_USER="",
            VAPID_PUBLIC_KEY="",
            VAPID_SUBJECT="",
        )
    )
    docs = _documents(result)

    for component in PYTHON_WORKLOADS:
        env = _env(docs, component)
        assert env["SMTP_PORT"] == "587"
        assert env["SMTP_SECURITY"] == "starttls"
        assert "SMTP_USER" not in env
        assert "SMTP_PASSWORD_FILE" not in env
        assert "VAPID_PUBLIC_KEY" not in env
        assert "VAPID_PRIVATE_KEY_FILE" not in env
        assert "VAPID_SUBJECT" not in env


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        ({"SMTP_HOST": ""}, "SMTP_HOST"),
        ({"MAIL_FROM": ""}, "MAIL_FROM"),
        ({"SMTP_PORT": "587,587"}, "SMTP_PORT"),
        ({"SMTP_SECURITY": "none"}, "SMTP_SECURITY"),
    ],
)
def test_deploy_stops_on_an_unusable_mail_setting(
    tmp_path: Path, overrides: dict[str, str], message: str
) -> None:
    result = _run_deploy_render(_deploy_inputs(tmp_path, **overrides))

    assert result.returncode != 0
    assert message in result.stderr


@pytest.mark.parametrize("reserved_key", ("smtp-password", "vapid-private-key"))
def test_mfa_secret_keys_cannot_collide_with_delivery_secret_keys(
    reserved_key: str,
) -> None:
    with pytest.raises(subprocess.CalledProcessError) as error:
        _release(
            "staging",
            "--set-string",
            f"applicationSecrets.keys.mfaEmailDeliveryKEKs={reserved_key}",
        )

    assert "must not collide with fixed application Secret keys" in error.value.stderr


# --- the deployment contract ------------------------------------------------------


@pytest.mark.parametrize("enabled", (True, False))
def test_deployment_contract_asks_for_the_file_processor_secret_only_with_it(
    enabled: bool,
) -> None:
    overrides = [
        "--set",
        "deploymentContract.enabled=true",
        "--set",
        f"fileProcessor.enabled={str(enabled).lower()}",
    ]
    if not enabled:
        # Without the file processor there is no server certificate to name.
        overrides += [
            "--set-string",
            "internalGrpcMTLS.fileProcessorServer.existingSecret=",
        ]

    (contract,) = [
        doc
        for doc in _render_staging(*overrides)
        if doc["kind"] == "ConfigMap"
        and _text(_metadata(doc)["name"]).endswith("-deployment-contract")
    ]

    keys = set(_mapping(contract["data"]))
    server_keys = {key for key in keys if "-file-processor-server-" in key}
    assert len(server_keys) == (2 if enabled else 0)
    assert "internal-grpc-gateway-client-secret-name" in keys


@pytest.mark.parametrize(
    "key",
    [
        PUSH_PUBLIC[:1],
        PUSH_PUBLIC[:41],
        PUSH_PUBLIC[:86],
        PUSH_PUBLIC + "AA",
        "A" + PUSH_PUBLIC[1:],
    ],
)
def test_a_cut_or_foreign_web_push_public_key_is_refused(key: str) -> None:
    result = _render("--set-string", f"webPush.publicKey={key}")

    assert result.returncode != 0
    assert "webPush/publicKey" in result.stderr.replace(".", "/")


@pytest.mark.parametrize("key", [PUSH_PUBLIC, PUSH_PUBLIC + "="])
def test_a_whole_web_push_public_key_is_accepted(key: str) -> None:
    result = _render("--set-string", f"webPush.publicKey={key}")

    assert result.returncode == 0, result.stderr


def test_configuration_reference_lists_every_web_push_helm_workload() -> None:
    lines = (ROOT / "CONFIGURATION.md").read_text(encoding="utf-8").splitlines()
    (line,) = [
        entry for entry in lines if entry.startswith("In the Helm chart, `smtp.host`")
    ]
    smtp_clause, web_push_clause = line.split("`webPush.publicKey`", maxsplit=1)

    for name in ("SMTP_HOST", "SMTP_PORT", "SMTP_SECURITY", "SMTP_USER", "MAIL_FROM"):
        assert f"`{name}`" in smtp_clause
    assert "for the backend and the outbox worker" in smtp_clause
    assert "notifications worker" not in smtp_clause

    for name in ("VAPID_PUBLIC_KEY", "VAPID_SUBJECT"):
        assert f"`{name}`" in web_push_clause
    assert (
        "for the backend, the outbox worker and the notifications worker"
        in web_push_clause
    )


def test_deploy_guides_match_web_push_public_key_schema_padding() -> None:
    schema = _mapping(
        json.loads(
            (ROOT / "charts/university-ecosystem/values.schema.json").read_text(
                encoding="utf-8"
            )
        )
    )
    properties = _mapping(schema["properties"])
    web_push = _mapping(_mapping(properties["webPush"])["properties"])
    public_key = _mapping(web_push["publicKey"])
    assert _text(public_key["pattern"]).endswith("=?$")

    english = (ROOT / "docs/DEPLOY.en.md").read_text(encoding="utf-8")
    russian = (ROOT / "docs/DEPLOY.md").read_text(encoding="utf-8")
    assert "`B` and 86 more characters, with an optional trailing `=`" in english
    assert "`B` и ещё 86 символов, с необязательным завершающим `=`" in russian


def test_chart_readme_documents_internal_mtls_jwks_and_five_identities() -> None:
    readme = (ROOT / "charts/university-ecosystem/README.md").read_text(
        encoding="utf-8"
    )
    paragraphs = readme.split("\n\n")
    (jwks_paragraph,) = [p for p in paragraphs if "the gateway's `JWKS_ENDPOINT`" in p]
    (mtls_paragraph,) = [
        p
        for p in paragraphs
        if p.startswith("Internal backend HTTP uses SPIFFE/SPIRE mTLS")
    ]
    jwks_text = " ".join(jwks_paragraph.split())
    mtls_text = " ".join(mtls_paragraph.split())

    assert "internalHttpMTLS.enabled=true" in jwks_text
    assert "production" in jwks_text
    assert "staging" in jwks_text
    assert re.search(r"mandatory|required", jwks_text, flags=re.IGNORECASE)
    assert re.search(r"optional|opt-in", jwks_text, flags=re.IGNORECASE)
    assert re.search(r"https://\S*/\.well-known/jwks\.json", jwks_text)
    assert "SPIFFE mTLS" in jwks_text
    assert re.search(
        r"/\.well-known`?\s+(?:is\s+)?rout(?:es|ed)\s+through\s+the\s+gateway"
        r"|rout(?:es|ed)\s+`?/\.well-known`?\s+through\s+the\s+gateway",
        jwks_text,
        flags=re.IGNORECASE,
    )
    assert re.search(
        r"external\s+TCP/443.*?(?:not\s+used|not\s+opened|not\s+required|not\s+permitted|omitted)"
        r"|no\s+external\s+TCP/443",
        jwks_text,
        flags=re.IGNORECASE,
    )

    assert "the four canonical workload SPIFFE IDs" not in mtls_text
    assert "five canonical workload SPIFFE IDs" in mtls_text
    assert "ssr-proxy" in mtls_text
