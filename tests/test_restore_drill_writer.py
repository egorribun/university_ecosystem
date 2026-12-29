"""The synthetic writer and the drill's database/object-store adapters."""

from __future__ import annotations

import hashlib
import secrets
import threading
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any

import pytest
from botocore.exceptions import ClientError
from cryptography.fernet import Fernet

from scripts import restore_drill_checks as checks
from scripts import restore_drill_io as drill_io
from scripts.restore_drill_writer import SyntheticWriter

VALID_FERNET = Fernet.generate_key()
T0 = datetime(2026, 12, 20, 10, 0, 0, tzinfo=UTC)


class Recorder:
    """Store and insert doubles that remember the order of the two steps."""

    def __init__(self) -> None:
        self.events: list[tuple[str, Any]] = []
        self.objects: dict[str, bytes] = {}
        self.rows: list[checks.WriteRecord] = []
        self.store_error: Exception | None = None
        self.insert_error: Exception | None = None
        self.after_rows: int | None = None
        self.reached = threading.Event()

    def store(self, key: str, body: bytes) -> None:
        if self.store_error:
            raise self.store_error
        if key in self.objects:
            raise AssertionError("an object key was written twice")
        self.events.append(("object", key))
        self.objects[key] = body

    def insert(self, record: checks.WriteRecord) -> None:
        if self.insert_error:
            raise self.insert_error
        self.events.append(("row", record.seq))
        self.rows.append(record)
        if self.after_rows is not None and len(self.rows) >= self.after_rows:
            self.reached.set()


def is_running(writer: SyntheticWriter) -> bool:
    return writer.running


def make_writer(
    recorder: Recorder, ledger: checks.WriteLedger | None = None, **kwargs: Any
) -> SyntheticWriter:
    tick = iter(range(1, 10_000_000))
    return SyntheticWriter(
        ledger=ledger or checks.WriteLedger(),
        store=recorder.store,
        insert=recorder.insert,
        cipher_material=VALID_FERNET,
        key_prefix="/drill/run1/",
        object_bytes=64,
        clock=lambda: T0 + timedelta(milliseconds=next(tick)),
        **kwargs,
    )


def test_each_write_stores_the_object_first_then_the_row_then_acknowledges() -> None:
    recorder = Recorder()
    ledger = checks.WriteLedger()
    writer = make_writer(recorder, ledger)

    record = writer.write_one()

    assert [kind for kind, _ in recorder.events] == ["object", "row"]
    assert record.object_key == "drill/run1/0000000001.bin"
    body = recorder.objects[record.object_key]
    assert len(body) == 64 and record.object_size == 64
    assert record.object_sha256 == hashlib.sha256(body).hexdigest()
    plaintext = Fernet(VALID_FERNET).decrypt(record.secret_ciphertext.encode()).decode()
    assert plaintext == record.secret_plaintext
    assert record.secret_plaintext not in record.secret_ciphertext
    assert ledger.last() == record and ledger.acknowledged == 1


def test_writes_are_numbered_without_gaps_and_objects_are_unique() -> None:
    recorder = Recorder()
    writer = make_writer(recorder)
    writer.seed(25)
    assert [row.seq for row in recorder.rows] == list(range(1, 26))
    assert len({row.object_sha256 for row in recorder.rows}) == 25
    assert len(recorder.objects) == 25


def test_a_failed_object_store_leaves_no_row_and_no_acknowledgement() -> None:
    recorder = Recorder()
    recorder.store_error = OSError("store down")
    ledger = checks.WriteLedger()
    writer = make_writer(recorder, ledger)
    with pytest.raises(OSError, match="store down"):
        writer.write_one()
    assert recorder.rows == [] and ledger.acknowledged == 0 and ledger.attempted == 1


def test_a_failed_row_after_the_object_leaves_an_orphan_and_stops_more_writes() -> None:
    recorder = Recorder()
    recorder.insert_error = OSError("database down")
    ledger = checks.WriteLedger()
    writer = make_writer(recorder, ledger)
    with pytest.raises(OSError, match="database down"):
        writer.write_one()
    assert len(recorder.objects) == 1 and recorder.rows == []
    assert ledger.acknowledged == 0 and ledger.attempted == 1
    with pytest.raises(RuntimeError, match="never acknowledged"):
        writer.write_one()


