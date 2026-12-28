#!/usr/bin/env python3
"""Download, verify and lock the exact Alpine packages that the images pin.

Alpine withdraws old package revisions from its live index, so a Dockerfile that
pins ``apk add name=version`` stops building the day the revision is replaced.
This tool keeps verified copies instead (ADR-059). Run it in isolated mode:

    python -I scripts/quality/alpine_apk_mirror.py validate --manifest M
    python -I scripts/quality/alpine_apk_mirror.py image --manifest M
    python -I scripts/quality/alpine_apk_mirror.py fetch --manifest M --output DIR
    python -I scripts/quality/alpine_apk_mirror.py lock --manifest M [--write] [--all]

Trust model. Every package is downloaded only from the official Alpine mirror
over verified HTTPS, never through a redirect. It must match the byte size and
the sha256 digest recorded in the manifest. It must then pass ``apk verify``,
which checks Alpine's package signature against the signing keys shipped in the
digest-pinned base image that will install the package. There is no option to
skip, relax or replace that check, and nothing here accepts untrusted packages.
A failure removes all partial output, so the output directory either holds a
complete verified mirror or does not exist.
"""

from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import quote

SOURCE_HOST = "dl-cdn.alpinelinux.org"
SOURCE_PATH_PREFIX = "/alpine"
SCHEMA_VERSION = 1
ARCHITECTURES = ("x86_64", "aarch64")
REPOSITORIES = ("main", "community")
MAX_PACKAGE_BYTES = 64 * 1024 * 1024
MAX_MANIFEST_BYTES = 1024 * 1024
MAX_PROCESS_SECONDS = 600
DOWNLOAD_ATTEMPTS = 3
REQUEST_TIMEOUT_SECONDS = 60
TRANSIENT_STATUSES = frozenset({429, 500, 502, 503, 504})
VERIFY_USER = "65534:65534"
MIRROR_MOUNT = "/apk"
APK_KEYS_ROOT = "/usr/share/apk/keys"

_NAME = re.compile(r"[a-z0-9][a-z0-9+._-]{0,63}")
_VERSION = re.compile(r"[0-9][0-9A-Za-z._+~]{0,63}-r[0-9]{1,6}")
_SET_NAME = re.compile(r"[a-z0-9][a-z0-9-]{0,47}")
_BRANCH = re.compile(r"v3\.[0-9]{1,3}")
_DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
_BASE_IMAGE = re.compile(r"[a-z0-9][a-z0-9._/-]*:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}")
_IMAGE = re.compile(r"ghcr\.io/[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._/-]*")
_DOCKERFILE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._/-]*Dockerfile[A-Za-z0-9._-]*")
_GITHUB_REPOSITORY = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")
_COMMIT = re.compile(r"[0-9a-f]{40}")
_DIGITS = re.compile(r"[0-9]{1,18}")
_KEY_LINE = re.compile(r"([0-9a-f]{64})  ([A-Za-z0-9@._-]+\.pub)")
_RETRIEVALS = ("alpine-release-iso",)

CommandRunner = Callable[..., subprocess.CompletedProcess[str]]
Connector = Callable[[str], http.client.HTTPSConnection]
Sleeper = Callable[[float], None]


class MirrorError(Exception):
    """Raised when the manifest, a download or a verification is not trustworthy."""


@dataclass(frozen=True)
class FileSpec:
    """The pinned identity of one package file for one architecture."""

    digest: str
    size: int


@dataclass(frozen=True)
class Package:
    """One exact package revision of one set."""

    name: str
    version: str
    repository: str
    staged: bool
    files: Mapping[str, FileSpec]

    @property
    def file_name(self) -> str:
        return f"{self.name}-{self.version}.apk"


@dataclass(frozen=True)
class MirrorSet:
    """The packages that one Dockerfile stage installs from one Alpine branch."""

    name: str
    branch: str
    base_image: str
    dockerfile: str
    stage: int
    packages: tuple[Package, ...]


@dataclass(frozen=True)
class ExternalPin:
    """An exact pin that the image obtains by its own checksum-pinned route."""

    name: str
    version: str
    set_name: str
    retrieval: str
    reason: str
    digests: Mapping[str, str]


