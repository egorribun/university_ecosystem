"""Keep the CVE-2026-85091 zlib and CVE-2026-140044 BusyBox fixes in both final images."""

import re
import shlex
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
DOCKERFILES = (ROOT / "services/caddy/Dockerfile", ROOT / "frontend.Dockerfile")
ZLIB_PIN = "zlib=1.3.2-r1"
ARCHIVE_BRANCHES = {"services/caddy/Dockerfile": "3.23", "frontend.Dockerfile": "3.24"}
# ADR-059: the exact apk files come from the verified mirror image, mounted by
# digest, and are installed offline. The digest is whatever the Dockerfile pins.
MIRROR_IMAGE = "ghcr.io/egorribun/university_ecosystem/alpine-apk-mirror"
MIRROR_SETS = {"3.23": "caddy-runtime", "3.24": "frontend-runtime"}
_MIRROR_MOUNT = re.compile(
    r"RUN --mount=type=bind,from="
    + re.escape(MIRROR_IMAGE)
    + r"@sha256:[0-9a-f]{64},source=/apk/(?P<set>[a-z-]+),target=/tmp/alpine-apk "
)
_MIRROR_FILE = re.compile(
    r"(?P<directory>/tmp/alpine-apk)/\$\{zlib_arch\}/(?P<name>[a-z0-9][a-z0-9+_.-]*?)"
    r"-(?P<version>[0-9][a-zA-Z0-9+_.~]*-r[0-9]+)\.apk"
)


def mirror_file_token(package: str, version: str) -> str:
    """Return the Dockerfile spelling of one mirrored package file."""
    return f'"/tmp/alpine-apk/${{zlib_arch}}/{package}-{version}.apk"'


def mirror_pins(tokens: list[str]) -> list[str]:
    """Turn mirrored file tokens into ``name=version`` pins or raise."""
    pins: list[str] = []
    for token in tokens:
        match = _MIRROR_FILE.fullmatch(token)
        assert match is not None, "install only files of the verified mirror"
        pins.append(f"{match.group('name')}={match.group('version')}")
    return pins


def _strip_mirror_mounts(text: str) -> str:
    return _MIRROR_MOUNT.sub("RUN ", text)


# CVE-2025-60876/CVE-2026-124747/CVE-2026-38755: Alpine fixed BusyBox in a different
# revision per branch.
BUSYBOX_PACKAGES = ("busybox", "busybox-binsh", "ssl_client")
BUSYBOX_VERSIONS = {"3.23": "1.37.0-r34", "3.24": "1.37.0-r35"}
VULNERABLE_BUSYBOX_VERSIONS = {"3.23": "1.37.0-r33", "3.24": "1.37.0-r34"}
# SHA256 of the official, signed October 6 backports, not the moving APKINDEX.
ARCHIVE_SHA256 = {
    "3.23": {
        "x86_64": "ee62e1864c235901e2aa4d1868c7ae8f7cc5d0740a98c48a2525332eb4bfda73",
        "aarch64": "82d52fa82a46c73aae8b9f95d7f31a196137f3ce4a000980cdbbfc05c245e7bf",
    },
    "3.24": {
        "x86_64": "63aeea03c15a2f9018f81805cfc8aa926bdf5cd68921f22149c2fbb5d0ee9f47",
        "aarch64": "1f77a542ac6634761b9fe38d8bdca19b154071dcfa25432e73f2bc8a0740a33f",
    },
}

_CADDY_ARCHIVES = {
    "x86_64": ("16177152-16233356", 56205, 71303168),
    "aarch64": ("16326656-16380986", 54331, 94756864),
}

_STUB_LOG_GUARD = (
    "count=0\n"
    'if [ -f "$COMMAND_COUNT" ]; then IFS= read -r count < "$COMMAND_COUNT"; fi\n'
    '[ "$count" -lt 64 ] || exit 1\n'
    'printf "%s\\n" "$((count + 1))" > "$COMMAND_COUNT"\n'
)
_FRONTEND_ARCHIVE_COPY = (
    "COPY frontend/scripts/fetch-alpine-zlib-archive.mjs "
    "/tmp/fetch-alpine-zlib-archive.mjs"
)
_FRONTEND_ARCHIVE_CLEANUP = "&& rm /tmp/zlib.apk /tmp/fetch-alpine-zlib-archive.mjs"


def _archive_prefix(branch: str) -> str:
    hashes = ARCHIVE_SHA256[branch]
    if branch == "3.24":
        fetch = (
            " && attempt=1"
            ' && until timeout -s KILL 20 node /tmp/fetch-alpine-zlib-archive.mjs "$zlib_arch"; do'
            ' if [ "$attempt" -ge 3 ]; then exit 1; fi;'
            " attempt=$((attempt + 1));"
            " sleep 2 || exit 1;"
            " done"
        )
    else:
        fetch = (
            ' && case "$zlib_arch" in'
            ' x86_64) zlib_range="16177152-16233356"; zlib_size=56205; zlib_iso_size=71303168 ;;'
            ' aarch64) zlib_range="16326656-16380986"; zlib_size=54331; zlib_iso_size=94756864 ;;'
            " esac"
            ' && zlib_expected="206|bytes ${zlib_range}/${zlib_iso_size}|${zlib_size}|"'
            " && attempt=1"
            " && while :; do"
            " rm -f /tmp/zlib.apk || exit 1;"
            " if zlib_response=\"$(curl --fail --silent --show-error --proto '=https'"
            ' --connect-timeout 5 --max-time 20 --max-filesize "$zlib_size"'
            " --range \"$zlib_range\" --header 'Accept-Encoding: identity'"
            " --output /tmp/zlib.apk"
            " --write-out '%{http_code}|%header{content-range}|%header{content-length}|%header{content-encoding}'"
            ' "https://dl-cdn.alpinelinux.org/alpine/v3.23/releases/${zlib_arch}/alpine-virt-3.23.8-${zlib_arch}.iso")"'
            ' && { [ "$zlib_response" = "$zlib_expected" ] || [ "$zlib_response" = "${zlib_expected}identity" ]; }'
            ' && [ "$(wc -c < /tmp/zlib.apk)" -eq "$zlib_size" ]; then'
            " break;"
            " fi;"
            ' if [ "$attempt" -ge 3 ]; then echo "Unable to fetch the pinned Alpine archive" >&2; exit 1; fi;'
            " attempt=$((attempt + 1));"
            " sleep 2 || exit 1;"
            " done"
        )
    return (
        'RUN zlib_arch="$(apk --print-arch)"'
        ' && case "$zlib_arch" in'
        f' x86_64) zlib_sha256="{hashes["x86_64"]}" ;;'
        f' aarch64) zlib_sha256="{hashes["aarch64"]}" ;;'
        ' *) echo "Unsupported zlib architecture: $zlib_arch" >&2; exit 1 ;;'
        " esac"
        f"{fetch}"
        " && printf '%s  %s\\n' \"$zlib_sha256\" /tmp/zlib.apk | sha256sum -c -"
    )


