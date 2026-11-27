import { once } from 'node:events';
import { setImmediate as yieldTurn } from 'node:timers/promises';

// Many native invalidations need only one wake-up. Events themselves are read
// from Harness, so disconnecting a subscriber never leaves a replay queue here.
function notifier(signal) {
  let dirty = false;
  let wake;
  function notify() { dirty = true; wake?.(); }
  signal.addEventListener('abort', notify, { once: true });
  return {
    notify,
    async wait(ms) {
      if (!dirty && !signal.aborted) {
        let timer;
        try {
          await new Promise((resolve) => { wake = resolve; timer = setTimeout(resolve, ms); });
        } finally { clearTimeout(timer); wake = undefined; }
      }
      const changed = dirty;
      dirty = false;
      return changed;
    },
    close() { signal.removeEventListener('abort', notify); },
  };
}

async function frame(res, text, signal) {
  signal.throwIfAborted();
  if (res.write(text)) return;
  // A stalled receiver occupies at most one page and a bounded drain interval.
  try {
    await once(res, 'drain', { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
  } catch (error) {
    // A normal end() queues more bytes behind the stalled frame.
    res.destroy();
    throw error;
  }
}

export async function streamPages({ res, signal, after, follow, read, authorize, heartbeat = 10_000 }) {
  const updates = notifier(signal);
  let stop;
  try {
    // Subscribe before the initial read. An append during that read leaves the
    // dirty bit set and triggers another read even if the socket was busy.
    stop = await follow(updates.notify);
    authorize();
    signal.throwIfAborted();
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    let lastStatus;
    let readAgain = true;
    let nextAuth = performance.now() + heartbeat;
    const reconcileInterval = (6 + Math.random()) * heartbeat;
    let reconcileBy = performance.now() + reconcileInterval;
    while (!signal.aborted) {
      authorize();
      if (readAgain) {
        const page = await read(after, signal);
        reconcileBy = performance.now() + reconcileInterval;
        signal.throwIfAborted();
        authorize();
        if (page.next !== after || page.status !== lastStatus) {
          await frame(res, `event: page\nid: ${page.next}\ndata: ${JSON.stringify(page)}\n\n`, signal);
        }
        after = page.next;
        lastStatus = page.status;
        if (page.more) { await yieldTurn(); continue; }
      }
      if (performance.now() >= nextAuth) {
        await frame(res, ': heartbeat\n\n', signal);
        nextAuth = performance.now() + heartbeat;
      }
      readAgain = await updates.wait(Math.max(0, Math.min(nextAuth, reconcileBy) - performance.now()));
      // In-process notifications normally wake us immediately. Repair a missed
      // final invalidation (or a status change without an event) at a low idle rate.
      readAgain ||= performance.now() >= reconcileBy;
    }
  } catch (error) {
    if (!res.headersSent) throw error;
    if (!res.destroyed && !signal.aborted && !res.writableEnded) {
      const reset = error.code === 'cursor_reset';
      // Do not place adapter errors, paths, or tokens on the wire.
      res.end(`event: ${reset ? 'reset' : 'error'}\ndata: ${JSON.stringify({ code: reset ? 'cursor_reset' : 'stream_closed' })}\n\n`);
    }
  } finally {
    updates.close();
    if (typeof stop === 'function') await stop();
    if (res.headersSent && !res.destroyed && !res.writableEnded) res.end();
  }
}
