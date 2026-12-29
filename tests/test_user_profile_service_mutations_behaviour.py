"""Behavioural tests for profile notification language and MFA reset notices."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from fastapi import Request

import app.models as models
from app.schemas import schemas
from app.services.user.profile_service import UserProfileService


def _make_request(accept_language: str) -> Request:
    return Request(
        {
            "type": "http",
            "headers": [(b"accept-language", accept_language.encode("ascii"))],
            "query_string": b"",
            "path": "/users/target",
            "method": "PATCH",
        }
    )


@pytest.fixture
def profile_service() -> UserProfileService:
    repo = MagicMock()
    repo.db = AsyncMock()
    repo.get_orm_for_update_with_relations = AsyncMock()

    uow = MagicMock()
    uow.users = repo
    uow.commit = AsyncMock()
    uow.flush = AsyncMock()
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=None)
    return UserProfileService(uow, MagicMock(), AsyncMock())


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("initial_language", "requested_language"),
    [("en", "ru"), ("ru", "en"), ("ru", None)],
)
async def test_update_user_profile_applies_notification_language(
    profile_service: UserProfileService,
    initial_language: str,
    requested_language: str | None,
) -> None:
    user_id = uuid4()
    db_user = models.User(
        id=user_id,
        email="owner@example.test",
        notification_language=initial_language,
    )
    profile_service.repo.get_orm_for_update_with_relations.return_value = db_user
    profile_service.repo._to_dto.side_effect = lambda user: SimpleNamespace(
        id=user.id,
        notification_language=user.notification_language,
    )
    update = schemas.UserProfileUpdate(notification_language=requested_language)

    with patch(
        "app.services.user.profile_service.attach_pending_email",
        new=AsyncMock(side_effect=lambda _db, dto: dto),
    ):
        result = await profile_service.update_user_profile(
            user_id, update, _make_request("en")
        )

    assert db_user.notification_language == requested_language
    assert result.notification_language == requested_language
    profile_service.repo.add.assert_called_once_with(db_user)
    profile_service.uow.commit.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("request_locale", ["en", "ru"])
async def test_admin_update_user_mfa_reset_sends_both_localized_texts(
    profile_service: UserProfileService,
    request_locale: str,
) -> None:
    user_id = uuid4()
    db_user = SimpleNamespace(
        id=user_id,
        email="owner@example.test",
        group_id=None,
        is_active=True,
        profile=None,
    )
    updated_user = SimpleNamespace(id=user_id, email="owner@example.test")
    profile_service.repo.get_orm_for_update_with_relations.return_value = db_user
    profile_service.repo._to_dto.return_value = updated_user
    update = schemas.UserAdminUpdate(reset_mfa=True)
    request = _make_request(request_locale)
    expected_titles = {
        "en": "Multi-factor authentication was reset",
        "ru": "Многофакторная аутентификация сброшена",
    }
    expected_bodies = {
        "en": (
            "An administrator removed your MFA methods. "
            "Please set them up again on your next sign-in."
        ),
        "ru": (
            "Администратор отключил ваши MFA-методы. "
            "Настройте защиту повторно при следующем входе."
        ),
    }

    with (
        patch(
            "app.services.user.profile_service.mfa.reset_user_mfa",
            new=AsyncMock(return_value=None),
        ),
        patch(
            "app.services.user.profile_service.queue_mfa_reset_notice",
            new=AsyncMock(),
        ) as queue_notice,
        patch(
            "app.services.user.profile_service.sync_group_participant",
            new=AsyncMock(),
        ),
    ):
        result = await profile_service.admin_update_user(
            str(user_id),
            update,
            request,
            SimpleNamespace(id=uuid4(), role="admin"),
        )

    assert result is updated_user
    profile_service.notifications.send_security_notification.assert_awaited_once_with(
        user_ids=[user_id],
        title=expected_titles[request_locale],
        body=expected_bodies[request_locale],
        title_translations=expected_titles,
        body_translations=expected_bodies,
    )
    queue_notice.assert_awaited_once_with(
        user_id=user_id,
        email="owner@example.test",
    )
