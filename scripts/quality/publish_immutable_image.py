#!/usr/bin/env python3
"""Create an exact-SHA image tag once, or safely reuse identical content."""

from __future__ import annotations

import argparse
import http.client
import json
import os
import re
import subprocess
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import NamedTuple
from urllib.parse import quote

_DIGEST = re.compile(r"^sha256:[0-9a-f]{64}$")
_IMAGE_ID = re.compile(r"^sha256:[0-9a-f]{64}$")
_SUBJECT = re.compile(r"^ghcr\.io/[a-z0-9_.-]+/[a-z0-9_.-]+/[a-z0-9_.-]+$")
_FINAL_REF = re.compile(
    r"^(ghcr\.io/[a-z0-9_.-]+/[a-z0-9_.-]+/[a-z0-9_.-]+):([0-9a-f]{40})$"
)
_MANIFEST_UNKNOWN = re.compile(r"\bmanifest unknown\b", re.IGNORECASE)
_MANIFEST_404 = re.compile(
    r"(?:HEAD|GET) request to https://ghcr\.io/v2/.+/manifests/.+"
    r"\b404 Not Found\b",
    re.IGNORECASE,
)
_FAIL_CLOSED_LOOKUP = re.compile(
    r"\b(?:unauthorized|authentication required|denied|401|403|429|5[0-9]{2}|"
    r"timeout|timed out|network is unreachable|dial tcp|tls handshake)\b",
    re.IGNORECASE,
)

_GITHUB_API_HOST = "api.github.com"
_GITHUB_API_TIMEOUT_SECONDS = 20
_GITHUB_API_BODY_LIMIT_BYTES = 1 << 20
_OWNER_API_PREFIX = {"User": "users", "Organization": "orgs"}

# Closed vocabulary: no diagnostic below ever carries a status line, a URL, a
# response body or the token that authorized the request.
_LOOKUP_FAILED = "remote tag lookup failed closed"
_PACKAGE_EXISTS = f"{_LOOKUP_FAILED}: the package exists but the lookup was denied"
_PACKAGE_UNAUTHORIZED = f"{_LOOKUP_FAILED}: the package lookup was not authorized"
_PACKAGE_UNAVAILABLE = f"{_LOOKUP_FAILED}: the package lookup was unavailable"
_PACKAGE_UNRECOGNIZED = (
    f"{_LOOKUP_FAILED}: the package lookup returned an unrecognized response"
)

CommandRunner = Callable[[Sequence[str]], subprocess.CompletedProcess[str]]


class ApiResponse(NamedTuple):
    """Status and bounded body of one GitHub REST API answer."""

    status: int
    body: bytes


PackageApi = Callable[[str], ApiResponse]


class PublicationError(RuntimeError):
    """Raised when immutable image publication cannot be proven safe."""


def github_api(
    token: str,
    *,
    connect: Callable[..., http.client.HTTPSConnection] = http.client.HTTPSConnection,
) -> PackageApi:
    """Return a GET-only GitHub API client that never follows a redirect.

    The token only ever travels in the Authorization header of this connection.
    """
    headers = {
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "User-Agent": "university-ecosystem-image-publisher",
        "X-GitHub-Api-Version": "2022-11-28",
    }

    def get(path: str) -> ApiResponse:
        connection = connect(_GITHUB_API_HOST, timeout=_GITHUB_API_TIMEOUT_SECONDS)
        try:
            connection.request("GET", path, headers=headers)
            response = connection.getresponse()
            return ApiResponse(
                response.status, response.read(_GITHUB_API_BODY_LIMIT_BYTES + 1)
            )
        finally:
            connection.close()

    return get


