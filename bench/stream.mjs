// From the project root: node bench/stream.mjs [--stdout]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { Devices, initState } from '../src/devices.mjs';
import { demoAdapter } from '../src/demo.mjs';
import { startHarbour } from '../src/server.mjs';

const BASE = '/v1/workspaces/demo/sessions/welcome';
const LIMIT = 48;
const PERIOD = 250;
const SEED = 0x51ea2026;
const SEED_SENDS = 26;
const REPLY = 'Сообщение принято демонстрационным Host.';
const now = () => performance.now();
const round = n => Number(n.toFixed(3));
const sha = value => createHash('sha256').update(value).digest('hex');
const diff = (end, start) => Object.fromEntries(Object.keys(end).map(k => [k, end[k] - start[k]]));

function scenario() {
  let state = SEED;
  let id = 0;
  function batch(count, from, until) {
    return Array.from({ length: count }, (_, i) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const atMs = from + Math.floor((i + 0.1 + 0.8 * state / 2 ** 32) * (until - from) / count);
      const text = `Событие ${++id} ⚓\n` + 'данные "ok" '.repeat(1 + (id * 7) % 11);
      return { atMs, text };
    });
  }
  return [
    { name: 'idle', durationMs: 1000, sends: [] },
    { name: 'liveBefore', durationMs: 1500, sends: batch(17, 15, 1380) },
    { name: 'offline', durationMs: 550, sends: batch(30, 12, 510) },
    { name: 'liveAfter', durationMs: 1500, sends: batch(13, 15, 1380) },
  ];
}

// Absolute deadlines prevent HTTP service time from accumulating into the poll period.
async function until(deadline) {
  for (let left; (left = deadline - now()) > 0;) await delay(Math.ceil(left));
}

class Watcher {
  constructor(port, token) {
    this.port = port;
    this.token = token;
    this.agent = new http.Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
    this.sockets = new Set();
    this.requests = this.body = this.pages = this.heartbeats = 0;
    this.cursor = 0;
    this.rows = [];
    this.received = [];
  }

  get(path, type) {
    this.requests++;
    return new Promise((resolve, reject) => {
      const req = http.get({ hostname: '127.0.0.1', port: this.port, path, agent: this.agent,
        headers: { Authorization: `Bearer ${this.token}`, Accept: '*/*', 'Accept-Encoding': 'identity' } }, res => {
        if (res.statusCode !== 200 || res.headers['content-type']?.split(';')[0] !== type) {
          res.resume();
          reject(new Error(`Unexpected GET ${path}: ${res.statusCode} ${res.headers['content-type']}`));
        } else resolve(res);
      });
      req.once('socket', socket => this.sockets.add(socket));
      req.once('error', reject);
    });
  }

  // Sample after JSON decoding, before validation. Both rows from a demo send must arrive.
  accept(page) {
    const at = now();
    assert(Array.isArray(page.items) && page.items.length <= LIMIT);
    assert.equal(page.status, 'idle');
    assert.equal(typeof page.more, 'boolean');
    assert(!page.more || page.items.length > 0);
    for (const row of page.items) {
      assert.equal(row.seq, ++this.cursor);
      this.rows.push(row);
      this.received.push(at);
    }
    assert.equal(page.next, this.cursor);
    this.pages++;
  }

  async poll() {
    let page;
    do {
      const res = await this.get(`${BASE}/history?after=${this.cursor}&limit=${LIMIT}`, 'application/json');
      const chunks = [];
      for await (const chunk of res) { this.body += chunk.length; chunks.push(chunk); }
      page = JSON.parse(Buffer.concat(chunks));
      this.accept(page);
    } while (page.more); // Drain backlog immediately, including the next page on reconnect.
  }

