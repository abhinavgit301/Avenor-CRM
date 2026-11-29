-- Experimental point-in-time comparison data only. Writers do not maintain this table.
-- It must never be used for authorization or live customer lists.
CREATE TABLE "due_shadow_snapshots" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "ccmId" TEXT NOT NULL,
  "role" TEXT NOT NULL,
  "asOf" TIMESTAMP(3) NOT NULL,
  "databaseSnapshot" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "oneYearCount" INTEGER NOT NULL,
  "sixMonthCount" INTEGER NOT NULL,
  CONSTRAINT "due_shadow_snapshots_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "due_shadow_snapshots_role_check" CHECK ("role" IN ('CRE', 'CCM')),
  CONSTRAINT "due_shadow_snapshots_counts_check" CHECK ("oneYearCount" >= 0 AND "sixMonthCount" >= 0)
);

CREATE TABLE "due_shadow_snapshot_entries" (
  "snapshotId" TEXT NOT NULL,
  "masterId" TEXT NOT NULL,
  "window" TEXT NOT NULL,
  "referenceDate" TIMESTAMP(3) NOT NULL,
  "dueDate" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "due_shadow_snapshot_entries_pkey" PRIMARY KEY ("snapshotId", "masterId"),
  CONSTRAINT "due_shadow_snapshot_entries_window_check" CHECK ("window" IN ('1y', '6m')),
  CONSTRAINT "due_shadow_snapshot_entries_snapshot_fkey" FOREIGN KEY ("snapshotId")
    REFERENCES "due_shadow_snapshots" ("id") ON DELETE CASCADE
);

CREATE INDEX "due_shadow_snapshot_entries_window_due_idx"
  ON "due_shadow_snapshot_entries" ("snapshotId", "window", "dueDate", "masterId");

-- Offline resumable due-shadow backfill progress only.
CREATE TABLE "due_shadow_backfill_checkpoints" (
  "jobId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "cursor" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "snapshotId" TEXT,
  "oneYearCount" INTEGER NOT NULL DEFAULT 0,
  "sixMonthCount" INTEGER NOT NULL DEFAULT 0,
  "errorCode" TEXT,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "due_shadow_backfill_checkpoints_pkey" PRIMARY KEY ("jobId", "userId"),
  CONSTRAINT "due_shadow_backfill_status_check"
    CHECK ("status" IN ('running', 'complete', 'failed'))
);

CREATE INDEX "due_shadow_backfill_checkpoints_job_status_cursor_idx"
  ON "due_shadow_backfill_checkpoints" ("jobId", "status", "cursor");
