"""Static hardening contracts for the native PyO3 rust_ext crate."""

from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RUST_EXT_LIB = ROOT / "native" / "rust_ext" / "src" / "lib.rs"
RUST_EXT_FUZZ_SCHEDULE = (
    ROOT / "native" / "rust_ext" / "fuzz" / "fuzz_targets" / "fuzz_schedule_item.rs"
)


def _read_lib_source() -> str:
    return RUST_EXT_LIB.read_text(encoding="utf-8")


def test_no_hardcoded_hmac_keys_in_rust_ext_tests() -> None:
    """CodeQL rust/hard-coded-cryptographic-value: test keys must be runtime-generated."""
    source = _read_lib_source()
    test_start = source.index("#[cfg(test)]")
    test_section = source[test_start:]

    assert "fn runtime_test_key() -> String" in test_section
    assert 'py.import("secrets")' in test_section
    assert '.getattr("token_hex")' in test_section

    # Reject string literals assigned to key variables in test code.
    hardcoded_key_assign = re.findall(
        r'let\s+(?:mut\s+)?key\w*\s*=\s*"[^"]+"',
        test_section,
    )
    assert hardcoded_key_assign == [], hardcoded_key_assign

    # Reject literal key vectors like vec!["key_..."] or PyList::new(py, vec!["key1"]).
    hardcoded_key_vec = re.findall(
        r'vec!\s*\[\s*"[^"]*(?:key|secret)[^"]*"',
        test_section,
        flags=re.IGNORECASE,
    )
    assert hardcoded_key_vec == [], hardcoded_key_vec

    # Reject literal slices passed directly into Hmac::<Sha256>::new_from_slice.
    direct_literal_hmac = re.findall(
        r'Hmac::<Sha256>::new_from_slice\(\s*b?"[^"]*"',
        test_section,
    )
    assert direct_literal_hmac == [], direct_literal_hmac

    # Reject non-empty string literals inside verify_audit_signature / verify_event_chain key rings.
    literal_ring_call = re.findall(
        r'verify_(?:audit_signature|event_chain)\(\s*vec!\[\s*"[^"]+"',
        test_section,
    )
    assert literal_ring_call == [], literal_ring_call


def test_bounded_extraction_replaces_two_step_sequence_len_checks() -> None:
    """RUST-001: FFI extraction must bound iteration in a single pass and reject str/bytes."""
    source = _read_lib_source()
    prod_source = source[: source.index("#[cfg(test)]")]

    assert "ensure_max_sequence_len" not in source
    assert "fn extract_bounded_vec<" in prod_source
    assert "is_instance_of::<pyo3::types::PyString>()" in prod_source
    assert "is_instance_of::<pyo3::types::PyBytes>()" in prod_source
    assert "PyTypeError::new_err" in prod_source

    detect_start = prod_source.index("fn detect_conflicts_py(")
    detect_body = prod_source[detect_start : prod_source.index("\n}\n", detect_start)]
    assert "existing.len() > MAX_CONFLICT_ITEMS" not in detect_body


def test_check_conflict_proto_is_test_only_and_fuzz_uses_detect_conflicts() -> None:
    """Fuzzing must call the public detect_conflicts API for symmetry checks."""
    source = _read_lib_source()
    fuzz_source = RUST_EXT_FUZZ_SCHEDULE.read_text(encoding="utf-8")

    assert "pub fn check_conflict_proto" not in source
    assert re.search(r"#\[cfg\(test\)\]\s+fn check_conflict_proto\b", source)
    assert "check_conflict_proto" not in fuzz_source
    assert len(re.findall(r"\bdetect_conflicts\(", fuzz_source)) >= 2
    assert "assert_eq!(forward, reverse);" in fuzz_source
