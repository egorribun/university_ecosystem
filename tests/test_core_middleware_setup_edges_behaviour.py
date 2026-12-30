"""Behaviour tests for the hub callback matcher in middleware setup."""

from __future__ import annotations

import uuid
from types import SimpleNamespace

import pytest
from starlette.datastructures import Headers
from starlette.requests import Request

from app.core.internal_access import PRESENCE_CALLBACK_PATH, ROOM_JOIN_CALLBACK_PATH
from app.core.middleware.setup import _hub_callback

_HEADER_NAME = "X-Internal-Check"


def _build_settings(
    header_name: str | None = _HEADER_NAME,
    header_value: str | None = None,
) -> SimpleNamespace:
    return SimpleNamespace(
        internal_auth_header=header_name,
        internal_auth_token=header_value,
    )


def _build_request(
    *,
    path: str | None = None,
    headers: Headers | None = None,
    include_path: bool = True,
    include_headers: bool = True,
) -> Request:
    scope: dict[str, object] = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "query_string": b"",
        "client": ("127.0.0.1", 12345),
        "server": ("testserver", 80),
    }
    if include_path:
        scope["path"] = path
        if isinstance(path, str):
            scope["raw_path"] = path.encode("latin-1")
    if include_headers:
        scope["headers"] = headers.raw if headers is not None else []
    return Request(scope)


@pytest.mark.parametrize(
    "path",
    [ROOM_JOIN_CALLBACK_PATH, PRESENCE_CALLBACK_PATH],
)
@pytest.mark.parametrize("suffix", ["", "/", "///"])
def test_hub_callback_accepts_exact_and_trailing_slash_paths_with_valid_header(
    path: str,
    suffix: str,
) -> None:
    expected_value = f"sample-{uuid.uuid4().hex}"
    has_header = _hub_callback(_build_settings(header_value=expected_value))
    request = _build_request(
        path=f"{path}{suffix}",
        headers=Headers({_HEADER_NAME: expected_value}),
    )

    assert has_header(request) is True


@pytest.mark.parametrize(
    "path",
    [ROOM_JOIN_CALLBACK_PATH, PRESENCE_CALLBACK_PATH],
)
@pytest.mark.parametrize("suffix", ["", "/"])
def test_hub_callback_rejects_missing_or_wrong_header_on_callback_paths(
    path: str,
    suffix: str,
) -> None:
    expected_value = f"sample-{uuid.uuid4().hex}"
    wrong_value = f"other-{uuid.uuid4().hex}"
    has_header = _hub_callback(_build_settings(header_value=expected_value))
    target_path = f"{path}{suffix}"

    assert has_header(_build_request(path=target_path, headers=Headers())) is False
    assert (
        has_header(
            _build_request(
                path=target_path,
                headers=Headers({_HEADER_NAME: wrong_value}),
            )
        )
        is False
    )
    assert (
        has_header(
            _build_request(
                path=target_path,
                headers=Headers({_HEADER_NAME: ""}),
            )
        )
        is False
    )
    assert (
        has_header(
            _build_request(
                path=target_path,
                headers=Headers({"X-Other-Header": expected_value}),
            )
        )
        is False
    )


@pytest.mark.parametrize(
    "path",
    [
        f"{ROOM_JOIN_CALLBACK_PATH}X",
        f"{ROOM_JOIN_CALLBACK_PATH}X/",
        f"{ROOM_JOIN_CALLBACK_PATH} ",
        f"{ROOM_JOIN_CALLBACK_PATH}/ ",
        f"{ROOM_JOIN_CALLBACK_PATH}/extra",
        f"{PRESENCE_CALLBACK_PATH}X",
        f"{PRESENCE_CALLBACK_PATH}X/",
        f"{PRESENCE_CALLBACK_PATH} ",
        f"{PRESENCE_CALLBACK_PATH}/ ",
        f"{PRESENCE_CALLBACK_PATH}/extra",
        f"/prefix{ROOM_JOIN_CALLBACK_PATH}",
        "/other",
        "/",
        "",
    ],
)
def test_hub_callback_rejects_non_slash_suffixes_and_other_paths_with_valid_header(
    path: str,
) -> None:
    expected_value = f"sample-{uuid.uuid4().hex}"
    has_header = _hub_callback(_build_settings(header_value=expected_value))
    request = _build_request(
        path=path,
        headers=Headers({_HEADER_NAME: expected_value}),
    )

    assert has_header(request) is False


@pytest.mark.parametrize(
    "path",
    [ROOM_JOIN_CALLBACK_PATH, PRESENCE_CALLBACK_PATH],
)
def test_hub_callback_returns_false_when_headers_are_absent_from_scope(
    path: str,
) -> None:
    expected_value = f"sample-{uuid.uuid4().hex}"
    has_header = _hub_callback(_build_settings(header_value=expected_value))
    request = _build_request(path=path, include_headers=False)

    assert "headers" not in request.scope
    assert has_header(request) is False


@pytest.mark.parametrize("include_path", [False, True])
def test_hub_callback_returns_false_when_path_is_absent_or_none(
    include_path: bool,
) -> None:
    expected_value = f"sample-{uuid.uuid4().hex}"
    has_header = _hub_callback(_build_settings(header_value=expected_value))
    request = _build_request(
        path=None,
        headers=Headers({_HEADER_NAME: expected_value}),
        include_path=include_path,
    )

    if include_path:
        assert request.scope["path"] is None
    else:
        assert "path" not in request.scope
    assert has_header(request) is False


@pytest.mark.parametrize(
    ("header_name", "use_value"),
    [
        ("", True),
        (None, True),
        (_HEADER_NAME, False),
        (_HEADER_NAME, None),
    ],
)
@pytest.mark.parametrize(
    "path",
    [ROOM_JOIN_CALLBACK_PATH, PRESENCE_CALLBACK_PATH],
)
def test_hub_callback_rejects_unconfigured_header_settings(
    path: str,
    header_name: str | None,
    use_value: bool | None,
) -> None:
    expected_value = f"sample-{uuid.uuid4().hex}"
    configured_value: str | None
    if use_value is True:
        configured_value = expected_value
    elif use_value is False:
        configured_value = ""
    else:
        configured_value = None
    has_header = _hub_callback(_build_settings(header_name, configured_value))
    request = _build_request(
        path=path,
        headers=Headers({_HEADER_NAME: expected_value}),
    )

    assert has_header(request) is False
