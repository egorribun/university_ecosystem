"""Supply-chain contracts for immutable external container references."""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest


def _find_repo_root() -> Path:
    current = Path(__file__).resolve().parent
    for parent in [current, *current.parents]:
        if (parent / "pyproject.toml").exists() and (parent / "k8s").exists():
            return parent
    return Path(__file__).resolve().parents[1]


ROOT = _find_repo_root()
if (
    not (ROOT / "k8s").exists()
    or not (ROOT / "charts").exists()
    or not (ROOT / "docker-compose.full.yml").exists()
):
    pytest.skip(  # QUALITY-123 @egorribun
        "repository asset tree not available (e.g. under mutmut isolation)",
        allow_module_level=True,
    )

_DIGEST_RE = re.compile(r"@sha256:[0-9a-f]{64}$")
_YAML_IMAGE_RE = re.compile(r"^\s*image:\s*['\"]?([^\s#'\"]+)", re.MULTILINE)


def _assert_digest_pinned(references: list[tuple[Path, str]]) -> None:
    unpinned = [
        f"{path.relative_to(ROOT)}: {reference}"
        for path, reference in references
        if not _DIGEST_RE.search(reference)
    ]
    assert not unpinned, "Mutable external container references:\n" + "\n".join(
        unpinned
    )


def test_all_static_compose_images_are_digest_pinned() -> None:
    references: list[tuple[Path, str]] = []
    for path in sorted(ROOT.glob("docker-compose*.yml")):
        for reference in _YAML_IMAGE_RE.findall(path.read_text(encoding="utf-8")):
            if "$" not in reference:
                references.append((path, reference))

    assert references, "No static Compose image references were discovered"
    _assert_digest_pinned(references)


def test_all_external_dockerfile_stages_are_digest_pinned() -> None:
    references: list[tuple[Path, str]] = []
    paths = {
        path
        for name in ("Dockerfile*", "*.Dockerfile")
        for path in (
            *ROOT.glob(name),
            *(ROOT / "containers").rglob(name),
            *(ROOT / "infrastructure").rglob(name),
            *(ROOT / "services").rglob(name),
        )
        if path.suffix != ".dockerignore"
    }
    for path in sorted(paths):
        stage_aliases: set[str] = set()
        for line in path.read_text(encoding="utf-8").splitlines():
            match = re.match(
                r"^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?",
                line,
                re.IGNORECASE,
            )
            if match is None:
                continue
            reference, alias = match.groups()
            # "scratch" is the reserved empty base, not an image that can be pinned.
            if reference not in {*stage_aliases, "scratch"} and "$" not in reference:
                references.append((path, reference))
            if alias:
                stage_aliases.add(alias)

    # Every image the project builds is read, not only the files under services.
    scanned = {path.relative_to(ROOT).as_posix() for path, _reference in references}
    assert {
        "backend.Dockerfile",
        "frontend.Dockerfile",
        "containers/quality/Dockerfile.performance-rust",
        "infrastructure/observability/alloy/Dockerfile.docker-log-proxy",
        "services/caddy/Dockerfile",
    } <= scanned
    _assert_digest_pinned(references)


def test_testcontainer_spicedb_is_the_image_that_compose_runs() -> None:
    pattern = re.compile(r"authzed/spicedb:[^\s\"']+")
    compose = set(
        pattern.findall((ROOT / "docker-compose.yml").read_text(encoding="utf-8"))
    )
    fixtures = set(
        pattern.findall((ROOT / "tests" / "conftest.py").read_text(encoding="utf-8"))
    )
    assert len(compose) == 1
    assert fixtures == compose


def test_static_kubernetes_images_are_digest_pinned() -> None:
    references: list[tuple[Path, str]] = []
    for path in sorted((ROOT / "k8s").rglob("*.yaml")):
        if "tests" in path.parts:
            continue
        for reference in _YAML_IMAGE_RE.findall(path.read_text(encoding="utf-8")):
            if "$" not in reference and "{{" not in reference and "*" not in reference:
                references.append((path, reference))

    assert references, "No static Kubernetes image references were discovered"
    _assert_digest_pinned(references)


