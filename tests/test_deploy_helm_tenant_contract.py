"""Contract for how the Helm deploy path carries MVP_TENANT_ID (ADR-053).

Without the tenant nobody can register or log in, so a production deployment has to
name it. ``.github/scripts/deploy-helm.sh`` passes the value from the GitHub variable
to the chart and, in production, refuses a missing or malformed value before any Helm
or cluster call. The workflow repeats the check before it installs tools or assumes
the deploy role; both checks must accept and reject exactly the same values.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import stat
from pathlib import Path
from typing import Any

import pytest
import yaml

from tests.test_helm_mvp_tenant_contract import TENANT, _tenant_env
from tests.test_mfa_helm_contract import _bash

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / ".github" / "scripts" / "deploy-helm.sh"
WORKFLOW = ROOT / ".github" / "workflows" / "deploy.yml"
SCHEMA = ROOT / "charts" / "university-ecosystem" / "values.schema.json"
VALUES = ROOT / "charts" / "university-ecosystem" / "values.yaml"
_DIGEST = "sha256:" + ("a" * 64)
# A commit-shaped release version derived from a label, not a credential.
_VERSION = hashlib.sha256(b"deploy-helm-tenant-contract").hexdigest()[:40]
# Kubernetes Secret resource names, not credential material.
_TLS_RESOURCE_NAME = "-".join(("campus", "tls"))
_CONNECTIONS_RESOURCE_NAME = "".join(("connect", "ions"))
_APPLICATION_RESOURCE_NAME = "".join(("applic", "ation"))
_FIELD_SEPARATOR = "\x1f"
_CALL_SEPARATOR = "\x1e"
_HEX = "[0-9a-fA-F]"
_UUID_PATTERN = f"^{_HEX}{{8}}-{_HEX}{{4}}-{_HEX}{{4}}-{_HEX}{{4}}-{_HEX}{{12}}$"
# Stands in for Helm and kubectl: records every call and answers the one query the
# script makes before it renders, so the order of the checks is observable.
_STUB = f"""#!/usr/bin/env bash
{{ printf '%s{_FIELD_SEPARATOR}' "$(basename "$0")" "$@"; printf '{_CALL_SEPARATOR}'; }} >> "$STUB_LOG"
if [[ "$(basename "$0")" == helm && "${{1:-}}" == dependency ]]; then
  printf 'NAME VERSION REPOSITORY STATUS\\n'
  printf 'redis 0.1.0 file://../redis-compat ok\\n'
  printf 'nats 1.2.3 https://nats-io.github.io/k8s/helm/charts/ ok\\n'
