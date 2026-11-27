import { transport, checkOrigin } from './transport.mjs';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { Devices, DESKTOP_TOKEN, RESOURCE_ID } from './devices.mjs';
import { defaultStateDir } from './state.mjs';
import { Store } from './store.mjs';
import { Settlements } from './settlements.mjs';
import { Problem, busy, invalid, notFound } from './errors.mjs';
import { streamPages } from './stream.mjs';
import { browserToken, isDesktopRequest, requireBrowserRequest, sessionCookie } from './browser-session.mjs';

const KEY = /^[A-Za-z0-9_-]{16,128}$/;
const HEADERS = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};
const BUILD = [['/', 'index.html', 'text/html'], ['/app.css', 'app.css', 'text/css'], ['/app.mjs', 'app.mjs', 'text/javascript']];

function json(res, code, data) {
  if (res.destroyed || res.writableEnded) return;
  const payload = JSON.stringify(data);
  const timer = setTimeout(() => res.destroy(), 10_000).unref();
  const disarm = () => clearTimeout(timer);
  res.once('finish', disarm);
  res.once('close', disarm);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(payload);
}
function number(query, key, fallback, min, max) {
  if (!query.has(key)) return fallback;
  const raw = query.get(key);
  const value = Number(raw);
  if (!/^(0|[1-9][0-9]{0,15})$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) throw invalid();
  return value;
}
function keys(query, allowed) {
  for (const key of query.keys()) if (!allowed.includes(key) || query.getAll(key).length !== 1) throw invalid();
}
function authenticate(devices, req, browser) {
  const auth = req.headers.authorization;
  const session = auth === undefined ? browserToken(req, browser) : null;
  const token = session ?? (auth?.startsWith('Bearer ') ? auth.slice(7) : null);
  const desktop = typeof token === 'string' && DESKTOP_TOKEN.test(token);
  const device = (!desktop || isDesktopRequest(req, browser)) && devices.authenticate(token, { browser: session !== null, desktop });
  if (!device) throw new Problem(401, 'unauthorized', 'Device access expired or unavailable.');
  return { device, token };
}
function canSee(device, id) { return device.workspaces.includes('*') || device.workspaces.includes(id); }
function requireScope(device, workspace) { if (!canSee(device, workspace)) throw notFound(); }
function rejectMethod(res, allowed) {
  res.setHeader('Allow', allowed);
  throw new Problem(405, 'method_not_allowed', 'Method not allowed.');
}
async function bodyJson(req) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new Problem(415, 'content_type', 'Expected application/json.');
  }
  const max = 64 * 1024; // JSON escaping may expand an 8 KiB Unicode message.
  if (Number(req.headers['content-length']) > max) throw new Problem(413, 'too_large', 'Request too large.');
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > max) throw new Problem(413, 'too_large', 'Request too large.');
    chunks.push(chunk);
  }
  let value;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); } catch { throw invalid(); }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  return value;
}
function catalog(items, device, sessions = false) {
  if (!Array.isArray(items) || items.length > 4096) throw new Problem(503, 'catalog_too_large', 'Catalog exceeds the supported size.');
  const result = [];
  for (const row of items) {
    if (!sessions && !canSee(device, row.id)) continue;
    if (typeof row.id !== 'string' || !RESOURCE_ID.test(row.id) || typeof row.name !== 'string' || Buffer.byteLength(row.name) > 512 ||
        (sessions && !validStatus(row.status))) throw new Error('Invalid catalog row.');
    result.push(sessions ? { id: row.id, name: row.name, status: row.status } : { id: row.id, name: row.name });
  }
  return result;
}
function validStatus(status) { return typeof status === 'string' && /^[a-z_]{1,24}$/.test(status); }
function receiptStatus(receipt) { return receipt.state === 'pending' ? 202 : 200; }
function queryPage(page, after, limit) {
  if (!page || !Array.isArray(page.items) || !Number.isSafeInteger(page.next) || page.next < after
      || typeof page.more !== 'boolean' || (page.more && page.next === after) || page.items.length > limit
      || !validStatus(page.status)) throw new Error('Invalid history page.');
  let prior = after;
  const items = page.items.map(({ seq, kind, text }) => {
    if (!Number.isSafeInteger(seq) || seq <= prior || seq > page.next || typeof text !== 'string' ||
        !['user', 'assistant'].includes(kind) || Buffer.byteLength(text) > 8192) throw new Error('Invalid history row.');
    prior = seq;
    return { seq, kind, text };
  });
  return { items, next: page.next, more: page.more, status: page.status };
}

