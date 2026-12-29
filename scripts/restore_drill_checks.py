"""Measurement and verification rules for the restore drill.

This module starts no process and opens no connection. It holds the synthetic
write ledger, the RPO and RTO arithmetic, the database/object-store/encryption
checks and the report that the drill prints. Everything it needs arrives as
plain data, so the rules can be tested without Docker.

Definitions used by the drill:

* ``last write made``: the newest write the synthetic writer acknowledged
  (object stored, then row committed) before the simulated disaster.
* ``last write present``: the newest write found in the restored database.
* RPO (observed): the time between those two writes.
* RTO: the sum of the recovery stages the drill counts, from the first
  recovery action to the first successful read of the restored service.
"""

from __future__ import annotations

import hashlib
import re
import secrets
import threading
import time
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any

from cryptography.fernet import Fernet, InvalidToken, MultiFernet

# Targets that the repository already documents: MVP_MASTER_PLAN section 12
# ("RPO 24 h and RTO 30 min on a documented dataset") and the backup runbook.
RPO_TARGET_SECONDS = 24 * 60 * 60
RTO_TARGET_SECONDS = 30 * 60
DRILL_TABLE = "restore_drill_writes"
REPORT_SCHEMA = "restore-drill-report/1"

SCOPE = (
    "synthetic dataset on disposable local Docker targets created by "
    "this run; not evidence about production data or infrastructure"
)

# What a drill on local disposable containers cannot show. Printed with every
# result so a green run is not read as more than it is.
NOT_MEASURED: tuple[str, ...] = (
    "detection, escalation and the decision to start recovery",
    "retrieval of the real encryption key rings from the secret provider",
    "DNS, ingress, TLS, gateway, workers and frontend services "
    "(only the backend API starts against the restored database)",
    "transfer time from a remote backup location (this drill reads over loopback)",
    "provisioning of real infrastructure (containers start from a warm image cache)",
    "behaviour of a writer other than the synthetic append-only one",
)

_OBJECT_SEQ_RE = re.compile(r"/(\d{10})\.bin$")
_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
_MAX_DETAIL_ITEMS = 5
_SQL_COMMENT_RE = re.compile(r"--[^\n]*|/\*.*?\*/", re.DOTALL)
_NARROW_INCLUDE_RE = re.compile(r"(?m)^\s*\\ir\s+bootstrap-narrow-grants\.sql\s*$")
_ALTER_ROLE_RE = re.compile(
    r"\bALTER\s+ROLE\s+(?P<role>[a-z_][a-z0-9_]*)\s+WITH\s+(?P<options>[^;]+);",
    re.IGNORECASE,
)
_MEMBERSHIP_GRANT_RE = re.compile(
    r"\bGRANT\s+(?P<role>[a-z_][a-z0-9_]*)\s+TO\s+(?P<member>[a-z_][a-z0-9_]*)"
    r"\s+WITH\s+ADMIN\s+(?P<admin>TRUE|FALSE)"
    r"\s*,\s*INHERIT\s+(?P<inherit>TRUE|FALSE)"
    r"\s*,\s*SET\s+(?P<set>TRUE|FALSE)\s*;",
    re.IGNORECASE,
)
_PRIV_LIST = (
    r"(?:SELECT|INSERT|UPDATE|DELETE|TRUNCATE|REFERENCES|TRIGGER|ALL)"
    r"(?:\s*,\s*(?:SELECT|INSERT|UPDATE|DELETE|TRUNCATE|REFERENCES|TRIGGER|ALL))*"
)
_BASELINE_GRANTS_RE = re.compile(
    rf"\bGRANT\s+(?P<privileges>{_PRIV_LIST})"
    r"\s+ON\s+ALL\s+TABLES\s+IN\s+SCHEMA\s+public\s+TO\s+(?P<roles>[^;]+);",
    re.IGNORECASE,
)
_NARROW_STMT_RE = re.compile(
    rf"\b(?:REVOKE\s+(?P<r_privs>{_PRIV_LIST})\s+ON\s+"
    r"(?P<r_rel>public\.[a-z_][a-z0-9_]*)\s+FROM\s+(?P<r_roles>[^;]+)"
    rf"|GRANT\s+(?P<g_privs>{_PRIV_LIST})\s+ON\s+"
    r"(?P<g_rel>public\.[a-z_][a-z0-9_]*)\s+TO\s+(?P<g_roles>[^;]+));",
    re.IGNORECASE,
)
_ROLE_OPTION_FLAGS: dict[str, tuple[str, bool]] = {
    "LOGIN": ("login", True),
    "NOLOGIN": ("login", False),
    "SUPERUSER": ("superuser", True),
    "NOSUPERUSER": ("superuser", False),
    "CREATEDB": ("createdb", True),
    "NOCREATEDB": ("createdb", False),
    "CREATEROLE": ("createrole", True),
    "NOCREATEROLE": ("createrole", False),
    "REPLICATION": ("replication", True),
    "NOREPLICATION": ("replication", False),
    "BYPASSRLS": ("bypassrls", True),
    "NOBYPASSRLS": ("bypassrls", False),
}


