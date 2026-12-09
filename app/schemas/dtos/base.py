"""Shared immutable base model for repository/service DTOs."""

from __future__ import annotations

from pydantic import ConfigDict

from app.schemas.base import SecureBaseModel


class DTOModel(SecureBaseModel):
    model_config = ConfigDict(from_attributes=True, frozen=True)


__all__ = ["DTOModel"]
