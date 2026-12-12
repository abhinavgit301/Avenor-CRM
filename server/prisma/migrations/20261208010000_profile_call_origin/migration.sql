ALTER TABLE "call_logs" ADD COLUMN "callOrigin" TEXT;
ALTER TABLE "vehicles"
  ADD COLUMN "profileServiceContactStatus" TEXT,
  ADD COLUMN "profileServiceStatusCohort" TEXT;