def _default_runner(command: Sequence[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(  # noqa: S603 - fixed docker executable and validated refs
        list(command),
        check=False,
        capture_output=True,
        text=True,
    )


def _required(
    runner: CommandRunner,
    command: Sequence[str],
    *,
    operation: str,
) -> str:
    result = runner(command)
    if result.returncode != 0:
        raise PublicationError(f"{operation} failed")
    return result.stdout.strip()


def _tag_not_found(final_ref: str) -> re.Pattern[str]:
    """Match the line buildx prints when the registry answers 404 for the tag.

    ``docker buildx imagetools inspect`` reports an absent tag as
    ``ERROR: <ref>: not found`` rather than the registry's own error code. Only
    that exact line for the requested reference means "absent"; any other
    diagnostic (authorization, transport, a different reference) stays an error.
    """
    return re.compile(
        rf"^ERROR: {re.escape(final_ref)}: not found[ \t\r]*$", re.MULTILINE
    )


def _registry_denial(final_ref: str) -> re.Pattern[str]:
    """Match the one-line buildx diagnostic for a 403 about the requested image.

    GHCR answers 403 (DENIED) instead of 404 for a package that does not exist
    yet, so a first publish looks exactly like a lookup the registry refused.
    Only a single line that names this repository, either at the token endpoint
    or at its manifest, qualifies; the GitHub Packages API then decides.
    """
    subject, _, tag = final_ref.rpartition(":")
    path = subject.removeprefix("ghcr.io/")
    scope = re.escape(quote(path, safe=""))
    manifest = re.escape(f"https://ghcr.io/v2/{path}/manifests/{tag}")
    return re.compile(
        r"ERROR: (?:"
        r"failed to authorize: failed to fetch (?:anonymous|oauth) token: "
        r"unexpected status from (?:GET|POST) request to https://ghcr\.io/token"
        rf"(?:\?scope=repository%3A{scope}%3Apull(?:%2Cpush)?&service=ghcr\.io)?"
        rf"|(?:failed to do request: )?unexpected status from (?:HEAD|GET) request to "
        rf"{manifest}"
        r"): 403 Forbidden"
    )


def _is_registry_denial(diagnostic: str, final_ref: str) -> bool:
    lines = [line.strip() for line in diagnostic.splitlines() if line.strip()]
    return (
        len(lines) == 1 and _registry_denial(final_ref).fullmatch(lines[0]) is not None
    )


def _api_get(package_api: PackageApi, path: str) -> ApiResponse:
    try:
        return package_api(path)
    except (OSError, http.client.HTTPException, ValueError):
        # Nothing of the failure is kept: a malformed header error would quote
        # the Authorization value.
        raise PublicationError(_PACKAGE_UNAVAILABLE) from None


def _unexpected_status(status: int) -> PublicationError:
    if status in {401, 403}:
        return PublicationError(_PACKAGE_UNAUTHORIZED)
    if status == 429 or status >= 500:
        return PublicationError(_PACKAGE_UNAVAILABLE)
    return PublicationError(_PACKAGE_UNRECOGNIZED)


def _json_object(body: bytes) -> dict[str, object] | None:
    if len(body) > _GITHUB_API_BODY_LIMIT_BYTES:
        return None
    try:
        document = json.loads(body)
    except ValueError:
        return None
    return document if isinstance(document, dict) else None


def _package_coordinates(subject_name: str) -> tuple[str, str]:
    """Split ``ghcr.io/<owner>/<repo>/<image>`` into owner and package name."""
    _, owner, name = subject_name.split("/", 2)
    if any(not part.strip(".") for part in (owner, *name.split("/"))):
        raise PublicationError(_LOOKUP_FAILED)
    return owner, name


def _require_package_absent(
    subject_name: str,
    package_api: PackageApi | None,
) -> None:
    """Return only when GitHub itself answers a clean 404 for the package.

    A 404 means the package does not exist (or is invisible to this token, which
    cannot push to it either); every other answer, including a package that does
    exist, raises. The registry's own 403 is never taken as proof of absence.
    """
    if package_api is None:
        raise PublicationError(_LOOKUP_FAILED)
    owner, name = _package_coordinates(subject_name)
    owner_response = _api_get(package_api, f"/users/{quote(owner, safe='')}")
    if owner_response.status != 200:
        raise _unexpected_status(owner_response.status)
    owner_document = _json_object(owner_response.body)
    owner_type = None if owner_document is None else owner_document.get("type")
    prefix = _OWNER_API_PREFIX.get(owner_type) if isinstance(owner_type, str) else None
    if prefix is None:
        raise PublicationError(_PACKAGE_UNRECOGNIZED)

    package_path = (
        f"/{prefix}/{quote(owner, safe='')}/packages/container/{quote(name, safe='')}"
    )
    response = _api_get(package_api, package_path)
    if response.status == 404:
        error = _json_object(response.body)
        if error is not None and isinstance(error.get("message"), str):
            return
        raise PublicationError(_PACKAGE_UNRECOGNIZED)
    if response.status == 200:
        raise PublicationError(_PACKAGE_EXISTS)
    raise _unexpected_status(response.status)


def _resolve_remote_digest(
    final_ref: str,
    runner: CommandRunner,
    package_api: PackageApi | None = None,
) -> str | None:
    result = runner(
        (
            "docker",
            "buildx",
            "imagetools",
            "inspect",
            final_ref,
            "--format",
            "{{json .Manifest.Digest}}",
        )
    )
    if result.returncode == 0:
        try:
            digest = json.loads(result.stdout.strip())
        except json.JSONDecodeError as error:
            raise PublicationError("remote tag lookup returned invalid JSON") from error
        if not isinstance(digest, str) or _DIGEST.fullmatch(digest) is None:
            raise PublicationError("remote tag lookup returned an invalid digest")
        return digest

    diagnostic = f"{result.stdout}\n{result.stderr}"
    if _is_registry_denial(diagnostic, final_ref):
        _require_package_absent(final_ref.rpartition(":")[0], package_api)
        return None
    if _FAIL_CLOSED_LOOKUP.search(diagnostic):
        raise PublicationError(_LOOKUP_FAILED)
    if (
        _tag_not_found(final_ref).search(diagnostic)
        or _MANIFEST_UNKNOWN.search(diagnostic)
        or _MANIFEST_404.search(diagnostic)
    ):
        return None
    raise PublicationError(_LOOKUP_FAILED)


def _image_id(reference: str, runner: CommandRunner) -> str:
    image_id = _required(
        runner,
        ("docker", "image", "inspect", "--format", "{{.Id}}", reference),
        operation="local image inspection",
    )
    if _IMAGE_ID.fullmatch(image_id) is None:
        raise PublicationError("image inspection returned an invalid image ID")
    return image_id


def _require_remote_matches_local(
    *,
    digest: str,
    local_image_id: str,
    subject_name: str,
    runner: CommandRunner,
) -> None:
    digest_ref = f"{subject_name}@{digest}"
    _required(
        runner,
        ("docker", "pull", digest_ref),
        operation="immutable image pull",
    )
    remote_image_id = _image_id(digest_ref, runner)
    if remote_image_id != local_image_id:
        raise PublicationError(
            "exact-SHA tag already resolves to different image content"
        )


def publish_immutable_image(
    *,
    final_ref: str,
    local_ref: str,
    subject_name: str,
    runner: CommandRunner = _default_runner,
    package_api: PackageApi | None = None,
) -> str:
    """Reuse identical remote content or create the exact-SHA tag once."""
    if _SUBJECT.fullmatch(subject_name) is None:
        raise PublicationError("subject name must be a canonical GHCR image name")
    final_match = _FINAL_REF.fullmatch(final_ref)
    if final_match is None or final_match.group(1) != subject_name:
        raise PublicationError("final reference must be a canonical GHCR exact-SHA tag")

    local_image_id = _image_id(local_ref, runner)
    existing_digest = _resolve_remote_digest(final_ref, runner, package_api)
    if existing_digest is not None:
        _require_remote_matches_local(
            digest=existing_digest,
            local_image_id=local_image_id,
            subject_name=subject_name,
            runner=runner,
        )
        return existing_digest

    # Repeat the lookup immediately before the only remote mutation. This closes
    # races between serialized release re-runs; a concurrently-created identical
    # tag is reused, while different content fails before docker push can replace it.
    raced_digest = _resolve_remote_digest(final_ref, runner, package_api)
    if raced_digest is not None:
        _require_remote_matches_local(
            digest=raced_digest,
            local_image_id=local_image_id,
            subject_name=subject_name,
            runner=runner,
        )
        return raced_digest

    _required(
        runner,
        ("docker", "tag", local_ref, final_ref),
        operation="local exact-SHA tag creation",
    )
    _required(
        runner,
        ("docker", "push", final_ref),
        operation="exact-SHA image publication",
    )
    published_digest = _resolve_remote_digest(final_ref, runner, package_api)
    if published_digest is None:
        raise PublicationError("published exact-SHA tag cannot be resolved")
    _require_remote_matches_local(
        digest=published_digest,
        local_image_id=local_image_id,
        subject_name=subject_name,
        runner=runner,
    )
    return published_digest


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--final-ref", required=True)
    parser.add_argument("--local-ref", required=True)
    parser.add_argument("--subject-name", required=True)
    parser.add_argument("--github-output", type=Path, required=True)
    args = parser.parse_args()
    token = os.environ.get("GITHUB_TOKEN", "")
    try:
        digest = publish_immutable_image(
            final_ref=args.final_ref,
            local_ref=args.local_ref,
            subject_name=args.subject_name,
            package_api=github_api(token) if token else None,
        )
    except PublicationError as error:
        parser.error(str(error))
    local_image_id = _image_id(args.local_ref, _default_runner)
    with args.github_output.open("a", encoding="utf-8", newline="\n") as output:
        output.write(f"digest={digest}\nlocal_image_id={local_image_id}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
