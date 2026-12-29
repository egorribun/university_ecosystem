"""Measurement and verification rules of the restore drill, without Docker."""

from __future__ import annotations

import re
import secrets
from dataclasses import replace
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pytest
from cryptography.fernet import Fernet

from scripts import restore_drill_checks as checks

T0 = datetime(2026, 12, 20, 10, 0, 0, tzinfo=UTC)
VALID_FERNET = Fernet.generate_key()
FOREIGN_FERNET = Fernet.generate_key()
PREFIX = "drill-restore"


def make_write(
    seq: int, *, key: bytes = VALID_FERNET, size: int = 10
) -> checks.WriteRecord:
    plaintext = checks.make_secret_plaintext()
    return checks.WriteRecord(
        seq=seq,
        written_at=T0 + timedelta(seconds=seq),
        object_key=f"drill/run/{seq:010d}.bin",
        object_size=size,
        object_sha256=f"{seq:064x}",
        secret_ciphertext=Fernet(key).encrypt(plaintext.encode()).decode(),
        secret_plaintext=plaintext,
    )


def ledger_of(count: int, *, attempted_extra: int = 0) -> checks.WriteLedger:
    ledger = checks.WriteLedger()
    for seq in range(1, count + 1):
        assert ledger.begin() == seq
        ledger.commit(make_write(seq))
    for _ in range(attempted_extra):
        ledger.begin()
    return ledger


def restored(ledger: checks.WriteLedger, upto: int) -> list[checks.RestoredRow]:
    rows = []
    for seq in range(1, upto + 1):
        record = ledger.get(seq)
        assert record is not None
        rows.append(
            checks.RestoredRow(
                seq=record.seq,
                written_at=record.written_at,
                object_key=record.object_key,
                object_size=record.object_size,
                object_sha256=record.object_sha256,
                secret_ciphertext=record.secret_ciphertext,
            )
        )
    return rows


def stored(rows: list[checks.RestoredRow]) -> dict[str, checks.StoredObject]:
    return {
        f"{PREFIX}/{row.object_key}": checks.StoredObject(
            f"{PREFIX}/{row.object_key}", row.object_size, row.object_sha256
        )
        for row in rows
    }


def by_name(results: list[checks.CheckResult]) -> dict[str, checks.CheckResult]:
    return {result.name: result for result in results}


def cross_store(
    rows: list[checks.RestoredRow],
    objects: dict[str, checks.StoredObject],
    ledger: checks.WriteLedger,
) -> dict[str, checks.CheckResult]:
    return by_name(
        checks.check_cross_store(rows, objects, target_prefix=PREFIX, ledger=ledger)
    )


# ---------------------------------------------------------------- ledger


def test_ledger_accepts_only_contiguous_acknowledged_writes() -> None:
    ledger = checks.WriteLedger()
    assert ledger.last() is None and ledger.acknowledged == 0
    assert ledger.begin() == 1
    with pytest.raises(RuntimeError, match="never acknowledged"):
        ledger.begin()
    with pytest.raises(RuntimeError, match="contiguous"):
        ledger.commit(make_write(2))
    ledger.commit(make_write(1))
    assert ledger.attempted == 1 and ledger.acknowledged == 1
    assert ledger.get(1) is not None and ledger.get(2) is None
    assert ledger.last() == ledger.get(1)


def test_row_digest_depends_on_every_field_and_on_the_instant_not_the_zone() -> None:
    record = make_write(3)
    base = record.row_digest
    for change in (
        {"seq": 4},
        {"object_key": "other"},
        {"object_size": 11},
        {"object_sha256": "0" * 64},
        {"secret_ciphertext": "x"},
        {"written_at": record.written_at + timedelta(microseconds=1)},
    ):
        assert replace(record, **change).row_digest != base
    other_zone = record.written_at.astimezone(timezone(timedelta(hours=2)))
    assert replace(record, written_at=other_zone).row_digest == base
    assert replace(record, secret_plaintext=base[:8]).row_digest == base


# ------------------------------------------------------------------- RPO


def test_rpo_compares_the_last_write_made_with_the_last_present() -> None:
    result = checks.compute_rpo(
        last_made=make_write(100),
        restored_last_seq=90,
        restored_last_at=T0 + timedelta(seconds=90),
        backup_finished_at=T0 + timedelta(seconds=95),
        backup_interval_seconds=12 * 3600,
    )
    assert result.lost_writes == 10
    assert result.observed_seconds == 10
    assert result.backup_exposure_seconds == 5
    assert result.worst_case_seconds == 12 * 3600 + 5
    assert result.observed_within_target and result.worst_case_within_target


