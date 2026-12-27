"""The Helm upgrade procedure of the deploy guides fits the chart it acts on.

The chart runs the migrations in a ``pre-upgrade`` hook, while the old pods still
serve, and release 1.0 reads tables and columns that the new revisions drop. So the
guides tell the operator to delete the Deployments that use the database before the
upgrade, and to run the downgrade from the migration hook's Job on the way back.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

_ROOT = Path(__file__).resolve().parents[1]
_TEMPLATES = _ROOT / "charts" / "university-ecosystem" / "templates"
_VERSIONS = _ROOT / "alembic" / "versions"
_HEADINGS = {
    "DEPLOY.md": "Обновление работающего Helm-релиза с версии 1.0",
    "DEPLOY.en.md": "Upgrading a running Helm release from 1.0",
}
# The revision each 1.0 release ran with, which is the target of the way back.
_RELEASE_REVISIONS = {"1.0.0": "202612130001", "1.0.1": "202612140001"}


def _guide(document: str) -> str:
    return (_ROOT / "docs" / document).read_text(encoding="utf-8")


def _section(document: str) -> str:
    _before, heading, after = _guide(document).partition(
        f"\n### {_HEADINGS[document]}\n"
    )
    assert heading, f"{document} must document the upgrade of a running release"
    return re.split(r"\n##+ ", after)[0]


def _deployments_that_use_the_database() -> set[str]:
    components: set[str] = set()
    for template in _TEMPLATES.glob("*.yaml"):
        text = template.read_text(encoding="utf-8")
        _before, kind, manifest = text.partition("\nkind: Deployment\n")
        if kind and "DATABASE_URL" in text:
            component = re.search(r"app\.kubernetes\.io/component: (\S+)", manifest)
            assert component is not None, template.name
            components.add(component.group(1))
    return components


@pytest.mark.parametrize("document", _HEADINGS)
def test_the_upgrade_deletes_exactly_the_deployments_that_use_the_database(
    document: str,
) -> None:
    command = re.search(
        r"kubectl delete deployment (?:[^\n]*\\\n)*[^\n]*", _section(document)
    )
    assert command is not None, document
    selector = re.search(
        r"app\.kubernetes\.io/instance=\$RELEASE,"
        r"app\.kubernetes\.io/component in \(([^)]+)\)",
        command.group(0),
    )
    assert selector is not None, command.group(0)

    assert _deployments_that_use_the_database() == set(selector.group(1).split(","))
    # A foreground delete that waits: no old pod may outlive the command.
    assert "--cascade=foreground --wait=true" in command.group(0)


@pytest.mark.parametrize("document", _HEADINGS)
def test_the_way_back_names_revisions_and_a_job_that_exist(document: str) -> None:
    section = _section(document)

    named = set(re.findall(r"`(\d{12})`", section))
    assert set(_RELEASE_REVISIONS.values()) <= named
    for revision in named:
        assert list(_VERSIONS.glob(f"{revision}_*.py")), revision
    for release, revision in _RELEASE_REVISIONS.items():
        assert re.search(rf"`{revision}`\s+\w+\s+{re.escape(release)}", section)

    # `helm get hooks` gives the Job only while the migration stays a hook.
    job = (_TEMPLATES / "migration-job.yaml").read_text(encoding="utf-8")
    assert "helm.sh/hook: pre-install,pre-upgrade" in job
    assert "alembic upgrade head" in job
    assert "helm get hooks" in section
    assert '["alembic", "downgrade", "' in section


@pytest.mark.parametrize("document", _HEADINGS)
def test_the_migration_and_spotify_notes_link_to_the_procedure(document: str) -> None:
    # GitHub builds the anchor of a heading this way.
    anchor = re.sub(r"[^\w\- ]", "", _HEADINGS[document].lower()).replace(" ", "-")

    assert _guide(document).count(f"](#{anchor})") == 2
