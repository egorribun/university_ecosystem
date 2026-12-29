import json
import tomllib
from pathlib import Path

import pytest
import yaml
from packaging.requirements import Requirement

ROOT = Path(__file__).resolve().parents[1]
if (
    not (ROOT / ".pre-commit-config.yaml").exists()
    and (ROOT.parent / ".pre-commit-config.yaml").exists()
):
    ROOT = ROOT.parent

TARGETED_EMERGENCY_COMMAND = (
    'uv lock --upgrade-package "<package>" --exclude-newer-package "<package>=false"'
)
PROHIBITED_BYPASSES = (
    "--exclude-newer false",
    "UV_EXCLUDE_NEWER=false",
    "Semgrep suppression",
    "--no-verify",
)
REQUIRED_AUDIT_FIELDS = (
    "advisory ID (CVE/GHSA/OSV)",
    "exact package",
    "fixed version",
    "normal PR",
    "security reviewer",
    "uv lock --check",
    "review the `uv.lock` diff",
    "normal test/vulnerability-gate evidence",
)
# Local workspace members are versioned with the repository, not independently
# resolved from PyPI.  Every external production requirement must carry an
# explicit upper bound; adding an exception requires a reviewed policy change.
REVIEWED_UNBOUNDED_DEPENDENCIES = frozenset()

# The semver 3.1.3 exception (CVE-2026-140095 / GHSA-3qgw-g8j9-rcg4) closed on
# 2026-12-03 after its boundary; no package-specific cutoff remains and the
# ordinary seven-day window applies to every package.
SEMVER_EXCLUDE_NEWER_PACKAGE: dict[str, str] = {}


def _read_toml(relative_path: str) -> dict[str, object]:
    return tomllib.loads((ROOT / relative_path).read_text(encoding="utf-8"))


def _read_text(relative_path: str) -> str:
    return (ROOT / relative_path).read_text(encoding="utf-8")


def test_dependency_resolution_policy_enforces_cooldown() -> None:
    pyproject = _read_toml("pyproject.toml")
    tool = pyproject["tool"]
    assert isinstance(tool, dict)
    uv = tool["uv"]
    assert isinstance(uv, dict)
    assert uv.get("required-version") == "==0.12.23"
    assert uv.get("exclude-newer") == "7 days"
    assert uv.get("exclude-newer-package", {}) == SEMVER_EXCLUDE_NEWER_PACKAGE
    assert "pyasn1==0.6.5" not in uv["constraint-dependencies"]
    assert "pyasn1>=0.6.5,<0.7" in uv["constraint-dependencies"]
    assert "certifi>=2026.10.19" in uv["constraint-dependencies"]
    assert "certifi==2026.10.19" not in uv["constraint-dependencies"]
    assert "pillow==13.0.0" not in uv["constraint-dependencies"]
    assert "virtualenv==21.14.9" not in uv["constraint-dependencies"]
    assert "brotli==1.2.1" not in uv["constraint-dependencies"]
    assert "brotli>=1.2.1,<2" in uv["constraint-dependencies"]
    assert "pillow>=13.0.0,<14" in pyproject["project"]["dependencies"]


def test_httpx2_requirement_stays_on_the_patched_security_floor() -> None:
    """The declared floor must not permit versions with known HTTPX2 CVEs."""
    pyproject = _read_toml("pyproject.toml")
    dependency_groups = pyproject["dependency-groups"]
    assert isinstance(dependency_groups, dict)
    dev_dependencies = dependency_groups["dev"]
    assert isinstance(dev_dependencies, list)
    httpx_requirement = next(
        (
            entry
            for entry in dev_dependencies
            if isinstance(entry, str) and entry.startswith("httpx2")
        ),
        None,
    )
    assert httpx_requirement == "httpx2>=2.12.0,<3"


