import json
import re
from pathlib import Path

import pytest
from httpx import AsyncClient

_ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.asyncio
async def test_api_v1_prefix(async_client: AsyncClient):
    """Test that API v1 prefix is working."""
    # We use /api/v1/news as a sample endpoint
    response = await async_client.get(
        "http://testserver/api/v1/news",
        headers={"X-Disable-Query-Budget": "true"},
    )
    # Should be 200 (public endpoint) or 401/403, but NOT 404
    assert response.status_code != 404


@pytest.mark.asyncio
async def test_root_endpoints(async_client: AsyncClient):
    """Test that root endpoints are available."""
    response = await async_client.get("http://testserver/healthz")
    if response.status_code != 200:
        pass
    assert response.status_code == 200
    assert response.json()["db"] == "ok"

    response = await async_client.get("http://testserver/ready")
    assert response.status_code == 200
    assert response.json()["status"] == "ready"


def test_the_chat_socket_is_not_served_by_the_application(app):
    """/ws/chat belongs to ws-hub: every edge and the dev server route it there."""
    from starlette.testclient import TestClient
    from starlette.websockets import WebSocketDisconnect

    client = TestClient(app)
    with pytest.raises(WebSocketDisconnect) as exc:
        with client.websocket_connect("/ws/chat"):
            pass
    # Starlette's answer for an address without a route.
    assert exc.value.code == 1000


def test_removal_list_names_the_addresses_the_application_served() -> None:
    """The removal list of the policy tells a client which addresses are gone and
    which one to call instead. Only the admin router was also mounted without the
    version prefix, no route is served that way any more, and a replacement must be
    a route of the application."""
    paths = json.loads(
        (_ROOT / "tests/contracts/snapshots/api_openapi_v1.json").read_text("utf-8")
    )["paths"]
    # The duplicate admin addresses are removed: nothing is served twice.
    assert [path for path in paths if f"/api/v1{path}" in paths] == []

    policy = (_ROOT / "docs/api_versioning.md").read_text(encoding="utf-8")
    section = policy.split("## One-time v1 removal exception: unused operations")[1]
    section = section.split("\n## ")[0]
    bullets = [" ".join(bullet.split()) for bullet in section.split("\n- ")[1:]]
    assert bullets
    for bullet in bullets:
        if "without the `/api/v1` prefix" in bullet:
            assert "/api/v1/admin/" in bullet, bullet

    replacements = re.findall(r"stay at `([A-Z]+) ([^`]+)`", " ".join(bullets))
    assert replacements
    for method, path in replacements:
        assert method.lower() in paths.get(path, {}), f"{method} {path}"
