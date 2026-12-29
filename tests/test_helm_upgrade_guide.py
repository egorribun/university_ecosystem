"""The Helm upgrade procedure of the deploy guides fits the chart it acts on.

The chart runs the migrations in a ``pre-upgrade`` hook, while the old pods still
serve, and release 1.0 reads tables and columns that the new revisions drop. So the
guides tell the operator to check first, then delete the Deployments that use the
database, and to decide by the database revision what a failed run needs. A wrong
order here takes the site down, so these contracts pin the order, the commands and
the facts the text relies on. The last one renders the chart and holds every Secret
key and database login its workloads read against the first step.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, NamedTuple

import pytest

from app.api.dlq import router as dlq_router
from tests.test_helm_staging_contract import _render_staging

_ROOT = Path(__file__).resolve().parents[1]
_CHART = _ROOT / "charts" / "university-ecosystem"
_VERSIONS = _ROOT / "alembic" / "versions"
# The revision each 1.0 release ran with, which is the target of the way back.
_RELEASE_REVISIONS = {"1.0.0": "202612130001", "1.0.1": "202612140001"}
_SECTION_LINK = "#upgrading-a-running-helm-release-from-10"
# The Deployment that no 1.0 release has: the upgrade cannot delete it.
_NEW_DEPLOYMENTS = {"notifications-worker"}
# These connection URLs name no login of their own in the chart's values.
_UNNAMED_LOGINS = {"backup-database-url", "keda-postgresql-url"}


class _Guide(NamedTuple):
    heading: str
    failed_run: str
    way_back: str
    totp_heading: str
    backup_step: str
    upgrade_step: str
    delete_step: str
    reviewer: str
    delete_again: str
    keep: str


_GUIDES = {
    "DEPLOY.md": _Guide(
        "Обновление работающего Helm-релиза с версии 1.0",
        "**Если запуск упал**",
        "**Чтобы вернуться на 1.0**",
        "Ротация ключа шифрования TOTP-enrollment",
        "Сделайте резервную копию",
        "Выполните обновление",
        "Удалите Deployment, которые работают с базой",
        "есть обязательный проверяющий",
        "Сразу повторите команду шага 2",
        "Не удаляйте их",
    ),
    "DEPLOY.en.md": _Guide(
        "Upgrading a running Helm release from 1.0",
        "**If the run fails**",
        "**To return to 1.0**",
        "TOTP enrollment encryption key migration",
        "Back up the database",
        "Run the upgrade",
        "Delete the Deployments that use the database",
        "has a required reviewer",
        "Run the command of step 2 again",
        "Do not delete them",
    ),
}


def _text(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def _guide(document: str) -> str:
    return _text(_ROOT / "docs" / document)


def _anchor(heading: str) -> str:
    """GitHub builds the anchor of a heading this way."""
    return "#" + re.sub(r"[^\w\- ]", "", heading.lower()).replace(" ", "-")


def _section(document: str) -> str:
    heading = f"\n### {_GUIDES[document].heading}\n"
    _before, found, after = _guide(document).partition(heading)
    assert found, f"{document} must document the upgrade of a running release"
    return re.split(r"\n##+ ", after)[0]


def _parts(document: str) -> tuple[str, str, str]:
    """The upgrade, what to do after a failed run, and the way back to 1.0."""
    guide = _GUIDES[document]
    upgrade, failed, rest = _section(document).partition(guide.failed_run)
    assert failed, f"{document} must say what to do after a failed run"
    failure, returns, way_back = rest.partition(guide.way_back)
    assert returns, f"{document} must say how to return to 1.0"
    return upgrade, failure, way_back


def _flat(text: str) -> str:
    return " ".join(text.split())


def _commands(part: str) -> list[str]:
    """Every command of the text in its order, fenced or inline, on one line."""

    def inline(block: re.Match[str]) -> str:
        lines = (line.strip().removesuffix("\\") for line in block[1].splitlines())
        return "`" + " ".join(line.strip() for line in lines) + "`"

    flat = re.sub(r"```bash\n(.*?)\n[ \t]*```", inline, part, flags=re.DOTALL)
    spans = (_flat(span) for span in re.findall(r"`([^`]+)`", flat))
    return [
        span for span in spans if re.match(r"(helm|kubectl|bash|SELECT) \S+ \S+", span)
    ]


def _steps(part: str) -> list[str]:
    """The numbered steps of a part, without the text that follows the last one."""
    steps = [step for step in re.split(r"\n(?=\d\. )", part) if step[:1].isdigit()]
    assert steps
    steps[-1] = re.split(r"\n\n(?=\S)", steps[-1])[0]
    return steps


def _deployments_that_use_the_database() -> set[str]:
    components: set[str] = set()
    for template in (_CHART / "templates").glob("*.yaml"):
        # One file may hold several manifests; read every Deployment with the
        # template lines of its own part, where its environment is put together.
        for part in re.split(r"(?m)^---$", _text(template)):
            _before, kind, manifest = part.partition("\nkind: Deployment\n")
            if kind and "DATABASE_URL" in part:
                component = re.search(r"app\.kubernetes\.io/component: (\S+)", manifest)
                assert component is not None, template.name
                components.add(component.group(1))
    return components


def _deleted_components(command: str) -> set[str]:
    selector = re.search(
        r"app\.kubernetes\.io/instance=\$RELEASE,"
        r"app\.kubernetes\.io/component in \(([^)]+)\)",
        command,
    )
    assert selector is not None, command
    # A foreground delete that waits: no old pod may outlive the command.
    assert "--cascade=foreground --wait=true" in command
    return set(selector.group(1).split(","))


@pytest.mark.parametrize("document", _GUIDES)
def test_the_upgrade_checks_everything_before_it_deletes(document: str) -> None:
    guide = _GUIDES[document]
    upgrade, _failure, _way_back = _parts(document)
    steps = _steps(upgrade)
    check, delete, backup, run = (_flat(step) for step in steps)

    # Nothing is deleted before the reviewer, the values, the key ring and both
    # revisions are checked.
    assert "kubectl delete" not in check
    assert guide.reviewer in check and "`deploy.yml`" in check
    by_hand, by_script, history, revision, login, keys = _commands(steps[0])
    assert login == "SELECT pg_has_role('ue_worker', 'ue_rls_bypass', 'MEMBER');"
    # The keys are held against the cluster: the rendered contract of the release
    # goes into the check, by hand or in a run that deploys nothing.
    assert keys.startswith('helm template "$RELEASE" charts/university-ecosystem')
    assert (
        "--set deploymentContract.enabled=true"
        " --show-only templates/deployment-contract.yaml"
        ' | python3 -I .github/scripts/check_secret_keys.py "$NAMESPACE"'
    ) in keys
    assert "`check-secrets-only`" in check
    assert "\n      check-secrets-only:\n" in _text(
        _ROOT / ".github" / "workflows" / "deploy.yml"
    )
    assert by_hand.startswith('helm template "$RELEASE" charts/university-ecosystem')
    assert "--values " in by_hand and by_hand.endswith("> /dev/null")
    assert by_script == "bash .github/scripts/deploy-helm.sh render > /dev/null"
    assert history.startswith('helm history "$RELEASE"')
    assert revision == "SELECT version_num FROM alembic_version;"
    assert f"]({_anchor(guide.totp_heading)})" in check
    assert f"\n### {guide.totp_heading}\n" in _guide(document)
    for release, number in _RELEASE_REVISIONS.items():
        assert number in check and release in check

    assert _commands(steps[1])[0].startswith("kubectl delete deployment ")
    # The run is started and waits for the approval before anything is deleted.
    command = delete.index("kubectl delete deployment")
    assert delete.index("`deploy`") < command
    assert delete.index("`rotate-mfa-keys`") < command
    assert "`No resources found`" in delete
    # The backup is taken when the application can no longer write.
    assert guide.backup_step in backup
    assert guide.upgrade_step in run
    assert "`--rollback-on-failure`" in run
    assert "#safe-render-and-release-sequence)" in run
    # A stop after the delete has its own way back.
    (give_up,) = _commands(upgrade.rsplit(steps[-1], 1)[1])
    assert give_up.startswith('helm rollback "$RELEASE" <')
    assert re.search(r"<[^>]*1>", give_up) and give_up.endswith(" --wait")
    assert "\n## Safe render and release sequence\n" in _text(_CHART / "README.md")


@pytest.mark.parametrize("document", _GUIDES)
def test_the_upgrade_deletes_exactly_the_deployments_that_use_the_database(
    document: str,
) -> None:
    upgrade, _failure, way_back = _parts(document)
    (before,) = [c for c in _commands(upgrade) if c.startswith("kubectl delete")]
    (after,) = [
        c for c in _commands(way_back) if c.startswith("kubectl delete deployment ")
    ]
    database = _deployments_that_use_the_database()
    assert _NEW_DEPLOYMENTS < database

    # From 1.0 the operator can delete what 1.0 runs; on the way back also what
    # 1.1 added, which would otherwise write while the database is downgraded.
    assert _deleted_components(before) == database - _NEW_DEPLOYMENTS
    assert _deleted_components(after) == database


@pytest.mark.parametrize("document", _GUIDES)
def test_every_command_names_the_namespace(document: str) -> None:
    local = ("SELECT ", "bash ")
    commands = [c for c in _commands(_section(document)) if not c.startswith(local)]

    assert len(commands) >= 10
    assert [c for c in commands if '--namespace "$NAMESPACE"' not in c] == []


@pytest.mark.parametrize("document", _GUIDES)
def test_a_failed_run_is_decided_by_the_database_revision(document: str) -> None:
    guide = _GUIDES[document]
    _upgrade, failure, _way_back = _parts(document)
    intro, *cases = re.split(r"\n- ", failure)
    cases[-1] = re.split(r"\n\n(?=\S)", cases[-1])[0]
    unchanged, changed, completed = (_flat(case) for case in cases)

    wait, revision = _commands(intro)
    assert wait.startswith("kubectl get jobs ")
    assert revision == "SELECT version_num FROM alembic_version;"
    # Unchanged database: 1.0 comes back and nothing is deleted.
    (restore,) = _commands(unchanged)
    assert restore.startswith('helm rollback "$RELEASE" <')
    assert re.search(r"<[^>]*1>", restore), restore
    assert restore.endswith(" --wait")
    assert guide.keep in unchanged and "kubectl delete" not in unchanged
    # Migrated and not completed: delete again. Only a release that a killed run
    # left pending goes back first, without waiting for pods that cannot start.
    assert "`DB schema mismatch`" in changed
    assert "`deployed`" in changed
    assert guide.delete_again in changed
    (unstick,) = _commands(changed)
    assert unstick.startswith('helm rollback "$RELEASE" <')
    assert not unstick.endswith("--wait")
    assert changed.index("`pending-upgrade`") < changed.index("helm rollback")
    assert changed.index("`pending-rollback`") < changed.index("helm rollback")
    # Completed, then a later check failed: forward again to the upgrade.
    (forward,) = _commands(completed)
    assert forward.startswith('helm rollback "$RELEASE" <')
    assert forward != restore and forward.endswith(" --wait")
    assert "`Upgrade complete`" in completed


@pytest.mark.parametrize("document", _GUIDES)
def test_the_way_back_downgrades_before_it_rolls_back(document: str) -> None:
    guide = _GUIDES[document]
    _upgrade, _failure, way_back = _parts(document)
    delete, edit, apply, rollback = (_flat(step) for step in _steps(way_back))

    assert guide.delete_step in delete
    (hooks,) = _commands(edit)
    assert hooks.startswith('helm get hooks "$RELEASE"')
    assert "`Rollback to`" in edit and "`schema-downgrade`" in edit
    assert '["alembic", "downgrade", "' in edit
    for release, number in _RELEASE_REVISIONS.items():
        assert re.search(rf"`{number}`\s+\S+\s+{re.escape(release)}", edit)
    start, wait, logs, remove = _commands(apply)
    assert start.startswith("kubectl apply ") and "downgrade.yaml" in start
    assert wait.startswith("kubectl wait ") and "condition=complete" in wait
    assert logs.startswith("kubectl logs ")
    assert remove.startswith("kubectl delete job schema-downgrade ")
    (back,) = _commands(rollback)
    assert back.startswith('helm rollback "$RELEASE" <')
    assert back.endswith(" --wait")
    assert "`spotify-token-secret`" in way_back
    assert "helm upgrade" not in way_back


@pytest.mark.parametrize("document", _GUIDES)
def test_the_check_of_the_deploy_path_is_the_one_that_reads_the_values(
    document: str,
) -> None:
    """`helm lint` skips `required` and `fail`, so only `render` is a check."""
    check = _steps(_parts(document)[0])[0]
    script = _text(_ROOT / ".github" / "scripts" / "deploy-helm.sh")
    workflow = _text(_ROOT / ".github" / "workflows" / "deploy.yml")

    assert re.search(r"\n  render\)\n    helm template ", script)
    step = "Deploy Helm release atomically"
    assert f"`{step}`" in _flat(check) and f"- name: {step}\n" in workflow
    # What the script needs and the `env` block of that step does not carry.
    for name in ("REGISTRY", "GITHUB_REPOSITORY"):
        assert f"`{name}`" in check and name in script, name
    assert "`DEPLOY_VERSION`" in check and "`lint`" in check


@pytest.mark.parametrize("document", _GUIDES)
def test_the_named_revisions_and_the_migration_hook_exist(document: str) -> None:
    named = set(re.findall(r"`(\d{12})`", _section(document)))

    assert set(_RELEASE_REVISIONS.values()) <= named
    for revision in named:
        assert list(_VERSIONS.glob(f"{revision}_*.py")), revision
    # `helm get hooks` gives the Job only while the migration stays a hook.
    job = _text(_CHART / "templates" / "migration-job.yaml")
    assert "helm.sh/hook: pre-install,pre-upgrade" in job
    assert "alembic upgrade head" in job


@pytest.mark.parametrize("document", _GUIDES)
def test_the_named_values_are_the_ones_the_new_chart_refuses(document: str) -> None:
    schema = json.loads(_text(_CHART / "values.schema.json"))
    upgrade = _parts(document)[0]
    for name in (
        "cwv",
        "backend.config.spotifyTokenSecret",
        "backend.config.minioSecure",
        "backend.config.elasticsearchURL",
        "backend.config.elasticsearchPassword",
        "gateway.config.h3Enabled",
        "wsHub.config.ticketTTLSeconds",
        "wsHub.config.jetstream.notificationsStream",
        "networkPolicy.elasticsearch",
        "networkPolicy.outboxWorkerHTTPSEgress",
    ):
        block = schema
        *parents, removed = name.split(".")
        for parent in parents:
            block = block["properties"][parent]
        # The schema refuses the value only if the block takes no other keys.
        assert block["additionalProperties"] is False, name
        assert removed not in block["properties"], name
        assert f"`{name}`" in upgrade, name
    assert "frontendSpiffeID" in schema["properties"]["internalHttpMTLS"]["properties"]
    assert "`internalHttpMTLS.frontendSpiffeID`" in upgrade


@pytest.mark.parametrize("document", _GUIDES)
def test_the_dead_letter_requeue_names_routes_the_application_serves(
    document: str,
) -> None:
    served = {
        (method, f"/api/v1{route.path}")
        for route in dlq_router.routes
        for method in route.methods
    }
    named = re.findall(r"`(GET|POST) (/api/v1/admin/dlq/[^`]+)`", _section(document))

    assert [method for method, _path in named] == ["GET", "POST"]
    assert set(named) <= served
    assert "`X-Internal-Token`" in _section(document)


@pytest.mark.parametrize("document", _GUIDES)
def test_the_migration_and_spotify_notes_link_to_the_procedure(document: str) -> None:
    assert _guide(document).count(f"]({_anchor(_GUIDES[document].heading)})") == 2


def test_the_chart_readme_downgrades_before_it_restores_a_snapshot() -> None:
    notes = " ".join(_text(_CHART / "README.md").split())

    assert f"](../../docs/DEPLOY.en.md{_SECTION_LINK})" in notes
    assert _anchor(_GUIDES["DEPLOY.en.md"].heading) == _SECTION_LINK
    assert "downgrade the database with the new image, and only then roll back" in notes
    assert "Restoring the database snapshot is the last resort" in notes


def _keys_read(resources: list[dict[str, Any]]) -> set[str]:
    """Every Secret key the rendered workloads and scalers read."""
    keys: set[str] = set()
    for item in resources:
        spec = item.get("spec") or {}
        if item.get("kind") == "TriggerAuthentication":
            keys.update(ref["key"] for ref in spec.get("secretTargetRef", []))
        if item.get("kind") == "CronJob":
            spec = spec["jobTemplate"]["spec"]
        pod = spec.get("template", {}).get("spec", {})
        for volume in pod.get("volumes", []):
            keys.update(e["key"] for e in volume.get("secret", {}).get("items", []))
        for container in pod.get("initContainers", []) + pod.get("containers", []):
            for entry in container.get("env", []):
                reference = entry.get("valueFrom", {}).get("secretKeyRef")
                if reference:
                    keys.add(reference["key"])
            assert not any("secretRef" in s for s in container.get("envFrom", []))
    return keys


def _logins_by_key() -> dict[str, str]:
    """The database login each connection URL is documented with in the values."""
    return dict(
        re.findall(
            r"(?m)^#   ([a-z-]+database-url|database-url): postgresql\S*://(\w+):",
            _text(_CHART / "values.yaml"),
        )
    )


@pytest.fixture(scope="module")
def operator_release() -> list[dict[str, Any]]:
    """The staging release with every optional feature that reads a Secret on."""
    return _render_staging(
        "--set",
        "backup.enabled=true",
        "--set",
        "backup.minioEndpoint=https://minio.staging.internal:443",
        "--set",
        "keda.enabled=true",
        "--set",
        "keda.outboxWorker.enabled=true",
        "--set",
        "keda.outboxWorker.postgresql.enabled=true",
    )


@pytest.mark.parametrize("document", _GUIDES)
def test_the_first_step_names_every_key_and_login_the_release_reads(
    document: str, operator_release: list[dict[str, Any]]
) -> None:
    upgrade, _failure, _way_back = _parts(document)
    check = _flat(_steps(upgrade)[0])
    keys = _keys_read(operator_release)
    assert {"notifications-database-url", "keda-postgresql-url", "tls.key"} <= keys

    assert sorted(key for key in keys if f"`{key}`" not in check) == []
    logins = _logins_by_key()
    databases = {key for key in keys if "database-url" in key or "postgresql" in key}
    assert databases - set(logins) == _UNNAMED_LOGINS
    for key in databases - _UNNAMED_LOGINS:
        assert f"`{logins[key]}`" in check, (key, logins[key])
    # A database outside the cluster needs a policy of the operator's own.
    for component in _NEW_DEPLOYMENTS:
        assert f"`app.kubernetes.io/component={component}`" in check


def test_the_rendered_release_has_the_deployments_the_templates_show(
    operator_release: list[dict[str, Any]],
) -> None:
    rendered = {
        item["metadata"]["labels"]["app.kubernetes.io/component"]
        for item in operator_release
        if item.get("kind") == "Deployment"
        and any(
            entry["name"].startswith("DATABASE_URL")
            for container in item["spec"]["template"]["spec"]["containers"]
            for entry in container.get("env", [])
        )
    }

    assert rendered == _deployments_that_use_the_database()
