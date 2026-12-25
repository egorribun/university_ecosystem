from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from pydantic import ValidationError

import app.models as models
from app.repositories.user_repository import UserRepository
from app.schemas import schemas
from app.services.user_service import UserService


@pytest.fixture
def mock_db():
    return AsyncMock()


@pytest.fixture
def mock_repo():
    return AsyncMock(spec=UserRepository)


@pytest.fixture
def mock_audit():
    return MagicMock()


@pytest.fixture
def mock_notifications():
    return MagicMock()


@pytest.mark.asyncio
async def test_update_user_profile_decomposed_fields():
    # Setup
    repo = AsyncMock()
    mock_uow = AsyncMock()
    mock_uow.users = repo
    mock_uow.__aenter__ = AsyncMock(return_value=mock_uow)
    mock_uow.__aexit__ = AsyncMock(return_value=None)
    mock_uow.commit = AsyncMock()
    audit = MagicMock()
    notifications = MagicMock()
    service = UserService(mock_uow, audit, notifications)

    user = models.User(
        id=1, email="test@example.com", _allow_system_managed_assignment=True
    )
    repo.get.return_value = user

    update_data = schemas.UserProfileUpdate(
        about="New about",
        institute="New institute",
        timezone="Europe/Moscow",
    )
    request = MagicMock()

    # Mock repo methods
    updated_user_mock = MagicMock()
    updated_user_mock.profile.about = "New about"
    updated_user_mock.education_path.institute = "New institute"
    updated_user_mock.preferences.timezone = "Europe/Moscow"
    updated_user_mock.id = 1
    repo._get_orm = AsyncMock(return_value=user)
    repo._to_dto = MagicMock(return_value=updated_user_mock)
    repo.add = MagicMock()
    repo.flush = AsyncMock()
    repo.commit = AsyncMock()

    # Execute
    with patch(
        "app.services.user.profile_service.attach_pending_email",
        side_effect=lambda _db, u: u,
    ):
        updated_user = await service.update_user_profile(user, update_data, request)

    # Verify
    assert updated_user.profile.about == "New about"
    assert updated_user.education_path.institute == "New institute"
    assert updated_user.preferences.timezone == "Europe/Moscow"
    mock_uow.commit.assert_called_once()


def test_update_user_profile_email_change():
    with pytest.raises(ValidationError, match="use /users/me/email"):
        schemas.UserProfileUpdate(email="new@example.com")


def _facade() -> tuple[UserService, AsyncMock, MagicMock]:
    uow, audit = AsyncMock(), MagicMock()
    return UserService(uow, audit, MagicMock()), uow, audit


def test_collaborators_share_the_unit_of_work_and_the_audit_trail() -> None:
    service, uow, audit = _facade()

    assert service.audit is audit
    assert service.compliance_service.uow is uow
    assert service.compliance_service.audit is audit


_USER, _DATA, _REQUEST, _FILTERS = (object() for _ in range(4))


@pytest.mark.parametrize(
    ("component", "method", "args", "kwargs"),
    [
        ("profile_service", "get_user_by_id", (_USER,), {}),
        ("profile_service", "get_user_by_email", (_USER,), {}),
        ("profile_service", "get_auth_user_by_email", (_USER,), {}),
        ("profile_service", "get_auth_user_by_id", (_USER,), {}),
        ("profile_service", "update_user_profile", (_USER, _DATA, _REQUEST), {}),
        ("profile_service", "get_users", (_REQUEST, _USER, _FILTERS), {}),
        ("compliance_service", "admin_delete_user", (_USER, _REQUEST, _DATA), {}),
        (
            "compliance_service",
            "delete_user_data",
            (_USER, _REQUEST),
            {"confirm": True},
        ),
    ],
)
async def test_facade_hands_the_whole_request_to_its_component(
    component: str, method: str, args: tuple, kwargs: dict
) -> None:
    service, _, _ = _facade()
    collaborator = AsyncMock()
    setattr(service, component, collaborator)

    result = await getattr(service, method)(*args, **kwargs)

    delegated = getattr(collaborator, method)
    delegated.assert_awaited_once_with(*args, **kwargs)
    assert result is delegated.return_value
