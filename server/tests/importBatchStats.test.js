import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectImportBatchStatsForIds,
  importBatchMutationEvidenceIsComplete,
  importChangeLogIsComplete,
  importRowMutationEvidenceIsComplete,
  legacyImportHistoryProgress,
} from '../src/utils/importBatchStats.js';

test('import stats count completed row outcomes and distinct changed entities', async () => {
  const transaction = {
    importRowProgress: {
      groupBy: async ({ by, where }) => {
        const rows = [
          { importBatchId: 'batch-1', status: 'completed', outcome: 'created' },
          { importBatchId: 'batch-1', status: 'completed', outcome: 'appended' },
          { importBatchId: 'batch-1', status: 'pending', outcome: null },
        ];
        return groupRows(rows.filter((row) => row.importBatchId === 'batch-1'
          && (!where.status || row.status === where.status)), by);
      },
    },
    importChangeLog: {
      groupBy: async ({ by }) => groupRows([
        { importBatchId: 'batch-1', entityType: 'Customer', entityId: 'customer-1' },
        { importBatchId: 'batch-1', entityType: 'Customer', entityId: 'customer-1' },
        { importBatchId: 'batch-1', entityType: 'Vehicle', entityId: 'vehicle-1' },
        { importBatchId: 'batch-1', entityType: 'WorkshopVisit', entityId: 'visit-1' },
      ], by).map(({ _count, ...entity }) => entity),
    },
  };
  const stats = await collectImportBatchStatsForIds(transaction, ['batch-1']).then((result) => result.get('batch-1'));

  assert.equal(stats.processedRows, 2);
  assert.equal(stats.createdRows, 1);
  assert.equal(stats.appendedRows, 1);
  assert.equal(stats.affectedCustomers, 1);
  assert.equal(stats.affectedVehicles, 1);
  assert.equal(stats.affectedRepairOrders, 1);
});

test('legacy failed imports expose unknown row progress and incomplete outcome statistics', () => {
  const progress = legacyImportHistoryProgress({
    status: 'failed',
    totalRows: 12,
    processedRows: 0,
  });

  assert.equal(progress.processedRows, null);
  assert.equal(progress.statsComplete, false);
  assert.equal(progress.rowOutcomesProvenance, 'unknown');
});

test('legacy completed imports retain the status-derived total but label stored row counts unverified', () => {
  const progress = legacyImportHistoryProgress({
    status: 'completed',
    totalRows: 12,
  });

  assert.equal(progress.processedRows, 12);
  assert.equal(progress.statsComplete, false);
  assert.equal(progress.rowOutcomesProvenance, 'legacy-stored-unverified');
});

test('row mutation evidence accepts explicit no-mutation outcomes but rejects mutation rows without logs', () => {
  const base = {
    id: 'batch-1',
    totalRows: 1,
    allocationEvidenceState: 'not_started',
    allocationChangeCount: 0,
    rowProgress: [{
      id: 'progress-1',
      importBatchId: 'batch-1',
      rowNumber: 2,
      status: 'completed',
      outcome: 'skipped',
      mutationState: 'complete',
      loggedChangeCount: 0,
    }],
    changes: [],
  };
  assert.equal(importBatchMutationEvidenceIsComplete(base), true);
  assert.equal(importBatchMutationEvidenceIsComplete({
    ...base,
    rowProgress: [{ ...base.rowProgress[0], outcome: 'created' }],
  }), false);
});

test('a change log without a completed row evidence record is not considered transactionally complete', () => {
  const pending = {
    id: 'batch-1',
    totalRows: 1,
    rowProgress: [{
      id: 'progress-1',
      importBatchId: 'batch-1',
      rowNumber: 2,
      status: 'pending',
      outcome: null,
      mutationState: 'pending',
      loggedChangeCount: 0,
    }],
    changes: [{
      importBatchId: 'batch-1',
      rowProgressId: 'progress-1',
      evidenceScope: 'row',
      entityType: 'WorkshopVisit',
      entityId: 'visit-1',
      operation: 'CREATE',
      before: {},
      after: {
        id: 'visit-1',
        repairOrderNo: 'RO-1',
        normalizedRepairOrderNo: 'RO-1',
        customerId: 'customer-1',
        vehicleId: 'vehicle-1',
        ccmId: null,
        totalLaborCost: null,
        totalPartsCost: null,
        totalAmount: null,
        visitDate: null,
        closingDate: null,
        gpDate: null,
        importedDetails: null,
        createdAt: '2025-01-01T00:00:00.000Z',
        updatedAt: '2025-01-01T00:00:00.000Z',
      },
    }],
  };
  assert.equal(importBatchMutationEvidenceIsComplete(pending), false);
});

