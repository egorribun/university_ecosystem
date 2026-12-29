"""Database and object-store access for the restore drill.

Every SQL statement here is a fixed string: no identifier or value from outside
is ever interpolated into SQL text. The functions take open connections or
clients, so they can be tested with simple fakes and never decide which server
they talk to; the guard in ``restore_drill_targets`` does that.
"""

from __future__ import annotations

import hashlib
from collections.abc import Callable
from typing import Any

import botocore.session
from botocore.config import Config
from botocore.exceptions import ClientError

from scripts.restore_drill_checks import (
    RestoredRow,
    RoleAttributes,
    RoleMembership,
    StoredObject,
    WriteRecord,
    schema_fingerprint,
)

CREATE_TABLE_SQL = (
    "CREATE TABLE restore_drill_writes ("
    "seq bigint PRIMARY KEY, "
    "written_at timestamptz NOT NULL, "
    "object_key text NOT NULL, "
    "object_size bigint NOT NULL, "
    "object_sha256 char(64) NOT NULL, "
    "secret_ct text NOT NULL)"
)
INSERT_SQL = (
    "INSERT INTO restore_drill_writes "
    "(seq, written_at, object_key, object_size, object_sha256, secret_ct) "
    "VALUES (%s, %s, %s, %s, %s, %s)"
)
ROWS_SQL = (
    "SELECT seq, written_at, object_key, object_size, object_sha256, secret_ct "
    "FROM restore_drill_writes ORDER BY seq"
)
ALEMBIC_SQL = "SELECT version_num FROM alembic_version ORDER BY version_num"
ROLES_SQL = (
    "SELECT rolname FROM pg_roles WHERE rolname !~ '^pg_' AND NOT rolsuper "
    "ORDER BY rolname"
)
# An exact row count per table without interpolating names in Python: the
# statement is generated and run inside the database by query_to_xml.
COUNTS_SQL = (
    "SELECT table_name, "
    "(xpath('/row/cnt/text()', query_to_xml("
    "format('SELECT count(*) AS cnt FROM %I.%I', table_schema, table_name), "
    "false, true, '')))[1]::text::bigint "
    "FROM information_schema.tables "
    "WHERE table_schema = 'public' AND table_type = 'BASE TABLE' "
    "ORDER BY table_name"
)
COLUMNS_SQL = (
    "SELECT table_name, column_name, data_type, is_nullable "
    "FROM information_schema.columns WHERE table_schema = 'public' "
    "ORDER BY table_name, ordinal_position"
)
INDEXES_SQL = (
    "SELECT tablename, indexname, indexdef FROM pg_indexes "
    "WHERE schemaname = 'public' ORDER BY indexname"
)
CONSTRAINTS_SQL = (
    "SELECT conrelid::regclass::text, conname, pg_get_constraintdef(oid) "
    "FROM pg_constraint WHERE connamespace = 'public'::regnamespace "
    "ORDER BY conrelid::regclass::text, conname"
)
USABLE_PROBE_SQL = "SELECT count(*), coalesce(max(seq), 0) FROM restore_drill_writes"
NEWEST_ROW_SQL = (
    "SELECT object_key, object_sha256 FROM restore_drill_writes "
    "ORDER BY seq DESC LIMIT 1"
)
SEED_TENANT_SQL = "INSERT INTO public.tenants (id, name, slug) VALUES (%s, %s, %s)"
SEED_GROUP_SQL = "INSERT INTO public.groups (id, name, tenant_id) VALUES (%s, %s, %s)"
FIND_RLS_PROBE_GROUP_SQL = (
    "SELECT id, tenant_id FROM public.groups "
    "WHERE tenant_id IS NOT NULL ORDER BY id LIMIT 1"
)
SET_TENANT_SQL = "SELECT set_config('app.current_tenant', %s, true)"
CLEAR_TENANT_SQL = "SELECT set_config('app.current_tenant', '', true)"
READ_TENANT_GROUP_SQL = "SELECT id FROM public.groups WHERE id = %s"
ROLE_ATTRIBUTES_SQL = (
    "SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, "
    "rolreplication, rolbypassrls FROM pg_roles "
    "WHERE rolname IN ('ue_app', 'ue_worker', 'ue_migrator', 'ue_rls_bypass') "
    "ORDER BY rolname"
)
ROLE_MEMBERSHIPS_SQL = (
    "SELECT r.rolname, m.rolname, am.admin_option, am.inherit_option, am.set_option "
    "FROM pg_auth_members am "
    "JOIN pg_roles r ON r.oid = am.roleid "
    "JOIN pg_roles m ON m.oid = am.member "
    "WHERE r.rolname IN ('ue_app', 'ue_worker', 'ue_migrator', 'ue_rls_bypass') "
    "OR m.rolname IN ('ue_app', 'ue_worker', 'ue_migrator', 'ue_rls_bypass') "
    "ORDER BY r.rolname, m.rolname"
)
ROLE_GRANTS_SQL = (
    "SELECT r.rolname, n.nspname || '.' || c.relname AS relation, "
    "has_table_privilege(r.oid, c.oid, 'SELECT'), "
    "has_table_privilege(r.oid, c.oid, 'INSERT'), "
    "has_table_privilege(r.oid, c.oid, 'UPDATE'), "
    "has_table_privilege(r.oid, c.oid, 'DELETE'), "
    "has_table_privilege(r.oid, c.oid, 'TRUNCATE') "
    "FROM pg_roles r CROSS JOIN pg_class c "
    "JOIN pg_namespace n ON n.oid = c.relnamespace "
    "WHERE r.rolname IN ('ue_app', 'ue_worker') "
    "AND n.nspname = 'public' "
    "AND c.relkind IN ('r', 'p') "
    "AND NOT c.relispartition "
    "ORDER BY r.rolname, relation"
)
_GRANT_PRIVILEGES = ("SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE")
_HASH_CHUNK_BYTES = 64 * 1024


