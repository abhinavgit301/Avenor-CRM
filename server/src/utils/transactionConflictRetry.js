const MAX_ATTEMPTS = 3;
const BACKOFF_MS = 20;

export class TransactionConflictExhausted extends Error {
  constructor(sqlstate, cause) {
    super('Transaction conflict retry limit exceeded.', { cause });
    this.name = 'TransactionConflictExhausted';
    this.sqlstate = sqlstate;
  }
}

export function conflictSqlstate(error) {
  const code = error?.meta?.driverAdapterError?.cause?.originalCode
    || error?.meta?.code
    || error?.code;
  return code === '40P01' || code === '40001' ? code : null;
}

export async function retryTransactionConflict(operation, name) {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      const sqlstate = conflictSqlstate(error);
      if (!sqlstate) throw error;
      const exhausted = attempt === MAX_ATTEMPTS;
      console.warn(JSON.stringify({
        event: 'transaction_conflict', operation: name, sqlstate, attempt,
        maxAttempts: MAX_ATTEMPTS, outcome: exhausted ? 'exhausted' : 'retry',
      }));
      if (exhausted) throw new TransactionConflictExhausted(sqlstate, error);
      await new Promise((resolve) => setTimeout(resolve, BACKOFF_MS * attempt));
    }
  }
}