def test_precommit_mypy_installs_the_declared_psycopg_driver() -> None:
    pyproject = _read_toml("pyproject.toml")
    project = pyproject["project"]
    assert isinstance(project, dict)
    dependencies = project["dependencies"]
    assert isinstance(dependencies, list)
    production = next(
        Requirement(value)
        for value in dependencies
        if isinstance(value, str) and Requirement(value).name == "psycopg"
    )

    pre_commit = yaml.safe_load(_read_text(".pre-commit-config.yaml"))
    mypy_repo = next(
        repo
        for repo in pre_commit["repos"]
        if repo["repo"] == "https://github.com/pre-commit/mirrors-mypy"
    )
    mypy_hook = next(hook for hook in mypy_repo["hooks"] if hook["id"] == "mypy")
    isolated = next(
        Requirement(value)
        for value in mypy_hook["additional_dependencies"]
        if Requirement(value).name == "psycopg"
    )
    assert isolated.extras == production.extras
    assert isolated.specifier == production.specifier


@pytest.mark.parametrize("package_name", ["opentelemetry-sdk", "structlog"])
def test_precommit_mypy_installs_locked_logging_dependencies(package_name: str) -> None:
    lock = _read_toml("uv.lock")
    locked_version = next(
        package["version"]
        for package in lock["package"]
        if package["name"] == package_name
    )
    pre_commit = yaml.safe_load(_read_text(".pre-commit-config.yaml"))
    mypy_repo = next(
        repo
        for repo in pre_commit["repos"]
        if repo["repo"] == "https://github.com/pre-commit/mirrors-mypy"
    )
    mypy_hook = next(hook for hook in mypy_repo["hooks"] if hook["id"] == "mypy")
    requirements = [
        requirement
        for requirement in mypy_hook["additional_dependencies"]
        if Requirement(requirement).name == package_name
    ]
    assert requirements == [f"{package_name}=={locked_version}"]


def test_cooldown_lock_metadata_and_emergency_runbook_are_auditable() -> None:
    lock_options = _read_toml("uv.lock").get("options")
    assert isinstance(lock_options, dict)
    assert "exclude-newer" in lock_options
    assert lock_options["exclude-newer-span"] == "P7D"
    assert lock_options.get("exclude-newer-package", {}) == SEMVER_EXCLUDE_NEWER_PACKAGE
    lock = _read_toml("uv.lock")
    pyasn1_packages = [
        package for package in lock["package"] if package["name"] == "pyasn1"
    ]
    assert len(pyasn1_packages) == 1
    assert pyasn1_packages[0]["version"] == "0.6.5"
    assert {"name": "pyasn1", "specifier": "==0.6.5"} not in lock["manifest"][
        "constraints"
    ]
    assert {"name": "pyasn1", "specifier": ">=0.6.5,<0.7"} in lock["manifest"][
        "constraints"
    ]
    packages = [package for package in lock["package"] if package["name"] == "certifi"]
    assert len(packages) == 1
    assert packages[0]["version"] == "2026.11.20"
    assert {"name": "certifi", "specifier": ">=2026.10.19"} in lock["manifest"][
        "constraints"
    ]

    pillow_packages = [
        package for package in lock["package"] if package["name"] == "pillow"
    ]
    assert len(pillow_packages) == 1
    assert pillow_packages[0]["version"] == "13.0.0"
    assert {"name": "pillow", "specifier": "==13.0.0"} not in lock["manifest"][
        "constraints"
    ]

    virtualenv_packages = [
        package for package in lock["package"] if package["name"] == "virtualenv"
    ]
    assert len(virtualenv_packages) == 1
    assert virtualenv_packages[0]["version"] == "21.15.1"
    assert {"name": "virtualenv", "specifier": "==21.15.1"} not in lock["manifest"][
        "constraints"
    ]

    brotli_packages = [
        package for package in lock["package"] if package["name"] == "brotli"
    ]
    assert len(brotli_packages) == 1
    assert brotli_packages[0]["version"] == "1.2.1"
    assert {"name": "brotli", "specifier": "==1.2.1"} not in lock["manifest"][
        "constraints"
    ]
    assert {"name": "brotli", "specifier": ">=1.2.1,<2"} in lock["manifest"][
        "constraints"
    ]

    # No locked package requires semver any more; the durable floor stays in the
    # manifest for any later consumer.
    semver_packages = [
        package for package in lock["package"] if package["name"] == "semver"
    ]
    assert semver_packages == []
    assert {"name": "semver", "specifier": "==3.1.3"} not in lock["manifest"][
        "constraints"
    ]
    assert {"name": "semver", "specifier": ">=3.1.3,<4"} in lock["manifest"][
        "constraints"
    ]
    runbook = _read_text("docs/DEPENDENCY_COOLDOWN_EMERGENCY.md")
    assert TARGETED_EMERGENCY_COMMAND in runbook
    assert "Dependabot security updates" in runbook
    assert "do not enable auto-merge" in runbook
    for audit_field in REQUIRED_AUDIT_FIELDS:
        assert audit_field in runbook
    for prohibited_bypass in PROHIBITED_BYPASSES:
        assert f"Do not use `{prohibited_bypass}`" in runbook

    pre_commit = yaml.safe_load(_read_text(".pre-commit-config.yaml"))
    semgrep_hooks = [
        (repository["repo"], hook)
        for repository in pre_commit["repos"]
        for hook in repository["hooks"]
        if hook.get("id") == "semgrep-docker"
    ]
    assert len(semgrep_hooks) == 1
    semgrep_repo, semgrep_hook = semgrep_hooks[0]
    assert semgrep_repo == "local"
    assert semgrep_hook["id"] == "semgrep-docker"
    assert f"Do not use `SKIP={semgrep_hook['id']}`" in runbook


