"""Unit tests for the Alpine APK mirror tool; no network and no Docker are used."""

from __future__ import annotations

import copy
import hashlib
import http.client
import importlib.util
import json
import subprocess
import sys
from collections.abc import Callable, Sequence
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "quality" / "alpine_apk_mirror.py"
KEY_FILE = "alpine-devel@lists.alpinelinux.org-6165ee59.rsa.pub"
UNTRUSTED_FLAG = "--allow-" + "untrusted"
RUN_PROCESS = subprocess.run
RUNTIME_IMAGE = "caddy:2.11.7-alpine@sha256:" + "1" * 64
BUILDER_IMAGE = "golang:1.27.5-alpine3.24@sha256:" + "2" * 64


def _load_script() -> ModuleType:
    spec = importlib.util.spec_from_file_location("alpine_apk_mirror", SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


mirror = _load_script()


def _digest(body: bytes) -> str:
    return "sha256:" + hashlib.sha256(body).hexdigest()


def _body(name: str, version: str, arch: str) -> bytes:
    return f"fixture apk {name} {version} {arch}".encode()


def _manifest_data(architectures: Sequence[str] = ("x86_64",)) -> dict[str, Any]:
    def package(name: str, version: str) -> dict[str, Any]:
        return {
            "name": name,
            "version": version,
            "repository": "main",
            "files": {
                arch: {
                    "digest": _digest(_body(name, version, arch)),
                    "size": len(_body(name, version, arch)),
                }
                for arch in architectures
            },
        }

    return {
        "schema_version": 1,
        "image": "ghcr.io/example/repo/alpine-apk-mirror",
        "architectures": list(architectures),
        "sets": {
            "runtime-a": {
                "branch": "v3.23",
                "base_image": RUNTIME_IMAGE,
                "consumer": {"dockerfile": "services/caddy/Dockerfile", "stage": 2},
                "packages": [
                    package("busybox", "1.37.0-r34"),
                    package("musl", "1.2.5-r24"),
                ],
            },
            "builder-b": {
                "branch": "v3.24",
                "base_image": BUILDER_IMAGE,
                "consumer": {"dockerfile": "services/caddy/Dockerfile", "stage": 1},
                "packages": [package("git", "2.54.1-r0")],
            },
        },
        "external_pins": [
            {
                "name": "zlib",
                "version": "1.3.2-r1",
                "set": "runtime-a",
                "retrieval": "alpine-release-iso",
                "reason": "retrieved from an immutable release image",
                "digests": {"x86_64": "sha256:" + "3" * 64},
            }
        ],
    }


def _raw(data: dict[str, Any]) -> bytes:
    return mirror.canonical_manifest_text(data).encode("utf-8")


def _manifest(data: dict[str, Any] | None = None) -> Any:
    return mirror.parse_manifest(_raw(data or _manifest_data()))


class FakeResponse:
    def __init__(
        self, status: int, body: bytes = b"", headers: dict[str, str] | None = None
    ) -> None:
        self.status = status
        self._body = body
        self._headers = headers or {}

    def getheader(self, name: str) -> str | None:
        return self._headers.get(name)

    def read(self, amount: int) -> bytes:
        return self._body[:amount]


class FakeConnection:
    def __init__(self, network: FakeNetwork) -> None:
        self._network = network
        self._path = ""

    def request(self, method: str, path: str, headers: dict[str, str]) -> None:
        assert method == "GET"
        assert headers["Accept-Encoding"] == "identity"
        self._path = path
        self._network.requests.append(path)

    def getresponse(self) -> FakeResponse:
        outcome = self._network.outcome(self._path)
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    def close(self) -> None:
        self._network.closed += 1


class FakeNetwork:
    """Serve scripted answers; every package path defaults to its fixture body."""

    def __init__(self, data: dict[str, Any] | None = None) -> None:
        self.requests: list[str] = []
        self.hosts: list[str] = []
        self.closed = 0
        self.overrides: dict[str, list[Any]] = {}
        self.sleeps: list[float] = []
        self._bodies: dict[str, bytes] = {}
        manifest = _manifest(data)
        for mirror_set in manifest.sets:
            for package in mirror_set.packages:
                for arch in manifest.architectures:
                    path = mirror.package_path(mirror_set, package, arch)
                    self._bodies[path] = _body(package.name, package.version, arch)

    def outcome(self, path: str) -> Any:
        queue = self.overrides.get(path)
        if queue:
            return queue.pop(0) if len(queue) > 1 else queue[0]
        body = self._bodies[path]
        return FakeResponse(200, body, {"Content-Length": str(len(body))})

    def connect(self, host: str) -> FakeConnection:
        self.hosts.append(host)
        return FakeConnection(self)

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)