@dataclass(frozen=True)
class Manifest:
    """The validated single source of truth for the mirrored packages."""

    image: str
    architectures: tuple[str, ...]
    sets: tuple[MirrorSet, ...]
    external_pins: tuple[ExternalPin, ...]
    raw: bytes
    data: dict[str, Any]


# --------------------------------------------------------------------------
# Manifest
# --------------------------------------------------------------------------


def _unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise MirrorError(f"duplicate key in manifest: {key}")
        result[key] = value
    return result


def _object(
    value: Any, context: str, required: Sequence[str], optional: Sequence[str] = ()
) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise MirrorError(f"{context} must be an object")
    keys = set(value)
    missing = sorted(set(required) - keys)
    unknown = sorted(keys - set(required) - set(optional))
    if missing or unknown:
        raise MirrorError(f"{context} has missing {missing} or unknown {unknown} keys")
    return value


def _text(value: Any, context: str, pattern: re.Pattern[str]) -> str:
    if not isinstance(value, str) or pattern.fullmatch(value) is None:
        raise MirrorError(f"{context} is not a valid value")
    return value


def _file_spec(value: Any, context: str) -> FileSpec:
    spec = _object(value, context, ("digest", "size"))
    size = spec["size"]
    if isinstance(size, bool) or not isinstance(size, int):
        raise MirrorError(f"{context} size must be an integer")
    if not 1 <= size <= MAX_PACKAGE_BYTES:
        raise MirrorError(f"{context} size is out of range")
    return FileSpec(_text(spec["digest"], f"{context} digest", _DIGEST), size)


def _architectures(value: Any, context: str) -> tuple[str, ...]:
    if (
        not isinstance(value, list)
        or not value
        or any(item not in ARCHITECTURES for item in value)
        or len(set(value)) != len(value)
    ):
        raise MirrorError(f"{context} must list distinct supported architectures")
    return tuple(value)


def _package(
    value: Any, context: str, architectures: tuple[str, ...], *, require_files: bool
) -> Package:
    spec = _object(
        value,
        context,
        ("name", "version", "repository", "files"),
        ("staged",),
    )
    name = _text(spec["name"], f"{context} name", _NAME)
    version = _text(spec["version"], f"{context} version", _VERSION)
    repository = spec["repository"]
    if repository not in REPOSITORIES:
        raise MirrorError(f"{context} repository is not supported")
    staged = spec.get("staged", False)
    if staged is not True and staged is not False:
        raise MirrorError(f"{context} staged must be a boolean")
    raw_files = spec["files"]
    if not isinstance(raw_files, dict) or not set(raw_files) <= set(architectures):
        raise MirrorError(f"{context} files must be keyed by declared architectures")
    if require_files and set(raw_files) != set(architectures):
        raise MirrorError(f"{context} must pin every declared architecture")
    files = {
        arch: _file_spec(raw_files[arch], f"{context} {arch}")
        for arch in architectures
        if arch in raw_files
    }
    return Package(name, version, repository, staged, files)


def _mirror_set(
    name: str, value: Any, architectures: tuple[str, ...], *, require_files: bool
) -> MirrorSet:
    context = f"set {name}"
    spec = _object(value, context, ("branch", "base_image", "consumer", "packages"))
    consumer = _object(spec["consumer"], f"{context} consumer", ("dockerfile", "stage"))
    stage = consumer["stage"]
    if isinstance(stage, bool) or not isinstance(stage, int) or stage < 1:
        raise MirrorError(f"{context} consumer stage must be a positive integer")
    dockerfile = _text(consumer["dockerfile"], f"{context} dockerfile", _DOCKERFILE)
    if ".." in dockerfile.split("/"):
        raise MirrorError(f"{context} dockerfile must stay inside the repository")
    raw_packages = spec["packages"]
    if not isinstance(raw_packages, list) or not raw_packages:
        raise MirrorError(f"{context} must list packages")
    packages = tuple(
        _package(
            item,
            f"{context} package {index}",
            architectures,
            require_files=require_files,
        )
        for index, item in enumerate(raw_packages)
    )
    state_keys = [(package.name, package.staged) for package in packages]
    version_keys = [(package.name, package.version) for package in packages]
    sort_keys = [
        (package.name, package.staged, package.version) for package in packages
    ]
    if (
        len(set(state_keys)) != len(state_keys)
        or len(set(version_keys)) != len(version_keys)
        or sort_keys != sorted(sort_keys)
    ):
        raise MirrorError(
            f"{context} packages must have unique (name, staged) and "
            "(name, version) and be sorted by (name, staged, version)"
        )
    return MirrorSet(
        name=name,
        branch=_text(spec["branch"], f"{context} branch", _BRANCH),
        base_image=_text(spec["base_image"], f"{context} base_image", _BASE_IMAGE),
        dockerfile=dockerfile,
        stage=stage,
        packages=packages,
    )


