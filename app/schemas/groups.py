"""Study-group schemas."""

from __future__ import annotations

import uuid

from app.schemas.common import OrmModel


class GroupOut(OrmModel):
    id: uuid.UUID
    name: str
    course: int | None = None
    faculty: str | None = None