class FakeDocker:
    """Answer the two container commands the tool issues."""

    def __init__(
        self,
        *,
        release: str | None = None,
        verify_output: Callable[[list[str]], tuple[int, str]] | None = None,
        inspect_code: int = 0,
    ) -> None:
        self.commands: list[list[str]] = []
        self._release = release
        self._verify_output = verify_output
        self._inspect_code = inspect_code
        self.verified_files: list[list[str]] = []

    def __call__(
        self, command: list[str], **options: Any
    ) -> subprocess.CompletedProcess[str]:
        assert options["check"] is False
        assert options["capture_output"] is True
        assert options["timeout"] > 0
        self.commands.append(command)
        if "sh" in command:
            image = command[command.index("sh") - 1]
            release = self._release or (
                "3.23.6" if image.startswith("caddy") else "3.24.2"
            )
            keys = _digest(KEY_FILE.encode())[len("sha256:") :]
            stdout = f"{release}\napk-tools 3.0.8-r0, compiled for x86_64.\n"
            stdout += f"{keys}  ./{KEY_FILE}\n"
            return subprocess.CompletedProcess(command, self._inspect_code, stdout, "")
        names = [item for item in command if item.startswith("/apk/")]
        self.verified_files.append(names)
        if self._verify_output is not None:
            code, stdout = self._verify_output(names)
            return subprocess.CompletedProcess(command, code, stdout, "")
        return subprocess.CompletedProcess(
            command, 0, "".join(f"{name}: OK\n" for name in names), ""
        )


def _build(
    tmp_path: Path,
    *,
    data: dict[str, Any] | None = None,
    network: FakeNetwork | None = None,
    docker: Callable[..., Any] | None = None,
    environ: dict[str, str] | None = None,
) -> tuple[Path, FakeNetwork, Callable[..., Any], dict[str, Any]]:
    network = network or FakeNetwork(data)
    docker = docker or FakeDocker()
    output = tmp_path / "out"
    provenance = mirror.build_mirror(
        _manifest(data),
        output,
        connect=network.connect,
        runner=docker,
        sleep=network.sleep,
        environ=environ or {},
        script_sha256=_digest(b"script"),
    )
    return output, network, docker, provenance


# ---- manifest validation ---------------------------------------------------


def test_valid_manifest_is_parsed_with_its_pins() -> None:
    manifest = _manifest()

    assert manifest.architectures == ("x86_64",)
    assert [item.name for item in manifest.sets] == ["runtime-a", "builder-b"]
    runtime = manifest.sets[0]
    assert (runtime.branch, runtime.dockerfile, runtime.stage) == (
        "v3.23",
        "services/caddy/Dockerfile",
        2,
    )
    busybox = runtime.packages[0]
    assert busybox.file_name == "busybox-1.37.0-r34.apk"
    assert busybox.files["x86_64"].size == len(_body("busybox", "1.37.0-r34", "x86_64"))
    assert manifest.external_pins[0].name == "zlib"


def _first_package(data: dict[str, Any]) -> dict[str, Any]:
    return data["sets"]["runtime-a"]["packages"][0]


MUTATIONS: dict[str, Callable[[dict[str, Any]], object]] = {
    "unknown-root-key": lambda d: d.update(extra=1),
    "missing-root-key": lambda d: d.pop("image"),
    "schema-version": lambda d: d.update(schema_version=2),
    "schema-version-bool": lambda d: d.update(schema_version=True),
    "image-not-ghcr": lambda d: d.update(image="docker.io/example/mirror"),
    "architecture-unsupported": lambda d: d.update(architectures=["riscv64"]),
    "architecture-duplicate": lambda d: d.update(architectures=["x86_64", "x86_64"]),
    "architecture-empty": lambda d: d.update(architectures=[]),
    "no-sets": lambda d: d.update(sets={}),
    "set-name": lambda d: d["sets"].update({"Bad Name": d["sets"].pop("builder-b")}),
    "set-unknown-key": lambda d: d["sets"]["runtime-a"].update(extra=1),
    "branch": lambda d: d["sets"]["runtime-a"].update(branch="edge"),
    "base-image-tag-only": lambda d: d["sets"]["runtime-a"].update(
        base_image="caddy:2.11.7-alpine"
    ),
    "base-image-short-digest": lambda d: d["sets"]["runtime-a"].update(
        base_image="caddy:2.11.7-alpine@sha256:" + "1" * 63
    ),
    "stage-zero": lambda d: d["sets"]["runtime-a"]["consumer"].update(stage=0),
    "stage-bool": lambda d: d["sets"]["runtime-a"]["consumer"].update(stage=True),
    "dockerfile-traversal": lambda d: d["sets"]["runtime-a"]["consumer"].update(
        dockerfile="../outside/Dockerfile"
    ),
    "dockerfile-parent-segment": lambda d: d["sets"]["runtime-a"]["consumer"].update(
        dockerfile="services/../outside/Dockerfile"
    ),
    "dockerfile-name": lambda d: d["sets"]["runtime-a"]["consumer"].update(
        dockerfile="services/caddy/Caddyfile"
    ),
    "no-packages": lambda d: d["sets"]["runtime-a"].update(packages=[]),
    "package-order": lambda d: d["sets"]["runtime-a"]["packages"].reverse(),
    "package-duplicate": lambda d: d["sets"]["runtime-a"]["packages"].append(
        copy.deepcopy(d["sets"]["runtime-a"]["packages"][1])
    ),
    "package-name": lambda d: _first_package(d).update(name="../busybox"),
    "package-version": lambda d: _first_package(d).update(version="1.37.0"),
    "package-version-slash": lambda d: _first_package(d).update(
        version="1.37.0/../-r1"
    ),
    "package-repository": lambda d: _first_package(d).update(repository="testing"),
    "package-staged": lambda d: _first_package(d).update(staged="yes"),
    "package-unknown-key": lambda d: _first_package(d).update(extra=1),
    "files-missing-arch": lambda d: _first_package(d)["files"].clear(),
    "files-undeclared-arch": lambda d: _first_package(d)["files"].update(
        aarch64=copy.deepcopy(_first_package(d)["files"]["x86_64"])
    ),
    "digest-prefix": lambda d: _first_package(d)["files"]["x86_64"].update(
        digest="md5:" + "1" * 32
    ),
    "digest-uppercase": lambda d: _first_package(d)["files"]["x86_64"].update(
        digest="sha256:" + "A" * 64
    ),
    "size-zero": lambda d: _first_package(d)["files"]["x86_64"].update(size=0),
    "size-huge": lambda d: _first_package(d)["files"]["x86_64"].update(size=10**9),
    "size-bool": lambda d: _first_package(d)["files"]["x86_64"].update(size=True),
    "external-unknown-set": lambda d: d["external_pins"][0].update(set="nowhere"),
    "external-retrieval": lambda d: d["external_pins"][0].update(retrieval="curl"),
    "external-reason": lambda d: d["external_pins"][0].update(reason="  "),
    "external-no-digests": lambda d: d["external_pins"][0].update(digests={}),
    "external-arch": lambda d: d["external_pins"][0].update(
        digests={"mips": "sha256:" + "3" * 64}
    ),
    "external-digest": lambda d: d["external_pins"][0].update(
        digests={"x86_64": "sha256:zz"}
    ),
    "external-not-list": lambda d: d.update(external_pins={}),
}


