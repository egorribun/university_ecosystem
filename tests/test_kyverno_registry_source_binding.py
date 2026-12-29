from __future__ import annotations

import asyncio
import re
import sys
from collections import Counter
from pathlib import Path
from typing import Any

import pytest
import yaml

from tests.test_helm_staging_contract import (
    CHART,
    REVOCATION_STORE_CHART,
    REVOCATION_STORE_VALUES,
    STAGING_VALUES,
    _helm,
    _resolved_revocation_store_args,
    _resolved_staging_args,
)
from tests.test_helm_temporal_server_contract import ENABLED, _run

REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
FIRST_PARTY_REPOSITORY = "ghcr.io/egorribun/university_ecosystem"
BITNAMI_PATTERN = (
    r"^docker[.]io/bitnami/(redis|redis-exporter|nats)@sha256:[0-9a-f]{64}$"
)
CLAUSE = re.compile(
    r"container\.image(?: == '(?P<ref>[^']+)'|\.matches\('(?P<pattern>[^']+)'\))"
)
# Every switch that can add a container, on top of the staging values.
ALL_SWITCHES = (
    "internalHttpMTLS.enabled=true",
    "backup.enabled=true",
    "backup.minioEndpoint=https://minio.staging.internal:443",
    *ENABLED,
)


def _allowlist() -> list[tuple[str | None, str | None]]:
    """(exact reference, pattern) of every clause; an unknown form fails."""
    policies = yaml.safe_load_all(
        (REPOSITORY_ROOT / "k8s" / "kyverno" / "cluster-policies.yaml").read_text(
            encoding="utf-8"
        )
    )
    (policy,) = [
        document
        for document in policies
        if document and document["metadata"]["name"] == "restrict-image-registries"
    ]
    (validation,) = policy["spec"]["validations"]
    expression = " ".join(validation["expression"].split())
    body = re.fullmatch(r"variables\.allContainers\.all\(container, (.*)\)", expression)
    assert body is not None, expression
    clauses = []
    for text in body[1].split(" || "):
        clause = CLAUSE.fullmatch(text)
        assert clause is not None, text
        clauses.append((clause["ref"], clause["pattern"]))
    return clauses


def _matches(clause: tuple[str | None, str | None], image: str) -> bool:
    reference, pattern = clause
    if pattern is None:
        return image == reference
    return re.search(pattern, image) is not None


def _template(release: str, chart: Path, values: Path, *extra: str) -> str:
    args = [
        _helm(),
        "template",
        release,
        str(chart),
        "--dependency-update=false",
        "--namespace",
        "university-ecosystem",
        "--values",
        str(values),
        *extra,
    ]
    # Windows needs the proactor loop for subprocesses.
    if sys.platform == "win32":
        status, rendered, errors = asyncio.run(
            _run(args), loop_factory=asyncio.ProactorEventLoop
        )
    else:
        status, rendered, errors = asyncio.run(_run(args))
    assert status == 0, errors
    return rendered


def _containers(node: Any) -> list[dict[str, Any]]:
    if isinstance(node, list):
        return [found for item in node for found in _containers(item)]
    if not isinstance(node, dict):
        return []
    found = [found for value in node.values() for found in _containers(value)]
    for key in ("containers", "initContainers", "ephemeralContainers"):
        found.extend(node.get(key) or [])
    return found


def _deployed_overrides() -> list[str]:
    """What the deploy script and the release variables set for the images."""
    deploy_script = (
        REPOSITORY_ROOT / ".github" / "scripts" / "deploy-helm.sh"
    ).read_text(encoding="utf-8")
    values = yaml.safe_load((CHART / "values.yaml").read_text(encoding="utf-8"))
    overrides = {
        key: f"{FIRST_PARTY_REPOSITORY}/{name}"
        for key, name in re.findall(
            r'--set-string "([A-Za-z0-9_.]+\.repository)='
            r'\$REGISTRY/\$GITHUB_REPOSITORY/([a-z0-9-]+)"',
            deploy_script,
        )
    }
    # A release takes these digests from variables that must name the pinned ones.
    overrides["redis.image.digest"] = values["redis"]["image"]["digest"]
    overrides["redis.metrics.image.digest"] = values["redis"]["metrics"]["image"][
        "digest"
    ]
    overrides["nats.image.digest"] = values["nats"]["image"]["digest"]
    overrides["nats.container.image.digest"] = values["nats"]["image"]["digest"]
    return [
        argument
        for key, value in overrides.items()
        for argument in ("--set-string", f"{key}={value}")
    ]


