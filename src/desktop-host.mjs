import { createHash, randomBytes } from 'node:crypto';
import { Problem } from './errors.mjs';

const ROUTE = '/api/harbour-desktop';
const DEVICE_KEY = 'harbour-remote/desktop-device';
const MARKER = 'X-Harbour-Desktop';
const MOUNT = '/harbour';
const RESOURCE_ID = /^[A-Za-z0-9_][A-Za-z0-9._:@-]{0,191}$/;
const KEY = /^[A-Za-z0-9_-]{16,128}$/;
const TOKEN = /^hbd1_[A-Za-z0-9_-]{43}$/;
const LINK = /^(https:\/\/[^/?#]+)\/harbour\/#desktop=(hdi1_[A-Za-z0-9_-]{43})$/;
const GOOGLE_PATH = '/harbour/google/continue/';
const GOOGLE_ID = /^[A-Za-z0-9_-]{43}$/;
const JSON_TYPE = 'application/json';
const SSE_TYPE = 'text/event-stream';
const INPUT_BYTES = 68 * 1024;
const GRANT_BYTES = 32 * 1024;
const OUTPUT_BYTES = 6 * 1024 * 1024;
const STREAM_BYTES = 32 * 1024 * 1024;
const PROOF_TTL = 10 * 60_000;
const MAX_PROOFS = 8;

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const only = (value, keys) => Object.keys(value).every(key => keys.includes(key));
const invalid = () => new Problem(400, 'invalid_request', 'Invalid Desktop bridge request.');
const upstreamUnavailable = () => new Problem(502, 'upstream_unavailable', 'Harbour could not be reached or returned an invalid response.');
const credentialUnavailable = () => new Problem(503, 'credential_unavailable', 'The Desktop credential store is unavailable.');
const busy = () => new Problem(429, 'busy', 'The Desktop bridge is busy.');
const mediaType = headers => headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();

function safeOrigin(value) {
  if (typeof value !== 'string' || value.length > 512 || !value.startsWith('https://')) return;
  const authority = value.slice('https://'.length);
  if (!authority || authority.endsWith(':') || /[/?#@\\%\s\p{Cc}\p{Cf}]/u.test(authority)) return;
  try {
    const { origin } = new URL(value);
    if (origin.length <= 512) return origin;
  } catch { return undefined; }
}

function parseLink(value) {
  const match = typeof value === 'string' && value.length <= 1024 && LINK.exec(value);
  const origin = match && safeOrigin(match[1]);
  if (!origin) throw new Problem(400, 'invalid_invite', 'Use a Harbour Desktop invitation link on HTTPS.');
  return { origin, invite: match[2] };
}

function metadata(value) {
  if (!object(value)) return;
  const { id, label, scope, workspaces, expiresAt } = value;
  if (typeof id !== 'string' || !/^d_[A-Za-z0-9_-]{16}$/.test(id) ||
    typeof label !== 'string' || !label.trim() || label.length > 80 || /[\p{Cc}\p{Cf}]/u.test(label) ||
    !['read', 'control'].includes(scope) || !Array.isArray(workspaces) || !workspaces.length || workspaces.length > 128 ||
    !workspaces.every(id => typeof id === 'string' && (RESOURCE_ID.test(id) || (id === '*' && workspaces.length === 1))) ||
    !Number.isSafeInteger(expiresAt) || expiresAt <= 0 || expiresAt > 8.64e15) return;
  return { id, label, scope, workspaces: [...workspaces], expiresAt };
}

function grant(origin, value) {
  const device = metadata(value?.device);
  if (!device || typeof value?.token !== 'string' || !TOKEN.test(value.token) ||
    [device.label, ...device.workspaces].some(field => field.includes(value.token))) return;
  return { origin, token: value.token, device };
}

function storedGrant(record) {
  const payload = record?.kind === 'grant' ? record.payload : undefined;
  const origin = safeOrigin(payload?.origin);
  if (origin && origin === payload.origin) return grant(origin, payload);
}

function statusOf(value) {
  if (!value || value.device.expiresAt <= Date.now()) return { paired: false };
  return { paired: true, origin: value.origin, expiresAt: value.device.expiresAt, device: value.device };
}

function resourceSegment(raw) {
  if (!/^(?:[A-Za-z0-9._:@-]|%3[aA]|%40)+$/.test(raw)) throw invalid();
  const id = decodeURIComponent(raw);
  if (!RESOURCE_ID.test(id)) throw invalid();
  return encodeURIComponent(id);
}

function querySuffix(raw, allowed) {
  if (raw === undefined) return '';
  const seen = new Set();
  for (const field of raw.split('&')) {
    const match = /^(after|limit)=(0|[1-9][0-9]{0,15})$/.exec(field);
    if (!match) throw invalid();
    const [, key, digits] = match;
    const number = Number(digits);
    if (!allowed.includes(key) || seen.has(key) || !Number.isSafeInteger(number) ||
      (key === 'limit' && (number < 1 || number > 100))) throw invalid();
    seen.add(key);
  }
  return `?${raw}`;
}

function requestTarget(data) {
  const { method, path, key, body } = data;
  if (!only(data, ['action', 'method', 'path', 'key', 'body']) || !['GET', 'POST'].includes(method) ||
    typeof path !== 'string' || path.length > 2048 || !path.startsWith('/v1/')) throw invalid();
  const queryIndex = path.indexOf('?');
  const pathname = queryIndex < 0 ? path : path.slice(0, queryIndex);
  const query = queryIndex < 0 ? undefined : path.slice(queryIndex + 1);
  const [, , domain, w, resource, s, verb, ...extra] = pathname.split('/');
  if (extra.length) throw invalid();

  if (method === 'GET' && (Object.hasOwn(data, 'key') || Object.hasOwn(data, 'body'))) throw invalid();
  if (method === 'GET' && w === undefined && ['me', 'workspaces'].includes(domain)) {
    return { path: `/v1/${domain}${querySuffix(query, [])}` };
  }
  if (method === 'GET' && domain === 'operations' && resource === undefined) {
    if (w === undefined) return { path: `/v1/operations${querySuffix(query, ['limit'])}` };
    if (KEY.test(w)) return { path: `/v1/operations/${w}${querySuffix(query, [])}` };
  }
  if (domain !== 'workspaces' || resource !== 'sessions') throw invalid();
  let target = `/v1/workspaces/${resourceSegment(w)}/sessions`;
  if (s !== undefined) {
    if (verb === undefined) throw invalid();
    target += `/${resourceSegment(s)}/${verb}`;
  }

  if (method === 'GET') {
    if (s === undefined || verb === 'position') return { path: target + querySuffix(query, []) };
    if (verb === 'history') return { path: target + querySuffix(query, ['after', 'limit']) };
    if (verb === 'events') return { path: target + querySuffix(query, ['after']), events: true };
    throw invalid();
  }
  if (s !== undefined && !['messages', 'interrupt'].includes(verb)) throw invalid();
  if (typeof key !== 'string' || !KEY.test(key)) throw new Problem(400, 'invalid_key', 'Use a valid Idempotency-Key.');
  if (!object(body)) throw invalid();
  if (verb === 'messages') {
    if (!only(body, ['text']) || typeof body.text !== 'string' || !body.text.trim()) throw invalid();
    if (Buffer.byteLength(body.text) > 8192) throw new Problem(413, 'too_large', 'Message exceeds 8192 UTF-8 bytes.');
  } else if (Object.keys(body).length) {
    throw invalid();
  }
  return { path: target + querySuffix(query, []) };
}

function responseHeaders(type) {
  return { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
}

function json(status, data) {
  return new Response(JSON.stringify(data), { status, headers: responseHeaders(JSON_TYPE) });
}

function discard(body) {
  if (body) void body.cancel().catch(() => {});
}

function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function deadline(controller, duration, problem) {
  const timer = setTimeout(() => controller.abort(problem), duration);
  return () => clearTimeout(timer);
}

async function readJson(message, signal, maxBytes, fromUpstream = false) {
  const bad = fromUpstream ? upstreamUnavailable : invalid;
  const tooLarge = fromUpstream ? bad : () => new Problem(413, 'too_large', 'Desktop bridge request is too large.');
  if (!message.body) throw bad();
  if (Number(message.headers.get('content-length')) > maxBytes) {
    if (fromUpstream) discard(message.body);
    throw tooLarge();
  }
  const reader = message.body.getReader();
  let done = false;
  try {
    const chunks = [];
    let size = 0;
    for (;;) {
      signal.throwIfAborted();
      const item = await abortable(reader.read(), signal);
      if (item.done) { done = true; break; }
      size += item.value.byteLength;
      if (size > maxBytes) throw tooLarge();
      chunks.push(item.value);
    }
    signal.throwIfAborted();
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
    const value = JSON.parse(text);
    if (!object(value)) throw bad();
    return value;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Problem) throw error;
    throw bad();
  } finally {
    // The carrier closes unread uploads after sending the response. Cancelling
    // the incoming Node stream here could destroy the socket before that write.
    if (fromUpstream && !done) discard(reader);
    reader.releaseLock();
  }
}

function streamBody(body, signal, maxBytes, token, finish) {
  const reader = body.getReader();
  const secret = Buffer.from(token);
  let tail = Buffer.alloc(0);
  let bytes = 0;
  let closed = false;
  let onAbort;
  function end(output, cancelUpstream) {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', onAbort);
    if (cancelUpstream) discard(reader);
    reader.releaseLock();
    finish();
    output?.close();
  }
  return new ReadableStream({
    start(output) {
      onAbort = () => end(output, true);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    },
    async pull(output) {
      try {
        while (!closed) {
          const { value, done } = await reader.read();
          if (closed) return;
          if (done) {
            if (tail.length) output.enqueue(tail);
            end(output, false);
            return;
          }
          bytes += value.byteLength;
          if (bytes > maxBytes) { end(output, true); return; }
          // Keep a possible prefix of the bearer across chunk boundaries.
          const data = tail.length ? Buffer.concat([tail, value]) : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          if (data.includes(secret)) { end(output, true); return; }
          let keep = Math.min(data.length, secret.length - 1);
          while (keep && !data.subarray(-keep).equals(secret.subarray(0, keep))) keep--;
          tail = keep ? Buffer.from(data.subarray(-keep)) : Buffer.alloc(0);
          if (data.length > keep) {
            output.enqueue(data.subarray(0, data.length - keep));
            return;
          }
        }
      } catch {
        // The client reconnects from its last applied SSE cursor on EOF.
        end(output, true);
      }
    },
    cancel() { end(undefined, true); },
  }, { highWaterMark: 0 });
}

export function applyDesktopHost(ctx, {
  fetcher = globalThis.fetch,
  inputMs = 5_000, exchangeMs = 25_000, revokeMs = 5_000, streamMs = 5 * 60_000,
  maxActive = 12, maxStreams = 3, streamBytes = STREAM_BYTES,
} = {}) {
  const { credentials } = ctx;
  const lifetime = new AbortController();
  let deviceLifetime = new AbortController();
  let active = 0;
  let streams = 0;
  let changing = false;
  const proofs = new Map();
  let googleFlow;

  function proofFor(origin, invite) {
    const id = createHash('sha256').update(origin).update('\n').update(invite).digest('hex');
    const now = Date.now();
    for (const [key, entry] of proofs) if (entry.until <= now) proofs.delete(key);
    let entry = proofs.get(id);
    if (!entry) {
      if (proofs.size >= MAX_PROOFS) proofs.delete(proofs.keys().next().value);
      entry = { value: randomBytes(32).toString('base64url'), until: now + PROOF_TTL };
      proofs.set(id, entry);
    }
    return { id, proof: entry.value };
  }

  function stopDeviceRequests() {
    const previous = deviceLifetime;
    deviceLifetime = new AbortController();
    previous.abort();
  }

  async function readGrant() {
    try { return storedGrant(await credentials.readRecord(DEVICE_KEY)); }
    catch { throw credentialUnavailable(); }
  }

  async function upstream(origin, path, { method = 'POST', token, key, body, events, signal }) {
    signal.throwIfAborted();
    const headers = new Headers({ [MARKER]: '1', Accept: events ? `${SSE_TYPE}, ${JSON_TYPE}` : JSON_TYPE });
    if (token) headers.set('Authorization', `Bearer ${token}`);
    if (body !== undefined) headers.set('Content-Type', JSON_TYPE);
    if (key !== undefined) headers.set('Idempotency-Key', key);
    let result;
    try {
      const pending = Promise.resolve(fetcher(`${origin}${MOUNT}${path}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal,
        credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
      }));
      result = await abortable(pending.then(response => {
        if (signal.aborted) discard(response.body);
        return response;
      }), signal);
    } catch {
      signal.throwIfAborted();
      throw upstreamUnavailable();
    }
    if (signal.aborted || result.redirected || (result.status >= 300 && result.status < 400)) {
      discard(result.body);
      signal.throwIfAborted();
      throw upstreamUnavailable();
    }
    return result;
  }

  async function upstreamJson(result, signal, maxBytes) {
    if (mediaType(result.headers) !== JSON_TYPE) {
      discard(result.body);
      throw upstreamUnavailable();
    }
    return readJson(result, signal, maxBytes, true);
  }

  async function revoke(current) {
    if (!current) return false;
    const controller = new AbortController();
    const stop = deadline(controller, revokeMs, upstreamUnavailable());
    const signal = AbortSignal.any([lifetime.signal, controller.signal]);
    try {
      const result = await upstream(current.origin, '/v1/desktop-logout', { token: current.token, body: {}, signal });
      if (!result.ok) { discard(result.body); return false; }
      const value = await upstreamJson(result, signal, GRANT_BYTES);
      return value.revoked === true;
    } catch { return false; }
    finally { stop(); }
  }

  async function pair({ origin, invite }, incoming) {
    const { id, proof } = proofFor(origin, invite);
    const controller = new AbortController();
    const stop = deadline(controller, exchangeMs, new Problem(504, 'upstream_timeout', 'Harbour did not respond in time.'));
    const signal = AbortSignal.any([incoming, lifetime.signal, controller.signal]);
    let next;
    try {
      const result = await upstream(origin, '/v1/desktop-invite', { body: { invite, proof }, signal });
      if (!result.ok) {
        discard(result.body);
        if (result.status === 410) throw new Problem(410, 'invite_unavailable', 'The Desktop invitation has expired or was already used.');
        if (result.status === 429) throw busy();
        throw upstreamUnavailable();
      }
      const value = await upstreamJson(result, signal, GRANT_BYTES);
      next = grant(origin, value);
      if (!next || !statusOf(next).paired) throw upstreamUnavailable();
    } finally { stop(); }

    const response = await saveGrant(next, signal);
    proofs.delete(id);
    googleFlow = undefined;
    return response;
  }

  async function saveGrant(next, signal) {
    let previous;
    try {
      await credentials.modifyRecord(DEVICE_KEY, async current => {
        signal.throwIfAborted();
        previous = storedGrant(current);
        return { kind: 'grant', payload: next };
      });
    } catch { throw credentialUnavailable(); }
    stopDeviceRequests();
    if (previous && (previous.origin !== next.origin || previous.token !== next.token)) await revoke(previous);
    return json(200, statusOf(next));
  }

  async function google(data, incoming) {
    const starting = data.action === 'google_start';
    const origin = starting ? safeOrigin(typeof data.origin === 'string' ? data.origin.replace(/\/$/, '') : undefined) : googleFlow?.origin;
    if (starting && !origin) throw new Problem(400, 'invalid_origin', 'Enter a Harbour HTTPS server origin.');
    if (!starting && (!googleFlow || googleFlow.id !== data.id || googleFlow.until <= Date.now())) {
      throw new Problem(410, 'google_expired', 'Google sign-in expired. Start again.');
    }
    if (starting) googleFlow = undefined;
    const flow = googleFlow;
    const proof = starting ? randomBytes(32).toString('base64url') : flow.proof;
    const controller = new AbortController();
    const stop = deadline(controller, exchangeMs, new Problem(504, 'upstream_timeout', 'Harbour did not respond in time.'));
    const signal = AbortSignal.any([incoming, lifetime.signal, controller.signal]);
    let next;
    try {
      const result = await upstream(origin, starting ? '/google/start' : '/google/finish', { body: { proof }, signal });
      if (!starting && result.status === 202) {
        discard(result.body);
        return json(202, { status: 'pending' });
      }
      if (result.status !== 200) {
        discard(result.body);
        if (result.status === 404 || (!starting && result.status === 403)) {
          googleFlow = undefined;
          if (starting) throw new Problem(404, 'google_disabled', 'Google sign-in is unavailable on this Harbour server.');
          if (result.status === 403) throw new Problem(403, 'google_denied', 'Google sign-in was denied.');
          throw new Problem(410, 'google_expired', 'Google sign-in expired. Start again.');
        }
        if (result.status === 429 || result.status === 503) throw busy();
        throw upstreamUnavailable();
      }
      const value = await upstreamJson(result, signal, GRANT_BYTES);
      if (starting) {
        const prefix = `${origin}${GOOGLE_PATH}`;
        const id = typeof value.url === 'string' && value.url.startsWith(prefix) ? value.url.slice(prefix.length) : '';
        if (id.length !== 43 || !GOOGLE_ID.test(id) || id === proof) throw upstreamUnavailable();
        googleFlow = { id, origin, proof, until: Date.now() + PROOF_TTL };
        const code = createHash('sha256').update(proof).digest('hex').slice(0, 8);
        return json(200, { url: `${prefix}${id}`, code });
      }
      if (googleFlow !== flow) throw new Problem(410, 'google_expired', 'Google sign-in expired. Start again.');
      next = grant(origin, value);
      if (!next || !statusOf(next).paired || JSON.stringify(next.device).includes(proof)) throw upstreamUnavailable();
    } finally { stop(); }
    const response = await saveGrant(next, signal);
    googleFlow = undefined;
    return response;
  }

  async function disconnect(incoming) {
    const current = await readGrant();
    incoming.throwIfAborted();
    lifetime.signal.throwIfAborted();
    try { await credentials.deleteRecord(DEVICE_KEY); } catch { throw credentialUnavailable(); }
    proofs.clear();
    googleFlow = undefined;
    stopDeviceRequests();
    return json(200, { paired: false, revoked: await revoke(current) });
  }

  async function forward(data, incoming) {
    const target = requestTarget(data);
    const controller = new AbortController();
    const signal = AbortSignal.any([incoming, lifetime.signal, deviceLifetime.signal, controller.signal]);
    const current = await readGrant();
    signal.throwIfAborted();
    if (!statusOf(current).paired) throw new Problem(401, 'not_paired', 'Pair Harbour Desktop first.');
    if (target.events && streams >= maxStreams) throw busy();
    if (target.events) streams++;
    let stop = deadline(controller, exchangeMs, new Problem(504, 'upstream_timeout', 'Harbour did not respond in time.'));
    const finish = () => {
      stop();
      if (target.events) streams--;
    };
    let streamOwnsSlot = false;
    try {
      const result = await upstream(current.origin, target.path, { ...target, method: data.method,
        token: current.token, key: data.key, body: data.body, signal });
      if (target.events && result.ok) {
        if (mediaType(result.headers) !== SSE_TYPE || !result.body) {
          discard(result.body);
          throw upstreamUnavailable();
        }
        stop();
        stop = deadline(controller, streamMs, upstreamUnavailable());
        const body = streamBody(result.body, signal, streamBytes, current.token, finish);
        streamOwnsSlot = true;
        return new Response(body, { status: result.status, headers: { ...responseHeaders(SSE_TYPE), 'X-Accel-Buffering': 'no' } });
      }
      const value = await upstreamJson(result, signal, OUTPUT_BYTES);
      const text = JSON.stringify(value);
      if (Buffer.byteLength(text) > OUTPUT_BYTES || text.includes(current.token)) throw upstreamUnavailable();
      return new Response(text, { status: result.status, headers: responseHeaders(JSON_TYPE) });
    } finally {
      if (!streamOwnsSlot) finish();
    }
  }

  async function handle(request) {
    // Connection's exact route dispatcher has already authenticated an owner.
    // Electron supplies its owner cookie and can strip Origin and Host.
    const url = new URL(request.url);
    if (url.pathname !== ROUTE || /[?#]/.test(url.href) || request.headers.get(MARKER) !== '1') {
      return json(403, { error: { code: 'forbidden', message: 'Desktop bridge marker required.' } });
    }
    if (mediaType(request.headers) !== JSON_TYPE) {
      return json(415, { error: { code: 'content_type', message: 'Expected application/json.' } });
    }
    if (active >= maxActive || lifetime.signal.aborted) return json(429, { error: { code: 'busy', message: 'The Desktop bridge is busy.' } });
    active++;
    try {
      const controller = new AbortController();
      const signal = AbortSignal.any([request.signal, lifetime.signal, controller.signal]);
      const stop = deadline(controller, inputMs, new Problem(408, 'request_timeout', 'The Desktop request body timed out.'));
      let data;
      try { data = await readJson(request, signal, INPUT_BYTES); }
      finally { stop(); }
      if (data.action === 'status' && only(data, ['action'])) return json(200, statusOf(await readGrant()));
      if (data.action === 'request') return await forward(data, request.signal);
      const fields = { pair: ['link'], disconnect: [], google_start: ['origin'], google_finish: ['id'], google_cancel: ['id'] };
      if (typeof data.action !== 'string' || !Object.hasOwn(fields, data.action) || !only(data, ['action', ...fields[data.action]])) throw invalid();
      if (data.action === 'google_cancel') {
        if (googleFlow && googleFlow.id === data.id) googleFlow = undefined;
        return json(200, { cancelled: true });
      }
      if (changing) throw busy();
      changing = true;
      try {
        if (data.action === 'pair') return await pair(parseLink(data.link), request.signal);
        if (data.action === 'disconnect') return await disconnect(request.signal);
        return await google(data, request.signal);
      } finally { changing = false; }
    } catch (error) {
      const issue = error instanceof Problem ? error : new Problem(503, 'unavailable', 'The Desktop bridge is unavailable.');
      return json(issue.status, { error: { code: issue.code, message: issue.message } });
    } finally { active--; }
  }

  ctx.effect(() => {
    const unregister = ctx.connection.fetch.register({ path: ROUTE, methods: ['POST'], requestBody: 'streaming', fetch: handle });
    return async () => {
      lifetime.abort();
      proofs.clear();
      googleFlow = undefined;
      await unregister();
    };
  }, 'harbour: Desktop Host bridge');
}
