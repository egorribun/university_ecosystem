"""Configuration-free declarative registry shared by runtime and migrations."""

from sqlalchemy.orm import DeclarativeBase


class Base(DeclarativeBase):
    """Declarative Base for all models. (id is per-model or mixin)"""
