"""The raw k8s/backend manifests give the API everything it needs to start."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import yaml
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

from tests.test_production_compose_deployment import (
    _run_boot_probe,
    _synthetic_secret_files,
)

ROOT = Path(__file__).resolve().parents[1]
BACKEND = ROOT / "k8s" / "backend"
# The Vault path read with dataFrom and the properties its operator stores there.
RUNTIME_PATH = "university/backend-runtime"
# Each active key id names a key of the set stored next to it.
ACTIVE_KEY_IDS = {
    "MFA_TOTP_ACTIVE_ENCRYPTION_KEY_ID": "totp1",
    "MFA_EMAIL_OTP_ACTIVE_HMAC_KEY_ID": "otp1",
    "MFA_EMAIL_DELIVERY_ACTIVE_KEK_ID": "kek1",
    "MFA_TRUSTED_DEVICE_ACTIVE_HMAC_KEY_ID": "trusted1",
}
RUNTIME_PROPERTIES = (
    "RATE_LIMIT_STORAGE_URI",
    "ELASTICSEARCH_PASSWORD",
    "SPICEDB_PRESHARED_KEY",
    "SMTP_USER",
    "SMTP_PASSWORD",
    "MFA_TOTP_ENCRYPTION_KEYS",
    "MFA_EMAIL_OTP_HMAC_KEYS",
    "MFA_EMAIL_DELIVERY_KEKS",
    "MFA_TRUSTED_DEVICE_HMAC_KEYS",
    *ACTIVE_KEY_IDS,
)


def _document(name: str, kind: str) -> dict[str, Any]:
    documents = yaml.safe_load_all((BACKEND / name).read_text(encoding="utf-8"))
    return next(item for item in documents if item["kind"] == kind)


def _private_key_file(tmp_path: Path) -> str:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    path = tmp_path / "jwt-rsa-private-key.pem"
    path.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    return str(path)


def _secret_values(tmp_path: Path) -> dict[str, str]:
    """Throwaway values under the names the backend-secrets Secret would hold."""
    spec = _document("external-secret.yaml", "ExternalSecret")["spec"]
    keys = [item["secretKey"] for item in spec["data"]]
    if {"extract": {"key": RUNTIME_PATH}} in spec.get("dataFrom", []):
        keys.extend(RUNTIME_PROPERTIES)
    directory = tmp_path / "values"
    directory.mkdir()
    files = _synthetic_secret_files(directory)
    for name, value in {"SMTP_USER": "university-mailer", **ACTIVE_KEY_IDS}.items():
        files[name.lower()] = directory / name.lower()
        files[name.lower()].write_text(value, encoding="utf-8")
    # envFrom skips keys that are not variable names (the RSA key is a volume).
    return {
        key: files[key.lower()].read_text(encoding="utf-8")
        for key in keys
        if key.isidentifier() and key.lower() in files
    }


def _pod_environment(tmp_path: Path) -> dict[str, str]:
    container = _document("deployment.yaml", "Deployment")["spec"]["template"]["spec"][
        "containers"
    ][0]
    secrets = _secret_values(tmp_path)
    environment = dict(secrets)
    environment.update(_document("configmap.yaml", "ConfigMap")["data"])
    for item in container["env"]:
        if "value" in item:
            environment[item["name"]] = item["value"]
        else:
            reference = item["valueFrom"]["secretKeyRef"]["key"]
            environment[item["name"]] = secrets[reference]
    # What the operator fills in before applying, and the mounted key.
    environment["MVP_TENANT_ID"] = "5b1f0c6e-3d84-4a27-9c52-7e0a41d6b3f8"
    environment["JWT_PRIVATE_KEY_PATH"] = _private_key_file(tmp_path)
    environment["ENV_FILE_PATH"] = ""
    return environment


def test_backend_builds_production_settings_from_the_raw_manifests(
    tmp_path: Path,
) -> None:
    environment = {
        key: os.environ[key]
        for key in ("PATH", "SYSTEMROOT", "TEMP", "TMP", "HOME", "USERPROFILE")
        if key in os.environ
    }
    environment.update(_pod_environment(tmp_path))

    result = _run_boot_probe(tmp_path, environment, ("app.core.config",))

    assert result.returncode == 0, result.stderr[-3000:]
    assert "settings-ok" in result.stdout