def _external_pin(value: Any, index: int, set_names: set[str]) -> ExternalPin:
    context = f"external pin {index}"
    spec = _object(
        value, context, ("name", "version", "set", "retrieval", "reason", "digests")
    )
    if spec["set"] not in set_names:
        raise MirrorError(f"{context} names an unknown set")
    if spec["retrieval"] not in _RETRIEVALS:
        raise MirrorError(f"{context} retrieval is not supported")
    reason = spec["reason"]
    if not isinstance(reason, str) or not reason.strip():
        raise MirrorError(f"{context} must state why it is not mirrored")
    raw_digests = spec["digests"]
    if not isinstance(raw_digests, dict) or not raw_digests:
        raise MirrorError(f"{context} must pin digests")
    digests: dict[str, str] = {}
    for arch, digest in raw_digests.items():
        if arch not in ARCHITECTURES:
            raise MirrorError(f"{context} has an unsupported architecture")
        digests[arch] = _text(digest, f"{context} {arch} digest", _DIGEST)
    return ExternalPin(
        name=_text(spec["name"], f"{context} name", _NAME),
        version=_text(spec["version"], f"{context} version", _VERSION),
        set_name=spec["set"],
        retrieval=spec["retrieval"],
        reason=reason,
        digests=digests,
    )


def parse_manifest(raw: bytes, *, require_files: bool = True) -> Manifest:
    """Parse and strictly validate manifest bytes.

    ``require_files`` is false only for ``lock``, which fills in the digests.
    """
    if len(raw) > MAX_MANIFEST_BYTES:
        raise MirrorError("manifest is too large")
    try:
        data = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_object)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise MirrorError(f"manifest is not valid JSON: {error}") from error
    root = _object(
        data,
        "manifest",
        ("schema_version", "image", "architectures", "sets", "external_pins"),
    )
    if root["schema_version"] != SCHEMA_VERSION or isinstance(
        root["schema_version"], bool
    ):
        raise MirrorError("manifest schema_version is not supported")
    architectures = _architectures(root["architectures"], "manifest architectures")
    raw_sets = root["sets"]
    if not isinstance(raw_sets, dict) or not raw_sets:
        raise MirrorError("manifest must define sets")
    sets: list[MirrorSet] = []
    for name, value in raw_sets.items():
        _text(name, "set name", _SET_NAME)
        sets.append(
            _mirror_set(name, value, architectures, require_files=require_files)
        )
    raw_pins = root["external_pins"]
    if not isinstance(raw_pins, list):
        raise MirrorError("manifest external_pins must be a list")
    set_names = {item.name for item in sets}
    pins = tuple(
        _external_pin(item, index, set_names) for index, item in enumerate(raw_pins)
    )
    return Manifest(
        image=_text(root["image"], "manifest image", _IMAGE),
        architectures=architectures,
        sets=tuple(sets),
        external_pins=pins,
        raw=raw,
        data=data,
    )


def load_manifest(path: Path, *, require_files: bool = True) -> Manifest:
    """Read and validate the manifest file."""
    try:
        raw = path.read_bytes()
    except OSError as error:
        raise MirrorError(f"cannot read the manifest: {error.strerror}") from error
    return parse_manifest(raw, require_files=require_files)


