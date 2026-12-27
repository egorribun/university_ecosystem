"""Focused edge-path coverage for the secure audit service."""

from __future__ import annotations

import json
import secrets
import sys
from collections import UserString
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest

import app.services.audit_service as audit_module
from app.models.domain_events import AuditChainHead
from app.services.audit_service import SecureAuditService, auditable


class _Result:
    def __init__(self, rows=(), first=None):
        self.rows = list(rows)
        self._first = first

    def scalars(self):
        return self

    def all(self):
        return self.rows

    def first(self):
        return self._first


def _answers(result: _Result, marks: _Result | None = None) -> AsyncMock:
    """A database that finds ``result`` for every query but the head marks'."""

    async def execute(statement, *_parameters):
        if statement.column_descriptions[0]["entity"] is AuditChainHead:
            return marks or _Result()
        return result

    return AsyncMock(side_effect=execute)


def _mark_of(service: SecureAuditService, event) -> _Result:
    """The head mark stored for ``event``, the newest record of its chain."""
    chain = (event.aggregate_type, event.aggregate_id)
    link = (event.sequence_number, event.hash)
    mark = SimpleNamespace(
        aggregate_type=chain[0],
        aggregate_id=chain[1],
        last_sequence=link[0],
        last_hash=link[1],
        signature=service._head_signature(chain, link),
        held=True,
        newest=link[0],
    )
    return _Result([mark])


def _event(
    event_type: str,
    payload: dict,
    *,
    created_at: datetime | None = None,
    event_id: str | None = None,
    sequence_number: int = 1,
) -> SimpleNamespace:
    return SimpleNamespace(
        id=event_id or str(uuid4()),
        aggregate_type="aggregate",
        aggregate_id="aggregate-1",
        event_type=event_type,
        payload=payload,
        version=1,
        sequence_number=sequence_number,
        created_at=created_at,
        prev_hash="0" * 64,
        hash="hash",
    )


class _EventWithChangingPrevHash:
    """Model a row-like value changing while the Python fallback rechecks it."""

    def __init__(self, event: SimpleNamespace, prev_hash_values: list[str]) -> None:
        self.__dict__.update(vars(event))
        self._prev_hash_values = prev_hash_values
        self._prev_hash_reads = 0

    @property
    def prev_hash(self) -> str:
        index = min(self._prev_hash_reads, len(self._prev_hash_values) - 1)
        self._prev_hash_reads += 1
        return self._prev_hash_values[index]


def _audit_log_stub(*, signature: str | None = None) -> SimpleNamespace:
    """Build the small DTO surface used by SecureAuditService's pure paths."""

    return SimpleNamespace(
        id=uuid4(),
        actor_user_id=None,
        subject_user_id=None,
        resource_type="user",
        resource_id="42",
        action="read",
        ip_address="127.0.0.1",
        created_at=datetime(2026, 1, 1, 12, 0, tzinfo=UTC),
        signature=signature,
    )


def _sign_event(
    service: SecureAuditService, event: SimpleNamespace, prev_hash: str
) -> None:
    event.prev_hash = prev_hash
    canonical = service.canonicalize_event_payload(
        event.aggregate_type,
        event.aggregate_id,
        event.event_type,
        event.payload,
        event.version,
    )
    event.hash = service.compute_event_hash(
        prev_hash, canonical, event.created_at.replace(tzinfo=UTC).isoformat()
    )


async def _record_v2_event(service: SecureAuditService):
    actor_id = uuid4()
    db = MagicMock()
    db.execute = AsyncMock(return_value=_Result(first=None))
    db.flush = AsyncMock()
    event = await service.record_domain_event(
        db,
        event_type="CUSTOM",
        aggregate_type="aggregate",
        aggregate_id="aggregate-1",
        payload={"value": 1},
        actor_id=actor_id,
        created_at=datetime(2026, 1, 1, 12, 0, tzinfo=UTC),
    )
    return db, event, actor_id


def test_audit_service_log_includes_reason_in_payload():
    service = audit_module.AuditService()
    target_logger = MagicMock()

    with patch.object(service, "_select_logger", return_value=target_logger):
        service.log("access.denied", reason="policy")

    target_logger.log.assert_called_once()
    payload = target_logger.log.call_args.args[1]
    assert '"reason": "policy"' in payload


def test_secure_audit_rejects_empty_explicit_key_list():
    with pytest.raises(ValueError, match="at least one signing key"):
        SecureAuditService(signing_keys=[])


def test_find_valid_key_returns_none_when_rust_matches_but_key_recheck_fails():
    service = SecureAuditService(signing_keys=[b"old", b"new"])
    log = _audit_log_stub()
    log.signature = service._compute_signature(log)
    rust = MagicMock()
    rust.verify_audit_signature.return_value = True

    with (
        patch.dict(sys.modules, {"rust_ext": rust}),
        patch.object(service, "_compute_signature", return_value="different"),
    ):
        assert service._find_valid_key(log) is None


@pytest.mark.parametrize("signature", ["v2:short", "v2:" + "g" * 64])
def test_find_valid_key_rejects_malformed_v2_digest(signature: str) -> None:
    service = SecureAuditService(signing_key=b"test-key")
    log = _audit_log_stub(signature=signature)

    assert service._find_valid_key(log) is None


def test_find_valid_key_rejects_unversioned_non_digest_signature() -> None:
    service = SecureAuditService(signing_key=b"test-key")
    log = _audit_log_stub(signature="not-a-digest")

    assert service._find_valid_key(log) is None


def test_find_valid_key_falls_back_to_python_when_rust_is_unavailable():
    service = SecureAuditService(signing_keys=[b"old", b"new"])
    log = SimpleNamespace(
        id=uuid4(),
        actor_user_id=None,
        subject_user_id=None,
        resource_type="user",
        resource_id="42",
        action="read",
        ip_address=None,
        created_at=datetime.now(UTC),
        signature=None,
    )
    log.signature = service._compute_signature(log, key=b"new")
    rust = MagicMock()
    rust.verify_audit_signature.side_effect = RuntimeError("ffi unavailable")

    with patch.dict(sys.modules, {"rust_ext": rust}):
        assert service._find_valid_key(log) == b"new"