def test_a_daily_cadence_cannot_meet_a_24_hour_target() -> None:
    result = checks.compute_rpo(
        last_made=make_write(10),
        restored_last_seq=10,
        restored_last_at=T0 + timedelta(seconds=10),
        backup_finished_at=T0 + timedelta(seconds=40),
        backup_interval_seconds=24 * 3600,
    )
    assert result.observed_within_target
    assert result.worst_case_seconds == 24 * 3600 + 30
    assert not result.worst_case_within_target


def test_rpo_without_restored_rows_is_a_failure_with_no_invented_numbers() -> None:
    result = checks.compute_rpo(
        last_made=make_write(7),
        restored_last_seq=0,
        restored_last_at=None,
        backup_finished_at=T0,
        backup_interval_seconds=3600,
    )
    assert result.lost_writes == 7
    assert result.observed_seconds is None and result.worst_case_seconds is None
    assert not result.observed_within_target and not result.worst_case_within_target


def test_rpo_rejects_a_restore_newer_than_the_ledger_and_clamps_exposure() -> None:
    result = checks.compute_rpo(
        last_made=make_write(5),
        restored_last_seq=9,
        restored_last_at=T0 + timedelta(seconds=9),
        backup_finished_at=T0 + timedelta(seconds=1),
        backup_interval_seconds=60,
    )
    assert result.observed_seconds == -4
    assert not result.observed_within_target
    assert result.backup_exposure_seconds == 0
    assert result.lost_writes == 0


# ------------------------------------------------------------------- RTO


class Clock:
    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now


def test_rto_sums_only_counted_stages_with_their_sub_steps() -> None:
    clock = Clock()
    recorder = checks.StageRecorder(monotonic=clock, wall=lambda: T0)
    with recorder.stage("backup", counted_in_rto=False):
        clock.now += 100
    with recorder.stage("restore_snapshot", counted_in_rto=True):
        with recorder.sub("pg_restore"):
            clock.now += 20
        with recorder.sub("pg_restore"):
            clock.now += 5
        clock.now += 15
    with recorder.stage("usable_probe", counted_in_rto=True):
        clock.now += 2
    with recorder.stage("verification", counted_in_rto=False):
        clock.now += 999
    result = checks.compute_rto(recorder, target_seconds=60)
    assert result.total_seconds == 42
    assert [s.name for s in result.stages] == ["restore_snapshot", "usable_probe"]
    assert result.details == {"restore_snapshot": {"pg_restore": 25, "other": 15}}
    assert result.met
    assert not checks.compute_rto(recorder, target_seconds=41).met


def test_rto_with_no_counted_stage_is_never_met_and_sub_outside_a_stage_is_ignored() -> (
    None
):
    clock = Clock()
    recorder = checks.StageRecorder(monotonic=clock, wall=lambda: T0)
    with recorder.sub("orphan"):
        clock.now += 1
    with recorder.stage("verification", counted_in_rto=False):
        clock.now += 1
    result = checks.compute_rto(recorder)
    assert not result.met and result.total_seconds == 0
    assert recorder.details == {}


def test_a_failing_stage_is_still_timed_but_not_counted_as_a_success() -> None:
    clock = Clock()
    recorder = checks.StageRecorder(monotonic=clock, wall=lambda: T0)
    with recorder.stage("fine", counted_in_rto=True):
        clock.now += 1
    with pytest.raises(ValueError, match="boom"):
        with recorder.stage("x", counted_in_rto=True):
            clock.now += 3
            raise ValueError("boom")
    assert [(s.name, s.seconds, s.succeeded) for s in recorder.stages] == [
        ("fine", 1, True),
        ("x", 3, False),
    ]
    assert recorder.now() == T0


def test_a_counted_stage_that_failed_never_meets_the_rto_target() -> None:
    clock = Clock()
    recorder = checks.StageRecorder(monotonic=clock, wall=lambda: T0)
    with recorder.stage("restore_snapshot", counted_in_rto=True):
        clock.now += 2
    with pytest.raises(ValueError, match="probe"):
        with recorder.stage("usable_probe", counted_in_rto=True):
            clock.now += 1
            raise ValueError("probe")
    result = checks.compute_rto(recorder, target_seconds=3600)
    assert result.total_seconds == 3
    assert not result.met
    assert [stage["succeeded"] for stage in checks.rto_to_dict(result)["stages"]] == [
        True,
        False,
    ]