def canonical_manifest_text(data: Mapping[str, Any]) -> str:
    """Return the one canonical serialization that the committed file must have."""
    return json.dumps(data, indent=2, ensure_ascii=False) + "\n"


def package_path(mirror_set: MirrorSet, package: Package, arch: str) -> str:
    """Return the only URL path this package may be downloaded from."""
    file_name = quote(package.file_name, safe="+~._-")
    return (
        f"{SOURCE_PATH_PREFIX}/{mirror_set.branch}/{package.repository}/{arch}/"
        f"{file_name}"
    )


# --------------------------------------------------------------------------
# Download
# --------------------------------------------------------------------------


def _default_connector(host: str) -> http.client.HTTPSConnection:
    return http.client.HTTPSConnection(host, timeout=REQUEST_TIMEOUT_SECONDS)


def download(
    path: str,
    *,
    expected_size: int | None,
    connect: Connector = _default_connector,
    sleep: Sleeper = time.sleep,
) -> bytes:
    """Fetch one file from the official mirror, or raise.

    Only HTTP 200 is accepted: a redirect or any other status fails, so the
    request can never leave the official host. Transient failures are retried a
    bounded number of times; a size mismatch is final.
    """
    limit = MAX_PACKAGE_BYTES if expected_size is None else expected_size
    last_reason = "no attempt was made"
    for attempt in range(1, DOWNLOAD_ATTEMPTS + 1):
        connection = connect(SOURCE_HOST)
        try:
            connection.request(
                "GET",
                path,
                headers={
                    "Accept-Encoding": "identity",
                    "User-Agent": "university-ecosystem-alpine-apk-mirror",
                },
            )
            response = connection.getresponse()
            status = response.status
            if status == 200:
                encoding = response.getheader("Content-Encoding")
                if encoding not in (None, "", "identity"):
                    raise MirrorError("the mirror answered with a content encoding")
                body = response.read(limit + 1)
                if len(body) > limit:
                    raise MirrorError("the mirror file is larger than allowed")
                declared = response.getheader("Content-Length")
                if declared is not None and declared != str(len(body)):
                    raise MirrorError("the mirror file is truncated")
                if expected_size is not None and len(body) != expected_size:
                    raise MirrorError("the mirror file size differs from the manifest")
                return body
            if status not in TRANSIENT_STATUSES:
                raise MirrorError(
                    f"the mirror answered HTTP {status}; the revision may be "
                    "withdrawn or never published"
                )
            last_reason = f"HTTP {status}"
        except (OSError, http.client.HTTPException) as error:
            last_reason = type(error).__name__
        finally:
            connection.close()
        if attempt < DOWNLOAD_ATTEMPTS:
            sleep(2.0**attempt)
    raise MirrorError(f"the mirror stayed unavailable after retries: {last_reason}")


def _sha256(body: bytes) -> str:
    return "sha256:" + hashlib.sha256(body).hexdigest()


# --------------------------------------------------------------------------
# Signature verification
# --------------------------------------------------------------------------


def _container_command(
    image: str, *arguments: str, mount: Path | None = None
) -> list[str]:
    command = [
        "docker",
        "run",
        "--rm",
        "--network",
        "none",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--user",
        VERIFY_USER,
    ]
    if mount is not None:
        command += [
            "--mount",
            f"type=bind,source={mount},target={MIRROR_MOUNT},readonly",
        ]
    return [*command, image, *arguments]


def _run(runner: CommandRunner, command: Sequence[str], operation: str) -> str:
    try:
        result = runner(
            list(command),
            check=False,
            capture_output=True,
            text=True,
            timeout=MAX_PROCESS_SECONDS,
        )
    except (OSError, subprocess.SubprocessError) as error:
        raise MirrorError(
            f"{operation} could not run: {type(error).__name__}"
        ) from error
    if result.returncode != 0:
        combined = (result.stdout or "") + (result.stderr or "")
        detail = " | ".join(line for line in combined.splitlines() if line.strip())
        raise MirrorError(f"{operation} failed: {detail[:400]}")
    # Only stdout is evidence: docker reports image pulls on stderr.
    return result.stdout or ""