@pytest.mark.parametrize("case", sorted(MUTATIONS))
def test_manifest_rejects_every_malformed_variant(case: str) -> None:
    changed = copy.deepcopy(_manifest_data())
    MUTATIONS[case](changed)

    with pytest.raises(mirror.MirrorError):
        mirror.parse_manifest(_raw(changed))


def test_manifest_rejects_duplicate_keys_and_bad_json() -> None:
    duplicated = b'{"schema_version": 1, "schema_version": 1}'
    oversized = b" " * (mirror.MAX_MANIFEST_BYTES + 1)

    for raw in (duplicated, b"{", b"\xff", b"[]", oversized):
        with pytest.raises(mirror.MirrorError):
            mirror.parse_manifest(raw)


def test_lock_mode_accepts_a_manifest_without_digests_but_fetch_mode_does_not() -> None:
    data = _manifest_data()
    for mirror_set in data["sets"].values():
        for package in mirror_set["packages"]:
            package["files"] = {}
    raw = _raw(data)

    assert mirror.parse_manifest(raw, require_files=False).sets
    with pytest.raises(mirror.MirrorError):
        mirror.parse_manifest(raw)


def test_load_manifest_reports_an_unreadable_file(tmp_path: Path) -> None:
    with pytest.raises(mirror.MirrorError, match="cannot read"):
        mirror.load_manifest(tmp_path / "missing.json")


def test_package_path_is_confined_to_the_pinned_branch_repository_and_arch() -> None:
    manifest = _manifest()
    runtime = manifest.sets[0]

    assert mirror.package_path(runtime, runtime.packages[0], "x86_64") == (
        "/alpine/v3.23/main/x86_64/busybox-1.37.0-r34.apk"
    )
    assert mirror.SOURCE_HOST == "dl-cdn.alpinelinux.org"


# ---- download --------------------------------------------------------------

BUSYBOX_PATH = "/alpine/v3.23/main/x86_64/busybox-1.37.0-r34.apk"


def _download(network: FakeNetwork, path: str, expected_size: int | None) -> bytes:
    return mirror.download(
        path,
        expected_size=expected_size,
        connect=network.connect,
        sleep=network.sleep,
    )


def test_download_returns_the_body_and_talks_only_to_the_official_host() -> None:
    network = FakeNetwork()
    body = _body("busybox", "1.37.0-r34", "x86_64")

    assert _download(network, BUSYBOX_PATH, len(body)) == body
    assert network.hosts == ["dl-cdn.alpinelinux.org"]
    assert network.closed == 1


@pytest.mark.parametrize("status", [301, 302, 307, 308, 403, 404, 410])
def test_download_never_follows_a_redirect_or_retries_a_final_status(
    status: int,
) -> None:
    network = FakeNetwork()
    network.overrides[BUSYBOX_PATH] = [
        FakeResponse(status, b"", {"Location": "https://evil.example/pkg.apk"})
    ]

    with pytest.raises(mirror.MirrorError, match=f"HTTP {status}"):
        _download(network, BUSYBOX_PATH, 10)

    assert network.requests == [BUSYBOX_PATH]
    assert network.hosts == ["dl-cdn.alpinelinux.org"]