def test_busybox_closure_does_not_claim_the_scan_of_a_later_frontend_image() -> None:
    runbook = _read_text("docs/DEPENDENCY_COOLDOWN_EMERGENCY.md")
    start = runbook.index(
        "Closure, 2026-12-25: this exception is closed. Both releases"
    )
    closure = " ".join(runbook[start : runbook.index("\n## ", start)].split())
    # The cited run scanned the commit before the Node 24.24.0 base image.
    assert "which has the same two Dockerfiles" not in closure
    assert "`frontend.Dockerfile` still used `node:24.21.0-alpine`" in closure
    assert "does not cover a later base image" in closure


def test_all_external_production_dependencies_have_upper_bounds() -> None:
    """Prevent future lock refreshes from silently widening major versions."""

    pyproject = _read_toml("pyproject.toml")
    dependencies = pyproject["project"]["dependencies"]
    assert isinstance(dependencies, list)

    unbounded: set[str] = set()
    for entry in dependencies:
        assert isinstance(entry, str)
        requirement = Requirement(entry)
        if requirement.name == "rust_ext":
            continue
        if not any(specifier.operator == "<" for specifier in requirement.specifier):
            unbounded.add(requirement.name)

    unexpected = unbounded - REVIEWED_UNBOUNDED_DEPENDENCIES
    assert not unexpected, (
        "External production dependencies require explicit upper bounds; "
        f"unbounded={sorted(unbounded)}, reviewed={sorted(REVIEWED_UNBOUNDED_DEPENDENCIES)}"
    )


def test_dependency_upper_bound_policy_is_recorded_in_adr_index() -> None:
    """The decision and its exception policy must be discoverable."""

    adr_path = ROOT / "docs/adr/ADR-035-python-dependency-compatibility-policy.md"
    index_path = ROOT / "docs/adr/README.md"
    assert adr_path.is_file()
    adr = adr_path.read_text(encoding="utf-8").lower()
    assert "status" in adr and "accepted" in adr
    for heading in ("## context", "## decision", "## consequences", "## policy"):
        assert heading in adr
    assert "upper bound" in adr
    assert "reviewed exception" in adr
    index = index_path.read_text(encoding="utf-8")
    assert "ADR-035" in index
    assert "Python Dependency Compatibility Policy" in index


