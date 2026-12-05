import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createIndependentPersonnelClient } from '../navigation-identity/independentPersonnel.js';
import { verifyGenerationBoundIdentityToken } from '../navigation-identity/tokens.js';
import { validTicketOperation } from '../navigation-ticket/ticketCore.js';

const HEX = /^[0-9a-f]{64}$/;

export class NavigationPolicyError extends Error {
  constructor(reason) {
    super(`Navigation policy ${reason}.`);
    this.name = 'NavigationPolicyError';
    this.reason = reason;
  }
}

function requestValid(request) {
  return Boolean(request && typeof request === 'object' && !Array.isArray(request)
    && Object.keys(request).sort().join(',') === 'fingerprint,operation,requestId,target'
    && validTicketOperation(request.operation, 1)
    && typeof request.target === 'string' && request.target.length > 0 && request.target.length <= 2048
    && !/[\u0000-\u001f\u007f]/.test(request.target)
    && typeof request.fingerprint === 'string' && HEX.test(request.fingerprint)
    && typeof request.requestId === 'string' && HEX.test(request.requestId));
}

function sameRequest(row, request) {
  return row.operation === request.operation && row.target === request.target
    && row.fingerprint === request.fingerprint;
}

function samePersonnelState(first, second) {
  if (first.principal !== second.principal || first.sessionId !== second.sessionId
    || first.revision !== second.revision || first.roles.length !== second.roles.length) return false;
  const assignments = new Set(first.roles.map(({ role, scope }) => JSON.stringify([role, scope])));
  return second.roles.every(({ role, scope }) => assignments.has(JSON.stringify([role, scope])));
}