def test_download_retries_transient_failures_a_bounded_number_of_times() -> None:
    body = _body("busybox", "1.37.0-r34", "x86_64")
    ok = FakeResponse(200, body, {"Content-Length": str(len(body))})
    network = FakeNetwork()
    network.overrides[BUSYBOX_PATH] = [
        FakeResponse(503),
        TimeoutError("slow"),
        http.client.IncompleteRead(b"x"),
        ok,
    ]

    with pytest.raises(mirror.MirrorError, match="stayed unavailable"):
        _download(network, BUSYBOX_PATH, len(body))
    assert len(network.requests) == mirror.DOWNLOAD_ATTEMPTS
    assert network.sleeps == [2.0, 4.0]

    network = FakeNetwork()
    network.overrides[BUSYBOX_PATH] = [FakeResponse(429), ok]
    assert _download(network, BUSYBOX_PATH, len(body)) == body
    assert network.sleeps == [2.0]


@pytest.mark.parametrize(
    ("response", "message"),
    [
        (FakeResponse(200, b"x" * 11), "larger than allowed"),
        (FakeResponse(200, b"x" * 9), "differs from the manifest"),
        (FakeResponse(200, b"x" * 10, {"Content-Length": "11"}), "truncated"),
        (
            FakeResponse(200, b"x" * 10, {"Content-Encoding": "gzip"}),
            "content encoding",
        ),
    ],
)
def test_download_rejects_unexpected_bodies(
    response: FakeResponse, message: str
) -> None:
    network = FakeNetwork()
    network.overrides[BUSYBOX_PATH] = [response]

    with pytest.raises(mirror.MirrorError, match=message):
        _download(network, BUSYBOX_PATH, 10)
    assert len(network.requests) == 1


def test_download_without_a_known_size_still_enforces_the_hard_limit() -> None:
    network = FakeNetwork()
    oversized = FakeResponse(200, b"x" * (mirror.MAX_PACKAGE_BYTES + 1))
    network.overrides[BUSYBOX_PATH] = [oversized]

    with pytest.raises(mirror.MirrorError, match="larger than allowed"):
        _download(network, BUSYBOX_PATH, None)

    network.overrides[BUSYBOX_PATH] = [
        FakeResponse(200, b"abc", {"Content-Length": "3"})
    ]
    assert _download(network, BUSYBOX_PATH, None) == b"abc"


def test_default_connector_builds_a_verified_https_connection() -> None:
    connection = mirror._default_connector("dl-cdn.alpinelinux.org")

    assert isinstance(connection, http.client.HTTPSConnection)
    assert connection.host == "dl-cdn.alpinelinux.org"
    assert connection.timeout == mirror.REQUEST_TIMEOUT_SECONDS


# ---- build -----------------------------------------------------------------


def test_build_writes_verified_files_manifest_and_provenance(tmp_path: Path) -> None:
    output, network, _, provenance = _build(
        tmp_path,
        environ={
            "GITHUB_REPOSITORY": "example/repo",
            "GITHUB_SHA": "a" * 40,
            "GITHUB_RUN_ID": "42",
            "GITHUB_RUN_ATTEMPT": "1",
            "GITHUB_EVENT_PATH": "ignored",
        },
    )

    runtime = output / "apk" / "runtime-a" / "x86_64"
    assert sorted(path.name for path in runtime.iterdir()) == [
        "busybox-1.37.0-r34.apk",
        "musl-1.2.5-r24.apk",
    ]
    assert (output / "apk" / "builder-b" / "x86_64" / "git-2.54.1-r0.apk").is_file()
    assert (output / "manifest.json").read_bytes() == _raw(_manifest_data())
    stored = json.loads((output / "provenance.json").read_text(encoding="utf-8"))
    assert stored == provenance
    assert provenance["source_host"] == "dl-cdn.alpinelinux.org"
    assert provenance["manifest_sha256"] == _digest(_raw(_manifest_data()))
    assert provenance["script_sha256"] == _digest(b"script")
    assert provenance["producer"] == {
        "repository": "example/repo",
        "commit": "a" * 40,
        "run_id": "42",
        "run_attempt": "1",
    }
    evidence = provenance["sets"]["runtime-a"]["architectures"]["x86_64"]
    assert evidence["verified_with"] == "apk verify"
    assert evidence["alpine_release"] == "3.23.6"
    assert evidence["keys"] == {KEY_FILE: _digest(KEY_FILE.encode())}
    assert [item["file"] for item in evidence["files"]] == [
        "busybox-1.37.0-r34.apk",
        "musl-1.2.5-r24.apk",
    ]
    first = evidence["files"][0]
    assert first["url"] == f"https://dl-cdn.alpinelinux.org{BUSYBOX_PATH}"
    assert first["digest"] == _digest(_body("busybox", "1.37.0-r34", "x86_64"))
    assert set(network.hosts) == {"dl-cdn.alpinelinux.org"}
    assert [p for p in tmp_path.iterdir()] == [output]