@pytest.mark.asyncio
async def test_record_domain_event_normalizes_naive_time_and_invalid_uuid():
    service = SecureAuditService(signing_key=b"key")
    db = MagicMock()
    db.execute = AsyncMock(return_value=_Result(first=None))
    db.flush = AsyncMock()
    created_at = datetime(2026, 1, 1, 12, 0)

    event = await service.record_domain_event(
        db,
        event_type="CUSTOM",
        aggregate_type="aggregate",
        aggregate_id="not-a-uuid",
        payload={"value": 1},
        created_at=created_at,
    )

    assert event.aggregate_id_uuid is None
    assert event.created_at.tzinfo is UTC
    db.flush.assert_awaited_once()


@pytest.mark.asyncio
async def test_record_domain_event_accepts_non_string_aggregate_identifier():
    service = SecureAuditService(signing_key=b"key")
    db = MagicMock()
    db.execute = AsyncMock(return_value=_Result(first=None))
    db.flush = AsyncMock()

    event = await service.record_domain_event(
        db,
        event_type="CUSTOM",
        aggregate_type="aggregate",
        aggregate_id=123,
        payload={"value": 1},
    )

    assert event.aggregate_id == "123"
    assert event.aggregate_id_uuid is None


@pytest.mark.asyncio
async def test_record_domain_event_preserves_uuid_aggregate_identifier():
    service = SecureAuditService(signing_key=b"key")
    db = MagicMock()
    db.execute = AsyncMock(return_value=_Result(first=None))
    db.flush = AsyncMock()
    aggregate_id = uuid4()

    event = await service.record_domain_event(
        db,
        event_type="CUSTOM",
        aggregate_type="aggregate",
        aggregate_id=aggregate_id,
        payload={"value": 1},
    )

    assert event.aggregate_id_uuid == aggregate_id


@pytest.mark.asyncio
async def test_record_domain_event_signs_actor_and_signature_version_metadata():
    service = SecureAuditService(signing_key=b"key")
    db, event, actor_id = await _record_v2_event(service)
    signature_metadata = {
        "actor_id": str(actor_id),
        audit_module._DOMAIN_EVENT_SIGNATURE_VERSION_KEY: (
            audit_module._DOMAIN_EVENT_SIGNATURE_VERSION
        ),
        # The first record of a chain takes its head mark with it.
        "_audit_head_mark": 1,
    }
    canonical = service.canonicalize_event_payload(
        event.aggregate_type,
        event.aggregate_id,
        event.event_type,
        event.payload,
        event.version,
        metadata=signature_metadata,
    )

    assert event.metadata_ == signature_metadata
    assert event.hash == service.compute_event_hash(
        event.prev_hash, canonical, event.created_at.isoformat()
    )
    db.flush.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("tamper", ["actor_id", "remove_signature_marker"])
async def test_verify_chain_integrity_rejects_actor_metadata_tampering(tamper: str):
    service = SecureAuditService(signing_key=b"key")
    db, event, _actor_id = await _record_v2_event(service)
    if tamper == "actor_id":
        event.metadata_["actor_id"] = str(uuid4())
    else:
        event.metadata_.pop(audit_module._DOMAIN_EVENT_SIGNATURE_VERSION_KEY)
    db.execute = _answers(_Result([event]))

    with patch.dict(sys.modules, {"rust_ext": SimpleNamespace()}):
        is_valid, failed_id, error = await service.verify_chain_integrity(db)

    assert is_valid is False
    assert failed_id == str(event.id)
    assert error is not None


@pytest.mark.asyncio
async def test_verify_chain_integrity_passes_v2_metadata_to_mocked_rust_boundary():
    """Check the canonical payload passed to the Rust adapter mock, not native Rust."""
    service = SecureAuditService(signing_key=b"key")
    db, event, _actor_id = await _record_v2_event(service)
    db.execute = _answers(_Result([event]), _mark_of(service, event))
    rust = MagicMock()
    rust.verify_event_chain.return_value = (True, -1, None)

    with patch.dict(sys.modules, {"rust_ext": rust}):
        assert await service.verify_chain_integrity(db) == (True, None, None)

    chain_tuples = rust.verify_event_chain.call_args.args[2]
    canonical = json.loads(chain_tuples[0][2])
    assert canonical["metadata"] == event.metadata_


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "metadata",
    [
        {"_audit_signature_version": 1, "actor_id": "actor"},
        {"_audit_signature_version": 3, "actor_id": "actor"},
        {"_audit_signature_version": "2", "actor_id": "actor"},
        {"_audit_signature_version": True, "actor_id": "actor"},
        ["actor"],
        "actor",
    ],
)
@pytest.mark.parametrize("rust_available", [False, True])
async def test_verify_chain_integrity_rejects_invalid_signature_metadata(
    metadata: object, rust_available: bool
):
    service = SecureAuditService(signing_key=b"key")
    db, event, _actor_id = await _record_v2_event(service)
    event.metadata_ = metadata
    db.execute = _answers(_Result([event]))
    rust = MagicMock()
    rust.verify_event_chain.return_value = (True, -1, None)
    verifier = rust if rust_available else SimpleNamespace()

    with patch.dict(sys.modules, {"rust_ext": verifier}):
        is_valid, failed_id, error = await service.verify_chain_integrity(db)

    assert is_valid is False
    assert failed_id == str(event.id)
    assert "metadata" in str(error).lower()
    if rust_available:
        rust.verify_event_chain.assert_not_called()