class SecretLeakError(RuntimeError):
    """Output that would contain a drill secret was refused."""


def _epoch_microseconds(moment: datetime) -> int:
    return (moment.astimezone(UTC) - _EPOCH) // timedelta(microseconds=1)


@dataclass(frozen=True)
class WriteRecord:
    """One acknowledged synthetic write, as the writer knew it."""

    seq: int
    written_at: datetime
    object_key: str
    object_size: int
    object_sha256: str
    secret_ciphertext: str
    secret_plaintext: str = field(repr=False, compare=False)

    @property
    def row_digest(self) -> str:
        return row_digest(
            self.seq,
            self.written_at,
            self.object_key,
            self.object_size,
            self.object_sha256,
            self.secret_ciphertext,
        )


@dataclass(frozen=True)
class RestoredRow:
    """One row read back from the restored database."""

    seq: int
    written_at: datetime
    object_key: str
    object_size: int
    object_sha256: str
    secret_ciphertext: str

    @property
    def row_digest(self) -> str:
        return row_digest(
            self.seq,
            self.written_at,
            self.object_key,
            self.object_size,
            self.object_sha256,
            self.secret_ciphertext,
        )


@dataclass(frozen=True)
class StoredObject:
    key: str
    size: int
    sha256: str


@dataclass(frozen=True)
class CheckResult:
    name: str
    passed: bool
    detail: str


@dataclass(frozen=True)
class RoleAttributes:
    login: bool
    superuser: bool
    createdb: bool
    createrole: bool
    replication: bool
    bypassrls: bool


@dataclass(frozen=True)
class RoleMembership:
    role: str
    member: str
    admin_option: bool
    inherit_option: bool
    set_option: bool


@dataclass(frozen=True)
class BootstrapRules:
    role_attributes: Mapping[str, RoleAttributes]
    memberships: frozenset[RoleMembership]
    baseline_table_privileges: Mapping[str, frozenset[str]]
    narrowed_table_privileges: Mapping[tuple[str, str], frozenset[str]]

    def expected_table_privileges(self, role: str, relation: str) -> frozenset[str]:
        return self.narrowed_table_privileges.get(
            (role, relation), self.baseline_table_privileges[role]
        )


def _strip_sql_comments(sql: str) -> str:
    return _SQL_COMMENT_RE.sub("", sql)


def _parse_role_attributes(options: str) -> RoleAttributes:
    values: dict[str, bool] = {
        "login": False,
        "superuser": False,
        "createdb": False,
        "createrole": False,
        "replication": False,
        "bypassrls": False,
    }
    tokens = iter(options.split())
    for token in tokens:
        upper = token.upper()
        if upper == "PASSWORD":
            next(tokens, None)
            continue
        if upper in _ROLE_OPTION_FLAGS:
            field_name, flag_value = _ROLE_OPTION_FLAGS[upper]
            values[field_name] = flag_value
    return RoleAttributes(
        login=values["login"],
        superuser=values["superuser"],
        createdb=values["createdb"],
        createrole=values["createrole"],
        replication=values["replication"],
        bypassrls=values["bypassrls"],
    )


def _split_csv_lower(raw: str) -> list[str]:
    return [part.strip().lower() for part in raw.split(",") if part.strip()]


def _split_csv_upper(raw: str) -> set[str]:
    return {part.strip().upper() for part in raw.split(",") if part.strip()}


