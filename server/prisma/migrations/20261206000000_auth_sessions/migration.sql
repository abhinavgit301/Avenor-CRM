CREATE TABLE "auth_sessions" (
  "id" UUID PRIMARY KEY,
  "userId" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "expiresAt" TIMESTAMPTZ NOT NULL,
  "revokedAt" TIMESTAMPTZ
);

CREATE INDEX "auth_sessions_expiry_idx" ON "auth_sessions" ("expiresAt");
REVOKE ALL ON "auth_sessions" FROM PUBLIC;