def _runtime_runs(source: str) -> list[str]:
    runtime = re.split(r"(?im)^FROM[ \t]+", source)[-1]
    runtime = _strip_mirror_mounts(re.sub(r"[ \t]*\\\r?\n[ \t]*", " ", runtime))
    return [line for line in runtime.splitlines() if line.startswith("RUN ")]


def _archive_shell(run: str, branch: str) -> str:
    assert run.startswith(_archive_prefix(branch))
    return run[4:]


def _run_archive_shell(
    run: str, env: dict[str, str]
) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(
            ["/bin/sh"],
            input=run,
            env=env,
            capture_output=True,
            text=True,
            check=False,
            timeout=5,
        )
    except subprocess.TimeoutExpired:
        pytest.fail(
            "archive shell exceeded the 5-second harness timeout", pytrace=False
        )


def _assert_runtime_zlib_pin(source: str, archive_branch: str | None = None) -> None:
    """Require the repository's single, fail-closed runtime APK install form."""
    stages = re.split(r"(?im)^FROM[ \t]+", source)
    assert len(stages) > 1, "missing Docker runtime stage"
    runtime = re.sub(r"[ \t]*\\\r?\n[ \t]*", " ", stages[-1])
    if archive_branch is not None:
        mounts = list(_MIRROR_MOUNT.finditer(runtime))
        assert len(mounts) == 1, "mount the verified mirror exactly once"
        assert mounts[0].group("set") == MIRROR_SETS[archive_branch], (
            "mount the mirror set of this Alpine branch"
        )
        runtime = _strip_mirror_mounts(runtime)
        # The shell prelude is intentionally exact. Do not generalize this into
        # a permissive shell parser or bless a different download/checksum flow.
        prefix = _archive_prefix(archive_branch)
        archive_runs = [
            line for line in runtime.splitlines() if line.startswith(prefix)
        ]
        assert len(archive_runs) == 1, "require the reviewed signed-archive prelude"
        archive_run = archive_runs[0]
        assert archive_run.startswith(prefix + " && apk ")
        assert archive_run.count("&& rm /tmp/zlib.apk") == 1, (
            "remove the verified archive"
        )
        if archive_branch == "3.24":
            assert runtime.splitlines().count(_FRONTEND_ARCHIVE_COPY) == 1, (
                "copy the exact frontend archive helper once"
            )
            assert f"{_FRONTEND_ARCHIVE_COPY}\n{archive_run}" in runtime, (
                "copy the helper immediately before the archive run"
            )
            assert archive_run.endswith(_FRONTEND_ARCHIVE_CLEANUP), (
                "remove both the verified archive and helper after installation"
            )
        runtime = runtime.replace(archive_run, "RUN " + archive_run[len(prefix) + 4 :])
    installs: list[list[str]] = []
    user_selected = False
    for line in runtime.splitlines():
        line = line.lstrip()
        if re.match(r"(?i)^USER[ \t]+", line):
            user_selected = True
        if not re.match(r"(?i)^RUN[ \t]+", line):
            continue
        lexer = shlex.shlex(line[4:], posix=True, punctuation_chars=True)
        lexer.whitespace_split = True
        tokens = list(lexer)
        if "apk" not in tokens:
            continue
        # This is a deliberately narrow source contract, not a shell evaluator.
        # Only && chains preserve installation failure as the RUN exit status.
        assert not user_selected, "APK installation must precede USER"
        assert all(
            not re.fullmatch(r"[();<>|&]+", token) or token == "&&" for token in tokens
        ), "APK install must use a fail-closed && chain"
        command: list[str] = []
        for token in [*tokens, "&&"]:
            if token == "&&":
                if "apk" in command:
                    if command == ["apk", "update"]:
                        assert archive_branch is None, "install offline: no apk update"
                        assert not installs, "APK updates must precede installation"
                    else:
                        if archive_branch is None:
                            assert command[:3] == ["apk", "add", "--no-cache"], (
                                "use only apk add --no-cache with the exact zlib backport"
                            )
                            packages = command[3:]
                        else:
                            assert command[:4] == [
                                "apk",
                                "add",
                                "--no-cache",
                                "--no-network",
                            ], "install offline from the verified mirror only"
                            packages = command[4:]
                            assert (
                                " ".join(packages[-2:]) == "zlib=1.3.2-r1 /tmp/zlib.apk"
                            ), (
                                "install the verified local archive, not only the moving index"
                            )
                            packages = [
                                *mirror_pins(packages[:-2]),
                                packages[-2],
                            ]
                        assert packages and all(
                            re.fullmatch(
                                r"[a-z0-9][a-z0-9+_.-]*=[0-9][a-zA-Z0-9+_.-]*", package
                            )
                            for package in packages
                        ), (
                            "install only exact package pins, including the exact zlib backport"
                        )
                        installs.append(packages)
                command = []
            else:
                command.append(token)
    assert len(installs) == 1, "final runtime must install the exact zlib backport once"
    assert installs[0].count(ZLIB_PIN) == 1, (
        "final runtime must install the exact zlib backport"
    )
    assert [package for package in installs[0] if package.startswith("zlib=")] == [
        ZLIB_PIN
    ], "do not introduce a second zlib package selection"
    if archive_branch == "3.23":
        for package in ("libapk", "apk-tools"):
            assert [pin for pin in installs[0] if pin.startswith(f"{package}=")] == [
                f"{package}=3.0.13-r0"
            ], f"install the reviewed Caddy {package} version exactly once"
    if archive_branch is not None:
        for package in BUSYBOX_PACKAGES:
            assert [pin for pin in installs[0] if pin.startswith(f"{package}=")] == [
                f"{package}={BUSYBOX_VERSIONS[archive_branch]}"
            ], f"install the fixed {package} for Alpine {archive_branch} exactly once"