@pytest.mark.parametrize(
    "path,pattern",
    [
        (
            ROOT / "tests" / "conftest.py",
            re.compile(
                r'(?:DockerContainer|PostgresContainer|RedisContainer)\(\s*["\']([^"\']+)',
                re.DOTALL,
            ),
        ),
        *[
            (
                path,
                re.compile(
                    r'(?:DockerContainer|PostgresContainer|RedisContainer)\(\s*["\']([^"\']+)',
                    re.DOTALL,
                ),
            )
            for path in sorted((ROOT / "tests" / "integration").glob("*.py"))
        ],
        *[
            (
                path,
                re.compile(
                    r'(?:tcnats|tcredis|tcminio)\.Run\(\s*[^,]+,\s*["\']([^"\']+)',
                    re.DOTALL,
                ),
            )
            for path in sorted((ROOT / "services").rglob("*_integration_test.go"))
        ],
    ],
    ids=lambda value: str(value.relative_to(ROOT)) if isinstance(value, Path) else None,
)
def test_testcontainer_images_are_digest_pinned(
    path: Path, pattern: re.Pattern[str]
) -> None:
    references = pattern.findall(path.read_text(encoding="utf-8"))
    if references:
        _assert_digest_pinned([(path, reference) for reference in references])


@pytest.mark.parametrize(
    "path,image_prefix",
    [
        (ROOT / "start-docker.ps1", "alpine:3.20"),
    ],
)
def test_scripted_external_images_are_digest_pinned(
    path: Path, image_prefix: str
) -> None:
    text = path.read_text(encoding="utf-8")
    match = re.search(rf"{re.escape(image_prefix)}@sha256:[0-9a-f]{{64}}", text)
    assert match is not None, (
        f"{path.relative_to(ROOT)} does not pin {image_prefix} by digest"
    )


@pytest.mark.parametrize(
    "path",
    [
        ROOT / "scripts" / "run-docker-visual-tests.sh",
        ROOT / "scripts" / "run-docker-visual-tests.ps1",
        ROOT / ".github" / "workflows" / "visual-baselines-linux.yml",
    ],
    ids=lambda path: path.name,
)
def test_visual_runner_images_match_locked_playwright_versions(path: Path) -> None:
    package = json.loads((ROOT / "frontend" / "package.json").read_text())
    locked = json.loads((ROOT / "frontend" / "package-lock.json").read_text())[
        "packages"
    ]
    versions = (
        {
            package["devDependencies"][name]
            for name in ("playwright", "@playwright/test")
        }
        | {
            locked[""]["devDependencies"][name]
            for name in ("playwright", "@playwright/test")
        }
        | {
            locked[f"node_modules/{name}"]["version"]
            for name in ("playwright", "@playwright/test", "playwright-core")
        }
    )
    assert len(versions) == 1, "Playwright manifest and lock versions must agree"
    (version,) = versions
    references = re.findall(
        r"mcr\.microsoft\.com/playwright:[^\s\\`]+",
        path.read_text(encoding="utf-8"),
    )
    assert len(references) == 1
    _assert_digest_pinned([(path, references[0])])
    assert references[0].split("@", 1)[0] == (
        f"mcr.microsoft.com/playwright:v{version}-noble"
    ), "The container's bundled browsers must match the locked Playwright driver"


def test_helm_backup_images_are_digest_pinned() -> None:
    values = (ROOT / "charts" / "university-ecosystem" / "values.yaml").read_text(
        encoding="utf-8"
    )
    references = re.findall(
        r'^\s*(?:postgresImage|s3ClientImage):\s*["\']([^"\']+)',
        values,
        re.MULTILINE,
    )
    assert len(references) == 2
    _assert_digest_pinned(
        [
            (ROOT / "charts" / "university-ecosystem" / "values.yaml", reference)
            for reference in references
        ]
    )