@pytest.mark.asyncio
async def test_verify_chain_integrity_passes_historical_payload_to_mocked_rust_boundary():
    """Check legacy canonicalization at the mocked Rust adapter boundary."""
    service = SecureAuditService(signing_key=b"key")
    event = _event(
        "CUSTOM",
        {"value": 1},
        created_at=datetime(2026, 1, 1, 12, 0, tzinfo=UTC),
    )
    event.metadata_ = {"actor_id": str(uuid4())}
    _sign_event(service, event, "0" * 64)
    db = MagicMock()
    db.execute = _answers(_Result([event]))
    rust = MagicMock()
    rust.verify_event_chain.return_value = (True, -1, None)

    with patch.dict(sys.modules, {"rust_ext": rust}):
        assert await service.verify_chain_integrity(db) == (True, None, None)

    chain_tuples = rust.verify_event_chain.call_args.args[2]
    assert "metadata" not in json.loads(chain_tuples[0][2])


@pytest.mark.asyncio
async def test_v2_event_accepts_secondary_rotation_key_and_rejects_other_keys():
    old_key = secrets.token_bytes(32)
    new_key = secrets.token_bytes(32)
    unknown_key = secrets.token_bytes(32)
    signer = SecureAuditService(signing_key=old_key)
    db, event, _actor_id = await _record_v2_event(signer)
    db.execute = _answers(_Result([event]), _mark_of(signer, event))

    primary_only = SecureAuditService(signing_key=new_key)
    rotating = SecureAuditService(signing_keys=[new_key, old_key])
    unknown = SecureAuditService(signing_key=unknown_key)
    with patch.dict(sys.modules, {"rust_ext": SimpleNamespace()}):
        primary_only_result = await primary_only.verify_chain_integrity(db)
        rotating_result = await rotating.verify_chain_integrity(db)
        unknown_result = await unknown.verify_chain_integrity(db)

    assert primary_only_result[0] is False
    assert rotating_result == (True, None, None)
    assert unknown_result[0] is False


@pytest.mark.asyncio
async def test_legacy_unmarked_signature_keeps_payload_only_coverage():
    """Legacy rows stay verifiable, but actor metadata is not authenticated."""
    service = SecureAuditService(signing_key=b"key")
    event = _event(
        "CUSTOM",
        {"value": 1},
        created_at=datetime(2026, 1, 1, 12, 0, tzinfo=UTC),
    )
    event.metadata_ = {"actor_id": str(uuid4())}
    _sign_event(service, event, "0" * 64)
    event.metadata_["actor_id"] = str(uuid4())
    db = MagicMock()
    db.execute = _answers(_Result([event]))

    with patch.dict(sys.modules, {"rust_ext": SimpleNamespace()}):
        assert await service.verify_chain_integrity(db) == (True, None, None)


@pytest.mark.asyncio
@pytest.mark.parametrize("dialect", ["sqlite", "postgresql"])
async def test_create_log_has_signed_identity_before_its_only_flush(dialect):
    service = SecureAuditService(signing_key=secrets.token_bytes(32))
    db = MagicMock()
    db.get_bind.return_value.dialect.name = dialect
    rows = []
    db.add_all.side_effect = rows.extend

    async def flush():
        assert len(rows) == 1
        assert rows[0].id.version == 7
        assert rows[0].created_at is not None
        assert service.verify_integrity(rows[0]) is True

    db.flush = AsyncMock(side_effect=flush)
    result = await service.create_log(db, resource_type="user", action="read")

    assert result.id == rows[0].id
    assert result.signature == rows[0].signature
    assert service.verify_integrity(result) is True
    db.flush.assert_awaited_once()
    db.execute.assert_not_called()
    db.commit.assert_not_called()


@pytest.mark.parametrize("explicit_none", [False, True])
def test_audit_preparation_supplies_only_missing_or_none_id(explicit_none):
    service = SecureAuditService(signing_key=secrets.token_bytes(32))
    entry = {"resource_type": "user", "action": "read"}
    if explicit_none:
        entry["id"] = None
    original = dict(entry)
    generated = uuid4()

    with patch.object(
        audit_module, "generate_uuid7", return_value=generated
    ) as generate:
        row = service._prepare_signed_log(entry, sqlite=False)

    generate.assert_called_once_with()
    assert row.id == generated
    assert entry == original
    assert service.verify_integrity(row) is True


@pytest.mark.parametrize("representation", ["uuid", "uppercase", "compact"])
def test_audit_preparation_preserves_supplied_id_without_generation(representation):
    service = SecureAuditService(signing_key=secrets.token_bytes(32))
    identity = uuid4()
    supplied = {
        "uuid": identity,
        "uppercase": str(identity).upper(),
        "compact": identity.hex,
    }[representation]
    entry = {"id": supplied, "resource_type": "user", "action": "read"}
    original = dict(entry)

    with patch.object(audit_module, "generate_uuid7") as generate:
        row = service._prepare_signed_log(entry, sqlite=False)

    generate.assert_not_called()
    assert row.id == identity
    assert entry == original
    assert service.verify_integrity(row) is True


@pytest.mark.asyncio
async def test_audit_empty_id_is_rejected_without_generation_or_database_mutation():
    service = SecureAuditService(signing_key=secrets.token_bytes(32))
    db = MagicMock()
    db.get_bind.return_value.dialect.name = "postgresql"
    db.flush = AsyncMock()
    entry = {"id": "", "resource_type": "user", "action": "read"}
    original = dict(entry)

    with patch.object(audit_module, "generate_uuid7") as generate:
        with pytest.raises(ValueError):
            await service.create_logs(db, entries=[entry])

    generate.assert_not_called()
    assert entry == original
    db.add_all.assert_not_called()
    db.flush.assert_not_awaited()
    db.execute.assert_not_called()
    db.commit.assert_not_called()
    db.rollback.assert_not_called()