@pytest.mark.parametrize(
    "dockerfile", DOCKERFILES, ids=lambda path: path.relative_to(ROOT).as_posix()
)
def test_final_production_image_installs_fixed_zlib(dockerfile: Path) -> None:
    _assert_runtime_zlib_pin(
        dockerfile.read_text(encoding="utf-8"),
        ARCHIVE_BRANCHES[dockerfile.relative_to(ROOT).as_posix()],
    )


@pytest.mark.parametrize("package", ["libapk", "apk-tools"])
@pytest.mark.parametrize("replacement", ["3.0.11-r0", "3.0.12-r0", "", None])
def test_caddy_runtime_rejects_changed_apk_tools_pins(
    package: str, replacement: str | None
) -> None:
    source = (ROOT / "services/caddy/Dockerfile").read_text(encoding="utf-8")
    pin = mirror_file_token(package, "3.0.13-r0")
    assert source.count(pin) == 1
    if replacement is None:
        altered_pin = ""
    elif replacement:
        altered_pin = mirror_file_token(package, replacement)
    else:
        altered_pin = package
    with pytest.raises(AssertionError):
        _assert_runtime_zlib_pin(source.replace(pin, altered_pin), "3.23")


@pytest.mark.parametrize(
    "dockerfile", DOCKERFILES, ids=lambda path: path.relative_to(ROOT).as_posix()
)
@pytest.mark.parametrize("package", BUSYBOX_PACKAGES)
@pytest.mark.parametrize(
    "replacement",
    ["missing", "unversioned", "vulnerable", "wrong-branch", "mutable", "duplicate"],
)
def test_runtime_rejects_changed_busybox_pins(
    dockerfile: Path, package: str, replacement: str
) -> None:
    source = dockerfile.read_text(encoding="utf-8")
    branch = ARCHIVE_BRANCHES[dockerfile.relative_to(ROOT).as_posix()]
    pin = mirror_file_token(package, BUSYBOX_VERSIONS[branch])
    other_branch = {"3.23": "3.24", "3.24": "3.23"}[branch]
    substitutions = {
        "missing": "",
        "unversioned": package,
        "vulnerable": mirror_file_token(package, VULNERABLE_BUSYBOX_VERSIONS[branch]),
        "wrong-branch": mirror_file_token(package, BUSYBOX_VERSIONS[other_branch]),
        "mutable": f"{package}>={BUSYBOX_VERSIONS[branch]}",
        "duplicate": f"{pin} {pin}",
    }
    assert source.count(pin) == 1
    with pytest.raises(AssertionError):
        _assert_runtime_zlib_pin(
            source.replace(pin, substitutions[replacement]), branch
        )


@pytest.mark.parametrize(
    "dockerfile", DOCKERFILES, ids=lambda path: path.relative_to(ROOT).as_posix()
)
@pytest.mark.parametrize("location", ["builder", "comment", "echo"])
def test_runtime_rejects_busybox_pins_outside_the_install(
    dockerfile: Path, location: str
) -> None:
    source = dockerfile.read_text(encoding="utf-8")
    branch = ARCHIVE_BRANCHES[dockerfile.relative_to(ROOT).as_posix()]
    pins = [
        mirror_file_token(package, BUSYBOX_VERSIONS[branch])
        for package in BUSYBOX_PACKAGES
    ]
    for pin in pins:
        assert source.count(pin) == 1
        source = source.replace(pin, "")
    fake = {
        "builder": "FROM node AS fake\nRUN apk add --no-cache " + " ".join(pins) + "\n",
        "comment": "# " + " ".join(pins) + "\n",
        "echo": "RUN echo '" + " ".join(pins) + "'\n",
    }[location]
    altered = fake + source if location == "builder" else source + "\n" + fake
    with pytest.raises(AssertionError):
        _assert_runtime_zlib_pin(altered, branch)


@pytest.mark.parametrize(
    "dockerfile", DOCKERFILES, ids=lambda path: path.relative_to(ROOT).as_posix()
)
@pytest.mark.parametrize("replacement", ["zlib=1.3.2-r0", "zlib", "zlib>=1.3.2-r1", ""])
def test_runtime_contract_rejects_vulnerable_or_mutable_zlib(
    dockerfile: Path, replacement: str
) -> None:
    source = dockerfile.read_text(encoding="utf-8")
    assert source.count(ZLIB_PIN) == 1
    with pytest.raises(AssertionError):
        _assert_runtime_zlib_pin(
            source.replace(ZLIB_PIN, replacement),
            ARCHIVE_BRANCHES[dockerfile.relative_to(ROOT).as_posix()],
        )


