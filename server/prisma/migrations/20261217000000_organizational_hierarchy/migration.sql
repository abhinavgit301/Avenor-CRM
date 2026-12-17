-- Additive migration for Franchise -> GM -> Workshop -> CCM -> CRE hierarchy.
-- Existing GMs (franchiseId = NULL) and CCMs (workshopId = NULL) remain preserved as unresolved
-- until explicitly reconciled by an Admin (or owning GM for Workshops) via the UI/API.

CREATE TABLE IF NOT EXISTS "franchises" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "location" TEXT,
  "address" TEXT,
  "contactName" TEXT,
  "contactPhone" TEXT,
  "contactEmail" TEXT,
  "status" TEXT NOT NULL DEFAULT 'active',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "franchises_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "franchises_status_name_idx"
  ON "franchises" ("status", "name");

CREATE TABLE IF NOT EXISTS "workshops" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "location" TEXT,
  "address" TEXT,
  "contactName" TEXT,
  "contactPhone" TEXT,
  "contactEmail" TEXT,
  "gmUserId" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'active',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "workshops_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "workshops_gmUserId_fkey"
    FOREIGN KEY ("gmUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "workshops_id_gmUserId_key"
  ON "workshops" ("id", "gmUserId");

CREATE INDEX IF NOT EXISTS "workshops_gm_status_name_idx"
  ON "workshops" ("gmUserId", "status", "name");

ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "franchiseId" TEXT,
  ADD COLUMN IF NOT EXISTS "workshopId" TEXT;

CREATE INDEX IF NOT EXISTS "users_franchise_idx"
  ON "users" ("franchiseId");

CREATE INDEX IF NOT EXISTS "users_workshop_idx"
  ON "users" ("workshopId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'users_franchiseId_fkey'
  ) THEN
    ALTER TABLE "users"
      ADD CONSTRAINT "users_franchiseId_fkey"
      FOREIGN KEY ("franchiseId") REFERENCES "franchises"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'users_workshopId_gmId_fkey'
  ) THEN
    ALTER TABLE "users"
      ADD CONSTRAINT "users_workshopId_gmId_fkey"
      FOREIGN KEY ("workshopId", "gmId") REFERENCES "workshops"("id", "gmUserId") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'users_workshop_requires_gm_chk'
  ) THEN
    ALTER TABLE "users"
      ADD CONSTRAINT "users_workshop_requires_gm_chk"
      CHECK ("workshopId" IS NULL OR "gmId" IS NOT NULL);
  END IF;
END $$;