def test_the_background_writer_runs_until_stopped_and_stop_is_repeatable() -> None:
    recorder = Recorder()
    recorder.after_rows = 5
    ledger = checks.WriteLedger()
    writer = make_writer(recorder, ledger)
    writer.start(500.0)
    assert recorder.reached.wait(timeout=30)
    assert is_running(writer)
    with pytest.raises(RuntimeError, match="already running"):
        writer.start(1.0)
    writer.stop()
    writer.stop()
    assert not is_running(writer) and writer.error is None
    assert ledger.acknowledged == len(recorder.rows) >= 5
    assert [row.seq for row in recorder.rows] == list(range(1, ledger.acknowledged + 1))


def test_a_background_failure_is_reported_without_secrets_and_ends_the_thread() -> None:
    secret = secrets.token_hex(10)
    recorder = Recorder()
    recorder.store_error = OSError(f"credential {secret} rejected")
    writer = make_writer(recorder, redact=lambda text: text.replace(secret, "***"))
    writer.start(500.0)
    writer.stop()
    assert writer.error is not None
    assert secret not in writer.error
    assert "OSError" in writer.error and "***" in writer.error
    assert not is_running(writer)


def test_stop_without_start_is_harmless() -> None:
    writer = make_writer(Recorder())
    writer.stop()
    assert not is_running(writer)


# ----------------------------------------------------------- adapters


class FakeConnection:
    def __init__(self, results: dict[str, list[tuple[Any, ...]]] | None = None) -> None:
        self.statements: list[tuple[str, Any]] = []
        self.results = results or {}

    def execute(self, statement: str, parameters: Any = None) -> Any:
        self.statements.append((statement, parameters))
        rows = self.results.get(statement, [])
        return SimpleNamespace(
            fetchall=lambda: rows, fetchone=lambda: rows[0] if rows else None
        )


def test_sql_is_fixed_text_with_expected_parameter_counts() -> None:
    statements = {
        name: value
        for name, value in vars(drill_io).items()
        if name.endswith("_SQL") and isinstance(value, str)
    }
    expected_params = {
        "INSERT_SQL": 6,
        "SEED_TENANT_SQL": 3,
        "SEED_GROUP_SQL": 3,
        "SET_TENANT_SQL": 1,
        "READ_TENANT_GROUP_SQL": 1,
    }
    assert len(statements) >= 10
    for name, value in statements.items():
        assert "{" not in value and "}" not in value, name
        assert value.count("%s") == expected_params.get(name, 0), name
    # The statement with %I is generated inside the database and runs without
    # parameters, which psycopg passes through untouched.
    assert "%I" in drill_io.COUNTS_SQL


def test_the_row_inserter_binds_values_and_never_formats_them() -> None:
    connection = FakeConnection()
    record = checks.WriteRecord(
        seq=7,
        written_at=T0,
        object_key="drill/r/0000000007.bin",
        object_size=9,
        object_sha256="a" * 64,
        secret_ciphertext="c",
        secret_plaintext="p",
    )
    drill_io.make_row_inserter(connection)(record)
    statement, parameters = connection.statements[0]
    assert statement == drill_io.INSERT_SQL
    assert parameters == (7, T0, "drill/r/0000000007.bin", 9, "a" * 64, "c")


def test_readers_map_rows_and_fingerprint_catalog_output() -> None:
    results: dict[str, list[tuple[Any, ...]]] = {
        drill_io.ROWS_SQL: [(1, T0, "k1", 3, "h" * 64, "ct")],
        drill_io.ALEMBIC_SQL: [("rev1",)],
        drill_io.ROLES_SQL: [("ue_rls_bypass",)],
        drill_io.COUNTS_SQL: [("users", 0), ("events", 4)],
        drill_io.COLUMNS_SQL: [("users", "id", "bigint", "NO")],
        drill_io.INDEXES_SQL: [("users", "ix", "CREATE INDEX")],
        drill_io.CONSTRAINTS_SQL: [("users", "pk", "PRIMARY VALID_FERNET (id)")],
        drill_io.USABLE_PROBE_SQL: [(3, 9)],
        drill_io.NEWEST_ROW_SQL: [("k9", "h" * 64)],
    }
    connection = FakeConnection(results)
    rows = drill_io.read_rows(connection)
    assert rows == [checks.RestoredRow(1, T0, "k1", 3, "h" * 64, "ct")]
    assert drill_io.read_alembic_revisions(connection) == ["rev1"]
    assert drill_io.read_cluster_roles(connection) == ["ue_rls_bypass"]
    assert drill_io.read_table_counts(connection) == {"users": 0, "events": 4}
    assert drill_io.read_usable_probe(connection) == (3, 9)
    assert drill_io.read_newest_row(connection) == ("k9", "h" * 64)
    first = drill_io.read_schema_fingerprint(connection)
    assert first == drill_io.read_schema_fingerprint(connection) and len(first) == 64
    results[drill_io.INDEXES_SQL] = [("users", "ix", "CREATE UNIQUE INDEX")]
    assert drill_io.read_schema_fingerprint(connection) != first
    assert drill_io.read_usable_probe(FakeConnection()) == (0, 0)
    assert drill_io.read_newest_row(FakeConnection()) is None