def parse_bootstrap_rules(bootstrap_sql: str, narrow_sql: str) -> BootstrapRules:
    """Parse role attributes, memberships and table grant rules from bootstrap SQL."""
    clean_bootstrap = _strip_sql_comments(bootstrap_sql)
    if not _NARROW_INCLUDE_RE.search(clean_bootstrap):
        raise ValueError("bootstrap SQL must include bootstrap-narrow-grants.sql")
    role_attributes: dict[str, RoleAttributes] = {}
    for match in _ALTER_ROLE_RE.finditer(clean_bootstrap):
        role_attributes[match.group("role").lower()] = _parse_role_attributes(
            match.group("options")
        )
    if not role_attributes:
        raise ValueError("bootstrap SQL contains no ALTER ROLE statements")
    memberships = frozenset(
        RoleMembership(
            role=match.group("role").lower(),
            member=match.group("member").lower(),
            admin_option=match.group("admin").upper() == "TRUE",
            inherit_option=match.group("inherit").upper() == "TRUE",
            set_option=match.group("set").upper() == "TRUE",
        )
        for match in _MEMBERSHIP_GRANT_RE.finditer(clean_bootstrap)
    )
    if not memberships:
        raise ValueError("bootstrap SQL contains no membership GRANT statements")
    baseline: dict[str, set[str]] = {}
    for match in _BASELINE_GRANTS_RE.finditer(clean_bootstrap):
        privileges = _split_csv_upper(match.group("privileges"))
        for role in _split_csv_lower(match.group("roles")):
            baseline.setdefault(role, set()).update(privileges)
    if not baseline:
        raise ValueError(
            "bootstrap SQL contains no baseline table GRANT statements in public"
        )
    baseline_frozen = {role: frozenset(privs) for role, privs in baseline.items()}
    narrowed: dict[tuple[str, str], frozenset[str]] = {}
    clean_narrow = _strip_sql_comments(narrow_sql)
    for match in _NARROW_STMT_RE.finditer(clean_narrow):
        if match.group("r_rel") is not None:
            relation = match.group("r_rel").lower()
            privileges = _split_csv_upper(match.group("r_privs"))
            roles = _split_csv_lower(match.group("r_roles"))
            is_revoke = True
        else:
            relation = match.group("g_rel").lower()
            privileges = _split_csv_upper(match.group("g_privs"))
            roles = _split_csv_lower(match.group("g_roles"))
            is_revoke = False
        for role in roles:
            if role not in baseline_frozen:
                continue
            current = set(narrowed.get((role, relation), baseline_frozen[role]))
            if is_revoke:
                if "ALL" in privileges:
                    current.clear()
                else:
                    current.difference_update(privileges)
            else:
                current.update(privileges)
            narrowed[(role, relation)] = frozenset(current)
    if not narrowed:
        raise ValueError("narrow grants SQL contains no table REVOKE/GRANT statements")
    return BootstrapRules(
        role_attributes=role_attributes,
        memberships=memberships,
        baseline_table_privileges=baseline_frozen,
        narrowed_table_privileges=narrowed,
    )


