import uuid
from datetime import datetime, time

from app.schemas.dtos.base import DTOModel


class GroupDTO(DTOModel):
    id: uuid.UUID
    name: str
    course: int | None = None
    faculty: str | None = None
    # The groups table has no creation timestamp; never fabricate read-time values.
    created_at: datetime | None = None


class ScheduleDTO(DTOModel):
    id: uuid.UUID
    group_id: uuid.UUID
    weekday: int | str
    start_time: datetime | time
    end_time: datetime | time
    subject: str
    teacher: str | None
    teacher_id: uuid.UUID | None = None
    room: str | None
    parity: str = "both"
    lesson_type: str | None = None
    creator_id: uuid.UUID | None = None
    # The schedule table has no creation timestamp. Never fabricate one: a
    # read-time value would change every response and its ETag.
    created_at: datetime | None = None