test('batch allocation evidence is accepted only with matching allocation logs', () => {
  const rowProgress = [{
    id: 'progress-1',
    importBatchId: 'batch-1',
    rowNumber: 2,
    status: 'completed',
    outcome: 'skipped',
    mutationState: 'complete',
    loggedChangeCount: 0,
  }];
  const batchChange = {
    importBatchId: 'batch-1',
    rowProgressId: null,
    evidenceScope: 'batch',
    entityType: 'MasterCallList',
    entityId: 'call-1',
    sequence: 1,
    operation: 'UPDATE',
    before: { ownerUserId: null, updatedAt: '2025-01-01T00:00:00.000Z' },
    after: { ownerUserId: 'cre-1', updatedAt: '2025-01-02T00:00:00.000Z' },
  };
  const complete = {
    id: 'batch-1',
    totalRows: 1,
    rowProgress,
    changes: [batchChange],
    allocationEvidenceState: 'complete',
    allocationChangeCount: 1,
  };

  assert.equal(importBatchMutationEvidenceIsComplete(complete), true);
  assert.equal(importBatchMutationEvidenceIsComplete({
    ...complete,
    allocationChangeCount: 0,
  }), false);
  assert.equal(importBatchMutationEvidenceIsComplete({
    ...complete,
    changes: [{ ...batchChange, before: { ownerUserId: null }, after: { ownerUserId: 'cre-1' } }],
  }), false);
});

test('import mutation evidence requires unique positive per-batch sequence values', () => {
  const makeVisitChange = (sequence, entityId, rowProgressId) => ({
    importBatchId: 'batch-1',
    rowProgressId,
    evidenceScope: 'row',
    sequence,
    entityType: 'WorkshopVisit',
    entityId,
    operation: 'CREATE',
    before: {},
    after: {
      id: entityId,
      repairOrderNo: `RO-${entityId}`,
      normalizedRepairOrderNo: `RO-${entityId}`.toUpperCase(),
      customerId: 'customer-1',
      vehicleId: 'vehicle-1',
      ccmId: null,
      totalLaborCost: null,
      totalPartsCost: null,
      totalAmount: null,
      visitDate: null,
      closingDate: null,
      gpDate: null,
      importedDetails: null,
      createdAt: '2025-01-01T00:00:00.000Z',
      updatedAt: '2025-01-01T00:00:00.000Z',
    },
  });
  const batch = {
    id: 'batch-1',
    totalRows: 2,
    allocationEvidenceState: 'not_started',
    allocationChangeCount: 0,
    rowProgress: ['progress-1', 'progress-2'].map((id, index) => ({
      id,
      importBatchId: 'batch-1',
      rowNumber: index + 2,
      status: 'completed',
      outcome: 'created',
      mutationState: 'complete',
      loggedChangeCount: 1,
    })),
    changes: [
      makeVisitChange(1, 'visit-1', 'progress-1'),
      makeVisitChange(2, 'visit-2', 'progress-2'),
    ],
  };

  assert.equal(importBatchMutationEvidenceIsComplete(batch), true);
  const duplicateSequenceBatch = {
    ...batch,
    changes: [batch.changes[0], { ...batch.changes[1], sequence: 1 }],
  };
  assert.equal(importChangeLogIsComplete(duplicateSequenceBatch.changes[0]), true);
  assert.equal(importChangeLogIsComplete(duplicateSequenceBatch.changes[1]), true);
  assert.equal(importRowMutationEvidenceIsComplete('created', [duplicateSequenceBatch.changes[0]]), true);
  assert.equal(importRowMutationEvidenceIsComplete('created', [duplicateSequenceBatch.changes[1]]), true);
  assert.equal(new Set(duplicateSequenceBatch.changes.map(({ sequence }) => sequence)).size, 1);
  assert.equal(importBatchMutationEvidenceIsComplete(duplicateSequenceBatch), false);
});

test('UPDATE evidence requires at least one genuinely changed non-system field', () => {
  const update = {
    entityId: 'vehicle-1',
    entityType: 'Vehicle',
    operation: 'UPDATE',
    before: { model: 'i20', updatedAt: '2025-01-01T00:00:00.000Z' },
    after: { model: 'i20 N', updatedAt: '2025-01-02T00:00:00.000Z' },
  };
  const timestampOnly = {
    ...update,
    before: { updatedAt: '2025-01-01T00:00:00.000Z' },
    after: { updatedAt: '2025-01-02T00:00:00.000Z' },
  };
  const unchangedBusinessField = {
    ...update,
    before: { model: 'i20', updatedAt: '2025-01-01T00:00:00.000Z' },
    after: { model: 'i20', updatedAt: '2025-01-02T00:00:00.000Z' },
  };

  assert.equal(importChangeLogIsComplete(timestampOnly), false);
  assert.equal(importChangeLogIsComplete(unchangedBusinessField), false);
  assert.equal(importChangeLogIsComplete(update), true);
});