  async subscribe() {
    const ready = Promise.withResolvers();
    this.stopping = false;
    this.reader = (async () => {
      const res = await this.get(`${BASE}/events?after=${this.cursor}`, 'text/event-stream');
      const decoder = new StringDecoder('utf8');
      let pending = '';
      for await (const chunk of res) {
        this.body += chunk.length;
        pending += decoder.write(chunk);
        for (let cut; (cut = pending.indexOf('\n\n')) >= 0;) {
          const frame = pending.slice(0, cut);
          pending = pending.slice(cut + 2);
          if (frame === ': heartbeat') { this.heartbeats++; continue; }
          const fields = /^event: page\nid: (\d+)\ndata: ([^\n]+)$/u.exec(frame);
          assert(fields, 'Expected a complete Harbour page frame');
          const page = JSON.parse(fields[2]);
          assert.equal(Number(fields[1]), page.next);
          this.accept(page);
          if (!page.more) ready.resolve();
        }
      }
      if (!this.stopping) throw new Error('Unexpected end of SSE');
    })().catch(error => {
      if (!this.stopping) { this.error = error; ready.reject(error); }
    });
    await ready.promise;
  }

  snapshot() {
    let up = 0, down = 0;
    for (const socket of this.sockets) { up += socket.bytesWritten; down += socket.bytesRead; }
    return { up, down, httpBytes: up + down, responseBodyBytes: this.body,
      requests: this.requests, pages: this.pages, heartbeats: this.heartbeats, rows: this.rows.length };
  }

  async disconnect() {
    this.stopping = true;
    this.agent.destroy(); // End the persistent connection for *both* strategies.
    await this.reader;
    if (this.error) throw this.error;
  }
}

function distribution(values) {
  assert(values.length);
  const sorted = [...values].sort((a, b) => a - b);
  const q = p => round(sorted[Math.ceil(p * sorted.length) - 1]);
  return { n: values.length, p50: q(0.50), p95: q(0.95), max: q(1) };
}

async function trial(plan, order) {
  const tempRoot = await realpath(tmpdir());
  const dir = await mkdtemp(join(tempRoot, 'harbour-stream-'));
  const clients = {};
  let host;
  try {
    initState(dir);
    const devices = new Devices(dir);
    let token;
    try { ({ token } = devices.issue({ label: 'benchmark', scope: 'read', workspaces: ['demo'], days: 1 })); }
    finally { devices.close(); }
    const adapter = demoAdapter();
    for (let i = 0; i < SEED_SENDS; i++) await adapter.send('demo', 'welcome', `прогрев ${i}`);
    host = await startHarbour({ adapter, stateDir: dir, port: 0, heartbeatMs: 10_000 });
    for (const key of order) clients[key] = new Watcher(host.port, token);
    const { sse, poll } = clients;
    const both = fn => Promise.all(order.map(key => fn(clients[key], key)));
    // Preload the same 53 history rows over two real authenticated pages per client.
    await both(c => c.poll());
    assert.deepEqual(sse.rows, poll.rows);
    const base = sse.cursor;
    assert.equal(base, 1 + 2 * SEED_SENDS);
    for (const c of Object.values(clients)) { c.rows = []; c.received = []; }

    const samples = [];
    const expected = [];
    const snapshots = () => Object.fromEntries(order.map(k => [k, clients[k].snapshot()]));
    const first = snapshots();
    const phases = {};
    const pollTickLateness = [];
    const publicationLateness = [];
    let previous = first;
    function mark(name) {
      const snap = snapshots();
      phases[name] = Object.fromEntries(order.map(k => [k, diff(snap[k], previous[k])]));
      previous = snap;
    }
    const connect = () => both((c, key) => key === 'sse' ? c.subscribe() : c.poll());
    const disconnect = () => both(c => c.disconnect());
    let resumeAt, reconnected;
    const resumeReady = {};
    await connect(); // Two GETs on separate warm sockets, both issued in the same event-loop turn.
    mark('open');
    for (const phase of plan) {
      const offline = phase.name === 'offline';
      if (offline) {
        await disconnect();
        assert.equal(poll.cursor, sse.cursor);
        assert.equal(poll.cursor, base + expected.length);
      }
      const origin = now();
      async function publish() {
        for (const send of phase.sends) {
          await until(origin + send.atMs);
          // demo.send appends user+assistant synchronously and emits real follow invalidations.
          const at = now();
          await adapter.send('demo', 'welcome', send.text);
          samples.push({ phase: phase.name, at });
          publicationLateness.push(at - origin - send.atMs);
          for (const [kind, text] of [['user', send.text], ['assistant', REPLY]]) {
            expected.push({ seq: base + expected.length + 1, kind, text });
          }
        }
      }
      async function ticks() {
        if (offline) return until(origin + phase.durationMs);
        for (let t = PERIOD; t <= phase.durationMs; t += PERIOD) {
          await until(origin + t);
          pollTickLateness.push(now() - origin - t);
          await poll.poll();
        }
      }
      await Promise.all([publish(), ticks()]); // Publishing never waits for either consumer.
      mark(phase.name);
      if (offline) {
        resumeAt = now();
        await both(async (c, key) => {
          await (key === 'sse' ? c.subscribe() : c.poll());
          resumeReady[key] = round(now() - resumeAt);
        });
        reconnected = now();
        assert.equal(poll.cursor, base + expected.length);
        assert.equal(sse.cursor, poll.cursor);
        mark('resume');
      }
    }
    await disconnect();
    mark('close');

    const results = {};
    for (const [key, c] of Object.entries(clients)) {
      assert.deepEqual(c.rows, expected, `${key}: exact ordered seq, kind and text`);
      assert.equal(c.cursor, base + expected.length);
      const live = [], offline = [];
      samples.forEach((s, i) => {
        const at = c.received[2 * i + 1]; // Last row of each published send.
        assert(at >= s.at && (s.phase !== 'offline' || (at >= resumeAt && at <= reconnected)));
        (s.phase === 'offline' ? offline : live).push(round(at - s.at));
      });
      results[key] = { ...diff(c.snapshot(), first[key]), verifiedRows: expected.length,
        rowsSha256: sha(JSON.stringify(c.rows)), liveMs: live, offlineMs: offline,
        resumeReadyMs: resumeReady[key] };
    }
    assert.equal(phases.offline.sse.httpBytes + phases.offline.poll.httpBytes, 0);
    return { order, base, finalCursor: sse.cursor, phases, results,
      publishLatenessMs: distribution(publicationLateness), pollTickLatenessMs: distribution(pollTickLateness) };
  } finally {
    try {
      for (const c of Object.values(clients)) { c.stopping = true; c.agent.destroy(); }
      await host?.close();
    } finally {
      // Only remove the exact real mkdtemp directory created by this trial.
      assert.equal(dirname(dir), tempRoot);
      assert.match(basename(dir), /^harbour-stream-[A-Za-z0-9]{6}$/);
      assert.equal(await realpath(dir), dir);
      await rm(dir, { recursive: true });
    }
  }
}

