"""MVP contract for the retired backend GraphQL HTTP surface."""

import importlib.util

import pytest
from httpx import AsyncClient

from app.main import app

_RETIRED_GRAPHQL_PATHS = ("/graphql", "/graphql/", "/graphql/query", "/api/v1/graphql")


@pytest.mark.asyncio
async def test_backend_graphql_paths_return_not_found(root_client: AsyncClient) -> None:
    for path in _RETIRED_GRAPHQL_PATHS:
        response = await root_client.post(path, json={"query": "{ __typename }"})
        assert response.status_code == 404, path

        get_response = await root_client.get(path, params={"query": "{ __typename }"})
        assert get_response.status_code == 404, path


def test_backend_registers_no_graphql_route_or_module() -> None:
    route_paths = [str(getattr(route, "path", "")) for route in app.routes]
    assert not [path for path in route_paths if "graphql" in path.lower()]
    assert importlib.util.find_spec("app.graphql") is None
    assert importlib.util.find_spec("app.services.auth.graphql_token_validator") is None
