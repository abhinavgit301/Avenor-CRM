BEGIN;

ALTER TYPE "TransferStatus" ADD VALUE IF NOT EXISTS 'REJECTED';

CREATE TYPE "OwnershipPendingSource" AS ENUM ('CRE_SUBMITTED', 'RO_IMPORT');

ALTER TABLE "vehicle_deactivation_tickets"
  ADD COLUMN "source" "OwnershipPendingSource" NOT NULL DEFAULT 'CRE_SUBMITTED',
  ADD COLUMN "importBatchId" TEXT,
  ADD COLUMN "workshopVisitId" TEXT,
  ADD COLUMN "repairOrderNo" TEXT,
  ADD COLUMN "importedCustomerName" TEXT,
  ADD COLUMN "importedCustomerMobile" TEXT,
  ADD COLUMN "importedCustomerEmail" TEXT,
  ADD COLUMN "importedCustomerAddress" TEXT,
  ADD COLUMN "importedCustomerCity" TEXT,
  ADD COLUMN "importedCustomerPin" TEXT,
  ADD COLUMN "rejectedAt" TIMESTAMP(3),
  ADD COLUMN "rejectedById" TEXT,
  ADD COLUMN "rejectedByNameSnapshot" TEXT,
  ADD COLUMN "rejectedByUsernameSnapshot" TEXT;

CREATE INDEX "vehicle_deactivation_tickets_source_transfer_idx"
  ON "vehicle_deactivation_tickets"("source", "transferStatus", "submittedCcmId", "createdAt");

CREATE UNIQUE INDEX "vehicle_deactivation_tickets_ro_import_pending_uidx"
  ON "vehicle_deactivation_tickets"("physicalVehicleId", COALESCE("importedCustomerMobile", ''))
  WHERE "source" = 'RO_IMPORT' AND "transferStatus" = 'PENDING';

COMMIT;