def test_an_interrupt_marks_the_running_stage_as_failed() -> None:
    recorder = checks.StageRecorder(monotonic=Clock(), wall=lambda: T0)
    with pytest.raises(KeyboardInterrupt):
        with recorder.stage("restore_snapshot", counted_in_rto=True):
            raise KeyboardInterrupt
    assert [s.succeeded for s in recorder.stages] == [False]


# ---------------------------------------------------------------- checks


def test_alembic_head_must_agree_in_all_three_places() -> None:
    assert checks.check_alembic_head(
        restored=["a"], source_at_disaster=["a"], repository_heads=["a"]
    ).passed
    for restored_value, source, repo in (
        (["b"], ["a"], ["a"]),
        (["a"], ["b"], ["a"]),
        (["a"], ["a"], ["b"]),
        ([], [], []),
    ):
        assert not checks.check_alembic_head(
            restored=restored_value, source_at_disaster=source, repository_heads=repo
        ).passed


def test_rows_match_the_ledger_when_nothing_was_lost_or_changed() -> None:
    ledger = ledger_of(20)
    results = by_name(checks.check_rows(restored(ledger, 15), ledger))
    assert all(result.passed for result in results.values())
    assert "15 of 15" in results["row_checksums_match_ledger"].detail


def test_a_gap_a_phantom_row_and_a_changed_row_are_each_detected() -> None:
    ledger = ledger_of(10)
    rows = restored(ledger, 10)
    gap = by_name(checks.check_rows([row for row in rows if row.seq != 4], ledger))
    assert not gap["rows_contiguous"].passed
    assert "missing 4" in gap["rows_contiguous"].detail

    phantom = by_name(checks.check_rows([*rows, replace(rows[-1], seq=11)], ledger))
    assert not phantom["no_rows_the_writer_never_made"].passed

    changed = by_name(
        checks.check_rows([*rows[:-1], replace(rows[-1], object_size=999)], ledger)
    )
    assert not changed["row_checksums_match_ledger"].passed
    assert "9 of 10" in changed["row_checksums_match_ledger"].detail

    assert not by_name(checks.check_rows([], ledger))[
        "row_checksums_match_ledger"
    ].passed


def test_durability_floor_requires_every_write_acknowledged_before_the_backup() -> None:
    assert checks.check_durability_floor(50, 50).passed
    assert checks.check_durability_floor(60, 50).passed
    assert not checks.check_durability_floor(49, 50).passed


def test_every_row_needs_its_object_and_the_object_must_match() -> None:
    ledger = ledger_of(6)
    rows = restored(ledger, 6)
    objects = stored(rows)
    good = cross_store(rows, objects, ledger)
    assert good["every_row_has_its_object"].passed
    assert good["object_checksums_match_rows"].passed

    victim = f"{PREFIX}/{rows[2].object_key}"
    without = {key: value for key, value in objects.items() if key != victim}
    result = cross_store(rows, without, ledger)
    assert not result["every_row_has_its_object"].passed
    assert "5 of 6" in result["every_row_has_its_object"].detail

    damaged = {**objects, victim: checks.StoredObject(victim, 10, "f" * 64)}
    assert not cross_store(rows, damaged, ledger)["object_checksums_match_rows"].passed


def test_orphans_are_explained_only_when_they_are_newer_than_the_restored_rows() -> (
    None
):
    ledger = ledger_of(10, attempted_extra=1)  # seq 11: attempted, never acknowledged
    rows = restored(ledger, 6)
    objects = stored(rows)
    for seq in range(7, 11):  # acknowledged after the dump, copied afterwards
        record = ledger.get(seq)
        assert record is not None
        key = f"{PREFIX}/{record.object_key}"
        objects[key] = checks.StoredObject(
            key, record.object_size, record.object_sha256
        )
    in_flight = f"{PREFIX}/drill/run/{11:010d}.bin"
    objects[in_flight] = checks.StoredObject(in_flight, 10, "a" * 64)
    result = cross_store(rows, objects, ledger)[
        "orphan_objects_explained_by_backup_order"
    ]
    assert result.passed
    assert "5 orphans" in result.detail


@pytest.mark.parametrize(
    ("orphan", "drop_row_three"),
    [
        ("drill/run/0000000003.bin", True),  # older than the newest restored row
        ("drill/run/0000000099.bin", False),  # the writer never attempted it
        ("drill/run/notes.txt", False),  # not a writer key
    ],
)
def test_orphans_that_the_backup_order_does_not_explain_are_reported(
    orphan: str, drop_row_three: bool
) -> None:
    ledger = ledger_of(10)
    all_rows = restored(ledger, 6)
    objects = stored(all_rows)
    rows = [row for row in all_rows if not (drop_row_three and row.seq == 3)]
    key = f"{PREFIX}/{orphan}"
    objects[key] = checks.StoredObject(key, 10, "a" * 64)
    result = cross_store(rows, objects, ledger)[
        "orphan_objects_explained_by_backup_order"
    ]
    assert not result.passed
    assert "unexplained" in result.detail


