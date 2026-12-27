"""
Audit service for structured security event logging.

This module provides standardized logging for security-relevant events
with request correlation and component-specific log routing.
"""

from __future__ import annotations

import copy
import hmac
import json
import logging
import threading
import uuid
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime
from enum import StrEnum
from hashlib import sha256
from typing import TYPE_CHECKING, Any, TypeVar, cast

from sqlalchemy import and_, func, literal, or_, select, text, tuple_

from app.core.config import settings
from app.core.exceptions.domain import PermissionDenied
from app.core.logging import get_stdlib_logger
from app.core.observability import get_request_id
from app.models.domain_events import AuditChainHead, StoredEvent
from app.models.logs import DataAccessLog
from app.repositories.audit_repository import AuditRepository
from app.schemas.admin import AuditSignatureScheme
from app.utils.uuid_v7 import generate_uuid7

if TYPE_CHECKING:
    from uuid import UUID

    from fastapi import Request

    from app.core.protocols import AsyncDatabaseSession
    from app.schemas.dtos import DataAccessLogDTO

logger = get_stdlib_logger("app.audit")


class SecurityEvent(StrEnum):
    """Standardized security event types for audit logging."""

    # Authentication events
    AUTH_LOGIN_SUCCESS = "auth.login.success"
    AUTH_LOGIN_FAILURE = "auth.login.failure"
    AUTH_LOGOUT = "auth.logout"
    AUTH_LOGOUT_REVOKED = "auth.logout.revoked"
    AUTH_REGISTER = "auth.register"
    AUTH_TOKEN_REFRESH = "auth.token.refresh"  # nosec B105

    # MFA events
    MFA_ENROLL_START = "mfa.enroll.start"
    MFA_ENROLL_COMPLETE = "mfa.enroll.complete"
    MFA_VERIFY_SUCCESS = "mfa.verify.success"
    MFA_VERIFY_FAILURE = "mfa.verify.failure"
    MFA_DISABLE = "mfa.disable"
    MFA_RECOVERY_CODE_USED = "mfa.recovery_code.used"

    # Password events
    PASSWORD_CHANGE = "password.change"  # nosec B105
    PASSWORD_RESET_REQUEST = "password.reset.request"  # nosec B105
    PASSWORD_RESET_COMPLETE = "password.reset.complete"  # nosec B105

    # User events
    USER_PROFILE_UPDATE = "users.profile.update"
    USER_EMAIL_CHANGE = "users.email.change"
    USER_AVATAR_UPLOAD = "users.avatar.upload"
    USER_DELETE = "users.delete"

    # Admin events
    ADMIN_USER_CREATE = "admin.user.create"
    ADMIN_USER_MODIFY = "admin.user.modify"
    ADMIN_USER_DELETE = "admin.user.delete"
    ADMIN_ROLE_CHANGE = "admin.role.change"

    # Access events
    ACCESS_DENIED = "access.denied"
    RATE_LIMIT_EXCEEDED = "access.rate_limit"


class AuditService:
    """Service for structured security event logging."""

    def __init__(self) -> None:
        self.logger = logger

    def _select_logger(self, event: str) -> Any:
        """Route audit events to component-specific bridged loggers.

        Audit consumers historically parse the JSON audit payload from
        ``LogRecord.message``.  Keep that lossless stdlib record contract while
        obtaining loggers through the central helper; configured root handlers
        route every record through ``ProcessorFormatter`` for redaction,
        context and rendering.
        """
        if event.startswith("auth."):
            return get_stdlib_logger("app.auth")
        if event.startswith(("password.", "users.")):
            return get_stdlib_logger("app.users.audit")
        if event.startswith("mfa."):
            return get_stdlib_logger("app.mfa")
        if event.startswith("admin."):
            return get_stdlib_logger("app.admin")
        if event.startswith("access."):
            return get_stdlib_logger("app.access")
        return get_stdlib_logger("app.audit")

    def _redact_sensitive(self, data: dict[str, Any]) -> dict[str, Any]:
        """Return a copy of data with sensitive fields redacted."""
        # Define keys that are likely to contain secrets or PII.
        sensitive_keys = {
            "password",
            "new_password",
            "old_password",
            "passcode",
            "otp",
            "code",
            "token",
            "access_token",
            "refresh_token",
            "secret",
            "email",
            "phone",
            "phone_number",
            "address",
            "full_name",
            "credit_card",
            "cvv",
            "ssn",
            "jwt",
            "credential",
            "api_key",
        }
        sensitive_suffixes = ("_token", "_secret", "_key", "_pwd", "_password")

        redacted: dict[str, Any] = {}
        for key, value in data.items():
            key_lower = key.lower()
            should_redact = key_lower in sensitive_keys or any(
                key_lower.endswith(suffix) for suffix in sensitive_suffixes
            )

            if should_redact:
                redacted[key] = "***REDACTED***"
            elif isinstance(value, dict):
                redacted[key] = self._redact_sensitive(value)
            elif isinstance(value, list):
                redacted[key] = [
                    self._redact_sensitive(item) if isinstance(item, dict) else item
                    for item in value
                ]
            else:
                redacted[key] = value
        return redacted

    def log(
        self,
        event: str | SecurityEvent,
        request: Request | None = None,
        user_id: UUID | None = None,
        level: int = logging.INFO,
        reason: str | None = None,
        **kwargs: Any,
    ) -> None:
        """Log a security audit event with full context."""
        event_str = str(event)
        payload: dict[str, Any] = {
            "event": event_str,
            "user_id": str(user_id) if user_id else None,
            "request_id": get_request_id(),
        }

        if request:
            from app.core.ratelimit.utils import resolve_client_ip

            # Use getattr guard — request.client can be None on unix socket
            # transports or certain ASGI test clients (AttributeError at runtime).
            _client = getattr(request, "client", None)
            payload["ip"] = (
                resolve_client_ip(request)
                if _client and hasattr(_client, "host")
                else None
            )
            payload["path"] = request.url.path
            payload["method"] = request.method

        if reason:
            payload["reason"] = reason

        payload.update(kwargs)

        # Remove None values for cleaner logs
        payload = {k: v for k, v in payload.items() if v is not None}

        # Redact sensitive fields before logging
        redacted_payload = self._redact_sensitive(payload)

        target_logger = self._select_logger(event_str)
        target_logger.log(
            level, json.dumps(redacted_payload, default=str), extra=redacted_payload
        )

    # Convenience methods for common security events

    def logout(self, request: Request, user_id: UUID) -> None:
        """Log user logout."""
        self.log(SecurityEvent.AUTH_LOGOUT, request, user_id)

    def rate_limit_exceeded(
        self, request: Request, user_id: UUID | None = None
    ) -> None:
        """Log rate limit exceeded event."""
        self.log(
            SecurityEvent.RATE_LIMIT_EXCEEDED,
            request,
            user_id,
            level=logging.WARNING,
        )


# Singleton instance for convenience
audit_service = AuditService()


_F = TypeVar("_F", bound=Callable[..., Any])


