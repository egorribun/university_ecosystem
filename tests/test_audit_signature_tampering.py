"""A forged or changed audit record is refused on every verification path.

Keys are generated for each run. The cases that take the ``verifier`` fixture run
once with the native extension and once with the Python fallback that is used
when the extension is missing. The native single-record cases also ask the native
verifier directly, so a native verifier that accepts everything fails them. The
final-refusal test uses a stand-in that always refuses.
"""

from __future__ import annotations

import secrets
import sys
import uuid
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest
import rust_ext

from app.models.logs import DataAccessLog
from app.services.audit_service import SecureAuditService

_CREATED_AT = datetime(2026, 1, 2, 3, 4, 5, tzinfo=UTC)


@pytest.fixture(params=["native", "python"])
def verifier(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> str:
    if request.param == "python":
        monkeypatch.setitem(sys.modules, "rust_ext", None)
    return str(request.param)


def _key() -> bytes:
    return secrets.token_hex(32).encode("ascii")


def _row() -> DataAccessLog:
    return DataAccessLog(
        id=uuid.uuid4(),
        actor_user_id=uuid.uuid4(),
        subject_user_id=uuid.uuid4(),
        resource_type="profile",
        resource_id="resource-1",
        action="read",
        context={"reason": "review"},
        ip_address="192.0.2.1",
        user_agent="agent",
        created_at=_CREATED_AT,
    )


def _signed(service: SecureAuditService, scheme: str) -> DataAccessLog:
    row = _row()
    if scheme == "canonical_v2":
        row.signature = service._compute_signature(row)
    else:
        row.signature = service._compute_legacy_signature(row)
    return row


def _expect_native(
    verifier: str, service: SecureAuditService, row: DataAccessLog, expected: bool
) -> None:
    """Check the native answer itself; the final one also depends on Python."""
    if verifier != "native":
        return
    signature = str(row.signature)
    if signature.startswith("v2:"):
        data = service._signature_payload_v2(row)
    else:
        data = service._legacy_signature_payload(row)
    keys = [key.decode("ascii") for key in service._signing_keys]
    digest = signature.removeprefix("v2:")
    assert rust_ext.verify_audit_signature(keys, data, digest) is expected


_SCHEMES = ["canonical_v2", "legacy_pipe_v1"]


def _flip_last(signature: str) -> str:
    return signature[:-1] + ("0" if signature[-1] != "0" else "1")


@pytest.mark.parametrize("scheme", _SCHEMES)
@pytest.mark.parametrize(
    "damage",
    [
        _flip_last,
        lambda signature: signature[:-1],
        lambda signature: signature[:-2],
        lambda signature: signature[:32],
        lambda signature: signature + "00",
        lambda signature: signature.upper(),
        lambda signature: "",
        lambda signature: "v2:",
        lambda signature: signature.removeprefix("v2:")
        if signature.startswith("v2:")
        else f"v2:{signature}",
    ],
    ids=[
        "forged",
        "one-short",
        "two-short",
        "half",
        "extended",
        "upper",
        "empty",
        "prefix-only",
        "scheme-swapped",
    ],
)
def test_damaged_signature_is_refused(verifier, scheme, damage) -> None:
    service = SecureAuditService(signing_keys=[_key()])
    row = _signed(service, scheme)
    assert service.signature_status(row).is_valid is True

    _expect_native(verifier, service, row, True)

    row.signature = damage(row.signature)

    _expect_native(verifier, service, row, False)
    assert service.signature_status(row).is_valid is False


@pytest.mark.parametrize("scheme", _SCHEMES)
def test_other_and_retired_keys_are_refused(verifier, scheme) -> None:
    old, new = _key(), _key()
    row = _signed(SecureAuditService(signing_keys=[old]), scheme)

    # Rotation keeps the old key in the ring; retiring removes it.
    rotated = SecureAuditService(signing_keys=[new, old])
    retired = SecureAuditService(signing_keys=[new])

    _expect_native(verifier, rotated, row, True)
    _expect_native(verifier, retired, row, False)
    assert rotated.signature_status(row).is_valid is True
    assert retired.signature_status(row).is_valid is False


_CHANGES = {
    "id": uuid.uuid4(),
    "actor_user_id": uuid.uuid4(),
    "subject_user_id": uuid.uuid4(),
    "resource_type": "grade",
    "resource_id": "resource-2",
    "action": "delete",
    "ip_address": "192.0.2.2",
    "created_at": _CREATED_AT.replace(second=6),
}


@pytest.mark.parametrize(
    ("scheme", "field", "value"),
    [(scheme, *change) for scheme in _SCHEMES for change in _CHANGES.items()]
    + [
        ("canonical_v2", "context", {"reason": "other"}),
        ("canonical_v2", "context", None),
        ("canonical_v2", "user_agent", "other"),
    ],
)
def test_changed_record_is_refused(verifier, scheme, field, value) -> None:
    service = SecureAuditService(signing_keys=[_key(), _key()])
    row = _signed(service, scheme)
    assert service.signature_status(row).is_valid is True

    _expect_native(verifier, service, row, True)

    setattr(row, field, value)

    _expect_native(verifier, service, row, False)
    status = service.signature_status(row)
    assert status.is_valid is False
    assert status.signature_scheme == "invalid"
    assert status.authenticated_fields == ()


@pytest.mark.parametrize("scheme", _SCHEMES)
def test_a_refusal_by_the_native_verifier_is_final(monkeypatch, scheme) -> None:
    """Both verifiers must agree before a record counts as authentic."""
    refusing = SimpleNamespace(verify_audit_signature=lambda *_args: False)
    service = SecureAuditService(signing_keys=[_key()])
    row = _signed(service, scheme)

    monkeypatch.setitem(sys.modules, "rust_ext", refusing)

    assert service.signature_status(row).is_valid is False


def _chain(service: SecureAuditService) -> list:
    events = []
    previous = "0" * 64
    for sequence in (1, 2, 3):
        event = service._chained_event(
            previous,
            sequence,
            marked=True,
            event_type="GRADE_ASSIGNED",
            aggregate_type="grade",
            aggregate_id="aggregate-1",
            payload={"score": sequence},
            actor_id=uuid.uuid4(),
            created_at=_CREATED_AT.replace(second=sequence),
        )
        event.id = uuid.uuid4()
        previous = event.hash
        events.append(event)
    return events


def _set(name, value):
    return lambda event: setattr(event, name, value)


@pytest.mark.parametrize("position", [0, 1, 2])
@pytest.mark.parametrize(
    "damage",
    [
        lambda event: setattr(event, "hash", _flip_last(event.hash)),
        lambda event: setattr(event, "hash", event.hash[:-2]),
        lambda event: setattr(event, "hash", event.hash.upper()),
        _set("hash", None),
        _set("prev_hash", "1" * 64),
        _set("payload", {"score": 100}),
        _set("event_type", "GRADE_DELETED"),
        _set("aggregate_type", "user"),
        _set("aggregate_id", "aggregate-2"),
        _set("version", 2),
        _set("sequence_number", 7),
        _set("created_at", _CREATED_AT.replace(second=30)),
        lambda event: setattr(
            event, "metadata_", {**event.metadata_, "actor_id": str(uuid.uuid4())}
        ),
        lambda event: setattr(
            event,
            "metadata_",
            {
                k: v
                for k, v in event.metadata_.items()
                if k != "_audit_signature_version"
            },
        ),
    ],
    ids=[
        "forged",
        "truncated",
        "upper",
        "no-hash",
        "previous",
        "payload",
        "event-type",
        "aggregate-type",
        "aggregate-id",
        "version",
        "sequence",
        "created-at",
        "actor",
        "version-marker",
    ],
)
def test_changed_chain_is_refused(verifier, position, damage) -> None:
    service = SecureAuditService(signing_keys=[_key()])
    events = _chain(service)
    assert service._verify_events_batch(events, {})[0] is True

    damage(events[position])

    assert service._verify_events_batch(events, {})[0] is False


def test_chain_refuses_other_and_retired_keys(verifier) -> None:
    old, new = _key(), _key()
    events = _chain(SecureAuditService(signing_keys=[old]))

    rotated = SecureAuditService(signing_keys=[new, old])
    retired = SecureAuditService(signing_keys=[new])

    assert rotated._verify_events_batch(events, {})[0] is True
    assert retired._verify_events_batch(events, {})[0] is False