def test_build_verifies_in_the_pinned_base_image_without_network_or_privilege(
    tmp_path: Path,
) -> None:
    _, _, docker, _ = _build(tmp_path)

    verify = [command for command in docker.commands if "verify" in command]
    assert len(verify) == 2
    for command in docker.commands:
        assert command[:3] == ["docker", "run", "--rm"]
        assert command[command.index("--network") + 1] == "none"
        assert "--read-only" in command
        assert command[command.index("--cap-drop") + 1] == "ALL"
        assert "no-new-privileges" in command
        assert command[command.index("--user") + 1] == "65534:65534"
        assert UNTRUSTED_FLAG not in command
        assert not any("allow" in item for item in command)
    runtime = next(command for command in verify if RUNTIME_IMAGE in command)
    assert runtime[runtime.index("--keys-dir") + 1] == "/usr/share/apk/keys/x86_64"
    mount = runtime[runtime.index("--mount") + 1]
    assert mount.endswith(",target=/apk,readonly")
    assert "runtime-a" in mount
    assert runtime.index("--mount") < runtime.index(RUNTIME_IMAGE)
    assert runtime[runtime.index(RUNTIME_IMAGE) + 1 :][:2] == ["apk", "verify"]
    assert docker.verified_files[0] == [
        "/apk/busybox-1.37.0-r34.apk",
        "/apk/musl-1.2.5-r24.apk",
    ]


def test_build_covers_every_declared_architecture_and_honours_a_filter(
    tmp_path: Path,
) -> None:
    data = _manifest_data(("x86_64", "aarch64"))
    output, _, docker, _ = _build(tmp_path, data=data)

    assert (output / "apk" / "runtime-a" / "aarch64").is_dir()
    keys_dirs = {
        command[command.index("--keys-dir") + 1]
        for command in docker.commands
        if "--keys-dir" in command
    }
    assert keys_dirs == {"/usr/share/apk/keys/x86_64", "/usr/share/apk/keys/aarch64"}

    filtered_dir = tmp_path / "filtered"
    network = FakeNetwork(data)
    mirror.build_mirror(
        _manifest(data),
        filtered_dir,
        architectures=["aarch64"],
        connect=network.connect,
        runner=FakeDocker(),
        sleep=network.sleep,
        environ={},
    )
    assert (filtered_dir / "apk" / "runtime-a" / "aarch64").is_dir()
    assert not (filtered_dir / "apk" / "runtime-a" / "x86_64").exists()
    with pytest.raises(mirror.MirrorError, match="not declared"):
        mirror.build_mirror(
            _manifest(),
            tmp_path / "bad-arch",
            architectures=["aarch64"],
            connect=network.connect,
            runner=FakeDocker(),
            environ={},
        )


def test_build_rejects_a_digest_that_differs_from_the_pin(tmp_path: Path) -> None:
    network = FakeNetwork()
    wrong = b"x" * len(_body("busybox", "1.37.0-r34", "x86_64"))
    network.overrides[BUSYBOX_PATH] = [FakeResponse(200, wrong)]

    with pytest.raises(mirror.MirrorError, match="pinned sha256 digest"):
        _build(tmp_path, network=network)

    assert list(tmp_path.iterdir()) == []


def test_build_removes_everything_when_a_signature_is_rejected(
    tmp_path: Path,
) -> None:
    docker = FakeDocker(
        verify_output=lambda names: (1, f"{names[0]}: UNTRUSTED signature\n")
    )

    with pytest.raises(mirror.MirrorError, match="UNTRUSTED signature"):
        _build(tmp_path, docker=docker)

    assert list(tmp_path.iterdir()) == []


def test_build_fails_closed_when_apk_verify_omits_or_adds_a_package(
    tmp_path: Path,
) -> None:
    reporters: list[Callable[[list[str]], tuple[int, str]]] = [
        lambda names: (0, f"{names[0]}: OK\n"),
        lambda names: (0, "".join(f"{n}: OK\n" for n in names) + "extra: OK\n"),
        lambda names: (0, "".join(f"{n}: FAILED\n" for n in names)),
        lambda names: (0, ""),
    ]
    for reporter in reporters:
        with pytest.raises(mirror.MirrorError, match="exactly the expected"):
            _build(tmp_path, docker=FakeDocker(verify_output=reporter))
        assert list(tmp_path.iterdir()) == []


def test_build_rejects_a_base_image_of_the_wrong_alpine_branch(tmp_path: Path) -> None:
    with pytest.raises(mirror.MirrorError, match=r"not branch v3\.23"):
        _build(tmp_path, docker=FakeDocker(release="3.24.2"))

    assert list(tmp_path.iterdir()) == []


