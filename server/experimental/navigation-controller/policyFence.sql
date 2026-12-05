-- Disposable schema only. Trusted policy administrators must own these tables.
CREATE TABLE public.navigation_policy_principals (
  generation text NOT NULL CHECK (generation ~ '^[0-9a-f]{64}$'),
  principal text NOT NULL,
  blocked boolean NOT NULL DEFAULT false,
  fence bigint NOT NULL DEFAULT 1 CHECK (fence > 0),
  PRIMARY KEY (generation, principal)
);
CREATE TABLE public.navigation_policy_sessions (
  generation text NOT NULL,
  principal text NOT NULL,
  session_id text NOT NULL,
  revoked boolean NOT NULL DEFAULT false,
  PRIMARY KEY (generation, principal, session_id),
  FOREIGN KEY (generation, principal) REFERENCES public.navigation_policy_principals
);
CREATE TABLE public.navigation_policy_rules (
  generation text NOT NULL,
  principal text NOT NULL,
  operation text NOT NULL,
  target text NOT NULL,
  role text NOT NULL,
  scope text,
  allowed boolean NOT NULL,
  PRIMARY KEY (generation, principal, operation, target),
  FOREIGN KEY (generation, principal) REFERENCES public.navigation_policy_principals
);
CREATE TABLE public.navigation_policy_permits (
  id text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{64}$'),
  generation text NOT NULL,
  principal text NOT NULL,
  session_id text NOT NULL,
  request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{64}$'),
  operation text NOT NULL,
  target text NOT NULL,
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  fence bigint NOT NULL CHECK (fence > 0),
  expires_at timestamptz NOT NULL,
  state text NOT NULL CHECK (state IN ('issued', 'revoked', 'consumed')),
  UNIQUE (generation, principal, session_id, request_id),
  FOREIGN KEY (generation, principal, session_id) REFERENCES public.navigation_policy_sessions
);
CREATE TABLE public.navigation_policy_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  generation text NOT NULL,
  principal text NOT NULL,
  session_id text NOT NULL,
  request_id text NOT NULL,
  decision text NOT NULL CHECK (decision IN ('allow', 'deny', 'revoked', 'consumed')),
  permit_id text,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
REVOKE ALL ON public.navigation_policy_principals, public.navigation_policy_sessions,
  public.navigation_policy_rules, public.navigation_policy_permits, public.navigation_policy_audit FROM PUBLIC;

CREATE FUNCTION public.navigation_policy_principal_fence() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.generation <> OLD.generation OR NEW.principal <> OLD.principal THEN
    RAISE EXCEPTION 'Policy principal identity is immutable';
  END IF;
  IF NEW.blocked IS DISTINCT FROM OLD.blocked THEN
    NEW.fence := OLD.fence + 1;
  ELSIF NEW.fence <> OLD.fence AND NEW.fence <> OLD.fence + 1 THEN
    RAISE EXCEPTION 'Policy fence must advance by one';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER navigation_policy_principal_fence BEFORE UPDATE ON public.navigation_policy_principals
FOR EACH ROW EXECUTE FUNCTION public.navigation_policy_principal_fence();

CREATE FUNCTION public.navigation_policy_rule_fence() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.generation <> OLD.generation OR NEW.principal <> OLD.principal) THEN
    RAISE EXCEPTION 'Policy rule identity is immutable';
  END IF;
  UPDATE public.navigation_policy_principals SET fence = fence + 1
  WHERE generation = COALESCE(NEW.generation, OLD.generation)
    AND principal = COALESCE(NEW.principal, OLD.principal);
  IF NOT FOUND THEN RAISE EXCEPTION 'Policy principal is unavailable'; END IF;
  RETURN COALESCE(NEW, OLD);
END
$$;
CREATE TRIGGER navigation_policy_rule_fence BEFORE INSERT OR UPDATE OR DELETE ON public.navigation_policy_rules
FOR EACH ROW EXECUTE FUNCTION public.navigation_policy_rule_fence();