@pytest.mark.asyncio
async def test_create_log_propagates_insert_failure_without_a_signed_dto():
    from sqlalchemy.exc import IntegrityError

    service = SecureAuditService(signing_key=secrets.token_bytes(32))
    db = MagicMock()
    failure = IntegrityError("audit insert rejected", {}, RuntimeError("constraint"))
    db.flush = AsyncMock(side_effect=failure)

    with pytest.raises(IntegrityError) as raised:
        await service.create_log(db, resource_type="user", action="read")

    assert raised.value is failure
    db.flush.assert_awaited_once()
    db.execute.assert_not_called()
    db.commit.assert_not_called()
    db.rollback.assert_not_called()


@pytest.mark.asyncio
async def test_create_logs_freezes_caller_context_before_flushing():
    service = SecureAuditService(signing_key=secrets.token_bytes(32))
    db = MagicMock()
    db.get_bind.return_value.dialect.name = "postgresql"
    context = {"nested": {"value": "original"}}
    rows = []
    db.add_all.side_effect = rows.extend

    async def flush():
        context["nested"]["value"] = "changed during flush"
        assert rows[0].context == {"nested": {"value": "original"}}
        assert service.verify_integrity(rows[0]) is True

    db.flush = AsyncMock(side_effect=flush)
    result = await service.create_logs(
        db,
        entries=[{"resource_type": "user", "action": "read", "context": context}],
    )

    assert result[0].context == {"nested": {"value": "original"}}
    assert service.verify_integrity(result[0]) is True
    db.flush.assert_awaited_once()


@pytest.mark.asyncio
async def test_create_logs_rejects_unserializable_batch_before_adding_rows():
    service = SecureAuditService(signing_key=secrets.token_bytes(32))
    db = MagicMock()
    db.flush = AsyncMock()

    with pytest.raises(TypeError, match="not JSON serializable"):
        await service.create_logs(
            db,
            entries=[
                {"resource_type": "user", "action": "read"},
                {
                    "resource_type": "user",
                    "action": "read",
                    "context": {"bad": object()},
                },
            ],
        )

    db.add_all.assert_not_called()
    db.flush.assert_not_awaited()
    db.commit.assert_not_called()


@pytest.mark.asyncio
async def test_create_logs_empty_batch_is_a_noop():
    service = SecureAuditService(signing_key=b"key")
    db = MagicMock()
    db.flush = AsyncMock()
    db.execute = AsyncMock()

    assert await service.create_logs(db, entries=[]) == []

    db.add_all.assert_not_called()
    db.flush.assert_not_awaited()
    db.execute.assert_not_awaited()


@pytest.mark.asyncio
async def test_verify_chain_integrity_accepts_empty_result():
    service = SecureAuditService(signing_key=b"key")
    db = MagicMock()
    db.execute = _answers(_Result())

    assert await service.verify_chain_integrity(db) == (True, None, None)


@pytest.mark.asyncio
async def test_verify_chain_integrity_accepts_only_unchained_outbox_rows():
    service = SecureAuditService(signing_key=b"key")
    db = MagicMock()
    unchained = _event("OUTBOX", {"kind": "notice"}, sequence_number=1)
    unchained.sequence_number = None
    unchained.prev_hash = None
    unchained.hash = None
    unchained.metadata_ = {"source": "outbox"}
    db.execute = _answers(_Result([unchained]))

    assert await service.verify_chain_integrity(db) == (True, None, None)

    # The records, then the head marks.
    assert db.execute.await_count == 2


@pytest.mark.asyncio
async def test_verify_chain_integrity_uses_rust_success_path():
    service = SecureAuditService(signing_key=b"key")
    db = MagicMock()
    event = _event("CUSTOM", {"value": 1}, created_at=datetime.now(UTC))
    db.execute = _answers(_Result([event]))
    rust = MagicMock()
    rust.verify_event_chain.return_value = (True, -1, None)

    with patch.dict(sys.modules, {"rust_ext": rust}):
        assert await service.verify_chain_integrity(
            db, aggregate_type="aggregate", aggregate_id=uuid4()
        ) == (True, None, None)

    rust.verify_event_chain.assert_called_once()


@pytest.mark.asyncio
async def test_verify_chain_integrity_normalizes_naive_rust_event_time():
    service = SecureAuditService(signing_key=b"key")
    db = MagicMock()
    event = _event("CUSTOM", {"value": 1}, created_at=datetime(2026, 1, 1, 12, 0))
    db.execute = _answers(_Result([event]))
    rust = MagicMock()
    rust.verify_event_chain.return_value = (True, -1, None)

    with patch.dict(sys.modules, {"rust_ext": rust}):
        assert await service.verify_chain_integrity(db) == (True, None, None)


@pytest.mark.asyncio
async def test_verify_chain_integrity_reports_rust_failure():
    service = SecureAuditService(signing_key=b"key")
    db = MagicMock()
    event = _event("CUSTOM", {"value": 1}, created_at=datetime.now(UTC))
    db.execute = _answers(_Result([event]))
    rust = MagicMock()
    rust.verify_event_chain.return_value = (False, 0, "invalid chain")

    with patch.dict(sys.modules, {"rust_ext": rust}):
        assert await service.verify_chain_integrity(db) == (
            False,
            event.id,
            "invalid chain",
        )


@pytest.mark.asyncio
async def test_verify_chain_integrity_falls_back_when_rust_raises():
    service = SecureAuditService(signing_key=b"key")
    db = MagicMock()
    event = _event("CUSTOM", {"value": 1}, created_at=datetime.now(UTC))
    event.hash = service.compute_event_hash(
        event.prev_hash,
        service.canonicalize_event_payload(
            event.aggregate_type,
            event.aggregate_id,
            event.event_type,
            event.payload,
            event.version,
        ),
        event.created_at.isoformat(),
    )
    db.execute = _answers(_Result([event]))
    rust = MagicMock()
    rust.verify_event_chain.side_effect = RuntimeError("ffi unavailable")

    with patch.dict(sys.modules, {"rust_ext": rust}):
        assert await service.verify_chain_integrity(db) == (True, None, None)


