"""MVP contract for the retired backend GraphQL HTTP surface."""

import pytest
from httpx import AsyncClient


@pytest.mark.asyncio
async def test_backend_graphql_paths_return_not_found(root_client: AsyncClient) -> None:
    for path in ("/graphql", "/graphql/", "/graphql/query"):
        response = await root_client.post(path, json={"query": "{ __typename }"})
        assert response.status_code == 404, path

    get_response = await root_client.get("/graphql", params={"query": "{ __typename }"})
    assert get_response.status_code == 404