def test_build_reports_a_failing_or_missing_container_runtime(tmp_path: Path) -> None:
    with pytest.raises(mirror.MirrorError, match="inspecting the base image"):
        _build(tmp_path, docker=FakeDocker(inspect_code=125))

    def missing(command: list[str], **options: Any) -> Any:
        raise FileNotFoundError(command[0])

    with pytest.raises(mirror.MirrorError, match="could not run"):
        _build(tmp_path, docker=missing)

    def hangs(command: list[str], **options: Any) -> Any:
        raise subprocess.TimeoutExpired(command, 1)

    with pytest.raises(mirror.MirrorError, match="could not run"):
        _build(tmp_path, docker=hangs)
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize(
    "stdout",
    ["3.23.6\n", "3.23.6\napk-tools\nnot a key line\n", "3.23.6\napk-tools\n"],
)
def test_inspect_rejects_incomplete_or_malformed_reports(stdout: str) -> None:
    def runner(command: list[str], **options: Any) -> Any:
        return subprocess.CompletedProcess(command, 0, stdout, "")

    with pytest.raises(mirror.MirrorError):
        mirror.inspect_base_image(runner, _manifest().sets[0], "x86_64")


def test_build_refuses_a_non_empty_output_and_accepts_an_empty_one(
    tmp_path: Path,
) -> None:
    occupied = tmp_path / "out"
    occupied.mkdir()
    (occupied / "keep.txt").write_text("keep", encoding="utf-8")
    network = FakeNetwork()

    with pytest.raises(mirror.MirrorError, match="absent or empty"):
        mirror.build_mirror(
            _manifest(), occupied, connect=network.connect, runner=FakeDocker()
        )
    assert (occupied / "keep.txt").read_text(encoding="utf-8") == "keep"
    assert network.requests == []

    file_output = tmp_path / "file"
    file_output.write_text("x", encoding="utf-8")
    with pytest.raises(mirror.MirrorError, match="absent or empty"):
        mirror.build_mirror(
            _manifest(), file_output, connect=network.connect, runner=FakeDocker()
        )

    (occupied / "keep.txt").unlink()
    mirror.build_mirror(
        _manifest(),
        occupied,
        connect=network.connect,
        runner=FakeDocker(),
        sleep=network.sleep,
        environ={},
    )
    assert (occupied / "provenance.json").is_file()


def test_container_pull_noise_on_stderr_is_not_treated_as_evidence(
    tmp_path: Path,
) -> None:
    class NoisyDocker(FakeDocker):
        def __call__(
            self, command: list[str], **options: Any
        ) -> subprocess.CompletedProcess[str]:
            result = super().__call__(command, **options)
            result.stderr = "Unable to find image locally\nPulling from library/x\n"
            return result

    output, _, _, _ = _build(tmp_path, docker=NoisyDocker())

    assert (output / "provenance.json").is_file()


def test_producer_ignores_missing_or_malformed_github_values() -> None:
    assert mirror._producer({}) == {}
    assert mirror._producer(
        {
            "GITHUB_REPOSITORY": "no-slash",
            "GITHUB_SHA": "abc",
            "GITHUB_RUN_ID": "12x",
            "GITHUB_RUN_ATTEMPT": "3",
        }
    ) == {"run_attempt": "3"}


# ---- lock ------------------------------------------------------------------


def test_lock_all_recomputes_digests_after_verifying_the_signatures() -> None:
    data = _manifest_data()
    stale = copy.deepcopy(data)
    for mirror_set in stale["sets"].values():
        for package in mirror_set["packages"]:
            package["files"]["x86_64"] = {"digest": "sha256:" + "0" * 64, "size": 1}
    network = FakeNetwork(data)
    docker = FakeDocker()

    locked = mirror.lock_manifest(
        _manifest(stale),
        recompute=True,
        connect=network.connect,
        runner=docker,
        sleep=network.sleep,
    )

    assert locked == data
    assert {tuple(names) for names in docker.verified_files} == {
        ("/apk/busybox-1.37.0-r34.apk", "/apk/musl-1.2.5-r24.apk"),
        ("/apk/git-2.54.1-r0.apk",),
    }


def test_lock_pins_only_new_entries_so_a_withdrawn_revision_cannot_block_a_bump() -> (
    None
):
    data = _manifest_data()
    fresh = copy.deepcopy(data)
    _first_package(fresh)["files"] = {}
    network = FakeNetwork(data)
    # Alpine has already removed every revision that is pinned.
    for mirror_set in _manifest(data).sets:
        for package in mirror_set.packages:
            path = mirror.package_path(mirror_set, package, "x86_64")
            network.overrides[path] = [FakeResponse(404)]
    new_path = BUSYBOX_PATH
    body = _body("busybox", "1.37.0-r34", "x86_64")
    network.overrides[new_path] = [
        FakeResponse(200, body, {"Content-Length": str(len(body))})
    ]
    docker = FakeDocker()

    locked = mirror.lock_manifest(
        mirror.parse_manifest(_raw(fresh), require_files=False),
        connect=network.connect,
        runner=docker,
        sleep=network.sleep,
    )

    assert locked == data
    assert network.requests == [new_path]
    assert docker.verified_files == [["/apk/busybox-1.37.0-r34.apk"]]

    nothing_new = FakeNetwork(data)
    unchanged = mirror.lock_manifest(
        _manifest(data),
        connect=nothing_new.connect,
        runner=FakeDocker(),
        sleep=nothing_new.sleep,
    )
    assert unchanged == data
    assert nothing_new.requests == []