def test_an_orphan_whose_bytes_differ_from_the_ledger_is_not_explained() -> None:
    ledger = ledger_of(8)
    rows = restored(ledger, 5)
    objects = stored(rows)
    record = ledger.get(7)
    assert record is not None
    key = f"{PREFIX}/{record.object_key}"
    objects[key] = checks.StoredObject(key, record.object_size, "b" * 64)
    result = cross_store(rows, objects, ledger)[
        "orphan_objects_explained_by_backup_order"
    ]
    assert not result.passed


def test_object_inventory_compares_the_manifest_with_the_bucket() -> None:
    assert checks.check_object_inventory(3, {"a": 1, "b": 2, "c": 3}).passed
    assert not checks.check_object_inventory(3, {"a": 1}).passed


def test_table_counts_ignore_the_drill_table_and_flag_any_other_difference() -> None:
    source = {"users": 0, "events": 0, checks.DRILL_TABLE: 120}
    same = {"users": 0, "events": 0, checks.DRILL_TABLE: 100}
    assert checks.check_table_counts(source, same).passed
    for other in (
        {"users": 1, "events": 0},
        {"users": 0},
        {"users": 0, "events": 0, "extra": 0},
    ):
        assert not checks.check_table_counts(source, other).passed
    assert not checks.check_table_counts({}, {}).passed


def test_schema_fingerprint_is_order_independent_and_sensitive() -> None:
    rows = [
        ("column", "users", "id", "bigint"),
        ("index", "users", "ix_users", "CREATE INDEX"),
    ]
    same = checks.schema_fingerprint(rows)
    assert checks.schema_fingerprint(list(reversed(rows))) == same
    changed = checks.schema_fingerprint(
        [rows[0], ("index", "users", "ix_users", "CREATE UNIQUE INDEX")]
    )
    assert changed != same
    assert checks.check_schema(same, same).passed
    assert not checks.check_schema(same, changed).passed
    assert not checks.check_schema("", "").passed


# ------------------------------------------------------------ encryption


def encryption(
    rows: list[checks.RestoredRow], ledger: checks.WriteLedger
) -> dict[str, checks.CheckResult]:
    return by_name(
        checks.check_encryption(
            rows, ledger, valid_fernet=VALID_FERNET, foreign_fernet=FOREIGN_FERNET
        )
    )


def test_encrypted_field_reads_with_the_valid_fernet_and_not_without_it() -> None:
    ledger = ledger_of(12)
    results = encryption(restored(ledger, 12), ledger)
    assert len(results) == 4
    assert all(result.passed for result in results.values())


def test_a_value_encrypted_under_another_key_does_not_read() -> None:
    ledger = ledger_of(4)
    rows = restored(ledger, 4)
    foreign = Fernet(FOREIGN_FERNET).encrypt(b"whatever").decode()
    rows[1] = replace(rows[1], secret_ciphertext=foreign)
    results = encryption(rows, ledger)
    assert not results["encrypted_field_readable_with_valid_fernet"].passed
    assert "failing 2" in results["encrypted_field_readable_with_valid_fernet"].detail
    # The other key does read that value, which is what this check must reveal.
    assert not results["encrypted_field_unreadable_with_foreign_fernet"].passed


def test_stored_plaintext_is_flagged() -> None:
    ledger = ledger_of(3)
    rows = restored(ledger, 3)
    record = ledger.get(2)
    assert record is not None
    rows[1] = replace(rows[1], secret_ciphertext=record.secret_plaintext)
    results = encryption(rows, ledger)
    assert not results["plaintext_not_stored"].passed
    assert not results["encrypted_field_readable_with_valid_fernet"].passed


def test_an_empty_restore_cannot_pass_the_encryption_checks() -> None:
    results = encryption([], ledger_of(1))
    assert not any(result.passed for result in results.values())


def test_corrupted_ciphertext_is_unreadable_rather_than_an_exception() -> None:
    ledger = ledger_of(2)
    rows = restored(ledger, 2)
    rows[0] = replace(rows[0], secret_ciphertext="not-a-token é")
    results = encryption(rows, ledger)
    assert not results["encrypted_field_readable_with_valid_fernet"].passed
    assert not results["encrypted_field_readable_through_rotated_key_ring"].passed


# ---------------------------------------------------------------- report


