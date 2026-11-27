import http from 'node:http';
import https from 'node:https';
import { createSecureContext } from 'node:tls';
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isAbsolute } from 'node:path';
import { Problem } from './errors.mjs';

const LOCAL = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::[1-9][0-9]{0,4})?$/i;
export function tlsFromEnv(env = process.env) {
  const { HARBOUR_HTTPS_ORIGIN: origin, HARBOUR_TLS_CERT: certFile, HARBOUR_TLS_KEY: keyFile } = env;
  return [origin, certFile, keyFile].every(x => x === undefined) ? null : { origin, certFile, keyFile };
}
export function canonicalOrigin(origin) {
  let url;
  try { url = new URL(origin); } catch { throw new Error('Set an HTTPS origin, certificate and private key together.'); }
  if (url.protocol !== 'https:' || ![url.origin, url.origin + '/'].includes(origin)) throw new Error('Use one canonical HTTPS origin without a path, credentials or query.');
  return url.origin;
}
async function pem(path, secret = false) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Use an absolute TLS file path.');
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size < 1 || info.size > 128 * 1024 || (secret && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
      throw new Error('Use a regular PEM file and an owner-only key (0600 or 0400).');
    }
    const data = Buffer.alloc(info.size);
    let pos = 0;
    while (pos < data.length) {
      const { bytesRead } = await file.read(data, pos, data.length - pos, pos);
      if (!bytesRead) throw new Error('TLS file changed while reading.');
      pos += bytesRead;
    }
    return data;
  } finally { await file.close(); }
}
export async function transport(config) {
  if (!config) return { origin: null, makeServer: (options, handler) => http.createServer(options, handler) };
  const origin = canonicalOrigin(config.origin);
  const [cert, key] = await Promise.all([pem(config.certFile), pem(config.keyFile, true)]);
  const tls = { cert, key, minVersion: 'TLSv1.3', handshakeTimeout: 5000 };
  createSecureContext(tls); // Fail closed before acquiring the journal lease.
  return { origin, makeServer: (options, handler) => https.createServer({ ...options, ...tls }, handler) };
}
// Discovery stays on the owner's loopback interface even with an external TLS
// origin. Verify the configured DNS name and ordinary CA chain on that connection.
export async function localCatalog(port, token, origin) {
  const tlsOrigin = origin ? new URL(canonicalOrigin(origin)) : null;
  const transport = tlsOrigin ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.get({ hostname: '127.0.0.1', port, path: '/v1/workspaces',
      ...(tlsOrigin && { servername: tlsOrigin.hostname, rejectUnauthorized: true }),
      headers: { host: tlsOrigin?.host || `127.0.0.1:${port}`, authorization: `Bearer ${token}` },
      agent: false, signal: AbortSignal.timeout(10_000),
    }, (res) => {
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`Catalog returned HTTP ${res.statusCode}.`)); return; }
      const chunks = []; let size = 0;
      res.on('error', reject);
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) { res.destroy(new Error('Catalog limit exceeded.')); return; }
        chunks.push(chunk);
      });
      res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks)).items); } catch (error) { reject(error); } });
    });
    request.on('error', reject);
  });
}
export function checkOrigin(req, externalOrigin) {
  const host = req.headers.host;
  const allowed = externalOrigin ? `https://${host}` === externalOrigin : LOCAL.test(host ?? '');
  const expected = externalOrigin || `http://${host}`;
  if (!allowed || (req.headers.origin !== undefined && req.headers.origin !== expected) || req.headers['sec-fetch-site'] === 'cross-site') {
    throw new Problem(403, 'origin_denied', 'Use the configured Harbour address.');
  }
}
