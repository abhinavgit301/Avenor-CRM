import { createHash, timingSafeEqual } from 'node:crypto';
import tls from 'node:tls';
import { MAX_MESSAGE_BYTES, REQUEST_TIMEOUT_MS, validateCommand, validateResponse } from './protocol.js';

export function requestNavigationWorker(config, command) {
  if (!validateCommand(command)) return Promise.reject(new Error('Invalid navigation worker command.'));
  if (command.operation === 'challenge' || command.operation === 'prove') {
    return Promise.reject(new Error('Browser proofs are not accepted over worker IPC.'));
  }
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535
    || typeof config.serverFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(config.serverFingerprint)) {
    return Promise.reject(new Error('Invalid navigation worker client configuration.'));
  }
  const expected = Buffer.from(config.serverFingerprint, 'hex');
  const request = Buffer.from(`${JSON.stringify(command)}\n`);
  if (request.length > MAX_MESSAGE_BYTES) return Promise.reject(new Error('Navigation worker command is too large.'));
  return new Promise((resolve, reject) => {
    let input = Buffer.alloc(0);
    let settled = false;
    const socket = tls.connect({
      host: '127.0.0.1', port: config.port, key: config.key, cert: config.cert, ca: config.ca,
      rejectUnauthorized: true, minVersion: 'TLSv1.2',
      checkServerIdentity(host, certificate) {
        const error = tls.checkServerIdentity(host, certificate);
        if (error) return error;
        if (!certificate.raw || !timingSafeEqual(createHash('sha256').update(certificate.raw).digest(), expected)) {
          return new Error('Unexpected navigation worker identity.');
        }
        return undefined;
      },
    });
    const timeout = setTimeout(() => finish(new Error('Navigation worker request timed out.')), REQUEST_TIMEOUT_MS);
    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      if (error) reject(error);
      else resolve(result);
    }
    socket.once('secureConnect', () => socket.write(request));
    socket.on('data', (chunk) => {
      input = Buffer.concat([input, chunk]);
      if (input.length > MAX_MESSAGE_BYTES) return finish(new Error('Navigation worker response is too large.'));
      const newline = input.indexOf(10);
      if (newline < 0) return;
      try {
        if (newline !== input.length - 1) throw new Error('Unexpected response data.');
        const response = JSON.parse(input.subarray(0, newline).toString('utf8'));
        if (!validateResponse(response)) throw new Error('Invalid response.');
        finish(null, response);
      } catch (error) {
        finish(new Error('Invalid navigation worker response.', { cause: error }));
      }
    });
    socket.once('error', () => finish(new Error('Navigation worker is unavailable.')));
    socket.once('close', () => finish(new Error('Navigation worker closed without a response.')));
  });
}
