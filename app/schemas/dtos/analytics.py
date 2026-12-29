import uuid
from datetime import datetime

from pydantic import ConfigDict

from app.schemas.base import SecureBaseModel


class ParticipationStatsDTO(SecureBaseModel):
    model_config = ConfigDict(frozen=True)

    event_id: uuid.UUID
    title: str
    event_type: str | None
    starts_at: datetime
    ends_at: datetime