def test_sqlalchemy_20_uses_inline_typing_without_removed_mypy_plugin() -> None:
    pyproject = _read_toml("pyproject.toml")
    dependencies = pyproject["project"]["dependencies"]
    assert isinstance(dependencies, list)
    sqlalchemy = next(
        Requirement(value)
        for value in dependencies
        if isinstance(value, str) and Requirement(value).name == "sqlalchemy"
    )
    assert sqlalchemy.specifier.contains("2.0.54")
    assert not sqlalchemy.specifier.contains("2.1.0")

    mypy = pyproject["tool"]["mypy"]
    assert isinstance(mypy, dict)
    plugins = mypy["plugins"]
    assert isinstance(plugins, list)
    assert "sqlalchemy.ext.mypy.plugin" not in plugins


# Exact manifest ranges and resolved releases reviewed for the 2.12 SDK generation.
OPENTELEMETRY_EXPERIMENTAL_VERSIONS = {
    "exporter-trace-otlp-http": ("^0.223.1", "0.223.2"),
    "instrumentation": ("^0.223.0", "0.223.2"),
    "instrumentation-fetch": ("^0.223.1", "0.223.2"),
    "instrumentation-user-interaction": ("^0.67.0", "0.67.0"),
    "instrumentation-xml-http-request": ("^0.223.1", "0.223.2"),
}


def _version_tuple(version: str) -> tuple[int, ...]:
    return tuple(int(part) for part in version.split("."))


def _opentelemetry_lock_problems(lock_text: str) -> list[str]:
    """Report OpenTelemetry records that mix API or SDK generations.

    The 2.12 SDK packages peer with @opentelemetry/api below 1.10.0, so every
    installed API record must stay on 1.9.x. The experimental instrumentation
    packages must stay on the releases pinned above.
    """
    packages = json.loads(lock_text)["packages"]
    problems: list[str] = []
    for path, record in packages.items():
        if "node_modules/@opentelemetry/" not in path:
            continue
        version = record["version"]
        name = path.rsplit("node_modules/@opentelemetry/", 1)[1]
        if name == "api" and _version_tuple(version) >= (1, 10, 0):
            problems.append(f"{path} {version} exceeds the 2.12 SDK api peer")
        if _version_tuple(version)[0] >= 3:
            problems.append(f"{path} {version} is a newer SDK generation")
    for name, (_, expected) in OPENTELEMETRY_EXPERIMENTAL_VERSIONS.items():
        record = packages.get(f"node_modules/@opentelemetry/{name}")
        if record is None or record["version"] != expected:
            problems.append(f"{name} must be {expected} with the 2.12 SDK")
    return problems


def test_opentelemetry_lock_keeps_one_sdk_generation_on_api_1_9() -> None:
    assert _opentelemetry_lock_problems(_read_text("frontend/package-lock.json")) == []


def test_opentelemetry_lock_rejects_api_sdk_and_experimental_drift() -> None:
    baseline = _read_text("frontend/package-lock.json")
    cases = (
        ("node_modules/@opentelemetry/api", "1.10.0"),
        ("node_modules/consumer/node_modules/@opentelemetry/api", "1.10.0"),
        ("node_modules/@opentelemetry/resources", "3.0.0"),
        ("node_modules/consumer/node_modules/@opentelemetry/sdk-trace", "3.0.0"),
        ("node_modules/@opentelemetry/instrumentation", "0.300.0"),
    )
    for path, version in cases:
        lock = json.loads(baseline)
        lock["packages"][path] = {"version": version}
        assert _opentelemetry_lock_problems(json.dumps(lock)), path

    for name in OPENTELEMETRY_EXPERIMENTAL_VERSIONS:
        lock = json.loads(baseline)
        del lock["packages"][f"node_modules/@opentelemetry/{name}"]
        assert _opentelemetry_lock_problems(json.dumps(lock)), name


