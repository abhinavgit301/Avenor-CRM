-- Experimental only. Operators verify identity and deliver enrollment codes independently.
CREATE TABLE public.navigation_browser_credentials (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{16,128}$'),
  "userId" text NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  "publicKey" text NOT NULL,
  "thumbprint" text NOT NULL UNIQUE CHECK ("thumbprint" ~ '^[A-Za-z0-9_-]{43}$'),
  "enrolledAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "revokedAt" timestamptz
);
REVOKE ALL ON public.navigation_browser_credentials FROM PUBLIC;

CREATE TABLE public.navigation_browser_enrollment_grants (
  "codeHash" text PRIMARY KEY CHECK ("codeHash" ~ '^[a-f0-9]{64}$'),
  "userId" text NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  "expiresAt" timestamptz NOT NULL,
  "issuedAt" timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE UNIQUE INDEX navigation_browser_enrollment_grants_user_idx
  ON public.navigation_browser_enrollment_grants ("userId");
REVOKE ALL ON public.navigation_browser_enrollment_grants FROM PUBLIC;

CREATE TABLE public.navigation_browser_sessions (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{43}$'),
  "cookieHash" text NOT NULL UNIQUE CHECK ("cookieHash" ~ '^[a-f0-9]{64}$'),
  "userId" text NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  "credentialId" text NOT NULL REFERENCES public.navigation_browser_credentials(id) ON DELETE CASCADE,
  "thumbprint" text NOT NULL CHECK ("thumbprint" ~ '^[A-Za-z0-9_-]{43}$'),
  "keyHash" text NOT NULL CHECK ("keyHash" ~ '^[a-f0-9]{64}$'),
  issuer text NOT NULL,
  audience text NOT NULL,
  purpose text NOT NULL CHECK (purpose = 'navigation-delegation'),
  "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "expiresAt" timestamptz NOT NULL,
  "revokedAt" timestamptz
);
REVOKE ALL ON public.navigation_browser_sessions FROM PUBLIC;

CREATE TABLE public.navigation_issuer_challenges (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{43}$'),
  "sessionId" text NOT NULL REFERENCES public.navigation_browser_sessions(id),
  "userId" text NOT NULL,
  "credentialId" text NOT NULL,
  "thumbprint" text NOT NULL,
  audience text NOT NULL,
  operation text NOT NULL CHECK (operation IN ('issue', 'registerLease', 'authorizeMasterRow')),
  "tokenHash" text CHECK ("tokenHash" ~ '^[a-f0-9]{64}$'),
  "bodyHash" text CHECK ("bodyHash" ~ '^[a-f0-9]{64}$'),
  "channelHash" text CHECK ("channelHash" ~ '^[a-f0-9]{64}$'),
  "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "expiresAt" timestamptz NOT NULL,
  "revokedAt" timestamptz,
  "reservedAt" timestamptz,
  "requestHash" text CHECK ("requestHash" ~ '^[a-f0-9]{64}$'),
  "issuedAt" timestamptz,
  "delegationId" uuid,
  "delegationHash" text CHECK ("delegationHash" ~ '^[a-f0-9]{64}$'),
  CHECK (("reservedAt" IS NULL) = ("requestHash" IS NULL)),
  CHECK ((operation = 'issue' AND "tokenHash" IS NULL AND "bodyHash" IS NULL AND "channelHash" IS NULL)
    OR (operation <> 'issue' AND "tokenHash" IS NOT NULL AND "bodyHash" IS NOT NULL AND "channelHash" IS NOT NULL)),
  CHECK (("issuedAt" IS NULL AND "delegationId" IS NULL AND "delegationHash" IS NULL)
    OR ("reservedAt" IS NOT NULL AND "issuedAt" IS NOT NULL AND "delegationId" IS NOT NULL AND "delegationHash" IS NOT NULL))
);
REVOKE ALL ON public.navigation_issuer_challenges FROM PUBLIC;
