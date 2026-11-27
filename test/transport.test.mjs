import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import https from 'node:https';
import net from 'node:net';
import { Devices, initState } from '../src/devices.mjs';
import { demoAdapter } from '../src/demo.mjs';
import { startHarbour } from '../src/server.mjs';
import { canonicalOrigin, tlsFromEnv, transport } from '../src/transport.mjs';

test('HTTPS configuration is explicit and an invalid origin fails closed', async () => {
  assert.equal(tlsFromEnv({}), null);
  assert.equal(canonicalOrigin('https://operator.test:7443/'), 'https://operator.test:7443');
  for (const origin of ['http://operator.test', 'https://me@operator.test', 'https://operator.test/foo', 'https://operator.test/?q=1']) {
    assert.throws(() => canonicalOrigin(origin));
  }
  await assert.rejects(transport(tlsFromEnv({ HARBOUR_HTTPS_ORIGIN: 'https://operator.test' })), /absolute TLS file/);
});

test('authenticated TLS 1.3 read and write cross an opaque TCP relay with verified Host identity', { timeout: 15_000 }, async t => {
  if (spawnSync('openssl', ['version']).error?.code === 'ENOENT') return t.skip('OpenSSL is required to issue the isolated test certificate.');
  const root = realpathSync(tmpdir());
  const dir = mkdtempSync(join(root, 'harbour-tls-'));
  t.after(() => {
    assert.equal(realpathSync(dir), dir);
    assert.equal(dirname(dir), root); assert.match(basename(dir), /^harbour-tls-/);
    rmSync(dir, { recursive: true });
  });
  const origin = 'https://operator.test';
  const certFile = join(dir, 'host.pem');
  const keyFile = join(dir, 'key.pem');
  const cert = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
    '-subj', '/CN=operator.test', '-addext', 'subjectAltName=DNS:operator.test', '-out', certFile, '-keyout', keyFile], { timeout: 5000 });
  assert.equal(cert.status, 0, 'Temporary certificate issuance failed.');
  const config = { origin, certFile, keyFile };
  chmodSync(keyFile, 0o644);
  await assert.rejects(transport(config), /owner-only/);
  chmodSync(keyFile, 0o600);
  initState(dir);
  const devices = new Devices(dir);
  const { token } = devices.issue({ label: 'TLS client', workspaces: ['demo'], scope: 'control' });
  devices.close();
  const host = await startHarbour({ adapter: demoAdapter(), stateDir: dir, tls: config, port: 0 });
  const captured = [];
  const sockets = new Set();
  const relay = net.createServer(client => {
    const upstream = net.connect(host.port, '127.0.0.1');
    for (const [s, peer] of [[client, upstream], [upstream, client]]) {
      sockets.add(s);
      s.on('data', chunk => captured.push(chunk));
      s.on('error', () => peer.destroy());
      s.on('close', () => { sockets.delete(s); peer.destroy(); });
      s.pipe(peer);
    }
  });
  const ca = readFileSync(certFile);
  try {
    await new Promise((resolve, reject) => { relay.once('error', reject); relay.listen(0, '127.0.0.1', resolve); });
    const port = relay.address().port;
    function request(path, { headers, body, servername = 'operator.test' } = {}) {
      return new Promise((resolve, reject) => {
        const req = https.request({ hostname: '127.0.0.1', port, servername, ca, agent: false, path, method: body ? 'POST' : 'GET',
          headers: { host: 'operator.test', authorization: `Bearer ${token}`, ...headers }, signal: AbortSignal.timeout(3000) }, res => {
          const chunks = []; const protocol = res.socket.getProtocol();
          res.on('data', chunk => chunks.push(chunk));
          res.on('error', reject);
          res.on('end', () => resolve({ status: res.statusCode, protocol, body: JSON.parse(Buffer.concat(chunks)) }));
        });
        req.on('error', reject); req.end(body);
      });
    }
    assert.equal((await request('/v1/me')).protocol, 'TLSv1.3');
    await assert.rejects(request('/v1/me', { servername: 'wrong.test' }), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
    assert.equal((await request('/v1/me', { headers: { host: 'other.test' } })).status, 403);
    assert.equal((await request('/v1/me', { headers: { origin: 'https://other.test' } })).status, 403);
    const path = '/v1/workspaces/demo/sessions/welcome';
    const text = 'Isolated-TLS-message-4bd3e13a';
    const sent = await request(path + '/messages', { body: JSON.stringify({ text }),
      headers: { 'content-type': 'application/json', 'idempotency-key': 'tls-forwarding-test-001', origin } });
    assert.equal(sent.body.state, 'done');
    assert.equal((await request(path + '/history?after=1')).body.items[0].text, text);
    const bytes = Buffer.concat(captured);
    assert.ok(bytes.length > text.length);
    assert.ok(!bytes.includes(Buffer.from(text)) && !bytes.includes(Buffer.from(token)));
  } finally {
    for (const s of sockets) s.destroy();
    if (relay.listening) await new Promise(resolve => relay.close(resolve));
    await host.close();
  }
});
