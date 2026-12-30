"""
Dead Letter Queue (DLQ) for failed background job processing.

This module provides:
- Storage for failed jobs with retry metadata
- Job deduplication to prevent duplicate processing
- Metrics for monitoring DLQ health
- Automatic retry with exponential backoff
"""

from __future__ import annotations

import asyncio
import hashlib
import html
import inspect
import json
import random
import re
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any, ClassVar, cast
from urllib.parse import unquote

from cryptography.fernet import InvalidToken
from sqlalchemy import (
    and_,
    delete,
    func,
    or_,
    select,
    update,
)

from app.core.database_error_privacy import hide_database_values, safe_error_text
from app.core.logging import get_logger

if TYPE_CHECKING:
    from sqlalchemy.engine import CursorResult

    from app.core.protocols import AsyncDatabaseSession as AsyncSession

from app.models.dead_letter import DeadLetterJob, JobStatus

logger = get_logger(__name__)


def compute_job_hash(job_type: str, payload: dict[str, Any]) -> str:
    """Compute a unique hash for job deduplication."""
    content = json.dumps({"type": job_type, "payload": payload}, sort_keys=True)
    return hashlib.sha256(content.encode()).hexdigest()


def _unique_auth_payload_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate auth task payload field")
        result[key] = value
    return result


_AUTH_EMAIL_JOB_TYPE = "app.tasks.email.send_auth_email"


def _protected_auth_payload_bytes(
    job_type: str, job_hash: str, stored_payload: str
) -> str | None:
    """Validate in an isolated frame before returning only protected bytes."""
    try:
        from app.tasks.email import prepare_auth_email_payload

        if job_type != _AUTH_EMAIL_JOB_TYPE:
            return None
        payload = json.loads(
            stored_payload, object_pairs_hook=_unique_auth_payload_object
        )
        if not isinstance(payload, dict):
            return None
        protected, logical = prepare_auth_email_payload(payload)
        if compute_job_hash(job_type, logical) != job_hash:
            return None
        # Reject duplicate JSON fields above before preserving original bytes:
        # a shadowed field could otherwise retain a plaintext link on disk.
        return stored_payload if protected == payload else json.dumps(protected)
    except Exception:  # RZ-22-01-JUSTIFIED: opaque retained auth-row validation
        return None


def _protect_retained_auth_payload(job: DeadLetterJob) -> None:
    protected = _protected_auth_payload_bytes(job.job_type, job.job_hash, job.payload)
    if protected is None:
        from app.tasks.email import AuthEmailPayloadError

        # Raise after the parser/crypto frame returned, without raw JSON locals.
        raise AuthEmailPayloadError() from None
    if protected != job.payload:
        job.payload = protected


# Unprotectable retained auth bytes may hold a plaintext link, so they are replaced
# with a constant that matches no auth task shape. Identity and retry state stay.
_QUARANTINED_AUTH_PAYLOAD = json.dumps({"kind": "auth-email-quarantined-v1"})
_AUTH_QUARANTINE_CAS_ATTEMPTS = 3

# Same rule as the DLQ token-scrub migration: error text that echoes a plaintext
# token link is replaced. Normalize common transport encodings before matching;
# errors can contain HTML, JSON-string, or multiply percent-encoded URLs.
_JSON_URL_ESCAPES = re.compile(r"\\u00(?:23|26|3f|3d)", re.IGNORECASE)
_PLAINTEXT_TOKEN_LINK = re.compile(
    r"(?:^|[\s#?&;])token\s*=\s*[^\s&;\"'<>]+",
    re.IGNORECASE,
)


# The token parameter of a reset or verification link after normalization.
_LINK_TOKEN_VALUE = re.compile(r"(?:^|[#?&;])token=([^&#;\s]+)", re.IGNORECASE)


def _decode_token_link_text(value: str) -> str | None:
    """Decode bounded URL/HTML/JSON escaping, or flag a nonconverged input."""
    decoded = value
    for _ in range(8):
        normalized = _JSON_URL_ESCAPES.sub(
            lambda match: chr(int(match.group(0)[2:], 16)), decoded
        )
        normalized = html.unescape(normalized)
        normalized = unquote(normalized)
        if normalized == decoded:
            return decoded
        decoded = normalized
    # Probe convergence without returning the partially decoded eighth result.
    probe = _JSON_URL_ESCAPES.sub(
        lambda match: chr(int(match.group(0)[2:], 16)), decoded
    )
    probe = html.unescape(probe)
    probe = unquote(probe)
    return decoded if probe == decoded else None


