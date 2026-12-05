-- Disposable proof-service schema; not a production migration or privilege configuration.
CREATE TABLE public.navigation_proof_challenges (
  challenge text PRIMARY KEY CHECK (challenge ~ '^[A-Za-z0-9_-]{43}$'),
  binding_hash text NOT NULL CHECK (binding_hash ~ '^[0-9a-f]{64}$'),
  purpose text NOT NULL CHECK (purpose IN ('executor', 'worker')),
  principal text NOT NULL CHECK (length(principal) BETWEEN 1 AND 255),
  expires_at timestamptz NOT NULL,
  reserved_at timestamptz,
  request_hash text CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  reserved_xid xid8,
  executor_xid xid8,
  binding_xid xid8,
  execution_verified_at timestamptz,
  CHECK ((reserved_at IS NULL AND request_hash IS NULL AND reserved_xid IS NULL)
      OR (reserved_at IS NOT NULL AND request_hash IS NOT NULL AND reserved_xid IS NOT NULL)),
  CHECK ((executor_xid IS NULL AND binding_xid IS NULL)
      OR (executor_xid IS NOT NULL AND binding_xid IS NOT NULL AND reserved_at IS NOT NULL)),
  CHECK (execution_verified_at IS NULL OR executor_xid IS NOT NULL)
);

CREATE TABLE public.navigation_proof_nonces (
  generation text NOT NULL CHECK (generation ~ '^[0-9a-f]{64}$'),
  thumbprint text NOT NULL CHECK (thumbprint ~ '^[A-Za-z0-9_-]{43}$'),
  nonce text NOT NULL CHECK (nonce ~ '^[A-Za-z0-9_-]{43}$'),
  PRIMARY KEY (generation, thumbprint, nonce)
);
