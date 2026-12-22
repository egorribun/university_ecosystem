-- Read grants of ue_backup in one database. Included by bootstrap-backup-role.sql,
-- connected to that database.
--
-- Required psql variable: backup_object_owner, the role that creates the
-- objects of this database after the roles job has run.
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '60s';
SELECT pg_advisory_xact_lock(1868911986, 1);

-- Converge on every start: revoke, then grant exactly what a dump reads.
SELECT format(grant_statement.template, namespace.nspname)
FROM pg_namespace AS namespace
CROSS JOIN (
    VALUES
        (1, 'REVOKE ALL ON SCHEMA %I FROM ue_backup'),
        (2, 'REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM ue_backup'),
        (3, 'REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM ue_backup'),
        (4, 'GRANT USAGE ON SCHEMA %I TO ue_backup'),
        (5, 'GRANT SELECT ON ALL TABLES IN SCHEMA %I TO ue_backup'),
        (6, 'GRANT SELECT ON ALL SEQUENCES IN SCHEMA %I TO ue_backup')
) AS grant_statement(step, template)
WHERE namespace.nspname !~ '^pg_' AND namespace.nspname <> 'information_schema'
ORDER BY namespace.nspname, grant_statement.step
\gexec

ALTER DEFAULT PRIVILEGES FOR ROLE :"backup_object_owner" REVOKE ALL ON TABLES FROM ue_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE :"backup_object_owner" REVOKE ALL ON SEQUENCES FROM ue_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE :"backup_object_owner" REVOKE ALL ON SCHEMAS FROM ue_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE :"backup_object_owner" GRANT SELECT ON TABLES TO ue_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE :"backup_object_owner" GRANT SELECT ON SEQUENCES TO ue_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE :"backup_object_owner" GRANT USAGE ON SCHEMAS TO ue_backup;

-- Fail closed on any effective write privilege, wherever it came from (for
-- example a grant to PUBLIC that an operator added).
DO $guard$
BEGIN
    IF has_database_privilege('ue_backup', current_database(), 'CREATE,TEMPORARY')
       OR EXISTS (
           SELECT 1 FROM pg_namespace
           WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'
             AND has_schema_privilege('ue_backup', oid, 'CREATE')
       )
       OR EXISTS (
           SELECT 1 FROM pg_class AS relation
           JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
           WHERE namespace.nspname !~ '^pg_' AND namespace.nspname <> 'information_schema'
             AND CASE
                 WHEN relation.relkind IN ('r', 'p', 'v', 'm', 'f') THEN
                     has_table_privilege('ue_backup', relation.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
                     OR has_any_column_privilege('ue_backup', relation.oid, 'INSERT,UPDATE,REFERENCES')
                 WHEN relation.relkind = 'S' THEN
                     has_sequence_privilege('ue_backup', relation.oid, 'USAGE,UPDATE')
                 ELSE false
             END
       )
    THEN
        RAISE EXCEPTION 'The backup role has an unexpected write privilege';
    END IF;
END
$guard$;
COMMIT;