def _contains_plaintext_token_link(value: str) -> bool:
    decoded = _decode_token_link_text(value)
    return decoded is None or _PLAINTEXT_TOKEN_LINK.search(decoded) is not None


class DeadLetterPlaintextLinkError(ValueError):
    """A retained job would store a reset or verification link in plaintext."""

    def __init__(self) -> None:
        super().__init__("Dead-letter payload carries a plaintext token link")


class DeadLetterQuarantineContentionError(RuntimeError):
    """A bounded quarantine pass could not classify a persistently changing row."""

    def __init__(self) -> None:
        super().__init__(
            "Auth payload quarantine did not converge after bounded retries"
        )


def _bound_auth_link(stored_payload: str) -> tuple[Any, bool]:
    """Return a stored auth task's link argument and whether that link is sealed.

    Binding uses ``send_auth_email``'s own signature, as delivery does. When the
    flag is true, the returned link is still the sealed envelope.
    """
    from app.tasks.email import send_auth_email

    payload = json.loads(stored_payload)
    bound = inspect.signature(send_auth_email).bind(
        *payload["args"], **payload["kwargs"]
    )
    return bound.arguments["link"], bound.arguments.get("encrypted_link", False) is True


def _auth_link_tokens(job_type: str, stored_payload: str) -> tuple[str | None, ...]:
    """Return the token values carried by a stored auth payload's link.

    Only the error scrub uses these values, so a token that an error repeats
    outside a link is removed as well. Any unreadable payload yields no values.
    The payload itself is protected separately, and this never returns the link.
    """
    if job_type != _AUTH_EMAIL_JOB_TYPE:
        return ()
    try:
        from app.services.auth_service import _token_hmac_secret
        from app.tasks.email import _read_auth_email_link

        link, sealed = _bound_auth_link(stored_payload)
        if sealed:
            link = _read_auth_email_link(link, _token_hmac_secret())[0]
    except Exception:  # RZ-22-01-JUSTIFIED: unreadable row yields no extra scrub values
        return (None,)
    if not isinstance(link, str):
        return (None,)
    normalized_link = _decode_token_link_text(link)
    if normalized_link is None:
        # Preserve an explicit fail-closed signal for error scrubbing; an empty
        # token set would make a standalone echoed token appear safe.
        return (None,)
    return tuple(
        sorted(
            {match.group(1) for match in _LINK_TOKEN_VALUE.finditer(normalized_link)}
            - {""}
        )
    )


def _scrub_error_text(error: str, tokens: tuple[str | None, ...] = ()) -> str:
    """Return the error text unless it echoes a token link or a known token.

    Values that a database quoted in the text are cut.
    """
    normalized_error = _decode_token_link_text(error)
    if normalized_error is None or _PLAINTEXT_TOKEN_LINK.search(normalized_error):
        return _QUARANTINED_AUTH_PAYLOAD
    for token in tokens:
        if token is None:
            return _QUARANTINED_AUTH_PAYLOAD
        normalized_token = _decode_token_link_text(token)
        if normalized_token is None:
            return _QUARANTINED_AUTH_PAYLOAD
        if normalized_token and normalized_token in normalized_error:
            return _QUARANTINED_AUTH_PAYLOAD
    return hide_database_values(error)


# Errors that mean a stored auth envelope or link cannot be read or decrypted.
_UNREADABLE_AUTH_ERRORS = (
    ValueError,
    TypeError,
    KeyError,
    AttributeError,
    InvalidToken,
)


def _expired_or_unreadable_auth_payload(
    now: datetime, secret: str
) -> Callable[[str], bool]:
    """Return a predicate that is true when a stored auth payload must be quarantined.

    True for an expired sealed link, a legacy envelope without expiry, an unsealed
    link, or an envelope that cannot be read or decrypted. An unexpired envelope is
    False, so it stays available for an admin retry.
    """

    def should_quarantine(stored_payload: str) -> bool:
        from app.tasks.email import _read_auth_email_link

        try:
            envelope, sealed = _bound_auth_link(stored_payload)
            if not sealed:
                return True
            expires_at = _read_auth_email_link(envelope, secret)[1]
        except _UNREADABLE_AUTH_ERRORS:
            return True
        return expires_at is None or expires_at <= now

    return should_quarantine