@pytest.mark.parametrize(
    "source",
    [
        "FROM node AS base\nRUN apk add --no-cache zlib=1.3.2-r1\nFROM node AS runtime\n",
        "FROM node\n# RUN apk add --no-cache zlib=1.3.2-r1\n",
        'FROM node\nRUN echo "apk add --no-cache zlib=1.3.2-r1"\n',
        "FROM node\nUSER 10001:10001\nRUN apk add --no-cache zlib=1.3.2-r1\n",
        "FROM node\nRUN apk add --no-cache zlib=1.3.2-r1 || true\n",
        "FROM node\nRUN apk add --no-cache --allow-untrusted zlib=1.3.2-r1\n",
        "FROM node\nRUN apk add zlib=1.3.2-r1\n",
        "FROM node\nRUN apk add --no-cache zlib=1.3.2-r1; true\n",
        "FROM node\nRUN apk add --no-cache zlib=1.3.2-r1 | cat\n",
        "FROM node\nRUN apk add --no-cache --simulate zlib=1.3.2-r1\n",
        "FROM node\nRUN apk add --no-cache -s zlib=1.3.2-r1\n",
        "FROM node\nRUN apk add --no-cache --root /tmp/apk-root zlib=1.3.2-r1\n",
        "FROM node\nRUN apk --root /tmp/apk-root add --no-cache zlib=1.3.2-r1\n",
        "FROM node\nRUN apk add --no-cache zlib=1.3.2-r1\nRUN apk add --no-cache zlib=1.3.2-r0\n",
        "FROM node\nRUN apk add --no-cache zlib=1.3.2-r1 && apk add --no-cache zlib=1.3.2-r0\n",
        "FROM node\nRUN apk add --no-cache zlib=1.3.2-r1\nUSER 0\nRUN apk add --no-cache zlib=1.3.2-r0\n",
        "FROM node\nRUN apk add --no-cache zlib=1.3.2-r1\nRUN apk del zlib\n",
        "FROM node\nRUN apk add --no-cache zlib=1.3.2-r1\nRUN apk upgrade\n",
        "FROM node\nRUN apk add --no-cache zlib=1.3.2-r1 zlib=1.3.2-r0\n",
    ],
    ids=[
        "builder-only",
        "comment",
        "echo",
        "after-user",
        "fail-open",
        "untrusted",
        "cached",
        "masked-by-semicolon",
        "masked-by-pipeline",
        "simulate",
        "simulate-short-option",
        "alternate-root",
        "alternate-root-global-option",
        "later-downgrade",
        "chained-downgrade",
        "downgrade-after-user",
        "later-remove",
        "later-unpinned-upgrade",
        "conflicting-zlib-selection",
    ],
)
def test_runtime_contract_rejects_ineffective_or_unsafe_installs(source: str) -> None:
    with pytest.raises(AssertionError):
        _assert_runtime_zlib_pin(source)


@pytest.mark.parametrize(
    "run",
    [
        "RUN apk add --no-cache 'zlib=1.3.2-r1'",
        "RUN apk update && apk add --no-cache zlib=1.3.2-r1 && echo done",
        "RUN apk add --no-cache \\\n  zlib=1.3.2-r1 \\\n  curl=8.23.0-r0",
    ],
    ids=["quoted-pin", "chained-install", "multiline-install"],
)
def test_runtime_contract_accepts_repository_install_forms(run: str) -> None:
    _assert_runtime_zlib_pin(f"FROM node AS runtime\n{run}\nUSER 10001:10001\n")


@pytest.mark.parametrize(
    "dockerfile", DOCKERFILES, ids=lambda path: path.relative_to(ROOT).as_posix()
)
@pytest.mark.parametrize(
    ("old", "new"),
    [
        ("$(apk --print-arch)", "x86_64"),
        ("exit 1 ;;", "exit 0 ;;"),
        ("| sha256sum -c -", "| cat"),
        ("| sha256sum -c -", "| sha256sum -c - || true"),
        ("&& apk add --no-cache", "; apk add --no-cache"),
        ("zlib=1.3.2-r1", "zlib=1.3.2-r1 --allow-untrusted"),
        ("zlib=1.3.2-r1", "zlib=1.3.2-r1 --simulate"),
        ("zlib=1.3.2-r1", "zlib=1.3.2-r1 --root /tmp/other"),
        ("zlib=1.3.2-r1 /tmp/zlib.apk", "zlib=1.3.2-r1 /tmp/other.apk"),
        ("&& rm /tmp/zlib.apk", "&& true"),
    ],
)
def test_runtime_archive_contract_rejects_unsafe_changes(
    dockerfile: Path, old: str, new: str
) -> None:
    source = dockerfile.read_text(encoding="utf-8")
    assert old in source
    with pytest.raises(AssertionError):
        _assert_runtime_zlib_pin(
            source.replace(old, new),
            ARCHIVE_BRANCHES[dockerfile.relative_to(ROOT).as_posix()],
        )


def _mount_source(dockerfile: Path) -> tuple[str, str]:
    source = dockerfile.read_text(encoding="utf-8")
    return source, ARCHIVE_BRANCHES[dockerfile.relative_to(ROOT).as_posix()]


@pytest.mark.parametrize(
    "dockerfile", DOCKERFILES, ids=lambda path: path.relative_to(ROOT).as_posix()
)
def test_runtime_mounts_the_digest_pinned_mirror_of_its_own_set(
    dockerfile: Path,
) -> None:
    source, branch = _mount_source(dockerfile)
    runtime = re.split(r"(?im)^FROM[ \t]+", source)[-1]
    mounts = list(_MIRROR_MOUNT.finditer(runtime))

    assert [mount.group("set") for mount in mounts] == [MIRROR_SETS[branch]]
    assert " --no-network " in runtime
    assert "apk update" not in runtime


@pytest.mark.parametrize(
    "dockerfile", DOCKERFILES, ids=lambda path: path.relative_to(ROOT).as_posix()
)
@pytest.mark.parametrize(
    "mutation",
    [
        "online-install",
        "foreign-registry",
        "mutable-tag",
        "digest-removed",
        "other-set",
        "other-target",
        "writable-mount",
        "name-pin-instead-of-file",
        "hard-coded-architecture",
        "index-refresh",
    ],
)
def test_runtime_mirror_contract_rejects_unsafe_changes(
    dockerfile: Path, mutation: str
) -> None:
    source, branch = _mount_source(dockerfile)
    musl = mirror_file_token("musl", "1.2.5-r24" if branch == "3.23" else "1.2.6-r3")
    other_set = MIRROR_SETS["3.24" if branch == "3.23" else "3.23"]
    mutations = {
        "online-install": lambda text: text.replace(" --no-network", "", 1),
        "foreign-registry": lambda text: text.replace(
            MIRROR_IMAGE, "docker.io/example/alpine-apk-mirror", 1
        ),
        "mutable-tag": lambda text: re.sub(
            r"@sha256:[0-9a-f]{64},source", ":latest,source", text, count=1
        ),
        "digest-removed": lambda text: re.sub(
            r"@sha256:[0-9a-f]{64},source", ",source", text, count=1
        ),
        "other-set": lambda text: text.replace(MIRROR_SETS[branch], other_set, 1),
        "other-target": lambda text: text.replace(
            "target=/tmp/alpine-apk ", "target=/tmp/other ", 1
        ),
        "writable-mount": lambda text: text.replace(
            "target=/tmp/alpine-apk ", "target=/tmp/alpine-apk,rw ", 1
        ),
        "name-pin-instead-of-file": lambda text: text.replace(
            musl, "musl=" + ("1.2.5-r24" if branch == "3.23" else "1.2.6-r3"), 1
        ),
        "hard-coded-architecture": lambda text: text.replace(
            "${zlib_arch}/musl-", "x86_64/musl-", 1
        ),
        "index-refresh": lambda text: text.replace(
            "&& apk add --no-cache", "&& apk update && apk add --no-cache", 1
        ),
    }
    # Mutate the final runtime stage only: a Dockerfile can mount the mirror in
    # earlier stages too.
    start = max(match.start() for match in re.finditer(r"(?im)^FROM[ \t]+", source))
    altered = source[:start] + mutations[mutation](source[start:])

    assert altered != source
    with pytest.raises(AssertionError):
        _assert_runtime_zlib_pin(altered, branch)


