from __future__ import annotations

import functools
import http.client
import importlib.util
import json
import runpy
import subprocess
import sys
from collections.abc import Callable, Sequence
from pathlib import Path
from types import ModuleType
from typing import NamedTuple
from urllib.parse import quote

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "quality" / "publish_immutable_image.py"
LOCAL_REF = "university-ecosystem/backend:scan-" + "a" * 40
SUBJECT = "ghcr.io/egorribun/university_ecosystem/backend"
FINAL_REF = SUBJECT + ":" + "a" * 40
LOCAL_ID = "sha256:" + "1" * 64
DIGEST = "sha256:" + "2" * 64


def _load_script() -> ModuleType:
    assert SCRIPT.is_file(), "immutable image publisher is required"
    spec = importlib.util.spec_from_file_location("immutable_image_publish", SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class FakeDocker:
    def __init__(
        self,
        remote_lookups: Sequence[subprocess.CompletedProcess[str]],
        *,
        remote_image_id: str = LOCAL_ID,
    ) -> None:
        self.remote_lookups = list(remote_lookups)
        self.remote_image_id = remote_image_id
        self.commands: list[tuple[str, ...]] = []

    def __call__(self, command: Sequence[str]) -> subprocess.CompletedProcess[str]:
        normalized = tuple(command)
        self.commands.append(normalized)
        if normalized[:4] == (
            "docker",
            "buildx",
            "imagetools",
            "inspect",
        ):
            assert self.remote_lookups
            return self.remote_lookups.pop(0)
        if normalized[:3] == ("docker", "image", "inspect"):
            image_id = LOCAL_ID if normalized[-1] == LOCAL_REF else self.remote_image_id
            return _result(stdout=image_id + "\n")
        if normalized[:2] in {
            ("docker", "pull"),
            ("docker", "tag"),
            ("docker", "push"),
        }:
            return _result()
        raise AssertionError(f"unexpected command: {normalized!r}")


def _result(
    *,
    returncode: int = 0,
    stdout: str = "",
    stderr: str = "",
) -> subprocess.CompletedProcess[str]:
    return subprocess.CompletedProcess([], returncode, stdout, stderr)


def _lookup(digest: str = DIGEST) -> subprocess.CompletedProcess[str]:
    return _result(stdout=f'"{digest}"\n')


def _missing(message: str = "manifest unknown") -> subprocess.CompletedProcess[str]:
    return _result(returncode=1, stderr=message)


def _publish(
    module: ModuleType,
    runner: Callable[[Sequence[str]], object],
    package_api: Callable[[str], object] | None = None,
) -> str:
    return module.publish_immutable_image(
        final_ref=FINAL_REF,
        local_ref=LOCAL_REF,
        subject_name=SUBJECT,
        runner=runner,
        package_api=package_api,
    )


def test_existing_identical_tag_is_reused_without_push() -> None:
    module = _load_script()
    docker = FakeDocker([_lookup()])

    assert _publish(module, docker) == DIGEST
    assert not any(command[:2] == ("docker", "push") for command in docker.commands)
    assert not any(command[:2] == ("docker", "tag") for command in docker.commands)


def test_existing_different_tag_fails_before_push() -> None:
    module = _load_script()
    docker = FakeDocker([_lookup()], remote_image_id="sha256:" + "3" * 64)

    with pytest.raises(module.PublicationError, match="different image content"):
        _publish(module, docker)

    assert not any(command[:2] == ("docker", "push") for command in docker.commands)


BUILDX_NOT_FOUND = f"ERROR: {FINAL_REF}: not found\n"
BUILDX_AUTH_ERROR = (
    "ERROR: failed to authorize: failed to fetch anonymous token: unexpected "
    "status from GET request to https://ghcr.io/token?scope=repository%3Aegorribun"
    "%2Funiversity_ecosystem%2Fbackend%3Apull&service=ghcr.io: 403 Forbidden\n"
)
BUILDX_NETWORK_ERROR = (
    'ERROR: failed to do request: Head "https://ghcr.io/v2/egorribun/'
    'university_ecosystem/backend/manifests/tag": dial tcp 140.82.112.34:443: '
    "i/o timeout\n"
)


@pytest.mark.parametrize(
    "diagnostic",
    [
        BUILDX_NOT_FOUND,
        BUILDX_NOT_FOUND.replace("\n", "\r\n"),
        "manifest unknown",
        "unexpected status from HEAD request to "
        "https://ghcr.io/v2/owner/repo/manifests/tag: 404 Not Found",
    ],
)
def test_absent_tag_diagnostics_allow_the_first_publish(diagnostic: str) -> None:
    module = _load_script()
    docker = FakeDocker([_missing(diagnostic), _missing(diagnostic), _lookup()])

    assert _publish(module, docker) == DIGEST
    assert sum(command[:2] == ("docker", "push") for command in docker.commands) == 1
    assert ("docker", "tag", LOCAL_REF, FINAL_REF) in docker.commands


@pytest.mark.parametrize(
    "diagnostic",
    [
        BUILDX_AUTH_ERROR,
        BUILDX_NETWORK_ERROR,
        "unauthorized: authentication required",
        "dial tcp: network is unreachable",
        "unexpected status from HEAD request: 500 Internal Server Error",
        "unauthorized: authentication required; manifest unknown",
        BUILDX_NOT_FOUND + BUILDX_AUTH_ERROR,
        f"ERROR: {FINAL_REF}: not found: 502 Bad Gateway\n",
        f"ERROR: {SUBJECT}:{'b' * 40}: not found\n",
        f"ERROR: {FINAL_REF}: not found in mirror\n",
        f"ERROR: failed to resolve {FINAL_REF}: layer not found\n",
        "not found",
    ],
)
def test_lookup_auth_network_and_server_errors_fail_closed(diagnostic: str) -> None:
    module = _load_script()
    docker = FakeDocker([_missing(diagnostic)])

    with pytest.raises(module.PublicationError, match="remote tag lookup failed"):
        _publish(module, docker)

    assert not any(command[:2] == ("docker", "push") for command in docker.commands)


def test_manifest_404_then_identical_race_reuses_without_push() -> None:
    module = _load_script()
    missing = _missing(
        "unexpected status from HEAD request to "
        "https://ghcr.io/v2/owner/repo/manifests/tag: 404 Not Found"
    )
    docker = FakeDocker([missing, _lookup()])

    assert _publish(module, docker) == DIGEST
    assert not any(command[:2] == ("docker", "push") for command in docker.commands)


def test_manifest_unknown_create_path_reverifies_pushed_digest_and_content() -> None:
    module = _load_script()
    docker = FakeDocker([_missing(), _missing(), _lookup()])

    assert _publish(module, docker) == DIGEST
    assert sum(command[:2] == ("docker", "push") for command in docker.commands) == 1
    assert ("docker", "pull", f"{SUBJECT}@{DIGEST}") in docker.commands


def test_race_to_different_content_and_post_push_mismatch_fail_closed() -> None:
    module = _load_script()
    raced = FakeDocker([_missing(), _lookup()], remote_image_id="sha256:" + "4" * 64)
    with pytest.raises(module.PublicationError, match="different image content"):
        _publish(module, raced)
    assert not any(command[:2] == ("docker", "push") for command in raced.commands)

    post_push = FakeDocker(
        [_missing(), _missing(), _lookup()],
        remote_image_id="sha256:" + "5" * 64,
    )
    with pytest.raises(module.PublicationError, match="different image content"):
        _publish(module, post_push)
    assert sum(command[:2] == ("docker", "push") for command in post_push.commands) == 1


# ---------------------------------------------------------------------------
# First publish: GHCR answers 403 (DENIED) for a package that does not exist yet.
# Only then may the GitHub Packages API decide, and only a clean 404 means absent.
# ---------------------------------------------------------------------------

TOKEN_SENTINEL = "ghs_" + "S" * 36
WORKFLOW = ROOT / ".github" / "workflows" / "reusable-build-and-sign.yml"
PACKAGE_PATH = "/users/egorribun/packages/container/university_ecosystem%2Fbackend"


class Answer(NamedTuple):
    status: int
    body: bytes


OWNER_USER = Answer(200, b'{"login": "egorribun", "type": "User"}')
OWNER_ORG = Answer(200, b'{"login": "example-org", "type": "Organization"}')
PACKAGE_ABSENT = Answer(
    404, b'{"message": "Package not found.", "documentation_url": "x", "status": "404"}'
)


class FakeApi:
    """Scripted GitHub API: any call beyond the scripted answers fails the test."""

    def __init__(self, *answers: Answer | BaseException) -> None:
        self.answers = list(answers)
        self.paths: list[str] = []

    def __call__(self, path: str) -> Answer:
        self.paths.append(path)
        assert self.answers, f"unexpected GitHub API call: {path}"
        answer = self.answers.pop(0)
        if isinstance(answer, BaseException):
            raise answer
        return answer


def _token_denied(subject: str, *, actor: str = "anonymous") -> str:
    path = quote(subject.removeprefix("ghcr.io/"), safe="")
    return (
        f"ERROR: failed to authorize: failed to fetch {actor} token: unexpected "
        f"status from GET request to https://ghcr.io/token?scope=repository%3A{path}"
        "%3Apull&service=ghcr.io: 403 Forbidden\n"
    )


TOKEN_DENIED_FORMS = [
    pytest.param(BUILDX_AUTH_ERROR, id="anonymous-token"),
    pytest.param(_token_denied(SUBJECT, actor="oauth"), id="oauth-token"),
    pytest.param(
        "ERROR: failed to authorize: failed to fetch oauth token: unexpected status "
        "from POST request to https://ghcr.io/token: 403 Forbidden\n",
        id="oauth-post",
    ),
    pytest.param(
        f"ERROR: unexpected status from HEAD request to https://ghcr.io/v2/"
        f"egorribun/university_ecosystem/backend/manifests/{'a' * 40}: 403 Forbidden\n",
        id="manifest-head",
    ),
    pytest.param(_token_denied(SUBJECT).replace("\n", "\r\n"), id="crlf"),
]


def _no_registry_mutation(docker: FakeDocker) -> bool:
    return not any(
        command[:2] in {("docker", "tag"), ("docker", "push")}
        for command in docker.commands
    )


@pytest.mark.parametrize("diagnostic", TOKEN_DENIED_FORMS)
def test_denied_lookup_of_a_missing_package_allows_the_first_publish(
    diagnostic: str,
) -> None:
    """A 403 plus an API 404 means the package is absent, so the tag is created once."""
    module = _load_script()
    docker = FakeDocker([_missing(diagnostic), _missing(diagnostic), _lookup()])
    api = FakeApi(OWNER_USER, PACKAGE_ABSENT, OWNER_USER, PACKAGE_ABSENT)

    assert _publish(module, docker, api) == DIGEST
    assert api.paths == ["/users/egorribun", PACKAGE_PATH] * 2
    assert sum(command[:2] == ("docker", "push") for command in docker.commands) == 1


@pytest.mark.parametrize(
    "package_body",
    [b'{"name": "university_ecosystem/backend", "visibility": "private"}', b"", b"x"],
)
def test_an_existing_package_is_never_treated_as_absent(package_body: bytes) -> None:
    """The registry denied a package that exists: that is an error, not a first publish."""
    module = _load_script()
    docker = FakeDocker([_missing(BUILDX_AUTH_ERROR)])
    api = FakeApi(OWNER_USER, Answer(200, package_body))

    with pytest.raises(module.PublicationError, match="package exists but the lookup"):
        _publish(module, docker, api)

    assert _no_registry_mutation(docker)


def _closed_vocabulary(module: ModuleType) -> set[str]:
    return {
        module._LOOKUP_FAILED,
        module._PACKAGE_EXISTS,
        module._PACKAGE_UNAUTHORIZED,
        module._PACKAGE_UNAVAILABLE,
        module._PACKAGE_UNRECOGNIZED,
    }


OVERSIZE = b'{"message": "x"}' + b" " * (1 << 20)
LEAKY = ValueError(f"Invalid header value b'Bearer {TOKEN_SENTINEL}'")


@pytest.mark.parametrize(
    ("answers", "fragment"),
    [
        pytest.param([OWNER_USER, Answer(401, b"{}")], "not authorized", id="pkg-401"),
        pytest.param([OWNER_USER, Answer(403, b"{}")], "not authorized", id="pkg-403"),
        pytest.param([OWNER_USER, Answer(500, b"")], "unavailable", id="pkg-500"),
        pytest.param([OWNER_USER, Answer(502, b"")], "unavailable", id="pkg-502"),
        pytest.param([OWNER_USER, Answer(429, b"")], "unavailable", id="pkg-429"),
        pytest.param([OWNER_USER, Answer(301, b"")], "unrecognized", id="pkg-301"),
        pytest.param([OWNER_USER, Answer(307, b"")], "unrecognized", id="pkg-307"),
        pytest.param([OWNER_USER, Answer(204, b"")], "unrecognized", id="pkg-204"),
        pytest.param(
            [OWNER_USER, Answer(404, b"<p>Not Found</p>")],
            "unrecognized",
            id="pkg-404-html",
        ),
        pytest.param(
            [OWNER_USER, Answer(404, b"[]")], "unrecognized", id="pkg-404-array"
        ),
        pytest.param(
            [OWNER_USER, Answer(404, b'{"status": "404"}')],
            "unrecognized",
            id="pkg-404-no-message",
        ),
        pytest.param(
            [OWNER_USER, Answer(404, b'{"message": 404}')],
            "unrecognized",
            id="pkg-404-bad-message",
        ),
        pytest.param(
            [OWNER_USER, Answer(404, OVERSIZE)], "unrecognized", id="pkg-404-oversize"
        ),
        pytest.param(
            [OWNER_USER, TimeoutError("timed out")], "unavailable", id="pkg-timeout"
        ),
        pytest.param(
            [OWNER_USER, ConnectionResetError()], "unavailable", id="pkg-reset"
        ),
        pytest.param(
            [OWNER_USER, http.client.RemoteDisconnected("closed")],
            "unavailable",
            id="pkg-disconnect",
        ),
        pytest.param([OWNER_USER, LEAKY], "unavailable", id="pkg-malformed-header"),
        pytest.param(
            [Answer(404, b'{"message": "Not Found"}')], "unrecognized", id="owner-404"
        ),
        pytest.param([Answer(401, b"{}")], "not authorized", id="owner-401"),
        pytest.param([Answer(403, b"{}")], "not authorized", id="owner-403"),
        pytest.param([Answer(503, b"")], "unavailable", id="owner-503"),
        pytest.param([Answer(302, b"")], "unrecognized", id="owner-redirect"),
        pytest.param([Answer(200, b"not json")], "unrecognized", id="owner-not-json"),
        pytest.param([Answer(200, b"[]")], "unrecognized", id="owner-array"),
        pytest.param([Answer(200, b"{}")], "unrecognized", id="owner-no-type"),
        pytest.param(
            [Answer(200, b'{"type": "Bot"}')], "unrecognized", id="owner-unknown-type"
        ),
        pytest.param(
            [Answer(200, b'{"type": ["User"]}')], "unrecognized", id="owner-list-type"
        ),
        pytest.param([Answer(200, OVERSIZE)], "unrecognized", id="owner-oversize"),
        pytest.param([TimeoutError("timed out")], "unavailable", id="owner-timeout"),
        pytest.param([LEAKY], "unavailable", id="owner-malformed-header"),
    ],
)
def test_every_other_package_lookup_outcome_fails_closed(
    answers: list[Answer | BaseException], fragment: str
) -> None:
    module = _load_script()
    docker = FakeDocker([_missing(BUILDX_AUTH_ERROR)])

    with pytest.raises(module.PublicationError) as raised:
        _publish(module, docker, FakeApi(*answers))

    assert fragment in str(raised.value)
    assert str(raised.value) in _closed_vocabulary(module)
    assert TOKEN_SENTINEL not in str(raised.value)
    assert _no_registry_mutation(docker)


def test_a_denied_lookup_without_a_token_fails_closed_without_an_api() -> None:
    module = _load_script()
    docker = FakeDocker([_missing(BUILDX_AUTH_ERROR)])

    with pytest.raises(module.PublicationError) as raised:
        _publish(module, docker)

    assert str(raised.value) == module._LOOKUP_FAILED
    assert _no_registry_mutation(docker)


@pytest.mark.parametrize(
    "diagnostic",
    [
        BUILDX_NOT_FOUND,
        BUILDX_NOT_FOUND.replace("\n", "\r\n"),
        "manifest unknown",
        "unexpected status from HEAD request to "
        "https://ghcr.io/v2/owner/repo/manifests/tag: 404 Not Found",
    ],
)
def test_the_package_api_is_never_called_for_an_ordinary_absent_tag(
    diagnostic: str,
) -> None:
    module = _load_script()
    docker = FakeDocker([_missing(diagnostic), _missing(diagnostic), _lookup()])
    api = FakeApi()

    assert _publish(module, docker, api) == DIGEST
    assert api.paths == []


@pytest.mark.parametrize(
    "diagnostic",
    [
        BUILDX_NETWORK_ERROR,
        "unauthorized: authentication required",
        "dial tcp: network is unreachable",
        "unexpected status from HEAD request: 500 Internal Server Error",
        "unauthorized: authentication required; manifest unknown",
        BUILDX_NOT_FOUND + BUILDX_AUTH_ERROR,
        BUILDX_AUTH_ERROR + BUILDX_AUTH_ERROR,
        "WARNING: stale credentials\n" + BUILDX_AUTH_ERROR,
        BUILDX_AUTH_ERROR.replace("403 Forbidden", "401 Unauthorized"),
        BUILDX_AUTH_ERROR.replace("403 Forbidden", "429 Too Many Requests"),
        BUILDX_AUTH_ERROR.replace("403 Forbidden", "403 Forbidden: please retry"),
        BUILDX_AUTH_ERROR.replace("403 Forbidden", "502 Bad Gateway"),
        _token_denied("ghcr.io/someone/else/backend"),
        BUILDX_AUTH_ERROR.replace("ERROR: ", "error: "),
        BUILDX_AUTH_ERROR.replace("https://ghcr.io/token", "https://example.com/token"),
        f"ERROR: unexpected status from HEAD request to https://ghcr.io/v2/egorribun/"
        f"university_ecosystem/backend/manifests/{'b' * 40}: 403 Forbidden\n",
        f"ERROR: unexpected status from HEAD request to https://ghcr.io/v2/egorribun/"
        f"university_ecosystem/backend/manifests/{'a' * 40}: 401 Unauthorized\n",
        "denied: requested access to the resource is denied",
    ],
)
def test_the_package_api_is_called_only_for_the_denial_of_the_requested_image(
    diagnostic: str,
) -> None:
    module = _load_script()
    docker = FakeDocker([_missing(diagnostic)])
    api = FakeApi()

    with pytest.raises(module.PublicationError, match="remote tag lookup failed"):
        _publish(module, docker, api)

    assert api.paths == []
    assert _no_registry_mutation(docker)


@pytest.mark.parametrize(
    ("subject", "owner", "owner_path", "package_path"),
    [
        pytest.param(
            "ghcr.io/egorribun/university_ecosystem/backend",
            OWNER_USER,
            "/users/egorribun",
            "/users/egorribun/packages/container/university_ecosystem%2Fbackend",
            id="user-owner",
        ),
        pytest.param(
            "ghcr.io/example-org/repo.name/file-processor",
            OWNER_ORG,
            "/users/example-org",
            "/orgs/example-org/packages/container/repo.name%2Ffile-processor",
            id="organization-owner",
        ),
        pytest.param(
            "ghcr.io/o_w.n/re_po-1/img.v2",
            OWNER_USER,
            "/users/o_w.n",
            "/users/o_w.n/packages/container/re_po-1%2Fimg.v2",
            id="punctuation",
        ),
    ],
)
def test_each_ref_form_is_url_encoded_into_the_api_path(
    subject: str, owner: Answer, owner_path: str, package_path: str
) -> None:
    module = _load_script()
    final_ref = f"{subject}:{'b' * 40}"
    denied = _token_denied(subject)
    docker = FakeDocker([_missing(denied), _missing(denied), _lookup()])
    api = FakeApi(owner, PACKAGE_ABSENT, owner, PACKAGE_ABSENT)

    digest = module.publish_immutable_image(
        final_ref=final_ref,
        local_ref=LOCAL_REF,
        subject_name=subject,
        runner=docker,
        package_api=api,
    )

    assert digest == DIGEST
    assert api.paths == [owner_path, package_path] * 2
    name = package_path.rsplit("/packages/container/", 1)[1]
    assert "/" not in name
    assert "%25" not in package_path


@pytest.mark.parametrize(
    "subject",
    [
        "ghcr.io/../repo/image",
        "ghcr.io/owner/../image",
        "ghcr.io/owner/repo/..",
        "ghcr.io/owner/./image",
        "ghcr.io/owner/repo/...",
    ],
)
def test_dot_segments_never_reach_the_api_path(subject: str) -> None:
    module = _load_script()
    docker = FakeDocker([_missing(_token_denied(subject))])
    api = FakeApi()

    with pytest.raises(
        module.PublicationError, match="remote tag lookup failed closed"
    ):
        module.publish_immutable_image(
            final_ref=f"{subject}:{'b' * 40}",
            local_ref=LOCAL_REF,
            subject_name=subject,
            runner=docker,
            package_api=api,
        )

    assert api.paths == []


class FakeResponse:
    def __init__(self, status: int, body: bytes) -> None:
        self.status = status
        self.body = body
        self.limit: int | None = None

    def read(self, limit: int) -> bytes:
        self.limit = limit
        return self.body[:limit]


class FakeConnection:
    """Records one request and answers it; a redirect is returned, never followed."""

    def __init__(
        self,
        host: str,
        timeout: float,
        *,
        answer: FakeResponse,
        failure: BaseException | None,
        instances: list[FakeConnection],
    ) -> None:
        self.host = host
        self.timeout = timeout
        self.answer = answer
        self.failure = failure
        self.requests: list[tuple[str, str, dict[str, str]]] = []
        self.closed = False
        instances.append(self)

    def request(self, method: str, path: str, headers: dict[str, str]) -> None:
        self.requests.append((method, path, headers))
        if self.failure is not None:
            raise self.failure

    def getresponse(self) -> FakeResponse:
        return self.answer

    def close(self) -> None:
        self.closed = True


def _connector(
    answer: FakeResponse, failure: BaseException | None = None
) -> tuple[Callable[..., FakeConnection], list[FakeConnection]]:
    instances: list[FakeConnection] = []
    return (
        functools.partial(
            FakeConnection, answer=answer, failure=failure, instances=instances
        ),
        instances,
    )


def test_the_api_client_sends_one_bounded_authenticated_get() -> None:
    module = _load_script()
    answer = FakeResponse(301, b"x" * 10)
    connect, instances = _connector(answer)

    response = module.github_api(TOKEN_SENTINEL, connect=connect)("/users/o")

    assert (response.status, response.body) == (301, b"x" * 10)
    (used,) = instances
    assert (used.host, used.timeout, used.closed) == ("api.github.com", 20, True)
    ((method, path, headers),) = used.requests
    assert (method, path) == ("GET", "/users/o")
    assert headers["Authorization"] == f"Bearer {TOKEN_SENTINEL}"
    assert headers["Accept"] == "application/vnd.github+json"
    assert headers["X-GitHub-Api-Version"] == "2022-11-28"
    assert answer.limit == (1 << 20) + 1


def test_the_api_client_closes_the_connection_when_the_request_fails() -> None:
    module = _load_script()
    connect, instances = _connector(
        FakeResponse(200, b"{}"), failure=TimeoutError("timed out")
    )

    with pytest.raises(TimeoutError):
        module.github_api(TOKEN_SENTINEL, connect=connect)("/users/o")

    assert instances[0].closed is True


def _fake_run(docker: FakeDocker) -> Callable[..., subprocess.CompletedProcess[str]]:
    def run(command: Sequence[str], **_: object) -> subprocess.CompletedProcess[str]:
        return docker(command)

    return run


def _run_main(
    module: ModuleType,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    docker: FakeDocker,
    *,
    token: str | None,
) -> Path:
    output = tmp_path / "github-output"
    monkeypatch.setattr(module.subprocess, "run", _fake_run(docker))
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "publish_immutable_image.py",
            "--final-ref",
            FINAL_REF,
            "--local-ref",
            LOCAL_REF,
            "--subject-name",
            SUBJECT,
            "--github-output",
            str(output),
        ],
    )
    if token is None:
        monkeypatch.delenv("GITHUB_TOKEN", raising=False)
    else:
        monkeypatch.setenv("GITHUB_TOKEN", token)
    return output