def _reject_plaintext_link(stored_payload: str) -> None:
    """Refuse to persist a payload that still carries a plaintext token link.

    Auth payloads are sealed before this check, so it only fails for another
    job type that carries such a link, or for an auth payload that was not sealed.
    """
    if _contains_plaintext_token_link(stored_payload):
        raise DeadLetterPlaintextLinkError()


_MAX_CLEANUP_DAYS = 36_500
_CLEANUP_BATCH_SIZE = 1000
_REPLAY_LOCK_WAIT_SECONDS = 5.0


class DeadLetterQueue:
    """Manager for the dead letter queue."""

    BASE_BACKOFF_SECONDS = 60  # 1 minute
    MAX_BACKOFF_SECONDS = 3600  # 1 hour

    _replay_lock: ClassVar[asyncio.Lock] = asyncio.Lock()
    _is_replaying: ClassVar[bool] = False

    @classmethod
    def _get_replay_lock(cls) -> asyncio.Lock:
        lock = cls._replay_lock
        bound_loop = getattr(lock, "_loop", None)
        running_loop = asyncio.get_running_loop()
        if (
            bound_loop is not None
            and bound_loop is not running_loop
            and not lock.locked()
        ):
            lock = asyncio.Lock()
            cls._replay_lock = lock
        return lock

    def __init__(self, session: AsyncSession) -> None:
        self.session = session

    async def add_failed_job(
        self,
        job_type: str,
        payload: dict[str, Any],
        error_message: str,
        max_retries: int = 3,
    ) -> DeadLetterJob | None:
        """
        Add a failed job to the dead letter queue.

        Returns the created job, or None if a duplicate already exists.
        """
        if job_type == "app.tasks.email.send_auth_email":
            from app.tasks.email import prepare_auth_email_payload

            payload, logical_payload = prepare_auth_email_payload(payload)
            job_hash = compute_job_hash(job_type, logical_payload)
            del logical_payload
        else:
            job_hash = compute_job_hash(job_type, payload)

        # Calculate next retry time with exponential backoff
        next_retry = datetime.now(UTC) + timedelta(seconds=self.BASE_BACKOFF_SECONDS)

        # The stored form is the only form written below. Its error text is scrubbed
        # with the tokens that this payload carries.
        stored_payload = json.dumps(payload)
        tokens = _auth_link_tokens(job_type, stored_payload)
        # A non-auth payload that still carries a plaintext link is recorded as a
        # quarantined row: the failure stays on record, and it is never replayed.
        quarantine = (
            job_type != _AUTH_EMAIL_JOB_TYPE
            and _contains_plaintext_token_link(stored_payload)
        )

        # Duplicate check: skip only while a retry for this payload is queued.
        statement = select(DeadLetterJob).where(DeadLetterJob.job_hash == job_hash)
        if job_type == "app.tasks.email.send_auth_email":
            # Repair only the current row state, not a stale identity-map copy.
            statement = statement.with_for_update().execution_options(
                populate_existing=True
            )
        existing = (await self.session.execute(statement)).scalar_one_or_none()
        if existing is not None and existing.status in (
            JobStatus.PENDING.value,
            JobStatus.RETRYING.value,
        ):
            if job_type == "app.tasks.email.send_auth_email":
                # Keep retry state and let the caller persist the payload repair.
                _protect_retained_auth_payload(existing)
            # The retained row keeps its own earlier error text; a link that an
            # earlier failure stored must not survive a later duplicate either.
            if existing.error_message is not None:
                existing.error_message = _scrub_error_text(
                    existing.error_message,
                    _auth_link_tokens(job_type, existing.payload),
                )
            logger.debug(
                "Duplicate job detected, skipping: type=%s, hash=%s",
                job_type,
                job_hash[:8],
            )
            return None

        # A new or reopened row persists this payload, so refuse a plaintext auth
        # link before any write. A duplicate above writes nothing and returns early.
        if quarantine:
            logger.warning("dlq_plaintext_link_quarantined: task=%s", job_type)
            row_payload = _QUARANTINED_AUTH_PAYLOAD
            row_status = JobStatus.FAILED.value
            row_retry_at = None
        else:
            _reject_plaintext_link(stored_payload)
            row_payload = stored_payload
            row_status = JobStatus.PENDING.value
            row_retry_at = next_retry
        if existing is not None:
            # job_hash is unique, so a finished row (completed or exhausted)
            # describes an earlier run; a new failure reopens it instead.
            job = existing
            job.status = row_status
            job.retry_count = 0
            job.max_retries = max_retries
            job.payload = row_payload
            job.error_message = _scrub_error_text(error_message, tokens)
            job.next_retry_at = row_retry_at
        else:
            job = DeadLetterJob(
                job_type=job_type,
                job_hash=job_hash,
                payload=row_payload,
                error_message=_scrub_error_text(error_message, tokens),
                status=row_status,
                max_retries=max_retries,
                next_retry_at=row_retry_at,
            )
            self.session.add(job)
        # Commit removed — callers own the Unit of Work
        # boundary. Committing inside repository methods prevents batching multiple
        # operations atomically and violates the UoW pattern.
        # Callers MUST flush/commit after this method if persistence is required.
        await self.session.flush()

        logger.info(
            "Added job to DLQ: type=%s, hash=%s, next_retry=%s",
            job_type,
            job_hash[:8],
            next_retry.isoformat(),
        )

        return job

    async def get_jobs_ready_for_retry(
        self, limit: int = 10, *, job_id: int | None = None
    ) -> list[DeadLetterJob]:
        """Get jobs that are ready to be retried."""
        now = datetime.now(UTC)

        statement = select(DeadLetterJob).where(
            DeadLetterJob.status.in_(
                [JobStatus.PENDING.value, JobStatus.RETRYING.value]
            ),
            DeadLetterJob.next_retry_at <= now,
        )
        if job_id is not None:
            statement = statement.where(DeadLetterJob.id == job_id)
        result = await self.session.execute(
            statement.order_by(DeadLetterJob.next_retry_at)
            .limit(limit)
            .with_for_update(skip_locked=True)
        )

        return list(result.scalars().all())

    async def mark_job_retrying(self, job: DeadLetterJob) -> None:
        """Mark a job as currently being retried."""
        job.status = JobStatus.RETRYING.value
        job.retry_count = int(getattr(job, "retry_count", 0)) + 1
        job.updated_at = datetime.now(UTC)
        await self.session.flush()

    async def mark_job_completed(self, job: DeadLetterJob) -> None:
        """Mark a job as successfully completed after retry."""
        if job.job_type == _AUTH_EMAIL_JOB_TYPE and job.error_message is not None:
            # A successful replay keeps the earlier error text, except that a
            # token-bearing error is replaced. Safe text is retained on purpose.
            job.error_message = _scrub_error_text(
                job.error_message, _auth_link_tokens(job.job_type, job.payload)
            )
        job.status = JobStatus.COMPLETED.value
        job.updated_at = datetime.now(UTC)
        await self.session.flush()

        logger.info(
            "DLQ job completed: type=%s, hash=%s, retries=%d",
            job.job_type,
            job.job_hash[:8],
            job.retry_count,
        )

    async def get_queue_stats(self) -> dict[str, int]:
        """Get statistics about the dead letter queue."""
        result = await self.session.execute(
            select(
                DeadLetterJob.status,
                func.count(DeadLetterJob.id).label("count"),
            ).group_by(DeadLetterJob.status)
        )

        stats: dict[str, int] = {
            JobStatus.PENDING.value: 0,
            JobStatus.RETRYING.value: 0,
            JobStatus.FAILED.value: 0,
            JobStatus.COMPLETED.value: 0,
        }

        for row in result:
            stats[str(getattr(row, "status", ""))] = int(getattr(row, "count", 0) or 0)

        return stats

    async def cleanup_completed_jobs(
        self,
        older_than_days: int = 7,
        *,
        batch_size: int = _CLEANUP_BATCH_SIZE,
    ) -> int:
        """Remove completed jobs older than the specified number of days."""
        if older_than_days < 0 or older_than_days > _MAX_CLEANUP_DAYS:
            raise ValueError(
                f"older_than_days must be between 0 and {_MAX_CLEANUP_DAYS}"
            )
        if batch_size < 1:
            raise ValueError("batch_size must be at least 1")

        cutoff = datetime.now(UTC) - timedelta(days=older_than_days)
        total_deleted = 0

        while True:
            batch_ids = (
                select(DeadLetterJob.id)
                .where(
                    DeadLetterJob.status == JobStatus.COMPLETED.value,
                    DeadLetterJob.updated_at < cutoff,
                )
                .limit(batch_size)
            )
            result = await self.session.execute(
                delete(DeadLetterJob).where(DeadLetterJob.id.in_(batch_ids))
            )
            batch_deleted = int(getattr(result, "rowcount", 0) or 0)
            total_deleted += batch_deleted
            if batch_deleted < batch_size:
                break

        await self.session.flush()
        return total_deleted

    async def quarantine_auth_payload(self, job_hash: str) -> bool:
        """Replace an unprotectable retained auth payload, as a compare-and-set.

        The stored row is read again here and judged on those bytes. Each
        compare-and-set is bound to the observed type and payload; a bounded
        retry handles a concurrent payload change without writing from stale
        state. Every invalid row's current error is tombstoned without sending
        the old text back as a query parameter. A protectable row or non-auth
        row is left alone. Returns whether this call replaced the bytes, or
        raises a generic contention error if bounded CAS attempts leave the
        current auth payload unprotectable.

        The row keeps its id, hash, status, retry budget and schedule; only its
        payload and error are tombstoned, with the model updating ``updated_at``.
        """
        return await self._compare_and_quarantine(
            job_hash,
            lambda payload: (
                _protected_auth_payload_bytes(_AUTH_EMAIL_JOB_TYPE, job_hash, payload)
                is None
            ),
        )

    async def quarantine_expired_auth_payloads(
        self, *, now: datetime, limit: int = 500
    ) -> int:
        """Quarantine retained auth rows whose link has expired or cannot be read.

        Scans at most ``limit`` auth rows that are not already quarantined. A row is
        replaced only when its sealed link expired at or before ``now``, when it is a
        legacy envelope without an expiry, or when it cannot be read or decrypted.
        Unexpired rows are left untouched so an admin can still retry them. Returns
        the number of rows quarantined; only that count is logged.
        """
        from app.services.auth_service import _token_hmac_secret

        due = _expired_or_unreadable_auth_payload(now, _token_hmac_secret())
        result = await self.session.execute(
            select(DeadLetterJob.job_hash, DeadLetterJob.payload)
            .where(
                DeadLetterJob.job_type == _AUTH_EMAIL_JOB_TYPE,
                DeadLetterJob.payload != _QUARANTINED_AUTH_PAYLOAD,
            )
            # Oldest first: expired links are the oldest rows, so a backlog of
            # unexpired rows cannot push them out of the window.
            .order_by(DeadLetterJob.created_at, DeadLetterJob.id)
            .limit(limit)
        )
        candidates = [
            (row.job_hash, row.payload) for row in result.all() if due(row.payload)
        ]
        quarantined = 0
        # Batch CAS UPDATEs in chunks of 50 to eliminate 2N sequential
        # SELECT+UPDATE roundtrips; fall back to single-row CAS only on contention.
        quarantine_values: dict[str, Any] = {
            "payload": _QUARANTINED_AUTH_PAYLOAD,
            "error_message": _QUARANTINED_AUTH_PAYLOAD,
            "status": JobStatus.FAILED.value,
            "next_retry_at": None,
        }
        chunk_size = 50
        for offset in range(0, len(candidates), chunk_size):
            chunk = candidates[offset : offset + chunk_size]
            batch_pred = or_(
                *(
                    and_(
                        DeadLetterJob.job_hash == job_hash,
                        DeadLetterJob.payload == payload,
                    )
                    for job_hash, payload in chunk
                )
            )
            update_result = await self.session.execute(
                update(DeadLetterJob)
                .where(
                    DeadLetterJob.job_type == _AUTH_EMAIL_JOB_TYPE,
                    batch_pred,
                )
                .values(**quarantine_values)
            )
            updated_rows = int(getattr(update_result, "rowcount", 0) or 0)
            if updated_rows == len(chunk):
                quarantined += updated_rows
            else:
                quarantined += max(0, updated_rows)
                for job_hash, _payload in chunk:
                    if await self._compare_and_quarantine(job_hash, due):
                        quarantined += 1
        if quarantined:
            logger.info(
                "Quarantined %d expired or unreadable auth payloads", quarantined
            )
        return quarantined

    async def _compare_and_quarantine(
        self, job_hash: str, should_quarantine: Callable[[str], bool]
    ) -> bool:
        """Replace an auth row's payload while ``should_quarantine`` accepts its bytes.

        Each attempt re-reads the row and judges the bytes it observed. The write
        matches only those bytes (compare-and-set), so a concurrent change is retried
        and never overwritten from stale state. Returns whether this call replaced
        the bytes. A row that disappears or stops qualifying returns False. Bounded
        attempts that leave a qualifying auth row raise a generic contention error.
        """

        for _ in range(_AUTH_QUARANTINE_CAS_ATTEMPTS):
            row = await self._read_auth_row(job_hash)
            if (
                row is None
                or row.payload == _QUARANTINED_AUTH_PAYLOAD
                or not should_quarantine(row.payload)
            ):
                return False

            values: dict[str, Any] = {
                "payload": _QUARANTINED_AUTH_PAYLOAD,
                "error_message": _QUARANTINED_AUTH_PAYLOAD,
                "status": JobStatus.FAILED.value,
                "next_retry_at": None,
            }
            predicates = [
                DeadLetterJob.job_hash == job_hash,
                DeadLetterJob.job_type == _AUTH_EMAIL_JOB_TYPE,
                DeadLetterJob.payload == row.payload,
            ]

            result = await self.session.execute(
                update(DeadLetterJob).where(*predicates).values(**values)
            )
            if cast("CursorResult[Any]", result).rowcount:
                return True

        # A lost compare-and-set is benign when the row disappeared or stopped
        # qualifying. If it still qualifies, expose a generic bounded-contention
        # failure so callers can retry and report it.
        row = await self._read_auth_row(job_hash)
        if (
            row is None
            or row.payload == _QUARANTINED_AUTH_PAYLOAD
            or not should_quarantine(row.payload)
        ):
            return False
        raise DeadLetterQuarantineContentionError() from None

    async def _read_auth_row(self, job_hash: str) -> Any | None:
        """Return the job type and payload of an auth row, or None for other rows."""
        row = (
            await self.session.execute(
                select(
                    DeadLetterJob.job_type,
                    DeadLetterJob.job_hash,
                    DeadLetterJob.payload,
                ).where(DeadLetterJob.job_hash == job_hash)
            )
        ).one_or_none()
        if row is None or row.job_type != _AUTH_EMAIL_JOB_TYPE:
            return None
        return row

    async def auto_replay_jobs(
        self,
        handler: Callable[[str, dict[str, Any]], Awaitable[None]] | None = None,
        *,
        batch_size: int = 10,
        max_batches: int = 10,
        rate_limit_delay: float = 0.05,
        circuit_breaker: Any | None = None,
        base_backoff_seconds: int = 60,
        max_backoff_seconds: int = 3600,
        jitter: float = 0.5,
        force: bool = False,
        commit_each_batch: bool = False,
        job_id: int | None = None,
    ) -> tuple[int, int]:
        """
        Automated recovery replay engine for DB-backed DeadLetterJob records.

        Features:
        - Thundering herd prevention (asyncio.Lock)
        - Circuit breaker status monitoring
        - Rate-limited batch processing
        - Exponential backoff with jitter on failures
        """
        # Import lazily: the auth task module imports this worker's broker.
        from app.tasks.email import AuthEmailPayloadError

        lock = DeadLetterQueue._get_replay_lock()
        if lock.locked() and not force:
            logger.info(
                "DB DLQ auto-replay already in progress; skipping thundering herd"
            )
            return (0, 0)

        try:
            await asyncio.wait_for(lock.acquire(), timeout=_REPLAY_LOCK_WAIT_SECONDS)
        except TimeoutError:
            logger.warning("DB DLQ auto-replay lock acquisition timed out; skipping")
            return (0, 0)

        try:
            DeadLetterQueue._is_replaying = True
            success_count = 0
            failed_count = 0

            try:
                for _ in range(max_batches):
                    if circuit_breaker and not force:
                        if (
                            getattr(
                                circuit_breaker.state,
                                "name",
                                str(circuit_breaker.state),
                            )
                            == "OPEN"
                        ):
                            logger.warning(
                                "Circuit breaker is OPEN; halting DB DLQ auto-replay"
                            )
                            break

                    if job_id is None:
                        jobs = await self.get_jobs_ready_for_retry(limit=batch_size)
                    else:
                        jobs = await self.get_jobs_ready_for_retry(
                            limit=batch_size, job_id=job_id
                        )
                    if not jobs:
                        break

                    for job in jobs:
                        admission = None
                        if circuit_breaker:
                            admission = circuit_breaker.admit_request(force=force)
                            if not admission.allowed and not force:
                                break

                        try:
                            await self.mark_job_retrying(job)
                            try:
                                if job.job_type == "app.tasks.email.send_auth_email":
                                    try:
                                        _protect_retained_auth_payload(job)
                                    except AuthEmailPayloadError:
                                        # Persist the replacement before the failure
                                        # bookkeeping flushes in the same transaction.
                                        await self.quarantine_auth_payload(job.job_hash)
                                        raise
                                payload = json.loads(job.payload)
                                if handler is None:
                                    raise RuntimeError(
                                        "No DB DLQ replay handler is configured for "
                                        f"job type {job.job_type!r}"
                                    )
                                await handler(job.job_type, payload)
                                await self.mark_job_completed(job)
                                success_count += 1
                                if circuit_breaker:
                                    circuit_breaker.record_success(admission)
                            except AuthEmailPayloadError:
                                # Quarantined/expired auth payloads are
                                # permanently unreplayable; mark FAILED without tripping
                                # the circuit breaker for healthy DLQ jobs.
                                failed_count += 1
                                job.status = JobStatus.FAILED.value
                                job.next_retry_at = None
                                job.payload = _QUARANTINED_AUTH_PAYLOAD
                                job.error_message = _QUARANTINED_AUTH_PAYLOAD
                                job.updated_at = datetime.now(UTC)
                                await self.session.flush()
                                logger.warning(
                                    "DB DLQ auth job %d quarantined and marked permanently failed",
                                    job.id,
                                )
                            except Exception as exc:  # RZ-22-01-JUSTIFIED: DB DLQ worker job execution error must be handled during automated replay
                                failed_count += 1
                                if circuit_breaker:
                                    circuit_breaker.record_failure(admission)

                                # A handler error can echo a retained link; store and log
                                # only the scrubbed text.
                                error_msg = _scrub_error_text(
                                    safe_error_text(exc),
                                    _auth_link_tokens(job.job_type, job.payload),
                                )
                                if isinstance(exc, DeadLetterQuarantineContentionError):
                                    logger.error(
                                        "DB DLQ auth payload quarantine contended: job_id=%d",
                                        job.id,
                                    )
                                    error_msg = str(exc)
                                retry_count = int(getattr(job, "retry_count", 0))
                                max_retries = int(getattr(job, "max_retries", 3))

                                if retry_count >= max_retries:
                                    job.status = JobStatus.FAILED.value
                                    job.next_retry_at = None
                                    logger.error(
                                        "DB DLQ job %d permanently failed after %d retries: %s",
                                        job.id,
                                        retry_count,
                                        error_msg[:200],
                                    )
                                else:
                                    job.status = JobStatus.PENDING.value
                                    backoff = min(
                                        base_backoff_seconds * (2**retry_count)
                                        + random.uniform(0, jitter),  # noqa: S311 # nosec B311
                                        max_backoff_seconds,
                                    )
                                    job.next_retry_at = datetime.now(UTC) + timedelta(
                                        seconds=backoff
                                    )
                                    logger.warning(
                                        "DB DLQ job %d failed, scheduled retry #%d at %s",
                                        job.id,
                                        retry_count,
                                        job.next_retry_at.isoformat(),
                                    )

                                job.error_message = error_msg
                                job.updated_at = datetime.now(UTC)
                                await self.session.flush()

                            if rate_limit_delay > 0:
                                await asyncio.sleep(rate_limit_delay)
                        finally:
                            if circuit_breaker and admission is not None:
                                circuit_breaker.abandon_request(admission)
                    else:
                        # A normal loop completion means the whole batch was
                        # processed; circuit-breaker denial uses ``break`` and
                        # exits replay without flushing a partial batch.
                        await self.session.flush()
                        if commit_each_batch:
                            await self.session.commit()
                        continue
                    break
            finally:
                DeadLetterQueue._is_replaying = False

            return (success_count, failed_count)
        finally:
            lock.release()
