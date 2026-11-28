import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import { isDesktopRequest } from './browser-session.mjs';
import { RESOURCE_ID } from './devices.mjs';

export const GOOGLE_PATH = '/harbour/google';
const CALLBACK = `${GOOGLE_PATH}/callback`;
const AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
const JWKS = 'https://www.googleapis.com/oauth2/v3/certs';
const TTL = 10 * 60_000;
const CAPACITY = 128;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const EMAIL = /^[^@\s\p{Cc}\p{Cf}]+@[^@\s\p{Cc}\p{Cf}]+$/u;
const random = () => randomBytes(32).toString('base64url');
const digest = value => createHash('sha256').update(value).digest();
const secret = value => typeof value === 'string' && SECRET.test(value) && Buffer.from(value, 'base64url').toString('base64url') === value;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const escape = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

export function googleConfig(env = process.env) {
  const { HARBOUR_GOOGLE_CLIENT_ID: clientId, HARBOUR_GOOGLE_CLIENT_SECRET: clientSecret, HARBOUR_GOOGLE_ACCESS: raw } = env;
  if (clientId === undefined && clientSecret === undefined && raw === undefined) return null;
  if (!clientId || /\s/.test(clientId) || !clientSecret || /\s/.test(clientSecret) || !raw || raw.length > 64 * 1024) {
    throw new Error('Invalid Harbour Google configuration');
  }
  const access = JSON.parse(raw);
  if (!object(access)) throw new Error('Invalid Harbour Google access map');
  const accounts = new Map();
  for (const [email, rule] of Object.entries(access)) {
    if (email.length > 254 || !EMAIL.test(email) || !object(rule) || Object.keys(rule).length !== 2 ||
        typeof rule.workspace !== 'string' || !RESOURCE_ID.test(rule.workspace) || !['read', 'control'].includes(rule.scope)) {
      throw new Error('Invalid Harbour Google access rule');
    }
    accounts.set(email, { workspace: rule.workspace, scope: rule.scope });
  }
  return { clientId, clientSecret, accounts };
}