def auditable(
    event: str | SecurityEvent,
    *,
    user_id_param: str | None = None,
    include_args: bool = False,
    include_result: bool = False,
) -> Callable[[_F], _F]:
    """Decorator to automatically log security audit events.

    This decorator simplifies service methods by removing manual audit.log calls.
    It expects the first argument to be 'self' (a service instance with an 'audit' attribute)
    and one of the arguments to be 'request' (FastAPI Request).
    """
    import functools
    import inspect

    @functools.cache
    def _get_signature(func: Callable[..., Any]) -> inspect.Signature:
        """Cache signature per decorated function — avoid per-request overhead."""
        return inspect.signature(func)

    from functools import wraps

    def decorator(func: _F) -> _F:
        @wraps(func)
        async def wrapper(self: Any, *args: Any, **kwargs: Any) -> Any:
            request = kwargs.get("request")
            if not request:
                # Fallback: look in positional args using cached signature.
                bound_args = _get_signature(func).bind(self, *args, **kwargs)
                request = bound_args.arguments.get("request")

            # Find user_id if specified
            user_id = None
            if user_id_param:
                bound_args = _get_signature(func).bind(self, *args, **kwargs)
                user_val = bound_args.arguments.get(user_id_param)
                if user_val:
                    if hasattr(user_val, "id"):
                        user_id = user_val.id
                    else:
                        user_id = user_val

            try:
                result = await func(self, *args, **kwargs)
            except PermissionDenied:
                # Rejected privileged actions are security events. Record only
                # stable metadata; method arguments and exception details may
                # contain personal or credential data.
                bound_args = _get_signature(func).bind(self, *args, **kwargs)
                actor = bound_args.arguments.get("current_user")
                actor_id = getattr(actor, "id", actor) if actor is not None else None
                denied_user_id = actor_id if actor_id is not None else user_id
                denial_context: dict[str, Any] = {"action": str(event)}
                if actor_id is not None and user_id is not None and actor_id != user_id:
                    denial_context["subject_user_id"] = user_id

                auditor = getattr(self, "audit", audit_service)
                auditor.log(
                    SecurityEvent.ACCESS_DENIED,
                    request=request,
                    user_id=denied_user_id,
                    reason="permission_denied",
                    **denial_context,
                )
                raise
            except Exception:  # RZ-22-01-JUSTIFIED: re-raise-after-cleanup — audit decorator must not alter exception propagation
                # KEEP broad — audit decorator must not alter exception
                # propagation. Re-raises unconditionally.
                raise

            # Log SUCCESS

            log_kwargs: dict[str, Any] = {}
            if include_args:
                log_kwargs["args"] = kwargs
            if include_result:
                # Redact the result string if it contains sensitive patterns
                # before logging to prevent accidental PII leakage from model __str__.
                res_str = str(result)
                # Simple heuristic: if any sensitive key is in the result string,
                # we might have a leak. For "Absolute Perfection", we ensure
                # result is logged via the same redaction engine if it was a dict,
                # but since it's a string, we at least scan for obvious tokens.
                if (
                    any(
                        k in res_str.lower()
                        for k in ["password", "secret", "token", "jwt", "key"]
                    )
                    and "REDACTED" not in res_str
                ):
                    log_kwargs["result"] = "***REDACTED_BY_SECURITY_POLICY***"
                else:
                    log_kwargs["result"] = res_str

            # Use self.audit if available, else fallback to global audit_service
            auditor = getattr(self, "audit", audit_service)
            auditor.log(event, request=request, user_id=user_id, **log_kwargs)

            return result

        return wrapper  # type: ignore[return-value]

    return decorator


# ============================================================================
# Secure Audit Service with HMAC Integrity
# ============================================================================

_AUDIT_LOG_SIGNATURE_V2_PREFIX = "v2:"
_AUDIT_LOG_PERSISTED_FIELDS = (
    "id",
    "actor_user_id",
    "subject_user_id",
    "resource_type",
    "resource_id",
    "action",
    "context",
    "ip_address",
    "user_agent",
    "created_at",
)
_AUDIT_LOG_PRESENTATION_FIELDS = ("actor_name", "subject_name")
_AUDIT_LOG_NULL_EMPTY_COLLISION_FIELDS = ("resource_id", "ip_address", "user_agent")
_AUDIT_LOG_PIPE_STRING_FIELDS = (
    "resource_type",
    "resource_id",
    "action",
    "ip_address",
)
_AUDIT_LOG_PIPE_V1_FIELDS = (
    "id",
    "actor_user_id",
    "subject_user_id",
    "resource_type",
    "resource_id",
    "action",
    "ip_address",
    "created_at",
)
_AUDIT_LOG_JSON_ARRAY_V1_FIELDS = (
    "actor_user_id",
    "subject_user_id",
    "resource_type",
    "resource_id",
    "action",
    "context",
    "ip_address",
    "user_agent",
    "created_at",
)
_ZERO_HASH = "0" * 64
_DOMAIN_EVENT_SIGNATURE_VERSION_KEY = "_audit_signature_version"
_DOMAIN_EVENT_SIGNATURE_VERSION = 2
# A record written together with its chain's head mark says so in its signed
# metadata: a chain that holds one must have a mark (ADR-064).
_HEAD_MARK_KEY = "_audit_head_mark"
_HEAD_SIGNATURE_PREFIX = "h1:"
_CHECKPOINT_SIGNATURE_PREFIX = "c1:"
# Records of a chain that say so. An outbox row cannot: it has no hash.
_WRITTEN_WITH_MARK = and_(
    StoredEvent.hash.is_not(None),
    StoredEvent.metadata_[_HEAD_MARK_KEY].as_string().is_not(None),
)

# (aggregate_type, aggregate_id) of a chain; (sequence, hash) of one of its records.
ChainKey = tuple[str, str]
ChainLink = tuple[int, str]


def _is_unchained_outbox_row(event: Any) -> bool:
    """Return whether a row has no chain markers or domain-event provenance."""
    metadata = getattr(event, "metadata_", None)
    return (
        getattr(event, "sequence_number", None) is None
        and getattr(event, "prev_hash", None) is None
        and getattr(event, "hash", None) is None
        and not (isinstance(metadata, dict) and "actor_id" in metadata)
    )


@dataclass(frozen=True)
class AuditSignatureStatus:
    """Verification result and exact field coverage for an audit-log signature."""

    is_valid: bool
    signature_scheme: AuditSignatureScheme
    authenticated_fields: tuple[str, ...]
    unauthenticated_fields: tuple[str, ...]


class AuditHeadFault(StrEnum):
    """Why the head mark of a chain and its records disagree."""

    INVALID_SIGNATURE = "invalid_signature"
    SHORTENED = "shortened"
    OUTDATED = "outdated"
    MISSING = "missing"


@dataclass(frozen=True)
class AuditHeadProblem:
    """One chain whose head mark and records disagree."""

    chain: ChainKey
    fault: AuditHeadFault
    message: str


@dataclass(frozen=True)
class AuditChainReport:
    """What verifying the chains and their head marks found."""

    # (event id, error) of the first record that does not verify.
    chain_failure: tuple[str | None, str | None] | None
    head_problems: tuple[AuditHeadProblem, ...]
    # The newest verified record of every chain read up to the first failure.
    chains: Mapping[ChainKey, ChainLink]
    # Chains that have no mark yet; older than the marks, so not a fault.
    unmarked: int
    # Marks that a newer record has not moved; ``mark`` moves them.
    behind: int

    @property
    def is_valid(self) -> bool:
        return self.chain_failure is None and not self.head_problems


class AuditMarkOutcome(StrEnum):
    """What the controlled marking step did with one chain."""

    MARKED = "marked"
    ADVANCED = "advanced"
    CURRENT = "current"
    BROKEN = "broken"
    SUSPECT = "suspect"
    MISSING = "missing"


@dataclass(frozen=True)
class AuditCheckpoint:
    """The newest record of every chain at one moment, kept outside the database."""

    created_at: str
    chains: Mapping[ChainKey, ChainLink]


