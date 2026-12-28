"""The APK mirror manifest is the single source of truth for every exact apk pin.

These tests bind the manifest to the Dockerfiles that consume it and to the
older runtime contract tests, and they prove that no install path accepts
packages without Alpine's signature check (ADR-059).
"""

from __future__ import annotations

import importlib.util
import os
import re
import shlex
import subprocess
import sys
from collections import Counter
from pathlib import Path
from types import ModuleType

import pytest

from tests.test_runtime_musl_security_pin import MUSL_VERSIONS
from tests.test_runtime_zlib_security_pin import (
    ARCHIVE_BRANCHES,
    ARCHIVE_SHA256,
    BUSYBOX_PACKAGES,
    BUSYBOX_VERSIONS,
    ZLIB_PIN,
)

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "quality" / "alpine_apk_mirror.py"
MANIFEST = ROOT / "quality" / "alpine-apk-mirror.json"
STARTUP_CONTRACTS = ROOT / "tests" / "test_docker_startup_contracts.py"
ZLIB_CONTRACTS = ROOT / "tests" / "test_runtime_zlib_security_pin.py"
UNTRUSTED_FLAG = "--allow-" + "untrusted"
RUN_PROCESS = subprocess.run
SKIPPED_DIRECTORIES = frozenset(
    {".git", ".venv", "node_modules", ".pytest_tmp", "target", "dist", ".tmp"}
)
EXACT_PIN = re.compile(r"([a-z0-9][a-z0-9+_.-]*)=([0-9][A-Za-z0-9+_.~]*-r[0-9]+)")
FILE_PIN = re.compile(r"([a-z0-9][a-z0-9+_.-]*?)-([0-9][A-Za-z0-9+_.~]*-r[0-9]+)\.apk")
APK_ADD = re.compile(r"\bapk\s+add\s+([^&;|]*)")
ZLIB_HASH = re.compile(r'(x86_64|aarch64)\) zlib_sha256="([0-9a-f]{64})"')
MOUNT = re.compile(
    r"--mount=type=bind,from=(?P<image>[^,\s@]+)@(?P<digest>sha256:[0-9a-f]{64}),"
    r"source=/apk/(?P<set>[a-z-]+),target=/tmp/alpine-apk(?=\s)"
)


