-- Pending approval; not a production migration or deployment instruction.
CREATE TABLE public.auth_sessions (
  id UUID PRIMARY KEY,
  "userId" TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  "expiresAt" TIMESTAMPTZ NOT NULL,
  "revokedAt" TIMESTAMPTZ
);
CREATE INDEX auth_sessions_expiry_idx ON public.auth_sessions ("expiresAt");
REVOKE ALL ON public.auth_sessions FROM PUBLIC;
