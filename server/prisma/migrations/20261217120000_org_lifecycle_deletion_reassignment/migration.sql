-- Organizational lifecycle, independent Workshops/CREs, safe deletion, and historical attribution.

ALTER TABLE "workshops"
  ADD COLUMN IF NOT EXISTS "franchiseId" TEXT,
  ALTER COLUMN "gmUserId" DROP NOT NULL;

UPDATE "workshops" w
SET "franchiseId" = u."franchiseId"
FROM "users" u
WHERE w."gmUserId" = u."id"
  AND w."franchiseId" IS NULL
  AND u."franchiseId" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "workshops_franchise_status_name_idx"
  ON "workshops" ("franchiseId", "status", "name");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workshops_franchiseId_fkey') THEN
    ALTER TABLE "workshops"
      ADD CONSTRAINT "workshops_franchiseId_fkey"
      FOREIGN KEY ("franchiseId") REFERENCES "franchises"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

ALTER TABLE "workshops"
  DROP CONSTRAINT IF EXISTS "workshops_gmUserId_fkey";
ALTER TABLE "workshops"
  ADD CONSTRAINT "workshops_gmUserId_fkey"
  FOREIGN KEY ("gmUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "users"
  DROP CONSTRAINT IF EXISTS "users_workshopId_gmId_fkey",
  DROP CONSTRAINT IF EXISTS "users_workshop_requires_gm_chk";

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_workshopId_fkey') THEN
    ALTER TABLE "users"
      ADD CONSTRAINT "users_workshopId_fkey"
      FOREIGN KEY ("workshopId") REFERENCES "workshops"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

-- Enforce same-GM consistency for CCMs assigned to a Workshop when the Workshop has an assigned GM,
-- while permitting GM-less Workshops (after GM deletion) and independent CREs with workshopId.
CREATE OR REPLACE FUNCTION "enforce_ccm_workshop_gm_match"()
RETURNS TRIGGER AS $$
DECLARE
  v_workshop_gm TEXT;
BEGIN
  IF TG_TABLE_NAME = 'users' THEN
    IF NEW."role" = 'CCM' AND NEW."workshopId" IS NOT NULL THEN
      SELECT "gmUserId" INTO v_workshop_gm FROM "workshops" WHERE "id" = NEW."workshopId";
      IF v_workshop_gm IS NOT NULL AND NEW."gmId" IS DISTINCT FROM v_workshop_gm THEN
        RAISE EXCEPTION 'CCM gmId (%) must match Workshop gmUserId (%)', NEW."gmId", v_workshop_gm
          USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'workshops' THEN
    IF NEW."gmUserId" IS NOT NULL AND EXISTS (
      SELECT 1 FROM "users" u
      WHERE u."role" = 'CCM' AND u."workshopId" = NEW."id" AND u."gmId" IS DISTINCT FROM NEW."gmUserId"
    ) THEN
      RAISE EXCEPTION 'Workshop gmUserId (%) conflicts with assigned CCM gmId', NEW."gmUserId"
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "trg_users_ccm_workshop_gm_match" ON "users";
CREATE CONSTRAINT TRIGGER "trg_users_ccm_workshop_gm_match"
  AFTER INSERT OR UPDATE OF "role", "workshopId", "gmId" ON "users"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION "enforce_ccm_workshop_gm_match"();

DROP TRIGGER IF EXISTS "trg_workshops_ccm_gm_match" ON "workshops";
CREATE CONSTRAINT TRIGGER "trg_workshops_ccm_gm_match"
  AFTER UPDATE OF "gmUserId" ON "workshops"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION "enforce_ccm_workshop_gm_match"();

ALTER TABLE "deleted_user_identities"
  ADD COLUMN IF NOT EXISTS "gmId" TEXT,
  ADD COLUMN IF NOT EXISTS "workshopId" TEXT,
  ADD COLUMN IF NOT EXISTS "franchiseId" TEXT;

CREATE INDEX IF NOT EXISTS "deleted_user_identities_workshop_role_idx"
  ON "deleted_user_identities" ("workshopId", "role");
CREATE INDEX IF NOT EXISTS "deleted_user_identities_gm_role_idx"
  ON "deleted_user_identities" ("gmId", "role");

ALTER TABLE "call_logs"
  ALTER COLUMN "customerId" DROP NOT NULL,
  DROP CONSTRAINT IF EXISTS "call_logs_customerId_fkey",
  DROP CONSTRAINT IF EXISTS "call_logs_vehicleId_fkey";
ALTER TABLE "call_logs"
  ADD CONSTRAINT "call_logs_customerId_fkey"
    FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "call_logs_vehicleId_fkey"
    FOREIGN KEY ("vehicleId") REFERENCES "vehicles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "follow_ups"
  ALTER COLUMN "customerId" DROP NOT NULL,
  DROP CONSTRAINT IF EXISTS "follow_ups_customerId_fkey";
ALTER TABLE "follow_ups"
  ADD CONSTRAINT "follow_ups_customerId_fkey"
    FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "appointments"
  DROP CONSTRAINT IF EXISTS "appointments_customerId_fkey",
  DROP CONSTRAINT IF EXISTS "appointments_vehicleId_fkey";
ALTER TABLE "appointments"
  ADD CONSTRAINT "appointments_customerId_fkey"
    FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "appointments_vehicleId_fkey"
    FOREIGN KEY ("vehicleId") REFERENCES "vehicles"("id") ON DELETE SET NULL ON UPDATE CASCADE;
