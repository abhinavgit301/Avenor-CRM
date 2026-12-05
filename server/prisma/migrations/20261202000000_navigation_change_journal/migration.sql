BEGIN;

CREATE TABLE "public"."navigation_change_journal" (
  "id" BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "transactionId" xid8 NOT NULL,
  "sourceTable" TEXT NOT NULL
);

CREATE INDEX "navigation_change_journal_transaction_id_idx"
  ON "public"."navigation_change_journal" ("transactionId");

REVOKE ALL ON "public"."navigation_change_journal" FROM PUBLIC;

CREATE TABLE "public"."navigation_consumed_assertions" (
  "tokenId" UUID PRIMARY KEY,
  "consumedAt" TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

REVOKE ALL ON "public"."navigation_consumed_assertions" FROM PUBLIC;

CREATE TABLE "public"."navigation_journal_leases" (
  "id" UUID PRIMARY KEY,
  "fence" UUID NOT NULL,
  "incarnation" TEXT NOT NULL CHECK ("incarnation" ~ '^[0-9a-f]{64}$'),
  "authorityRevision" TEXT NOT NULL CHECK ("authorityRevision" ~ '^[0-9a-f]{64}$'),
  "registrationXid" xid8 NOT NULL,
  "expiresAt" TIMESTAMPTZ NOT NULL,
  "releasedAt" TIMESTAMPTZ,
  "snapshot" pg_snapshot,
  UNIQUE ("id", "incarnation", "authorityRevision")
);

CREATE INDEX "navigation_journal_leases_expiry_idx"
  ON "public"."navigation_journal_leases" ("expiresAt", "id");

REVOKE ALL ON "public"."navigation_journal_leases" FROM PUBLIC;

CREATE TABLE "public"."navigation_contexts" (
  "id" UUID PRIMARY KEY,
  "leaseId" UUID NOT NULL UNIQUE,
  "incarnation" TEXT NOT NULL CHECK ("incarnation" ~ '^[0-9a-f]{64}$'),
  "authorityRevision" TEXT NOT NULL CHECK ("authorityRevision" ~ '^[0-9a-f]{64}$'),
  "ownerId" TEXT NOT NULL CHECK (octet_length("ownerId") BETWEEN 1 AND 1024),
  "list" TEXT NOT NULL CHECK ("list" IN ('master', 'due_6_month', 'due_1_year', 'free_service', 'warranty')),
  "anchorKey" BYTEA NOT NULL CHECK (octet_length("anchorKey") = 32),
  "state" TEXT NOT NULL DEFAULT 'building' CHECK ("state" = 'building'),
  "buildExpiresAt" TIMESTAMPTZ NOT NULL,
  "builtAt" TIMESTAMPTZ,
  "buildSnapshot" pg_snapshot,
  "rowCount" INTEGER NOT NULL DEFAULT 0 CHECK ("rowCount" BETWEEN 0 AND 100000),
  "logicalBytes" INTEGER NOT NULL DEFAULT 0 CHECK ("logicalBytes" BETWEEN 0 AND 16777216),
  CHECK (("builtAt" IS NULL) = ("buildSnapshot" IS NULL)),
  FOREIGN KEY ("leaseId", "incarnation", "authorityRevision")
    REFERENCES "public"."navigation_journal_leases" ("id", "incarnation", "authorityRevision") ON DELETE CASCADE
);

CREATE INDEX "navigation_contexts_owner_idx" ON "public"."navigation_contexts" ("ownerId");
REVOKE ALL ON "public"."navigation_contexts" FROM PUBLIC;

CREATE TABLE "public"."navigation_context_entries" (
  "contextId" UUID NOT NULL REFERENCES "public"."navigation_contexts" ("id") ON DELETE CASCADE,
  "ordinal" INTEGER NOT NULL CHECK ("ordinal" BETWEEN 0 AND 99999),
  "anchorHash" BYTEA NOT NULL CHECK (octet_length("anchorHash") = 32),
  "rowId" TEXT NOT NULL CHECK (octet_length("rowId") BETWEEN 1 AND 1024),
  "customerId" TEXT CHECK ("customerId" IS NULL OR octet_length("customerId") BETWEEN 1 AND 1024),
  "vehicleId" TEXT CHECK ("vehicleId" IS NULL OR octet_length("vehicleId") BETWEEN 1 AND 1024),
  "milestoneId" TEXT CHECK ("milestoneId" IS NULL OR octet_length("milestoneId") BETWEEN 1 AND 1024),
  PRIMARY KEY ("contextId", "ordinal"),
  UNIQUE ("contextId", "rowId"),
  UNIQUE ("contextId", "anchorHash")
);

REVOKE ALL ON "public"."navigation_context_entries" FROM PUBLIC;

CREATE FUNCTION "public"."record_navigation_source_change"()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF current_setting('navigation.source_write_prohibited', true) = 'on' THEN
    RAISE EXCEPTION 'Navigation snapshot transactions cannot write source tables.';
  END IF;
  INSERT INTO "public"."navigation_change_journal" ("transactionId", "sourceTable")
  VALUES (pg_current_xact_id(), TG_TABLE_NAME);
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION "public"."record_navigation_source_change"() FROM PUBLIC;

DO $$
DECLARE
  source_table TEXT;
BEGIN
  FOREACH source_table IN ARRAY ARRAY[
    'users',
    'customers',
    'physical_vehicles',
    'vehicles',
    'master_call_lists',
    'allocations',
    'workshop_visits',
    'free_service_milestones',
    'call_logs',
    'follow_ups',
    'appointments',
    'monthly_customer_datasets',
    'monthly_customer_data_entries'
  ]
  LOOP
    EXECUTE format('LOCK TABLE ONLY public.%I IN SHARE ROW EXCLUSIVE MODE', source_table);
    IF EXISTS (
      SELECT 1
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = source_table
        AND (c.relkind <> 'r' OR EXISTS (
          SELECT 1 FROM pg_catalog.pg_inherits i
          WHERE i.inhrelid = c.oid OR i.inhparent = c.oid
        ))
    ) THEN
      RAISE EXCEPTION 'Navigation journal source % must be a non-inherited, non-partitioned table', source_table;
    END IF;
    EXECUTE format(
      'CREATE TRIGGER navigation_source_change AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.record_navigation_source_change()',
      source_table
    );
    EXECUTE format(
      'ALTER TABLE public.%I ENABLE ALWAYS TRIGGER navigation_source_change',
      source_table
    );
  END LOOP;
END;
$$;

COMMIT;
