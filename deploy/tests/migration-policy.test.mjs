import assert from 'node:assert/strict';
import test from 'node:test';
import { assertApprovedPendingMigrations } from '../migration-policy.mjs';

const nullableHistoryMigration = '20261121000000_nullable_unlinked_assignment_history';
const navigationMigration = '20261205000000_customer_navigation_sequences';
const authSessionsMigration = '20261206000000_auth_sessions';
const navigationFollowUpMigration = '20261207000000_customer_navigation_followup_lists';
const alreadyServicedMigration = '20261207010000_already_serviced_outcome';
const vehicleDeactivationMigration = '20261207020000_vehicle_deactivation';
const deactivationScrappedReasonMigration = '20261208000000_deactivation_scrapped_reason';
const profileCallOriginMigration = '20261208010000_profile_call_origin';

test('allows the approved migrations as newly pending migrations', () => {
  assert.doesNotThrow(() => assertApprovedPendingMigrations(
    [nullableHistoryMigration, navigationMigration, authSessionsMigration, navigationFollowUpMigration, alreadyServicedMigration, vehicleDeactivationMigration, deactivationScrappedReasonMigration],
    new Set([nullableHistoryMigration, navigationMigration, authSessionsMigration, navigationFollowUpMigration, alreadyServicedMigration, vehicleDeactivationMigration, deactivationScrappedReasonMigration]),
  ));
  assert.doesNotThrow(() => assertApprovedPendingMigrations([navigationMigration], new Set([navigationMigration])));
  assert.doesNotThrow(() => assertApprovedPendingMigrations([authSessionsMigration], new Set([authSessionsMigration])));
  for (const migration of [
    alreadyServicedMigration,
    vehicleDeactivationMigration,
    deactivationScrappedReasonMigration,
    '20261216000000_per_gm_vehicle_lifecycle',
    '20261217000000_organizational_hierarchy',
    '20261217120000_org_lifecycle_deletion_reassignment',
    '20261217130000_org_lifecycle_audit_remediation',
    '20261217140000_workshop_import_system',
  ]) {
    assert.doesNotThrow(() => assertApprovedPendingMigrations([migration], new Set([migration])));
    assert.throws(() => assertApprovedPendingMigrations([migration], new Set()), /pending migrations are not new in this release/);
  }
});

test('allows releases with no pending migration', () => {
  assert.doesNotThrow(() => assertApprovedPendingMigrations([], new Set()));
});

test('rejects any other pending migration even when it is absent from the active release', () => {
  assert.throws(
    () => assertApprovedPendingMigrations(['20261120000001_allocation_vehicle_ccm_fk'], new Set()),
    /unapproved pending migrations/,
  );
});

test('rejects candidate migrations outside the approved release even when none are pending', () => {
  assert.throws(
    () => assertApprovedPendingMigrations([], new Set([
      '20261119000000_cre_vehicle_assignment_projection',
    ])),
    /unexpected new migrations in this release/,
  );
});

test('allows the profile-call migration only when it is new to the release', () => {
  assert.doesNotThrow(
    () => assertApprovedPendingMigrations([profileCallOriginMigration], new Set([profileCallOriginMigration])),
  );
  assert.throws(
    () => assertApprovedPendingMigrations([profileCallOriginMigration], new Set()),
    /pending migrations are not new in this release/,
  );
});

test('rejects the nullable-history migration unless it is new relative to the active release', () => {
  assert.throws(
    () => assertApprovedPendingMigrations([nullableHistoryMigration], new Set()),
    /pending migrations are not new in this release/,
  );
});

test('rejects a pending navigation migration that is not new to the release', () => {
  assert.throws(
    () => assertApprovedPendingMigrations([navigationMigration], new Set()),
    /pending migrations are not new in this release/,
  );
});

test('rejects a pending auth session migration that is not new to the release', () => {
  assert.throws(
    () => assertApprovedPendingMigrations([authSessionsMigration], new Set()),
    /pending migrations are not new in this release/,
  );
});