class SecureAuditService:
    """
    Service for creating and verifying audit logs with cryptographic integrity.

    Uses HMAC-SHA256 to sign audit log entries, providing tamper detection.
    """

    def __init__(
        self, signing_key: bytes | None = None, signing_keys: list[bytes] | None = None
    ):
        if signing_keys is None:
            if signing_key is not None:
                signing_keys = [signing_key]
            else:
                signing_keys = self._parse_signing_keys(settings.audit_log_secret)
        if not signing_keys:
            raise ValueError("AUDIT_LOG_SECRET must provide at least one signing key")
        self._signing_keys = signing_keys
        self._primary_key = signing_keys[0]

    @staticmethod
    def _parse_signing_keys(value: str) -> list[bytes]:
        keys = [part.strip() for part in value.split(",") if part.strip()]
        if not keys:
            raise ValueError("AUDIT_LOG_SECRET must not be empty")
        return [key.encode() for key in keys]

    def _compute_signature(
        self, log: DataAccessLog | DataAccessLogDTO, *, key: bytes | None = None
    ) -> str:
        """Sign all persisted audit-log fields covered by the v2 scheme."""
        data = self._signature_payload_v2(log)
        signing_key = key or self._primary_key
        digest = hmac.new(signing_key, data.encode(), sha256).hexdigest()
        return f"{_AUDIT_LOG_SIGNATURE_V2_PREFIX}{digest}"

    @staticmethod
    def _signature_payload_v2(log: DataAccessLog | DataAccessLogDTO) -> str:
        """Return a canonical, versioned payload for complete audit signatures."""
        payload = {
            "version": 2,
            "id": str(log.id or ""),
            "actor_user_id": str(log.actor_user_id or ""),
            "subject_user_id": str(log.subject_user_id or ""),
            "resource_type": str(log.resource_type or ""),
            "resource_id": str(log.resource_id or ""),
            "action": str(log.action or ""),
            "context": getattr(log, "context", None),
            "ip_address": str(log.ip_address or ""),
            "user_agent": str(getattr(log, "user_agent", None) or ""),
            "created_at": (
                log.created_at.isoformat()
                if log.created_at
                else datetime.now(UTC).isoformat()
            ),
        }
        return json.dumps(payload, sort_keys=True, separators=(",", ":"), default=str)

    @staticmethod
    def _legacy_signature_payload(log: DataAccessLog | DataAccessLogDTO) -> str:
        """Reproduce the original unversioned payload for existing signatures."""
        data_parts = [
            str(log.id or ""),
            str(log.actor_user_id or ""),
            str(log.subject_user_id or ""),
            str(log.resource_type or ""),
            str(log.resource_id or ""),
            str(log.action or ""),
            str(log.ip_address or ""),
            (
                log.created_at.isoformat()
                if log.created_at
                else datetime.now(UTC).isoformat()
            ),
        ]
        return "|".join(data_parts)

    @staticmethod
    def _legacy_json_array_signature_payload(
        log: DataAccessLog | DataAccessLogDTO,
        *,
        batch_normalization: bool = False,
    ) -> str:
        """Reproduce the original JSON-array writer payload byte-for-byte."""
        resource_type = log.resource_type
        resource_id = log.resource_id
        action = log.action
        if batch_normalization:
            resource_type = str(resource_type) if resource_type else ""
            resource_id = str(resource_id) if resource_id else None
            action = str(action) if action else ""
        return json.dumps(
            [
                str(log.actor_user_id) if log.actor_user_id else None,
                str(log.subject_user_id) if log.subject_user_id else None,
                resource_type,
                resource_id,
                action,
                getattr(log, "context", None),
                log.ip_address,
                getattr(log, "user_agent", None),
                (
                    log.created_at.isoformat()
                    if log.created_at
                    else datetime.now(UTC).isoformat()
                ),
            ],
            separators=(",", ":"),
        )

    def _compute_legacy_signature(
        self, log: DataAccessLog | DataAccessLogDTO, *, key: bytes | None = None
    ) -> str:
        """Compute the historical v1 signature for compatibility verification."""
        data = self._legacy_signature_payload(log)
        signing_key = key or self._primary_key
        return hmac.new(signing_key, data.encode(), sha256).hexdigest()

    def _matching_key_for_payload(
        self,
        log: DataAccessLog | DataAccessLogDTO,
        data: str,
        digest: str,
        scheme: AuditSignatureScheme,
    ) -> bytes | None:
        """Verify with Rust when available and constant-time Python fallback."""
        try:
            import rust_ext

            keys_str = [key.decode() for key in self._signing_keys]
            rust_valid = cast(Any, rust_ext).verify_audit_signature(
                keys_str, data, digest
            )
        except (RuntimeError, ImportError, OSError, UnicodeDecodeError):
            rust_valid = False

        def matches_key(signing_key: bytes) -> bool:
            if scheme == "canonical_v2":
                expected = self._compute_signature(log, key=signing_key).removeprefix(
                    _AUDIT_LOG_SIGNATURE_V2_PREFIX
                )
            elif scheme == "legacy_pipe_v1":
                expected = self._compute_legacy_signature(log, key=signing_key)
            else:
                expected = hmac.new(signing_key, data.encode(), sha256).hexdigest()
            return hmac.compare_digest(digest, expected)

        if rust_valid:
            for signing_key in self._signing_keys:
                if matches_key(signing_key):
                    return signing_key
            # A positive native result followed by a failed constant-time key
            # check is rejected instead of accepting a disagreement.
            return None

        for signing_key in self._signing_keys:
            if matches_key(signing_key):
                return signing_key
        return None

    def _python_matching_key_for_payload(self, data: str, digest: str) -> bytes | None:
        """Find a candidate legacy encoding using constant-time HMAC comparison."""
        for signing_key in self._signing_keys:
            expected = hmac.new(signing_key, data.encode(), sha256).hexdigest()
            if hmac.compare_digest(digest, expected):
                return signing_key
        return None

    def _find_valid_signature(
        self, log: DataAccessLog | DataAccessLogDTO
    ) -> tuple[bytes | None, AuditSignatureScheme | None]:
        """Return the key and exact signing scheme matching this row, if any."""
        if not log.signature:
            return None, None

        signature = str(log.signature)
        if signature.startswith(_AUDIT_LOG_SIGNATURE_V2_PREFIX):
            digest = signature.removeprefix(_AUDIT_LOG_SIGNATURE_V2_PREFIX)
            if len(digest) != 64 or any(
                char not in "0123456789abcdef" for char in digest
            ):
                return None, None
            payloads: list[tuple[AuditSignatureScheme, str]] = [
                ("canonical_v2", self._signature_payload_v2(log))
            ]
        elif len(signature) == 64 and all(
            char in "0123456789abcdef" for char in signature
        ):
            digest = signature
            payloads = [
                (
                    "legacy_json_array_v1",
                    self._legacy_json_array_signature_payload(log),
                ),
                (
                    "legacy_json_array_v1",
                    self._legacy_json_array_signature_payload(
                        log, batch_normalization=True
                    ),
                ),
                ("legacy_pipe_v1", self._legacy_signature_payload(log)),
            ]
        else:
            return None, None

        for scheme, data in payloads:
            # Bare legacy digests have two historical encodings. Check the exact
            # payload candidates first so the native verifier is called only for
            # the encoding that can match this digest.
            if (
                scheme != "canonical_v2"
                and self._python_matching_key_for_payload(data, digest) is None
            ):
                continue
            key = self._matching_key_for_payload(log, data, digest, scheme)
            if key is not None:
                return key, scheme

        return None, None

    def _find_valid_key(self, log: DataAccessLog | DataAccessLogDTO) -> bytes | None:
        """Return the signing key for any supported valid signature format."""
        key, _scheme = self._find_valid_signature(log)
        return key

    def signature_status(
        self, log: DataAccessLog | DataAccessLogDTO
    ) -> AuditSignatureStatus:
        """Verify a signature and disclose precisely which fields it covers."""
        _key, scheme = self._find_valid_signature(log)
        is_valid = scheme is not None
        ambiguous_fields: set[str] = set()
        if scheme is not None:
            resolved_scheme = scheme
            if scheme == "canonical_v2":
                authenticated: tuple[str, ...] = _AUDIT_LOG_PERSISTED_FIELDS
                ambiguous_fields.update(
                    field
                    for field in _AUDIT_LOG_NULL_EMPTY_COLLISION_FIELDS
                    if getattr(log, field) in (None, "")
                )
            elif scheme == "legacy_json_array_v1":
                authenticated = _AUDIT_LOG_JSON_ARRAY_V1_FIELDS
                if log.resource_id in (None, ""):
                    # The historical batch writer normalized both values to JSON
                    # null, so this stored value cannot distinguish them.
                    ambiguous_fields.add("resource_id")
            else:
                authenticated = _AUDIT_LOG_PIPE_V1_FIELDS
                for field in ("resource_id", "ip_address"):
                    if getattr(log, field) in (None, ""):
                        ambiguous_fields.add(field)
                if any(
                    isinstance(value := getattr(log, field, None), str) and "|" in value
                    for field in _AUDIT_LOG_PIPE_STRING_FIELDS
                ):
                    # Bare-pipe serialization does not escape delimiters. If a
                    # delimiter is present, boundaries among these adjacent
                    # mutable strings can be repartitioned without changing the
                    # signed bytes.
                    ambiguous_fields.update(_AUDIT_LOG_PIPE_STRING_FIELDS)
            authenticated = tuple(
                field for field in authenticated if field not in ambiguous_fields
            )
        else:
            authenticated = ()
            resolved_scheme = "unsigned" if not log.signature else "invalid"

        unauthenticated = tuple(
            field
            for field in (*_AUDIT_LOG_PERSISTED_FIELDS, *_AUDIT_LOG_PRESENTATION_FIELDS)
            if field not in authenticated
        )
        return AuditSignatureStatus(
            is_valid=is_valid,
            signature_scheme=resolved_scheme,
            authenticated_fields=tuple(authenticated),
            unauthenticated_fields=unauthenticated,
        )

    async def create_log(
        self,
        db: AsyncDatabaseSession,
        *,
        actor_user_id: UUID | None = None,
        subject_user_id: UUID | None = None,
        resource_type: str,
        resource_id: str | None = None,
        action: str,
        context: dict[str, Any] | None = None,
        ip_address: str | None = None,
        user_agent: str | None = None,
        created_at: datetime | None = None,
    ) -> DataAccessLogDTO:
        """Insert a fully signed row without requiring audit UPDATE privileges."""
        rows = await self.create_logs(
            db,
            entries=[
                {
                    "actor_user_id": actor_user_id,
                    "subject_user_id": subject_user_id,
                    "resource_type": resource_type,
                    "resource_id": resource_id,
                    "action": action,
                    "context": context,
                    "ip_address": ip_address,
                    "user_agent": user_agent,
                    "created_at": created_at,
                }
            ],
        )
        return rows[0]

    def _prepare_signed_log(
        self, entry: dict[str, Any], *, sqlite: bool
    ) -> DataAccessLog:
        """Freeze the INSERT representation before signing, without changing v2."""
        values = dict(entry)
        if values.get("id") is None:
            values["id"] = generate_uuid7()
        row = DataAccessLog(**values)
        # Native PostgreSQL UUIDs accept text but reload as canonical UUIDs.
        # Sign those canonical values, never the caller's spelling.
        for field in ("id", "actor_user_id", "subject_user_id"):
            value = getattr(row, field)
            if value is not None and not isinstance(value, uuid.UUID):
                setattr(row, field, uuid.UUID(str(value)))
        timestamp = row.created_at or datetime.now(UTC)
        timestamp = (
            timestamp.replace(tzinfo=UTC)
            if timestamp.tzinfo is None
            else timestamp.astimezone(UTC)
        )
        # SQLite's DateTime stores UTC wall time without an offset. Sign that
        # persisted representation, not the aware value lost during reload.
        # PostgreSQL/asyncpg returns UTC-aware timestamptz values.
        row.created_at = timestamp.replace(tzinfo=None) if sqlite else timestamp
        # Match the database JSON serializer and detach caller-owned structures
        # before the first await: tuples and numeric keys normalize on storage.
        if row.context is not None:

            def _serialize_context_scalar(value: Any) -> str:
                if isinstance(value, uuid.UUID):
                    return str(value)
                if isinstance(value, datetime | date):
                    return value.isoformat()
                raise TypeError(
                    f"Object of type {type(value).__name__} is not JSON serializable"
                )

            row.context = json.loads(
                json.dumps(row.context, default=_serialize_context_scalar)
            )
        row.signature = self._compute_signature(row)
        return row

    async def create_logs(
        self,
        db: AsyncDatabaseSession,
        *,
        entries: list[dict[str, Any]],
    ) -> list[DataAccessLogDTO]:
        """Insert signed rows in input order with one flush and no writeback."""
        if not entries:
            return []

        sqlite = db.get_bind().dialect.name == "sqlite"
        rows = [self._prepare_signed_log(entry, sqlite=sqlite) for entry in entries]
        db.add_all(rows)
        await db.flush()
        repo = AuditRepository(db)
        return [repo._to_dto(row) for row in rows]

    def verify_integrity(self, log: DataAccessLog | DataAccessLogDTO) -> bool:
        """Verify the fields authenticated by the signature's declared scheme."""
        return self.signature_status(log).is_valid

    @staticmethod
    def signature_covers_metadata(log: DataAccessLog | DataAccessLogDTO) -> bool:
        """Whether this signature version authenticates context and user agent."""
        return str(log.signature).startswith(_AUDIT_LOG_SIGNATURE_V2_PREFIX)

    @staticmethod
    def canonicalize_event_payload(
        aggregate_type: str,
        aggregate_id: str,
        event_type: str,
        payload: dict[str, Any],
        version: int = 1,
        *,
        metadata: dict[str, Any] | None = None,
    ) -> str:
        """Produce canonical JSON representation of event data for HMAC hashing."""
        ordered_data: dict[str, Any] = {
            "aggregate_id": str(aggregate_id),
            "aggregate_type": str(aggregate_type),
            "event_type": str(event_type),
            "payload": payload,
            "version": version,
        }
        if metadata is not None:
            ordered_data["metadata"] = metadata
        return json.dumps(ordered_data, sort_keys=True, separators=(",", ":"))

    @staticmethod
    def _event_signature_metadata(metadata: Any) -> dict[str, Any] | None:
        """Select the metadata covered by an event signature.

        Missing markers identify historical signatures that used the original
        payload-only format. Their metadata, including actor_id, is not
        authenticated. A present marker must be a supported v2 integer, and
        malformed metadata never falls back to the legacy format.
        """
        if metadata is None:
            return None
        if not isinstance(metadata, dict):
            raise ValueError("event signature metadata must be an object")
        if _DOMAIN_EVENT_SIGNATURE_VERSION_KEY not in metadata:
            return None
        signature_version = metadata[_DOMAIN_EVENT_SIGNATURE_VERSION_KEY]
        if (
            type(signature_version) is not int
            or signature_version != _DOMAIN_EVENT_SIGNATURE_VERSION
        ):
            raise ValueError("unsupported event signature version")
        return metadata

    def _canonicalize_stored_event(self, event: Any) -> str:
        """Canonicalize a stored event using its declared signature scheme."""
        metadata = self._event_signature_metadata(getattr(event, "metadata_", None))
        return self.canonicalize_event_payload(
            aggregate_type=event.aggregate_type,
            aggregate_id=event.aggregate_id,
            event_type=event.event_type,
            payload=event.payload,
            version=event.version,
            metadata=metadata,
        )

    def compute_event_hash(
        self,
        prev_hash: str,
        canonical_payload: str,
        timestamp_iso: str,
        key: bytes | None = None,
    ) -> str:
        """Compute HMAC-SHA256 hash for an event link in the chain."""
        data = f"{prev_hash}|{canonical_payload}|{timestamp_iso}"
        signing_key = key or self._primary_key
        return hmac.new(signing_key, data.encode(), sha256).hexdigest()

    @staticmethod
    def _chain_lock_id(aggregate_type: str, aggregate_id: str) -> int:
        """The advisory lock that serialises appends to one aggregate's chain."""
        lock_identity = json.dumps(
            ["audit-domain-event-chain", aggregate_type, aggregate_id],
            separators=(",", ":"),
        ).encode()
        return int.from_bytes(
            sha256(lock_identity).digest()[:8], byteorder="big", signed=True
        )

    def _head_signature(
        self, chain: ChainKey, link: ChainLink, key: bytes | None = None
    ) -> str:
        """Sign that ``link`` is the newest record of ``chain``."""
        data = json.dumps(
            {
                "purpose": "audit-chain-head",
                "version": 1,
                "aggregate_type": chain[0],
                "aggregate_id": chain[1],
                "sequence": link[0],
                "hash": link[1],
            },
            sort_keys=True,
            separators=(",", ":"),
        ).encode()
        digest = hmac.new(key or self._primary_key, data, sha256).hexdigest()
        return f"{_HEAD_SIGNATURE_PREFIX}{digest}"

    def _head_is_authentic(self, head: Any) -> bool:
        chain = (head.aggregate_type, head.aggregate_id)
        link = (head.last_sequence, head.last_hash)
        return any(
            hmac.compare_digest(
                head.signature.encode(),
                self._head_signature(chain, link, key).encode(),
            )
            for key in self._signing_keys
        )

    @staticmethod
    def _head_query() -> Any:
        """Head marks, each with what its chain holds in the same snapshot."""
        same_chain = (
            StoredEvent.aggregate_type == AuditChainHead.aggregate_type,
            StoredEvent.aggregate_id == AuditChainHead.aggregate_id,
        )
        held = (
            select(StoredEvent.id)
            .where(
                *same_chain,
                StoredEvent.sequence_number == AuditChainHead.last_sequence,
                StoredEvent.hash == AuditChainHead.last_hash,
            )
            .exists()
        )
        newest = (
            select(func.max(StoredEvent.sequence_number))
            .where(*same_chain)
            .scalar_subquery()
        )
        # Columns, not the entity: a mark written by an upsert must not be read
        # back from the session's identity map.
        return select(
            AuditChainHead.aggregate_type,
            AuditChainHead.aggregate_id,
            AuditChainHead.last_sequence,
            AuditChainHead.last_hash,
            AuditChainHead.signature,
            held.label("held"),
            newest.label("newest"),
        )

    async def _read_heads(
        self,
        db: AsyncDatabaseSession,
        aggregate_type: str,
        aggregate_ids: list[str],
    ) -> dict[str, Any]:
        overtaken = (
            select(StoredEvent.id)
            .where(
                StoredEvent.aggregate_type == AuditChainHead.aggregate_type,
                StoredEvent.aggregate_id == AuditChainHead.aggregate_id,
                StoredEvent.sequence_number > AuditChainHead.last_sequence,
                _WRITTEN_WITH_MARK,
            )
            .exists()
        )
        rows = await db.execute(
            self._head_query()
            .add_columns(overtaken.label("overtaken"))
            .where(
                AuditChainHead.aggregate_type == aggregate_type,
                AuditChainHead.aggregate_id.in_(aggregate_ids),
            )
        )
        return {row.aggregate_id: row for row in rows.all()}

    async def _lost_marks(
        self,
        db: AsyncDatabaseSession,
        aggregate_type: str,
        aggregate_ids: list[str],
    ) -> set[str]:
        """Of chains without a mark, those with records written with one."""
        if not aggregate_ids:
            return set()
        rows = await db.execute(
            select(StoredEvent.aggregate_id)
            .where(
                StoredEvent.aggregate_type == aggregate_type,
                StoredEvent.aggregate_id.in_(aggregate_ids),
                _WRITTEN_WITH_MARK,
            )
            .distinct()
        )
        return set(rows.scalars().all())

    def _takes_head_mark(
        self, chain: ChainKey, head: Any | None, *, lost: bool
    ) -> bool:
        """Whether the next record of a chain takes its head mark with it.

        A mark that is gone, does not verify, names a record the chain no longer
        holds or is older than a record written with one stays as it is: writing
        on must not hide what verification reports.
        """
        if head is None:
            if not lost:
                return True
            fault = AuditHeadFault.MISSING
        elif not self._head_is_authentic(head):
            fault = AuditHeadFault.INVALID_SIGNATURE
        elif not head.held:
            fault = AuditHeadFault.SHORTENED
        elif head.overtaken:
            fault = AuditHeadFault.OUTDATED
        else:
            return True
        logger.error("Audit chain head mark not moved (%s): %s/%s", fault, *chain)
        return False

    async def _store_heads(
        self, db: AsyncDatabaseSession, records: Sequence[StoredEvent]
    ) -> None:
        """Move the head mark of each record's chain to that record."""
        if not records:
            return
        from sqlalchemy.dialects.postgresql import insert as postgresql_insert
        from sqlalchemy.dialects.sqlite import insert as sqlite_insert

        postgresql = db.get_bind().dialect.name == "postgresql"
        insert: Any = postgresql_insert if postgresql else sqlite_insert
        statement = insert(AuditChainHead.__table__)
        upsert = statement.on_conflict_do_update(
            index_elements=["aggregate_type", "aggregate_id"],
            set_={
                column: statement.excluded[column]
                for column in ("last_sequence", "last_hash", "signature")
            },
        )
        rows = []
        for record in records:
            chain = (record.aggregate_type, record.aggregate_id)
            link = (cast("int", record.sequence_number), cast("str", record.hash))
            rows.append(
                {
                    "aggregate_type": chain[0],
                    "aggregate_id": chain[1],
                    "last_sequence": link[0],
                    "last_hash": link[1],
                    "signature": self._head_signature(chain, link),
                }
            )
        await db.execute(upsert, rows)

    def _chained_event(
        self,
        prev_hash: str,
        next_seq: int,
        *,
        marked: bool,
        event_type: str,
        aggregate_type: str,
        aggregate_id: str | uuid.UUID,
        payload: dict[str, Any],
        actor_id: uuid.UUID | str | None,
        subject: str | None = None,
        version: int = 1,
        created_at: datetime | None = None,
    ) -> StoredEvent:
        """Build the signed event that follows ``prev_hash`` in its aggregate."""
        agg_id_str = str(aggregate_id)

        now = created_at or datetime.now(UTC)
        if now.tzinfo is None:
            now = now.replace(tzinfo=UTC)
        now_iso = now.isoformat()

        event_metadata: dict[str, Any] = {
            "actor_id": str(actor_id) if actor_id else None,
            _DOMAIN_EVENT_SIGNATURE_VERSION_KEY: _DOMAIN_EVENT_SIGNATURE_VERSION,
        }
        # The outbox worker restores this tenant before it dispatches the event.
        # Without it the handlers run with an empty scope, and forced RLS hides
        # every tenant row: schedule changes found no group members to notify.
        from app.core.tenant import capture_tenant_id

        tenant_id = capture_tenant_id()
        if tenant_id is not None:
            event_metadata["tenant_id"] = tenant_id
        if marked:
            event_metadata[_HEAD_MARK_KEY] = 1
        signature_metadata = self._event_signature_metadata(event_metadata)
        canonical = self.canonicalize_event_payload(
            aggregate_type=aggregate_type,
            aggregate_id=agg_id_str,
            event_type=event_type,
            payload=payload,
            version=version,
            metadata=signature_metadata,
        )
        event_hash = self.compute_event_hash(prev_hash, canonical, now_iso)

        agg_id_uuid = None
        if isinstance(aggregate_id, uuid.UUID):
            agg_id_uuid = aggregate_id
        elif isinstance(aggregate_id, str):
            try:
                agg_id_uuid = uuid.UUID(aggregate_id)
            except (ValueError, TypeError):
                agg_id_uuid = None

        event = StoredEvent(
            event_type=event_type,
            aggregate_type=aggregate_type,
            aggregate_id=agg_id_str,
            aggregate_id_uuid=agg_id_uuid,
            payload=payload,
            metadata_=event_metadata,
            version=version,
            sequence_number=next_seq,
            prev_hash=prev_hash,
            hash=event_hash,
            created_at=now,
            status="pending",
            subject=subject,
        )
        return event

    async def record_domain_event(
        self,
        db: AsyncDatabaseSession,
        *,
        event_type: str,
        aggregate_type: str,
        aggregate_id: str | uuid.UUID,
        payload: dict[str, Any],
        actor_id: uuid.UUID | str | None = None,
        subject: str | None = None,
        version: int = 1,
        created_at: datetime | None = None,
    ) -> Any:
        """Record a domain event with cryptographic HMAC hash chaining.

        The chain's head mark moves to the new event in the same transaction
        (ADR-064).

        PostgreSQL requires a caller-owned transaction with READ COMMITTED
        semantics (including READ UNCOMMITTED). Snapshot isolation is rejected
        without committing, rolling back or changing the isolation level.
        """
        agg_id_str = str(aggregate_id)

        if db.get_bind().dialect.name == "postgresql":
            isolation = await db.scalar(
                select(func.pg_catalog.current_setting("transaction_isolation"))
            )
            if isolation not in ("read committed", "read uncommitted"):
                raise ValueError("Domain event writes require READ COMMITTED semantics")
            # PostgreSQL READ UNCOMMITTED has READ COMMITTED semantics.
            # Reject snapshot isolation rather than changing caller-owned state.
            # A fresh head snapshot must follow the aggregate lock acquisition.
            # The caller owns commit/rollback and therefore the lock lifetime.
            lock_id = self._chain_lock_id(aggregate_type, agg_id_str)
            await db.execute(select(func.pg_catalog.pg_advisory_xact_lock(lock_id)))

        # 1. Fetch latest event hash for sequence continuity and per-aggregate hash chaining with row lock
        stmt = (
            select(StoredEvent)
            .where(
                StoredEvent.aggregate_type == aggregate_type,
                StoredEvent.aggregate_id == agg_id_str,
            )
            .order_by(
                StoredEvent.sequence_number.desc(),
                StoredEvent.created_at.desc(),
                StoredEvent.id.desc(),
            )
            .with_for_update()
            .limit(1)
        )
        result = await db.execute(stmt)
        last_event = result.scalars().first()

        prev_hash = last_event.hash if (last_event and last_event.hash) else "0" * 64
        next_seq = (
            (last_event.sequence_number + 1)
            if (last_event and last_event.sequence_number)
            else 1
        )
        heads = await self._read_heads(db, aggregate_type, [agg_id_str])
        head = heads.get(agg_id_str)
        lost = await self._lost_marks(
            db, aggregate_type, [agg_id_str] if last_event and not head else []
        )
        marked = self._takes_head_mark(
            (aggregate_type, agg_id_str), head, lost=agg_id_str in lost
        )

        event = self._chained_event(
            prev_hash,
            next_seq,
            marked=marked,
            event_type=event_type,
            aggregate_type=aggregate_type,
            aggregate_id=aggregate_id,
            payload=payload,
            actor_id=actor_id,
            subject=subject,
            version=version,
            created_at=created_at,
        )
        db.add(event)
        await db.flush()
        # After the record: the database accepts a mark only for a written one.
        if marked:
            await self._store_heads(db, [event])
        return event

    async def record_domain_events(
        self,
        db: AsyncDatabaseSession,
        *,
        event_type: str,
        aggregate_type: str,
        events: Sequence[tuple[uuid.UUID, dict[str, Any]]],
        actor_id: uuid.UUID | str | None = None,
    ) -> None:
        """Record one event per aggregate as ``record_domain_event`` does, in a set.

        ``events`` holds ``(aggregate id, payload)`` with distinct ids. The
        locks, the newest records, the head marks, the insert and the move of
        the marks take one statement each, however many aggregates there are;
        one more looks at the chains that have records but no mark.
        """
        if not events:
            return
        ids = [str(aggregate_id) for aggregate_id, _ in events]

        if db.get_bind().dialect.name == "postgresql":
            isolation = await db.scalar(
                select(func.pg_catalog.current_setting("transaction_isolation"))
            )
            if isolation not in ("read committed", "read uncommitted"):
                raise ValueError("Domain event writes require READ COMMITTED semantics")
            # One order for every writer, so two sets cannot deadlock.
            lock_ids = sorted(self._chain_lock_id(aggregate_type, i) for i in ids)
            await db.execute(
                text(
                    "SELECT pg_advisory_xact_lock(k) "
                    "FROM unnest(CAST(:keys AS bigint[])) AS k"
                ),
                {"keys": lock_ids},
            )

        newest_first = (
            select(
                StoredEvent.aggregate_id,
                StoredEvent.hash,
                StoredEvent.sequence_number,
                func.row_number()
                .over(
                    partition_by=StoredEvent.aggregate_id,
                    order_by=(
                        StoredEvent.sequence_number.desc(),
                        StoredEvent.created_at.desc(),
                        StoredEvent.id.desc(),
                    ),
                )
                .label("position"),
            )
            .where(
                StoredEvent.aggregate_type == aggregate_type,
                StoredEvent.aggregate_id.in_(ids),
            )
            .subquery()
        )
        rows = await db.execute(
            select(newest_first).where(newest_first.c.position == 1)
        )
        newest = {row.aggregate_id: row for row in rows.all()}
        heads = await self._read_heads(db, aggregate_type, ids)
        lost = await self._lost_marks(
            db, aggregate_type, [i for i in ids if i in newest and i not in heads]
        )

        chained = []
        marked_records = []
        for aggregate_id, payload in events:
            identity = str(aggregate_id)
            last = newest.get(identity)
            marked = self._takes_head_mark(
                (aggregate_type, identity), heads.get(identity), lost=identity in lost
            )
            chained.append(
                self._chained_event(
                    last.hash if last and last.hash else "0" * 64,
                    last.sequence_number + 1 if last and last.sequence_number else 1,
                    marked=marked,
                    event_type=event_type,
                    aggregate_type=aggregate_type,
                    aggregate_id=aggregate_id,
                    payload=payload,
                    actor_id=actor_id,
                )
            )
            if marked:
                marked_records.append(chained[-1])
        db.add_all(chained)
        await db.flush()
        await self._store_heads(db, marked_records)

    def _verify_events_batch(
        self,
        events: Sequence[StoredEvent],
        agg_state: dict[tuple[str, str], tuple[int, str]],
        flagged: dict[ChainKey, int] | None = None,
    ) -> tuple[bool, str | None, str | None]:
        """Verify one ordered batch of StoredEvent rows against running per-aggregate state.

        ``flagged`` collects, per chain, the newest sequence written with a mark.
        """
        chain_events = [
            event for event in events if not _is_unchained_outbox_row(event)
        ]
        if not chain_events:
            return True, None, None

        events_by_aggregate: dict[tuple[str, str], list[StoredEvent]] = {}
        for event in chain_events:
            key = (event.aggregate_type, event.aggregate_id)
            events_by_aggregate.setdefault(key, []).append(event)

        # Validate persisted roots and contiguous sequences before crossing FFI.
        batch_initial_prev: dict[tuple[str, str], str] = {}
        for agg_key, aggregate_events in events_by_aggregate.items():
            expected_seq, expected_prev_hash = agg_state.get(agg_key, (1, _ZERO_HASH))
            batch_initial_prev[agg_key] = expected_prev_hash
            for event in aggregate_events:
                index = expected_seq - 1
                if event.sequence_number != expected_seq:
                    return (
                        False,
                        str(event.id),
                        f"Invalid chain sequence at index {index}: expected {expected_seq}",
                    )
                if event.prev_hash != expected_prev_hash:
                    error = (
                        "Invalid chain root: first event must reference the zero hash"
                        if index == 0
                        else (
                            f"Chain discontinuity at index {index}: expected prev_hash "
                            f"{expected_prev_hash}, got {event.prev_hash}"
                        )
                    )
                    return (
                        False,
                        str(event.id),
                        error,
                    )
                if not isinstance(event.hash, str) or not event.hash:
                    return (
                        False,
                        str(event.id),
                        f"Invalid chain hash at index {index}",
                    )
                expected_prev_hash = event.hash
                expected_seq += 1

        # Attempt fast zero-copy verification via Rust extension FFI (RZ-Rust-01)
        verified_by_rust = False
        try:
            import rust_ext

            if hasattr(rust_ext, "verify_event_chain"):
                keys_str = [
                    k.decode() if isinstance(k, bytes) else str(k)
                    for k in self._signing_keys
                ]
                for agg_key, agg_events in events_by_aggregate.items():
                    initial_prev_hash = batch_initial_prev[agg_key]
                    chain_tuples = []
                    for event_index, event in enumerate(agg_events):
                        try:
                            canonical = self._canonicalize_stored_event(event)
                        except (TypeError, ValueError):
                            return (
                                False,
                                str(event.id),
                                f"Invalid event signature metadata at index {event_index}",
                            )
                        dt = event.created_at
                        if dt.tzinfo is None:
                            dt = dt.replace(tzinfo=UTC)
                        created_iso = dt.isoformat()

                        chain_tuples.append(
                            (
                                str(event.id),
                                event.prev_hash,
                                canonical,
                                created_iso,
                                event.hash,
                            )
                        )

                    is_valid, failed_idx, err_msg = cast(
                        Any, rust_ext
                    ).verify_event_chain(keys_str, initial_prev_hash, chain_tuples)
                    if not is_valid:
                        failed_id_str = (
                            str(agg_events[failed_idx].id)
                            if 0 <= failed_idx < len(agg_events)
                            else None
                        )
                        return False, failed_id_str, err_msg
                verified_by_rust = True
        except (ImportError, AttributeError, RuntimeError, OSError, ValueError):
            pass

        if not verified_by_rust:
            # Fallback pure-Python loop if Rust FFI is unavailable
            for agg_key, agg_events in events_by_aggregate.items():
                current_prev_hash = batch_initial_prev[agg_key]

                for idx, event in enumerate(agg_events):
                    if idx > 0 and event.prev_hash != current_prev_hash:
                        return (
                            False,
                            str(event.id),
                            f"Chain discontinuity at index {idx} (event {event.id}): expected prev_hash {current_prev_hash}, got {event.prev_hash}",
                        )

                    try:
                        canonical = self._canonicalize_stored_event(event)
                    except (TypeError, ValueError):
                        return (
                            False,
                            str(event.id),
                            f"Invalid event signature metadata at index {idx}",
                        )
                    dt = event.created_at
                    if dt.tzinfo is None:
                        dt = dt.replace(tzinfo=UTC)
                    created_iso = dt.isoformat()

                    hash_valid = False
                    if not isinstance(event.prev_hash, str):
                        return (
                            False,
                            str(event.id),
                            f"Invalid previous hash at index {idx}",
                        )
                    for signing_key in self._signing_keys:
                        expected_hash = self.compute_event_hash(
                            event.prev_hash,
                            canonical,
                            created_iso,
                            key=signing_key,
                        )
                        if event.hash and hmac.compare_digest(
                            event.hash, expected_hash
                        ):
                            hash_valid = True
                            break

                    if not hash_valid:
                        return (
                            False,
                            str(event.id),
                            f"Payload or hash tampering detected at event {event.id} ({event.event_type})",
                        )

                    current_prev_hash = event.hash or ""

        for agg_key, agg_events in events_by_aggregate.items():
            prev_seq, _ = agg_state.get(agg_key, (1, _ZERO_HASH))
            agg_state[agg_key] = (
                prev_seq + len(agg_events),
                agg_events[-1].hash or "",
            )
            if flagged is None:
                continue
            for event in agg_events:
                # Only a flag that the record's signature covers counts.
                signed = self._event_signature_metadata(
                    getattr(event, "metadata_", None)
                )
                if signed and signed.get(_HEAD_MARK_KEY):
                    flagged[agg_key] = cast("int", event.sequence_number)

        return True, None, None

    async def _scan_chains(
        self,
        db: AsyncDatabaseSession,
        aggregate_type: str | None,
        aggregate_id: str | None,
        flagged: dict[ChainKey, int],
        batch_size: int,
    ) -> tuple[tuple[str | None, str | None] | None, dict[ChainKey, ChainLink]]:
        """Verify the records; return the first failure and each chain's end."""
        base_stmt = select(StoredEvent)
        if aggregate_type is not None:
            base_stmt = base_stmt.where(StoredEvent.aggregate_type == aggregate_type)
        if aggregate_id is not None:
            base_stmt = base_stmt.where(StoredEvent.aggregate_id == aggregate_id)

        effective_batch_size = max(1, batch_size)
        agg_state: dict[tuple[str, str], tuple[int, str]] = {}
        cursor: tuple[int | None, datetime, uuid.UUID] | None = None
        failure: tuple[str | None, str | None] | None = None

        while True:
            page_stmt = base_stmt
            if cursor is not None:
                last_seq, last_created_at, last_id = cursor
                if last_seq is None:
                    page_stmt = page_stmt.where(
                        and_(
                            StoredEvent.sequence_number.is_(None),
                            or_(
                                StoredEvent.created_at > last_created_at,
                                and_(
                                    StoredEvent.created_at == last_created_at,
                                    StoredEvent.id > last_id,
                                ),
                            ),
                        )
                    )
                else:
                    page_stmt = page_stmt.where(
                        or_(
                            StoredEvent.sequence_number > last_seq,
                            and_(
                                StoredEvent.sequence_number == last_seq,
                                StoredEvent.created_at > last_created_at,
                            ),
                            and_(
                                StoredEvent.sequence_number == last_seq,
                                StoredEvent.created_at == last_created_at,
                                StoredEvent.id > last_id,
                            ),
                            StoredEvent.sequence_number.is_(None),
                        )
                    )

            page_stmt = page_stmt.order_by(
                StoredEvent.sequence_number.asc().nulls_last(),
                StoredEvent.created_at.asc(),
                StoredEvent.id.asc(),
            ).limit(effective_batch_size)

            result = await db.execute(page_stmt)
            batch = list(result.scalars().all())
            if not batch:
                break

            is_valid, failed_id, err_msg = self._verify_events_batch(
                batch, agg_state, flagged
            )
            if not is_valid:
                failure = (failed_id, err_msg)
                break

            if len(batch) < effective_batch_size:
                break
            last_event = batch[-1]
            cursor = (
                last_event.sequence_number,
                last_event.created_at,
                last_event.id,
            )

        ends = {chain: (seq - 1, last) for chain, (seq, last) in agg_state.items()}
        return failure, ends

    def _head_problem(
        self, head: Any, flagged_sequence: int
    ) -> AuditHeadProblem | None:
        """Compare one head mark with what its chain holds."""
        chain = (head.aggregate_type, head.aggregate_id)
        if not self._head_is_authentic(head):
            return AuditHeadProblem(
                chain,
                AuditHeadFault.INVALID_SIGNATURE,
                "the signature of the head mark does not verify",
            )
        if not head.held:
            return AuditHeadProblem(
                chain,
                AuditHeadFault.SHORTENED,
                f"the chain no longer holds record {head.last_sequence} of its head"
                f" mark (newest record: {head.newest or 'none'}): records were"
                " removed, or the database was restored only in part",
            )
        if flagged_sequence > head.last_sequence:
            return AuditHeadProblem(
                chain,
                AuditHeadFault.OUTDATED,
                f"the head mark names record {head.last_sequence}, but record"
                f" {flagged_sequence} was written with a mark: an earlier mark was"
                " put back",
            )
        return None

    async def _check_heads(
        self,
        db: AsyncDatabaseSession,
        aggregate_type: str | None,
        aggregate_id: str | None,
        flagged: Mapping[ChainKey, int],
        batch_size: int,
    ) -> tuple[list[AuditHeadProblem], set[ChainKey], int]:
        """Check the head marks; return problems, marked chains and marks behind."""
        base = self._head_query()
        if aggregate_type is not None:
            base = base.where(AuditChainHead.aggregate_type == aggregate_type)
        if aggregate_id is not None:
            base = base.where(AuditChainHead.aggregate_id == aggregate_id)
        key = tuple_(AuditChainHead.aggregate_type, AuditChainHead.aggregate_id)
        order = (AuditChainHead.aggregate_type, AuditChainHead.aggregate_id)
        effective_batch_size = max(1, batch_size)

        problems: list[AuditHeadProblem] = []
        marked: set[ChainKey] = set()
        behind = 0
        cursor: ChainKey | None = None
        while True:
            page = base
            if cursor is not None:
                page = base.where(key > tuple_(*map(literal, cursor)))
            rows = (
                await db.execute(page.order_by(*order).limit(effective_batch_size))
            ).all()
            for head in rows:
                chain = (head.aggregate_type, head.aggregate_id)
                marked.add(chain)
                problem = self._head_problem(head, flagged.get(chain, 0))
                if problem is not None:
                    problems.append(problem)
                elif head.newest > head.last_sequence:
                    behind += 1
            if len(rows) < effective_batch_size:
                break
            cursor = (rows[-1].aggregate_type, rows[-1].aggregate_id)

        problems.extend(
            AuditHeadProblem(
                chain,
                AuditHeadFault.MISSING,
                "the head mark is missing, although the chain holds records that"
                " were written with one",
            )
            for chain in sorted(flagged.keys() - marked)
        )
        return problems, marked, behind

    async def verify_chains(
        self,
        db: AsyncDatabaseSession,
        aggregate_type: str | None = None,
        aggregate_id: str | uuid.UUID | None = None,
        *,
        batch_size: int = 1000,
    ) -> AuditChainReport:
        """Verify the chains and every head mark, and report all head problems."""
        chain_type = aggregate_type or None
        chain_id = str(aggregate_id) if aggregate_id else None
        flagged: dict[ChainKey, int] = {}
        failure, ends = await self._scan_chains(
            db, chain_type, chain_id, flagged, batch_size
        )
        problems, marked, behind = await self._check_heads(
            db, chain_type, chain_id, flagged, batch_size
        )
        return AuditChainReport(
            chain_failure=failure,
            head_problems=tuple(problems),
            chains=ends,
            unmarked=len(ends.keys() - marked - flagged.keys()),
            behind=behind,
        )

    async def verify_chain_integrity(
        self,
        db: AsyncDatabaseSession,
        aggregate_type: str | None = None,
        aggregate_id: str | uuid.UUID | None = None,
        *,
        batch_size: int = 1000,
    ) -> tuple[bool, str | None, str | None]:
        """
        Verify the hash chains of domain events and their head marks.

        Returns:
            (is_valid, failed_event_id_str, error_message); a head problem names
            no event.
        """
        report = await self.verify_chains(
            db, aggregate_type, aggregate_id, batch_size=batch_size
        )
        if report.chain_failure is not None:
            return False, *report.chain_failure
        if report.head_problems:
            problem = report.head_problems[0]
            return False, None, f"{'/'.join(problem.chain)}: {problem.message}"
        return True, None, None

    async def list_chains(self, db: AsyncDatabaseSession) -> list[ChainKey]:
        """Every aggregate that has chain records."""
        rows = await db.execute(
            select(StoredEvent.aggregate_type, StoredEvent.aggregate_id)
            .where(StoredEvent.sequence_number.is_not(None))
            .distinct()
            .order_by(StoredEvent.aggregate_type, StoredEvent.aggregate_id)
        )
        return [(row.aggregate_type, row.aggregate_id) for row in rows.all()]

    async def mark_chain(
        self,
        db: AsyncDatabaseSession,
        chain: ChainKey,
        *,
        accept_missing: bool = False,
    ) -> AuditMarkOutcome:
        """Give one chain its head mark: the controlled step for existing chains.

        The caller owns the transaction and, on PostgreSQL, is the schema owner.
        Only a chain that verifies is marked, and a mark that disagrees with its
        chain is left as it is.
        """
        aggregate_type, aggregate_id = chain
        if db.get_bind().dialect.name == "postgresql":
            lock_id = self._chain_lock_id(aggregate_type, aggregate_id)
            await db.execute(select(func.pg_catalog.pg_advisory_xact_lock(lock_id)))
        result = await db.execute(
            select(StoredEvent)
            .where(
                StoredEvent.aggregate_type == aggregate_type,
                StoredEvent.aggregate_id == aggregate_id,
            )
            .order_by(
                StoredEvent.sequence_number.asc().nulls_last(),
                StoredEvent.created_at.asc(),
                StoredEvent.id.asc(),
            )
        )
        events = result.scalars().all()
        flagged: dict[ChainKey, int] = {}
        is_valid, _failed_id, _error = self._verify_events_batch(events, {}, flagged)
        records = [event for event in events if not _is_unchained_outbox_row(event)]
        if not is_valid or not records:
            return AuditMarkOutcome.BROKEN

        head = (await self._read_heads(db, aggregate_type, [aggregate_id])).get(
            aggregate_id
        )
        if head is None:
            if flagged and not accept_missing:
                return AuditMarkOutcome.MISSING
            outcome = AuditMarkOutcome.MARKED
        elif self._head_problem(head, flagged.get(chain, 0)) is not None:
            return AuditMarkOutcome.SUSPECT
        elif head.last_sequence == records[-1].sequence_number:
            return AuditMarkOutcome.CURRENT
        else:
            outcome = AuditMarkOutcome.ADVANCED
        await self._store_heads(db, records[-1:])
        return outcome

    def _checkpoint_signature(
        self, created_at: str, chains: list[list[Any]], key: bytes | None = None
    ) -> str:
        data = json.dumps(
            {
                "purpose": "audit-chain-checkpoint",
                "version": 1,
                "created_at": created_at,
                "chains": chains,
            },
            sort_keys=True,
            separators=(",", ":"),
        ).encode()
        digest = hmac.new(key or self._primary_key, data, sha256).hexdigest()
        return f"{_CHECKPOINT_SIGNATURE_PREFIX}{digest}"

    def build_checkpoint(
        self, chains: Mapping[ChainKey, ChainLink], created_at: datetime
    ) -> str:
        """A signed document of each chain's newest record, to keep elsewhere."""
        entries: list[list[Any]] = [
            [*chain, *link] for chain, link in sorted(chains.items())
        ]
        moment = created_at.isoformat()
        return json.dumps(
            {
                "version": 1,
                "created_at": moment,
                "chains": entries,
                "signature": self._checkpoint_signature(moment, entries),
            },
            separators=(",", ":"),
        )

    def read_checkpoint(self, document: str) -> AuditCheckpoint:
        """Read a checkpoint; ``ValueError`` when it is not one of ours."""
        try:
            data = json.loads(document)
            version, moment = data["version"], data["created_at"]
            entries, signature = data["chains"], data["signature"]
            chains = {
                (str(kind), str(identity)): (int(sequence), str(record_hash))
                for kind, identity, sequence, record_hash in entries
            }
            authentic = any(
                hmac.compare_digest(
                    signature.encode(),
                    self._checkpoint_signature(moment, entries, key).encode(),
                )
                for key in self._signing_keys
            )
        except (AttributeError, KeyError, TypeError, ValueError) as error:
            raise ValueError("not an audit chain checkpoint") from error
        if version != 1 or not authentic:
            raise ValueError("the checkpoint signature does not verify")
        return AuditCheckpoint(created_at=moment, chains=chains)

    async def missing_from(
        self,
        db: AsyncDatabaseSession,
        checkpoint: AuditCheckpoint,
        *,
        batch_size: int = 500,
    ) -> list[ChainKey]:
        """The chains that no longer hold the record the checkpoint saw."""
        expected = sorted(checkpoint.chains.items())
        absent: list[ChainKey] = []
        for start in range(0, len(expected), batch_size):
            page = expected[start : start + batch_size]
            rows = await db.execute(
                select(
                    StoredEvent.aggregate_type,
                    StoredEvent.aggregate_id,
                    StoredEvent.sequence_number,
                    StoredEvent.hash,
                ).where(StoredEvent.hash.in_([link[1] for _, link in page]))
            )
            found = {
                (
                    (row.aggregate_type, row.aggregate_id),
                    (row.sequence_number, row.hash),
                )
                for row in rows.all()
            }
            absent.extend(chain for chain, link in page if (chain, link) not in found)
        return absent

    async def reconstruct_state(
        self,
        db: AsyncDatabaseSession,
        aggregate_type: str,
        aggregate_id: str | uuid.UUID,
        target_timestamp: datetime,
        verify_chain: bool = True,
    ) -> tuple[dict[str, Any] | None, int, bool]:
        """
        Reconstruct entity snapshot at target_timestamp by replaying stored domain events.

        Returns:
            (reconstructed_state, events_replayed_count, chain_integrity_valid)

        Integrity is false when verification is skipped or fails; false alone
        does not establish tampering. A head mark that disagrees with the chain
        fails it for every moment. An empty replay window is otherwise valid
        only when verification was requested.
        """
        if target_timestamp.tzinfo is None:
            target_timestamp = target_timestamp.replace(tzinfo=UTC)

        agg_id_str = str(aggregate_id)

        # 1. Fetch events up to target_timestamp
        stmt = (
            select(StoredEvent)
            .where(
                StoredEvent.aggregate_type == aggregate_type,
                StoredEvent.aggregate_id == agg_id_str,
                StoredEvent.created_at <= target_timestamp,
            )
            .order_by(
                StoredEvent.sequence_number.asc(),
                StoredEvent.created_at.asc(),
                StoredEvent.id.asc(),
            )
        )
        result = await db.execute(stmt)
        events = result.scalars().all()

        # 2. Verify chain integrity up to target_timestamp in-memory without
        # rescanning stored_events a second time, then the chain's head mark.
        is_valid = False
        if verify_chain:
            flagged: dict[ChainKey, int] = {}
            is_valid, _failed_id, _err_msg = self._verify_events_batch(
                events, {}, flagged
            )
            if is_valid:
                problems, _marked, _behind = await self._check_heads(
                    db, aggregate_type, agg_id_str, flagged, batch_size=1000
                )
                is_valid = not problems

        if not events:
            return None, 0, is_valid

        # Unchained rows are transactional outbox data, not authenticated domain
        # history. Exclude them from recovery even when the caller skips HMAC
        # verification; otherwise a same-aggregate outbox payload can poison the
        # reconstructed state while verify_chain_integrity reports success.
        events = [event for event in events if not _is_unchained_outbox_row(event)]
        if not events:
            return None, 0, is_valid

        # 3. State fold loop
        state: dict[str, Any] | None = None
        events_replayed = 0

        for event in events:
            events_replayed += 1
            etype = event.event_type.upper()

            if etype in (
                "SCHEDULE_CREATED",
                "SCHEDULECREATED",
                "GRADE_ASSIGNED",
                "GRADEASSIGNED",
                "USER_CREATED",
                "USERCREATED",
            ):
                state = copy.deepcopy(event.payload)
                state["id"] = event.aggregate_id
                state["_version"] = event.version
                if event.created_at:
                    state["_created_at"] = event.created_at.isoformat()

            elif etype in (
                "SCHEDULE_UPDATED",
                "SCHEDULEUPDATED",
                "GRADE_MODIFIED",
                "GRADEMODIFIED",
                "USER_UPDATED",
                "USERUPDATED",
            ):
                if state is None:
                    state = {}
                if "current_state" in event.payload and isinstance(
                    event.payload["current_state"], dict
                ):
                    state.update(event.payload["current_state"])
                elif "changes" in event.payload and isinstance(
                    event.payload["changes"], dict
                ):
                    for field, change in event.payload["changes"].items():
                        if isinstance(change, dict) and "new" in change:
                            state[field] = change["new"]
                        else:
                            state[field] = change
                else:
                    for k, v in event.payload.items():
                        if k not in ("old_score", "reason", "modified_by"):
                            state[k] = v
                    if "new_score" in event.payload:
                        state["score"] = event.payload["new_score"]
                state["_version"] = event.version
                if event.created_at:
                    state["_updated_at"] = event.created_at.isoformat()

            elif etype in (
                "SCHEDULE_DELETED",
                "SCHEDULEDELETED",
                "GRADE_DELETED",
                "GRADEDELETED",
                "USER_DELETED",
                "USERDELETED",
            ):
                state = {
                    "_deleted": True,
                    "_deleted_at": event.created_at.isoformat()
                    if event.created_at
                    else None,
                }
            else:
                if state is None:
                    state = copy.deepcopy(event.payload)
                else:
                    state.update(event.payload)
                state["_version"] = event.version
                if event.created_at:
                    state["_updated_at"] = event.created_at.isoformat()

        return state, events_replayed, is_valid


_secure_audit_service: SecureAuditService | None = None
_secure_audit_service_lock = threading.Lock()  # DCL


def get_secure_audit_service() -> SecureAuditService:
    """Get or create the global secure audit service instance."""
    global _secure_audit_service
    if _secure_audit_service is not None:  # Fast path — no lock after init
        return _secure_audit_service
    with _secure_audit_service_lock:  # Slow path — double-checked locking
        if _secure_audit_service is None:
            _secure_audit_service = SecureAuditService()
        return _secure_audit_service


__all__ = [
    "AuditChainReport",
    "AuditCheckpoint",
    "AuditHeadFault",
    "AuditHeadProblem",
    "AuditMarkOutcome",
    "AuditService",
    "SecureAuditService",
    "SecurityEvent",
    "audit_service",
    "get_secure_audit_service",
]