def test_lock_fills_a_new_package_and_never_pins_an_unverified_file() -> None:
    data = _manifest_data()
    fresh = copy.deepcopy(data)
    _first_package(fresh)["files"] = {}
    network = FakeNetwork(data)
    parsed = mirror.parse_manifest(_raw(fresh), require_files=False)

    locked = mirror.lock_manifest(
        parsed, connect=network.connect, runner=FakeDocker(), sleep=network.sleep
    )
    assert locked == data

    rejecting = FakeDocker(verify_output=lambda names: (1, "UNTRUSTED signature\n"))
    with pytest.raises(mirror.MirrorError):
        mirror.lock_manifest(
            parsed, connect=network.connect, runner=rejecting, sleep=network.sleep
        )


def test_lock_supports_an_architecture_filter() -> None:
    data = _manifest_data(("x86_64", "aarch64"))
    partial = copy.deepcopy(data)
    for mirror_set in partial["sets"].values():
        for package in mirror_set["packages"]:
            del package["files"]["aarch64"]
    network = FakeNetwork(data)

    locked = mirror.lock_manifest(
        mirror.parse_manifest(_raw(partial), require_files=False),
        architectures=["aarch64"],
        connect=network.connect,
        runner=FakeDocker(),
        sleep=network.sleep,
    )

    assert locked == data


# ---- command line ----------------------------------------------------------


def _write_manifest(tmp_path: Path, data: dict[str, Any] | None = None) -> Path:
    path = tmp_path / "manifest.json"
    path.write_bytes(_raw(data or _manifest_data()))
    return path