def test_opentelemetry_override_holds_no_package_below_its_declared_core() -> None:
    """An override below an exact requirement runs that package on an older core."""
    manifest = json.loads(_read_text("frontend/package.json"))
    packages = json.loads(_read_text("frontend/package-lock.json"))["packages"]
    core = packages["node_modules/@opentelemetry/core"]["version"]
    assert manifest["overrides"]["@opentelemetry/core"] == core
    exact = {
        required
        for record in packages.values()
        if (required := record.get("dependencies", {}).get("@opentelemetry/core", ""))
        and required[0].isdigit()
    }
    assert exact
    assert max(map(_version_tuple, exact)) <= _version_tuple(core)


def test_opentelemetry_manifest_and_dependabot_preserve_reviewed_generation() -> None:
    manifest = json.loads(_read_text("frontend/package.json"))
    lock = json.loads(_read_text("frontend/package-lock.json"))
    for section in ("dependencies", "devDependencies"):
        assert lock["packages"][""][section] == manifest[section]
    assert manifest["dependencies"]["@opentelemetry/api"] == "~1.9.1"
    for name, (manifest_range, _) in OPENTELEMETRY_EXPERIMENTAL_VERSIONS.items():
        section = "devDependencies" if name == "instrumentation" else "dependencies"
        assert manifest[section][f"@opentelemetry/{name}"] == manifest_range

    dependabot = yaml.safe_load(_read_text(".github/dependabot.yml"))
    npm_updates = [
        update
        for update in dependabot["updates"]
        if update["package-ecosystem"] == "npm"
        and "/frontend" in update.get("directories", [])
    ]
    assert len(npm_updates) == 1
    update = npm_updates[0]
    assert update["cooldown"]["default-days"] == 7
    ignored = {
        item["dependency-name"]: item["update-types"]
        for item in update["ignore"]
        if item["dependency-name"].startswith("@opentelemetry/")
    }
    assert ignored["@opentelemetry/*"] == ["version-update:semver-major"]
    for name in ("api", *OPENTELEMETRY_EXPERIMENTAL_VERSIONS):
        assert ignored[f"@opentelemetry/{name}"] == ["version-update:semver-minor"]
    assert len(ignored) == len(OPENTELEMETRY_EXPERIMENTAL_VERSIONS) + 2


def test_dependabot_holds_lhci_below_the_fsl_licensed_release() -> None:
    manifest = json.loads(_read_text("frontend/package.json"))
    assert manifest["devDependencies"]["@lhci/cli"] == "^0.15.1"
    dependabot = yaml.safe_load(_read_text(".github/dependabot.yml"))
    (update,) = (
        update
        for update in dependabot["updates"]
        if update["package-ecosystem"] == "npm"
        and "/frontend" in update.get("directories", [])
    )
    lhci = [item for item in update["ignore"] if item["dependency-name"] == "@lhci/cli"]
    assert lhci == [{"dependency-name": "@lhci/cli", "versions": [">=0.16.0"]}]


def test_closed_emergency_constraints_keep_all_security_floors() -> None:
    pyproject = _read_toml("pyproject.toml")
    uv = pyproject["tool"]["uv"]
    assert uv["exclude-newer"] == "7 days"
    assert uv.get("exclude-newer-package", {}) == SEMVER_EXCLUDE_NEWER_PACKAGE
    assert "pyasn1>=0.6.5,<0.7" in uv["constraint-dependencies"]
    assert "semver==3.1.3" not in uv["constraint-dependencies"]
    assert "semver>=3.1.3,<4" in uv["constraint-dependencies"]
    assert "brotli>=1.2.1,<2" in uv["constraint-dependencies"]
    assert "pillow>=13.0.0,<14" in pyproject["project"]["dependencies"]
    assert "virtualenv>=21.14.13" in pyproject["dependency-groups"]["dev"]
