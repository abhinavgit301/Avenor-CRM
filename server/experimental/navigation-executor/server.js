import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import tls from 'node:tls';
import { MAX_ACTIVE_REQUESTS, MAX_CONNECTIONS, MAX_MESSAGE_BYTES, REQUEST_TIMEOUT_MS } from '../navigation-worker/protocol.js';
import { createNavigationExecutor, isExecutorStatusCommand } from './executor.js';

export async function startNavigationExecutorServer(config) {
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535
    || typeof config.clientFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(config.clientFingerprint)) {
    throw new Error('Navigation executor transport configuration is invalid.');
  }
  const executor = createNavigationExecutor({ databaseUrl: config.databaseUrl, proofService: config.proofService });
  const [key, cert, ca] = await Promise.all([
    readFile(config.keyPath), readFile(config.certPath), readFile(config.caPath),
  ]);
  const expected = Buffer.from(config.clientFingerprint, 'hex');
  let active = 0;
  const server = tls.createServer({
    key, cert, ca, requestCert: true, rejectUnauthorized: true,
    minVersion: 'TLSv1.2', handshakeTimeout: REQUEST_TIMEOUT_MS,
  }, (socket) => {
    const timer = setTimeout(() => socket.destroy(), REQUEST_TIMEOUT_MS);
    timer.unref();
    socket.once('close', () => clearTimeout(timer));
    socket.on('error', () => console.error('Navigation executor diagnostic connection failed.'));
    const certificate = socket.getPeerCertificate();
    if (!socket.authorized || !certificate.raw
      || !timingSafeEqual(createHash('sha256').update(certificate.raw).digest(), expected)) {
      console.error('Navigation executor rejected a diagnostic client identity.');
      socket.destroy();
      return;
    }

    let input = Buffer.alloc(0);
    let handled = false;
    socket.on('data', async (chunk) => {
      if (handled) return;
      input = Buffer.concat([input, chunk]);
      if (input.length > MAX_MESSAGE_BYTES) {
        handled = true;
        socket.end('{"outcome":"INVALID_REQUEST"}\n');
        return;
      }
      const newline = input.indexOf(10);
      if (newline < 0) return;
      handled = true;
      let command;
      try {
        if (newline !== input.length - 1) throw new SyntaxError('Unexpected trailing data.');
        command = JSON.parse(input.subarray(0, newline).toString('utf8'));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        socket.end('{"outcome":"INVALID_REQUEST"}\n');
        return;
      }
      if (!isExecutorStatusCommand(command)) {
        socket.end('{"outcome":"INVALID_REQUEST"}\n');
        return;
      }
      if (active >= MAX_ACTIVE_REQUESTS) {
        socket.end('{"outcome":"BUSY"}\n');
        return;
      }
      active += 1;
      try {
        const result = await executor.execute(command);
        if (!socket.destroyed) socket.end(`${JSON.stringify(result)}\n`);
      } catch (error) {
        console.error(`Navigation executor diagnostic failed: ${error.name}.`);
        if (!socket.destroyed) socket.end('{"outcome":"TEMPORARY_UNAVAILABLE"}\n');
      } finally {
        active -= 1;
      }
    });
  });
  server.maxConnections = MAX_CONNECTIONS;
  server.on('tlsClientError', () => console.error('Navigation executor rejected a TLS connection.'));
  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(config.port, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  });
  server.on('error', () => {
    console.error('Navigation executor listener failed.');
    if (server.listening) server.close();
  });
  return server;
}
