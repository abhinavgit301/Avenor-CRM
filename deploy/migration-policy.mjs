const approvedNewMigrations = new Set([
  '20261121000000_nullable_unlinked_assignment_history',
  '20261205000000_customer_navigation_sequences',
  '20261206000000_auth_sessions',
  '20261207000000_customer_navigation_followup_lists',
  '20261207010000_already_serviced_outcome',
  '20261207020000_vehicle_deactivation',
  '20261208000000_deactivation_scrapped_reason',
  '20261208010000_profile_call_origin',
  '20261213000000_ownership_transfer_and_fleet_lifecycle',
  '20261213010000_ro_import_ownership_pending_queue',
  '20261216000000_per_gm_vehicle_lifecycle',
  '20261217000000_organizational_hierarchy',
  '20261217120000_org_lifecycle_deletion_reassignment',
  '20261217130000_org_lifecycle_audit_remediation',
  '20261217140000_workshop_import_system',
]);

export function assertApprovedPendingMigrations(pendingMigrations, newlyCommittedMigrations) {
  const unexpectedNew = [...newlyCommittedMigrations]
    .filter((name) => !approvedNewMigrations.has(name));
  if (unexpectedNew.length) {
    throw new Error(`Refusing migrations: unexpected new migrations in this release: ${unexpectedNew.join(', ')}.`);
  }

  const unexpectedPending = pendingMigrations
    .filter((name) => !approvedNewMigrations.has(name));
  if (unexpectedPending.length) {
    throw new Error(`Refusing migrations: unapproved pending migrations: ${unexpectedPending.join(', ')}.`);
  }

  const notNew = pendingMigrations.filter((name) => !newlyCommittedMigrations.has(name));
  if (notNew.length) {
    throw new Error(`Refusing migrations: pending migrations are not new in this release: ${notNew.join(', ')}.`);
  }
}
