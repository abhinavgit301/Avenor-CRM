-- Disposable PostgreSQL lab only. The caller must provision separate passwords out of band.
BEGIN;
DO $$
BEGIN
  IF current_database() <> 'snapshot_test_navigation_lab'
    OR current_setting('cluster_name') !~ '^navigation_test_[a-f0-9]{32}$'
    OR current_setting('server_version_num') <> '180006' THEN
    RAISE EXCEPTION 'This script requires the explicitly named disposable PostgreSQL 18.6 lab';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN
    ('navigation_lab_crm', 'navigation_lab_browser', 'navigation_lab_auth',
     'navigation_lab_issuer', 'navigation_lab_worker')) THEN
    RAISE EXCEPTION 'Lab role already exists';
  END IF;
END
$$;

CREATE ROLE navigation_lab_crm LOGIN NOINHERIT;
CREATE ROLE navigation_lab_browser LOGIN NOINHERIT;
CREATE ROLE navigation_lab_auth LOGIN NOINHERIT;
CREATE ROLE navigation_lab_issuer LOGIN NOINHERIT;
CREATE ROLE navigation_lab_worker LOGIN NOINHERIT;

REVOKE CONNECT ON DATABASE snapshot_test_navigation_lab FROM PUBLIC;
GRANT CONNECT ON DATABASE snapshot_test_navigation_lab TO
  navigation_lab_crm, navigation_lab_browser, navigation_lab_auth, navigation_lab_issuer, navigation_lab_worker;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO
  navigation_lab_crm, navigation_lab_browser, navigation_lab_auth, navigation_lab_issuer, navigation_lab_worker;

-- PostgreSQL requires UPDATE privilege for SELECT FOR SHARE. This lab-only
-- column can only be set to false; it is not an application identity field.
ALTER TABLE public.users ADD COLUMN "_navigationLabLock" boolean NOT NULL DEFAULT false CHECK (NOT "_navigationLabLock");
ALTER TABLE public.navigation_browser_credentials ADD COLUMN "_navigationLabLock" boolean NOT NULL DEFAULT false CHECK (NOT "_navigationLabLock");
ALTER TABLE public.navigation_browser_sessions ADD COLUMN "_navigationLabLock" boolean NOT NULL DEFAULT false CHECK (NOT "_navigationLabLock");

GRANT SELECT (id, username, email, password, status) ON public.users TO navigation_lab_auth, navigation_lab_browser;
GRANT SELECT (id, status) ON public.users TO navigation_lab_issuer;
GRANT SELECT (id, status, role, "ccmId", "gmId") ON public.users TO navigation_lab_worker;
GRANT UPDATE ("_navigationLabLock") ON public.users TO navigation_lab_browser, navigation_lab_issuer, navigation_lab_worker;

GRANT SELECT ON public.navigation_browser_credentials, public.navigation_browser_sessions TO
  navigation_lab_browser, navigation_lab_issuer;
GRANT SELECT (id, "userId", "publicKey", "thumbprint", "revokedAt")
  ON public.navigation_browser_credentials TO navigation_lab_worker;
GRANT SELECT (id, "userId", "credentialId", "thumbprint", "keyHash", issuer, audience, purpose, "expiresAt", "revokedAt")
  ON public.navigation_browser_sessions TO navigation_lab_worker;
GRANT UPDATE ("_navigationLabLock") ON public.navigation_browser_credentials, public.navigation_browser_sessions TO
  navigation_lab_browser, navigation_lab_issuer, navigation_lab_worker;
GRANT INSERT (id, "userId", "publicKey", "thumbprint") ON public.navigation_browser_credentials TO navigation_lab_browser;
GRANT SELECT, DELETE ON public.navigation_browser_enrollment_grants TO navigation_lab_browser;
GRANT INSERT (id, "cookieHash", "userId", "credentialId", "thumbprint", "keyHash", issuer, audience, purpose, "expiresAt")
  ON public.navigation_browser_sessions TO navigation_lab_browser;
GRANT UPDATE ("revokedAt") ON public.navigation_browser_sessions TO navigation_lab_browser;

