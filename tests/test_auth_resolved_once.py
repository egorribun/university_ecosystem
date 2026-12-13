"""Chat and DLQ routes authenticate the caller once, not once per dependency."""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from typing import Any

import pytest
from fastapi.dependencies.models import Dependant
from fastapi.routing import APIRoute, RouteContext, iter_route_contexts

from app.api.deps import auth as auth_deps
from app.api.deps.localization import get_locale
from app.main import app
from tests.helpers.synthetic_credentials import make_test_password


def _calls(dependant: Dependant) -> Iterator[Any]:
    for child in dependant.dependencies:
        yield child.call
        yield from _calls(child)


def _routes_using_locale() -> list[RouteContext]:
    return [
        context
        for context in iter_route_contexts(app.router.routes)
        if isinstance(context.route, APIRoute)
        and get_locale in set(_calls(context.route.dependant))
    ]


def test_locale_routes_exist() -> None:
    assert len(_routes_using_locale()) >= 20


@pytest.mark.parametrize(
    "context",
    _routes_using_locale(),
    ids=lambda context: f"{sorted(context.methods)[0]} {context.path}",
)
def test_locale_routes_share_one_user_dependency(context: RouteContext) -> None:
    calls = list(_calls(context.route.dependant))

    assert auth_deps.get_current_user_optional_from_dishka not in calls
    # Route-level and nested users of the same callable are one FastAPI cache
    # entry, so a single declared resolver means a single authentication.
    assert auth_deps.get_current_user_from_dishka in calls


@pytest.mark.asyncio
async def test_get_locale_reuses_the_required_user_dependency() -> None:
    dependant = _routes_using_locale()[0].route.dependant
    locale_dependant = next(
        child for child in dependant.dependencies if child.call is get_locale
    )

    assert [child.call for child in locale_dependant.dependencies] == [
        auth_deps.get_current_user_from_dishka
    ]


@pytest.mark.asyncio
async def test_a_chat_request_resolves_the_current_user_once(
    async_client: Any, user_factory: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.auth.security import get_password_hash

    password = make_test_password()
    user = await user_factory(
        hashed_password=await get_password_hash(password), is_active=True
    )
    login = await async_client.post(
        "/auth/login",
        data={"username": user.email, "password": password},
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert login.status_code == 200
    token = login.cookies.get("access_token_v2")
    async_client.cookies.delete("access_token_v2")
    await async_client.get("/auth/csrf-cookie")

    resolved: list[str] = []
    original = auth_deps._resolve_current_user

    async def counting(*args: Any, **kwargs: Any) -> Any:
        resolved.append("resolved")
        return await original(*args, **kwargs)

    monkeypatch.setattr(auth_deps, "_resolve_current_user", counting)

    response = await async_client.get(
        f"/chats/{uuid.uuid4()}/messages",
        headers={"Authorization": f"Bearer {token}"},
    )

    # The chat does not exist, so the handler answers 4xx after authenticating.
    assert response.status_code in {403, 404}, response.text
    assert resolved == ["resolved"]
