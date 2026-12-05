-- Candidate upgrade for a closed, drained, disposable database only.
-- The independent controller must initialize the generation before any source writes.
BEGIN;

LOCK TABLE public.navigation_change_journal IN ACCESS EXCLUSIVE MODE;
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
    EXECUTE format('LOCK TABLE ONLY public.%I IN SHARE ROW EXCLUSIVE MODE', source_table);
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = source_table AND c.relkind = 'r'
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhrelid = c.oid OR i.inhparent = c.oid
        )
    ) THEN
      RAISE EXCEPTION 'Navigation journal source % must be a non-inherited, non-partitioned table', source_table;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_trigger t
      WHERE t.tgrelid = format('public.%I', source_table)::regclass
        AND t.tgname = 'navigation_source_change' AND NOT t.tgisinternal
        AND t.tgenabled = 'A' AND t.tgtype = 60
        AND t.tgfoid = 'public.record_navigation_source_change()'::regprocedure
    ) THEN
      RAISE EXCEPTION 'Navigation journal trigger on % is missing or inconsistent', source_table;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_trigger t
      WHERE t.tgrelid = format('public.%I', source_table)::regclass
        AND NOT t.tgisinternal AND t.tgenabled <> 'D'
        AND (t.tgtype & 1) = 0 AND (t.tgtype & 2) = 2
        AND t.tgname::text COLLATE "C" < 'navigation_source_change'
    ) THEN
      RAISE EXCEPTION 'Navigation journal trigger on % would not be the first before-statement trigger', source_table;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM public.navigation_change_journal) THEN
    RAISE EXCEPTION 'Transactional journal upgrade requires an empty journal and a verified new baseline';
  END IF;
END
$$;

CREATE TABLE public.navigation_journal_head (
  singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
  generation TEXT NOT NULL CHECK (generation ~ '^[0-9a-f]{64}$'),
  revision BIGINT NOT NULL CHECK (revision >= 0)
);
REVOKE ALL ON public.navigation_journal_head FROM PUBLIC;
DO $$
DECLARE
  function_owner TEXT;
BEGIN
  SELECT pg_get_userbyid(proowner) INTO STRICT function_owner
    FROM pg_catalog.pg_proc WHERE oid = 'public.record_navigation_source_change()'::regprocedure;
  IF function_owner = current_user OR pg_has_role(function_owner, current_user, 'MEMBER') THEN
    RAISE EXCEPTION 'Navigation journal trigger owner must be separate from the head owner';
  END IF;
  EXECUTE format('GRANT SELECT, UPDATE (revision) ON public.navigation_journal_head TO %I', function_owner);
END
$$;

ALTER TABLE public.navigation_change_journal
  ADD COLUMN generation TEXT NOT NULL CHECK (generation ~ '^[0-9a-f]{64}$'),
  ADD COLUMN revision BIGINT NOT NULL CHECK (revision > 0),
  ADD CONSTRAINT navigation_change_journal_generation_revision_key UNIQUE (generation, revision);

CREATE OR REPLACE FUNCTION public.record_navigation_source_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  current_generation TEXT;
  next_revision BIGINT;
BEGIN
  IF current_setting('navigation.source_write_prohibited', true) = 'on' THEN
    RAISE EXCEPTION 'Navigation snapshot transactions cannot write source tables.';
  END IF;
  UPDATE public.navigation_journal_head
    SET revision = revision + 1
    WHERE singleton
    RETURNING generation, revision INTO current_generation, next_revision;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Navigation journal generation is not initialized';
  END IF;
  INSERT INTO public.navigation_change_journal ("transactionId", "sourceTable", generation, revision)
    VALUES (pg_current_xact_id(), TG_TABLE_NAME, current_generation, next_revision);
  RETURN NULL;
END
$$;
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
    EXECUTE format('DROP TRIGGER navigation_source_change ON public.%I', source_table);
    EXECUTE format(
      'CREATE TRIGGER navigation_source_change BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.record_navigation_source_change()',
      source_table
    );
    EXECUTE format('ALTER TABLE public.%I ENABLE ALWAYS TRIGGER navigation_source_change', source_table);
  END LOOP;
END
$$;
COMMIT;
