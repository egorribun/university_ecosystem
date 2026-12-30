"""Keyed log references: stable for an operator, opaque to a log reader."""

from __future__ import annotations

from uuid import uuid4

import pytest

from app.core import log_reference as module
from app.core.log_reference import REFERENCE_LENGTH, log_reference
from app.core.logging import _redact_free_text


def test_reference_is_stable_and_names_its_kind() -> None:
    group_id, user_id = uuid4(), uuid4()

    first = log_reference("group-participant", group_id, user_id)

    assert first == log_reference("group-participant", group_id, user_id)
    kind, _, digest = first.partition(":")
    assert kind == "group-participant"
    assert len(digest) == REFERENCE_LENGTH
    assert set(digest) <= set("abcdefghijklmnop")
    assert str(group_id) not in first
    assert str(user_id) not in first


def test_reference_depends_on_kind_order_and_every_identifier() -> None:
    a, b = uuid4(), uuid4()
    reference = log_reference("event-creator", a, b)

    assert (
        log_reference("event-attendee", a, b).split(":")[1] != reference.split(":")[1]
    )
    assert log_reference("event-creator", b, a) != reference
    assert log_reference("event-creator", a, uuid4()) != reference
    # The separator keeps adjacent identifiers from merging into one value.
    assert log_reference("event-file", "ab", "c") != log_reference(
        "event-file", "a", "bc"
    )


@pytest.mark.parametrize("secret", ["test-secret-one", b"test-secret-one"])
def test_reference_is_keyed_by_the_server_secret(
    monkeypatch: pytest.MonkeyPatch, secret: str | bytes
) -> None:
    identifier = uuid4()
    monkeypatch.setattr(module.settings, "secret_key", secret)
    keyed = log_reference("chat-message", identifier)

    monkeypatch.setattr(module.settings, "secret_key", "test-secret-two")

    assert log_reference("chat-message", identifier) != keyed


def test_str_and_bytes_secrets_derive_the_same_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    identifier = uuid4()
    monkeypatch.setattr(module.settings, "secret_key", "test-secret-one")
    from_str = log_reference("event-image", identifier)
    monkeypatch.setattr(module.settings, "secret_key", b"test-secret-one")

    assert log_reference("event-image", identifier) == from_str


def test_reference_passes_log_redaction_unchanged() -> None:
    # Hex digests carry digit runs that the phone redaction masks.
    for _ in range(200):
        reference = log_reference("chat-message", uuid4())
        assert _redact_free_text(reference) == reference


def test_reference_uses_symmetric_secret_key_independent_of_jwt_signing_pem(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """log_reference must key off settings.secret_key, not JWT signing keys."""
    identifier = uuid4()
    monkeypatch.setattr(module.settings, "secret_key", "symmetric-hmac-key-one")
    monkeypatch.setattr(module.settings, "jwt_signing_keys", "k1:rsa-pem-rotation-a")
    ref_a = log_reference("group-participant", identifier)

    monkeypatch.setattr(module.settings, "jwt_signing_keys", "k1:rsa-pem-rotation-b")
    ref_b = log_reference("group-participant", identifier)
    assert ref_a == ref_b

    monkeypatch.setattr(module.settings, "secret_key", "symmetric-hmac-key-two")
    assert log_reference("group-participant", identifier) != ref_a


def test_reference_keeps_its_published_form(monkeypatch: pytest.MonkeyPatch) -> None:
    """Operators recompute references, so the derivation must not drift."""
    monkeypatch.setattr(module.settings, "secret_key", "test-secret-one")

    assert log_reference("chat-message", "room", 42) == "chat-message:fnloadliipjodlpf"