@pytest.fixture(scope="module")
def chart_renders() -> list[str]:
    switches = [argument for value in ALL_SWITCHES for argument in ("--set", value)]
    deployed = _deployed_overrides()
    values = yaml.safe_load((CHART / "values.yaml").read_text(encoding="utf-8"))
    release = "ue"
    return [
        _template(
            release,
            CHART,
            STAGING_VALUES,
            *_resolved_staging_args(),
            *switches,
            *deployed,
            "--set-string",
            "fileProcessor.config.temporalHost=temporal:7233",
        ),
        _template(
            f"{release}-revocation-store",
            REVOCATION_STORE_CHART,
            REVOCATION_STORE_VALUES,
            *_resolved_revocation_store_args(release),
            "--set-string",
            f"redis.image.digest={values['redis']['image']['digest']}",
            "--set-string",
            f"redis.metrics.image.digest={values['redis']['metrics']['image']['digest']}",
            "--set-string",
            f"global.backendImageRepository={FIRST_PARTY_REPOSITORY}/backend",
            "--set-string",
            "redis.metrics.passwordFileInitImage.repository="
            f"{FIRST_PARTY_REPOSITORY}/backend",
        ),
    ]


def _images(renders: list[str]) -> set[str]:
    return {
        container["image"]
        for rendered in renders
        for document in yaml.safe_load_all(rendered)
        for container in _containers(document)
    }


def test_every_template_with_an_image_is_rendered(chart_renders: list[str]) -> None:
    """A switch that ALL_SWITCHES misses would hide its image from the policy."""
    rendered: Counter[str] = Counter()
    for document in "\n".join(chart_renders).split("\n---"):
        source = re.search(r"^# Source: (\S+)$", document, re.MULTILINE)
        if source:
            rendered[source[1]] += len(_containers(yaml.safe_load(document)))
    chart_templates = {
        "university-ecosystem/templates": CHART / "templates",
        "university-ecosystem/charts/redis/templates": (
            REPOSITORY_ROOT / "charts" / "redis-compat" / "templates"
        ),
        "revocation-store/templates": REVOCATION_STORE_CHART / "templates",
    }
    missing = {}
    for prefix, directory in chart_templates.items():
        for template in directory.glob("*.yaml"):
            declared = len(
                re.findall(
                    r"^\s*(?:- )?image:",
                    template.read_text(encoding="utf-8"),
                    re.MULTILINE,
                )
            )
            if declared > rendered[f"{prefix}/{template.name}"]:
                missing[f"{prefix}/{template.name}"] = declared
    assert missing == {}


def test_every_chart_image_is_allowed(chart_renders: list[str]) -> None:
    allowlist = _allowlist()
    refused = sorted(
        image
        for image in _images(chart_renders)
        if not any(_matches(clause, image) for clause in allowlist)
    )

    assert refused == []


def test_every_allowed_image_is_rendered_or_has_a_reason(
    chart_renders: list[str],
) -> None:
    manifest = (REPOSITORY_ROOT / "k8s" / "flagd" / "deployment.yaml").read_text(
        encoding="utf-8"
    )
    (flagd,) = {
        container["image"]
        for document in yaml.safe_load_all(manifest)
        for container in _containers(document)
    }
    # Allowed, but rendered by neither chart, each with why it stays.
    reasons = {
        flagd: "k8s/flagd deploys it beside the chart",
        BITNAMI_PATTERN: (
            "left from the Bitnami subcharts that redis-compat and the official "
            "NATS chart replaced; narrowing the policy is the owner's decision"
        ),
    }
    images = _images(chart_renders)
    unused = {
        reference or pattern
        for reference, pattern in _allowlist()
        if not any(_matches((reference, pattern), image) for image in images)
    }

    assert unused == set(reasons)


def test_temporal_fixture_tracks_the_chart_images(chart_renders: list[str]) -> None:
    fixture = yaml.safe_load(
        (
            REPOSITORY_ROOT
            / "k8s"
            / "kyverno"
            / "tests"
            / "restrict-image-registries"
            / "approved-temporal-pod.yaml"
        ).read_text(encoding="utf-8")
    )

    assert {container["image"] for container in _containers(fixture)} == {
        image for image in _images(chart_renders) if image.startswith("temporalio/")
    }