@pytest.mark.parametrize(
    ("old", "new"),
    [
        ("https://dl-cdn.alpinelinux.org", "http://dl-cdn.alpinelinux.org"),
        ("dl-cdn.alpinelinux.org", "untrusted.example"),
        ("/releases/", "/main/"),
        ("alpine-virt-3.23.8-", "alpine-virt-3.23.7-"),
        ("--proto '=https'", "--insecure"),
        ("--connect-timeout 5", "--connect-timeout 0"),
        ("--max-time 20", "--max-time 0"),
        ('--max-filesize "$zlib_size"', "--max-filesize 0"),
        ('--range "$zlib_range"', "--range 0-1"),
        ("16177152-16233356", "16177152-16233357"),
        ("16326656-16380986", "16326656-16380987"),
        ('[ "$attempt" -ge 3 ]', '[ "$attempt" -ge 4 ]'),
        ("rm -f /tmp/zlib.apk || exit 1", "rm -f /tmp/zlib.apk || true"),
        ("sleep 2 || exit 1", "sleep 2 || true"),
    ],
)
def test_caddy_archive_contract_rejects_unsafe_changes(old: str, new: str) -> None:
    source = (ROOT / "services/caddy/Dockerfile").read_text(encoding="utf-8")
    assert old in source
    with pytest.raises(AssertionError):
        _assert_runtime_zlib_pin(source.replace(old, new), "3.23")


@pytest.mark.parametrize("failure", ["", "fetch", "sha256sum", "install"])
@pytest.mark.parametrize("arch", ["x86_64", "aarch64", "unsupported"])
def test_frontend_archive_shell_fails_closed(
    failure: str, arch: str, tmp_path: Path
) -> None:
    dockerfile = ROOT / "frontend.Dockerfile"
    source = dockerfile.read_text(encoding="utf-8")
    branch = ARCHIVE_BRANCHES[dockerfile.relative_to(ROOT).as_posix()]
    run = _archive_shell(
        next(
            line
            for line in _runtime_runs(source)
            if line.startswith(_archive_prefix(branch))
        ),
        branch,
    )
    log = tmp_path / "commands.log"
    for command in (
        "apk",
        "timeout",
        "wget",
        "node",
        "sha256sum",
        "sleep",
        "rm",
        "addgroup",
        "adduser",
        "chown",
    ):
        script = tmp_path / command
        script.write_text(
            "#!/bin/sh\n" + _STUB_LOG_GUARD + f"command={command}\n"
            'printf "%s %s\\n" "$command" "$*" >> "$COMMAND_LOG"\n'
            'if [ "$command $*" = "apk --print-arch" ]; then printf "%s\\n" "$TEST_ARCH"; exit 0; fi\n'
            'if [ "$command" = timeout ]; then shift 3; exec "$@"; fi\n'
            'if [ "$command" = sha256sum ]; then\n'
            "  IFS= read -r checksum\n"
            '  [ "$checksum" = "$EXPECTED_SHA256  /tmp/zlib.apk" ] || exit 1\n'
            "fi\n"
            'if [ "$FAILURE" = fetch ] && { [ "$command" = wget ] || [ "$command" = node ]; }; then exit 1; fi\n'
            '[ "$command" != "$FAILURE" ] || exit 1\n'
            'if [ "$command" = apk ] && [ "$1" = add ] && [ "$FAILURE" = install ]; then exit 1; fi\n'
        )
        script.chmod(0o755)
    _assert_runtime_zlib_pin(source, branch)
    result = _run_archive_shell(
        run,
        {
            "PATH": str(tmp_path),
            "COMMAND_LOG": str(log),
            "COMMAND_COUNT": str(tmp_path / "commands.count"),
            "TEST_ARCH": arch,
            "EXPECTED_SHA256": ARCHIVE_SHA256[branch].get(arch, ""),
            "FAILURE": failure,
        },
    )
    commands = log.read_text(encoding="utf-8").splitlines()
    if arch == "unsupported":
        assert result.returncode != 0
        assert commands == ["apk --print-arch"]
    elif failure:
        assert result.returncode != 0
        assert not any(command.startswith("rm ") for command in commands)
        if failure in {"fetch", "sha256sum"}:
            assert not any(command.startswith("apk add ") for command in commands)
    else:
        assert result.returncode == 0, result.stderr
        fetch = f"node /tmp/fetch-alpine-zlib-archive.mjs {arch}"
        assert [command for command in commands if command.startswith("node ")] == [
            fetch
        ]
        assert commands[1] == f"timeout -s KILL 20 {fetch}"
        install = next(
            command for command in commands if command.startswith("apk add ")
        )
        assert "zlib=1.3.2-r1 /tmp/zlib.apk" in install
        assert commands.index("sha256sum -c -") < commands.index(install)
        cleanup = "rm /tmp/zlib.apk /tmp/fetch-alpine-zlib-archive.mjs"
        assert commands.index(install) < commands.index(cleanup)