def _report(**overrides: Any) -> dict[str, Any]:
    clock = Clock()
    recorder = checks.StageRecorder(monotonic=clock, wall=lambda: T0)
    with recorder.stage("restore_snapshot", counted_in_rto=True):
        with recorder.sub("pg_restore"):
            clock.now += 4
        clock.now += 1
    with recorder.stage("verification", counted_in_rto=False):
        clock.now += 1
    arguments: dict[str, Any] = {
        "drill_id": "abc123abc123",
        "generated_at": T0,
        "source_revision": "r" * 40,
        "profile": {"name": "smoke"},
        "images": {"postgres": "p"},
        "rpo": checks.compute_rpo(
            last_made=make_write(30),
            restored_last_seq=28,
            restored_last_at=T0 + timedelta(seconds=28),
            backup_finished_at=T0 + timedelta(seconds=29),
            backup_interval_seconds=6 * 3600,
        ),
        "rto": checks.compute_rto(recorder),
        "other_stages": [s for s in recorder.stages if not s.counted_in_rto],
        "stage_details": checks.stage_details(recorder),
        "checks": [checks.CheckResult("one", True, "fine")],
        "failure": None,
        "cleanup": {"removed": ["container x"], "leftovers": []},
        "host": {"cpu_count": 8},
        "diagnostics": {},
    }
    arguments.update(overrides)
    return checks.build_report(**arguments)


def test_a_clean_run_has_exit_code_zero_and_states_what_it_did_not_measure() -> None:
    report = _report()
    assert report["verdict"] == {
        "integrity": "pass",
        "rpo_target": "met",
        "rto_target": "met",
    }
    assert checks.exit_code(report) == 0
    assert report["not_measured"] == list(checks.NOT_MEASURED)
    assert "synthetic" in report["scope"]
    assert report["schema"] == checks.REPORT_SCHEMA


@pytest.mark.parametrize(
    ("overrides", "code"),
    [
        ({"failure": "step_x: boom"}, 1),
        ({"checks": [checks.CheckResult("one", False, "bad")]}, 1),
        ({"checks": []}, 1),
        ({"rpo": None}, 3),
        ({"rto": None}, 3),
        ({"cleanup": {"removed": [], "leftovers": ["container y: busy"]}}, 4),
        ({"failure": "boom", "cleanup": {"removed": [], "leftovers": ["volume z"]}}, 4),
    ],
)
def test_exit_codes_distinguish_failure_missed_targets_and_leftovers(
    overrides: dict[str, Any], code: int
) -> None:
    assert checks.exit_code(_report(**overrides)) == code


def test_a_missed_target_is_reported_even_when_integrity_passes() -> None:
    late = checks.compute_rpo(
        last_made=make_write(30),
        restored_last_seq=30,
        restored_last_at=T0 + timedelta(seconds=30),
        backup_finished_at=T0 + timedelta(seconds=31),
        backup_interval_seconds=24 * 3600,
    )
    report = _report(rpo=late)
    assert report["verdict"]["integrity"] == "pass"
    assert report["verdict"]["rpo_target"] == "not_met"
    assert checks.exit_code(report) == 3


def test_summary_is_ascii_and_lists_limits_stages_and_leftovers() -> None:
    report = _report(
        cleanup={"removed": [], "leftovers": ["container y: busy"]},
        failure="step_verify: DrillError: nope",
    )
    text = checks.render_summary(report)
    text.encode("ascii")
    for expected in (
        "FAILED: step_verify",
        "RPO (data loss)",
        "worst case at a 6.00 h cadence",
        "RTO (time to a working application, /health/ready 200)",
        "restore_snapshot",
        "- pg_restore",
        "Other stages (not counted in RTO)",
        "verification: 1.0 s",
        "Not measured by this drill",
        "LEFT BEHIND: container y: busy",
    ):
        assert expected in text
    assert text.index("Other stages (not counted in RTO)") < text.index(
        "verification: 1.0 s"
    )


def test_summary_without_measurements_does_not_invent_them() -> None:
    report = _report(rpo=None, rto=None, checks=[], other_stages=[], stage_details={})
    text = checks.render_summary(report)
    assert "RPO (data loss)" not in text and "RTO (time" not in text
    assert "rpo_target=not_measured" in text


def test_seconds_are_formatted_for_people() -> None:
    assert checks._format_seconds(None) == "n/a"
    assert checks._format_seconds(12.34) == "12.3 s"
    assert checks._format_seconds(600) == "10.0 min"
    assert checks._format_seconds(7200) == "2.00 h"


# --------------------------------------------------------------- secrets