function summarize(trials, key) {
  const rs = trials.map(t => t.results[key]);
  const total = k => rs.reduce((sum, r) => sum + r[k], 0);
  return { httpBytes: total('httpBytes'), up: total('up'), down: total('down'),
    responseBodyBytes: total('responseBodyBytes'), requests: total('requests'),
    rows: total('verifiedRows'), heartbeats: total('heartbeats'),
    liveMs: distribution(rs.flatMap(r => r.liveMs)), offlineMs: distribution(rs.flatMap(r => r.offlineMs)),
    resumeReadyMs: rs.map(r => r.resumeReadyMs) };
}

assert(process.argv.length === 2 || (process.argv.length === 3 && process.argv[2] === '--stdout'),
  'Usage: node bench/stream.mjs [--stdout]');
const plan = scenario();
await trial(plan, ['sse', 'poll']); // Unreported complete warm-up of both code paths.
const trials = [];
for (const order of [['sse', 'poll'], ['poll', 'sse']]) trials.push(await trial(plan, order));
const summary = Object.fromEntries(['sse', 'poll'].map(key => [key, summarize(trials, key)]));
const hashes = {};
for (const file of ['bench/stream.mjs', 'src/server.mjs', 'src/stream.mjs', 'src/demo.mjs', 'src/devices.mjs']) {
  hashes[file] = sha(await readFile(new URL(`../${file}`, import.meta.url)));
}
const report = { format: 1, runtime: { node: process.version, platform: process.platform, arch: process.arch },
  seed: SEED, limit: LIMIT, pollIntervalMs: PERIOD, heartbeatMs: 10_000, warmupTrials: 1,
  plan, sourceSha256: hashes, summary, trials };
if (process.argv[2] === '--stdout') console.log(JSON.stringify(report, null, 2));
else {
  await mkdir(new URL('./results/', import.meta.url), { recursive: true });
  await writeFile(new URL('./results/stream.json', import.meta.url), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(summary, null, 2));
}
