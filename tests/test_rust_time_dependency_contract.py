"""Keep the native date dependency graph and advisory retirement aligned."""

import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
NATIVE = ROOT / "native" / "rust_ext"


def _read_toml(path: Path) -> dict:
    return tomllib.loads(path.read_text(encoding="utf-8"))


def test_native_and_fuzz_lockfiles_share_time_without_chrono() -> None:
    manifest = _read_toml(NATIVE / "Cargo.toml")
    deps = manifest["dependencies"]
    assert "chrono" not in deps
    assert "chrono" not in deps["pyo3"]["features"]
    assert "time" in deps["pyo3"]["features"]
    assert "time" in deps

    pyo3_dependencies = {
        "pyo3",
        "pyo3-build-config",
        "pyo3-ffi",
        "pyo3-macros",
        "pyo3-macros-backend",
    }
    time_dependencies = {"time", "time-core", "time-macros"}
    shared_dependencies = pyo3_dependencies | time_dependencies
    versions_by_lock = []
    for path in (NATIVE / "Cargo.lock", NATIVE / "fuzz" / "Cargo.lock"):
        packages = _read_toml(path)["package"]
        assert not any(package["name"] == "chrono" for package in packages), path
        versions = {}
        for package in packages:
            name = package["name"]
            if name in shared_dependencies:
                assert name not in versions, (path, name)
                versions[name] = package["version"]
            if name == "pyo3":
                assert "time" in package["dependencies"]
                assert "chrono" not in package["dependencies"]
        assert set(versions) == shared_dependencies, path
        assert all(versions[name] == versions["pyo3"] for name in pyo3_dependencies)
        versions_by_lock.append({name: versions[name] for name in time_dependencies})
    assert versions_by_lock[0] == versions_by_lock[1]


def test_chrono_advisory_exception_is_retired() -> None:
    advisory = _read_toml(NATIVE / "deny.toml")["advisories"]
    assert all(
        entry.get("id") != "RUSTSEC-2026-0543" for entry in advisory.get("ignore", [])
    )


def test_unmaintained_advisories_fail_for_every_crate() -> None:
    # cargo-deny 0.22 changed the implicit default from "all" to "workspace";
    # the explicit value keeps transitive unmaintained crates blocking.
    advisory = _read_toml(NATIVE / "deny.toml")["advisories"]
    assert advisory["unmaintained"] == "all"


_SERDE_JSON_DENY_REASON = (
    "dev-only criterion->serde_json bench chain, not linked; "
    "owner-approved 2026-12-07 (remove by 2027-01-10)"
)


def _serde_json_records(path: Path) -> list[dict]:
    return [
        package
        for package in _read_toml(path)["package"]
        if package["name"] == "serde_json"
    ]


def test_serde_json_advisory_exception_is_exact_and_native_only() -> None:
    # Owner decision 2026-12-07 (ADR-047): native/rust_ext keeps serde_json
    # 1.0.151, reached only through the criterion bench harness, because 1.0.157
    # failed the Rust Native Optimizer Regression Gate. The cargo-deny config is
    # shared by the WASM crates, which stay on 1.0.157, so there it is inert.
    advisory = _read_toml(NATIVE / "deny.toml")["advisories"]
    assert advisory["ignore"] == [
        {"id": "RUSTSEC-2026-0649", "reason": _SERDE_JSON_DENY_REASON},
        {"id": "RUSTSEC-2026-0650", "reason": _SERDE_JSON_DENY_REASON},
    ]

    native_records = _serde_json_records(NATIVE / "Cargo.lock")
    assert len(native_records) == 1
    native_record = native_records[0]
    assert set(native_record) == {
        "name",
        "version",
        "source",
        "checksum",
        "dependencies",
    }
    assert native_record["version"] == "1.0.151"
    assert native_record["source"] == (
        "registry+https://github.com/rust-lang/crates.io-index"
    )
    assert native_record["dependencies"] == [
        "itoa",
        "memchr",
        "serde",
        "serde_core",
        "zmij",
    ]
    assert len(native_record["checksum"]) == 64
    assert set(native_record["checksum"]) <= set("0123456789abcdef")
    assert _serde_json_records(NATIVE / "fuzz" / "Cargo.lock") == []
    manifest = _read_toml(NATIVE / "Cargo.toml")
    assert "serde_json" not in manifest["dependencies"]
    assert "serde_json" not in manifest["dev-dependencies"]
    assert "criterion" in manifest["dev-dependencies"]
    native_dependents = sorted(
        package["name"]
        for package in _read_toml(NATIVE / "Cargo.lock")["package"]
        if "serde_json" in package.get("dependencies", [])
    )
    assert native_dependents == ["criterion", "tinytemplate"]

    for crate in ("rust-crypto", "wasm-sanitizer"):
        records = _serde_json_records(ROOT / "frontend" / crate / "Cargo.lock")
        assert [record["version"] for record in records] == ["1.0.157"], crate