GRANT SELECT ON public.navigation_issuer_challenges TO navigation_lab_issuer, navigation_lab_worker;
GRANT INSERT (id, "sessionId", "userId", "credentialId", "thumbprint", audience, operation, "expiresAt")
  ON public.navigation_issuer_challenges TO navigation_lab_issuer;
GRANT UPDATE ("reservedAt", "requestHash", "issuedAt", "delegationId", "delegationHash")
  ON public.navigation_issuer_challenges TO navigation_lab_issuer;
GRANT INSERT (id, "sessionId", "userId", "credentialId", "thumbprint", audience, operation,
  "tokenHash", "bodyHash", "channelHash", "expiresAt") ON public.navigation_issuer_challenges TO navigation_lab_worker;
GRANT UPDATE ("reservedAt", "requestHash") ON public.navigation_issuer_challenges TO navigation_lab_worker;
GRANT SELECT, INSERT ON public.navigation_consumed_assertions TO navigation_lab_issuer;
GRANT SELECT (id) ON public.navigation_change_journal TO navigation_lab_worker;
GRANT SELECT (id, "ownerId", list) ON public.navigation_contexts TO navigation_lab_worker;
GRANT SELECT ("contextId", "rowId", "customerId", "vehicleId") ON public.navigation_context_entries TO navigation_lab_worker;
GRANT SELECT (id, "customerId", "ccmId") ON public.vehicles TO navigation_lab_worker;
GRANT SELECT (id, "vehicleId", "ccmId", "ownerUserId") ON public.master_call_lists TO navigation_lab_worker;

CREATE FUNCTION public.navigation_lab_restrict_worker_challenge() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF current_user = 'navigation_lab_worker' THEN
    IF NEW.operation NOT IN ('registerLease', 'authorizeMasterRow') THEN
      RAISE EXCEPTION 'Worker cannot change issuer challenges' USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'INSERT' THEN
      IF NEW."reservedAt" IS NOT NULL OR NEW."requestHash" IS NOT NULL OR NEW."issuedAt" IS NOT NULL THEN
        RAISE EXCEPTION 'Worker challenge must start unconsumed' USING ERRCODE = '42501';
      END IF;
    ELSIF OLD."reservedAt" IS NOT NULL OR NEW."reservedAt" IS NULL OR NEW."requestHash" IS NULL THEN
      RAISE EXCEPTION 'Worker challenge consumption is irreversible' USING ERRCODE = '42501';
    END IF;
  ELSIF current_user = 'navigation_lab_issuer' THEN
    IF NEW.operation <> 'issue' THEN
      RAISE EXCEPTION 'Issuer cannot change worker challenges' USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'INSERT' THEN
      IF NEW."reservedAt" IS NOT NULL OR NEW."requestHash" IS NOT NULL OR NEW."issuedAt" IS NOT NULL THEN
        RAISE EXCEPTION 'Issuer challenge must start unconsumed' USING ERRCODE = '42501';
      END IF;
    ELSIF OLD."issuedAt" IS NOT NULL OR
      (OLD."reservedAt" IS NULL AND (NEW."reservedAt" IS NULL OR NEW."requestHash" IS NULL OR NEW."issuedAt" IS NOT NULL)) OR
      (OLD."reservedAt" IS NOT NULL AND (NEW."reservedAt" IS DISTINCT FROM OLD."reservedAt"
        OR NEW."requestHash" IS DISTINCT FROM OLD."requestHash" OR NEW."issuedAt" IS NULL
        OR NEW."delegationId" IS NULL OR NEW."delegationHash" IS NULL)) THEN
      RAISE EXCEPTION 'Issuer challenge consumption is irreversible' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.navigation_lab_restrict_worker_challenge() FROM PUBLIC;
CREATE TRIGGER navigation_lab_restrict_worker_challenge
  BEFORE INSERT OR UPDATE ON public.navigation_issuer_challenges
  FOR EACH ROW EXECUTE FUNCTION public.navigation_lab_restrict_worker_challenge();
COMMIT;
