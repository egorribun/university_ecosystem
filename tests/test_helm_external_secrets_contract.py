"""Contract tests linking Helm staging Secret references to ExternalSecrets."""

from __future__ import annotations

import asyncio
import re
import shutil
import sys
from pathlib import Path
from typing import Any

import pytest
import yaml

from tests.test_helm_staging_contract import (
    _render_revocation_store,
    _render_staging,
)

ROOT = Path(__file__).resolve().parents[1]
EXTERNAL_SECRETS_DIR = ROOT / "k8s" / "external-secrets"
EXPECTED_API_VERSION = "external-secrets.io/v1"
EXPECTED_STORE_REF = {"name": "vault-store", "kind": "ClusterSecretStore"}
EXPECTED_NAMESPACE = "university-ecosystem"
EXPECTED_STAGING_TARGET_NAMES = frozenset(
    {
        "university-application",
        "university-connections",
        "redis-credentials",
        "revocation-redis-credentials",
        "university-nats-config",
        "university-internal-grpc-gateway-client",
        "university-internal-grpc-file-processor-server",
        "university-temporal-server",
        "university-temporal-admin",
    }
)
# The in-chart Temporal server is off by default; its Secrets count when it is on.
TEMPORAL_SERVER_ARGS = (
    "--set",
    "temporal.server.enabled=true",
    "--set",
    "temporal.server.existingSecret=university-temporal-server",
    "--set",
    "temporal.server.namespaceInit.adminProfileSecret=university-temporal-admin",
    "--set",
    "temporal.server.database.host=postgres.staging.internal",
    "--set",
    "temporal.server.database.egressCIDRs[0]=198.51.100.0/24",
    "--set",
    "temporal.server.jwks.url=https://university.staging.example.org/.well-known/jwks.json",
    "--set",
    "temporal.server.jwks.egressCIDRs[0]=192.0.2.0/24",
    "--set-string",
    "fileProcessor.config.temporalHost=temporal:7233",
)


def _record_target_key(target: dict[str, set[str]], name: object, key: object) -> None:
    if isinstance(name, str) and name and isinstance(key, str) and key:
        target.setdefault(name, set()).add(key)


def _pod_spec_for_document(doc: dict[str, Any]) -> dict[str, Any] | None:
    kind = doc.get("kind")
    spec = doc.get("spec")
    if not isinstance(spec, dict):
        return None
    if kind in {"Deployment", "StatefulSet", "Job"}:
        template = spec.get("template")
        pod_spec = template.get("spec") if isinstance(template, dict) else None
        return pod_spec if isinstance(pod_spec, dict) else None
    if kind == "CronJob":
        job_template = spec.get("jobTemplate")
        job_spec = job_template.get("spec") if isinstance(job_template, dict) else None
        template = job_spec.get("template") if isinstance(job_spec, dict) else None
        pod_spec = template.get("spec") if isinstance(template, dict) else None
        return pod_spec if isinstance(pod_spec, dict) else None
    return None


def _extract_chart_secret_keys(
    documents: list[dict[str, Any]],
) -> dict[str, set[str]]:
    refs: dict[str, set[str]] = {}
    for doc in documents:
        pod_spec = _pod_spec_for_document(doc)
        if pod_spec is None:
            continue
        for volume in pod_spec.get("volumes") or ():
            if not isinstance(volume, dict):
                continue
            secret_volume = volume.get("secret")
            if isinstance(secret_volume, dict):
                secret_name = secret_volume.get("secretName")
                for item in secret_volume.get("items") or ():
                    if isinstance(item, dict):
                        _record_target_key(refs, secret_name, item.get("key"))
            projected = volume.get("projected")
            if isinstance(projected, dict):
                for source in projected.get("sources") or ():
                    if not isinstance(source, dict):
                        continue
                    projected_secret = source.get("secret")
                    if isinstance(projected_secret, dict):
                        secret_name = projected_secret.get("name")
                        for item in projected_secret.get("items") or ():
                            if isinstance(item, dict):
                                _record_target_key(refs, secret_name, item.get("key"))
        for container_group in ("initContainers", "containers"):
            for container in pod_spec.get(container_group) or ():
                if not isinstance(container, dict):
                    continue
                for env_entry in container.get("env") or ():
                    if not isinstance(env_entry, dict):
                        continue
                    value_from = env_entry.get("valueFrom")
                    if not isinstance(value_from, dict):
                        continue
                    key_ref = value_from.get("secretKeyRef")
                    if isinstance(key_ref, dict):
                        _record_target_key(
                            refs, key_ref.get("name"), key_ref.get("key")
                        )
    return refs