CREATE FUNCTION public.navigation_policy_permit_transition() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'issued' THEN
      RAISE EXCEPTION 'Policy permits must start issued';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.generation, NEW.principal, NEW.session_id, NEW.request_id,
      NEW.operation, NEW.target, NEW.fingerprint, NEW.fence, NEW.expires_at)
     IS DISTINCT FROM
     (OLD.id, OLD.generation, OLD.principal, OLD.session_id, OLD.request_id,
      OLD.operation, OLD.target, OLD.fingerprint, OLD.fence, OLD.expires_at) THEN
    RAISE EXCEPTION 'Policy permit binding is immutable';
  END IF;
  IF NEW.state <> OLD.state AND NOT (OLD.state = 'issued' AND NEW.state IN ('revoked', 'consumed')) THEN
    RAISE EXCEPTION 'Invalid policy permit transition';
  END IF;
  IF NEW.state = 'consumed' AND OLD.state <> 'consumed' THEN
    RAISE EXCEPTION 'Policy consumption unavailable: personnel fencing and independent ledger are required'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER navigation_policy_permit_transition BEFORE INSERT OR UPDATE ON public.navigation_policy_permits
FOR EACH ROW EXECUTE FUNCTION public.navigation_policy_permit_transition();

CREATE FUNCTION public.navigation_policy_session_transition() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Policy sessions cannot be deleted'; END IF;
  IF (NEW.generation, NEW.principal, NEW.session_id)
     IS DISTINCT FROM (OLD.generation, OLD.principal, OLD.session_id)
     OR (OLD.revoked AND NOT NEW.revoked) THEN
    RAISE EXCEPTION 'Invalid policy session transition';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER navigation_policy_session_transition BEFORE UPDATE OR DELETE ON public.navigation_policy_sessions
FOR EACH ROW EXECUTE FUNCTION public.navigation_policy_session_transition();

CREATE FUNCTION public.navigation_policy_lock(p_generation text, p_principal text, p_session text,
  p_operation text, p_target text)
RETURNS TABLE(fence text, role text, scope text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  subject public.navigation_policy_principals%ROWTYPE;
  session_row public.navigation_policy_sessions%ROWTYPE;
  policy_rule public.navigation_policy_rules%ROWTYPE;
BEGIN
  SELECT * INTO subject FROM public.navigation_policy_principals
    WHERE generation = p_generation AND principal = p_principal FOR SHARE;
  IF NOT FOUND OR subject.blocked THEN RETURN; END IF;
  SELECT * INTO session_row FROM public.navigation_policy_sessions
    WHERE generation = p_generation AND principal = p_principal AND session_id = p_session FOR SHARE;
  IF NOT FOUND OR session_row.revoked THEN RETURN; END IF;
  SELECT * INTO policy_rule FROM public.navigation_policy_rules
    WHERE generation = p_generation AND principal = p_principal
      AND operation = p_operation AND target = p_target FOR SHARE;
  IF NOT FOUND OR NOT policy_rule.allowed THEN RETURN; END IF;
  RETURN QUERY SELECT subject.fence::text, policy_rule.role, policy_rule.scope;
END
$$;

CREATE FUNCTION public.navigation_policy_consume(p_id text, p_generation text, p_principal text,
  p_session text, p_request text, p_operation text, p_target text, p_fingerprint text,
  p_fence bigint, p_xid xid8, p_identity_expiry bigint) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  locked record;
BEGIN
  SELECT * INTO locked FROM public.navigation_policy_lock(p_generation, p_principal, p_session, p_operation, p_target);
  IF NOT FOUND OR locked.fence <> p_fence::text THEN RETURN false; END IF;
  UPDATE public.navigation_policy_permits SET state = 'consumed'
  WHERE id = p_id AND generation = p_generation AND principal = p_principal AND session_id = p_session
    AND request_id = p_request AND operation = p_operation AND target = p_target AND fingerprint = p_fingerprint
    AND fence = p_fence AND state = 'issued' AND expires_at > clock_timestamp() + interval '2 seconds'
    AND pg_current_xact_id() = p_xid AND to_timestamp(p_identity_expiry) > clock_timestamp() + interval '2 seconds';
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO public.navigation_policy_audit (generation, principal, session_id, request_id, decision, permit_id)
    VALUES (p_generation, p_principal, p_session, p_request, 'consumed', p_id);
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION public.navigation_policy_lock(text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.navigation_policy_consume(text, text, text, text, text, text, text, text, bigint, xid8, bigint) FROM PUBLIC;
