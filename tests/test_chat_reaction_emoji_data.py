"""The pinned emoji set behind chat reactions."""

from __future__ import annotations

from hashlib import sha256
from pathlib import Path

import pytest
from pydantic import TypeAdapter, ValidationError

from app.schemas import chat as chat_schemas


def test_reaction_data_loads_one_sequence_per_line(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data = tmp_path / "sequences.txt"
    data.write_bytes(b"1F44D\n1F469 200D 1F4BB\n")
    monkeypatch.setattr(chat_schemas, "_REACTION_EMOJI_DATA_PATH", data)
    monkeypatch.setattr(
        chat_schemas,
        "_REACTION_EMOJI_DATA_SHA256",
        sha256(data.read_bytes()).hexdigest(),
    )

    assert chat_schemas._load_reaction_emoji_sequences() == frozenset(
        {"\U0001f44d", "\U0001f469\u200d\U0001f4bb"}
    )


def test_reaction_data_with_another_digest_is_refused_with_its_reason(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data = tmp_path / "sequences.txt"
    data.write_bytes(b"1F44D\n")
    monkeypatch.setattr(chat_schemas, "_REACTION_EMOJI_DATA_PATH", data)

    with pytest.raises(
        RuntimeError,
        match=r"^Bundled reaction emoji data failed its integrity check$",
    ):
        chat_schemas._load_reaction_emoji_sequences()


def test_rejected_reaction_names_the_requirement() -> None:
    with pytest.raises(ValidationError) as error:
        TypeAdapter(chat_schemas.ReactionEmoji).validate_python("thanks")

    assert [item["msg"] for item in error.value.errors()] == [
        "Value error, must be one valid Unicode emoji sequence"
    ]