export function createPostgresPolicyFence({ databaseUrl, personnel }) {
  if (typeof databaseUrl !== 'string' || !databaseUrl || !personnel?.identity) {
    throw new NavigationPolicyError('invalid configuration');
  }
  const provider = createIndependentPersonnelClient(personnel);
  const identityConfig = { ...personnel.identity, requireConfirmation: true };

  async function authenticate(token) {
    const identity = verifyGenerationBoundIdentityToken(token, identityConfig);
    const current = await provider.verify(token);
    if (identity.subject !== current.principal || identity.sessionId !== current.sessionId) {
      throw new NavigationPolicyError('denied');
    }
    return { identity, current };
  }

  async function transaction(action) {
    const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 2000, query_timeout: 3000 });
    client.on('error', (error) => console.error(`Navigation policy database connection failed: ${error.name}.`));
    let active = false;
    try {
      await client.connect();
      await client.query('BEGIN');
      active = true;
      await client.query("SET LOCAL statement_timeout = '2s'");
      await client.query("SET LOCAL lock_timeout = '1s'");
      const result = await action(client);
      await client.query('COMMIT');
      active = false;
      return result;
    } finally {
      if (active) {
        try { await client.query('ROLLBACK'); }
        catch (error) { console.error(`Navigation policy rollback could not be confirmed: ${error.name}.`); }
      }
      await client.end();
    }
  }

  async function audit(client, identity, requestId, decision, permitId = null) {
    await client.query(`
      INSERT INTO public.navigation_policy_audit (generation, principal, session_id, request_id, decision, permit_id)
      VALUES ($1, $2, $3, $4, $5, $6)
    `, [identity.generation, identity.subject, identity.sessionId, requestId, decision, permitId]);
  }

  async function lockedPolicy(client, identity, request, current) {
    const principal = await client.query(`
      SELECT blocked, fence::text FROM public.navigation_policy_principals
      WHERE generation = $1 AND principal = $2 FOR SHARE
    `, [identity.generation, identity.subject]);
    if (principal.rowCount !== 1 || principal.rows[0].blocked) return null;
    await client.query(`
      INSERT INTO public.navigation_policy_sessions (generation, principal, session_id)
      VALUES ($1, $2, $3) ON CONFLICT DO NOTHING
    `, [identity.generation, identity.subject, identity.sessionId]);
    const session = await client.query(`
      SELECT revoked FROM public.navigation_policy_sessions
      WHERE generation = $1 AND principal = $2 AND session_id = $3 FOR SHARE
    `, [identity.generation, identity.subject, identity.sessionId]);
    if (session.rowCount !== 1 || session.rows[0].revoked) return null;
    const rule = await client.query(`
      SELECT allowed, role, scope FROM public.navigation_policy_rules
      WHERE generation = $1 AND principal = $2 AND operation = $3 AND target = $4 FOR SHARE
    `, [identity.generation, identity.subject, request.operation, request.target]);
    if (rule.rowCount !== 1 || !rule.rows[0].allowed
      || !current.roles.some((item) => item.role === rule.rows[0].role && item.scope === rule.rows[0].scope)) return null;
    return { fence: principal.rows[0].fence, role: rule.rows[0].role, scope: rule.rows[0].scope };
  }

  return Object.freeze({
    async issuePermit(token, request) {
      if (!requestValid(request)) throw new NavigationPolicyError('invalid request');
      request = Object.freeze({ ...request });
      const { identity, current: initial } = await authenticate(token);
      return transaction(async (client) => {
        const { current } = await authenticate(token);
        if (!samePersonnelState(initial, current)) throw new NavigationPolicyError('denied');
        const policy = await lockedPolicy(client, identity, request, current);
        if (!policy) {
          await audit(client, identity, request.requestId, 'deny');
          return { decision: 'DENY' };
        }
        const { fence } = policy;
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
          JSON.stringify([identity.generation, identity.subject, identity.sessionId, request.requestId]),
        ]);
        const existing = await client.query(`
          SELECT id, operation, target, fingerprint, fence::text, state,
                 expires_at > clock_timestamp() + interval '2 seconds' AS valid
          FROM public.navigation_policy_permits
          WHERE generation = $1 AND principal = $2 AND session_id = $3 AND request_id = $4 FOR UPDATE
        `, [identity.generation, identity.subject, identity.sessionId, request.requestId]);
        if (existing.rowCount) {
          const permit = existing.rows[0];
          if (!sameRequest(permit, request)) throw new NavigationPolicyError('idempotency conflict');
          if (permit.state !== 'issued' || !permit.valid || permit.fence !== fence) {
            await audit(client, identity, request.requestId, 'deny', permit.id);
            return { decision: 'DENY' };
          }
          return { decision: 'ALLOW', permitId: permit.id, fence };
        }
        const id = randomBytes(32).toString('hex');
        const inserted = await client.query(`
          INSERT INTO public.navigation_policy_permits
            (id, generation, principal, session_id, request_id, operation, target, fingerprint, fence, expires_at, state)
          SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9::bigint,
                 LEAST(to_timestamp($10), clock_timestamp() + interval '30 seconds'), 'issued'
          WHERE to_timestamp($10) > clock_timestamp() + interval '2 seconds'
          ON CONFLICT (generation, principal, session_id, request_id) DO NOTHING RETURNING id
        `, [id, identity.generation, identity.subject, identity.sessionId, request.requestId,
          request.operation, request.target, request.fingerprint, fence, identity.expiresAt]);
        if (inserted.rowCount !== 1) throw new NavigationPolicyError('issuance conflict');
        await audit(client, identity, request.requestId, 'allow', id);
        return { decision: 'ALLOW', permitId: id, fence };
      });
    },
    async revokePermit(token, permitId) {
      if (typeof permitId !== 'string' || !HEX.test(permitId)) throw new NavigationPolicyError('invalid request');
      const { identity } = await authenticate(token);
      return transaction(async (client) => {
        const result = await client.query(`
          SELECT state, request_id FROM public.navigation_policy_permits
          WHERE id = $1 AND generation = $2 AND principal = $3 AND session_id = $4 FOR UPDATE
        `, [permitId, identity.generation, identity.subject, identity.sessionId]);
        if (result.rowCount !== 1) return { decision: 'DENY' };
        if (result.rows[0].state === 'revoked') return { decision: 'REVOKED' };
        if (result.rows[0].state !== 'issued') return { decision: 'DENY' };
        await client.query("UPDATE public.navigation_policy_permits SET state = 'revoked' WHERE id = $1", [permitId]);
        await audit(client, identity, result.rows[0].request_id, 'revoked', permitId);
        return { decision: 'REVOKED' };
      });
    },
    async consumePermit(client, token, request, permitId, expectedFence) {
      if (!requestValid(request) || typeof permitId !== 'string' || !HEX.test(permitId)
        || typeof expectedFence !== 'string' || !/^[1-9][0-9]{0,18}$/.test(expectedFence)) {
        throw new NavigationPolicyError('invalid request');
      }
      throw new NavigationPolicyError('consumption unavailable');
    },
  });
}