@pytest.mark.asyncio
async def test_verify_chain_integrity_python_fallback_accepts_rotated_key_and_groups_events():
    service = SecureAuditService(signing_keys=[b"old", b"key"])
    db = MagicMock()
    first = _event("CUSTOM", {"value": 1}, created_at=datetime.now(UTC))
    second = _event(
        "CUSTOM", {"value": 2}, created_at=datetime.now(UTC), sequence_number=2
    )
    _sign_event(service, first, "0" * 64)
    _sign_event(service, second, first.hash)
    rust = SimpleNamespace()
    db.execute = _answers(_Result([first, second]))

    with patch.dict(sys.modules, {"rust_ext": rust}):
        assert await service.verify_chain_integrity(db) == (True, None, None)


@pytest.mark.asyncio
async def test_verify_chain_integrity_python_fallback_normalizes_naive_event_time():
    service = SecureAuditService(signing_key=b"key")
    db = MagicMock()
    event = _event("CUSTOM", {"value": 1}, created_at=datetime(2026, 1, 1, 12, 0))
    _sign_event(service, event, "0" * 64)
    db.execute = _answers(_Result([event]))

    with patch.dict(sys.modules, {"rust_ext": SimpleNamespace()}):
        assert await service.verify_chain_integrity(db) == (True, None, None)


@pytest.mark.asyncio
async def test_verify_chain_integrity_reports_link_discontinuity():
    service = SecureAuditService(signing_key=b"key")
    db = MagicMock()
    first = _event("CUSTOM", {"value": 1}, created_at=datetime.now(UTC))
    second = _event(
        "CUSTOM", {"value": 2}, created_at=datetime.now(UTC), sequence_number=2
    )
    _sign_event(service, first, "0" * 64)
    second.prev_hash = "broken"
    db.execute = _answers(_Result([first, second]))

    with patch.dict(sys.modules, {"rust_ext": SimpleNamespace()}):
        valid, failed_id, error = await service.verify_chain_integrity(db)

    assert valid is False
    assert failed_id == second.id
    assert "Chain discontinuity" in str(error)


@pytest.mark.asyncio
async def test_verify_chain_integrity_fallback_rechecks_link_discontinuity():
    service = SecureAuditService(signing_key=b"key")
    db = MagicMock()
    first = _event("CUSTOM", {"value": 1}, created_at=datetime.now(UTC))
    _sign_event(service, first, "0" * 64)
    second = _event(
        "CUSTOM", {"value": 2}, created_at=datetime.now(UTC), sequence_number=2
    )
    second.hash = "nonempty-unverified-hash"
    changing_second = _EventWithChangingPrevHash(second, [first.hash, "broken"])
    db.execute = _answers(_Result([first, changing_second]))

    with patch.dict(sys.modules, {"rust_ext": SimpleNamespace()}):
        valid, failed_id, error = await service.verify_chain_integrity(db)

    assert valid is False
    assert failed_id == second.id
    assert "Chain discontinuity at index 1" in str(error)


@pytest.mark.asyncio
async def test_verify_chain_integrity_fallback_rejects_non_string_prev_hash():
    service = SecureAuditService(signing_key=b"key")
    db = MagicMock()
    first = _event("CUSTOM", {"value": 1}, created_at=datetime.now(UTC))
    _sign_event(service, first, "0" * 64)
    second = _event(
        "CUSTOM", {"value": 2}, created_at=datetime.now(UTC), sequence_number=2
    )
    second.prev_hash = UserString(first.hash)
    second.hash = "nonempty-unverified-hash"
    db.execute = _answers(_Result([first, second]))

    with patch.dict(sys.modules, {"rust_ext": SimpleNamespace()}):
        valid, failed_id, error = await service.verify_chain_integrity(db)

    assert valid is False
    assert failed_id == second.id
    assert "Invalid previous hash at index 1" in str(error)


@pytest.mark.asyncio
async def test_verify_chain_integrity_reports_payload_tampering():
    service = SecureAuditService(signing_key=b"key")
    db = MagicMock()
    event = _event("CUSTOM", {"value": 1}, created_at=datetime.now(UTC))
    event.hash = "tampered"
    db.execute = _answers(_Result([event]))

    with patch.dict(sys.modules, {"rust_ext": SimpleNamespace()}):
        valid, failed_id, error = await service.verify_chain_integrity(db)

    assert valid is False
    assert failed_id == event.id
    assert "tampering" in str(error)


@pytest.mark.asyncio
async def test_reconstruct_state_covers_verified_creation_updates_and_deletion():
    service = SecureAuditService(signing_key=b"key")
    db = MagicMock()
    created_at = datetime(2026, 1, 1, 12, 0, tzinfo=UTC)
    events = [
        _event("SCHEDULE_CREATED", {"room": "A-101"}, created_at=created_at),
        _event(
            "SCHEDULE_UPDATED",
            {"current_state": {"room": "B-202"}},
            created_at=created_at,
        ),
        _event(
            "SCHEDULE_UPDATED",
            {"changes": {"teacher": {"old": "A", "new": "B"}}},
            created_at=created_at,
        ),
        _event("SCHEDULE_DELETED", {}, created_at=None),
    ]
    db.execute = AsyncMock(return_value=_Result(events))

    with patch.object(
        service,
        "verify_chain_integrity",
        new=AsyncMock(return_value=(False, events[1].id, "invalid")),
    ):
        state, count, valid = await service.reconstruct_state(
            db,
            aggregate_type="aggregate",
            aggregate_id="aggregate-1",
            target_timestamp=created_at,
            verify_chain=True,
        )

    assert state == {"_deleted": True, "_deleted_at": None}
    assert count == 4
    assert valid is False


@pytest.mark.asyncio
@pytest.mark.parametrize("verify_chain, expected_valid", [(True, True), (False, False)])
async def test_reconstruct_state_handles_naive_target_and_empty_events(
    verify_chain, expected_valid
):
    service = SecureAuditService(signing_key=b"key")
    db = MagicMock()
    db.execute = _answers(_Result())

    result = await service.reconstruct_state(
        db,
        aggregate_type="aggregate",
        aggregate_id="aggregate-1",
        target_timestamp=datetime(2026, 1, 1, 12, 0),
        verify_chain=verify_chain,
    )

    assert result == (None, 0, expected_valid)


