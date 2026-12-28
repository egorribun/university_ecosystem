"""The MFA-epoch rule for a stored session.

``app/api/deps/auth.py`` applies it next to the ownership, revocation, expiry
and active-account checks. Any other path that accepts a stored session must
apply them too: when each path checked for itself, a session minted before an
MFA change stayed valid on some of them.
"""

from __future__ import annotations


def session_epoch_is_current(session_epoch: int | None, user_epoch: int | None) -> bool:
    """Compare stored epochs, treating legacy unset values as epoch zero."""
    return int(session_epoch or 0) == int(user_epoch or 0)
