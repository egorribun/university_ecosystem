from unittest.mock import patch

import pytest
from httpx import AsyncClient

from app.api.internal import INTERNAL_ROUTE_PREFIXES
from app.core.internal_access import InternalAccessMiddleware


@pytest.mark.asyncio
async def test_internal_routes_absent_from_openapi(root_client: AsyncClient):
    response = await root_client.get("/api/openapi.json")
    assert response.status_code == 200

    schema = response.json()
    paths = schema.get("paths", {})
    for prefix in INTERNAL_ROUTE_PREFIXES:
        leaked = [path for path in paths if path.startswith(prefix)]
        assert not leaked, leaked


@pytest.mark.asyncio
async def test_internal_routes_require_token(root_client: AsyncClient):
    # Patch _is_allowed_ip_from_scope to return False, simulating request from external IP
    with patch.object(
        InternalAccessMiddleware, "_is_allowed_ip_from_scope", return_value=False
    ):
        response = await root_client.get("/api/v1/admin/dlq/stats")

        assert response.status_code == 403
        assert response.json()["detail"] == "Internal API access denied"


def test_only_the_hub_callbacks_are_internal_under_the_chat_prefix():
    """The ws-hub callbacks are internal without covering the public chat API."""

    assert [
        prefix
        for prefix in INTERNAL_ROUTE_PREFIXES
        if prefix.startswith("/api/v1/chat")
    ] == ["/api/v1/chat/check-participant", "/api/v1/chat/presence-changes"]


@pytest.mark.asyncio
async def test_chat_participant_endpoint_denies_external_client(
    root_client: AsyncClient,
):
    """An external caller cannot reach the participant authorization handler."""

    with patch.object(
        InternalAccessMiddleware, "_is_allowed_ip_from_scope", return_value=False
    ):
        response = await root_client.get(
            "/api/v1/chat/check-participant",
            params={
                "user_id": "00000000-0000-0000-0000-000000000001",
                "room_id": "00000000-0000-0000-0000-000000000002",
            },
        )

    # Not 403: the hub reads that as "this user is not a participant".
    assert response.status_code == 401
    assert response.json()["detail"] == "Internal API access denied"