def inspect_base_image(
    runner: CommandRunner, mirror_set: MirrorSet, arch: str
) -> dict[str, Any]:
    """Return the Alpine release, apk version and signing keys of the base image."""
    script = (
        "cat /etc/alpine-release && apk --version && "
        f"cd {APK_KEYS_ROOT}/{arch} && sha256sum ./*.pub"
    )
    output = _run(
        runner,
        _container_command(mirror_set.base_image, "sh", "-c", script),
        f"inspecting the base image of {mirror_set.name}",
    )
    lines = [line.strip() for line in output.splitlines() if line.strip()]
    if len(lines) < 3:
        raise MirrorError(f"the base image of {mirror_set.name} reported too little")
    release, apk_version, key_lines = lines[0], lines[1], lines[2:]
    if not release.startswith(mirror_set.branch[1:] + "."):
        raise MirrorError(
            f"the base image of {mirror_set.name} is Alpine {release}, "
            f"not branch {mirror_set.branch}"
        )
    keys: dict[str, str] = {}
    for line in key_lines:
        match = _KEY_LINE.fullmatch(line.replace("  ./", "  "))
        if match is None:
            raise MirrorError(f"unexpected key listing in {mirror_set.name}")
        keys[match.group(2)] = "sha256:" + match.group(1)
    return {"alpine_release": release, "apk_version": apk_version, "keys": keys}


def verify_files(
    runner: CommandRunner,
    mirror_set: MirrorSet,
    arch: str,
    directory: Path,
    file_names: Sequence[str],
) -> None:
    """Check every file's Alpine signature with ``apk verify`` or raise.

    The container has no network and a read-only mount, and apk trusts only the
    keys of the exact base image that installs the packages.
    """
    mounted = [f"{MIRROR_MOUNT}/{name}" for name in file_names]
    output = _run(
        runner,
        _container_command(
            mirror_set.base_image,
            "apk",
            "verify",
            "--keys-dir",
            f"{APK_KEYS_ROOT}/{arch}",
            *mounted,
            mount=directory,
        ),
        f"verifying the signatures of {mirror_set.name} {arch}",
    )
    reported = [line.strip() for line in output.splitlines() if line.strip()]
    expected = sorted(f"{path}: OK" for path in mounted)
    if sorted(reported) != expected:
        raise MirrorError(
            f"apk verify did not report exactly the expected packages for "
            f"{mirror_set.name} {arch}"
        )


# --------------------------------------------------------------------------
# Build and lock
# --------------------------------------------------------------------------


def _selected_architectures(
    manifest: Manifest, requested: Sequence[str] | None
) -> tuple[str, ...]:
    if not requested:
        return manifest.architectures
    unknown = sorted(set(requested) - set(manifest.architectures))
    if unknown:
        raise MirrorError(f"architectures {unknown} are not declared in the manifest")
    return tuple(arch for arch in manifest.architectures if arch in requested)


def _write_private_file(path: Path, content: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)
    path.chmod(0o644)


def _producer(environ: Mapping[str, str]) -> dict[str, str]:
    """Return the GitHub run identity, accepting only well-formed values."""
    fields = (
        ("repository", "GITHUB_REPOSITORY", _GITHUB_REPOSITORY),
        ("commit", "GITHUB_SHA", _COMMIT),
        ("run_id", "GITHUB_RUN_ID", _DIGITS),
        ("run_attempt", "GITHUB_RUN_ATTEMPT", _DIGITS),
    )
    producer: dict[str, str] = {}
    for key, variable, pattern in fields:
        value = environ.get(variable)
        if value is not None and pattern.fullmatch(value):
            producer[key] = value
    return producer