def test_the_vault_redacts_every_registered_value_longest_first() -> None:
    vault = checks.SecretVault()
    long_value = secrets.token_hex(12)
    short_value = long_value[:8]
    vault.add(short_value, long_value, b"b-" + long_value.encode(), None, "abc")
    text = f"x {long_value} y {short_value} z abc b-{long_value}"
    cleaned = vault.redact(text)
    assert long_value not in cleaned and short_value not in cleaned
    assert cleaned == "x *** y *** z abc ***"
    vault.assert_clean(cleaned)
    with pytest.raises(checks.SecretLeakError):
        vault.assert_clean(text)


# -------------------------------------------- roles, grants, app & rls


_ROLES_DIR = Path(__file__).resolve().parents[1] / "infrastructure" / "postgres-roles"


def _load_bootstrap_sql() -> tuple[str, str]:
    bootstrap = (_ROLES_DIR / "bootstrap-app-roles.sql").read_text(encoding="utf-8")
    narrow = (_ROLES_DIR / "bootstrap-narrow-grants.sql").read_text(encoding="utf-8")
    return bootstrap, narrow


def _sample_actual_roles() -> dict[str, checks.RoleAttributes]:
    runtime = checks.RoleAttributes(
        login=True,
        superuser=False,
        createdb=False,
        createrole=False,
        replication=False,
        bypassrls=False,
    )
    return {
        "ue_app": runtime,
        "ue_worker": runtime,
        "ue_rls_bypass": checks.RoleAttributes(
            login=False,
            superuser=False,
            createdb=False,
            createrole=False,
            replication=False,
            bypassrls=False,
        ),
        "ue_migrator": checks.RoleAttributes(
            login=True,
            superuser=True,
            createdb=False,
            createrole=False,
            replication=False,
            bypassrls=False,
        ),
    }


def _sample_actual_memberships() -> frozenset[checks.RoleMembership]:
    return frozenset(
        {checks.RoleMembership("ue_rls_bypass", "ue_worker", False, True, False)}
    )


def _sample_actual_table_grants() -> dict[tuple[str, str], frozenset[str]]:
    full = frozenset({"SELECT", "INSERT", "UPDATE", "DELETE"})
    return {
        ("ue_app", "public.users"): full,
        ("ue_worker", "public.users"): full,
        ("ue_app", "public.data_access_logs"): frozenset(
            {"SELECT", "INSERT", "DELETE"}
        ),
        ("ue_worker", "public.data_access_logs"): full,
        ("ue_app", "public.stored_events"): frozenset({"SELECT", "INSERT"}),
        ("ue_worker", "public.stored_events"): full,
        ("ue_app", "public.audit_chain_heads"): frozenset({"SELECT", "INSERT"}),
        ("ue_worker", "public.audit_chain_heads"): frozenset({"SELECT", "INSERT"}),
        ("ue_app", "public.tenants"): frozenset({"SELECT", "INSERT"}),
        ("ue_worker", "public.tenants"): frozenset({"SELECT"}),
        ("ue_app", "public.alembic_version"): frozenset({"SELECT"}),
        ("ue_worker", "public.alembic_version"): frozenset(),
    }


def test_parse_bootstrap_rules_reads_repository_sql() -> None:
    rules = checks.parse_bootstrap_rules(*_load_bootstrap_sql())
    assert set(rules.role_attributes) == {
        "ue_rls_bypass",
        "ue_migrator",
        "ue_app",
        "ue_worker",
    }
    runtime = checks.RoleAttributes(
        login=True,
        superuser=False,
        createdb=False,
        createrole=False,
        replication=False,
        bypassrls=False,
    )
    assert rules.role_attributes["ue_app"] == runtime
    assert rules.role_attributes["ue_worker"] == runtime
    assert rules.role_attributes["ue_rls_bypass"] == checks.RoleAttributes(
        login=False,
        superuser=False,
        createdb=False,
        createrole=False,
        replication=False,
        bypassrls=False,
    )
    migrator = rules.role_attributes["ue_migrator"]
    assert migrator.login is True
    assert migrator.superuser is True
    assert rules.memberships == frozenset(
        {checks.RoleMembership("ue_rls_bypass", "ue_worker", False, True, False)}
    )
    expected = {
        ("ue_app", "public.users"): frozenset({"SELECT", "INSERT", "UPDATE", "DELETE"}),
        ("ue_app", "public.data_access_logs"): frozenset(
            {"SELECT", "INSERT", "DELETE"}
        ),
        ("ue_app", "public.stored_events"): frozenset({"SELECT", "INSERT"}),
        ("ue_app", "public.audit_chain_heads"): frozenset({"SELECT", "INSERT"}),
        ("ue_worker", "public.audit_chain_heads"): frozenset({"SELECT", "INSERT"}),
        ("ue_app", "public.tenants"): frozenset({"SELECT", "INSERT"}),
        ("ue_worker", "public.tenants"): frozenset({"SELECT"}),
        ("ue_app", "public.alembic_version"): frozenset({"SELECT"}),
        ("ue_worker", "public.alembic_version"): frozenset(),
    }
    for (role, table), privileges in expected.items():
        assert rules.expected_table_privileges(role, table) == privileges


