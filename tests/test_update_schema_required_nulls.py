"""PATCH schemas must not turn an explicit null into a NOT NULL column write."""

import uuid
from unittest.mock import AsyncMock, MagicMock

import pytest
from httpx import AsyncClient
from pydantic import ValidationError

import app.models as models
from app.api.deps import get_current_admin_user_from_dishka
from app.main import app
from app.schemas import schemas
from tests.conftest import install_dishka_override


@pytest.mark.parametrize("field", ["title", "is_active"])
def test_event_update_rejects_explicit_null_for_required_fields(field: str) -> None:
    with pytest.raises(ValidationError) as excinfo:
        schemas.EventUpdate.model_validate({field: None})

    assert "cannot be empty" in str(excinfo.value)


@pytest.mark.parametrize("field", ["title", "content"])
def test_news_update_rejects_explicit_null_for_required_fields(field: str) -> None:
    with pytest.raises(ValidationError) as excinfo:
        schemas.NewsUpdate.model_validate({field: None})

    assert "cannot be empty" in str(excinfo.value)


def test_event_update_keeps_omitted_and_nullable_fields_valid() -> None:
    update = schemas.EventUpdate.model_validate(
        {"description": None, "location": None, "speaker": None, "is_active": False}
    )

    assert update.model_dump(exclude_unset=True) == {
        "description": None,
        "location": None,
        "speaker": None,
        "is_active": False,
    }
    assert schemas.EventUpdate().model_fields_set == set()


def test_news_update_keeps_omitted_and_nullable_fields_valid() -> None:
    update = schemas.NewsUpdate.model_validate(
        {"title_en": None, "content_en": None, "image_url": None}
    )

    assert update.model_dump(exclude_unset=True) == {
        "title_en": None,
        "content_en": None,
        "image_url": None,
    }
    assert schemas.NewsUpdate().model_fields_set == set()


@pytest.mark.asyncio
@pytest.mark.parametrize("field", ["title", "content"])
async def test_news_patch_rejects_null_required_field_before_the_service(
    async_client: AsyncClient, field: str
) -> None:
    admin = MagicMock(spec=models.User)
    admin.id = uuid.uuid4()
    admin.role = "admin"
    service = AsyncMock()
    install_dishka_override(app, NewsService=service)
    app.dependency_overrides[get_current_admin_user_from_dishka] = lambda: admin

    response = await async_client.patch(f"/news/{uuid.uuid4()}", json={field: None})

    assert response.status_code == 422, response.text
    service.update_news.assert_not_awaited()