def _run_caddy_archive_case(
    tmp_path: Path,
    arch: str,
    *,
    response: str = "valid",
    failed_downloads: int = 0,
    fail_digest: bool = False,
    fail_install: bool = False,
    fail_sleep: bool = False,
    fail_remove: bool = False,
    check_real_digest: bool = False,
) -> tuple[subprocess.CompletedProcess[str], list[str], Path]:
    source = (ROOT / "services/caddy/Dockerfile").read_text(encoding="utf-8")
    _assert_runtime_zlib_pin(source, "3.23")
    archive = tmp_path / "zlib.apk"
    run = _archive_shell(
        next(
            line
            for line in _runtime_runs(source)
            if line.startswith(_archive_prefix("3.23"))
        ),
        "3.23",
    ).replace(" /tmp/zlib.apk", f" {shlex.quote(str(archive))}")
    zlib_range, size, iso_size = _CADDY_ARCHIVES.get(arch, ("", 0, 0))
    status = "200" if response == "status" else "206"
    content_range = (
        "bytes 0-1/2" if response == "range" else f"bytes {zlib_range}/{iso_size}"
    )
    length = "1" if response == "length" else str(size)
    encoding = {"identity": "identity", "encoding": "gzip"}.get(response, "")
    body_size = size + {"short": -1, "overlong": 1}.get(response, 0)
    if response == "missing-body":
        # The pre-existing file must be removed before every attempt.
        archive.write_bytes(b"x" * size)
    log = tmp_path / "commands.log"
    for command in (
        "apk",
        "curl",
        "sha256sum",
        "sleep",
        "rm",
        "addgroup",
        "adduser",
        "chown",
    ):
        script = tmp_path / command
        script.write_text(
            "#!/bin/sh\n" + _STUB_LOG_GUARD + f"command={command}\n"
            'printf "%s %s\\n" "$command" "$*" >> "$COMMAND_LOG"\n'
            'if [ "$command $*" = "apk --print-arch" ]; then printf "%s\\n" "$TEST_ARCH"; exit 0; fi\n'
            'if [ "$command" = rm ]; then\n'
            '  [ "$FAIL_REMOVE" != 1 ] || exit 1\n'
            '  exec /bin/rm "$@"\n'
            "fi\n"
            'if [ "$command" = curl ]; then\n'
            "  attempt=0\n"
            '  if [ -f "$ATTEMPT_FILE" ]; then read -r attempt < "$ATTEMPT_FILE"; fi\n'
            "  attempt=$((attempt + 1))\n"
            '  printf "%s\\n" "$attempt" > "$ATTEMPT_FILE"\n'
            '  if [ "$MISSING_BODY" != 1 ]; then dd if=/dev/zero of="$ARCHIVE_FILE" bs="$BODY_SIZE" count=1 2>/dev/null || exit 1; fi\n'
            '  [ "$attempt" -gt "$FAILED_DOWNLOADS" ] || exit 28\n'
            '  printf "%s" "$RESPONSE"\n'
            "fi\n"
            'if [ "$command" = sha256sum ]; then\n'
            "  IFS= read -r checksum\n"
            '  [ "$checksum" = "$EXPECTED_SHA256  $ARCHIVE_FILE" ] || exit 1\n'
            '  if [ "$REAL_DIGEST" = 1 ]; then printf "%s\\n" "$checksum" | /usr/bin/sha256sum -c -; exit $?; fi\n'
            '  [ "$FAIL_DIGEST" != 1 ] || exit 1\n'
            "fi\n"
            'if [ "$command" = sleep ] && [ "$FAIL_SLEEP" = 1 ]; then exit 1; fi\n'
            'if [ "$command" = apk ] && [ "$1" = add ] && [ "$FAIL_INSTALL" = 1 ]; then exit 1; fi\n'
        )
        script.chmod(0o755)
    result = _run_archive_shell(
        run,
        {
            "PATH": f"{tmp_path}:/usr/bin:/bin",
            "COMMAND_LOG": str(log),
            "COMMAND_COUNT": str(tmp_path / "commands.count"),
            "ATTEMPT_FILE": str(tmp_path / "attempts"),
            "ARCHIVE_FILE": str(archive),
            "TEST_ARCH": arch,
            "EXPECTED_SHA256": ARCHIVE_SHA256["3.23"].get(arch, ""),
            "RESPONSE": f"{status}|{content_range}|{length}|{encoding}",
            "BODY_SIZE": str(body_size),
            "MISSING_BODY": str(int(response == "missing-body")),
            "FAILED_DOWNLOADS": str(failed_downloads),
            "FAIL_DIGEST": str(int(fail_digest)),
            "FAIL_INSTALL": str(int(fail_install)),
            "FAIL_SLEEP": str(int(fail_sleep)),
            "FAIL_REMOVE": str(int(fail_remove)),
            "REAL_DIGEST": str(int(check_real_digest)),
        },
    )
    return result, log.read_text(encoding="utf-8").splitlines(), archive


@pytest.mark.parametrize("arch", ["x86_64", "aarch64"])
@pytest.mark.parametrize("response", ["valid", "identity"])
def test_caddy_archive_fetches_exact_range_before_signed_install(
    tmp_path: Path, arch: str, response: str
) -> None:
    result, commands, archive = _run_caddy_archive_case(
        tmp_path, arch, response=response
    )
    zlib_range, size, _ = _CADDY_ARCHIVES[arch]
    assert result.returncode == 0, result.stderr
    fetch = next(command for command in commands if command.startswith("curl "))
    assert fetch == (
        "curl --fail --silent --show-error --proto =https --connect-timeout 5 --max-time 20 "
        f"--max-filesize {size} --range {zlib_range} --header Accept-Encoding: identity "
        f"--output {archive} --write-out "
        "%{http_code}|%header{content-range}|%header{content-length}|%header{content-encoding} "
        f"https://dl-cdn.alpinelinux.org/alpine/v3.23/releases/{arch}/alpine-virt-3.23.8-{arch}.iso"
    )
    install = next(command for command in commands if command.startswith("apk add "))
    assert f"zlib=1.3.2-r1 {archive}" in install
    assert commands.index(f"rm -f {archive}") < commands.index(fetch)
    assert (
        commands.index(fetch)
        < commands.index("sha256sum -c -")
        < commands.index(install)
    )
    assert commands.index(install) < commands.index(f"rm {archive}")
    assert not archive.exists()


