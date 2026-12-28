-- Narrows the table-wide runtime grants for the append-only and registry tables.
-- ue_app cannot rewrite audit rows, rewrite or delete event-store rows, remove
-- or rename audit chain heads, change tenant rows, or write the migration
-- ledger:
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
--   audit_chain_heads INSERT, SELECT and, for the runtime roles, UPDATE of the
--                     mark itself. No DELETE or TRUNCATE: a removed mark would
--                     hide a shortened chain. A trigger of the migration also
--                     ties every write to a record of the same transaction.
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
-- second application. Each block applies only when its relation is present and
-- its role exists (a hand-provisioned database may hold ue_app alone). The file
-- fails with SQLSTATE UE001 when a runtime login runs it, or keeps a privilege
-- that the blocks take away (REVOKE only warns about a grant it cannot remove).
-- Keep this a single statement without psql commands: the application sends the
-- file to the server as it is.
DO $narrow$
DECLARE
    partition_oid regclass;
    app oid := to_regrole('ue_app');
    worker oid := to_regrole('ue_worker');
    held text;
BEGIN
    IF current_user IN ('ue_app', 'ue_worker') THEN
        RAISE EXCEPTION 'runtime grants cannot be narrowed: this runs as the runtime login %; run migrations and partition maintenance as the schema owner (ue_migrator)', current_user
            USING ERRCODE = 'UE001';
    END IF;
    IF app IS NOT NULL AND to_regclass('public.data_access_logs') IS NOT NULL THEN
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
    IF app IS NOT NULL AND to_regclass('public.stored_events') IS NOT NULL THEN
        REVOKE UPDATE, DELETE, TRUNCATE ON public.stored_events FROM ue_app;
        GRANT UPDATE (processed_at, error_count, last_error, status)
            ON public.stored_events TO ue_app;
    END IF;
    IF to_regclass('public.audit_chain_heads') IS NOT NULL THEN
        IF app IS NOT NULL THEN
            REVOKE UPDATE, DELETE, TRUNCATE ON public.audit_chain_heads FROM ue_app;
            GRANT UPDATE (last_sequence, last_hash, signature)
                ON public.audit_chain_heads TO ue_app;
        END IF;
        IF worker IS NOT NULL THEN
            REVOKE UPDATE, DELETE, TRUNCATE ON public.audit_chain_heads FROM ue_worker;
            GRANT UPDATE (last_sequence, last_hash, signature)
                ON public.audit_chain_heads TO ue_worker;
        END IF;
    END IF;
    IF to_regclass('public.tenants') IS NOT NULL THEN
        IF app IS NOT NULL THEN
            REVOKE UPDATE, DELETE, TRUNCATE ON public.tenants FROM ue_app;
        END IF;
        IF worker IS NOT NULL THEN
            REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.tenants FROM ue_worker;
        END IF;
    END IF;
    IF to_regclass('public.alembic_version') IS NOT NULL THEN
        IF app IS NOT NULL THEN
            REVOKE ALL ON public.alembic_version FROM ue_app;
            GRANT SELECT ON public.alembic_version TO ue_app;
        END IF;
        IF worker IS NOT NULL THEN
            REVOKE ALL ON public.alembic_version FROM ue_worker;
        END IF;
    END IF;
    -- A membership, a superuser attribute or another grantor leaves a privilege
    -- in place without any error. A missing role or relation yields NULL here.
    SELECT string_agg(DISTINCT kept.what, ', ' ORDER BY kept.what) INTO held
    FROM (
        SELECT format('%s on %s', rule.login, rule.relation) AS what
        FROM (VALUES
            ('ue_app', app, 'public.data_access_logs', 'TRUNCATE'),
            ('ue_app', app, 'public.stored_events', 'UPDATE, DELETE, TRUNCATE'),
            ('ue_app', app, 'public.audit_chain_heads', 'UPDATE, DELETE, TRUNCATE'),
            ('ue_worker', worker, 'public.audit_chain_heads', 'UPDATE, DELETE, TRUNCATE'),
            ('ue_app', app, 'public.tenants', 'UPDATE, DELETE, TRUNCATE'),
            ('ue_worker', worker, 'public.tenants', 'INSERT, UPDATE, DELETE, TRUNCATE'),
            ('ue_app', app, 'public.alembic_version', 'INSERT, UPDATE, DELETE, TRUNCATE'),
            ('ue_worker', worker, 'public.alembic_version', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
        ) AS rule(login, role_oid, relation, privileges)
        WHERE has_table_privilege(rule.role_oid, to_regclass(rule.relation)::oid, rule.privileges)
        UNION ALL
        SELECT 'ue_app on public.data_access_logs'
        WHERE has_any_column_privilege(app, to_regclass('public.data_access_logs')::oid, 'UPDATE')
        UNION ALL
        SELECT format('ue_app on %s', inheritance.inhrelid::regclass)
        FROM pg_inherits AS inheritance
        WHERE inheritance.inhparent = to_regclass('public.data_access_logs')
          AND has_table_privilege(app, inheritance.inhrelid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
        UNION ALL
        SELECT format('ue_app on public.stored_events.%s', attribute.attname)
        FROM pg_attribute AS attribute
        WHERE attribute.attrelid = to_regclass('public.stored_events')
          AND attribute.attnum > 0 AND NOT attribute.attisdropped
          AND attribute.attname NOT IN ('processed_at', 'error_count', 'last_error', 'status')
          AND has_column_privilege(app, attribute.attrelid, attribute.attnum, 'UPDATE')
        UNION ALL
        SELECT format('%s on public.audit_chain_heads.%s', login.name, attribute.attname)
        FROM (VALUES ('ue_app', app), ('ue_worker', worker)) AS login(name, role_oid)
        CROSS JOIN pg_attribute AS attribute
        WHERE attribute.attrelid = to_regclass('public.audit_chain_heads')
          AND attribute.attname IN ('aggregate_type', 'aggregate_id')
          AND has_column_privilege(login.role_oid, attribute.attrelid, attribute.attnum, 'UPDATE')
    ) AS kept;
    IF held IS NOT NULL THEN
        RAISE EXCEPTION 'runtime grants cannot be narrowed, these stay: %. Remove the membership, superuser attribute or grant that gives them', held
            USING ERRCODE = 'UE001';
    END IF;
END
$narrow$;