def _acquire(
    mirror_set: MirrorSet,
    package: Package,
    arch: str,
    *,
    connect: Connector,
    sleep: Sleeper,
    expected: FileSpec | None,
) -> tuple[bytes, FileSpec]:
    body = download(
        package_path(mirror_set, package, arch),
        expected_size=None if expected is None else expected.size,
        connect=connect,
        sleep=sleep,
    )
    found = FileSpec(_sha256(body), len(body))
    if expected is not None and found.digest != expected.digest:
        raise MirrorError(
            f"{mirror_set.name} {package.file_name} {arch} does not match the "
            "pinned sha256 digest"
        )
    return body, found


def build_mirror(
    manifest: Manifest,
    output: Path,
    *,
    architectures: Sequence[str] | None = None,
    connect: Connector = _default_connector,
    runner: CommandRunner = subprocess.run,
    sleep: Sleeper = time.sleep,
    environ: Mapping[str, str] | None = None,
    script_sha256: str = "",
) -> dict[str, Any]:
    """Download, pin-check and signature-verify every package, then publish them.

    The result is written to a sibling staging directory and renamed into place
    only after every check passed, so ``output`` is complete or absent.
    """
    selected = _selected_architectures(manifest, architectures)
    if output.exists() and (not output.is_dir() or any(output.iterdir())):
        raise MirrorError("the output directory must be absent or empty")
    output.parent.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=".alpine-apk-mirror-", dir=output.parent))
    try:
        staging.chmod(0o755)
        provenance_sets: dict[str, Any] = {}
        for mirror_set in manifest.sets:
            per_arch: dict[str, Any] = {}
            for arch in selected:
                directory = staging / "apk" / mirror_set.name / arch
                files: list[dict[str, Any]] = []
                for package in mirror_set.packages:
                    spec = package.files[arch]
                    body, found = _acquire(
                        mirror_set,
                        package,
                        arch,
                        connect=connect,
                        sleep=sleep,
                        expected=spec,
                    )
                    _write_private_file(directory / package.file_name, body)
                    files.append(
                        {
                            "name": package.name,
                            "version": package.version,
                            "repository": package.repository,
                            "staged": package.staged,
                            "file": package.file_name,
                            "url": f"https://{SOURCE_HOST}{package_path(mirror_set, package, arch)}",
                            "digest": found.digest,
                            "size": found.size,
                        }
                    )
                evidence = inspect_base_image(runner, mirror_set, arch)
                directory.chmod(0o755)
                verify_files(
                    runner,
                    mirror_set,
                    arch,
                    directory,
                    [item["file"] for item in files],
                )
                per_arch[arch] = {
                    **evidence,
                    "verified_with": "apk verify",
                    "files": files,
                }
            provenance_sets[mirror_set.name] = {
                "branch": mirror_set.branch,
                "base_image": mirror_set.base_image,
                "architectures": per_arch,
            }
        provenance = {
            "schema_version": SCHEMA_VERSION,
            "source_host": SOURCE_HOST,
            "manifest_sha256": _sha256(manifest.raw),
            "script_sha256": script_sha256,
            "producer": _producer(os.environ if environ is None else environ),
            "sets": provenance_sets,
        }
        _write_private_file(staging / "manifest.json", manifest.raw)
        _write_private_file(
            staging / "provenance.json",
            (json.dumps(provenance, indent=2, sort_keys=True) + "\n").encode("utf-8"),
        )
        if output.exists():
            output.rmdir()
        staging.replace(output)
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise
    return provenance


