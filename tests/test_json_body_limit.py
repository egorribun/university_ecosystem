"""Non-upload bodies get a small cap; multipart uploads keep the large one."""

from __future__ import annotations

import pytest
import pytest_asyncio
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from httpx import ASGITransport, AsyncClient

from app.core.middleware.content_size import ContentSizeLimitMiddleware

_UPLOAD_CAP = 64 * 1024
_SMALL_CAP = 2 * 1024


def _app(max_json_bytes: int | None = _SMALL_CAP) -> FastAPI:
    application = FastAPI()
    application.add_middleware(
        ContentSizeLimitMiddleware,
        max_bytes=_UPLOAD_CAP,
        max_json_bytes=max_json_bytes,
    )

    @application.post("/echo")
    async def echo(request: Request) -> JSONResponse:
        return JSONResponse({"length": len(await request.body())})

    return application


@pytest_asyncio.fixture
async def client():
    async with AsyncClient(
        transport=ASGITransport(app=_app()), base_url="http://test"
    ) as http:
        yield http


async def _chunks(total: int, step: int = 512):
    sent = 0
    while sent < total:
        piece = min(step, total - sent)
        sent += piece
        yield b"x" * piece


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "content_type",
    [
        "application/json",
        "application/json; charset=utf-8",
        "application/problem+json",
        "application/x-www-form-urlencoded",
        "text/plain",
        "application/octet-stream",
    ],
)
async def test_declared_oversized_non_upload_body_is_413(
    client: AsyncClient, content_type: str
) -> None:
    response = await client.post(
        "/echo", content=b"x" * (_SMALL_CAP + 1), headers={"content-type": content_type}
    )

    assert response.status_code == 413
    assert response.json()["detail"] == "Payload Too Large (max 2 KB)"


@pytest.mark.asyncio
async def test_declared_oversized_body_without_content_type_is_413(
    client: AsyncClient,
) -> None:
    response = await client.post("/echo", content=b"x" * (_SMALL_CAP + 1))

    assert response.status_code == 413


@pytest.mark.asyncio
async def test_streamed_oversized_json_body_is_413(client: AsyncClient) -> None:
    response = await client.post(
        "/echo",
        content=_chunks(_SMALL_CAP * 3),
        headers={"content-type": "application/json"},
    )

    assert response.status_code == 413


@pytest.mark.asyncio
async def test_json_body_within_the_cap_is_delivered(client: AsyncClient) -> None:
    response = await client.post(
        "/echo",
        content=b"x" * _SMALL_CAP,
        headers={"content-type": "application/json"},
    )

    assert response.status_code == 200
    assert response.json() == {"length": _SMALL_CAP}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "content_type",
    ["multipart/form-data; boundary=x", "Multipart/Form-Data; boundary=x"],
)
async def test_multipart_upload_keeps_the_large_cap(
    client: AsyncClient, content_type: str
) -> None:
    size = _SMALL_CAP * 8
    response = await client.post(
        "/echo", content=b"x" * size, headers={"content-type": content_type}
    )

    assert response.status_code == 200
    assert response.json() == {"length": size}


@pytest.mark.asyncio
async def test_multipart_upload_above_the_large_cap_is_413(
    client: AsyncClient,
) -> None:
    response = await client.post(
        "/echo",
        content=b"x" * (_UPLOAD_CAP + 1),
        headers={"content-type": "multipart/form-data; boundary=x"},
    )

    assert response.status_code == 413


@pytest.mark.asyncio
async def test_without_a_small_cap_every_body_uses_the_large_cap() -> None:
    async with AsyncClient(
        transport=ASGITransport(app=_app(max_json_bytes=None)), base_url="http://test"
    ) as http:
        response = await http.post(
            "/echo",
            content=b"x" * (_SMALL_CAP * 4),
            headers={"content-type": "application/json"},
        )

    assert response.status_code == 200


@pytest.mark.asyncio
async def test_a_small_cap_above_the_large_cap_does_not_raise_it() -> None:
    application = FastAPI()
    application.add_middleware(
        ContentSizeLimitMiddleware, max_bytes=_SMALL_CAP, max_json_bytes=_UPLOAD_CAP
    )

    @application.post("/echo")
    async def echo(request: Request) -> JSONResponse:
        return JSONResponse({"length": len(await request.body())})

    async with AsyncClient(
        transport=ASGITransport(app=application), base_url="http://test"
    ) as http:
        response = await http.post(
            "/echo",
            content=b"x" * (_SMALL_CAP + 1),
            headers={"content-type": "application/json"},
        )

    assert response.status_code == 413


@pytest.mark.asyncio
@pytest.mark.parametrize("path", ["/auth/login/json", "/auth/register"])
async def test_application_refuses_an_oversized_anonymous_json_body(
    async_client: AsyncClient, path: str
) -> None:
    from app.core.config import settings

    body = b'{"email":"' + b"a" * (settings.max_json_body_bytes + 1) + b'"}'

    response = await async_client.post(
        path, content=body, headers={"content-type": "application/json"}
    )

    assert response.status_code == 413, response.text
    assert response.json()["detail"] == "Payload Too Large (max 1 MB)"