@pytest.mark.asyncio
async def test_reconstruct_state_handles_update_without_existing_state():
    service = SecureAuditService(signing_key=b"key")
    db = MagicMock()
    event = _event("SCHEDULE_UPDATED", {"changes": {"room": "B-202"}})
    db.execute = _answers(_Result([event]))

    state, count, valid = await service.reconstruct_state(
        db,
        aggregate_type="aggregate",
        aggregate_id="aggregate-1",
        target_timestamp=datetime.now(UTC),
        verify_chain=False,
    )

    assert state == {"room": "B-202", "_version": 1}
    assert count == 1
    assert valid is False


@pytest.mark.asyncio
async def test_reconstruct_state_handles_score_update_without_new_score():
    service = SecureAuditService(signing_key=b"key")
    db = MagicMock()
    event = _event(
        "GRADE_MODIFIED",
        {"old_score": 90, "reason": "manual review", "comment": "kept"},
        created_at=datetime.now(UTC),
    )
    db.execute = _answers(_Result([event]))

    state, _, valid = await service.reconstruct_state(
        db,
        aggregate_type="aggregate",
        aggregate_id="aggregate-1",
        target_timestamp=datetime.now(UTC),
        verify_chain=False,
    )

    assert valid is False
    assert state == {
        "comment": "kept",
        "_version": 1,
        "_updated_at": event.created_at.isoformat(),
    }


@pytest.mark.asyncio
async def test_reconstruct_state_applies_new_score_update():
    service = SecureAuditService(signing_key=b"key")
    db = MagicMock()
    event = _event(
        "GRADE_MODIFIED",
        {"old_score": 90, "new_score": 95},
        created_at=datetime.now(UTC),
    )
    db.execute = _answers(_Result([event]))

    state, _, valid = await service.reconstruct_state(
        db,
        aggregate_type="aggregate",
        aggregate_id="aggregate-1",
        target_timestamp=datetime.now(UTC),
        verify_chain=False,
    )

    assert valid is False
    assert state is not None
    assert state["score"] == 95


@pytest.mark.asyncio
async def test_reconstruct_state_covers_creation_and_generic_event_folds():
    service = SecureAuditService(signing_key=b"key")
    db = MagicMock()
    creation = _event("SCHEDULE_CREATED", {"room": "A-101"})
    generic_first = _event("CUSTOM", {"a": 1}, created_at=datetime.now(UTC))
    generic_second = _event("CUSTOM", {"b": 2})
    db.execute = _answers(_Result([creation, generic_first, generic_second]))

    state, count, valid = await service.reconstruct_state(
        db,
        aggregate_type="aggregate",
        aggregate_id="aggregate-1",
        target_timestamp=datetime.now(UTC),
        verify_chain=False,
    )

    assert valid is False
    assert state is not None
    assert state["a"] == 1
    assert state["b"] == 2
    assert count == 3


@pytest.mark.asyncio
async def test_reconstruct_state_starts_with_generic_event():
    service = SecureAuditService(signing_key=b"key")
    db = MagicMock()
    event = _event("CUSTOM", {"first": True}, created_at=datetime.now(UTC))
    db.execute = _answers(_Result([event]))

    state, count, valid = await service.reconstruct_state(
        db,
        aggregate_type="aggregate",
        aggregate_id="aggregate-1",
        target_timestamp=datetime.now(UTC),
        verify_chain=False,
    )

    assert valid is False
    assert state is not None
    assert state["first"] is True
    assert count == 1


@pytest.mark.asyncio
async def test_reconstruct_state_creation_without_timestamp():
    service = SecureAuditService(signing_key=b"key")
    db = MagicMock()
    db.execute = _answers(_Result([_event("SCHEDULE_CREATED", {"room": "A-101"})]))

    state, _, valid = await service.reconstruct_state(
        db,
        aggregate_type="aggregate",
        aggregate_id="aggregate-1",
        target_timestamp=datetime.now(UTC),
        verify_chain=False,
    )

    assert valid is False
    assert state is not None
    assert "_created_at" not in state


@pytest.mark.asyncio
async def test_auditable_allows_missing_optional_user_id():
    auditor = MagicMock()

    class Service:
        audit = auditor

        @auditable("event", user_id_param="actor")
        async def run(self, actor=None, request=None):
            return "ok"

    assert await Service().run(request=MagicMock()) == "ok"
    auditor.log.assert_called_once()
    assert auditor.log.call_args.kwargs["user_id"] is None


def test_secure_audit_service_uses_double_checked_singleton():
    original = audit_module._secure_audit_service
    instance = object()
    try:
        with patch.object(audit_module, "SecureAuditService", return_value=instance):
            audit_module._secure_audit_service = None
            assert audit_module.get_secure_audit_service() is instance
            assert audit_module.get_secure_audit_service() is instance
    finally:
        audit_module._secure_audit_service = original


def test_secure_audit_service_handles_race_inside_lock():
    original = audit_module._secure_audit_service
    instance = object()

    class RaceLock:
        def __enter__(self):
            audit_module._secure_audit_service = instance
            return self

        def __exit__(self, *_args):
            return False

    try:
        audit_module._secure_audit_service = None
        with patch.object(audit_module, "_secure_audit_service_lock", RaceLock()):
            assert audit_module.get_secure_audit_service() is instance
    finally:
        audit_module._secure_audit_service = original


def test_verify_integrity_accepts_rotated_legacy_signature_on_rust_fast_path() -> None:
    service = SecureAuditService(signing_keys=[b"old", b"new"])
    log = _audit_log_stub()
    log.signature = service._compute_legacy_signature(log, key=b"new")
    rust = MagicMock()
    rust.verify_audit_signature.return_value = True

    with patch.dict(sys.modules, {"rust_ext": rust}):
        assert service.verify_integrity(log) is True

    rust.verify_audit_signature.assert_called_once()


