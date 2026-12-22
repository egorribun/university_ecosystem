"""The Pillow advisory exception holds only while nothing we ship uses ImageMath.

``security/audit-allowlist.yaml`` accepts GHSA-rr9w-vmjp-9cg9 (CVE-2026-137940),
a crash in ``PIL.ImageMath`` with no fixed Pillow release, until 2027-01-15
(ADR-047). These checks fail as soon as its reason stops being true, so the
change that adds a use of ImageMath or moves Pillow has to remove the exception.
"""

from __future__ import annotations

import datetime as dt
import importlib.metadata
import re
import tomllib
from pathlib import Path
from typing import TYPE_CHECKING, Any

import pytest
import yaml
from packaging.markers import Marker
from packaging.utils import canonicalize_name

if TYPE_CHECKING:
    from collections.abc import Iterable, Iterator

REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
# The module, its C extension and every way of naming either of them.
IMAGEMATH = re.compile(rb"ImageMath|_imagingmath")
SOURCE_ROOTS = ("app", "scripts", "services", "alembic")
AFFECTED_VERSION = "13.0.0"
# Pillow's own definition of the module is the single accepted mention.
PILLOW_DEFINITION = "pillow: PIL/ImageMath.py"


def _lock_packages() -> list[dict[str, Any]]:
    lock = tomllib.loads((REPOSITORY_ROOT / "uv.lock").read_text(encoding="utf-8"))
    return lock["package"]


def _shipped_distributions() -> set[str]:
    """Every locked non-development dependency that applies on this platform."""

    packages: dict[str, list[dict[str, Any]]] = {}
    for package in _lock_packages():
        packages.setdefault(canonicalize_name(package["name"]), []).append(package)
    [project] = [p for p in _lock_packages() if p["source"] == {"virtual": "."}]
    pending = list(project["dependencies"])
    seen: set[tuple[str, tuple[str, ...]]] = set()
    while pending:
        dependency = pending.pop()
        marker = dependency.get("marker")
        if marker is not None and not Marker(marker).evaluate():
            continue
        name = canonicalize_name(dependency["name"])
        extras = tuple(sorted(dependency.get("extra", [])))
        if (name, extras) in seen:
            continue
        seen.add((name, extras))
        for package in packages[name]:
            pending.extend(package.get("dependencies", []))
            for extra in extras:
                pending.extend(package.get("optional-dependencies", {}).get(extra, []))
    return {name for name, _ in seen}


def _repository_sources(root: Path) -> Iterator[tuple[str, Path]]:
    for source_root in SOURCE_ROOTS:
        for path in (root / source_root).rglob("*.py"):
            yield path.relative_to(root).as_posix(), path


def _distribution_sources(name: str) -> Iterator[tuple[str, Path]]:
    # A locked dependency that is not installed cannot be checked: this raises.
    distribution = importlib.metadata.distribution(name)
    for entry in distribution.files or ():
        if entry.suffix == ".py":
            yield f"{name}: {entry.as_posix()}", Path(str(entry.locate()))


def _references(sources: Iterable[tuple[str, Path]]) -> list[str]:
    return sorted(
        label for label, path in sources if IMAGEMATH.search(path.read_bytes())
    )


def test_the_allowlist_holds_exactly_this_pillow_exception() -> None:
    policy = yaml.safe_load(
        (REPOSITORY_ROOT / "security/audit-allowlist.yaml").read_text(encoding="utf-8")
    )
    [entry] = policy["pip"]["advisories"]
    assert {key: value for key, value in entry.items() if key != "reason"} == {
        "id": "CVE-2026-137940",
        "package": "pillow",
        "owner": "egorribun",
        "expires": dt.date(2027, 1, 15),
    }
    assert "GHSA-rr9w-vmjp-9cg9" in entry["reason"]


def test_the_locked_and_installed_pillow_is_still_the_affected_release() -> None:
    locked = {p["version"] for p in _lock_packages() if p["name"] == "pillow"}
    assert locked == {AFFECTED_VERSION}
    assert importlib.metadata.version("pillow") == AFFECTED_VERSION


def test_no_repository_source_mentions_imagemath() -> None:
    sources = list(_repository_sources(REPOSITORY_ROOT))
    assert "app/utils/images.py" in {label for label, _ in sources}
    assert _references(sources) == []


def test_no_shipped_dependency_uses_imagemath() -> None:
    shipped = _shipped_distributions()
    assert {"pillow", "pillow-avif-plugin"} <= shipped
    references = [
        reference
        for name in sorted(shipped)
        for reference in _references(_distribution_sources(name))
    ]
    # Pillow is scanned too, so a lazy import inside PIL would show up here.
    assert references == [PILLOW_DEFINITION]


@pytest.mark.parametrize(
    "source",
    [
        "from PIL import ImageMath\n",
        "import PIL.ImageMath\n",
        "def evaluate():\n    from PIL.ImageMath import unsafe_eval\n",
        'importlib.import_module("PIL.ImageMath")\n',
        "from PIL import _imagingmath\n",
    ],
)
def test_any_way_of_importing_imagemath_is_found(source: str, tmp_path: Path) -> None:
    module = tmp_path / "app" / "lazy.py"
    module.parent.mkdir()
    module.write_text(source, encoding="utf-8")
    assert _references(_repository_sources(tmp_path)) == ["app/lazy.py"]


def test_other_pillow_imports_are_not_flagged(tmp_path: Path) -> None:
    module = tmp_path / "app" / "images.py"
    module.parent.mkdir()
    module.write_text("from PIL import Image, ImageChops, ImageOps\n", encoding="utf-8")
    assert _references(_repository_sources(tmp_path)) == []
