import pytest
from httpx import AsyncClient

from app.auth.security import get_password_hash


async def _login(
    async_client: AsyncClient, email: str, password: str
) -> dict[str, str]:
    response = await async_client.post(
        "/auth/login",
        data={"username": email, "password": password},
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert response.status_code == 200
    token = response.cookies.get("access_token_v2")
    async_client.cookies.delete("access_token_v2")
    csrf_refresh = await async_client.get("/auth/csrf-cookie")
    assert csrf_refresh.status_code == 200
    return {"Authorization": f"Bearer {token}"}


@pytest.mark.asyncio
async def test_chat_full_lifecycle(
    async_client, user_factory, _rate_limit_redis_client
):
    password = "Lifecycle123!"
    user = await user_factory(
        hashed_password=await get_password_hash(password), role="admin"
    )
    other = await user_factory()

    headers = await _login(async_client, user.email, password)
    headers["X-Disable-Query-Budget"] = "true"

    create_resp = await async_client.post(
        "/chats", json={"participant_id": str(other.id)}, headers=headers
    )
    assert create_resp.status_code == 200
    chat_id = create_resp.json()["id"]

    send_resp = await async_client.post(
        f"/chats/{chat_id}/messages",
        data={"content": "Hello"},
        headers=headers,
    )
    assert send_resp.status_code == 200

    initial_messages = await async_client.get(
        f"/chats/{chat_id}/messages", headers=headers
    )
    assert initial_messages.status_code == 200
    assert initial_messages.json()["items"]

    clear_resp = await async_client.post(f"/chats/{chat_id}/clear", headers=headers)
    assert clear_resp.status_code == 200
    assert clear_resp.json()["status"] == "cleared"
    assert clear_resp.json()["deleted_messages"] == 1

    cleared_messages = await async_client.get(
        f"/chats/{chat_id}/messages", headers=headers
    )
    assert cleared_messages.status_code == 200
    assert cleared_messages.json()["items"] == []

    # Flush rate limit counters before final operations to avoid 429
    await _rate_limit_redis_client.flushall()

    delete_resp = await async_client.delete(f"/chats/{chat_id}", headers=headers)
    assert delete_resp.status_code == 200
    assert delete_resp.json()["status"] == "deleted"

    missing_resp = await async_client.get(f"/chats/{chat_id}/messages", headers=headers)
    assert missing_resp.status_code == 404


@pytest.mark.asyncio
async def test_get_chats_list(async_client, user_factory):
    password = "Lifecycle123!"
    user = await user_factory(hashed_password=await get_password_hash(password))
    other = await user_factory()
    headers = await _login(async_client, user.email, password)
    headers["X-Disable-Query-Budget"] = "true"

    # Create a chat
    create_resp = await async_client.post(
        "/chats", json={"participant_id": str(other.id)}, headers=headers
    )
    assert create_resp.status_code == 200

    # Get chats list - THIS WAS FAILING WITH 500
    chats_resp = await async_client.get("/chats", headers=headers)
    assert chats_resp.status_code == 200
    data = chats_resp.json()
    assert len(data["items"]) == 1
    assert data["items"][0]["id"] == create_resp.json()["id"]
    # Verify last_message is None for new chat
    assert data["items"][0]["last_message"] is None


@pytest.mark.asyncio
async def test_chat_list_reads_do_not_consume_chat_creation_budget(
    async_client, user_factory, monkeypatch
):
    from app.core.config import settings
    from app.core.ratelimit import clear_memory_state

    monkeypatch.setattr(settings, "rate_limit_enabled", True)
    monkeypatch.setattr(settings, "rate_limit_storage_backend", "memory")
    monkeypatch.setitem(settings.__dict__, "rate_limit_sensitive_value", "1/minute")
    clear_memory_state()

    password = "Lifecycle123!"
    user = await user_factory(hashed_password=await get_password_hash(password))
    other = await user_factory()
    headers = await _login(async_client, user.email, password)

    for _ in range(5):
        response = await async_client.get("/chats", headers=headers)
        assert response.status_code == 200

    create_response = await async_client.post(
        "/chats", json={"participant_id": str(other.id)}, headers=headers
    )

    assert create_response.status_code == 200

    second_create_response = await async_client.post(
        "/chats", json={"participant_id": str(other.id)}, headers=headers
    )
    assert second_create_response.status_code == 429


@pytest.mark.asyncio
async def test_opening_a_chat_and_sending_messages_stays_within_default_budgets(
    async_client, user_factory, monkeypatch
):
    """Routine chat use must not trip the 5/minute auth-tier sensitive budget."""
    from app.core.config import settings
    from app.core.ratelimit import clear_memory_state

    monkeypatch.setattr(settings, "rate_limit_enabled", True)
    monkeypatch.setattr(settings, "rate_limit_storage_backend", "memory")
    monkeypatch.setitem(settings.__dict__, "rate_limit_sensitive_value", "5/minute")
    clear_memory_state()

    password = "Lifecycle123!"
    user = await user_factory(hashed_password=await get_password_hash(password))
    other = await user_factory()
    headers = await _login(async_client, user.email, password)
    headers["X-Disable-Query-Budget"] = "true"

    create_response = await async_client.post(
        "/chats", json={"participant_id": str(other.id)}, headers=headers
    )
    assert create_response.status_code == 200
    chat_id = create_response.json()["id"]

    opened = await async_client.get(f"/chats/{chat_id}", headers=headers)
    assert opened.status_code == 200
    marked = await async_client.post(f"/chats/{chat_id}/read", headers=headers)
    assert marked.status_code == 200

    # Before the fix GET and POST /messages shared one 5/minute bucket, so a
    # user who opened a chat got 429 after about four messages.
    for index in range(8):
        sent = await async_client.post(
            f"/chats/{chat_id}/messages",
            data={"content": f"Message {index}"},
            headers=headers,
        )
        assert sent.status_code == 200
        listed = await async_client.get(f"/chats/{chat_id}/messages", headers=headers)
        assert listed.status_code == 200

    assert len(listed.json()["items"]) == 8
