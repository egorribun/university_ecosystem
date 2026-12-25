"""Which request paths the CSRF middleware leaves unprotected."""

import httpx
import pytest
from fastapi import FastAPI

from app.core.csrf import CSRFMiddleware

_SECRET = "s" * 32


def _client(*prefixes: str) -> httpx.AsyncClient:
    app = FastAPI()

    @app.post("/{path:path}")
    async def _accept(path: str) -> dict[str, str]:
        return {"path": path}

    app.add_middleware(
        CSRFMiddleware, csrf_hmac_secret=_SECRET, exempt_prefixes=prefixes
    )
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    )


@pytest.mark.parametrize("prefix", ["", "/", "//"])
def test_a_prefix_that_would_exempt_every_path_is_refused(prefix: str) -> None:
    with pytest.raises(ValueError) as error:
        CSRFMiddleware(
            FastAPI(), csrf_hmac_secret=_SECRET, exempt_prefixes=("/internal", prefix)
        )

    assert str(error.value) == (
        f"CSRF exempt prefix {prefix!r} would disable the protection for every path."
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("prefix", "path", "status"),
    [
        ("/internal", "/internal", 200),
        ("/internal", "/internal/jobs/run", 200),
        ("/internal/", "/internal", 200),
        ("/internal", "/internal-other", 403),
        ("/internal", "/api/internal", 403),
        ("/exportX", "/export", 403),
        ("/exportX", "/exportX", 200),
    ],
)
async def test_exemption_covers_the_prefix_and_what_is_below_it(
    prefix: str, path: str, status: int
) -> None:
    async with _client(prefix) as client:
        response = await client.post(path)

    assert response.status_code == status


@pytest.mark.asyncio
async def test_without_configured_prefixes_every_path_is_protected() -> None:
    async with _client() as client:
        response = await client.post("/internal")

    assert response.status_code == 403
