-- Additive migration for strict GM isolation & per-GM Vehicle lifecycle state.
-- Old PhysicalVehicle lifecycle columns (deactivatedAt, deactivatedReason, transferStatus)
-- are intentionally retained for backward compatibility and non-destructive rollback.

CREATE INDEX IF NOT EXISTS "users_role_gm_status_ccm_idx"
  ON "users" ("role", "gmId", "status", "ccmId");

ALTER TABLE "vehicles"
  ADD COLUMN IF NOT EXISTS "deactivatedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "deactivatedReason" "DeactivationReason",
  ADD COLUMN IF NOT EXISTS "transferStatus" "TransferStatus" NOT NULL DEFAULT 'NOT_APPLICABLE';

CREATE INDEX IF NOT EXISTS "vehicles_ccm_lifecycle_idx"
  ON "vehicles" ("ccmId", "status", "deactivatedAt", "transferStatus");

CREATE INDEX IF NOT EXISTS "vehicles_deactivated_transfer_idx"
  ON "vehicles" ("deactivatedAt", "transferStatus");

-- Backfill Vehicle lifecycle fields deterministically from the latest non-reversed
-- accepted deactivation ticket per vehicleId so historical per-CCM/per-GM deactivated
-- and pending-transfer vehicles retain their authoritative state without cross-GM leakage.
WITH latest_accepted_ticket AS (
  SELECT DISTINCT ON (t."vehicleId")
    t."vehicleId",
    t."reason",
    t."transferStatus",
    COALESCE(t."decisionAt", pv."deactivatedAt") AS "effectiveDeactivatedAt"
  FROM "vehicle_deactivation_tickets" t
  JOIN "physical_vehicles" pv ON pv."id" = t."physicalVehicleId"
  WHERE t."status" = 'ACCEPTED'
    AND t."reversedAt" IS NULL
  ORDER BY
    t."vehicleId",
    COALESCE(t."confirmedAt", t."decisionAt", t."createdAt") DESC,
    t."ticketNumber" DESC,
    t."id" DESC
)
UPDATE "vehicles" v
SET
  "deactivatedAt" = CASE
    WHEN lt."reason" IN ('CAR_SCRAPPED', 'OTHER') THEN lt."effectiveDeactivatedAt"
    ELSE NULL
  END,
  "deactivatedReason" = CASE
    WHEN lt."reason" IN ('CAR_SCRAPPED', 'OTHER') THEN lt."reason"
    ELSE NULL
  END,
  "transferStatus" = CASE
    WHEN lt."reason" IN ('CAR_SCRAPPED', 'OTHER') THEN 'NOT_APPLICABLE'::"TransferStatus"
    WHEN lt."reason" = 'CAR_SOLD' AND lt."transferStatus" = 'PENDING' THEN 'PENDING'::"TransferStatus"
    WHEN lt."transferStatus" = 'CONFIRMED' THEN 'CONFIRMED'::"TransferStatus"
    ELSE v."transferStatus"
  END
FROM latest_accepted_ticket lt
WHERE lt."vehicleId" = v."id";
