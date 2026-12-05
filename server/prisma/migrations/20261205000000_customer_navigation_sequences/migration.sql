CREATE TABLE "customer_navigation_sequences" (
  "tokenHash" TEXT PRIMARY KEY CHECK ("tokenHash" ~ '^[0-9a-f]{64}$'),
  "ownerId" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "list" TEXT NOT NULL CHECK ("list" IN ('master', 'due_6_month', 'due_1_year', 'free_service', 'warranty')),
  "scope" JSONB NOT NULL,
  "filters" JSONB NOT NULL,
  "entries" JSONB NOT NULL CHECK (jsonb_typeof("entries") = 'array'),
  "position" INTEGER NOT NULL CHECK ("position" >= 0 AND "position" < jsonb_array_length("entries")),
  "version" BIGINT NOT NULL DEFAULT 0 CHECK ("version" >= 0),
  "expiresAt" TIMESTAMPTZ NOT NULL
);

CREATE INDEX "customer_navigation_sequences_expiry_idx"
  ON "customer_navigation_sequences" ("expiresAt");
CREATE INDEX "customer_navigation_sequences_owner_idx"
  ON "customer_navigation_sequences" ("ownerId");

REVOKE ALL ON "customer_navigation_sequences" FROM PUBLIC;