class FakeBody:
    def __init__(self, content: bytes) -> None:
        self.content, self.closed = content, False

    def iter_chunks(self, size: int) -> Any:
        for start in range(0, len(self.content), size):
            yield self.content[start : start + size]

    def close(self) -> None:
        self.closed = True


class FakeS3:
    def __init__(self, objects: dict[str, bytes], page_size: int = 2) -> None:
        self.objects, self.page_size = objects, page_size
        self.puts: list[dict[str, Any]] = []
        self.bodies: list[FakeBody] = []
        self.created: list[str] = []
        self.listed = False

    def put_object(self, **kwargs: Any) -> None:
        self.puts.append(kwargs)

    def create_bucket(self, **kwargs: Any) -> None:
        self.created.append(kwargs["Bucket"])

    def list_buckets(self) -> None:
        self.listed = True

    def get_object(self, **kwargs: Any) -> Any:
        body = FakeBody(self.objects[kwargs["Key"]])
        self.bodies.append(body)
        return {"Body": body}

    def list_objects_v2(self, **kwargs: Any) -> dict[str, Any]:
        keys = sorted(key for key in self.objects if key.startswith(kwargs["Prefix"]))
        start = int(kwargs.get("ContinuationToken", 0))
        page = keys[start : start + self.page_size]
        more = start + self.page_size < len(keys)
        response: dict[str, Any] = {
            "Contents": [{"Key": key} for key in page],
            "IsTruncated": more,
        }
        if more:
            response["NextContinuationToken"] = str(start + self.page_size)
        return response


def test_objects_are_listed_across_pages_and_hashed_from_their_bytes() -> None:
    content = {f"p/{i}": secrets.token_bytes(100_000 + i) for i in range(5)}
    content["other/x"] = b"not under the prefix"
    client = FakeS3(content)
    found = drill_io.list_stored_objects(client, "bucket", "p/")
    assert set(found) == {f"p/{i}" for i in range(5)}
    for key, stored in found.items():
        assert stored.size == len(content[key])
        assert stored.sha256 == hashlib.sha256(content[key]).hexdigest()
    assert all(body.closed for body in client.bodies)


def test_a_truncated_listing_without_a_token_is_an_error() -> None:
    class Broken(FakeS3):
        def list_objects_v2(self, **kwargs: Any) -> dict[str, Any]:
            return {"Contents": [], "IsTruncated": True}

    with pytest.raises(RuntimeError, match="continuation token"):
        drill_io.list_stored_objects(Broken({}), "bucket", "p/")


def test_objects_are_created_never_replaced_and_buckets_are_created_by_name() -> None:
    client = FakeS3({})
    drill_io.make_object_putter(client, "drill-x-src")("drill/k.bin", b"body")
    drill_io.create_bucket(client, "drill-x-rst")
    drill_io.check_credentials(client)
    put = client.puts[0]
    assert put["IfNoneMatch"] == "*" and put["Bucket"] == "drill-x-src"
    assert put["Key"] == "drill/k.bin" and put["Body"] == b"body"
    assert client.created == ["drill-x-rst"] and client.listed


def test_the_s3_client_uses_the_given_loopback_endpoint_and_path_addressing() -> None:
    client = drill_io.make_s3_client(
        "http://127.0.0.1:40001", f"drill{secrets.token_hex(4)}", secrets.token_hex(16)
    )
    assert client.meta.endpoint_url == "http://127.0.0.1:40001"
    assert client.meta.config.s3["addressing_style"] == "path"
    assert client.meta.region_name == "us-east-1"


def _client_error(code: str) -> ClientError:
    return ClientError({"Error": {"Code": code, "Message": "x"}}, "Operation")