def _load_external_secrets(directory: Path) -> dict[str, dict[str, Any]]:
    """Return the ExternalSecret documents by the name of the Secret they fill."""

    if not directory.is_dir():
        message = f"ExternalSecrets directory does not exist: {directory}"
        raise AssertionError(message)

    found: dict[str, dict[str, Any]] = {}
    for path in sorted(directory.rglob("*.yaml")):
        for raw_doc in yaml.safe_load_all(path.read_text(encoding="utf-8")):
            if not isinstance(raw_doc, dict) or raw_doc.get("kind") != "ExternalSecret":
                continue
            target_name = raw_doc["spec"]["target"]["name"]
            if target_name in found:
                message = f"Duplicate ExternalSecret target name: {target_name}"
                raise AssertionError(message)
            found[target_name] = raw_doc

    if not found:
        message = f"No ExternalSecret documents found in {directory}"
        raise AssertionError(message)
    return found


def _documented_keys(readme: str) -> dict[str, tuple[str, set[str]]]:
    """Read the one list of key names: a heading per Secret, a bullet per key."""

    documented: dict[str, tuple[str, set[str]]] = {}
    name = None
    for line in readme.splitlines():
        heading = re.fullmatch(r"### `([^`]+)` from `([^`]+)`", line)
        if heading:
            name = heading[1]
            assert name not in documented, f"{name} is listed twice"
            documented[name] = (heading[2], set())
        elif line.startswith("#"):
            name = None
        elif name is not None and line.startswith("- "):
            entry = line.removeprefix("- ")
            assert entry not in documented[name][1], f"{name}: {entry} listed twice"
            documented[name][1].add(entry)
    return documented


def _assert_external_secret_parity(
    expected: dict[str, set[str]], actual: dict[str, set[str]]
) -> None:
    problems: list[str] = []
    missing_names = sorted(set(expected) - set(actual))
    extra_names = sorted(set(actual) - set(expected))
    if missing_names:
        problems.append(f"Missing ExternalSecrets: {missing_names}")
    if extra_names:
        problems.append(f"Extra ExternalSecrets: {extra_names}")
    for name in sorted(set(expected) & set(actual)):
        missing_keys = sorted(expected[name] - actual[name])
        extra_keys = sorted(actual[name] - expected[name])
        if missing_keys:
            problems.append(f"{name}: missing keys {missing_keys}")
        if extra_keys:
            problems.append(f"{name}: extra keys {extra_keys}")
    if problems:
        message = "ExternalSecret parity mismatch:\n" + "\n".join(problems)
        raise AssertionError(message)


def _assert_valid_external_secret_document(doc: dict[str, Any]) -> None:
    metadata = doc.get("metadata")
    assert isinstance(metadata, dict)
    name = metadata.get("name")
    assert isinstance(name, str) and name
    assert doc.get("apiVersion") == EXPECTED_API_VERSION
    assert doc.get("kind") == "ExternalSecret"
    assert metadata.get("namespace") == EXPECTED_NAMESPACE
    assert "data" not in doc
    assert "stringData" not in doc

    spec = doc["spec"]
    # One whole Vault path per Secret, so the manifests name no individual key.
    assert "data" not in spec
    (source,) = spec["dataFrom"]
    assert set(source) == {"extract"}
    assert set(source["extract"]) == {"key"}
    assert source["extract"]["key"].startswith("university/")
    assert "stringData" not in spec
    assert spec.get("refreshInterval") == "1m"
    assert spec.get("secretStoreRef") == EXPECTED_STORE_REF

    target = spec["target"]
    assert target.get("creationPolicy") == "Owner"
    assert target.get("deletionPolicy") == "Retain"
    assert target.get("name") == name
    if "template" in target:
        template = target["template"]
        assert isinstance(template, dict)
        assert "data" not in template
        assert "stringData" not in template


async def _run_kustomize_async(kubectl: str, directory: Path) -> str:
    proc = await asyncio.create_subprocess_exec(
        kubectl,
        "kustomize",
        str(directory),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=60)
    except TimeoutError:
        proc.kill()
        await proc.wait()
        raise
    if proc.returncode != 0:
        detail = stderr.decode("utf-8", errors="replace").strip()
        message = f"kubectl kustomize failed with exit code {proc.returncode}: {detail}"
        raise AssertionError(message)
    return stdout.decode("utf-8")


def _run_kustomize(directory: Path) -> str:
    kubectl = shutil.which("kubectl")
    assert kubectl is not None, "kubectl must be installed to validate kustomization"
    if sys.platform == "win32":
        return asyncio.run(
            _run_kustomize_async(kubectl, directory),
            loop_factory=asyncio.ProactorEventLoop,
        )
    return asyncio.run(_run_kustomize_async(kubectl, directory))


