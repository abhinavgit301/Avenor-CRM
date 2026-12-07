CREATE TYPE "DeactivationTicketStatus" AS ENUM ('PENDING', 'ACCEPTED', 'REJECTED');
CREATE TYPE "DeactivationReason" AS ENUM ('CAR_SOLD', 'OTHER');

ALTER TABLE "physical_vehicles" ADD COLUMN "deactivatedAt" TIMESTAMP(3);

CREATE TABLE "vehicle_deactivation_tickets" (
  "id" TEXT NOT NULL,
  "ticketNumber" SERIAL NOT NULL,
  "ticketCode" TEXT GENERATED ALWAYS AS ('DT-' || LPAD("ticketNumber"::text, GREATEST(3, LENGTH("ticketNumber"::text)), '0')) STORED,
  "vehicleId" TEXT NOT NULL,
  "physicalVehicleId" TEXT NOT NULL,
  "customerId" TEXT NOT NULL,
  "registrationSnapshot" TEXT,
  "vinSnapshot" TEXT NOT NULL,
  "customerNameSnapshot" TEXT NOT NULL,
  "customerMobileSnapshot" TEXT,
  "createdById" TEXT NOT NULL,
  "createdByNameSnapshot" TEXT NOT NULL,
  "createdByUsernameSnapshot" TEXT,
  "submittedCcmId" TEXT NOT NULL,
  "reason" "DeactivationReason" NOT NULL,
  "reportedSaleDate" TIMESTAMP(3),
  "remarks" TEXT,
  "status" "DeactivationTicketStatus" NOT NULL DEFAULT 'PENDING',
  "assignmentVersion" INTEGER NOT NULL DEFAULT 0,
  "previousTicketId" TEXT,
  "decisionById" TEXT,
  "decisionByNameSnapshot" TEXT,
  "decisionByUsernameSnapshot" TEXT,
  "decisionAt" TIMESTAMP(3),
  "rejectionRemarks" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "vehicle_deactivation_tickets_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "vehicle_deactivation_tickets_vehicle_fkey" FOREIGN KEY ("vehicleId", "physicalVehicleId") REFERENCES "vehicles"("id", "physicalVehicleId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "vehicle_deactivation_tickets_physical_fkey" FOREIGN KEY ("physicalVehicleId") REFERENCES "physical_vehicles"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "vehicle_deactivation_tickets_customer_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "vehicle_deactivation_tickets_previous_fkey" FOREIGN KEY ("previousTicketId") REFERENCES "vehicle_deactivation_tickets"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "vehicle_deactivation_tickets_ticketNumber_key" ON "vehicle_deactivation_tickets"("ticketNumber");
CREATE UNIQUE INDEX "vehicle_deactivation_tickets_ticketCode_key" ON "vehicle_deactivation_tickets"("ticketCode");
CREATE UNIQUE INDEX "vehicle_deactivation_one_pending_per_physical" ON "vehicle_deactivation_tickets"("physicalVehicleId") WHERE "status" = 'PENDING';
CREATE INDEX "vehicle_deactivation_tickets_creator_status_time_idx" ON "vehicle_deactivation_tickets"("createdById", "status", "createdAt", "id");
CREATE INDEX "vehicle_deactivation_tickets_vehicle_status_time_idx" ON "vehicle_deactivation_tickets"("vehicleId", "status", "createdAt", "id");
CREATE INDEX "vehicle_deactivation_tickets_status_time_idx" ON "vehicle_deactivation_tickets"("status", "createdAt", "id");
CREATE INDEX "vehicle_deactivation_tickets_previous_idx" ON "vehicle_deactivation_tickets"("previousTicketId");

CREATE TABLE "deactivation_ticket_reads" (
  "ticketId" TEXT NOT NULL,
  "ccmUserId" TEXT NOT NULL,
  "ccmId" TEXT NOT NULL,
  "assignmentVersion" INTEGER NOT NULL DEFAULT 0,
  "readAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "deactivation_ticket_reads_pkey" PRIMARY KEY ("ticketId", "ccmUserId", "ccmId"),
  CONSTRAINT "deactivation_ticket_reads_ticket_fkey" FOREIGN KEY ("ticketId") REFERENCES "vehicle_deactivation_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "deactivation_ticket_reads_user_ccm_idx" ON "deactivation_ticket_reads"("ccmUserId", "ccmId");

CREATE FUNCTION "refresh_deactivation_ticket_assignment"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE "vehicle_deactivation_tickets"
  SET "assignmentVersion" = "assignmentVersion" + 1
  WHERE "vehicleId" = NEW."id" AND "status" = 'PENDING';
  RETURN NEW;
END;
$$;

CREATE TRIGGER "vehicle_deactivation_assignment_changed"
AFTER UPDATE OF "ccmId" ON "vehicles"
FOR EACH ROW WHEN (OLD."ccmId" IS DISTINCT FROM NEW."ccmId")
EXECUTE FUNCTION "refresh_deactivation_ticket_assignment"();
