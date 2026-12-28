"""Tell an account owner by mail that an administrator reset the second factor.

The mail goes the way the other security mails go: a broker task with retries
and the dead-letter queue. The mail worker writes it in the owner's language.
It carries no link, code or secret. The reset stands when the mail cannot be
queued; the warning is what an operator sees.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

import nats.errors

from app.core.logging import get_logger

if TYPE_CHECKING:
    import uuid

logger = get_logger(__name__)


async def queue_mfa_reset_notice(*, user_id: uuid.UUID, email: str) -> None:
    """Queue the mail. Call this only after the reset is committed."""
    from app.tasks.email import send_mfa_reset_notice

    try:
        await send_mfa_reset_notice.kick(email, str(user_id))
    except (OSError, RuntimeError, nats.errors.Error) as exc:
        logger.warning(
            "mfa_reset_notice_not_queued",
            error_type=type(exc).__name__,
            user_id=str(user_id),
        )
