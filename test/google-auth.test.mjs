import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import test from 'node:test';
import { createGoogleAuth, googleConfig } from '../src/google-auth.mjs';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const browser = { origin: 'https://harbour.test:8443', host: 'harbour.test:8443' };
const env = { HARBOUR_GOOGLE_CLIENT_ID: 'sample-client', HARBOUR_GOOGLE_CLIENT_SECRET: 'sample-secret',
  HARBOUR_GOOGLE_ACCESS: '{"operator@gmail.com":{"workspace":"one","scope":"control"},"operator@example.org":{"workspace":"one","scope":"read"}}' };
const proof = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest();
const refresh = '/harbour/google/callback';

function fixture(options = {}) {
  let now = 1_800_000_000_000;
  let oauth, boundCookie, resume, available = true, issued = 0, valid = true, exchanges = 0;
  const token = 'desktop-token';
  const device = { id: 'test-device' };
  const handler = createGoogleAuth({ config: googleConfig(env), browser, now: () => now,
    adapter: { async listWorkspaces(signal, ids) {
      assert.deepEqual(ids, ['one']);
      return available ? [{ id: 'one', name: '<Testing>' }] : [];
    } },
    input: async req => req.data,
    issueGoogleDevice(value, rule) {
      issued++;
      return { token, device: { ...device, ...rule } };
    },
    checkGoogleDevice(received, id) { return received === token && id === device.id && valid; },
    async fetcher(url, settings) {
      assert.equal(settings.redirect, 'error');
      if (url === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [
        { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', use: 'sig', alg: 'RS256' },
      ] }, { headers: { 'cache-control': 'public, max-age=120' } });
      assert.equal(url, 'https://oauth2.googleapis.com/token');
      exchanges++;
      const form = settings.body;
      assert.equal(form.get('code'), 'google-code');
      assert.equal(form.get('redirect_uri'), `${browser.origin}${refresh}`);
      assert.equal(form.get('client_id'), env.HARBOUR_GOOGLE_CLIENT_ID);
      assert.equal(form.get('client_secret'), env.HARBOUR_GOOGLE_CLIENT_SECRET);
      assert.equal(hash(form.get('code_verifier')).toString('base64url'), oauth.searchParams.get('code_challenge'));
      const encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
      const claims = { iss: 'https://accounts.google.com', aud: 'sample-client', exp: now / 1000 + 180,
        iat: now / 1000, sub: 'subject', nonce: oauth.searchParams.get('nonce'), email: 'operator@gmail.com',
        email_verified: true, ...options.claims };
      const unsigned = `${encode({ alg: 'RS256', kid: 'test-key' })}.${encode(claims)}`;
      const signature = options.badSignature ? Buffer.alloc(256) : sign('RSA-SHA256', Buffer.from(unsigned), privateKey);
      return Response.json({ id_token: `${unsigned}.${signature.toString('base64url')}` });
    },
  });
  async function request(url, { method = 'GET', headers = {}, data, body } = {}) {
    const req = { url, method, headers: { host: browser.host, ...headers }, data, complete: true,
      async *iterator() { if (body) yield Buffer.from(body); } };
    const result = { headers: {} };
    const res = { setHeader(name, value) { result.headers[name] = value; },
      writeHead(status, outgoing) { result.status = status; Object.assign(result.headers, outgoing); },
      end(content = '') { result.body = content; } };
    await handler(req, res);
    return result;
  }
  const desktop = (action, value, headers) => request(`/harbour/google/${action}`, {
    method: 'POST', headers: { 'x-harbour-desktop': '1', ...headers }, data: { proof: value },
  });
  async function begin(value) {
    const started = await desktop('start', value);
    const url = new URL(JSON.parse(started.body).url);
    assert.equal(url.origin, browser.origin);
    assert.match(url.pathname, /^\/harbour\/google\/continue\/[\w-]{43}$/);
    assert.ok(!url.href.includes(value));
    resume = url.pathname;
    const result = await request(resume);
    assert.equal(result.status, 302);
    const cookie = result.headers['Set-Cookie'];
    assert.match(cookie, /^__Host-harbour-google-.*; Path=\/; Secure; HttpOnly; SameSite=Lax;/);
    boundCookie = cookie.split(';')[0];
    oauth = new URL(result.headers.Location);
    assert.equal(oauth.origin, 'https://accounts.google.com');
    assert.equal(oauth.searchParams.get('code_challenge_method'), 'S256');
    assert.notEqual(oauth.searchParams.get('nonce'), oauth.searchParams.get('state'));
    assert.ok(!oauth.href.includes(value));
    return resume;
  }
  const callback = (cookie = boundCookie) => request(`${refresh}?state=${oauth.searchParams.get('state')}&code=google-code`, { headers: { cookie } });
  const confirm = (path, fields, headers) => request(path, { method: fields ? 'POST' : 'GET',
    headers: { cookie: boundCookie, ...(fields && { origin: browser.origin, 'sec-fetch-site': 'same-origin',
      'content-type': 'application/x-www-form-urlencoded' }), ...headers }, body: fields && new URLSearchParams(fields).toString() });
  return { request, desktop, begin, callback, confirm, setUnavailable() { available = false; }, revoke() { valid = false; },
    expire() { now += 600_000; }, get issued() { return issued; }, get exchanges() { return exchanges; } };
}