def test_secure_audit_verify_integrity_accepts_legacy_signature_in_python_fallback() -> (
    None
):
    service = SecureAuditService(signing_keys=[b"old", b"new"])
    log = _audit_log_stub()
    log.signature = service._compute_legacy_signature(log, key=b"new")
    rust = MagicMock()
    rust.verify_audit_signature.side_effect = RuntimeError("ffi unavailable")

    with patch.dict(sys.modules, {"rust_ext": rust}):
        assert service.verify_integrity(log) is True

    assert service.signature_covers_metadata(log) is False
    rust.verify_audit_signature.assert_called_once()


@pytest.mark.asyncio
async def test_reconstruct_state_never_replays_unchained_outbox_payload():
    service = SecureAuditService(signing_key=b"key")
    db = MagicMock()
    outbox_row = _event(
        "OUTBOX",
        {"kind": "notification", "sensitive_state": "must not become history"},
        sequence_number=1,
    )
    outbox_row.sequence_number = None
    outbox_row.prev_hash = None
    outbox_row.hash = None
    outbox_row.metadata_ = {"source": "transactional-outbox"}
    db.execute = _answers(_Result([outbox_row]))

    result = await service.reconstruct_state(
        db,
        aggregate_type="aggregate",
        aggregate_id="aggregate-1",
        target_timestamp=datetime.now(UTC),
        verify_chain=False,
    )

    assert result == (None, 0, False)
    db.execute.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("isolation", "allowed"),
    [
        ("read committed", True),
        ("read uncommitted", True),
        ("repeatable read", False),
        ("serializable", False),
    ],
)
async def test_record_domain_event_checks_isolation_before_locking_the_aggregate(
    isolation: str, allowed: bool
) -> None:
    """Check emitted SQL and stable identity; real PostgreSQL proves locking."""
    service = SecureAuditService(signing_key=secrets.token_hex(32).encode("ascii"))
    db = MagicMock()
    db.get_bind.return_value.dialect.name = "postgresql"
    db.scalar = AsyncMock(return_value=isolation)
    db.execute = AsyncMock(return_value=_Result(first=None))
    db.flush = AsyncMock()
    event_arguments = {
        "event_type": "CUSTOM",
        "aggregate_type": "grade",
        "aggregate_id": "aud340-unit",
        "payload": {"value": 1},
    }

    if allowed:
        event = await service.record_domain_event(db, **event_arguments)
        assert event.sequence_number == 1
        assert event.prev_hash == "0" * 64
    else:
        with pytest.raises(
            ValueError, match=r"^Domain event writes require READ COMMITTED semantics$"
        ):
            await service.record_domain_event(db, **event_arguments)
        db.add.assert_not_called()
        db.flush.assert_not_awaited()

    assert db.scalar.await_count == 1
    isolation_statement = db.scalar.await_args.args[0]
    assert str(isolation_statement).startswith("SELECT pg_catalog.current_setting(")
    assert list(isolation_statement.compile().params.values()) == [
        "transaction_isolation"
    ]
    statements = [call.args[0] for call in db.execute.await_args_list]
    if not allowed:
        assert statements == []
        return

    # The lock, the newest record, the head mark and, there being none, its write.
    assert len(statements) == 4
    lock_statement, head_statement, mark_query, mark_write = statements
    assert mark_query.column_descriptions[0]["entity"] is AuditChainHead
    assert mark_write.table is AuditChainHead.__table__
    assert str(lock_statement).startswith("SELECT pg_catalog.pg_advisory_xact_lock(")
    # Fixed SHA-256 vector for the namespaced JSON tuple, not Python's hash().
    assert list(lock_statement.compile().params.values()) == [4157649041181095682]
    head_parameters = head_statement.compile().params
    assert head_parameters["aggregate_type_1"] == "grade"
    assert head_parameters["aggregate_id_1"] == "aud340-unit"


@pytest.mark.asyncio
@pytest.mark.parametrize("dialect", ["sqlite", "postgresql"])
@pytest.mark.parametrize("representation", ["uppercase", "compact", "object"])
async def test_create_logs_canonicalizes_uuid_fields_before_flush(
    dialect, representation
):
    service = SecureAuditService(signing_key=secrets.token_bytes(32))
    db = MagicMock()
    db.get_bind.return_value.dialect.name = dialect
    identifiers = {
        field: uuid4() for field in ("id", "actor_user_id", "subject_user_id")
    }
    entry = {"resource_type": "profile", "action": "read"}
    for field, value in identifiers.items():
        entry[field] = (
            str(value).upper()
            if representation == "uppercase"
            else value.hex
            if representation == "compact"
            else value
        )
    rows = []
    db.add_all.side_effect = rows.extend

    async def flush():
        for field, value in identifiers.items():
            assert getattr(rows[0], field) == value
            if representation == "object":
                assert getattr(rows[0], field) is value
        assert service.verify_integrity(rows[0]) is True

    db.flush = AsyncMock(side_effect=flush)
    written = await service.create_logs(db, entries=[entry])
    assert written[0].id == identifiers["id"]
    assert written[0].signature == rows[0].signature
    assert service.verify_integrity(written[0]) is True
    db.flush.assert_awaited_once()
    db.execute.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("field", ["id", "actor_user_id", "subject_user_id"])
@pytest.mark.parametrize("invalid", ["invalid-uuid", ""])
async def test_create_logs_rejects_invalid_uuid_before_adding_any_rows(field, invalid):
    service = SecureAuditService(signing_key=secrets.token_bytes(32))
    db = MagicMock()
    db.flush = AsyncMock()
    with pytest.raises(ValueError):
        await service.create_logs(
            db,
            entries=[
                {"resource_type": "profile", "action": "read"},
                {"resource_type": "profile", "action": "read", field: invalid},
            ],
        )
    db.add_all.assert_not_called()
    db.flush.assert_not_awaited()
    db.commit.assert_not_called()