async function readGoogle(response, maxBytes) {
  if (!response.ok || !response.body) throw new Error('Google endpoint unavailable');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('Google response too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function googleVerifier({ fetcher, now, clientId }) {
  let keys = new Map();
  let expires = 0;
  let refreshed = -Infinity;
  let loading;
  async function refresh() {
    const response = await fetcher(JWKS, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    const payload = await readGoogle(response, 64 * 1024);
    if (!Array.isArray(payload.keys) || payload.keys.length > 32) throw new Error('Invalid Google JWKS');
    const next = new Map();
    for (const jwk of payload.keys) {
      if (jwk.kty !== 'RSA' || jwk.alg !== 'RS256' || jwk.use !== 'sig' || typeof jwk.kid !== 'string' || next.has(jwk.kid)) continue;
      const key = createPublicKey({ key: jwk, format: 'jwk' });
      if (key.asymmetricKeyDetails.modulusLength >= 2048) next.set(jwk.kid, key);
    }
    keys = next;
    const maxAge = response.headers.get('cache-control')?.match(/(?:^|,)\s*max-age=(\d+)/i);
    const age = Number(response.headers.get('age')) || 0;
    expires = now() + Math.max(0, Math.min(3600, Number(maxAge?.[1] ?? 0) - age)) * 1000;
  }
  return async (token, nonce) => {
    if (typeof token !== 'string' || token.length > 16_384) throw new Error('Invalid Google ID token');
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) throw new Error('Invalid Google ID token');
    const [encodedHeader, encodedClaims, signature] = parts;
    const header = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8'));
    if (!object(header) || header.alg !== 'RS256' || typeof header.kid !== 'string' || header.crit !== undefined) throw new Error('Invalid Google ID token header');
    // Refresh on expiry or a rotating key, with a cooldown for unknown key IDs.
    if (loading || now() >= expires || (!keys.has(header.kid) && now() - refreshed >= 30_000)) {
      if (!loading) {
        refreshed = now();
        loading = refresh().finally(() => { loading = undefined; });
      }
      await loading;
    }
    const key = keys.get(header.kid);
    if (!key || !verify('RSA-SHA256', Buffer.from(`${encodedHeader}.${encodedClaims}`), key, Buffer.from(signature, 'base64url'))) {
      throw new Error('Invalid Google ID token signature');
    }
    const claims = JSON.parse(Buffer.from(encodedClaims, 'base64url').toString('utf8'));
    const seconds = Math.floor(now() / 1000);
    if (!object(claims) || !['https://accounts.google.com', 'accounts.google.com'].includes(claims.iss) ||
        claims.aud !== clientId || (claims.azp !== undefined && claims.azp !== clientId) ||
        !Number.isSafeInteger(claims.exp) || claims.exp <= seconds || !Number.isSafeInteger(claims.iat) ||
        claims.iat > seconds + 60 || claims.exp <= claims.iat || claims.nonce !== nonce ||
        typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 255 ||
        typeof claims.email !== 'string' || claims.email.length > 254 || !EMAIL.test(claims.email) || claims.email_verified !== true ||
        !(claims.email.toLowerCase().endsWith('@gmail.com') || (typeof claims.hd === 'string' && /^[a-z0-9.-]+$/i.test(claims.hd)))) {
      throw new Error('Invalid Google ID token claims');
    }
    return claims.email;
  };
}

const responseHeaders = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
};
function reply(res, status, data) {
  res.writeHead(status, { ...responseHeaders, 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}
function page(res, status, title, content = '') {
  res.writeHead(status, { ...responseHeaders, 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><main><h1>${title}</h1>${content}</main></html>`);
}
function redirect(res, status, location) {
  res.writeHead(status, { ...responseHeaders, Location: location });
  res.end();
}
async function form(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 1024) return null;
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}
const cookieName = flow => `__Host-harbour-google-${flow.id}`;
function setCookie(res, flow, value, age) {
  res.setHeader('Set-Cookie', `${cookieName(flow)}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${age}`);
}
function bound(req, flow) {
  const prefix = `${cookieName(flow)}=`;
  const matches = (req.headers.cookie ?? '').split(';').map(field => field.trim()).filter(field => field.startsWith(prefix));
  const value = matches.length === 1 && matches[0].slice(prefix.length);
  return secret(value) && timingSafeEqual(digest(value), flow.binding);
}

export function createGoogleAuth({ config, browser, adapter, issueGoogleDevice, checkGoogleDevice, input,
  fetcher = globalThis.fetch, now = Date.now }) {
  if (!config || !browser) return null;
  const { clientId, clientSecret, accounts } = config;
  const redirectUri = `${browser.origin}${CALLBACK}`;
  const verifyIdToken = googleVerifier({ fetcher, now, clientId });
  const byId = new Map();
  const byState = new Map();
  const byProof = new Map();
  function sweep() {
    for (const flow of byId.values()) {
      if (flow.expires <= now()) {
        byId.delete(flow.id);
        byProof.delete(flow.proofHash);
        byState.delete(flow.state);
      }
    }
  }
  async function available(workspace) {
    const items = await adapter.listWorkspaces(AbortSignal.timeout(5000), [workspace]);
    return items.find(item => item.id === workspace);
  }
  function deny(flow) {
    flow.phase = 'denied';
    delete flow.grant;
    byState.delete(flow.state);
    delete flow.verifier;
    delete flow.nonce;
  }
  async function desktop(req, res, route) {
    if (!isDesktopRequest(req, browser)) return reply(res, 403, { error: 'forbidden' });
    if (req.method !== 'POST') return reply(res, 405, { error: 'method' });
    const data = await input(req);
    if (!req.complete) res.setHeader('Connection', 'close');
    if (!object(data) || Object.keys(data).length !== 1 || !secret(data.proof)) return reply(res, 400, { error: 'invalid' });
    sweep();
    const proofHash = digest(data.proof).toString('hex');
    let flow = byProof.get(proofHash);
    if (route === 'start') {
      if (!flow) {
        if (byId.size >= CAPACITY) return reply(res, 503, { error: 'unavailable' });
        flow = { id: random(), proofHash, expires: now() + TTL, phase: 'started' };
        byId.set(flow.id, flow);
        byProof.set(proofHash, flow);
      }
      return reply(res, 200, { url: `${browser.origin}${GOOGLE_PATH}/continue/${flow.id}` });
    }
    if (!flow) return reply(res, 404, { error: 'not_found' });
    if (flow.phase === 'denied') return reply(res, 403, { error: 'denied' });
    if (flow.phase !== 'approved') return reply(res, 202, { status: 'pending' });
    if (!flow.grant) {
      // Concurrent finishes can wait for the same availability check. After it,
      // synchronous issuance and caching form one critical section.
      flow.checkingWorkspace ??= available(flow.rule.workspace).finally(() => { delete flow.checkingWorkspace; });
      const workspace = await flow.checkingWorkspace;
      if (!workspace || flow.expires <= now()) {
        deny(flow);
        return reply(res, 403, { error: 'denied' });
      }
      if (flow.phase === 'denied') return reply(res, 403, { error: 'denied' });
      flow.grant ??= issueGoogleDevice(data.proof, flow.rule);
    }
    if (!checkGoogleDevice(flow.grant.token, flow.grant.device.id)) {
      deny(flow);
      return reply(res, 403, { error: 'denied' });
    }
    return reply(res, 200, flow.grant);
  }
  function begin(req, res, flow) {
    if (flow.phase !== 'started') return page(res, 409, 'This Harbour sign-in has already been opened', '<p>Return to the browser where you opened it, or start again in Harbour Desktop.</p>');
    const binding = random();
    Object.assign(flow, { binding: digest(binding), state: random(), nonce: random(), verifier: random(), phase: 'redirected' });
    byState.set(flow.state, flow);
    setCookie(res, flow, binding, Math.ceil((flow.expires - now()) / 1000));
    const query = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'openid email',
      state: flow.state, nonce: flow.nonce, code_challenge: digest(flow.verifier).toString('base64url'),
      code_challenge_method: 'S256', prompt: 'select_account',
    });
    return redirect(res, 302, `${AUTH}?${query}`);
  }
  async function callback(req, res, query) {
    const state = query.get('state');
    const flow = query.getAll('state').length === 1 && byState.get(state);
    if (!flow || flow.phase !== 'redirected' || !bound(req, flow)) return page(res, 403, 'Harbour could not verify this sign-in');
    byState.delete(state);
    flow.phase = 'checking';
    const code = query.get('code');
    if (query.has('error') || query.getAll('code').length !== 1 || !code || code.length > 4096) {
      deny(flow);
      setCookie(res, flow, '', 0);
      return page(res, 403, 'Google sign-in was declined');
    }
    try {
      const exchange = await fetcher(TOKEN, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret,
          redirect_uri: redirectUri, grant_type: 'authorization_code', code_verifier: flow.verifier }),
      });
      const { id_token: token } = await readGoogle(exchange, 64 * 1024);
      const email = await verifyIdToken(token, flow.nonce);
      const rule = accounts.get(email);
      const workspace = rule && await available(rule.workspace);
      if (!workspace || flow.expires <= now()) throw new Error('Google access denied');
      const label = `Google: ${email.slice(0, 72).replace(/[\uD800-\uDBFF]$/, '')}`;
      Object.assign(flow, { email, rule: { ...rule, label }, workspaceName: workspace.name ?? workspace.id,
        phase: 'confirm', csrf: random(), attempts: 0 });
      return redirect(res, 303, `${GOOGLE_PATH}/confirm/${flow.id}`);
    } catch {
      deny(flow);
      setCookie(res, flow, '', 0);
      return page(res, 403, 'This Google account could not connect to Harbour');
    } finally {
      delete flow.verifier;
      delete flow.nonce;
    }
  }
  async function confirm(req, res, flow) {
    if (flow.phase !== 'confirm' || !bound(req, flow)) return page(res, 403, 'Harbour could not verify this sign-in');
    if (req.method === 'POST') {
      if (req.headers.origin !== browser.origin || ![undefined, 'same-origin'].includes(req.headers['sec-fetch-site'])) {
        return page(res, 403, 'Harbour could not verify this request');
      }
      const fields = await form(req);
      if (!req.complete) res.setHeader('Connection', 'close');
      if (!fields || fields.getAll('csrf').length !== 1 || fields.get('csrf') !== flow.csrf ||
          flow.phase !== 'confirm' || flow.expires <= now()) return page(res, 403, 'Harbour could not verify this request');
      const action = fields.get('action');
      if (action === 'cancel') {
        deny(flow);
        setCookie(res, flow, '', 0);
        return page(res, 200, 'Desktop connection cancelled');
      }
      if (action !== 'approve') return page(res, 400, 'Choose whether to connect Harbour Desktop');
      const code = fields.get('code');
      if (fields.getAll('code').length === 1 && /^[0-9a-f]{8}$/.test(code ?? '') &&
          timingSafeEqual(Buffer.from(code), Buffer.from(flow.proofHash.slice(0, 8)))) {
        flow.phase = 'approved';
        setCookie(res, flow, '', 0);
        return page(res, 200, 'Desktop connection approved', '<p>Return to Harbour Desktop to finish connecting.</p>');
      }
      if (++flow.attempts >= 5) {
        deny(flow);
        setCookie(res, flow, '', 0);
        return page(res, 403, 'Too many attempts', '<p>Start again in Harbour Desktop.</p>');
      }
    } else if (req.method !== 'GET') {
      return reply(res, 405, { error: 'method' });
    }
    const rights = flow.rule.scope === 'read' ? 'Read' : 'Control (read and act in the workspace)';
    const error = req.method === 'POST' ? '<p role="alert">The code did not match. Check the code in your own Harbour Desktop window.</p>' : '';
    return page(res, 200, 'Connect Harbour Desktop', `${error}<dl><dt>Server</dt><dd>${escape(browser.origin)}</dd><dt>Google account</dt><dd><bdi>${escape(flow.email)}</bdi></dd><dt>Workspace</dt><dd><bdi>${escape(flow.workspaceName)}</bdi> (<bdi>${escape(flow.rule.workspace)}</bdi>)</dd><dt>Access</dt><dd>${rights}</dd></dl><p>Approve only if you started this connection in Harbour Desktop on your own device. Enter the eight-character code shown there. Never share the code or use a code someone sent you.</p><form method="post" action="${GOOGLE_PATH}/confirm/${flow.id}"><input type="hidden" name="csrf" value="${flow.csrf}"><label>Desktop code <input name="code" pattern="[0-9a-f]{8}" maxlength="8" autocomplete="off" autocapitalize="none" spellcheck="false" required></label><button type="submit" name="action" value="approve">Approve Desktop connection</button><button type="submit" name="action" value="cancel" formnovalidate>Cancel</button></form>`);
  }
  return async (req, res) => {
    if (req.headers.host !== browser.host || (req.headers.origin !== undefined && req.headers.origin !== browser.origin)) {
      return reply(res, 403, { error: 'forbidden' });
    }
    const target = req.url ?? '';
    if (target === `${GOOGLE_PATH}/start` || target === `${GOOGLE_PATH}/finish`) {
      return desktop(req, res, target.slice(GOOGLE_PATH.length + 1));
    }
    sweep();
    const q = target.indexOf('?');
    const path = q === -1 ? target : target.slice(0, q);
    if (path === CALLBACK && req.method === 'GET') return callback(req, res, new URLSearchParams(target.slice(q + 1)));
    const match = /^\/harbour\/google\/(continue|confirm)\/([A-Za-z0-9_-]{43})$/.exec(target);
    const flow = match && byId.get(match[2]);
    if (!flow) return reply(res, 404, { error: 'not_found' });
    if (match[1] === 'confirm') return confirm(req, res, flow);
    if (req.method !== 'GET') return reply(res, 405, { error: 'method' });
    return begin(req, res, flow);
  };
}