def lock_manifest(
    manifest: Manifest,
    *,
    architectures: Sequence[str] | None = None,
    recompute: bool = False,
    connect: Connector = _default_connector,
    runner: CommandRunner = subprocess.run,
    sleep: Sleeper = time.sleep,
) -> dict[str, Any]:
    """Return the manifest data with the missing digests and sizes filled in.

    Only entries without a pin for the selected architecture are downloaded, so a
    revision that Alpine has already withdrawn does not block a bump. With
    ``recompute`` every entry is downloaded again and its pin replaced, which
    proves that the pins still match upstream. The packages are still downloaded
    only from the official mirror and still pass ``apk verify`` before their
    digests are recorded, so a lock is never a way to pin an unsigned file.
    """
    selected = _selected_architectures(manifest, architectures)
    data = json.loads(json.dumps(manifest.data))
    with tempfile.TemporaryDirectory(prefix="alpine-apk-lock-") as scratch:
        for mirror_set in manifest.sets:
            for arch in selected:
                pending = [
                    package
                    for package in mirror_set.packages
                    if recompute or arch not in package.files
                ]
                if not pending:
                    continue
                directory = Path(scratch) / mirror_set.name / arch
                found: dict[tuple[str, str], FileSpec] = {}
                for package in pending:
                    body, spec = _acquire(
                        mirror_set,
                        package,
                        arch,
                        connect=connect,
                        sleep=sleep,
                        expected=None,
                    )
                    _write_private_file(directory / package.file_name, body)
                    found[(package.name, package.version)] = spec
                inspect_base_image(runner, mirror_set, arch)
                directory.chmod(0o755)
                verify_files(
                    runner,
                    mirror_set,
                    arch,
                    directory,
                    [package.file_name for package in pending],
                )
                for entry in data["sets"][mirror_set.name]["packages"]:
                    key = (entry["name"], entry["version"])
                    if key in found:
                        spec = found[key]
                        entry["files"][arch] = {
                            "digest": spec.digest,
                            "size": spec.size,
                        }
    for mirror_set in manifest.sets:
        for entry in data["sets"][mirror_set.name]["packages"]:
            entry["files"] = {
                arch: entry["files"][arch]
                for arch in manifest.architectures
                if arch in entry["files"]
            }
    return data


# --------------------------------------------------------------------------
# Command line
# --------------------------------------------------------------------------


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n", 1)[0])
    commands = parser.add_subparsers(dest="command", required=True)
    for name, help_text in (
        ("validate", "validate the manifest offline"),
        ("image", "print the GHCR image reference the manifest publishes to"),
        ("fetch", "download and verify every pinned package"),
        ("lock", "pin the digests of new entries after verifying the packages"),
    ):
        command = commands.add_parser(name, help=help_text)
        command.add_argument("--manifest", type=Path, required=True)
        if name in ("fetch", "lock"):
            command.add_argument(
                "--arch", action="append", choices=ARCHITECTURES, dest="architectures"
            )
        if name == "fetch":
            command.add_argument("--output", type=Path, required=True)
        if name == "lock":
            command.add_argument(
                "--write",
                action="store_true",
                help="rewrite the manifest instead of printing it",
            )
            command.add_argument(
                "--all",
                action="store_true",
                dest="recompute",
                help="download every entry again and replace its pin",
            )
    return parser


def _script_sha256() -> str:
    return _sha256(Path(__file__).read_bytes())


def main(
    argv: Sequence[str] | None = None,
    *,
    connect: Connector = _default_connector,
    runner: CommandRunner = subprocess.run,
    sleep: Sleeper = time.sleep,
    environ: Mapping[str, str] | None = None,
) -> int:
    """Run one command and return the process exit status."""
    arguments = _parser().parse_args(argv)
    try:
        manifest = load_manifest(
            arguments.manifest, require_files=arguments.command != "lock"
        )
        if arguments.command == "validate":
            count = sum(len(item.packages) for item in manifest.sets)
            print(f"manifest ok: {len(manifest.sets)} sets, {count} packages")
        elif arguments.command == "image":
            print(manifest.image)
        elif arguments.command == "fetch":
            build_mirror(
                manifest,
                arguments.output,
                architectures=arguments.architectures,
                connect=connect,
                runner=runner,
                sleep=sleep,
                environ=environ,
                script_sha256=_script_sha256(),
            )
            print(f"verified mirror written to {arguments.output}")
        else:
            data = lock_manifest(
                manifest,
                architectures=arguments.architectures,
                recompute=arguments.recompute,
                connect=connect,
                runner=runner,
                sleep=sleep,
            )
            text = canonical_manifest_text(data)
            if arguments.write:
                arguments.manifest.write_text(text, encoding="utf-8", newline="\n")
                print(f"manifest digests written to {arguments.manifest}")
            else:
                sys.stdout.write(text)
    except MirrorError as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