export async function startHarbour({ adapter, stateDir = defaultStateDir(), port = 47831, tls = null, browser = null, heartbeatMs = 10_000 } = {}) {
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error('Invalid Host port.');
  for (const method of ['listWorkspaces', 'listSessions', 'read', 'follow', 'create', 'send', 'interrupt']) {
    if (typeof adapter?.[method] !== 'function') throw new Error(`Missing adapter method: ${method}`);
  }
  if (!Number.isSafeInteger(heartbeatMs) || heartbeatMs < 50 || heartbeatMs > 30_000) throw new Error('Invalid heartbeat interval.');
  const wire = await transport(tls);
  const assets = new Map(await Promise.all(BUILD.map(async ([route, name, type]) =>
    [route, { data: await readFile(new URL(`../web/${name}`, import.meta.url)), type }])));
  const devices = new Devices(stateDir);
  let store;
  try { store = new Store(stateDir); } catch (error) { devices.close(); throw error; }
  const settlements = new Settlements(store);
  const inflight = new Set();
  const reads = new Set();
  const dispatchCounts = new Map();
  const handlers = new Set();
  const streams = new Map();
  const transfers = new Map();
  let transferCount = 0;
  let artifacts;
  let streamCount = 0;
  let closing = false;
  let closePromise;
  const stop = new AbortController();

  // Keep slots occupied until the native call REALLY settles, even on timeout.
  // Otherwise stuck readers or impatient clients can create unbounded native work.
  async function nativeRead(fn, clientSignal) {
    if (closing || reads.size >= 32) throw busy();
    const timer = AbortSignal.timeout(15_000);
    const signal = AbortSignal.any([timer, clientSignal, stop.signal]);
    signal.throwIfAborted();
    const task = Promise.resolve().then(() => fn(signal));
    reads.add(task);
    const free = () => reads.delete(task);
    task.then(free, free);
    let onAbort;
    try {
      return await Promise.race([task, new Promise((_, reject) => {
        onAbort = () => reject(new Problem(503, 'read_timeout', 'Read interrupted. Reconnect to resume.'));
        signal.addEventListener('abort', onAbort, { once: true });
      })]);
    } finally { signal.removeEventListener('abort', onAbort); }
  }

  async function mutate({ req, res, device, key, w, s, action, webAccess }) {
    if (device.scope !== 'control') throw new Problem(403, 'read_only', 'This device has read access.');
    if (!KEY.test(key ?? '')) throw new Problem(400, 'invalid_key', 'Use a fresh 16–128 character Idempotency-Key.');
    const body = await bodyJson(req);
    const hasText = action === 'send';
    if (Object.keys(body).length !== (hasText ? 1 : 0) || (hasText && (typeof body.text !== 'string' || !body.text.trim()))) throw invalid();
    if (hasText && Buffer.byteLength(body.text) > 8192) throw new Problem(413, 'too_large', 'Message exceeds 8192 UTF-8 bytes.');
    if (closing || req.destroyed && !req.complete || res.destroyed) throw busy();
    // Authorize again after awaiting an untrusted body, immediately before the claim.
    const { device: current, token } = authenticate(devices, req, webAccess);
    requireScope(current, w);
    if (current.scope !== 'control') throw new Problem(403, 'read_only', 'This device has read access.');
    const count = dispatchCounts.get(device.id) ?? 0;
    const allowFresh = settlements.repair() && count < 4 && inflight.size < 16;
    const digest = createHmac('sha256', token).update(JSON.stringify([w, s, action, body.text ?? null])).digest('hex');
    const claim = store.claim({ device: device.id, key, digest, action, expiresAt: device.expiresAt, allowFresh });
    if (!claim.fresh) { json(res, receiptStatus(claim.receipt), claim.receipt); return; }

    const task = (async () => {
      let result;
      let state = 'done';
      try {
        if (action === 'create') {
          const created = await adapter.create(w);
          if (typeof created?.sessionId !== 'string' || !RESOURCE_ID.test(created.sessionId)) throw new Error('Invalid created session.');
          result = { sessionId: created.sessionId };
        } else {
          if (hasText) await adapter.send(w, s, body.text);
          else await adapter.interrupt(w, s);
          result = { accepted: true };
        }
      } catch (error) {
        if (error instanceof Problem && error.beforeDispatch === true) {
          state = 'rejected';
          result = { code: /^[a-z_]{1,40}$/.test(error.code) ? error.code : 'rejected' };
        } else {
          state = 'unknown';
        }
      }
      const saved = settlements.save({ device: device.id, key, state, result });
      return !saved ? { state: 'pending' } : result ? { state, result } : { state };
    })();
    inflight.add(task);
    dispatchCounts.set(device.id, count + 1);
    const free = () => {
      inflight.delete(task);
      const left = dispatchCounts.get(device.id) - 1;
      if (left) dispatchCounts.set(device.id, left); else dispatchCounts.delete(device.id);
    };
    task.then(free, free);
    const ac = new AbortController();
    try {
      // If the request takes a while, return the durable handle instead of tying
      // up an HTTP connection. Only the original dispatch can finish the receipt.
      const result = await Promise.race([task, delay(1500, { state: 'pending' }, { signal: ac.signal, ref: false })]);
      requireScope(authenticate(devices, req, webAccess).device, w);
      json(res, receiptStatus(result), result);
    } finally { ac.abort(); }
  }

  async function handle(req, res, mount = '') {
    for (const [key, value] of Object.entries(HEADERS)) res.setHeader(key, value);
    if (!mount && wire.origin) res.setHeader('Strict-Transport-Security', 'max-age=86400');
    if (!mount) checkOrigin(req, wire.origin);
    if (closing) throw busy();
    if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.url.length > 2048) throw invalid();
    const url = new URL(req.url, 'http://localhost');
    if (url.origin !== 'http://localhost' || url.username || url.password || url.hash) throw invalid();
    const { pathname, searchParams: query } = url;
    if (mount && !pathname.startsWith(`${mount}/`)) throw notFound();
    const path = pathname.slice(mount.length);
    const asset = assets.get(path);
    if (asset) {
      if (req.method !== 'GET' && req.method !== 'HEAD') rejectMethod(res, 'GET, HEAD');
      keys(query, []);
      res.writeHead(200, { 'Content-Type': `${asset.type}; charset=utf-8`, 'Content-Length': asset.data.length });
      res.end(req.method === 'HEAD' ? undefined : asset.data);
      return;
    }
    if (!path.startsWith('/v1/')) throw notFound();
    const webAccess = mount === '/harbour' ? browser : null;
    if (path === '/v1/invite' || path === '/v1/logout' || path === '/v1/desktop-invite' || path === '/v1/desktop-logout') {
      if (!webAccess) throw notFound();
      if (req.method !== 'POST') rejectMethod(res, 'POST');
      keys(query, []);
      const desktop = path.startsWith('/v1/desktop-');
      if (desktop) {
        if (!isDesktopRequest(req, webAccess)) throw new Problem(403, 'desktop_origin', 'Use the configured Harbour Desktop connection.');
      } else requireBrowserRequest(req, webAccess);
      const input = await bodyJson(req);
      if (closing || res.destroyed) throw busy();
      if (path.endsWith('logout')) {
        if (Object.keys(input).length !== 0) throw invalid();
        if (desktop) {
          const auth = req.headers.authorization;
          const token = auth?.startsWith('Bearer ') ? auth.slice(7) : '';
          if (!DESKTOP_TOKEN.test(token)) throw new Problem(401, 'unauthorized', 'Device access unavailable.');
          const device = devices.authenticate(token, { desktop: true });
          if (device) devices.revoke(device.id);
          json(res, 200, { revoked: true });
        } else {
          const token = browserToken(req, webAccess);
          const device = devices.authenticate(token, { browser: true });
          if (device) devices.revoke(device.id);
          res.setHeader('Set-Cookie', sessionCookie(webAccess, '', 0));
          json(res, 200, { ok: true });
        }
        return;
      }
      const { invite, proof } = input;
      const grant = devices.redeemInvite(invite, proof, { desktop });
      if (!grant) throw new Problem(410, 'invite_unavailable', 'This invitation has expired or has already been used.');
      if (desktop) json(res, 200, grant);
      else {
        res.setHeader('Set-Cookie', sessionCookie(webAccess, grant.token, grant.device.expiresAt));
        json(res, 200, { ok: true });
      }
      return;
    }
    const { device } = authenticate(devices, req, webAccess);
    const ac = new AbortController();
    res.once('close', () => ac.abort());
    const signal = AbortSignal.any([stop.signal, ac.signal]);
    const [, , domain, rawW, resource, rawS, verb, ...extra] = path.split('/');
    if (extra.length) throw notFound();
    const getOnly = () => { if (req.method !== 'GET') rejectMethod(res, 'GET'); };
    if (domain === 'me' && rawW === undefined) {
      getOnly(); keys(query, []); json(res, 200, { protocol: 1, device }); return;
    }
    if (domain === 'operations' && resource === undefined) {
      getOnly();
      settlements.repair();
      if (rawW === undefined) {
        keys(query, ['limit']); json(res, 200, { items: store.recent(device.id, number(query, 'limit', 20, 1, 100)) }); return;
      }
      keys(query, []);
      const receipt = KEY.test(rawW) && store.get(device.id, rawW);
      if (!receipt) throw notFound();
      json(res, 200, receipt); return;
    }
    if (domain !== 'workspaces') throw notFound();
    if (rawW === undefined) {
      getOnly(); keys(query, []);
      const items = await nativeRead((signal) => adapter.listWorkspaces(signal, device.workspaces), signal);
      const { device: current } = authenticate(devices, req, webAccess);
      json(res, 200, { items: catalog(items, current) }); return;
    }
    const decodeId = (raw) => {
      let id; try { id = decodeURIComponent(raw); } catch { throw invalid(); }
      if (!RESOURCE_ID.test(id)) throw notFound();
      return id;
    };
    const w = decodeId(rawW);
    requireScope(device, w);
    if (resource === 'artifacts' && verb === undefined) {
      getOnly(); keys(query, []);
      const { Artifacts } = await import('./artifacts.mjs');
      if (closing) throw busy();
      const available = await nativeRead((signal) => adapter.listWorkspaces(signal, [w]), signal);
      if (!available.some(row => row.id === w)) throw notFound();
      requireScope(authenticate(devices, req, webAccess).device, w);
      artifacts ??= new Artifacts(stateDir);
      if (rawS === undefined) { json(res, 200, { items: artifacts.list(w) }); return; }
      const count = transfers.get(device.id) ?? 0;
      if (count >= 2 || transferCount >= 8) throw new Problem(429, 'transfer_limit', 'Too many downloads.');
      const { meta, data } = artifacts.get(w, decodeId(rawS));
      transfers.set(device.id, count + 1); transferCount++;
      const timer = setTimeout(() => res.destroy(), 30_000).unref();
      let released = false;
      function free() {
        if (released) return;
        released = true; clearTimeout(timer); transferCount--;
        const left = transfers.get(device.id) - 1;
        if (left) transfers.set(device.id, left); else transfers.delete(device.id);
      }
      res.once('finish', free); res.once('close', free);
      const name = encodeURIComponent(meta.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': data.length,
        'Content-Disposition': `attachment; filename="download"; filename*=UTF-8''${name}` });
      res.end(data); return;
    }
    if (resource !== 'sessions') throw notFound();
    const s = rawS === undefined ? null : decodeId(rawS);
    if (s === null && req.method === 'GET') {
      keys(query, []);
      const items = await nativeRead((signal) => adapter.listSessions(w, signal), signal);
      requireScope(authenticate(devices, req, webAccess).device, w);
      json(res, 200, { items: catalog(items, device, true) }); return;
    }
    const action = s === null ? 'create' : verb === 'messages' ? 'send' : verb === 'interrupt' ? 'interrupt' : null;
    if (action) {
      if (req.method !== 'POST') rejectMethod(res, s === null ? 'GET, POST' : 'POST');
      keys(query, []);
      await mutate({ req, res, device, key: req.headers['idempotency-key'], w, s, action, webAccess }); return;
    }
    if (verb === 'position') {
      getOnly(); keys(query, []);
      if (!adapter.position) throw new Problem(501, 'position_unavailable', 'Tail positioning unavailable.');
      const { next } = await nativeRead((signal) => adapter.position(w, s, { signal }), signal);
      if (!Number.isSafeInteger(next) || next < 0) throw new Error('Invalid native position.');
      requireScope(authenticate(devices, req, webAccess).device, w); json(res, 200, { next }); return;
    }
    if (!['history', 'events'].includes(verb)) throw notFound();
    getOnly(); keys(query, verb === 'history' ? ['after', 'limit'] : ['after']);
    const after = number(query, 'after', 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = verb === 'history' ? number(query, 'limit', 60, 1, 100) : 48;
    const authorize = () => requireScope(authenticate(devices, req, webAccess).device, w);
    const read = async (cursor) => queryPage(await nativeRead((signal) => adapter.read(w, s, { after: cursor, limit, signal }), signal), cursor, limit);
    if (verb === 'history') {
      const page = await read(after); authorize(); json(res, 200, page); return;
    }
    const count = streams.get(device.id) ?? 0;
    if (count >= 4 || streamCount >= 32) throw new Problem(429, 'stream_limit', 'Too many open streams.');
    streams.set(device.id, count + 1); streamCount++;
    try {
      await streamPages({ res, signal, after, authorize, read, heartbeat: heartbeatMs,
        follow: async (notify) => {
          const fn = await nativeRead(async (sig) => {
            // The setup deadline may expire, but a successfully registered
            // subscription lives until client disconnect or Host shutdown.
            const dispose = await adapter.follow(w, s, notify, signal);
            if (sig.aborted) { await dispose?.(); sig.throwIfAborted(); }
            return dispose;
          }, signal);
          return fn;
        } });
    } finally {
      const remaining = streams.get(device.id) - 1;
      if (remaining) streams.set(device.id, remaining); else streams.delete(device.id);
      streamCount--;
    }
  }
  // Only the in-process Web adapter supplies a mount prefix. Device bearer
  // checks and command limits apply identically on both transports.
  function dispatch(req, res, mount) {
    const handler = handle(req, res, mount).catch((error) => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) { res.destroy(); return; }
      if (!req.complete) res.setHeader('Connection', 'close');
      const e = error instanceof Problem ? error : new Problem(503, 'unavailable', 'Host temporarily unavailable.');
      if (e.status === 401) res.setHeader('WWW-Authenticate', 'Bearer realm="Harbour"');
      json(res, e.status, { error: { code: e.code, message: e.message } });
    });
    handlers.add(handler);
    const free = () => handlers.delete(handler);
    handler.then(free, free);
    return handler;
  }
  const server = wire.makeServer({ maxHeaderSize: 8192, headersTimeout: 10_000, requestTimeout: 15_000, connectionsCheckingInterval: 1000 }, (req, res) => {
    dispatch(req, res, '');
  });
  server.maxConnections = 96;
  server.keepAliveTimeout = 5000;
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  } catch (error) { store.close(); devices.close(); throw error; }
  return { port: server.address().port, serve(req, res, mount) { return dispatch(req, res, mount); }, close() {
    if (closePromise) return closePromise;
    closing = true;
    stop.abort();
    closePromise = (async () => {
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
      // A stuck native call must not unblock a second generation. Keep the
      // process-owned lease even after the close grace period. A process exit
      // releases it and recovery converts the remaining reservations to unknown.
      const drained = Promise.allSettled([...handlers, ...inflight, ...reads]).then(() => {
        settlements.repair(true);
        try { artifacts?.close(); } finally {
          try { store.close(); } finally { devices.close(); }
        }
      });
      const grace = new AbortController();
      try { await Promise.race([drained, delay(2000, undefined, { signal: grace.signal, ref: false })]); }
      finally { grace.abort(); }
    })();
    return closePromise;
  } };
}
