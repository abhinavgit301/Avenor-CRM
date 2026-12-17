-- Workshop-level operational import bucket and immutable ImportBatch organizational attribution snapshots.

ALTER TABLE "workshops"
  ADD COLUMN IF NOT EXISTS "operationalCcmId" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "workshops_operationalCcmId_key"
  ON "workshops" ("operationalCcmId");

ALTER TABLE "import_batches"
  ADD COLUMN IF NOT EXISTS "franchiseId" TEXT,
  ADD COLUMN IF NOT EXISTS "workshopId" TEXT,
  ADD COLUMN IF NOT EXISTS "gmIdSnapshot" TEXT,
  ADD COLUMN IF NOT EXISTS "franchiseNameSnapshot" TEXT,
  ADD COLUMN IF NOT EXISTS "workshopNameSnapshot" TEXT,
  ADD COLUMN IF NOT EXISTS "gmNameSnapshot" TEXT,
  ADD COLUMN IF NOT EXISTS "ccmNameSnapshot" TEXT;

CREATE INDEX IF NOT EXISTS "import_batches_workshopId_createdAt_idx"
  ON "import_batches" ("workshopId", "createdAt");

CREATE INDEX IF NOT EXISTS "import_batches_franchiseId_createdAt_idx"
  ON "import_batches" ("franchiseId", "createdAt");
