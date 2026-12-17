-- Preserve customer & vehicle context on retained CallLog and FollowUp rows after Workshop deletion.

ALTER TABLE "call_logs"
  ADD COLUMN IF NOT EXISTS "customerNameSnapshot" TEXT,
  ADD COLUMN IF NOT EXISTS "customerMobileSnapshot" TEXT,
  ADD COLUMN IF NOT EXISTS "vehicleVinSnapshot" TEXT;

ALTER TABLE "follow_ups"
  ADD COLUMN IF NOT EXISTS "customerNameSnapshot" TEXT,
  ADD COLUMN IF NOT EXISTS "customerMobileSnapshot" TEXT,
  ADD COLUMN IF NOT EXISTS "vehicleVinSnapshot" TEXT;