def test_first_party_allowlist_tracks_release_workloads() -> None:
    build_workflow = (
        REPOSITORY_ROOT / ".github" / "workflows" / "build-release-images.yml"
    ).read_text(encoding="utf-8")
    deploy_script = (
        REPOSITORY_ROOT / ".github" / "scripts" / "deploy-helm.sh"
    ).read_text(encoding="utf-8")
    policy = (REPOSITORY_ROOT / "k8s" / "kyverno" / "cluster-policies.yaml").read_text(
        encoding="utf-8"
    )

    built_images = set(
        re.findall(r"^\s*- image_name: ([a-z0-9-]+)$", build_workflow, re.MULTILINE)
    )
    deployed_images = set(
        re.findall(
            r'--set-string "[A-Za-z0-9_]+\.image\.repository=\$REGISTRY/'
            r'\$GITHUB_REPOSITORY/([a-z0-9-]+)"',
            deploy_script,
        )
    )
    policy_match = re.search(
        r"container\.image\.matches\('\^ghcr\[\.\]io/"
        r"egorribun/university_ecosystem/\(([^)]+)\)",
        policy,
    )

    assert deployed_images == {
        "backend",
        "frontend",
        "gateway",
        "ws-hub",
        "file-processor",
    }
    assert built_images == deployed_images | {"caddy"}
    assert policy_match is not None
    assert set(policy_match.group(1).split("|")) == deployed_images


def test_flagd_fixture_and_policy_match_pinned_manifest_identity() -> None:
    flagd_manifest = REPOSITORY_ROOT / "k8s" / "flagd" / "deployment.yaml"
    kustomization = REPOSITORY_ROOT / "k8s" / "flagd" / "kustomization.yaml"
    fixture = (
        REPOSITORY_ROOT
        / "k8s"
        / "kyverno"
        / "tests"
        / "restrict-image-registries"
        / "flagd-pod.yaml"
    )
    policy = (REPOSITORY_ROOT / "k8s" / "kyverno" / "cluster-policies.yaml").read_text(
        encoding="utf-8"
    )

    deployment = next(
        resource
        for resource in yaml.safe_load_all(flagd_manifest.read_text(encoding="utf-8"))
        if resource
        and resource.get("kind") == "Deployment"
        and resource.get("metadata", {}).get("name") == "flagd"
    )
    expected_namespace = yaml.safe_load(kustomization.read_text(encoding="utf-8"))[
        "namespace"
    ]
    expected_image = next(
        container["image"]
        for container in deployment["spec"]["template"]["spec"]["containers"]
        if container["name"] == "flagd"
    )
    fixture_pod = yaml.safe_load(fixture.read_text(encoding="utf-8"))
    fixture_image = fixture_pod["spec"]["containers"][0]["image"]

    assert expected_namespace == fixture_pod["metadata"]["namespace"]
    assert fixture_image == expected_image
    assert f"container.image == '{expected_image}'" in policy


def test_staging_dependency_hold_fixture_tracks_chart_digests() -> None:
    values = yaml.safe_load(
        (REPOSITORY_ROOT / "charts" / "university-ecosystem" / "values.yaml").read_text(
            encoding="utf-8"
        )
    )
    fixture_path = (
        REPOSITORY_ROOT
        / "k8s"
        / "kyverno"
        / "tests"
        / "restrict-image-registries"
        / "staging-dependencies-pod.yaml"
    )
    fixture = yaml.safe_load(fixture_path.read_text(encoding="utf-8"))
    actual_images = {container["image"] for container in fixture["spec"]["containers"]}
    dependency_images = {
        f"{values['redis']['image']['registry']}/{values['redis']['image']['repository']}@{values['redis']['image']['digest']}",
        f"{values['redis']['metrics']['image']['registry']}/{values['redis']['metrics']['image']['repository']}@{values['redis']['metrics']['image']['digest']}",
        f"{values['nats']['image']['registry']}/{values['nats']['image']['repository']}@{values['nats']['image']['digest']}",
    }

    assert dependency_images == actual_images