def row_digest(
    seq: int,
    written_at: datetime,
    object_key: str,
    object_size: int,
    object_sha256: str,
    secret_ciphertext: str,
) -> str:
    """Canonical digest of a row; timestamps compare by instant, not by zone."""
    canonical = "\x1f".join(
        (
            str(seq),
            str(_epoch_microseconds(written_at)),
            object_key,
            str(object_size),
            object_sha256,
            secret_ciphertext,
        )
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def make_secret_plaintext() -> str:
    """A fresh synthetic secret; it exists only in the ledger and in memory."""
    return f"drill-field-{secrets.token_hex(12)}"


class WriteLedger:
    """Thread-safe record of what the synthetic writer acknowledged."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._records: dict[int, WriteRecord] = {}
        self._attempted = 0

    def begin(self) -> int:
        """Reserve the next sequence number before any side effect."""
        with self._lock:
            if self._attempted != len(self._records):
                raise RuntimeError("a previous write was never acknowledged")
            self._attempted += 1
            return self._attempted

    def commit(self, record: WriteRecord) -> None:
        with self._lock:
            if record.seq != len(self._records) + 1 or record.seq != self._attempted:
                raise RuntimeError("acknowledged writes must be contiguous")
            self._records[record.seq] = record

    def last(self) -> WriteRecord | None:
        with self._lock:
            return self._records.get(len(self._records))

    def get(self, seq: int) -> WriteRecord | None:
        with self._lock:
            return self._records.get(seq)

    @property
    def acknowledged(self) -> int:
        with self._lock:
            return len(self._records)

    @property
    def attempted(self) -> int:
        with self._lock:
            return self._attempted


class StageRecorder:
    """Wall-clock and monotonic timing of the drill stages."""

    def __init__(
        self,
        monotonic: Callable[[], float] = time.monotonic,
        wall: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        self._monotonic = monotonic
        self._wall = wall
        self.stages: list[StageTiming] = []
        self.details: dict[str, dict[str, float]] = {}
        self._active: str | None = None

    def now(self) -> datetime:
        return self._wall()

    @contextmanager
    def stage(self, name: str, *, counted_in_rto: bool) -> Iterator[None]:
        started_at = self._wall()
        started = self._monotonic()
        previous, self._active = self._active, name
        succeeded = False
        try:
            yield
            succeeded = True
        finally:
            self._active = previous
            self.stages.append(
                StageTiming(
                    name=name,
                    started_at=started_at,
                    seconds=self._monotonic() - started,
                    counted_in_rto=counted_in_rto,
                    succeeded=succeeded,
                )
            )

    @contextmanager
    def sub(self, name: str) -> Iterator[None]:
        """Accumulate time spent in a sub-step of the active stage."""
        parent = self._active
        started = self._monotonic()
        try:
            yield
        finally:
            if parent is not None:
                bucket = self.details.setdefault(parent, {})
                bucket[name] = bucket.get(name, 0.0) + (self._monotonic() - started)


@dataclass(frozen=True)
class StageTiming:
    name: str
    started_at: datetime
    seconds: float
    counted_in_rto: bool
    succeeded: bool = True


@dataclass(frozen=True)
class RpoResult:
    last_made_seq: int
    last_made_at: datetime
    last_present_seq: int
    last_present_at: datetime | None
    lost_writes: int
    observed_seconds: float | None
    backup_exposure_seconds: float | None
    declared_interval_seconds: float
    worst_case_seconds: float | None
    target_seconds: float
    observed_within_target: bool
    worst_case_within_target: bool


@dataclass(frozen=True)
class RtoResult:
    total_seconds: float
    stages: tuple[StageTiming, ...]
    details: Mapping[str, Mapping[str, float]]
    target_seconds: float
    met: bool


def compute_rpo(
    *,
    last_made: WriteRecord,
    restored_last_seq: int,
    restored_last_at: datetime | None,
    backup_finished_at: datetime,
    backup_interval_seconds: float,
    target_seconds: float = RPO_TARGET_SECONDS,
) -> RpoResult:
    """Compare the newest write made with the newest write that came back.

    ``backup_exposure_seconds`` is the age of the newest preserved write at the
    moment the backup became restorable. A scheduled backup that runs every
    ``backup_interval_seconds`` can lose, in the worst case, one interval plus
    that exposure: the disaster arrives just before the next backup commits.
    """
    if restored_last_at is None or restored_last_seq <= 0:
        return RpoResult(
            last_made_seq=last_made.seq,
            last_made_at=last_made.written_at,
            last_present_seq=0,
            last_present_at=None,
            lost_writes=last_made.seq,
            observed_seconds=None,
            backup_exposure_seconds=None,
            declared_interval_seconds=backup_interval_seconds,
            worst_case_seconds=None,
            target_seconds=target_seconds,
            observed_within_target=False,
            worst_case_within_target=False,
        )
    observed = (last_made.written_at - restored_last_at).total_seconds()
    exposure = max(0.0, (backup_finished_at - restored_last_at).total_seconds())
    worst_case = backup_interval_seconds + exposure
    return RpoResult(
        last_made_seq=last_made.seq,
        last_made_at=last_made.written_at,
        last_present_seq=restored_last_seq,
        last_present_at=restored_last_at,
        lost_writes=max(0, last_made.seq - restored_last_seq),
        observed_seconds=observed,
        backup_exposure_seconds=exposure,
        declared_interval_seconds=backup_interval_seconds,
        worst_case_seconds=worst_case,
        target_seconds=target_seconds,
        observed_within_target=0 <= observed <= target_seconds,
        worst_case_within_target=worst_case <= target_seconds,
    )


def stage_details(recorder: StageRecorder) -> dict[str, dict[str, float]]:
    """Sub-step totals per stage, with the unattributed remainder as ``other``."""
    details: dict[str, dict[str, float]] = {}
    for parent, parts in recorder.details.items():
        merged = dict(parts)
        parent_total = next(
            (stage.seconds for stage in recorder.stages if stage.name == parent), None
        )
        if parent_total is not None:
            merged["other"] = max(0.0, parent_total - sum(parts.values()))
        details[parent] = merged
    return details


def compute_rto(
    recorder: StageRecorder, *, target_seconds: float = RTO_TARGET_SECONDS
) -> RtoResult:
    counted = tuple(stage for stage in recorder.stages if stage.counted_in_rto)
    total = sum(stage.seconds for stage in counted)
    names = {stage.name for stage in counted}
    return RtoResult(
        total_seconds=total,
        stages=counted,
        details={
            parent: parts
            for parent, parts in stage_details(recorder).items()
            if parent in names
        },
        target_seconds=target_seconds,
        met=(
            bool(counted)
            and all(stage.succeeded for stage in counted)
            and total <= target_seconds
        ),
    )


def _sample(items: Iterable[object]) -> str:
    listed = [str(item) for item in items]
    shown = ", ".join(listed[:_MAX_DETAIL_ITEMS])
    extra = len(listed) - _MAX_DETAIL_ITEMS
    return f"{shown} (+{extra} more)" if extra > 0 else shown


def check_alembic_head(
    *,
    restored: Sequence[str],
    source_at_disaster: Sequence[str],
    repository_heads: Sequence[str],
) -> CheckResult:
    sets = (set(restored), set(source_at_disaster), set(repository_heads))
    passed = bool(sets[0]) and sets[0] == sets[1] == sets[2]
    detail = (
        f"restored={sorted(sets[0])} source={sorted(sets[1])} "
        f"repository head={sorted(sets[2])}"
    )
    return CheckResult("alembic_head", passed, detail)


def check_rows(rows: Sequence[RestoredRow], ledger: WriteLedger) -> list[CheckResult]:
    """Contiguity, ledger checksums and absence of rows the writer never made."""
    results: list[CheckResult] = []
    ordered = sorted(rows, key=lambda row: row.seq)
    expected = list(range(1, len(ordered) + 1))
    actual = [row.seq for row in ordered]
    gaps = [seq for seq in expected if seq not in set(actual)]
    results.append(
        CheckResult(
            "rows_contiguous",
            actual == expected,
            f"{len(ordered)} rows, highest sequence "
            f"{actual[-1] if actual else 0}"
            + (f", missing {_sample(gaps)}" if gaps else ""),
        )
    )
    last = ledger.last()
    phantom = [row.seq for row in ordered if last is None or row.seq > last.seq]
    results.append(
        CheckResult(
            "no_rows_the_writer_never_made",
            not phantom,
            "none" if not phantom else f"unknown sequences {_sample(phantom)}",
        )
    )
    mismatched: list[int] = []
    for row in ordered:
        record = ledger.get(row.seq)
        if record is None or record.row_digest != row.row_digest:
            mismatched.append(row.seq)
    results.append(
        CheckResult(
            "row_checksums_match_ledger",
            not mismatched and bool(ordered),
            f"{len(ordered) - len(mismatched)} of {len(ordered)} rows match"
            + (f", differing {_sample(mismatched)}" if mismatched else ""),
        )
    )
    return results


def check_durability_floor(restored_last_seq: int, floor_seq: int) -> CheckResult:
    """Writes acknowledged before the backup started must all be restored."""
    return CheckResult(
        "acknowledged_before_backup_are_present",
        restored_last_seq >= floor_seq,
        f"restored up to {restored_last_seq}, acknowledged before backup "
        f"started: {floor_seq}",
    )


def _orphan_seq(key: str) -> int | None:
    match = _OBJECT_SEQ_RE.search(key)
    return int(match.group(1)) if match else None


def check_cross_store(
    rows: Sequence[RestoredRow],
    objects: Mapping[str, StoredObject],
    *,
    target_prefix: str,
    ledger: WriteLedger,
) -> list[CheckResult]:
    """Rows against objects: none without its object, orphans only after the dump.

    The backup copies the database first and lists the objects afterwards. An
    object the writer stored after the dump therefore has no row in the restored
    database; that orphan is explained by the order. An orphan older than the
    newest restored row, or one the writer never attempted, is not.
    """
    prefix = f"{target_prefix}/" if target_prefix else ""
    expected: dict[str, RestoredRow] = {
        f"{prefix}{row.object_key}": row for row in rows
    }
    missing = sorted(key for key in expected if key not in objects)
    damaged = sorted(
        key
        for key, row in expected.items()
        if key in objects
        and (
            objects[key].size != row.object_size
            or objects[key].sha256 != row.object_sha256
        )
    )
    results = [
        CheckResult(
            "every_row_has_its_object",
            not missing,
            f"{len(expected) - len(missing)} of {len(expected)} rows have an object"
            + (f", missing {_sample(missing)}" if missing else ""),
        ),
        CheckResult(
            "object_checksums_match_rows",
            not damaged,
            "all present objects match their row"
            if not damaged
            else f"size or SHA-256 differs for {_sample(damaged)}",
        ),
    ]
    restored_last = max((row.seq for row in rows), default=0)
    orphans = sorted(key for key in objects if key not in expected)
    unexplained: list[str] = []
    for key in orphans:
        seq = _orphan_seq(key)
        record = ledger.get(seq) if seq is not None else None
        stray = seq is None or seq <= restored_last or seq > ledger.attempted
        if not stray and record is not None:
            obj = objects[key]
            stray = obj.size != record.object_size or obj.sha256 != record.object_sha256
        if stray:
            unexplained.append(key)
    results.append(
        CheckResult(
            "orphan_objects_explained_by_backup_order",
            not unexplained,
            f"{len(orphans)} orphans, all newer than the last restored row "
            f"({restored_last})"
            if not unexplained
            else f"{len(unexplained)} unexplained of {len(orphans)}: "
            f"{_sample(unexplained)}",
        )
    )
    return results


def check_object_inventory(
    manifest_objects: int, objects: Mapping[str, Any]
) -> CheckResult:
    return CheckResult(
        "restored_object_count_matches_manifest",
        manifest_objects == len(objects),
        f"manifest lists {manifest_objects}, target bucket holds {len(objects)}",
    )


def check_table_counts(
    source: Mapping[str, int], restored: Mapping[str, int]
) -> CheckResult:
    """Row counts of every table except the drill table, source against restore."""
    left = {name: count for name, count in source.items() if name != DRILL_TABLE}
    right = {name: count for name, count in restored.items() if name != DRILL_TABLE}
    differing = sorted(
        name for name in left.keys() | right.keys() if left.get(name) != right.get(name)
    )
    return CheckResult(
        "table_row_counts_match_source",
        not differing and bool(left),
        f"{len(left)} tables compared"
        + (f", differing {_sample(differing)}" if differing else ""),
    )


def schema_fingerprint(parts: Iterable[Sequence[object]]) -> str:
    """Order-independent digest of catalog rows (columns, indexes, constraints)."""
    digest = hashlib.sha256()
    for line in sorted("\x1f".join(str(item) for item in part) for part in parts):
        digest.update(line.encode("utf-8"))
        digest.update(b"\x1e")
    return digest.hexdigest()


def check_schema(source_fingerprint: str, restored_fingerprint: str) -> CheckResult:
    return CheckResult(
        "schema_matches_source",
        bool(source_fingerprint) and source_fingerprint == restored_fingerprint,
        "columns, indexes and constraints digests "
        + ("are equal" if source_fingerprint == restored_fingerprint else "differ"),
    )


def check_roles_and_grants(
    actual_roles: Mapping[str, RoleAttributes],
    actual_memberships: Iterable[RoleMembership],
    actual_table_grants: Mapping[tuple[str, str], Iterable[str]],
    rules: BootstrapRules,
) -> list[CheckResult]:
    """Compare live roles, memberships and table grants with bootstrap SQL rules."""
    role_issues: list[str] = []
    for role, expected in sorted(rules.role_attributes.items()):
        actual = actual_roles.get(role)
        if actual is None:
            role_issues.append(f"missing role {role}")
        elif expected.superuser:
            if actual.login != expected.login or actual.superuser != expected.superuser:
                role_issues.append(f"attributes differ for {role}")
        elif actual != expected:
            role_issues.append(f"attributes differ for {role}")
    actual_member_set = set(actual_memberships)
    expected_member_set = set(rules.memberships)
    if actual_member_set != expected_member_set:
        extra = sorted(
            actual_member_set - expected_member_set,
            key=lambda item: (item.role, item.member),
        )
        missing = sorted(
            expected_member_set - actual_member_set,
            key=lambda item: (item.role, item.member),
        )
        if extra:
            role_issues.append(f"unexpected memberships {_sample(extra)}")
        if missing:
            role_issues.append(f"missing memberships {_sample(missing)}")
    roles_result = CheckResult(
        "roles_match_bootstrap",
        not role_issues,
        f"{len(rules.role_attributes)} roles and {len(expected_member_set)} "
        "memberships match"
        if not role_issues
        else _sample(role_issues),
    )
    if not actual_table_grants:
        grants_result = CheckResult(
            "grants_match_bootstrap", False, "no table grants observed"
        )
        return [roles_result, grants_result]
    grant_issues: list[str] = []
    observed_tables = sorted(
        {
            relation
            for _, relation in actual_table_grants
            if relation.startswith("public.")
        }
    )
    if not observed_tables:
        return [
            roles_result,
            CheckResult(
                "grants_match_bootstrap", False, "no public table grants observed"
            ),
        ]
    runtime_roles = sorted(rules.baseline_table_privileges)
    for relation in observed_tables:
        for role in runtime_roles:
            key = (role, relation)
            if key not in actual_table_grants:
                grant_issues.append(f"missing grant entry for {role} on {relation}")
                continue
            actual_privs = frozenset(p.upper() for p in actual_table_grants[key])
            expected_privs = rules.expected_table_privileges(role, relation)
            if actual_privs != expected_privs:
                grant_issues.append(
                    f"{role} on {relation}: actual={sorted(actual_privs)} "
                    f"expected={sorted(expected_privs)}"
                )
    grants_result = CheckResult(
        "grants_match_bootstrap",
        not grant_issues,
        f"{len(observed_tables)} tables match for {len(runtime_roles)} runtime roles"
        if not grant_issues
        else _sample(grant_issues),
    )
    return [roles_result, grants_result]


def check_application_ready(ready_detail: str | None) -> CheckResult:
    passed = bool(ready_detail and ready_detail.strip())
    detail = (
        ready_detail
        if passed and ready_detail is not None
        else "backend /health/ready did not succeed"
    )
    return CheckResult("application_health_ready", passed, detail)


def check_row_level_security(
    *,
    group_id: str | None,
    inside_tenant_ids: Sequence[str],
    without_tenant_ids: Sequence[str],
) -> CheckResult:
    passed = (
        bool(group_id)
        and list(inside_tenant_ids) == [group_id]
        and not without_tenant_ids
    )
    detail = (
        f"probe={group_id} inside_tenant={list(inside_tenant_ids)} "
        f"without_tenant={list(without_tenant_ids)}"
    )
    return CheckResult("row_level_security_enforced_for_ue_app", passed, detail)


def _decrypt(cipher: Fernet | MultiFernet, token: str) -> str | None:
    try:
        return cipher.decrypt(token.encode("utf-8")).decode("utf-8")
    except (InvalidToken, UnicodeDecodeError):
        return None


def check_encryption(
    rows: Sequence[RestoredRow],
    ledger: WriteLedger,
    *,
    valid_fernet: bytes,
    foreign_fernet: bytes,
) -> list[CheckResult]:
    """Encrypted field: readable with the right key, not without it.

    Uses the same primitive as the application (Fernet and MultiFernet key
    rings). It proves that ciphertext survives the backup unchanged and that
    the plaintext is not stored; it does not prove the production key rings.
    """
    right = Fernet(valid_fernet)
    wrong = Fernet(foreign_fernet)
    ring = MultiFernet([wrong, right])
    unreadable: list[int] = []
    leaked: list[int] = []
    readable_with_wrong: list[int] = []
    ring_failed: list[int] = []
    for row in rows:
        record = ledger.get(row.seq)
        expected = None if record is None else record.secret_plaintext
        if expected is not None and expected in row.secret_ciphertext:
            leaked.append(row.seq)
        if expected is None or _decrypt(right, row.secret_ciphertext) != expected:
            unreadable.append(row.seq)
        if _decrypt(wrong, row.secret_ciphertext) is not None:
            readable_with_wrong.append(row.seq)
        if expected is None or _decrypt(ring, row.secret_ciphertext) != expected:
            ring_failed.append(row.seq)
    total = len(rows)
    return [
        CheckResult(
            "encrypted_field_readable_with_valid_fernet",
            total > 0 and not unreadable,
            f"{total - len(unreadable)} of {total} values decrypt to the written secret"
            + (f", failing {_sample(unreadable)}" if unreadable else ""),
        ),
        CheckResult(
            "encrypted_field_unreadable_with_foreign_fernet",
            total > 0 and not readable_with_wrong,
            f"{total - len(readable_with_wrong)} of {total} values rejected by a "
            "different key",
        ),
        CheckResult(
            "encrypted_field_readable_through_rotated_key_ring",
            total > 0 and not ring_failed,
            "a ring that lists a different key first still reads every value"
            if not ring_failed
            else f"ring failed for {_sample(ring_failed)}",
        ),
        CheckResult(
            "plaintext_not_stored",
            total > 0 and not leaked,
            "no stored value contains its plaintext"
            if not leaked
            else f"plaintext present in {_sample(leaked)}",
        ),
    ]


class SecretVault:
    """Values that must never appear in output, logs or the report."""

    def __init__(self) -> None:
        self._values: set[str] = set()

    def add(self, *values: str | bytes | None) -> None:
        for value in values:
            if value is None:
                continue
            text = (
                value.decode("utf-8", errors="replace")
                if isinstance(value, bytes)
                else value
            )
            if len(text) >= 4:
                self._values.add(text)

    def redact(self, text: str) -> str:
        cleaned = text
        for value in sorted(self._values, key=len, reverse=True):
            cleaned = cleaned.replace(value, "***")
        return cleaned

    def assert_clean(self, text: str) -> None:
        if any(value in text for value in self._values):
            raise SecretLeakError("output contains a drill secret and was refused")


def verdict(report: Mapping[str, Any]) -> dict[str, str]:
    checks = report.get("checks", [])
    integrity = (
        "pass"
        if checks and report.get("failure") is None and all(c["passed"] for c in checks)
        else "fail"
    )
    rpo = report.get("rpo")
    rto = report.get("rto")
    return {
        "integrity": integrity,
        "rpo_target": "not_measured"
        if not rpo
        else ("met" if rpo["worst_case_within_target"] else "not_met"),
        "rto_target": "not_measured"
        if not rto
        else ("met" if rto["met"] else "not_met"),
    }


def exit_code(report: Mapping[str, Any], *, rpo_required: bool = True) -> int:
    """0 ok, 1 failed, 3 targets missed, 4 cleanup left resources behind.

    A run that cannot measure RPO (one dump, no writer) passes ``rpo_required=False``.
    """
    if report.get("cleanup", {}).get("leftovers"):
        return 4
    outcome = report["verdict"]
    if outcome["integrity"] != "pass":
        return 1
    rpo_missed = rpo_required and outcome["rpo_target"] != "met"
    if rpo_missed or outcome["rto_target"] != "met":
        return 3
    return 0


def _iso(moment: datetime | None) -> str | None:
    return None if moment is None else moment.astimezone(UTC).isoformat()


def _round(value: float | None) -> float | None:
    return None if value is None else round(value, 3)


def rpo_to_dict(rpo: RpoResult) -> dict[str, Any]:
    return {
        "last_made_seq": rpo.last_made_seq,
        "last_made_at": _iso(rpo.last_made_at),
        "last_present_seq": rpo.last_present_seq,
        "last_present_at": _iso(rpo.last_present_at),
        "lost_writes": rpo.lost_writes,
        "observed_seconds": _round(rpo.observed_seconds),
        "backup_exposure_seconds": _round(rpo.backup_exposure_seconds),
        "declared_interval_seconds": rpo.declared_interval_seconds,
        "worst_case_seconds": _round(rpo.worst_case_seconds),
        "target_seconds": rpo.target_seconds,
        "observed_within_target": rpo.observed_within_target,
        "worst_case_within_target": rpo.worst_case_within_target,
    }


def rto_to_dict(rto: RtoResult) -> dict[str, Any]:
    return {
        "total_seconds": _round(rto.total_seconds),
        "target_seconds": rto.target_seconds,
        "met": rto.met,
        "stages": [
            {
                "name": stage.name,
                "started_at": _iso(stage.started_at),
                "seconds": _round(stage.seconds),
                "succeeded": stage.succeeded,
            }
            for stage in rto.stages
        ],
        "details": {
            parent: {name: _round(seconds) for name, seconds in parts.items()}
            for parent, parts in rto.details.items()
        },
    }


def build_report(
    *,
    drill_id: str,
    generated_at: datetime,
    source_revision: str,
    profile: Mapping[str, Any],
    images: Mapping[str, str],
    rpo: RpoResult | None,
    rto: RtoResult | None,
    other_stages: Sequence[StageTiming],
    stage_details: Mapping[str, Mapping[str, float]],
    checks: Sequence[CheckResult],
    failure: str | None,
    cleanup: Mapping[str, Any],
    host: Mapping[str, Any],
    diagnostics: Mapping[str, str],
    scope: str = SCOPE,
    not_measured: Sequence[str] = NOT_MEASURED,
) -> dict[str, Any]:
    report: dict[str, Any] = {
        "schema": REPORT_SCHEMA,
        "drill_id": drill_id,
        "generated_at": _iso(generated_at),
        "source_revision": source_revision,
        "scope": scope,
        "profile": dict(profile),
        "images": dict(images),
        "rpo": None if rpo is None else rpo_to_dict(rpo),
        "rto": None if rto is None else rto_to_dict(rto),
        "other_stages": [
            {
                "name": stage.name,
                "seconds": _round(stage.seconds),
                "succeeded": stage.succeeded,
            }
            for stage in other_stages
        ],
        "stage_details": {
            parent: {name: _round(seconds) for name, seconds in parts.items()}
            for parent, parts in stage_details.items()
        },
        "checks": [
            {"name": check.name, "passed": check.passed, "detail": check.detail}
            for check in checks
        ],
        "failure": failure,
        "not_measured": list(not_measured),
        "cleanup": dict(cleanup),
        "host": dict(host),
        "diagnostics": dict(diagnostics),
    }
    report["verdict"] = verdict(report)
    return report


def _format_seconds(value: float | None) -> str:
    if value is None:
        return "n/a"
    if value >= 3600:
        return f"{value / 3600:.2f} h"
    if value >= 120:
        return f"{value / 60:.1f} min"
    return f"{value:.1f} s"


def render_summary(report: Mapping[str, Any]) -> str:
    """Plain ASCII text for the console."""
    lines = [
        f"Restore drill {report['drill_id']} at {report['generated_at']}",
        f"Source revision: {report['source_revision']}",
        f"Scope: {report['scope']}",
        "",
    ]
    if report["failure"]:
        lines.append(f"FAILED: {report['failure']}")
        lines.append("")
    rpo = report["rpo"]
    if rpo:
        lines += [
            "RPO (data loss)",
            f"  last write made:    #{rpo['last_made_seq']} at {rpo['last_made_at']}",
            f"  last write present: #{rpo['last_present_seq']} at {rpo['last_present_at']}",
            f"  writes lost: {rpo['lost_writes']}, observed loss "
            f"{_format_seconds(rpo['observed_seconds'])}",
            f"  newest preserved write was {_format_seconds(rpo['backup_exposure_seconds'])}"
            " old when the backup became restorable",
            f"  worst case at a {_format_seconds(rpo['declared_interval_seconds'])} "
            f"cadence (interval + exposure, derived): "
            f"{_format_seconds(rpo['worst_case_seconds'])} against target "
            f"{_format_seconds(rpo['target_seconds'])}",
            "",
        ]
    rto = report["rto"]
    if rto:
        lines.append(
            f"RTO (time to a working application, /health/ready 200): "
            f"{_format_seconds(rto['total_seconds'])} against target "
            f"{_format_seconds(rto['target_seconds'])}"
        )
        for stage in rto["stages"]:
            lines.append(f"  {stage['name']}: {_format_seconds(stage['seconds'])}")
            for name, seconds in rto["details"].get(stage["name"], {}).items():
                lines.append(f"    - {name}: {_format_seconds(seconds)}")
        lines.append("")
    other_stages = report.get("other_stages")
    if other_stages:
        lines.append("Other stages (not counted in RTO)")
        for stage in other_stages:
            lines.append(f"  {stage['name']}: {_format_seconds(stage['seconds'])}")
        lines.append("")
    if report["checks"]:
        lines.append("Checks")
        for check in report["checks"]:
            mark = "PASS" if check["passed"] else "FAIL"
            lines.append(f"  [{mark}] {check['name']}: {check['detail']}")
        lines.append("")
    outcome = report["verdict"]
    lines += [
        f"Verdict: integrity={outcome['integrity']}, "
        f"rpo_target={outcome['rpo_target']}, rto_target={outcome['rto_target']}",
        "Not measured by this drill:",
        *[f"  - {item}" for item in report["not_measured"]],
    ]
    cleanup = report["cleanup"]
    lines.append(
        f"Cleanup: removed {len(cleanup.get('removed', []))} resources, "
        f"{len(cleanup.get('leftovers', []))} left behind"
    )
    for leftover in cleanup.get("leftovers", []):
        lines.append(f"  LEFT BEHIND: {leftover}")
    return "\n".join(lines)
