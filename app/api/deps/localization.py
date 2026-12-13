from typing import Annotated

from fastapi import Depends, Request

# get_locale shares the route's own required-user dependency instead of the
# optional variant: they are different callables, so FastAPI would resolve the
# session (revocation, cache, last-seen, DB load) twice per request. Every route
# that uses it already requires authentication.
from app.api.deps.auth import get_current_user_from_dishka
from app.core.localization import resolve_locale
from app.models import User


async def get_locale(
    request: Request,
    current_user: Annotated[User, Depends(get_current_user_from_dishka)],
) -> str:
    """
    Resolve locale from request parameters, user preference, or Accept-Language.
    """
    return resolve_locale(request=request, user=current_user)


__all__ = ["get_locale", "resolve_locale"]
