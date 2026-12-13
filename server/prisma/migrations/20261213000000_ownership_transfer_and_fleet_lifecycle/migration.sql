BEGIN;

CREATE TYPE "TransferStatus" AS ENUM ('PENDING', 'CONFIRMED', 'NOT_APPLICABLE');

ALTER TABLE "physical_vehicles"
  ADD COLUMN "deactivatedReason" "DeactivationReason",
  ADD COLUMN "transferStatus" "TransferStatus" NOT NULL DEFAULT 'NOT_APPLICABLE';

ALTER TABLE "workshop_visits"
  ADD COLUMN "ownershipPending" BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE "vehicle_deactivation_tickets"
  ADD COLUMN "effectiveDate" TIMESTAMP(3),
  ADD COLUMN "transferStatus" "TransferStatus" NOT NULL DEFAULT 'NOT_APPLICABLE',
  ADD COLUMN "newCustomerId" TEXT,
  ADD COLUMN "confirmedAt" TIMESTAMP(3),
  ADD COLUMN "confirmedById" TEXT,
  ADD COLUMN "confirmedByNameSnapshot" TEXT,
  ADD COLUMN "confirmedByUsernameSnapshot" TEXT,
  ADD COLUMN "reversedAt" TIMESTAMP(3),
  ADD COLUMN "reversedById" TEXT,
  ADD COLUMN "reversedByNameSnapshot" TEXT,
  ADD COLUMN "reversedByUsernameSnapshot" TEXT,
  ADD COLUMN "correctionReason" TEXT;

ALTER TABLE "vehicle_deactivation_tickets"
  ADD CONSTRAINT "vehicle_deactivation_tickets_newCustomerId_fkey"
  FOREIGN KEY ("newCustomerId") REFERENCES "customers"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "vehicle_ownership_history"
  ADD COLUMN "physicalVehicleId" TEXT,
  ADD COLUMN "transferType" TEXT,
  ADD COLUMN "effectiveDate" TIMESTAMP(3),
  ADD COLUMN "deactivationTicketId" TEXT,
  ADD COLUMN "idempotencyKey" TEXT;

ALTER TABLE "vehicle_ownership_history"
  ADD CONSTRAINT "vehicle_ownership_history_physicalVehicleId_fkey"
  FOREIGN KEY ("physicalVehicleId") REFERENCES "physical_vehicles"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "vehicle_ownership_history"
  ADD CONSTRAINT "vehicle_ownership_history_deactivationTicketId_fkey"
  FOREIGN KEY ("deactivationTicketId") REFERENCES "vehicle_deactivation_tickets"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

CREATE UNIQUE INDEX "vehicle_ownership_history_idempotencyKey_key"
  ON "vehicle_ownership_history"("idempotencyKey");

CREATE INDEX "physical_vehicles_deactivated_transfer_idx"
  ON "physical_vehicles"("deactivatedAt", "transferStatus");

CREATE INDEX "vehicles_ccm_status_physical_idx"
  ON "vehicles"("ccmId", "status", "physicalVehicleId");

CREATE INDEX "vehicles_status_physical_idx"
  ON "vehicles"("status", "physicalVehicleId");

CREATE INDEX "vehicles_customer_status_idx"
  ON "vehicles"("customerId", "status");

CREATE INDEX "vehicle_deactivation_tickets_lifecycle_idx"
  ON "vehicle_deactivation_tickets"("reason", "status", "transferStatus", "createdAt", "id");

CREATE INDEX "vehicle_deactivation_tickets_decision_idx"
  ON "vehicle_deactivation_tickets"("status", "decisionAt", "id");

CREATE INDEX "vehicle_deactivation_tickets_ccm_lifecycle_idx"
  ON "vehicle_deactivation_tickets"("submittedCcmId", "status", "transferStatus");

CREATE INDEX "vehicle_ownership_history_vehicle_changed_idx"
  ON "vehicle_ownership_history"("vehicleId", "changedAt");

CREATE INDEX "vehicle_ownership_history_physical_changed_idx"
  ON "vehicle_ownership_history"("physicalVehicleId", "changedAt");

-- Backfill effectiveDate and physical deactivatedReason for pre-existing accepted tickets.
UPDATE "vehicle_deactivation_tickets"
SET "effectiveDate" = COALESCE("reportedSaleDate", "decisionAt")
WHERE "status" = 'ACCEPTED' AND "effectiveDate" IS NULL;

UPDATE "physical_vehicles" AS pv
SET "deactivatedReason" = t."reason"
FROM "vehicle_deactivation_tickets" AS t
WHERE t."physicalVehicleId" = pv."id"
  AND t."status" = 'ACCEPTED'
  AND t."reason" IN ('CAR_SCRAPPED', 'OTHER')
  AND pv."deactivatedAt" IS NOT NULL
  AND pv."deactivatedReason" IS NULL;

COMMIT;
