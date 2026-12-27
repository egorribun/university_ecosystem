"""The user services over one set of collaborators, for tests."""

from types import SimpleNamespace
from typing import Any

from app.services.user.compliance_service import UserComplianceService
from app.services.user.media_service import UserMediaService
from app.services.user.profile_service import UserProfileService


def user_services(uow: Any, audit: Any, notifications: Any) -> SimpleNamespace:
    """Build the profile, media and compliance services over the same mocks."""
    return SimpleNamespace(
        uow=uow,
        repo=uow.users,
        audit=audit,
        notifications=notifications,
        profile=UserProfileService(uow, audit, notifications),
        media=UserMediaService(uow),
        compliance=UserComplianceService(uow, audit),
    )
