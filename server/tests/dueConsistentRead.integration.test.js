import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

const databaseUrl = process.env.DUE_CONSISTENT_READ_INTEGRATION_DATABASE_URL;

test('due consistent-read uses PostgreSQL repeatable read and read-only snapshot', {
  skip: !databaseUrl,
  timeout: 30000,
}, async () => {
  const url = new URL(databaseUrl);
  assert.equal(url.hostname, '127.0.0.1');
  assert.match(url.pathname, /^\/(?:due_consistent_read_test|snapshot_test_[a-z0-9_]+)$/);
  assert.equal(url.searchParams.get('schema'), 'public');
  assert.equal(url.searchParams.size, 1);
  assert.equal(url.hash, '');

  process.env.DATABASE_URL = databaseUrl;
  process.env.DUE_CALL_LIST_CACHE_BYPASS = 'true';
  const { prisma } = await import('../src/config/prisma.js');
  const id = randomUUID();
  const userId = `${id}-cre`;
  const ccmId = `${id}-ccm`;

  const entered = (() => {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
  })();
  const release = (() => {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
  })();

  try {
    await prisma.user.create({
      data: { id: userId, ccmId, name: 'Before', role: 'CRE', password: 'test' },
    });


    const pending = prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await tx.$executeRaw`SET LOCAL statement_timeout = '60s'`;
      await tx.$executeRaw`SET LOCAL idle_in_transaction_session_timeout = '60s'`;
      const settings = await tx.$queryRaw`
        SELECT current_setting('transaction_isolation') AS isolation,
               current_setting('transaction_read_only') AS read_only`;
      const first = await tx.user.findUnique({ where: { id: userId }, select: { name: true } });
      entered.resolve();
      await release.promise;
      const second = await tx.user.findUnique({ where: { id: userId }, select: { name: true } });
      return { settings: settings[0], first: first?.name, second: second?.name };
    }, { isolationLevel: 'RepeatableRead', timeout: 60000, maxWait: 2000 });

    await entered.promise;
    await prisma.user.update({ where: { id: userId }, data: { name: 'After' } });
    release.resolve();

    const result = await pending;
    assert.equal(result.settings.isolation, 'repeatable read');
    assert.equal(result.settings.read_only, 'on');
    assert.equal(result.first, 'Before');
    assert.equal(result.second, 'Before');

    await assert.rejects(
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        await tx.user.update({ where: { id: userId }, data: { name: 'Blocked' } });
      }, { isolationLevel: 'RepeatableRead', timeout: 60000, maxWait: 2000 }),
      /read-only|cannot execute|transaction/i,
    );
  } finally {
    release.resolve();
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.$disconnect();
  }
});
