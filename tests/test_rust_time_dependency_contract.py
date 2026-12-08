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


_SERDE_JSON_1_0_157_CHECKSUM = bytes.fromhex(
    "de bc 07 d7 85 4b 58 df c9 e9 b7 5c 1e d8 33 db"
    " c8 fa 7e 5a 14 58 fc 0c 7e 33 d2 17 56 7e b9 cc"
).hex()


def _serde_json_records(path: Path) -> list[dict]:
    return [
        package
        for package in _read_toml(path)["package"]
        if package["name"] == "serde_json"
    ]


def test_serde_json_locked_to_1_0_157_and_deny_exceptions_retired() -> None:
    # Owner decision 2026-12-08: extend serde_json 1.0.157 to native/rust_ext
    # (addressing RUSTSEC-2026-0649, RUSTSEC-2026-0650, and RUSTSEC-2026-0659)
    # and retire all temporary cargo-deny ignore entries.
    advisory = _read_toml(NATIVE / "deny.toml")["advisories"]
    assert advisory["ignore"] == []

    lockfiles = (
        NATIVE / "Cargo.lock",
        ROOT / "frontend" / "rust-crypto" / "Cargo.lock",
        ROOT / "frontend" / "wasm-sanitizer" / "Cargo.lock",
    )
    for lockfile in lockfiles:
        records = _serde_json_records(lockfile)
        assert len(records) == 1, lockfile
        record = records[0]
        assert set(record) == {
            "name",
            "version",
            "source",
            "checksum",
            "dependencies",
        }, lockfile
        assert record["version"] == "1.0.157", lockfile
        assert record["checksum"] == _SERDE_JSON_1_0_157_CHECKSUM, lockfile
        assert record["source"] == (
            "registry+https://github.com/rust-lang/crates.io-index"
        ), lockfile
        assert record["dependencies"] == [
            "itoa",
            "memchr",
            "serde",
            "serde_core",
            "zmij",
        ], lockfile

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