const csrf = html => html.match(/name="csrf" value="([^"]+)"/)[1];

test('Google device approval requires browser binding and Desktop code, then issues one retryable grant', async () => {
  const f = fixture();
  const value = proof();
  const code = hash(value).toString('hex').slice(0, 8);
  const resume = await f.begin(value);
  const repeated = await f.request(resume);
  assert.equal(repeated.status, 409);
  assert.equal(repeated.headers['Set-Cookie'], undefined);
  assert.equal((await f.callback('')).status, 403);
  assert.equal(f.exchanges, 0);
  const callback = await f.callback();
  assert.equal(callback.status, 303);
  assert.equal((await f.callback()).status, 403);
  assert.deepEqual(JSON.parse((await f.desktop('finish', value)).body), { status: 'pending' });
  const path = callback.headers.Location;
  const page = await f.confirm(path);
  assert.match(page.body, /operator@gmail\.com/);
  assert.match(page.body, /https:\/\/harbour\.test:8443/);
  assert.match(page.body, /&lt;Testing&gt;/);
  assert.match(page.body, /Control \(read and act in the workspace\)/);
  assert.ok(!page.body.includes(code));
  const form = { csrf: csrf(page.body), code, action: 'approve' };
  assert.equal((await f.confirm(path, form, { origin: 'https://wrong.example' })).status, 403);
  assert.equal((await f.confirm(path, { ...form, csrf: 'wrong' })).status, 403);
  assert.equal((await f.desktop('finish', value)).status, 202);
  assert.match((await f.confirm(path, { ...form, code: `z${code.slice(1)}` })).body, /code did not match/);
  assert.match((await f.confirm(path, form)).body, /Desktop connection approved/);
  assert.equal(f.issued, 0);
  const [one, two] = await Promise.all([f.desktop('finish', value), f.desktop('finish', value)]);
  assert.equal(one.status, 200);
  assert.deepEqual(JSON.parse(one.body), { token: 'desktop-token', device: { id: 'test-device', label: 'Google: operator@gmail.com', workspace: 'one', scope: 'control' } });
  assert.equal(one.body, two.body);
  assert.equal(f.issued, 1);
  f.revoke();
  assert.equal((await f.desktop('finish', value)).status, 403);
  assert.equal(f.issued, 1);
});

for (const [name, options] of Object.entries({
  signature: { badSignature: true }, nonce: { claims: { nonce: 'wrong' } }, issuer: { claims: { iss: browser.origin } },
  audience: { claims: { aud: 'another-client' } }, expiry: { claims: { exp: 1 } },
  unverified: { claims: { email_verified: false } }, 'case-mismatched email': { claims: { email: 'Operator@gmail.com' } },
  'third-party email': { claims: { email: 'operator@example.org' } },
})) test(`Google denies invalid ${name}`, async () => {
  const f = fixture(options);
  const value = proof();
  await f.begin(value);
  assert.equal((await f.callback()).status, 403);
  assert.equal((await f.desktop('finish', value)).status, 403);
  assert.equal(f.issued, 0);
});

test('Desktop admission, expiry, and bounded flow capacity', async () => {
  assert.equal(googleConfig({}), null);
  assert.throws(() => googleConfig({ ...env, HARBOUR_GOOGLE_ACCESS: '{"operator@gmail.com":{"workspace":"*","scope":"control"}}' }));
  const f = fixture();
  const value = proof();
  for (const headers of [{ host: 'wrong' }, { origin: browser.origin }, { 'sec-fetch-site': 'none' }, { 'x-harbour-desktop': undefined }]) {
    assert.equal((await f.desktop('start', value, headers)).status, 403);
    assert.equal((await f.desktop('finish', value, headers)).status, 403);
  }
  await f.begin(value);
  for (let i = 1; i < 128; i++) assert.equal((await f.desktop('start', proof())).status, 200);
  assert.equal((await f.desktop('start', proof())).status, 503);
  f.expire();
  assert.equal((await f.callback()).status, 403);
  assert.equal((await f.desktop('finish', value)).status, 404);
  assert.equal((await f.desktop('start', proof())).status, 200);
});

test('A signed Google Workspace account must still have an available workspace at issuance', async () => {
  const f = fixture({ claims: { email: 'operator@example.org', hd: 'example.org' } });
  const value = proof();
  await f.begin(value);
  const response = await f.callback();
  assert.equal(response.status, 303);
  const page = await f.confirm(response.headers.Location);
  assert.match(page.body, /<dd>Read<\/dd>/);
  f.setUnavailable();
  await f.confirm(response.headers.Location, { csrf: csrf(page.body), code: hash(value).toString('hex').slice(0, 8), action: 'approve' });
  assert.equal((await f.desktop('finish', value)).status, 403);
  assert.equal(f.issued, 0);
});