def create_drill_table(connection: Any) -> None:
    connection.execute(CREATE_TABLE_SQL)


def make_row_inserter(connection: Any) -> Callable[[WriteRecord], None]:
    """Insert one acknowledged write; the connection must be in autocommit mode."""

    def insert(record: WriteRecord) -> None:
        connection.execute(
            INSERT_SQL,
            (
                record.seq,
                record.written_at,
                record.object_key,
                record.object_size,
                record.object_sha256,
                record.secret_ciphertext,
            ),
        )

    return insert


def read_rows(connection: Any) -> list[RestoredRow]:
    return [
        RestoredRow(
            seq=int(seq),
            written_at=written_at,
            object_key=str(object_key),
            object_size=int(object_size),
            object_sha256=str(object_sha256),
            secret_ciphertext=str(secret),
        )
        for (
            seq,
            written_at,
            object_key,
            object_size,
            object_sha256,
            secret,
        ) in connection.execute(ROWS_SQL).fetchall()
    ]


def read_alembic_revisions(connection: Any) -> list[str]:
    return [str(row[0]) for row in connection.execute(ALEMBIC_SQL).fetchall()]


def read_cluster_roles(connection: Any) -> list[str]:
    return [str(row[0]) for row in connection.execute(ROLES_SQL).fetchall()]


def read_table_counts(connection: Any) -> dict[str, int]:
    return {
        str(name): int(count)
        for name, count in connection.execute(COUNTS_SQL).fetchall()
    }


def read_schema_fingerprint(connection: Any) -> str:
    parts: list[tuple[object, ...]] = []
    for kind, statement in (
        ("column", COLUMNS_SQL),
        ("index", INDEXES_SQL),
        ("constraint", CONSTRAINTS_SQL),
    ):
        parts.extend((kind, *row) for row in connection.execute(statement).fetchall())
    return schema_fingerprint(parts)


def read_usable_probe(connection: Any) -> tuple[int, int]:
    row = connection.execute(USABLE_PROBE_SQL).fetchone()
    if row is None:
        return (0, 0)
    return (int(row[0]), int(row[1]))


def read_newest_row(connection: Any) -> tuple[str, str] | None:
    row = connection.execute(NEWEST_ROW_SQL).fetchone()
    return None if row is None else (str(row[0]), str(row[1]))


def seed_rls_probe_row(
    connection: Any, *, tenant_id: str, group_id: str, slug: str
) -> None:
    connection.execute(SEED_TENANT_SQL, (tenant_id, slug, slug))
    connection.execute(SEED_GROUP_SQL, (group_id, slug, tenant_id))


def find_rls_probe_row(connection: Any) -> tuple[str, str] | None:
    row = connection.execute(FIND_RLS_PROBE_GROUP_SQL).fetchone()
    return None if row is None else (str(row[0]), str(row[1]))


def probe_rls_as_role(
    connection: Any, *, tenant_id: str, group_id: str
) -> tuple[list[str], list[str]]:
    connection.execute(SET_TENANT_SQL, (tenant_id,))
    inside = [
        str(row[0])
        for row in connection.execute(READ_TENANT_GROUP_SQL, (group_id,)).fetchall()
    ]
    connection.rollback()
    connection.execute(CLEAR_TENANT_SQL)
    outside = [
        str(row[0])
        for row in connection.execute(READ_TENANT_GROUP_SQL, (group_id,)).fetchall()
    ]
    connection.rollback()
    return inside, outside