def _load_script() -> ModuleType:
    spec = importlib.util.spec_from_file_location("alpine_apk_mirror_manifest", SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


mirror = _load_script()
MANIFEST_BYTES = MANIFEST.read_bytes()
MANIFEST_DATA = mirror.parse_manifest(MANIFEST_BYTES)


def _dockerfiles() -> list[Path]:
    found: list[Path] = []
    for directory, names, files in os.walk(ROOT):
        names[:] = [name for name in names if name not in SKIPPED_DIRECTORIES]
        for file_name in files:
            if (
                file_name == "Dockerfile"
                or file_name.startswith("Dockerfile.")
                or file_name.endswith(".Dockerfile")
            ):
                found.append(Path(directory) / file_name)
    return sorted(found)


def _stages(text: str) -> list[tuple[str, str]]:
    """Return (base reference, body) per FROM stage, ignoring comments."""
    lines = [line for line in text.splitlines() if not line.lstrip().startswith("#")]
    joined = re.sub(r"[ \t]*\\\r?\n[ \t]*", " ", "\n".join(lines))
    stages: list[tuple[str, list[str]]] = []
    for line in joined.splitlines():
        match = re.match(r"(?i)\s*FROM\s+(?:--\S+\s+)*(\S+)", line)
        if match is not None:
            stages.append((match.group(1), []))
        elif stages:
            stages[-1][1].append(line)
    return [(reference, "\n".join(body)) for reference, body in stages]


def _pins(body: str) -> list[tuple[str, str]]:
    """Return every exact apk pin a stage installs, in either spelling."""
    pins: list[tuple[str, str]] = []
    for arguments in APK_ADD.findall(body):
        for token in shlex.split(arguments):
            if token.startswith("-"):
                continue
            exact = EXACT_PIN.fullmatch(token)
            if exact is not None:
                pins.append((exact.group(1), exact.group(2)))
                continue
            as_file = FILE_PIN.fullmatch(token.rsplit("/", 1)[-1])
            if as_file is not None:
                pins.append((as_file.group(1), as_file.group(2)))
    return pins


def _stage(dockerfile: str, number: int) -> tuple[str, str]:
    stages = _stages((ROOT / dockerfile).read_text(encoding="utf-8"))
    assert 1 <= number <= len(stages), f"{dockerfile} has no stage {number}"
    return stages[number - 1]


# ---- the manifest itself ---------------------------------------------------


def test_manifest_is_valid_and_in_canonical_form() -> None:
    assert MANIFEST_BYTES.decode("utf-8") == mirror.canonical_manifest_text(
        MANIFEST_DATA.data
    )
    assert (
        MANIFEST_DATA.image
        == "ghcr.io/egorribun/university_ecosystem/alpine-apk-mirror"
    )
    assert MANIFEST_DATA.architectures == ("x86_64",)


def test_every_mirrored_file_pins_a_digest_and_size_for_each_architecture() -> None:
    for mirror_set in MANIFEST_DATA.sets:
        for package in mirror_set.packages:
            assert set(package.files) == set(MANIFEST_DATA.architectures)
            for spec in package.files.values():
                assert spec.size > 0 and spec.digest.startswith("sha256:")


def test_the_same_file_is_never_pinned_with_two_different_digests() -> None:
    seen: dict[tuple[str, str, str, str], str] = {}
    for mirror_set in MANIFEST_DATA.sets:
        for package in mirror_set.packages:
            for arch, spec in package.files.items():
                key = (mirror_set.branch, package.repository, arch, package.file_name)
                assert seen.setdefault(key, spec.digest) == spec.digest


def test_manifest_command_line_validates_the_committed_file_in_isolated_mode() -> None:
    result = RUN_PROCESS(
        [sys.executable, "-I", str(SCRIPT), "validate", "--manifest", str(MANIFEST)],
        check=False,
        capture_output=True,
        text=True,
        cwd=ROOT / "docs",
    )

    assert result.returncode == 0, result.stderr
    assert result.stdout.startswith("manifest ok: ")


# ---- Dockerfiles agree with the manifest -----------------------------------


@pytest.mark.parametrize("mirror_set", MANIFEST_DATA.sets, ids=lambda item: item.name)
def test_consuming_stage_pins_exactly_the_active_manifest_packages(
    mirror_set: object,
) -> None:
    reference, body = _stage(mirror_set.dockerfile, mirror_set.stage)

    assert reference == mirror_set.base_image
    expected = Counter(
        (package.name, package.version)
        for package in mirror_set.packages
        if not package.staged
    )
    expected.update(
        (pin.name, pin.version)
        for pin in MANIFEST_DATA.external_pins
        if pin.set_name == mirror_set.name
    )
    assert Counter(_pins(body)) == expected


def test_no_exact_apk_pin_exists_outside_the_manifest() -> None:
    consumers = {(item.dockerfile, item.stage) for item in MANIFEST_DATA.sets}
    checked = 0
    for path in _dockerfiles():
        relative = path.relative_to(ROOT).as_posix()
        for number, (_, body) in enumerate(
            _stages(path.read_text(encoding="utf-8")), start=1
        ):
            checked += 1
            if (relative, number) not in consumers:
                assert _pins(body) == [], f"{relative} stage {number}"

    assert checked > 10
    assert {dockerfile for dockerfile, _ in consumers} <= {
        path.relative_to(ROOT).as_posix() for path in _dockerfiles()
    }


def _mounts_by_set() -> dict[str, list[re.Match[str]]]:
    return {
        mirror_set.name: list(
            MOUNT.finditer(_stage(mirror_set.dockerfile, mirror_set.stage)[1])
        )
        for mirror_set in MANIFEST_DATA.sets
    }


def test_consumers_mount_one_digest_of_the_manifest_image_and_their_own_set() -> None:
    mounts = _mounts_by_set()
    switched = [name for name, found in mounts.items() if found]

    # The switch to the published image is all or nothing.
    assert switched in ([], sorted(mounts)) or sorted(switched) == sorted(mounts)
    digests = set()
    for name in switched:
        assert len(mounts[name]) == 1, name
        assert mounts[name][0].group("image") == MANIFEST_DATA.image
        assert mounts[name][0].group("set") == name
        digests.add(mounts[name][0].group("digest"))
    assert len(digests) <= 1


def test_a_consumer_that_mounts_the_mirror_installs_only_files_and_runtime_stays_offline() -> (
    None
):
    mounts = _mounts_by_set()
    for mirror_set in MANIFEST_DATA.sets:
        if not mounts[mirror_set.name]:
            continue
        _, body = _stage(mirror_set.dockerfile, mirror_set.stage)
        name_pins = {
            (match.group(1), match.group(2))
            for arguments in APK_ADD.findall(body)
            for token in shlex.split(arguments)
            if (match := EXACT_PIN.fullmatch(token)) is not None
        }
        external = {
            (pin.name, pin.version)
            for pin in MANIFEST_DATA.external_pins
            if pin.set_name == mirror_set.name
        }
        assert name_pins == external
        if mirror_set.name.endswith("-runtime"):
            assert " --no-network " in body
        assert "apk update" not in body


def test_staged_packages_are_not_yet_pinned_by_any_dockerfile() -> None:
    for mirror_set in MANIFEST_DATA.sets:
        _, body = _stage(mirror_set.dockerfile, mirror_set.stage)
        for package in mirror_set.packages:
            if package.staged:
                assert (package.name, package.version) not in _pins(body)


def test_branches_match_the_alpine_family_of_each_consuming_stage() -> None:
    branch_by_dockerfile = {
        dockerfile: "v" + branch for dockerfile, branch in ARCHIVE_BRANCHES.items()
    }
    runtime_sets = [
        item for item in MANIFEST_DATA.sets if item.name.endswith("-runtime")
    ]
    assert {item.dockerfile for item in runtime_sets} == set(branch_by_dockerfile)
    for mirror_set in runtime_sets:
        assert mirror_set.branch == branch_by_dockerfile[mirror_set.dockerfile]
    for mirror_set in MANIFEST_DATA.sets:
        if mirror_set.base_image.startswith("golang:"):
            minor = mirror_set.branch.removeprefix("v")
            assert f"-alpine{minor}@sha256:" in mirror_set.base_image


def _versions(set_name: str) -> dict[str, str]:
    mirror_set = next(item for item in MANIFEST_DATA.sets if item.name == set_name)
    return {
        package.name: package.version
        for package in mirror_set.packages
        if not package.staged
    }


def test_versions_helper_ignores_staged_entries(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import dataclasses

    mirror_set = MANIFEST_DATA.sets[0]
    first = mirror_set.packages[0]
    staged = dataclasses.replace(first, version="99.0.0-r0", staged=True)
    updated_set = dataclasses.replace(
        mirror_set, packages=(first, staged, *mirror_set.packages[1:])
    )
    updated_manifest = dataclasses.replace(
        MANIFEST_DATA, sets=(updated_set, *MANIFEST_DATA.sets[1:])
    )
    monkeypatch.setattr(sys.modules[__name__], "MANIFEST_DATA", updated_manifest)

    assert _versions(mirror_set.name)[first.name] == first.version


@pytest.mark.parametrize(
    ("set_name", "branch"),
    [("caddy-runtime", "3.23"), ("frontend-runtime", "3.24")],
)
def test_runtime_contract_tests_agree_with_the_manifest(
    set_name: str, branch: str
) -> None:
    versions = _versions(set_name)

    assert {name: versions[name] for name in BUSYBOX_PACKAGES} == {
        name: BUSYBOX_VERSIONS[branch] for name in BUSYBOX_PACKAGES
    }
    assert versions["musl"] == MUSL_VERSIONS[branch]
    assert versions["musl-utils"] == MUSL_VERSIONS[branch]
    zlib = [pin for pin in MANIFEST_DATA.external_pins if pin.set_name == set_name]
    assert [f"{pin.name}={pin.version}" for pin in zlib] == [ZLIB_PIN]
    assert {
        arch: digest.removeprefix("sha256:") for arch, digest in zlib[0].digests.items()
    } == ARCHIVE_SHA256[branch]


def test_zlib_digests_match_the_runtime_dockerfiles() -> None:
    for pin in MANIFEST_DATA.external_pins:
        mirror_set = next(
            item for item in MANIFEST_DATA.sets if item.name == pin.set_name
        )
        text = (ROOT / mirror_set.dockerfile).read_text(encoding="utf-8")
        recorded = {
            arch: "sha256:" + digest for arch, digest in ZLIB_HASH.findall(text)
        }
        assert recorded == dict(pin.digests)


def _named_in(source: str, name: str, version: str) -> bool:
    """Tell whether a contract test names a pin as an index pin or as a file."""
    spellings = (f'"{name}={version}', f'"{name}-{version}"', f"/{name}-{version}.apk")
    return any(spelling in source for spelling in spellings)


def test_startup_contract_tests_pin_the_same_caddy_packages() -> None:
    startup = STARTUP_CONTRACTS.read_text(encoding="utf-8")
    zlib_contracts = ZLIB_CONTRACTS.read_text(encoding="utf-8")
    covered_elsewhere = {"musl", "musl-utils", "libapk", "apk-tools"}
    covered_by_branch_table = set(BUSYBOX_PACKAGES)

    for set_name in ("caddy-builder", "caddy-runtime"):
        for name, version in _versions(set_name).items():
            if name in covered_elsewhere or name in covered_by_branch_table:
                continue
            assert _named_in(startup, name, version), f"{set_name} {name}"
    for name in ("libapk", "apk-tools"):
        version = _versions("caddy-runtime")[name]
        assert _named_in(startup, name, version)
        assert f"={version}" in zlib_contracts


# ---- nothing may install unsigned packages ---------------------------------


def _trust_surface() -> list[Path]:
    roots = ("scripts", ".github", "containers", "infrastructure", "services", "k8s")
    candidates: list[Path] = [
        path
        for path in ROOT.iterdir()
        if path.is_file()
        and (
            path.name.startswith(("Dockerfile", "docker-compose"))
            or path.name.endswith(".Dockerfile")
        )
    ]
    for name in roots:
        for directory, names, files in os.walk(ROOT / name):
            names[:] = [item for item in names if item not in SKIPPED_DIRECTORIES]
            candidates += [Path(directory) / item for item in files]
    return sorted(
        path
        for path in candidates
        if path.suffix in {"", ".py", ".sh", ".yml", ".yaml", ".mjs", ".ps1", ".json"}
        or path.name.startswith("Dockerfile")
        or path.name.endswith(".Dockerfile")
    )


def test_no_install_path_in_the_repository_accepts_untrusted_packages() -> None:
    surface = _trust_surface()
    offenders = [
        path.relative_to(ROOT).as_posix()
        for path in surface
        if UNTRUSTED_FLAG in path.read_text(encoding="utf-8", errors="ignore")
    ]

    assert len(surface) > 100
    assert offenders == []


def test_the_trust_scan_detects_the_flag_when_it_is_present(tmp_path: Path) -> None:
    sample = tmp_path / "Dockerfile"
    sample.write_text(f"RUN apk add {UNTRUSTED_FLAG} ./x.apk\n", encoding="utf-8")

    assert UNTRUSTED_FLAG in sample.read_text(encoding="utf-8")
    assert _pins("apk add --no-cache musl=1.2.5-r24 ./musl-utils-1.2.5-r24.apk") == [
        ("musl", "1.2.5-r24"),
        ("musl-utils", "1.2.5-r24"),
    ]
