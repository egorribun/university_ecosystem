"""The 400 a client shows on its new-password field.

Registration, a password reset and a password change reject a new password
with ``{"error": "password_rejected", "message": <text>, "reason": <rule>}``.
The RFC 7807 handler sends ``error`` as the ``code`` member, so ``code`` names
the field and ``reason`` the rule the client localizes: ``password_too_short``,
``password_too_long``, ``password_missing_classes``, ``password_too_weak``,
``password_breached`` or ``password_check_unavailable``. ``detail`` keeps the
server's text for clients that read only that.
"""

from __future__ import annotations

from fastapi import HTTPException, status

from app.auth.security import PasswordPolicyError


def password_rejected_detail(message: str, error: ValueError) -> dict[str, str]:
    """Return the structured detail; ``reason`` only when the policy named a rule."""
    detail = {"error": "password_rejected", "message": message}
    if isinstance(error, PasswordPolicyError):
        detail["reason"] = error.code
    return detail


def coded_password_rejection(exc: HTTPException) -> HTTPException | None:
    """Return the coded 400 for a service's password rejection, else ``None``.

    The reset and change services turn a policy error into a localized 400
    while they handle it, so the policy error is that 400's context.
    """
    policy_error = exc.__context__
    if (
        exc.status_code != status.HTTP_400_BAD_REQUEST
        or not isinstance(policy_error, PasswordPolicyError)
        or not isinstance(exc.detail, str)
    ):
        return None
    return HTTPException(
        status_code=exc.status_code,
        detail=password_rejected_detail(exc.detail, policy_error),
        headers=exc.headers,
    )
