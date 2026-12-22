-- Reconciles ue_backup, the login the Compose db-backup sidecar dumps with
-- (owner decision 2026-12-22). Run by run-bootstrap.sh after the application and
-- service roles, and only when UE_BACKUP_DB_PASSWORD is supplied, as
-- docker-compose.prod.yml does: a stack without that password gets no login.
--
--   ue_backup  LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION
--              BYPASSRLS. No role membership and no owned object. CONNECT on the
--              application, spicedb, temporal and temporal_visibility databases,
--              and USAGE and SELECT on everything in them: what pg_dump needs.
--              BYPASSRLS is required because pg_dump runs with row_security off
--              and PostgreSQL refuses a policy-subject role that dumps an RLS
--              table.
--
-- The grants are per object instead of pg_read_all_data: a member of that role
-- can also read the password verifiers in pg_authid.
--
-- PostgreSQL gives PUBLIC the TEMPORARY privilege on every new database, so it
-- is revoked on the four databases. ue_app and ue_worker keep it on the
-- application database by an explicit grant, and the service owners hold ALL on
-- theirs already.
--
-- Required psql variables: db, backup_password.
\set ON_ERROR_STOP on
\c postgres
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
-- Only cooperating bootstrap jobs share this transaction-scoped lock.
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '60s';
SELECT pg_advisory_xact_lock(1868911986, 1);
-- Password SQL must not enter PostgreSQL's statement/error/duration logs.
SET LOCAL log_statement = 'none';
SET LOCAL log_min_error_statement = 'panic';
SET LOCAL log_min_duration_statement = -1;
SET LOCAL log_min_duration_sample = -1;
SET LOCAL log_transaction_sample_rate = 0;
SET LOCAL log_parameter_max_length_on_error = 0;

SELECT 'CREATE ROLE ue_backup LOGIN'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ue_backup') \gexec
ALTER ROLE ue_backup WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS PASSWORD :'backup_password';
-- A guard rail only: a session can turn it off, so the grants are the boundary.
ALTER ROLE ue_backup SET default_transaction_read_only = on;

DO $guard$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_auth_members
        WHERE member = 'ue_backup'::regrole OR roleid = 'ue_backup'::regrole
    ) THEN
        RAISE EXCEPTION 'Unexpected backup role membership; operator review required';
    END IF;
    IF EXISTS (
        SELECT 1 FROM pg_shdepend
        WHERE refclassid = 'pg_authid'::regclass
          AND refobjid = 'ue_backup'::regrole
          AND deptype = 'o'
    ) THEN
        RAISE EXCEPTION 'The backup role must not own database objects';
    END IF;
END
$guard$;

REVOKE TEMPORARY ON DATABASE :"db" FROM PUBLIC;
GRANT TEMPORARY ON DATABASE :"db" TO ue_app, ue_worker;
REVOKE TEMPORARY ON DATABASE spicedb, temporal, temporal_visibility FROM PUBLIC;
REVOKE ALL ON DATABASE :"db", postgres, spicedb, temporal, temporal_visibility FROM ue_backup;
GRANT CONNECT ON DATABASE :"db", spicedb, temporal, temporal_visibility TO ue_backup;
COMMIT;

-- Object grants are per database. The variable names the role whose later
-- objects (migrations, datastore and schema upgrades) must stay readable.
\c :"db"
\set backup_object_owner ue_migrator
\ir bootstrap-backup-grants.sql
\c spicedb
\set backup_object_owner ue_spicedb
\ir bootstrap-backup-grants.sql
\c temporal
\set backup_object_owner ue_temporal
\ir bootstrap-backup-grants.sql
\c temporal_visibility
\set backup_object_owner ue_temporal
\ir bootstrap-backup-grants.sql
