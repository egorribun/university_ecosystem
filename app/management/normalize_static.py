"""Normalize avatar and cover filenames and update DB references."""

from __future__ import annotations

import asyncio
import errno
import os
from dataclasses import dataclass
from typing import TYPE_CHECKING

from sqlalchemy import update

from app.core.config import settings
from app.core.database import async_session
from app.core.logging import get_logger
from app.utils.files import normalize_filename_prefix

if TYPE_CHECKING:
    from pathlib import Path

    from sqlalchemy.ext.asyncio import AsyncSession

logger = get_logger(__name__)

_STATIC_SUBDIRS = ("avatars", "covers")


@dataclass(frozen=True)
class _PlannedRename:
    source: Path
    target: Path
    subdir: str
    old_url: str
    new_url: str


def _is_same_file(p1: Path, p2: Path) -> bool:
    try:
        return p1.samefile(p2)
    except (OSError, ValueError):
        return False


def _normalize_path(
    path: Path, *, reserved_targets: set[Path] | None = None
) -> tuple[Path, str] | None:
    """Return new path and URL if the file name needs normalization."""

    if not path.is_file():
        return None
    stem = path.stem
    suffix = path.suffix
    if "_" in stem:
        prefix, remainder = stem.split("_", 1)
    else:
        prefix, remainder = stem, ""
    safe_prefix = normalize_filename_prefix(prefix)
    new_stem = f"{safe_prefix}_{remainder}" if remainder else safe_prefix
    new_name = f"{new_stem}{suffix}"
    if new_name == path.name:
        return None
    target = path.with_name(new_name)
    counter = 1
    reserved = reserved_targets or set()
    while (target in reserved) or (target.exists() and not _is_same_file(target, path)):
        target = path.with_name(f"{new_stem}-{counter}{suffix}")
        counter += 1
    public_url = f"/static/{path.parent.name}/{target.name}"
    return target, public_url


def _plan_renames(base_dir: Path) -> list[_PlannedRename]:
    """Compute required static file renames without mutating the filesystem."""
    plans: list[_PlannedRename] = []
    reserved_targets: set[Path] = set()
    for subdir in _STATIC_SUBDIRS:
        directory = base_dir / subdir
        if not directory.exists():
            continue
        for item in sorted(directory.iterdir()):
            result = _normalize_path(item, reserved_targets=reserved_targets)
            if result is None:
                continue
            target, public_url = result
            reserved_targets.add(target)
            plans.append(
                _PlannedRename(
                    source=item,
                    target=target,
                    subdir=subdir,
                    old_url=f"/static/{subdir}/{item.name}",
                    new_url=public_url,
                )
            )
    return plans


def _error_code(exc: BaseException) -> str:
    return errno.errorcode.get(getattr(exc, "errno", None) or 0, "unknown")


def _rollback_renames(completed: list[tuple[Path, Path]], cause: BaseException) -> None:
    """Best-effort reverse atomic os.replace for already-renamed files.

    The caller re-raises ``cause``; a failed step is logged next to it.
    """
    for source, target in reversed(completed):
        try:
            os.replace(target, source)
        except OSError as exc:  # RZ-22-01: best-effort filesystem rollback
            # The log redactor masks exception objects, and their text holds
            # absolute paths. Log the folder, the names and the error codes.
            logger.error(
                "Failed to roll back rename %s/%s -> %s: %s (%s); "
                "the rollback followed %s (%s)",
                target.parent.name,
                target.name,
                source.name,
                type(exc).__name__,
                _error_code(exc),
                type(cause).__name__,
                _error_code(cause),
            )


def _apply_planned_renames(
    plans: list[_PlannedRename],
) -> tuple[dict[str, str], dict[str, str], list[tuple[Path, Path]]]:
    avatar_mapping: dict[str, str] = {}
    cover_mapping: dict[str, str] = {}
    completed: list[tuple[Path, Path]] = []
    try:
        for plan in plans:
            plan.target.parent.mkdir(parents=True, exist_ok=True)
            os.replace(plan.source, plan.target)
            completed.append((plan.source, plan.target))
            if plan.subdir == "avatars":
                avatar_mapping[plan.old_url] = plan.new_url
            else:
                cover_mapping[plan.old_url] = plan.new_url
            logger.info("Renamed %s -> %s", plan.source.name, plan.target.name)
    except OSError as exc:
        _rollback_renames(completed, exc)
        raise
    return avatar_mapping, cover_mapping, completed


def _rename_files(base_dir: Path) -> tuple[dict[str, str], dict[str, str]]:
    plans = _plan_renames(base_dir)
    avatar_mapping, cover_mapping, _completed = _apply_planned_renames(plans)
    return avatar_mapping, cover_mapping


async def _update_column(
    session: AsyncSession, mapping: dict[str, str], column_name: str
) -> None:
    if not mapping:
        return
    from app.models.users import UserProfile

    column = getattr(UserProfile, column_name)
    for old_url, new_url in mapping.items():
        await session.execute(
            update(UserProfile).where(column == old_url).values({column_name: new_url})
        )


async def main() -> None:
    base_dir = settings.static_dir_path
    plans = _plan_renames(base_dir)
    if not plans:
        logger.info("Static assets already normalized")
        return
    avatar_mapping = {p.old_url: p.new_url for p in plans if p.subdir == "avatars"}
    cover_mapping = {p.old_url: p.new_url for p in plans if p.subdir == "covers"}

    completed: list[tuple[Path, Path]] = []
    try:
        async with async_session() as session, session.begin():
            await _update_column(session, avatar_mapping, "avatar_url")
            await _update_column(session, cover_mapping, "cover_url")
            await session.flush()
            _, _, completed = _apply_planned_renames(plans)
    except Exception as exc:  # RZ-22-01-JUSTIFIED: compensating disk rollback on DB/commit failure before re-raising
        _rollback_renames(completed, exc)
        raise

    logger.info(
        "Updated %s avatar URLs and %s cover URLs",
        len(avatar_mapping),
        len(cover_mapping),
    )


if __name__ == "__main__":
    asyncio.run(main())