def test_main_validates_fetches_and_locks(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    path = _write_manifest(tmp_path)
    network = FakeNetwork()

    assert mirror.main(["validate", "--manifest", str(path)]) == 0
    assert "2 sets, 3 packages" in capsys.readouterr().out
    assert mirror.main(["image", "--manifest", str(path)]) == 0
    assert capsys.readouterr().out == "ghcr.io/example/repo/alpine-apk-mirror\n"

    output = tmp_path / "mirror"
    status = mirror.main(
        ["fetch", "--manifest", str(path), "--output", str(output)],
        connect=network.connect,
        runner=FakeDocker(),
        sleep=network.sleep,
        environ={},
    )
    assert status == 0
    provenance = json.loads((output / "provenance.json").read_text(encoding="utf-8"))
    assert provenance["script_sha256"] == _digest(SCRIPT.read_bytes())
    capsys.readouterr()

    status = mirror.main(
        ["lock", "--manifest", str(path)],
        connect=network.connect,
        runner=FakeDocker(),
        sleep=network.sleep,
    )
    assert status == 0
    assert capsys.readouterr().out == path.read_text(encoding="utf-8")

    status = mirror.main(
        ["lock", "--manifest", str(path), "--all"],
        connect=network.connect,
        runner=FakeDocker(),
        sleep=network.sleep,
    )
    assert status == 0
    assert capsys.readouterr().out == path.read_text(encoding="utf-8")

    path.write_text("{}", encoding="utf-8")
    assert mirror.main(["lock", "--manifest", str(path)]) == 1


def test_main_lock_write_rewrites_the_manifest_in_canonical_form(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    data = _manifest_data()
    fresh = copy.deepcopy(data)
    fresh["sets"]["builder-b"]["packages"][0]["files"] = {}
    path = _write_manifest(tmp_path, fresh)
    network = FakeNetwork(data)

    status = mirror.main(
        ["lock", "--manifest", str(path), "--write"],
        connect=network.connect,
        runner=FakeDocker(),
        sleep=network.sleep,
    )

    assert status == 0
    assert path.read_text(encoding="utf-8") == mirror.canonical_manifest_text(data)
    assert "digests written" in capsys.readouterr().out


def test_main_reports_failures_without_a_traceback(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    path = _write_manifest(tmp_path)
    network = FakeNetwork()
    network.overrides[BUSYBOX_PATH] = [FakeResponse(404)]

    status = mirror.main(
        ["fetch", "--manifest", str(path), "--output", str(tmp_path / "mirror")],
        connect=network.connect,
        runner=FakeDocker(),
        sleep=network.sleep,
        environ={},
    )

    captured = capsys.readouterr()
    assert status == 1
    assert captured.err.startswith("error: the mirror answered HTTP 404")
    assert "Traceback" not in captured.err
    assert not (tmp_path / "mirror").exists()


def test_command_line_has_no_option_that_skips_or_relaxes_verification() -> None:
    parser = mirror._parser()
    options: set[str] = set()
    pending = [parser]
    while pending:
        current = pending.pop()
        for action in current._actions:
            options.update(action.option_strings)
            choices = getattr(action, "choices", None)
            if isinstance(choices, dict):
                pending.extend(choices.values())

    assert options >= {"--manifest", "--output", "--write", "--arch"}
    forbidden = ("untrusted", "skip", "insecure", "no-verify", "force", "unsafe")
    assert not [o for o in options if any(word in o for word in forbidden)]
    with pytest.raises(SystemExit):
        mirror.main(["fetch", "--manifest", "m", "--output", "o", UNTRUSTED_FLAG])


def test_tool_never_passes_the_untrusted_flag_and_uses_one_official_host() -> None:
    source = SCRIPT.read_text(encoding="utf-8")

    assert "--allow" not in source
    assert source.count("dl-cdn.alpinelinux.org") == 1
    assert "urlopen" not in source
    assert "shell=True" not in source


def test_tool_runs_in_isolated_mode_from_the_command_line(tmp_path: Path) -> None:
    path = _write_manifest(tmp_path)

    result = RUN_PROCESS(
        [sys.executable, "-I", str(SCRIPT), "validate", "--manifest", str(path)],
        check=False,
        capture_output=True,
        text=True,
        cwd=tmp_path,
    )

    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "manifest ok: 2 sets, 3 packages"


def test_manifest_accepts_one_active_and_one_staged_revision_per_package() -> None:
    data = _manifest_data()
    packages = data["sets"]["runtime-a"]["packages"]
    staged_body = _body("busybox", "1.37.0-r35", "x86_64")
    staged_entry = {
        "name": "busybox",
        "version": "1.37.0-r35",
        "repository": "main",
        "staged": True,
        "files": {"x86_64": {"digest": _digest(staged_body), "size": len(staged_body)}},
    }
    packages.insert(1, staged_entry)

    parsed = mirror.parse_manifest(_raw(data))
    runtime = parsed.sets[0]
    assert [
        (package.name, package.version, package.staged) for package in runtime.packages
    ] == [
        ("busybox", "1.37.0-r34", False),
        ("busybox", "1.37.0-r35", True),
        ("musl", "1.2.5-r24", False),
    ]

    two_active = copy.deepcopy(data)
    two_active["sets"]["runtime-a"]["packages"][1]["staged"] = False
    with pytest.raises(mirror.MirrorError):
        mirror.parse_manifest(_raw(two_active))

    two_staged = copy.deepcopy(data)
    two_staged["sets"]["runtime-a"]["packages"][0]["staged"] = True
    with pytest.raises(mirror.MirrorError):
        mirror.parse_manifest(_raw(two_staged))

    same_version = copy.deepcopy(data)
    same_version["sets"]["runtime-a"]["packages"][1]["version"] = "1.37.0-r34"
    with pytest.raises(mirror.MirrorError):
        mirror.parse_manifest(_raw(same_version))

    wrong_order = copy.deepcopy(data)
    wrong_order["sets"]["runtime-a"]["packages"][:2] = reversed(
        wrong_order["sets"]["runtime-a"]["packages"][:2]
    )
    with pytest.raises(mirror.MirrorError):
        mirror.parse_manifest(_raw(wrong_order))


def test_lock_manifest_keeps_active_and_staged_same_name_digests_distinct() -> None:
    data = _manifest_data()
    staged_body = _body("busybox", "1.37.0-r35", "x86_64")
    staged_spec = {"digest": _digest(staged_body), "size": len(staged_body)}
    data["sets"]["runtime-a"]["packages"].insert(
        1,
        {
            "name": "busybox",
            "version": "1.37.0-r35",
            "repository": "main",
            "staged": True,
            "files": {"x86_64": staged_spec},
        },
    )
    active_spec = copy.deepcopy(data["sets"]["runtime-a"]["packages"][0]["files"])

    pending = copy.deepcopy(data)
    pending["sets"]["runtime-a"]["packages"][1]["files"] = {}
    network = FakeNetwork(data)
    locked_new = mirror.lock_manifest(
        mirror.parse_manifest(_raw(pending), require_files=False),
        connect=network.connect,
        runner=FakeDocker(),
        sleep=network.sleep,
    )
    assert locked_new["sets"]["runtime-a"]["packages"][0]["files"] == active_spec
    assert locked_new["sets"]["runtime-a"]["packages"][1]["files"] == {
        "x86_64": staged_spec
    }

    stale = copy.deepcopy(data)
    for entry in stale["sets"]["runtime-a"]["packages"][:2]:
        entry["files"]["x86_64"] = {"digest": "sha256:" + "0" * 64, "size": 1}
    recompute_network = FakeNetwork(data)
    locked_all = mirror.lock_manifest(
        _manifest(stale),
        recompute=True,
        connect=recompute_network.connect,
        runner=FakeDocker(),
        sleep=recompute_network.sleep,
    )
    assert locked_all["sets"]["runtime-a"]["packages"][0]["files"] == active_spec
    assert locked_all["sets"]["runtime-a"]["packages"][1]["files"] == {
        "x86_64": staged_spec
    }