@pytest.mark.parametrize(
    "pattern",
    [
        r"\\ir bootstrap-narrow-grants\.sql",
        r"(?m)^ALTER ROLE .*\n",
        r"GRANT ue_rls_bypass TO ue_worker WITH ADMIN FALSE, INHERIT TRUE, SET FALSE;",
        r"GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public "
        r"TO ue_app, ue_worker;",
    ],
)
def test_parse_bootstrap_rules_fails_closed_when_required_sql_is_missing(
    pattern: str,
) -> None:
    bootstrap_sql, narrow_sql = _load_bootstrap_sql()
    mutated = re.sub(pattern, "", bootstrap_sql)
    assert mutated != bootstrap_sql
    with pytest.raises(ValueError):
        checks.parse_bootstrap_rules(mutated, narrow_sql)


@pytest.mark.parametrize(
    "narrow_sql",
    [
        "",
        "-- comments only\n",
        "/* REVOKE ALL ON public.tenants FROM ue_app; */\n",
        "REVOKE ALL ON public.tenants FROM unknown_role;",
    ],
)
def test_parse_bootstrap_rules_fails_closed_when_narrow_sql_has_no_rules(
    narrow_sql: str,
) -> None:
    bootstrap_sql, _ = _load_bootstrap_sql()
    with pytest.raises(ValueError, match="narrow"):
        checks.parse_bootstrap_rules(bootstrap_sql, narrow_sql)


def test_parse_bootstrap_rules_handles_single_privileges_and_column_grants() -> None:
    bootstrap_sql = "\n".join(
        (
            "ALTER ROLE ue_rls_bypass WITH NOLOGIN NOSUPERUSER NOCREATEDB "
            "NOCREATEROLE NOREPLICATION NOBYPASSRLS;",
            "ALTER ROLE ue_migrator WITH LOGIN SUPERUSER;",
            "ALTER ROLE ue_app WITH LOGIN NOSUPERUSER NOCREATEDB "
            "NOCREATEROLE NOREPLICATION NOBYPASSRLS;",
            "ALTER ROLE ue_worker WITH LOGIN NOSUPERUSER NOCREATEDB "
            "NOCREATEROLE NOREPLICATION NOBYPASSRLS;",
            "GRANT ue_rls_bypass TO ue_worker "
            "WITH ADMIN FALSE, INHERIT TRUE, SET FALSE;",
            "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public "
            "TO ue_app, ue_worker;",
            r"\ir bootstrap-narrow-grants.sql",
        )
    )
    narrow_sql = "\n".join(
        (
            "DO $narrow$",
            "BEGIN",
            "    REVOKE ALL ON public.custom_ro FROM ue_app;",
            "    GRANT SELECT ON public.custom_ro TO ue_app;",
            "    GRANT SELECT ON public.custom_ro TO other_role;",
            "    REVOKE DELETE ON public.custom_log FROM ue_app;",
            "    REVOKE UPDATE ON public.t FROM ue_app;",
            "    GRANT UPDATE (col) ON public.t TO ue_app;",
            "END",
            "$narrow$;",
        )
    )
    rules = checks.parse_bootstrap_rules(bootstrap_sql, narrow_sql)
    assert rules.expected_table_privileges("ue_app", "public.custom_ro") == frozenset(
        {"SELECT"}
    )
    assert rules.expected_table_privileges("ue_app", "public.custom_log") == frozenset(
        {"SELECT", "INSERT", "UPDATE"}
    )
    assert rules.expected_table_privileges(
        "ue_worker", "public.custom_log"
    ) == frozenset({"SELECT", "INSERT", "UPDATE", "DELETE"})
    assert rules.expected_table_privileges("ue_app", "public.t") == frozenset(
        {"SELECT", "INSERT", "DELETE"}
    )
    assert ("other_role", "public.custom_ro") not in rules.narrowed_table_privileges


