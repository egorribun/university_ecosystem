"""The deploy workflow can find a missing Secret key before anything is deleted.

The upgrade from 1.0 deletes Deployments while the ``deploy`` job waits for the
approval of its environment, so a check inside that job comes too late. A run with
``check-secrets-only`` reads the Secrets in its own job and deploys nothing.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import yaml

from tests.test_helm_staging_contract import _render_staging

_ROOT = Path(__file__).resolve().parents[1]
_WORKFLOW = _ROOT / ".github" / "workflows" / "deploy.yml"
_MUTATIONS = (
    r"helm (upgrade|install|rollback|uninstall)",
    r"kubectl (apply|delete|create|patch|label|annotate|scale|replace|rollout)",
    r"deploy-(helm|revocation-store)\.sh upgrade",
)


def _workflow() -> dict[str, Any]:
    workflow = yaml.safe_load(_WORKFLOW.read_text(encoding="utf-8"))
    # YAML 1.1 reads the key ``on`` as the boolean true.
    workflow["on"] = workflow.pop(True)
    return workflow


def _step(job: dict[str, Any], name: str) -> dict[str, Any]:
    (step,) = [step for step in job["steps"] if step.get("name") == name]
    return step


def test_a_check_run_reads_the_secrets_and_deploys_nothing() -> None:
    workflow = _workflow()
    option = workflow["on"]["workflow_dispatch"]["inputs"]["check-secrets-only"]
    check = workflow["jobs"]["check-secrets"]
    deploy = workflow["jobs"]["deploy"]

    assert (option["type"], option["default"]) == ("boolean", False)
    assert check["if"] == "${{ inputs.check-secrets-only }}"
    assert deploy["if"] == "${{ !inputs.check-secrets-only }}"
    assert check["needs"] == ["prepare", "resolve-images"]
    assert check["environment"] == {"name": "${{ inputs.environment }}"}
    assert check["permissions"] == {"contents": "read", "id-token": "write"}
    for step in check["steps"]:
        for mutation in _MUTATIONS:
            assert not re.search(mutation, step.get("run", "")), (step, mutation)


def test_the_check_job_takes_the_trust_and_tools_of_the_deploy_job() -> None:
    jobs = _workflow()["jobs"]
    check, deploy = jobs["check-secrets"], jobs["deploy"]
    names = [step.get("name") for step in check["steps"]]
    for name in (
        "Reverify trusted release source before OIDC",
        "Install checksum-pinned deployment tools",
        "Configure AWS credentials (OIDC)",
    ):
        assert _step(check, name) == _step(deploy, name), name
    oidc = names.index("Configure AWS credentials (OIDC)")
    assert names.index("Reverify trusted release source before OIDC") < oidc
    assert check["steps"][0]["with"] == {
        "persist-credentials": False,
        "ref": "${{ github.sha }}",
    }


def test_the_check_renders_the_release_as_the_deploy_job_does() -> None:
    jobs = _workflow()["jobs"]
    step = _step(jobs["check-secrets"], "Check every Secret key of the release")
    deployed = _step(jobs["deploy"], "Verify effective Secret contract")

    assert step["env"] == {
        **deployed["env"],
        "AWS_REGION": "${{ vars.AWS_REGION }}",
        "EKS_CLUSTER_NAME": "${{ vars.EKS_CLUSTER_NAME }}",
    }
    run = step["run"]
    assert run.index("aws eks update-kubeconfig") < run.index("render-secret-contract")
    assert (
        'contract="$(bash .github/scripts/deploy-helm.sh render-secret-contract)"'
        in run
    )
    assert (
        'python3 -I .github/scripts/check_secret_keys.py "$K8S_NAMESPACE" <<< "$contract"'
        in run
    )


def test_every_first_party_deployment_has_its_image_checked_after_rollout() -> None:
    deploy = _workflow()["jobs"]["deploy"]
    run = _step(deploy, "Verify Helm-managed rollouts")["run"]
    checked = set(re.findall(r"verify_image ([a-z-]+) \1 ", run))
    rendered = {
        item["metadata"]["labels"]["app.kubernetes.io/component"]
        for item in _render_staging()
        if item.get("kind") == "Deployment"
        and any(
            container["image"].startswith("ghcr.io/example/university/")
            for container in item["spec"]["template"]["spec"]["containers"]
        )
    }

    assert rendered == checked
    # The reminder scheduler is optional: a release without it must still pass.
    assert re.search(
        r'if \[\[ -n "\$reminder" \]\]; then\s+verify_image notifications-worker ', run
    )