@pytest.mark.parametrize("arch", ["x86_64", "aarch64"])
@pytest.mark.parametrize(
    "response",
    ["status", "range", "length", "encoding", "short", "overlong", "missing-body"],
)
def test_caddy_archive_rejects_invalid_responses_before_digest_or_install(
    tmp_path: Path, arch: str, response: str
) -> None:
    result, commands, archive = _run_caddy_archive_case(
        tmp_path, arch, response=response
    )
    assert result.returncode != 0
    assert sum(command.startswith("curl ") for command in commands) == 3
    assert commands.count(f"rm -f {archive}") == 3
    assert commands.count("sleep 2") == 2
    assert "sha256sum -c -" not in commands
    assert not any(command.startswith("apk add ") for command in commands)


@pytest.mark.parametrize("arch", ["x86_64", "aarch64"])
@pytest.mark.parametrize("failed_downloads", [1, 2, 3])
def test_caddy_archive_retries_are_bounded(
    tmp_path: Path, arch: str, failed_downloads: int
) -> None:
    result, commands, archive = _run_caddy_archive_case(
        tmp_path, arch, failed_downloads=failed_downloads
    )
    attempts = min(failed_downloads + 1, 3)
    assert sum(command.startswith("curl ") for command in commands) == attempts
    assert commands.count(f"rm -f {archive}") == attempts
    assert commands.count("sleep 2") == min(failed_downloads, 2)
    assert (result.returncode == 0) is (failed_downloads < 3)
    assert ("sha256sum -c -" in commands) is (failed_downloads < 3)


@pytest.mark.parametrize("arch", ["x86_64", "aarch64"])
@pytest.mark.parametrize(
    "failure", ["digest", "real-digest", "install", "sleep", "remove"]
)
def test_caddy_archive_failures_stop_before_later_steps(
    tmp_path: Path, arch: str, failure: str
) -> None:
    result, commands, archive = _run_caddy_archive_case(
        tmp_path,
        arch,
        failed_downloads=int(failure == "sleep"),
        fail_digest=failure == "digest",
        check_real_digest=failure == "real-digest",
        fail_install=failure == "install",
        fail_sleep=failure == "sleep",
        fail_remove=failure == "remove",
    )
    assert result.returncode != 0
    assert sum(command.startswith("curl ") for command in commands) == (
        failure != "remove"
    )
    assert f"rm {archive}" not in commands
    assert any(command.startswith("apk add ") for command in commands) is (
        failure == "install"
    )
    assert ("sha256sum -c -" in commands) is (
        failure in {"digest", "real-digest", "install"}
    )


def test_caddy_archive_rejects_unsupported_architecture(tmp_path: Path) -> None:
    result, commands, _ = _run_caddy_archive_case(tmp_path, "unsupported")
    assert result.returncode != 0
    assert commands == ["apk --print-arch"]


@pytest.mark.parametrize(
    "dockerfile", DOCKERFILES, ids=lambda path: path.relative_to(ROOT).as_posix()
)
@pytest.mark.parametrize("arch", ["x86_64", "aarch64"])
def test_runtime_archive_rejects_changed_integrity_or_branch(
    dockerfile: Path, arch: str
) -> None:
    source = dockerfile.read_text(encoding="utf-8")
    branch = ARCHIVE_BRANCHES[dockerfile.relative_to(ROOT).as_posix()]
    changed_source = (
        source.replace(
            _FRONTEND_ARCHIVE_COPY,
            _FRONTEND_ARCHIVE_COPY.replace("frontend/scripts/", "other/"),
        )
        if branch == "3.24"
        else source.replace(f"/alpine/v{branch}/", "/alpine/edge/")
    )
    for altered in (
        source.replace(ARCHIVE_SHA256[branch][arch], "0" * 64),
        changed_source,
        source.replace("zlib=1.3.2-r1 /tmp/zlib.apk", "zlib=1.3.2-r1"),
        source + "\nRUN apk add --no-cache zlib=1.3.2-r0\n",
    ):
        with pytest.raises(AssertionError):
            _assert_runtime_zlib_pin(altered, branch)


@pytest.mark.parametrize(
    ("old", "new"),
    [
        ("&& attempt=1", "&& attempt=0"),
        ("timeout -s KILL 20 node", "node"),
        ("timeout -s KILL 20 node", "timeout -s KILL 0 node"),
        ('[ "$attempt" -ge 3 ]', '[ "$attempt" -ge 4 ]'),
        ("then exit 1; fi;", "then exit 0; fi;"),
        ("attempt=$((attempt + 1))", "attempt=$((attempt - 1))"),
        ("sleep 2 || exit 1", "sleep 2 || true"),
        (
            _FRONTEND_ARCHIVE_COPY,
            _FRONTEND_ARCHIVE_COPY.replace("frontend/scripts/", "other/"),
        ),
        (
            _FRONTEND_ARCHIVE_COPY,
            _FRONTEND_ARCHIVE_COPY.removesuffix("fetch-alpine-zlib-archive.mjs")
            + "other.mjs",
        ),
        (
            _FRONTEND_ARCHIVE_COPY,
            _FRONTEND_ARCHIVE_COPY + "\n" + _FRONTEND_ARCHIVE_COPY,
        ),
        (
            _FRONTEND_ARCHIVE_COPY + "\nRUN ",
            _FRONTEND_ARCHIVE_COPY + "\nRUN echo changed\nRUN ",
        ),
        (_FRONTEND_ARCHIVE_CLEANUP, "&& rm /tmp/zlib.apk"),
        (
            _FRONTEND_ARCHIVE_CLEANUP,
            "&& rm /tmp/fetch-alpine-zlib-archive.mjs /tmp/zlib.apk",
        ),
        (
            'node /tmp/fetch-alpine-zlib-archive.mjs "$zlib_arch"',
            'node /tmp/fetch-alpine-zlib-archive.mjs "x86_64"',
        ),
    ],
)
def test_frontend_retry_contract_rejects_unsafe_changes(old: str, new: str) -> None:
    source = (ROOT / "frontend.Dockerfile").read_text(encoding="utf-8")
    assert old in source
    with pytest.raises(AssertionError):
        _assert_runtime_zlib_pin(source.replace(old, new), "3.24")