def test_main_hands_the_token_to_the_api_client_and_never_prints_it(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    module = _load_script()
    docker = FakeDocker([_missing(BUILDX_AUTH_ERROR)] * 2 + [_lookup()])
    api = FakeApi(OWNER_USER, PACKAGE_ABSENT, OWNER_USER, PACKAGE_ABSENT)
    received: list[str] = []

    def factory(token: str) -> FakeApi:
        received.append(token)
        return api

    monkeypatch.setattr(module, "github_api", factory)
    output = _run_main(module, monkeypatch, tmp_path, docker, token=TOKEN_SENTINEL)

    assert module.main() == 0

    assert received == [TOKEN_SENTINEL]
    assert output.read_text(encoding="utf-8") == (
        f"digest={DIGEST}\nlocal_image_id={LOCAL_ID}\n"
    )
    captured = capsys.readouterr()
    assert TOKEN_SENTINEL not in captured.out + captured.err
    assert not any(
        TOKEN_SENTINEL in part for command in docker.commands for part in command
    )


def test_main_without_a_token_builds_no_api_client_and_fails_closed(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    module = _load_script()
    docker = FakeDocker([_missing(BUILDX_AUTH_ERROR)])

    def factory(token: str) -> FakeApi:
        raise AssertionError("no token, no API client")

    monkeypatch.setattr(module, "github_api", factory)
    output = _run_main(module, monkeypatch, tmp_path, docker, token=None)

    with pytest.raises(SystemExit):
        module.main()

    assert "remote tag lookup failed closed" in capsys.readouterr().err
    assert not output.exists()
    assert _no_registry_mutation(docker)


def test_main_reports_an_api_failure_without_the_token(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    module = _load_script()
    docker = FakeDocker([_missing(BUILDX_AUTH_ERROR)])
    monkeypatch.setattr(module, "github_api", lambda token: FakeApi(LEAKY))
    _run_main(module, monkeypatch, tmp_path, docker, token=TOKEN_SENTINEL)

    with pytest.raises(SystemExit):
        module.main()

    captured = capsys.readouterr()
    assert "the package lookup was unavailable" in captured.err
    assert TOKEN_SENTINEL not in captured.out + captured.err


def _reusable_build_job() -> tuple[dict[str, object], dict[str, dict[str, object]]]:
    workflow = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
    job = workflow["jobs"]["build"]
    return job, {str(step.get("name", "")): step for step in job["steps"]}


def test_the_publish_step_gets_the_job_token_and_the_job_already_may_read_packages() -> (
    None
):
    job, steps = _reusable_build_job()
    publish = steps["Publish or reuse scanned immutable image"]

    assert publish["env"] == {
        "FINAL_REF": "${{ steps.references.outputs.final_ref }}",
        "LOCAL_REF": "${{ steps.references.outputs.local_ref }}",
        "SUBJECT_NAME": "${{ steps.references.outputs.subject_name }}",
        "GITHUB_TOKEN": "${{ secrets.GITHUB_TOKEN }}",
    }
    # `write` includes `read`, which the Packages API lookup needs; a second
    # `packages: read` key would be a duplicate and add nothing.
    assert job["permissions"] == {
        "contents": "read",
        "packages": "write",
        "id-token": "write",
        "attestations": "write",
    }


def test_the_token_reaches_only_the_registry_login_the_publisher_and_the_verifier() -> (
    None
):
    _, steps = _reusable_build_job()

    holders = sorted(
        name
        for name, step in steps.items()
        if "GITHUB_TOKEN" in json.dumps(step) or "github.token" in json.dumps(step)
    )

    assert holders == [
        "Login to GHCR after local security gates",
        "Publish or reuse scanned immutable image",
        "Verify final signature and attestation",
    ]
    run = str(steps["Publish or reuse scanned immutable image"]["run"])
    assert "GITHUB_TOKEN" not in run
    assert "--token" not in run
    assert SCRIPT.read_text(encoding="utf-8").count("GITHUB_TOKEN") == 1


# ---------------------------------------------------------------------------
# Remaining fail-closed paths of the publisher itself.
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("stdout", "message"),
    [
        ("not json", "invalid JSON"),
        ('"sha256:zz"', "invalid digest"),
        ("42", "invalid digest"),
    ],
)
def test_a_malformed_remote_digest_fails_closed(stdout: str, message: str) -> None:
    module = _load_script()
    docker = FakeDocker([_result(stdout=stdout)])

    with pytest.raises(module.PublicationError, match=message):
        _publish(module, docker)

    assert _no_registry_mutation(docker)


@pytest.mark.parametrize(
    ("inspected", "message"),
    [
        (_result(stdout="not-an-image-id"), "invalid image ID"),
        (_result(returncode=1), "local image inspection failed"),
    ],
)
def test_an_unusable_local_image_fails_before_any_registry_access(
    inspected: subprocess.CompletedProcess[str], message: str
) -> None:
    module = _load_script()
    commands: list[tuple[str, ...]] = []

    def runner(command: Sequence[str]) -> subprocess.CompletedProcess[str]:
        commands.append(tuple(command))
        return inspected

    with pytest.raises(module.PublicationError, match=message):
        _publish(module, runner)

    assert commands == [
        ("docker", "image", "inspect", "--format", "{{.Id}}", LOCAL_REF)
    ]


@pytest.mark.parametrize(
    ("final_ref", "subject"),
    [
        (f"ghcr.io/egorribun/university_ecosystem/backend:{'A' * 40}", SUBJECT),
        ("ghcr.io/egorribun/university_ecosystem/backend:latest", SUBJECT),
        (FINAL_REF, "ghcr.io/egorribun/university_ecosystem/frontend"),
        (f"docker.io/library/backend:{'a' * 40}", SUBJECT),
    ],
)
def test_only_a_canonical_exact_sha_ghcr_reference_is_published(
    final_ref: str, subject: str
) -> None:
    module = _load_script()
    docker = FakeDocker([])

    with pytest.raises(module.PublicationError, match="canonical GHCR exact-SHA tag"):
        module.publish_immutable_image(
            final_ref=final_ref,
            local_ref=LOCAL_REF,
            subject_name=subject,
            runner=docker,
        )

    assert docker.commands == []


def test_a_pushed_tag_that_cannot_be_resolved_afterwards_fails_closed() -> None:
    module = _load_script()
    docker = FakeDocker([_missing(), _missing(), _missing()])

    with pytest.raises(module.PublicationError, match="cannot be resolved"):
        _publish(module, docker)

    assert sum(command[:2] == ("docker", "push") for command in docker.commands) == 1


def test_running_the_script_exits_with_the_publisher_status(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    docker = FakeDocker([_lookup()])
    module = _load_script()
    output = _run_main(module, monkeypatch, tmp_path, docker, token=None)

    with pytest.raises(SystemExit) as raised:
        runpy.run_path(str(SCRIPT), run_name="__main__")

    assert raised.value.code == 0
    assert output.read_text(encoding="utf-8").startswith(f"digest={DIGEST}\n")


@pytest.mark.parametrize(
    "subject",
    ["docker.io/library/backend", "ghcr.io/egorribun/backend", "ghcr.io/A/b/c", ""],
)
def test_only_a_canonical_ghcr_image_name_is_published(subject: str) -> None:
    module = _load_script()
    docker = FakeDocker([])

    with pytest.raises(module.PublicationError, match="canonical GHCR image name"):
        module.publish_immutable_image(
            final_ref=FINAL_REF,
            local_ref=LOCAL_REF,
            subject_name=subject,
            runner=docker,
        )

    assert docker.commands == []
