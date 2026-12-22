-- Narrows the table-wide runtime grants for the append-only and registry tables.
-- ue_app cannot rewrite audit rows, rewrite or delete event-store rows, change
-- tenant rows, or write the migration ledger:
--   data_access_logs  INSERT and SELECT, and no UPDATE at all: a signed row is
--                     written once by a single INSERT (audit_service.create_logs).
--                     DELETE stays on the parent table only. Leaf partitions take
--                     no direct DML: PostgreSQL checks the parent's grant for
--                     routed statements, while a statement that names a leaf is
--                     checked against that leaf's own grant. The partition manager
--                     revokes each leaf's runtime grants in the transaction that
--                     creates it, and the REVOKE below repeats on every start.
--                     Partition DROP is migrator-only (see partition_manager).
--   stored_events     INSERT and SELECT; the outbox worker and DLQ requeue
--                     update only the delivery-state columns. No DELETE.
--   tenants           SELECT for tenant resolution; INSERT is kept for the
--                     owner-verified disposable seed entry points, which run as
--                     the application role. No UPDATE, DELETE or TRUNCATE.
--   alembic_version   SELECT only, for the health probe and startup head check.
-- ue_worker keeps its DML on the audit and event tables so retention jobs remain
-- possible, but it never writes the migration ledger or the tenant registry.
-- The one copy of these rules, applied twice: the role bootstrap includes this file
-- before the migrations, and app.services.runtime_grants runs it again after them
-- (the migrations one-shot and every partition maintenance run). A table that a
-- migration has just created carries the default privileges, full DML, until that
-- second application. Each block applies only when its relation is present.
-- Keep this a single statement without psql commands: the application sends the
-- file to the server as it is.
DO $narrow$
DECLARE
    partition_oid regclass;
BEGIN
    IF to_regclass('public.data_access_logs') IS NOT NULL THEN
        -- Table-level REVOKE also clears any column-level UPDATE grant left by an
        -- earlier revision, such as the retired signature write-back.
        REVOKE UPDATE, TRUNCATE ON public.data_access_logs FROM ue_app;
        FOR partition_oid IN
            SELECT inheritance.inhrelid::regclass
            FROM pg_inherits AS inheritance
            WHERE inheritance.inhparent = 'public.data_access_logs'::regclass
        LOOP
            EXECUTE format('REVOKE ALL ON %s FROM ue_app', partition_oid);
        END LOOP;
    END IF;
    IF to_regclass('public.stored_events') IS NOT NULL THEN
        REVOKE UPDATE, DELETE, TRUNCATE ON public.stored_events FROM ue_app;
        GRANT UPDATE (processed_at, error_count, last_error, status)
            ON public.stored_events TO ue_app;
    END IF;
    IF to_regclass('public.tenants') IS NOT NULL THEN
        REVOKE UPDATE, DELETE, TRUNCATE ON public.tenants FROM ue_app, ue_worker;
        REVOKE INSERT ON public.tenants FROM ue_worker;
    END IF;
    IF to_regclass('public.alembic_version') IS NOT NULL THEN
        REVOKE ALL ON public.alembic_version FROM ue_app, ue_worker;
        GRANT SELECT ON public.alembic_version TO ue_app;
    END IF;
END
$narrow$;