@pytest.mark.parametrize("arch", ["x86_64", "aarch64"])
@pytest.mark.parametrize(
    (
        "failed_downloads",
        "fail_timeout",
        "fail_digest",
        "fail_sleep",
        "attempts",
        "succeeds",
    ),
    [
        (1, False, False, False, 2, True),
        (2, False, False, False, 3, True),
        (3, False, False, False, 3, False),
        (1, True, False, False, 2, True),
        (3, True, False, False, 3, False),
        (0, False, True, False, 1, False),
        (1, False, False, True, 1, False),
    ],
    ids=[
        "fetch-failure-then-success",
        "last-attempt",
        "exhausted",
        "timeout-then-success",
        "timeouts-exhausted",
        "bad-digest",
        "sleep-fails",
    ],
)
def test_frontend_archive_retry_is_bounded_and_fail_closed(
    arch: str,
    failed_downloads: int,
    fail_timeout: bool,
    fail_digest: bool,
    fail_sleep: bool,
    attempts: int,
    succeeds: bool,
    tmp_path: Path,
) -> None:
    source = (ROOT / "frontend.Dockerfile").read_text(encoding="utf-8")
    run = _archive_shell(
        next(
            line
            for line in _runtime_runs(source)
            if line.startswith(_archive_prefix("3.24"))
        ),
        "3.24",
    )
    log = tmp_path / "commands.log"
    attempt_file = tmp_path / "attempts"
    for command in ("apk", "timeout", "node", "sha256sum", "sleep", "rm"):
        script = tmp_path / command
        script.write_text(
            "#!/bin/sh\n" + _STUB_LOG_GUARD + f"command={command}\n"
            'printf "%s %s\\n" "$command" "$*" >> "$COMMAND_LOG"\n'
            'if [ "$command $*" = "apk --print-arch" ]; then printf "%s\\n" "$TEST_ARCH"; exit 0; fi\n'
            'if [ "$command" = timeout ] && [ "$FAIL_TIMEOUT" != 1 ]; then shift 3; exec "$@"; fi\n'
            'if [ "$command" = node ] && [ "$FAIL_TIMEOUT" = 1 ]; then exit 0; fi\n'
            'if [ "$command" = node ] || [ "$command" = timeout ]; then\n'
            "  attempt=0\n"
            '  if [ -f "$ATTEMPT_FILE" ]; then read -r attempt < "$ATTEMPT_FILE"; fi\n'
            "  attempt=$((attempt + 1))\n"
            '  printf "%s\\n" "$attempt" > "$ATTEMPT_FILE"\n'
            '  if [ "$attempt" -le "$FAILED_DOWNLOADS" ]; then\n'
            '    if [ "$command" = timeout ]; then exit 137; fi\n'
            '    printf "%s\\n" "synthetic fetch failure" >&2; exit 1\n'
            "  fi\n"
            '  if [ "$command" = timeout ]; then shift 3; exec "$@"; fi\n'
            "fi\n"
            'if [ "$command" = sha256sum ]; then\n'
            "  IFS= read -r checksum\n"
            '  [ "$checksum" = "$EXPECTED_SHA256  /tmp/zlib.apk" ] || exit 1\n'
            '  [ "$FAIL_DIGEST" != 1 ] || exit 1\n'
            "fi\n"
            'if [ "$command" = sleep ] && [ "$FAIL_SLEEP" = 1 ]; then exit 1; fi\n'
        )
        script.chmod(0o755)
    result = _run_archive_shell(
        run,
        {
            "PATH": str(tmp_path),
            "COMMAND_LOG": str(log),
            "COMMAND_COUNT": str(tmp_path / "commands.count"),
            "ATTEMPT_FILE": str(attempt_file),
            "TEST_ARCH": arch,
            "EXPECTED_SHA256": ARCHIVE_SHA256["3.24"][arch],
            "FAILED_DOWNLOADS": str(failed_downloads),
            "FAIL_TIMEOUT": str(int(fail_timeout)),
            "FAIL_DIGEST": str(int(fail_digest)),
            "FAIL_SLEEP": str(int(fail_sleep)),
        },
    )
    commands = log.read_text(encoding="utf-8").splitlines()
    fetch = f"node /tmp/fetch-alpine-zlib-archive.mjs {arch}"
    assert [command for command in commands if command.startswith("node ")] == [
        fetch
    ] * (attempts - min(failed_downloads, attempts) if fail_timeout else attempts)
    assert [command for command in commands if command.startswith("timeout ")] == [
        f"timeout -s KILL 20 {fetch}"
    ] * attempts
    assert [command for command in commands if command.startswith("sleep ")] == [
        "sleep 2"
    ] * min(failed_downloads, 2)
    assert (result.returncode == 0) is succeeds
    if failed_downloads and not fail_timeout:
        assert "synthetic fetch failure" in result.stderr
    if failed_downloads == 3 or fail_sleep:
        assert not any(command.startswith("sha256sum ") for command in commands)
    else:
        assert commands.count("sha256sum -c -") == 1
    installs = [command for command in commands if command.startswith("apk add ")]
    if succeeds:
        assert len(installs) == 1
        assert commands.index("sha256sum -c -") < commands.index(installs[0])
        assert commands.index(installs[0]) < commands.index(
            "rm /tmp/zlib.apk /tmp/fetch-alpine-zlib-archive.mjs"
        )
    else:
        assert not installs
        assert not any(command.startswith("rm ") for command in commands)


def test_archive_shell_harness_times_out() -> None:
    with pytest.raises(pytest.fail.Exception, match="5-second harness timeout"):
        _run_archive_shell("while :; do :; done", {})


def test_archive_stub_log_has_a_finite_limit(tmp_path: Path) -> None:
    stub = tmp_path / "logger"
    stub.write_text(
        "#!/bin/sh\n" + _STUB_LOG_GUARD + 'printf "%s\\n" entry >> "$COMMAND_LOG"\n'
    )
    stub.chmod(0o755)
    log = tmp_path / "commands.log"
    result = _run_archive_shell(
        'i=0; while [ "$i" -lt 100 ]; do logger || :; i=$((i + 1)); done',
        {
            "PATH": str(tmp_path),
            "COMMAND_LOG": str(log),
            "COMMAND_COUNT": str(tmp_path / "commands.count"),
        },
    )
    assert result.returncode == 0
    assert len(log.read_text(encoding="utf-8").splitlines()) == 64
