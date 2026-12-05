import { validTicketBinding } from '../navigation-ticket/ticketCore.js';

const MAX_RESULT_BYTES = 64 * 1024;

export class OperationRecordError extends Error {
  constructor(message) {
    super(message);
    this.name = 'OperationRecordError';
  }
}

function parameters(binding, ticket) {
  if (!validTicketBinding(binding) || !ticket || typeof ticket !== 'object'
    || typeof ticket.operationId !== 'string' || !/^[0-9a-f]{64}$/.test(ticket.operationId)
    || !Number.isSafeInteger(ticket.expiresAt) || ticket.expiresAt <= 0) {
    throw new OperationRecordError('Invalid operation record binding.');
  }
  return [
    binding.generation, ticket.operationId, binding.principal, binding.sessionId,
    binding.operation, binding.operationVersion, binding.fingerprint, ticket.expiresAt,
  ];
}

async function transactionId(transaction) {
  const result = await transaction.query('SELECT pg_current_xact_id()::text AS xid');
  const xid = result.rows[0]?.xid;
  if (result.rows.length !== 1 || typeof xid !== 'string' || !/^[1-9][0-9]{0,19}$/.test(xid)) {
    throw new OperationRecordError('Operation transaction is unavailable.');
  }
  return xid;
}

// Internal transaction helper: callers must verify the ticket and current authorization first.
export async function claimOperationRecord(transaction, binding, ticket) {
  const values = parameters(binding, ticket);
  const xid = await transactionId(transaction);
  const inserted = await transaction.query(
    `INSERT INTO "navigation_operation_records"
      ("generation", "operation_id", "principal", "session_id", "operation",
       "operation_version", "fingerprint", "expires_at", "claim_xid")
     SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9::xid8
     WHERE pg_current_xact_id() = $9::xid8
     ON CONFLICT ("generation", "operation_id") DO NOTHING
     RETURNING "operation_id"`,
    [...values, xid],
  );
  if (inserted.rows.length === 1) return { state: 'claimed' };
  if (inserted.rows.length !== 0) throw new OperationRecordError('Unexpected operation record response.');

  const existing = await transaction.query(
    `SELECT "principal", "session_id", "operation", "operation_version", "fingerprint",
            "expires_at"::text AS "expires_at", "result"
     FROM "navigation_operation_records"
     WHERE "generation" = $1 AND "operation_id" = $2
       AND pg_current_xact_id() = $3::xid8
     FOR UPDATE`,
    [...values.slice(0, 2), xid],
  );
  if (existing.rows.length !== 1) throw new OperationRecordError('Operation outcome is unknown.');
  const row = existing.rows[0];
  if (row.principal !== binding.principal || row.session_id !== binding.sessionId
    || row.operation !== binding.operation || row.operation_version !== binding.operationVersion
    || row.fingerprint !== binding.fingerprint || row.expires_at !== String(ticket.expiresAt)) {
    throw new OperationRecordError('Operation record binding mismatch.');
  }
  if (!(row.result instanceof Uint8Array) || row.result.byteLength > MAX_RESULT_BYTES) {
    throw new OperationRecordError('Operation outcome is unknown.');
  }
  return { state: 'replayed', result: Buffer.from(row.result) };
}

// The effect and this completion must occur in the same executor-owned transaction as the claim.
export async function completeOperationRecord(transaction, binding, ticket, result) {
  const values = parameters(binding, ticket);
  if (!Buffer.isBuffer(result) || result.length > MAX_RESULT_BYTES) {
    throw new OperationRecordError('Invalid operation result.');
  }
  const xid = await transactionId(transaction);
  const updated = await transaction.query(
    `UPDATE "navigation_operation_records" SET "result" = $9
     WHERE "generation" = $1 AND "operation_id" = $2 AND "principal" = $3
       AND "session_id" = $4 AND "operation" = $5 AND "operation_version" = $6
       AND "fingerprint" = $7 AND "expires_at" = $8 AND "result" IS NULL
       AND "claim_xid" = $10::xid8 AND pg_current_xact_id() = $10::xid8
     RETURNING "operation_id"`,
    [...values, result, xid],
  );
  if (updated.rows.length !== 1) throw new OperationRecordError('Operation record cannot be completed.');
}