def read_role_attributes(connection: Any) -> dict[str, RoleAttributes]:
    return {
        str(name): RoleAttributes(
            login=bool(login),
            superuser=bool(superuser),
            createdb=bool(createdb),
            createrole=bool(createrole),
            replication=bool(replication),
            bypassrls=bool(bypassrls),
        )
        for (
            name,
            login,
            superuser,
            createdb,
            createrole,
            replication,
            bypassrls,
        ) in connection.execute(ROLE_ATTRIBUTES_SQL).fetchall()
    }


def read_role_memberships(connection: Any) -> set[RoleMembership]:
    return {
        RoleMembership(
            role=str(role),
            member=str(member),
            admin_option=bool(admin_option),
            inherit_option=bool(inherit_option),
            set_option=bool(set_option),
        )
        for (
            role,
            member,
            admin_option,
            inherit_option,
            set_option,
        ) in connection.execute(ROLE_MEMBERSHIPS_SQL).fetchall()
    }


def read_role_table_grants(
    connection: Any,
) -> dict[tuple[str, str], frozenset[str]]:
    grants: dict[tuple[str, str], frozenset[str]] = {}
    for row in connection.execute(ROLE_GRANTS_SQL).fetchall():
        role = str(row[0])
        relation = str(row[1])
        flags = row[2:7]
        grants[(role, relation)] = frozenset(
            privilege
            for privilege, held in zip(_GRANT_PRIVILEGES, flags, strict=True)
            if held
        )
    return grants


def make_s3_client(
    endpoint_url: str, access_key: str, secret_key: str, region: str = "us-east-1"
) -> Any:
    """A synchronous S3 client for one loopback endpoint."""
    return botocore.session.get_session().create_client(
        "s3",
        endpoint_url=endpoint_url,
        region_name=region,
        aws_access_key_id=access_key,
        aws_secret_access_key=secret_key,
        config=Config(
            signature_version="s3v4",
            s3={"addressing_style": "path"},
            retries={"max_attempts": 3, "mode": "standard"},
            connect_timeout=5,
            read_timeout=60,
        ),
    )


def make_object_putter(client: Any, bucket: str) -> Callable[[str, bytes], None]:
    """Store a new object; a key that already exists is an error, never replaced."""

    def put(key: str, body: bytes) -> None:
        client.put_object(
            Bucket=bucket,
            Key=key,
            Body=body,
            IfNoneMatch="*",
            ContentType="application/octet-stream",
        )

    return put


def create_bucket(client: Any, bucket: str) -> None:
    """Create a bucket that must not exist yet (the restore target)."""
    client.create_bucket(Bucket=bucket)


def ensure_bucket(client: Any, bucket: str) -> None:
    """Make sure a bucket exists; the object store may create its own late."""
    try:
        client.head_bucket(Bucket=bucket)
        return
    except ClientError:
        pass
    try:
        client.create_bucket(Bucket=bucket)
    except ClientError as error:
        code = error.response.get("Error", {}).get("Code")
        if code not in {"BucketAlreadyOwnedByYou", "BucketAlreadyExists"}:
            raise


def check_credentials(client: Any) -> None:
    client.list_buckets()


def sha256_of_object(client: Any, bucket: str, key: str) -> tuple[int, str]:
    response = client.get_object(Bucket=bucket, Key=key)
    digest = hashlib.sha256()
    size = 0
    body = response["Body"]
    try:
        for chunk in body.iter_chunks(_HASH_CHUNK_BYTES):
            digest.update(chunk)
            size += len(chunk)
    finally:
        body.close()
    return size, digest.hexdigest()


def list_stored_objects(
    client: Any, bucket: str, prefix: str
) -> dict[str, StoredObject]:
    """Every object under a prefix with its size and SHA-256, read back in full."""
    found: dict[str, StoredObject] = {}
    token: str | None = None
    while True:
        request: dict[str, Any] = {"Bucket": bucket, "Prefix": prefix}
        if token:
            request["ContinuationToken"] = token
        page = client.list_objects_v2(**request)
        for entry in page.get("Contents", []):
            key = str(entry["Key"])
            size, digest = sha256_of_object(client, bucket, key)
            found[key] = StoredObject(key=key, size=size, sha256=digest)
        if not page.get("IsTruncated"):
            return found
        token = page.get("NextContinuationToken")
        if not token:
            raise RuntimeError(
                "object listing is truncated without a continuation token"
            )
