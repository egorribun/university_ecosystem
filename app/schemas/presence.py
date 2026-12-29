"""What ws-hub reports about who is connected (docs/adr/ADR-067)."""

from __future__ import annotations

from uuid import UUID

from pydantic import Field

from app.schemas.base import SecureBaseModel


class HubPresenceChange(SecureBaseModel):
    """A person whose connections to one ws-hub process changed."""

    user_id: UUID
    session_ids: list[str]
    # The hub's record of the person is new: live screens may not know yet.
    connected: bool


class HubPresenceReport(SecureBaseModel):
    """Presence changes reported by ws-hub (hub batches at most 200; schema accepts up to 500)."""

    changes: list[HubPresenceChange] = Field(max_length=500)
