import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { streamPages } from '../src/stream.mjs';

// HTTP framing is also exercised on a real socket in http.test.mjs. Here a
// controllable writer makes a blocked drain independent of OS socket buffer size.
class Writer extends EventEmitter {
  headersSent = false;
  destroyed = false;
  writableEnded = false;
  frames = [];
  constructor(accept) { super(); this.accept = accept; }
  writeHead() { this.headersSent = true; }
  flushHeaders() {}
  write(text) { this.frames.push(text); return this.accept(); }
  end(text) { if (text) this.frames.push(text); this.writableEnded = true; }
  destroy() { this.destroyed = true; }
  events() {
    return this.frames.filter(text => !text.startsWith(':')).map(text => {
      const lines = text.trimEnd().split('\n');
      const value = name => lines.find(line => line.startsWith(`${name}: `))?.slice(name.length + 2);
      return { event: value('event'), id: value('id'), data: JSON.parse(value('data')) };
    });
  }
}

function stream(t, { accept = () => true, ...options }) {
  const writer = new Writer(accept);
  const client = new AbortController();
  const signal = AbortSignal.any([client.signal, t.signal]);
  let listener, disposed = 0;
  const done = streamPages({ res: writer, signal, after: 0, heartbeat: 30_000, authorize() {},
    follow(notify) {
      listener = notify;
      return () => { listener = undefined; disposed++; };
    }, ...options });
  async function close() { client.abort(); await done; }
  t.after(close);
  return { writer, done, close, notify: () => listener?.(),
    get subscribed() { return Boolean(listener); }, get disposed() { return disposed; } };
}
const page = (items, next, more = false, status = 'idle') => ({ items, next, more, status });
const row = (seq, text) => ({ seq, kind: 'user', text });
const event = data => ({ event: 'page', id: String(data.next), data });
const contract = (name, run) => test(name, { timeout: 12_000 }, run);

contract('subscription precedes the opening snapshot and captures an append while that snapshot is outstanding', async t => {
  const frozen = Promise.withResolvers(), release = Promise.withResolvers();
  const source = [], cursors = [];
  const live = stream(t, { async read(after) {
    cursors.push(after);
    const snapshot = page(source.slice(after), source.length);
    if (cursors.length === 1) { frozen.resolve(); await release.promise; }
    return snapshot;
  } });
  try {
    await frozen.promise;
    assert.ok(live.subscribed, 'no subscription when the opening snapshot was taken');
    source.push(row(1, 'written after the opening snapshot'));
    for (let i = 0; i < 3; i++) live.notify();
  } finally { release.resolve(); }
  // The 30 s heartbeat cannot repair a lost invalidation inside this wait.
  await t.waitFor(() => assert.equal(live.writer.events().length, 2));
  assert.deepEqual(live.writer.events(), [event(page([], 0)), event(page(source, 1))]);
  assert.deepEqual(cursors, [0, 0]);
  await live.close();
  assert.equal(live.disposed, 1);
});

contract('backpressure bounds reads to one page and drain resumes at the last written cursor', async t => {
  const rows = [row(1, 'one'), row(2, 'two')], reads = [];
  let draining = false;
  const live = stream(t, { accept: () => draining,
    read(after) {
      reads.push(after);
      const items = rows.slice(after, after + 1);
      return page(items, after + items.length, after + items.length < rows.length);
    } });
  await t.waitFor(() => assert.equal(live.writer.listenerCount('drain'), 1));
  live.notify(); live.notify();
  await nextTurn();
  assert.deepEqual(reads, [0]);
  assert.deepEqual(live.writer.events(), [event(page([rows[0]], 1, true))]);
  draining = true;
  live.writer.emit('drain');
  await t.waitFor(() => assert.equal(live.writer.events().length, 2));
  assert.deepEqual(live.writer.events()[1], event(page([rows[1]], 2)));
  assert.equal(reads[1], 1);
  await live.close();
  assert.equal(live.disposed, 1);
  assert.equal(live.writer.listenerCount('drain'), 0);
});

contract('a stalled subscriber is destroyed on the drain timeout, without waiting for peer disconnect', async t => {
  let reads = 0;
  const live = stream(t, { accept: () => false, read() { reads++; return page([row(1, 'stalled')], 1, true); } });
  await t.waitFor(() => assert.equal(live.writer.listenerCount('drain'), 1));
  live.notify();
  // Keep the event loop alive for Node's unref'ed AbortSignal.timeout. The
  // caller does not abort or emit drain: only the server deadline can clean up.
  await t.waitFor(() => assert.ok(live.writer.destroyed), { interval: 50, timeout: 7500 });
  await live.done;
  assert.equal(reads, 1);
  assert.equal(live.disposed, 1);
  assert.equal(live.writer.listenerCount('drain'), 0);
  assert.equal(live.writer.frames.length, 1);
  assert.equal(live.writer.writableEnded, false, 'end() must not queue more data behind a stalled frame');
});

contract('reconciliation repairs a missed final notification, including a status change at the same cursor', async t => {
  let status = 'running';
  const source = [];
  const live = stream(t, { heartbeat: 50, read(after) { return page(source.slice(after), source.length, false, status); } });
  await t.waitFor(() => assert.equal(live.writer.events().length, 1));
  source.push(row(1, 'last append with a missed notification'));
  await t.waitFor(() => assert.equal(live.writer.events().length, 2), { timeout: 2500 });
  status = 'needs_input'; // Another missed invalidation, this time without a new record.
  await t.waitFor(() => assert.equal(live.writer.events().length, 3), { timeout: 2500 });
  assert.deepEqual(live.writer.events(), [event(page([], 0, false, 'running')),
    event(page(source, 1, false, 'running')), event(page([], 1, false, 'needs_input'))]);
  assert.ok(live.writer.frames.some(text => text.startsWith(':')), 'expected a heartbeat while idle');
  await live.close();
  assert.equal(live.disposed, 1);
});

contract('revoke during an awaited SSE page withholds the bytes and disposes the subscription', async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  let granted = true;
  const live = stream(t, {
    authorize() { if (!granted) throw new Error('Fixture grant revoked'); },
    async read() { started.resolve(); await release.promise; return page([row(1, 'private fixture result')], 1); },
  });
  try { await started.promise; granted = false; }
  finally { release.resolve(); }
  await live.done;
  assert.deepEqual(live.writer.events(), [{ event: 'error', id: undefined, data: { code: 'stream_closed' } }]);
  assert.equal(live.disposed, 1);
});

contract('out-of-range cursor and native failure send distinct, sanitized terminal events', async t => {
  for (const [nativeCode, wireEvent, wireCode] of [
    ['cursor_reset', 'reset', 'cursor_reset'], ['fixture_detail', 'error', 'stream_closed'],
  ]) {
    const live = stream(t, { after: 7, read(after) {
      assert.equal(after, 7);
      throw Object.assign(new Error('private native reason'), { code: nativeCode });
    } });
    await live.done;
    assert.deepEqual(live.writer.events(), [{ event: wireEvent, id: undefined, data: { code: wireCode } }]);
    assert.equal(live.writer.writableEnded, true);
    assert.equal(live.disposed, 1);
  }
});