def test_external_secrets_parity_comparator_catches_missing_and_extra_keys() -> None:
    expected = {
        "item-a": {"ENTRY_ONE", "ENTRY_TWO"},
        "item-b": {"ENTRY_THREE"},
    }
    identical = {
        "item-a": {"ENTRY_ONE", "ENTRY_TWO"},
        "item-b": {"ENTRY_THREE"},
    }
    _assert_external_secret_parity(expected, identical)

    missing_name = {"item-a": {"ENTRY_ONE", "ENTRY_TWO"}}
    with pytest.raises(AssertionError, match=r"Missing ExternalSecrets: \['item-b'\]"):
        _assert_external_secret_parity(expected, missing_name)

    extra_name = {
        "item-a": {"ENTRY_ONE", "ENTRY_TWO"},
        "item-b": {"ENTRY_THREE"},
        "item-c": {"ENTRY_FOUR"},
    }
    with pytest.raises(AssertionError, match=r"Extra ExternalSecrets: \['item-c'\]"):
        _assert_external_secret_parity(expected, extra_name)

    missing_key = {
        "item-a": {"ENTRY_ONE"},
        "item-b": {"ENTRY_THREE"},
    }
    with pytest.raises(AssertionError, match=r"item-a: missing keys \['ENTRY_TWO'\]"):
        _assert_external_secret_parity(expected, missing_key)

    extra_key = {
        "item-a": {"ENTRY_ONE", "ENTRY_TWO", "ENTRY_EXTRA"},
        "item-b": {"ENTRY_THREE"},
    }
    with pytest.raises(AssertionError, match=r"item-a: extra keys \['ENTRY_EXTRA'\]"):
        _assert_external_secret_parity(expected, extra_key)


def test_external_secrets_cover_every_staging_chart_secret_and_key() -> None:
    app_docs = _render_staging(
        "--set", "deploymentContract.enabled=true", *TEMPORAL_SERVER_ARGS
    )
    store_docs = _render_revocation_store()
    expected = _extract_chart_secret_keys([*app_docs, *store_docs])
    assert EXPECTED_STAGING_TARGET_NAMES.issubset(expected)

    manifests = _load_external_secrets(EXTERNAL_SECRETS_DIR)
    documented = _documented_keys(
        (EXTERNAL_SECRETS_DIR / "README.md").read_text(encoding="utf-8")
    )
    _assert_external_secret_parity(
        expected, {name: keys for name, (_, keys) in documented.items()}
    )
    assert set(manifests) == set(documented)

    paths = []
    for name, doc in manifests.items():
        _assert_valid_external_secret_document(doc)
        path = doc["spec"]["dataFrom"][0]["extract"]["key"]
        assert documented[name][0] == path, name
        paths.append(path)
    assert len(paths) == len(set(paths))


def test_external_secrets_kustomization_renders_cleanly() -> None:
    kustomization = EXTERNAL_SECRETS_DIR / "kustomization.yaml"
    readme = EXTERNAL_SECRETS_DIR / "README.md"
    assert kustomization.is_file(), f"Missing {kustomization}"
    assert readme.is_file(), f"Missing {readme}"

    readme_text = readme.read_text(encoding="utf-8")
    assert "keda-postgresql-url" in readme_text
    assert "backup-database-url" in readme_text

    base = _run_kustomize(EXTERNAL_SECRETS_DIR)
    temporal = _run_kustomize(EXTERNAL_SECRETS_DIR / "temporal")
    # The default set must not ask for paths of a server that is off.
    assert "university-temporal" not in base
    rendered_docs = [
        doc
        for rendered in (base, temporal)
        for doc in yaml.safe_load_all(rendered)
        if isinstance(doc, dict)
    ]
    external_secrets = [
        doc for doc in rendered_docs if doc.get("kind") == "ExternalSecret"
    ]
    target_names: list[str] = []
    for doc in external_secrets:
        assert doc.get("apiVersion") == EXPECTED_API_VERSION
        metadata = doc.get("metadata")
        assert isinstance(metadata, dict)
        assert metadata.get("namespace") == EXPECTED_NAMESPACE
        spec = doc.get("spec")
        assert isinstance(spec, dict)
        target = spec.get("target")
        assert isinstance(target, dict)
        target_name = target.get("name")
        assert isinstance(target_name, str) and target_name
        target_names.append(target_name)

    assert len(target_names) == len(set(target_names))
    assert EXPECTED_STAGING_TARGET_NAMES.issubset(target_names)


def test_vault_cluster_secret_store_uses_external_secrets_v1() -> None:
    store = yaml.safe_load(
        (ROOT / "k8s" / "backend" / "secret-store.yaml").read_text(encoding="utf-8")
    )

    assert store["kind"] == "ClusterSecretStore"
    assert store["apiVersion"] == EXPECTED_API_VERSION
