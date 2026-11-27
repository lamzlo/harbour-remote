import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

export const plan = Object.freeze({
  trials: 5, keys: 256, pressureKeys: 1024, warm: 8192, throughput: 131072, latencies: 8192,
  httpWarm: 256, httpThroughput: 1024, httpLatencies: 512,
});
const target = { hostId: 'device-a', backend: 'harness', workspaceId: 'demo', sessionId: 'welcome' };
export const fixtureText = 'Measure an accepted fixture message.';
export const makeKey = i => `receipt_fixture_${String(i).padStart(8, '0')}`;
export const stateOf = receipt => receipt?.status ?? receipt?.state ?? 'not_found';

export async function openLedger(kind, upstream, dir, effect) {
  if (kind === 'upstream' || kind === 'upstreamMap') {
    const { RemoteSessionTools } = await import(upstream);
    const signal = new AbortController().signal;
    const remote = { features: { remoteGateway: true }, client: { effect } };
    const tools = new RemoteSessionTools((hostId, active, query) => {
      assert.equal(hostId, target.hostId);
      return query(remote, active);
    });
    return {
      send: (key, message = fixtureText) => tools.run('remote_send_message', { ...target, operationId: key, message }, signal),
      // Diagnostic only. Read the actual populated upstream Map through its own
      // Map.get, bypassing the public tool's schema/async layer (all keys hit).
      get: kind === 'upstreamMap' ? key => tools.ledger.get(key)?.receipt : key => tools.run('remote_get_operation', { operationId: key }, signal),
      close() {},
    };
  }
  assert.ok(kind === 'harbour' || kind === 'harbourNoCache');
  const { Store } = await import('../src/store.mjs');
  const store = kind === 'harbour' ? new Store(dir) : new Store(dir, { readCacheSize: 0 });
  assert.equal(store.readCacheSize, kind === 'harbour' ? 512 : 0);
  const device = 'device-a';
  return {
    async send(key, text = fixtureText) {
      // Seed accepted receipts outside the lookup timer. Fault scenarios instead
      // call the real HTTP send handler in a server with a fixture adapter.
      const digest = createHash('sha256').update(JSON.stringify([target.workspaceId, target.sessionId, 'send', text])).digest('hex');
      assert.equal(store.claim({ device, key, digest, action: 'send' }).fresh, true);
      await effect(text);
      store.finish(device, key, { accepted: true });
      return store.get(device, key);
    },
    get: key => store.get(device, key),
    close: () => store.close(),
  };
}

// The odd stride is coprime to both benchmark sizes (powers of two), so
// each cycle visits every receipt exactly once in the same order for all arms.
export const inputs = (count = plan.keys) => Array.from({ length: count }, (_, i) => makeKey((65 * i + 17) % count));
export function filesInState(dir) {
  return Object.fromEntries(readdirSync(dir).sort().map(file => {
    const stat = statSync(join(dir, file));
    return [file, { logicalBytes: stat.size, allocatedBytes: stat.blocks * 512 }];
  }));
}
export function memory() {
  const { rss, heapUsed } = process.memoryUsage();
  return { rssBytes: rss, heapUsedBytes: heapUsed, maxRSSKiB: process.resourceUsage().maxRSS };
}
export function percentile(values, p) { return values[Math.max(0, Math.ceil(p * values.length) - 1)]; }

export async function timeGets({ get, okState, keys, warm, throughput, latencies, beforeTimed, afterTimed }) {
  const checked = async count => {
    let hits = 0;
    for (let i = 0; i < count; i++) {
      const r = await get(keys[i % keys.length]);
      if (stateOf(r) === okState) hits++;
    }
    return hits;
  };
  assert.equal(await checked(warm), warm);
  await beforeTimed?.();
  const cpu = process.cpuUsage();
  const start = performance.now();
  const hits = await checked(throughput);
  const elapsedMs = performance.now() - start;
  const cpuUs = process.cpuUsage(cpu);
  await afterTimed?.();
  assert.equal(hits, throughput);
  // Independent latency pass: timer calls do not affect the throughput figure.
  const us = [];
  for (let i = 0; i < latencies; i++) {
    const begin = performance.now();
    const r = await get(keys[i % keys.length]);
    const end = performance.now();
    assert.equal(stateOf(r), okState);
    us.push((end - begin) * 1000);
  }
  us.sort((a, b) => a - b);
  return { hits, elapsedMs, perSecond: hits * 1000 / elapsedMs, meanUs: elapsedMs * 1000 / hits,
    latencyUs: { p50: percentile(us, 0.5), p95: percentile(us, 0.95), p99: percentile(us, 0.99) },
    cpuUs, cpuUsPerHit: (cpuUs.user + cpuUs.system) / hits };
}