@pytest.mark.parametrize(
    ("event_name", "expected_logger"),
    [
        ("auth.login", "app.auth"),
        ("password.change", "app.users.audit"),
        ("users.delete", "app.users.audit"),
        ("mfa.verify", "app.mfa"),
        ("admin.role", "app.admin"),
        ("access.denied", "app.access"),
        ("auth", "app.audit"),
        ("AUTH.login", "app.audit"),
        ("x.auth.login", "app.audit"),
        ("other.event", "app.audit"),
    ],
)
def test_audit_service_log_routes_all_prefixes_and_fallbacks(
    event_name: str, expected_logger: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    requested: list[str] = []
    monkeypatch.setattr(
        audit_module,
        "get_stdlib_logger",
        lambda name: requested.append(name) or MagicMock(),
    )

    audit_module.AuditService().log(event_name)

    assert requested[-1] == expected_logger


def test_chain_lock_id_is_deterministic_signed_and_delimiter_safe() -> None:
    # The literal ids are a contract: old and new replicas must take the same
    # advisory lock during a rolling deployment.
    assert (
        SecureAuditService._chain_lock_id("grade", "aud340-unit") == 4157649041181095682
    )
    assert SecureAuditService._chain_lock_id("grade", "item-1") == -716160915287714064
    assert SecureAuditService._chain_lock_id("a,b", "c") != (
        SecureAuditService._chain_lock_id("a", "b,c")
    )


def test_event_signature_metadata_validates_shape_and_version() -> None:
    assert SecureAuditService._event_signature_metadata(None) is None
    assert SecureAuditService._event_signature_metadata({"actor_id": "a"}) is None
    valid = {"_audit_signature_version": 2, "actor_id": "a"}
    assert SecureAuditService._event_signature_metadata(valid) == valid

    for bad_metadata in (["actor"], "actor", 42):
        with pytest.raises(ValueError) as exc:
            SecureAuditService._event_signature_metadata(bad_metadata)
        assert str(exc.value) == "event signature metadata must be an object"

    for bad_version in (1, 3, "2", True, None):
        with pytest.raises(ValueError) as exc:
            SecureAuditService._event_signature_metadata(
                {"_audit_signature_version": bad_version}
            )
        assert str(exc.value) == "unsupported event signature version"


@pytest.mark.parametrize(
    "signature",
    [
        "v2:" + "a" * 63,
        "v2:" + "a" * 65,
        "v2:" + "g" * 64,
        "v2:" + "A" * 64,
    ],
)
def test_find_valid_signature_rejects_malformed_v2_digests_before_rust_ffi(
    signature: str,
) -> None:
    service = SecureAuditService(signing_key=b"test-key")
    log = _audit_log_stub(signature=signature)
    rust = MagicMock()

    with patch.dict(sys.modules, {"rust_ext": rust}):
        assert service._find_valid_signature(log) == (None, None)

    rust.verify_audit_signature.assert_not_called()


def test_verify_events_batch_reports_exact_root_discontinuity_and_sequence_errors() -> (
    None
):
    service = SecureAuditService(signing_key=b"key")
    created_at = datetime(2026, 1, 1, 12, 0, tzinfo=UTC)

    bad_root = _event("CUSTOM", {"value": 1}, created_at=created_at, sequence_number=1)
    bad_root.prev_hash = "f" * 64
    bad_root.hash = "h1"
    with patch.dict(sys.modules, {"rust_ext": SimpleNamespace()}):
        assert service._verify_events_batch([bad_root], {}) == (
            False,
            str(bad_root.id),
            "Invalid chain root: first event must reference the zero hash",
        )

    first = _event("CUSTOM", {"value": 1}, created_at=created_at, sequence_number=1)
    _sign_event(service, first, "0" * 64)
    discontinuous = _event(
        "CUSTOM", {"value": 2}, created_at=created_at, sequence_number=2
    )
    discontinuous.prev_hash = "broken"
    discontinuous.hash = "h2"
    with patch.dict(sys.modules, {"rust_ext": SimpleNamespace()}):
        assert service._verify_events_batch([first, discontinuous], {}) == (
            False,
            str(discontinuous.id),
            f"Chain discontinuity at index 1: expected prev_hash {first.hash}, got broken",
        )

    bad_seq = _event("CUSTOM", {"value": 1}, created_at=created_at, sequence_number=3)
    bad_seq.hash = "h1"
    with patch.dict(sys.modules, {"rust_ext": SimpleNamespace()}):
        assert service._verify_events_batch([bad_seq], {}) == (
            False,
            str(bad_seq.id),
            "Invalid chain sequence at index 0: expected 1",
        )

    empty_hash = _event(
        "CUSTOM", {"value": 1}, created_at=created_at, sequence_number=1
    )
    empty_hash.hash = ""
    with patch.dict(sys.modules, {"rust_ext": SimpleNamespace()}):
        assert service._verify_events_batch([empty_hash], {}) == (
            False,
            str(empty_hash.id),
            "Invalid chain hash at index 0",
        )

    rust = MagicMock()
    rust.verify_event_chain.return_value = (False, -1, "rust error")
    with patch.dict(sys.modules, {"rust_ext": rust}):
        assert service._verify_events_batch([first], {}) == (
            False,
            None,
            "rust error",
        )

    second = _event("CUSTOM", {"value": 2}, created_at=created_at, sequence_number=2)
    _sign_event(service, second, first.hash)
    agg_state: dict[tuple[str, str], tuple[int, str]] = {}
    with patch.dict(sys.modules, {"rust_ext": SimpleNamespace()}):
        assert service._verify_events_batch([first], agg_state) == (True, None, None)
        assert agg_state == {("aggregate", "aggregate-1"): (2, first.hash)}
        assert service._verify_events_batch([second], agg_state) == (True, None, None)
        assert agg_state == {("aggregate", "aggregate-1"): (3, second.hash)}