class BucketClient:
    def __init__(self, exists: bool, create_error: str | None = None) -> None:
        self.exists, self.create_error = exists, create_error
        self.created: list[str] = []

    def head_bucket(self, **kwargs: Any) -> None:
        if not self.exists:
            raise _client_error("404")

    def create_bucket(self, **kwargs: Any) -> None:
        if self.create_error:
            raise _client_error(self.create_error)
        self.created.append(kwargs["Bucket"])


def test_ensure_bucket_creates_only_what_is_missing_and_tolerates_a_race() -> None:
    present, missing = BucketClient(True), BucketClient(False)
    drill_io.ensure_bucket(present, "drill-x-src")
    drill_io.ensure_bucket(missing, "drill-x-src")
    assert present.created == [] and missing.created == ["drill-x-src"]
    drill_io.ensure_bucket(BucketClient(False, "BucketAlreadyOwnedByYou"), "b")
    with pytest.raises(ClientError):
        drill_io.ensure_bucket(BucketClient(False, "AccessDenied"), "b")


def test_seed_and_find_rls_probe_row() -> None:
    connection = FakeConnection()
    drill_io.seed_rls_probe_row(
        connection, tenant_id="t1", group_id="g1", slug="probe-slug"
    )
    assert connection.statements == [
        (drill_io.SEED_TENANT_SQL, ("t1", "probe-slug", "probe-slug")),
        (drill_io.SEED_GROUP_SQL, ("g1", "probe-slug", "t1")),
    ]
    found = FakeConnection({drill_io.FIND_RLS_PROBE_GROUP_SQL: [("g1", "t1")]})
    assert drill_io.find_rls_probe_row(found) == ("g1", "t1")
    assert drill_io.find_rls_probe_row(FakeConnection()) is None


def test_probe_rls_as_role_sets_reads_rolls_back_clears_reads_rolls_back() -> None:
    class ProbeConnection(FakeConnection):
        def __init__(self) -> None:
            super().__init__()
            self.events: list[tuple[Any, ...]] = []
            self.reads = iter([[("g1",)], []])
            self.rollbacks = 0

        def execute(self, statement: str, parameters: Any = None) -> Any:
            self.events.append(("execute", statement, parameters))
            rows = (
                next(self.reads) if statement == drill_io.READ_TENANT_GROUP_SQL else []
            )
            return SimpleNamespace(
                fetchall=lambda: rows, fetchone=lambda: rows[0] if rows else None
            )

        def rollback(self) -> None:
            self.rollbacks += 1
            self.events.append(("rollback",))

    connection = ProbeConnection()
    inside, outside = drill_io.probe_rls_as_role(
        connection, tenant_id="t1", group_id="g1"
    )
    assert (inside, outside) == (["g1"], [])
    assert connection.rollbacks == 2
    assert connection.events == [
        ("execute", drill_io.SET_TENANT_SQL, ("t1",)),
        ("execute", drill_io.READ_TENANT_GROUP_SQL, ("g1",)),
        ("rollback",),
        ("execute", drill_io.CLEAR_TENANT_SQL, None),
        ("execute", drill_io.READ_TENANT_GROUP_SQL, ("g1",)),
        ("rollback",),
    ]


def test_role_and_grant_readers_map_catalog_rows() -> None:
    connection = FakeConnection(
        {
            drill_io.ROLE_ATTRIBUTES_SQL: [
                ("ue_app", True, False, False, False, False, False),
                ("ue_migrator", True, True, False, False, False, False),
            ],
            drill_io.ROLE_MEMBERSHIPS_SQL: [
                ("ue_rls_bypass", "ue_worker", False, True, False)
            ],
            drill_io.ROLE_GRANTS_SQL: [
                (
                    "ue_worker",
                    "public.alembic_version",
                    False,
                    False,
                    False,
                    False,
                    False,
                ),
                ("ue_app", "public.users", True, True, True, True, True),
            ],
        }
    )
    assert drill_io.read_role_attributes(connection) == {
        "ue_app": checks.RoleAttributes(True, False, False, False, False, False),
        "ue_migrator": checks.RoleAttributes(True, True, False, False, False, False),
    }
    assert drill_io.read_role_memberships(connection) == {
        checks.RoleMembership("ue_rls_bypass", "ue_worker", False, True, False)
    }
    assert drill_io.read_role_table_grants(connection) == {
        ("ue_worker", "public.alembic_version"): frozenset(),
        ("ue_app", "public.users"): frozenset(
            {"SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"}
        ),
    }
