-- Disposable PostgreSQL 18.6 journal test cluster only.
BEGIN;
DO $$
BEGIN
  IF current_database() NOT IN ('snapshot_test_navigation_journal_security', 'lh_import_rollback_test')
    OR current_setting('cluster_name') !~ '^navigation_test_[a-f0-9]{32}$'
    OR current_setting('server_version_num') <> '180006' THEN
    RAISE EXCEPTION 'This script requires the explicitly named disposable PostgreSQL 18.6 journal lab';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN (
    'nav_journal_lab_owner', 'nav_journal_lab_store', 'nav_journal_lab_enforcer',
    'nav_journal_lab_runtime', 'nav_journal_lab_builder', 'nav_journal_lab_issuer',
    'nav_journal_lab_migrator'
  )) THEN
    RAISE EXCEPTION 'A journal lab role already exists';
  END IF;
END
$$;

CREATE ROLE nav_journal_lab_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE ROLE nav_journal_lab_store NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE ROLE nav_journal_lab_enforcer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE ROLE nav_journal_lab_runtime LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE ROLE nav_journal_lab_builder LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE ROLE nav_journal_lab_issuer LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE ROLE nav_journal_lab_migrator LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;

GRANT nav_journal_lab_enforcer TO nav_journal_lab_owner WITH INHERIT TRUE, SET FALSE, ADMIN FALSE;
GRANT nav_journal_lab_owner TO nav_journal_lab_migrator WITH INHERIT FALSE, SET TRUE, ADMIN FALSE;
DO $$
BEGIN
  EXECUTE format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC', current_database());
  EXECUTE format(
    'GRANT CONNECT ON DATABASE %I TO nav_journal_lab_runtime, nav_journal_lab_builder, nav_journal_lab_issuer, nav_journal_lab_migrator',
    current_database()
  );
END
$$;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO nav_journal_lab_owner, nav_journal_lab_enforcer,
  nav_journal_lab_runtime, nav_journal_lab_builder, nav_journal_lab_issuer, nav_journal_lab_migrator;

ALTER TABLE public.navigation_change_journal OWNER TO nav_journal_lab_store;
REVOKE ALL ON public.navigation_change_journal FROM PUBLIC;
GRANT INSERT ON public.navigation_change_journal TO nav_journal_lab_enforcer;
GRANT SELECT ON public.navigation_change_journal TO nav_journal_lab_builder;
ALTER FUNCTION public.record_navigation_source_change() OWNER TO nav_journal_lab_owner;
REVOKE ALL ON FUNCTION public.record_navigation_source_change() FROM PUBLIC;

DO $$
DECLARE
  source_table TEXT;
BEGIN
  FOREACH source_table IN ARRAY ARRAY[
    'users', 'customers', 'physical_vehicles', 'vehicles', 'master_call_lists',
    'allocations', 'workshop_visits', 'free_service_milestones', 'call_logs',
    'follow_ups', 'appointments', 'monthly_customer_datasets', 'monthly_customer_data_entries'
  ]
  LOOP
    EXECUTE format('ALTER TABLE public.%I OWNER TO nav_journal_lab_owner', source_table);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON public.%I TO nav_journal_lab_runtime', source_table);
    EXECUTE format('GRANT SELECT ON public.%I TO nav_journal_lab_builder', source_table);
  END LOOP;
END
$$;
GRANT SELECT ON public.users TO nav_journal_lab_issuer;
COMMIT;