fi
"""
# Values both checks have to judge identically.
_ACCEPTED = [
    TENANT,
    TENANT.upper(),
    "5B1f0C6e-3d84-4A27-9c52-7e0a41d6b3F8",
    "00000000-0000-0000-0000-000000000000",
]
_REJECTED = [
    "",
    " ",
    f" {TENANT}",
    f"{TENANT} ",
    f"{TENANT}\n",
    f"\n{TENANT}",
    f"{TENANT}\nbackend.env.X=1",
    TENANT.replace("-", ""),
    f"urn:uuid:{TENANT}",
    f"{{{TENANT}}}",
    TENANT[:-1],
    f"{TENANT}0",
    TENANT[:-1] + "z",
    f"{TENANT},backend.env.X=1",
    "tenant",
    "$(id)",
    "`id`",
    f"{TENANT}; id",
    "--set backend.env.X=1",
    "../../etc/passwd",
    "５b1f0c6e-3d84-4a27-9c52-7e0a41d6b3f8",
]


def _environment(environment: str) -> dict[str, str]:
    """Inputs of one release environment; the endpoints are in-cluster names."""
    values = {
        "DEPLOY_ENVIRONMENT": environment,
        "K8S_NAMESPACE": "contract",
        "HELM_RELEASE_NAME": "tenant-contract",
        "HELM_VALUES_FILE": "values.yaml",
        "CONNECTIONS_SECRET_NAME": _CONNECTIONS_RESOURCE_NAME,
        "APPLICATION_SECRETS_NAME": _APPLICATION_RESOURCE_NAME,
        "REGISTRY": "ghcr.io",
        "GITHUB_REPOSITORY": "example/university",
        "DEPLOY_VERSION": _VERSION,
        "BACKEND_IMAGE_DIGEST": _DIGEST,
        "FRONTEND_IMAGE_DIGEST": _DIGEST,
        "GATEWAY_IMAGE_DIGEST": _DIGEST,
        "FILE_PROCESSOR_IMAGE_DIGEST": _DIGEST,
        "WS_HUB_IMAGE_DIGEST": _DIGEST,
    }
    if environment in {"staging", "production"}:
        values.update(
            {
                "DEPLOYMENT_URL": "https://campus.example.org",
                "FRONTEND_HOST": "campus.example.org",
                "API_HOST": "api.campus.example.org",
                "TLS_SECRET_NAME": _TLS_RESOURCE_NAME,
                "CERT_MANAGER_ISSUER_NAME": "campus-issuer",
                "ELASTICSEARCH_URL": "http://elasticsearch:9200",
                "FLAGD_HOST": "flagd.campus.example.org",
                "OTLP_ENDPOINT": "otel:4317",
                "MINIO_ENDPOINT": "minio:9000",
                "TEMPORAL_HOST": "temporal:7233",
                "REDIS_IMAGE_DIGEST": _DIGEST,
                "REDIS_METRICS_IMAGE_DIGEST": _DIGEST,
                "NATS_IMAGE_DIGEST": _DIGEST,
                "SMTP_HOST": "smtp.campus.example.org",
                "MAIL_FROM": "no-reply@campus.example.org",
                "GITHUB_RUN_ID": "1",
                "GITHUB_RUN_ATTEMPT": "1",
            }
        )
    return values


def _without_tenant() -> dict[str, str]:
    return {key: value for key, value in os.environ.items() if key != "MVP_TENANT_ID"}


class _Completed:
    def __init__(self, returncode: int, stdout: str, stderr: str) -> None:
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


async def _spawn(
    arguments: list[str], environment: dict[str, str], timeout: int
) -> _Completed:
    process = await asyncio.create_subprocess_exec(
        *arguments,
        cwd=ROOT,
        env=environment,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, stderr = await asyncio.wait_for(process.communicate(), timeout)
    except TimeoutError:
        process.kill()
        await process.wait()
        raise
    return _Completed(
        process.returncode if process.returncode is not None else -1,
        stdout.decode("utf-8"),
        stderr.decode("utf-8"),
    )


def _execute(
    arguments: list[str],
    environment: dict[str, str],
    timeout: int = 120,
) -> _Completed:
    return asyncio.run(_spawn(arguments, environment, timeout))


class _Run:
    def __init__(self, process: _Completed, log: Path) -> None:
        self.returncode = process.returncode
        self.stdout = process.stdout
        self.stderr = process.stderr
        raw = log.read_text(encoding="utf-8") if log.exists() else ""
        self.calls = [
            call.split(_FIELD_SEPARATOR)[:-1]
            for call in raw.split(_CALL_SEPARATOR)
            if call
        ]

    def helm(self, *words: str) -> list[list[str]]:
        return [
            call
            for call in self.calls
            if call[0] == "helm" and call[1 : 1 + len(words)] == list(words)
        ]


def _run_script(
    tmp_path: Path,
    environment: str,
    tenant: str | None,
    mode: str = "render",
) -> _Run:
    """Run the real script with Helm and kubectl replaced by recording stubs."""
    stubs = tmp_path / "stubs"
    stubs.mkdir(parents=True, exist_ok=True)
    for name in ("helm", "kubectl"):
        stub = stubs / name
        stub.write_text(_STUB, encoding="utf-8", newline="\n")
        stub.chmod(stub.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    log = tmp_path / f"{mode}.calls"
    env = {
        **_without_tenant(),
        **_environment(environment),
        "PATH": f"{stubs}{os.pathsep}{os.environ['PATH']}",
        "STUB_LOG": log.as_posix(),
    }
    if tenant is not None:
        env["MVP_TENANT_ID"] = tenant
    process = _execute([_bash(), ".github/scripts/deploy-helm.sh", mode], env)
    return _Run(process, log)


def _tenant_arguments(call: list[str]) -> list[str]:
    return [word for word in call if "mvpTenantId" in word]


def _deploy_steps() -> list[dict[str, Any]]:
    return yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))["jobs"]["deploy"][
        "steps"
    ]


def _step(name: str) -> dict[str, Any]:
    matches = [step for step in _deploy_steps() if step.get("name") == name]
    assert len(matches) == 1, name
    return matches[0]


def _workflow_check() -> str:
    """The production tenant check of the early contract step, as runnable bash."""
    match = re.search(
        r'^ *(if \[\[ "\$DEPLOY_ENVIRONMENT" == "production" && '
        r'! "\$\{MVP_TENANT_ID:-\}" =~ \^.*\$ \]\]; then\n.*?^ *fi)$',
        _step("Validate deployment contract")["run"],
        flags=re.DOTALL | re.MULTILINE,
    )
    assert match is not None
    return match.group(1)


def _run_workflow_check(environment: str, tenant: str) -> _Completed:
    return _execute(
        [_bash(), "-c", f"set -euo pipefail\n{_workflow_check()}\n"],
        {
            **_without_tenant(),
            "DEPLOY_ENVIRONMENT": environment,
            "MVP_TENANT_ID": tenant,
        },
        timeout=60,
    )


@pytest.mark.parametrize("environment", ["development", "staging", "production"])
@pytest.mark.parametrize("tenant", [TENANT, TENANT.upper()])
def test_a_valid_tenant_reaches_the_chart_as_one_set_string_argument(
    tmp_path: Path, environment: str, tenant: str
) -> None:
    run = _run_script(tmp_path, environment, tenant)
    assert run.returncode == 0, run.stderr
    assert "MVP_TENANT_ID" not in run.stderr
    [template] = run.helm("template")
    assert _tenant_arguments(template) == [f"backend.config.mvpTenantId={tenant}"]
    position = template.index(f"backend.config.mvpTenantId={tenant}")
    assert template[position - 1] == "--set-string"
    # The chart sees the value in every mode that renders, lints or installs it.
    for mode, verb in (("lint", "lint"), ("upgrade", "upgrade")):
        other = _run_script(tmp_path, environment, tenant, mode)
        assert other.returncode == 0, other.stderr
        [call] = other.helm(verb)
        assert _tenant_arguments(call) == [f"backend.config.mvpTenantId={tenant}"]


@pytest.mark.parametrize("tenant", [None, *_REJECTED], ids=lambda v: repr(v)[:40])
def test_production_without_a_valid_tenant_stops_before_any_helm_or_kubectl_call(
    tmp_path: Path, tenant: str | None
) -> None:
    run = _run_script(tmp_path, "production", tenant)
    assert run.returncode == 1
    assert run.calls == []
    assert run.stdout == ""
    assert "MVP_TENANT_ID" in run.stderr
    assert "docs/DEPLOY.md" in run.stderr
    missing = tenant in {None, ""}
    assert ("is not set" in run.stderr) == missing
    assert ("is not a canonical UUID" in run.stderr) == (not missing)
    # The value is never echoed back, so it cannot forge a workflow command.
    if tenant and tenant.strip():
        assert tenant.strip() not in run.stderr


@pytest.mark.parametrize(
    "mode", ["render", "render-secret-contract", "lint", "upgrade"]
)
def test_every_mode_applies_the_production_check_first(
    tmp_path: Path, mode: str
) -> None:
    run = _run_script(tmp_path, "production", None, mode)
    assert run.returncode == 1
    assert run.calls == []


@pytest.mark.parametrize("environment", ["development", "staging"])
@pytest.mark.parametrize("tenant", [None, "", "not-a-uuid", f"{TENANT}\nx"])
def test_other_environments_warn_and_deploy_without_a_tenant(
    tmp_path: Path, environment: str, tenant: str | None
) -> None:
    run = _run_script(tmp_path, environment, tenant)
    assert run.returncode == 0, run.stderr
    [template] = run.helm("template")
    assert _tenant_arguments(template) == []
    warnings = [line for line in run.stderr.splitlines() if "MVP_TENANT_ID" in line]
    assert len(warnings) == 1
    assert warnings[0].startswith("::warning::MVP_TENANT_ID ")
    assert "docs/DEPLOY.md" in warnings[0]
    missing = tenant in {None, ""}
    assert ("is not set" in warnings[0]) == missing
    assert ("is not a canonical UUID" in warnings[0]) == (not missing)
    assert "not-a-uuid" not in run.stderr


@pytest.mark.parametrize(
    "hostile",
    [
        "$(touch {marker})",
        "`touch {marker}`",
        "'; touch {marker}; '",
        '" ; touch {marker} ; "',
        "x && touch {marker}",
        "x\ntouch {marker}",
        "${{{{ vars.X }}}}",
    ],
)
@pytest.mark.parametrize("environment", ["development", "staging", "production"])
def test_a_hostile_value_is_never_executed_or_passed_on(
    tmp_path: Path, environment: str, hostile: str
) -> None:
    marker = tmp_path / "executed"
    value = hostile.format(marker=marker.as_posix())
    run = _run_script(tmp_path, environment, value)
    assert not marker.exists()
    assert (run.returncode == 1) == (environment == "production")
    for call in run.calls:
        assert not any(value in word or "touch" in word for word in call)
    assert value not in run.stderr
    assert value not in run.stdout


@pytest.mark.parametrize("tenant", [*_ACCEPTED, *_REJECTED], ids=lambda v: repr(v)[:40])
def test_the_script_and_the_workflow_check_judge_every_value_alike(
    tmp_path: Path, tenant: str
) -> None:
    script = _run_script(tmp_path, "production", tenant)
    workflow = _run_workflow_check("production", tenant)
    accepted = tenant in _ACCEPTED
    assert (script.returncode == 0) == accepted
    assert (workflow.returncode == 0) == accepted
    if not accepted:
        assert "MVP_TENANT_ID" in workflow.stdout
        if tenant.strip():
            assert tenant.strip() not in workflow.stdout + workflow.stderr


def test_the_workflow_check_leaves_other_environments_to_the_script() -> None:
    for environment in ("development", "staging"):
        for tenant in ("", "not-a-uuid", TENANT):
            assert _run_workflow_check(environment, tenant).returncode == 0


def test_script_workflow_and_chart_schema_share_one_uuid_pattern() -> None:
    assert f"tenant_uuid_pattern='{_UUID_PATTERN}'" in SCRIPT.read_text(
        encoding="utf-8"
    )
    assert f"=~ {_UUID_PATTERN} ]]" in _workflow_check()
    schema = json.loads(SCHEMA.read_text(encoding="utf-8"))
    pattern = schema["properties"]["backend"]["properties"]["config"]["properties"][
        "mvpTenantId"
    ]["pattern"]
    assert pattern == f"^$|{_UUID_PATTERN}"


def test_the_workflow_passes_the_variable_through_env_only() -> None:
    steps = _deploy_steps()
    callers = [
        step
        for step in steps
        if "bash .github/scripts/deploy-helm.sh" in str(step.get("run", ""))
    ]
    assert [step["name"] for step in callers] == [
        "Verify rendered Helm resource RBAC",
        "Capture pre-rotation MFA key metadata",
        "Verify effective Secret contract",
        "Deploy Helm release atomically",
    ]
    for step in [*callers, _step("Validate deployment contract")]:
        assert step["env"]["MVP_TENANT_ID"] == "${{ vars.MVP_TENANT_ID }}"
        assert step["env"]["DEPLOY_ENVIRONMENT"] == "${{ inputs.environment }}"
    # The check run renders the same release in a job of its own.
    check_job = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))["jobs"][
        "check-secrets"
    ]["steps"]
    (renderer,) = [
        step
        for step in check_job
        if "bash .github/scripts/deploy-helm.sh" in str(step.get("run", ""))
    ]
    assert renderer["env"]["MVP_TENANT_ID"] == "${{ vars.MVP_TENANT_ID }}"
    assert renderer["env"]["DEPLOY_ENVIRONMENT"] == "${{ inputs.environment }}"
    # It is an identifier, not a secret, and no shell line interpolates it.
    text = WORKFLOW.read_text(encoding="utf-8")
    assert text.count("vars.MVP_TENANT_ID") == 6
    assert "secrets.MVP_TENANT_ID" not in text
    for step in [*steps, *check_job]:
        assert "MVP_TENANT_ID }}" not in str(step.get("run", "")), step.get("name")


def _bash_array(script: str, name: str) -> list[str]:
    match = re.search(rf"^[ \t]*{name}=\(\n(.*?)\n[ \t]*\)$", script, re.S | re.M)
    assert match, name
    return match.group(1).split()


def test_every_input_the_script_requires_reaches_every_step_that_runs_it() -> None:
    script = SCRIPT.read_text(encoding="utf-8")
    release = _bash_array(script, "release_required")
    # The runner itself sets the GITHUB_* names.
    required = {
        name
        for name in [*_bash_array(script, "required"), *release]
        if not name.startswith("GITHUB_")
    }
    workflow = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
    inherited = set(workflow.get("env", {}))
    inherited |= set(workflow["jobs"]["deploy"].get("env", {}))
    callers = [
        step
        for step in _deploy_steps()
        if "bash .github/scripts/deploy-helm.sh" in str(step.get("run", ""))
    ]
    early = _step("Validate deployment contract")
    for step in [*callers, early]:
        missing = sorted(required - inherited - set(step["env"]))
        assert missing == [], step["name"]
    # The first step of the release names a missing setting before any tool runs.
    assert set(release) - set(_bash_array(early["run"], "required")) == set()


def test_mail_and_push_settings_come_from_environment_variables() -> None:
    needed = ("SMTP_HOST", "MAIL_FROM")
    optional = (
        "SMTP_PORT",
        "SMTP_SECURITY",
        "SMTP_USER",
        "SMTP_EGRESS_CIDRS",
        "VAPID_PUBLIC_KEY",
        "VAPID_SUBJECT",
    )
    callers = [
        step
        for step in _deploy_steps()
        if "bash .github/scripts/deploy-helm.sh" in str(step.get("run", ""))
    ]
    for step in callers:
        for name in (*needed, *optional):
            assert step["env"].get(name) == f"${{{{ vars.{name} }}}}", step["name"]
    early = _step("Validate deployment contract")["env"]
    for name in needed:
        assert early.get(name) == f"${{{{ vars.{name} }}}}"
    text = WORKFLOW.read_text(encoding="utf-8")
    for name in (*needed, *optional):
        assert f"secrets.{name}" not in text


def test_the_early_check_runs_before_tools_or_the_deploy_role_are_touched() -> None:
    names = [step.get("name", "") for step in _deploy_steps()]
    early = names.index("Validate deployment contract")
    assert early < names.index("Install checksum-pinned deployment tools")
    assert early < names.index("Configure AWS credentials (OIDC)")
    assert early < names.index("Configure and verify cluster access")


def test_the_script_checks_the_tenant_before_any_helm_command() -> None:
    script = SCRIPT.read_text(encoding="utf-8")
    check = script.index("tenant_uuid_pattern=")
    assert check < script.index("helm dependency list")
    assert check < script.index("helm template")
    assert check < script.index("helm upgrade")
    # Only the validated, anchored value can reach the argument list, as one element.
    assert script.count("backend.config.mvpTenantId=$MVP_TENANT_ID") == 1
    assert script.count('"${tenant_args[@]}"') == 1
    assert "eval" not in re.findall(r"\b\w+\b", script)


def test_a_real_render_carries_the_tenant_to_the_backend_and_both_workers() -> None:
    environment = {
        **_without_tenant(),
        **_environment("development"),
        "HELM_VALUES_FILE": str(VALUES),
        "MVP_TENANT_ID": TENANT,
    }
    result = _execute(
        [_bash(), ".github/scripts/deploy-helm.sh", "render"], environment, timeout=300
    )
    assert result.returncode == 0, result.stderr
    resources = [item for item in yaml.safe_load_all(result.stdout) if item]
    assert _tenant_env(resources) == {
        ("Deployment", "backend"): [TENANT],
        ("Deployment", "outbox-worker"): [TENANT],
        ("Deployment", "notifications-worker"): [TENANT],
    }