def test_check_roles_and_grants_passes_against_repository_rules() -> None:
    rules = checks.parse_bootstrap_rules(*_load_bootstrap_sql())
    results = by_name(
        checks.check_roles_and_grants(
            _sample_actual_roles(),
            _sample_actual_memberships(),
            _sample_actual_table_grants(),
            rules,
        )
    )
    assert set(results) == {"roles_match_bootstrap", "grants_match_bootstrap"}
    assert all(result.passed for result in results.values())


@pytest.mark.parametrize(
    "case",
    [
        "missing_role",
        "extra_bypassrls",
        "migrator_nologin",
        "migrator_nosuperuser",
        "extra_membership",
        "admin_option_true",
    ],
)
def test_check_roles_and_grants_flags_role_and_membership_drift(case: str) -> None:
    rules = checks.parse_bootstrap_rules(*_load_bootstrap_sql())
    roles = _sample_actual_roles()
    memberships = set(_sample_actual_memberships())
    if case == "missing_role":
        del roles["ue_worker"]
    elif case == "extra_bypassrls":
        roles["ue_app"] = replace(roles["ue_app"], bypassrls=True)
    elif case == "migrator_nologin":
        roles["ue_migrator"] = replace(roles["ue_migrator"], login=False)
    elif case == "migrator_nosuperuser":
        roles["ue_migrator"] = replace(roles["ue_migrator"], superuser=False)
    elif case == "extra_membership":
        memberships.add(
            checks.RoleMembership("ue_rls_bypass", "ue_app", False, True, False)
        )
    else:
        memberships = {
            checks.RoleMembership("ue_rls_bypass", "ue_worker", True, True, False)
        }
    results = by_name(
        checks.check_roles_and_grants(
            roles, frozenset(memberships), _sample_actual_table_grants(), rules
        )
    )
    assert not results["roles_match_bootstrap"].passed
    assert results["grants_match_bootstrap"].passed


@pytest.mark.parametrize(
    "case",
    [
        "empty_grants",
        "non_public_only",
        "unexpected_truncate",
        "unexpected_update",
        "missing_select",
        "missing_table_for_other_role",
    ],
)
def test_check_roles_and_grants_flags_grant_drift(case: str) -> None:
    rules = checks.parse_bootstrap_rules(*_load_bootstrap_sql())
    grants = _sample_actual_table_grants()
    if case == "empty_grants":
        grants = {}
    elif case == "non_public_only":
        grants = {("ue_app", "other.tbl"): frozenset({"SELECT"})}
    elif case == "unexpected_truncate":
        grants[("ue_app", "public.alembic_version")] = frozenset({"SELECT", "TRUNCATE"})
    elif case == "unexpected_update":
        grants[("ue_app", "public.alembic_version")] = frozenset({"SELECT", "UPDATE"})
    elif case == "missing_select":
        grants[("ue_app", "public.users")] = frozenset({"INSERT", "UPDATE", "DELETE"})
    else:
        del grants[("ue_worker", "public.tenants")]
    results = by_name(
        checks.check_roles_and_grants(
            _sample_actual_roles(), _sample_actual_memberships(), grants, rules
        )
    )
    assert results["roles_match_bootstrap"].passed
    assert not results["grants_match_bootstrap"].passed
    if case == "non_public_only":
        assert (
            results["grants_match_bootstrap"].detail
            == "no public table grants observed"
        )


def test_check_application_ready_requires_non_empty_detail() -> None:
    passed = checks.check_application_ready("200 OK database=ok")
    assert passed.name == "application_health_ready"
    assert passed.passed
    assert "200 OK database=ok" in passed.detail
    assert not checks.check_application_ready(None).passed
    assert not checks.check_application_ready("").passed


def test_check_row_level_security_checks_tenant_scope_and_empty_context() -> None:
    ok = checks.check_row_level_security(
        group_id="g1", inside_tenant_ids=["g1"], without_tenant_ids=[]
    )
    assert ok.name == "row_level_security_enforced_for_ue_app"
    assert ok.passed
    for group_id, inside, without in (
        (None, ["g1"], []),
        ("g1", [], []),
        ("g1", ["other"], []),
        ("g1", ["g1"], ["g1"]),
    ):
        assert not checks.check_row_level_security(
            group_id=group_id, inside_tenant_ids=inside, without_tenant_ids=without
        ).passed


def test_not_measured_reflects_roles_and_app_startup_coverage() -> None:
    joined = "\n".join(checks.NOT_MEASURED)
    assert "application database roles" not in joined
    assert "application services start" not in joined
    lowered = joined.lower()
    for term in ("dns", "ingress", "tls", "gateway", "workers", "frontend"):
        assert term in lowered