test('UPDATE evidence treats null as a present, comparable business value', () => {
  const update = {
    entityId: 'vehicle-1',
    entityType: 'Vehicle',
    operation: 'UPDATE',
    before: { registrationNumber: 'REG-1', updatedAt: '2025-01-01T00:00:00.000Z' },
    after: { registrationNumber: null, updatedAt: '2025-01-02T00:00:00.000Z' },
  };
  const nullToValue = {
    ...update,
    before: { registrationNumber: null, updatedAt: '2025-01-01T00:00:00.000Z' },
    after: { registrationNumber: 'REG-1', updatedAt: '2025-01-02T00:00:00.000Z' },
  };
  const unchangedNull = {
    ...update,
    before: { registrationNumber: null, updatedAt: '2025-01-01T00:00:00.000Z' },
    after: { registrationNumber: null, updatedAt: '2025-01-02T00:00:00.000Z' },
  };

  assert.equal(importChangeLogIsComplete(update), true);
  assert.equal(importChangeLogIsComplete(nullToValue), true);
  assert.equal(importChangeLogIsComplete(unchangedNull), false);
});

function groupRows(rows, by) {
  const groups = new Map();
  for (const row of rows) {
    const key = by.map((field) => row[field] ?? '<null>').join('|');
    if (groups.has(key)) groups.get(key).count += 1;
    else groups.set(key, { row, count: 1 });
  }
  return [...groups.entries()].map(([key, { row, count }]) => ({
    ...Object.fromEntries(by.map((field, index) => [field, key.split('|')[index] === '<null>' ? null : row[field]])),
    _count: { _all: count },
  }));
}

test('created row evidence accepts the full Customer snapshot including profile address fields', () => {
  const timestamp = '2025-01-01T00:00:00.000Z';
  const create = (entityType, after) => ({
    entityType, entityId: after.id, operation: 'CREATE', before: {}, after,
  });

  const customer = {
    id: 'customer-1', customerCode: 'CUS-1', fullName: 'Customer', mobileNumber: '123',
    alternatePhone: null, email: null, address: null, city: null, pin: null,
    ccmId: 'ccm-1', createdAt: timestamp, updatedAt: timestamp,
  };
  const visit = {
    id: 'visit-1', repairOrderNo: 'RO-1', normalizedRepairOrderNo: 'RO-1', customerId: 'customer-1',
    vehicleId: 'vehicle-1', physicalVehicleId: 'pv-1', ccmId: 'ccm-1', totalLaborCost: null,
    totalPartsCost: null, totalAmount: null, visitDate: null, closingDate: null, gpDate: null,
    importedDetails: {}, createdAt: timestamp, updatedAt: timestamp,
  };
  assert.equal(importChangeLogIsComplete(create('Customer', customer)), true);
  assert.equal(importChangeLogIsComplete(create('Customer', { ...customer, unexpected: 'x' })), false);
  assert.equal(importRowMutationEvidenceIsComplete('created', [
    create('Customer', customer),
    create('WorkshopVisit', visit),
  ]), true);
});

test('vehicle creation evidence accepts profile status fields without accepting unknown fields', () => {
  const timestamp = '2025-01-01T00:00:00.000Z';
  const legacy = {
    id: 'vehicle-1', vin: 'VIN-1', registrationNumber: null, make: null, model: null, variant: null,
    year: null, saleDate: null, status: 'ACTIVE', customerId: 'customer-1', ccmId: 'ccm-1',
    createdAt: timestamp, updatedAt: timestamp, physicalVehicleId: 'physical-1',
    serviceContactStatus: null, serviceStatusCohort: null,
  };
  const vehicle = { ...legacy, profileServiceContactStatus: null, profileServiceStatusCohort: null };
  const change = { entityType: 'Vehicle', entityId: vehicle.id, operation: 'CREATE', before: {}, after: vehicle };
  assert.equal(importChangeLogIsComplete(change), true);
  assert.equal(importChangeLogIsComplete({ ...change, after: { ...vehicle, unexpected: null } }), false);
  assert.equal(importChangeLogIsComplete({ ...change, after: legacy }), true);
});
