import { randomUUID } from 'node:crypto';
import { RESOURCE_ID } from './devices.mjs';
import { Problem, invalid, notFound } from './errors.mjs';

// The public cursors are prefix lengths. DSH event seq 0 is wire seq 1.
const SCAN = 512;
const MAX_CATALOG = 4096;
const MAX_TEXT_BYTES = 4096;
const NONE = new AbortController().signal;
const isId = id => typeof id === 'string' && RESOURCE_ID.test(id);
const unavailable = () => new Problem(503, 'native_unavailable', 'The native session service is unavailable.');

// Never serialize native error messages, causes, command results, or resource paths.
async function native(operation, { beforeDispatch = false, signal } = {}) {
  try {
    return await operation();
  } catch (error) {
    if (signal?.aborted) throw new DOMException('Read cancelled.', 'AbortError');
    let problem;
    if (error instanceof Problem) problem = error;
    else if (error?.name === 'SessionPersistenceNotFoundError' ||
             ['workspace/not-found', 'session/not-found'].includes(error?.code)) problem = notFound();
    else problem = unavailable();
    if (beforeDispatch) problem.beforeDispatch = true;
    throw problem;
  }
}

// A display aid for recognizable literals inside ordinary chat, not a DLP guarantee.
// First restrict raw input so regex work and intermediate allocations stay bounded.
function scrub(text) {
  return text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, '')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu, '[redacted]')
    .replace(/\b(?:hb[dwi]?1_|hdi1_|sk-|gh[pousr]_|github_pat_|xox[baprs]-)[A-Za-z0-9._-]+/giu, '[redacted]')
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;"'<>]+/giu, '[redacted]')
    .replace(/\b(?:[\w-]{0,48}(?:api[_-]?key|token|secret|password|passwd)|authorization|cookie)\b["']?\s*[:=]\s*(?:"[^"\n]*(?:"|$)|'[^'\n]*(?:'|$)|[^\s,;]+)/giu, '[redacted]')
    .replace(/\bfile:\/\/[^\s<>"`]+/giu, '[path]')
    .replace(/(\bhttps?:\/\/)[^/\s@]+@/giu, '$1[redacted]@')
    .replace(/(?:^|(?<=[\s`'"([{=,]))(?:~?\/|\.{1,2}\/|[A-Za-z]:[\\/]|\\\\)[^\s\n`'"<>)\]}]+/gu, '[path]');
}

function boundedText(text, maxBytes, abbreviated = false) {
  const limit = maxBytes * 2;
  const value = scrub(text.slice(0, limit)).toWellFormed();
  if (!abbreviated && text.length <= limit && Buffer.byteLength(value) <= maxBytes) return value;
  let end = 0;
  let used = 0;
  for (const char of value) {
    const bytes = Buffer.byteLength(char);
    if (used + bytes > maxBytes - 3) break;
    end += char.length;
    used += bytes;
  }
  return value.slice(0, end) + '…';
}

function publicTitle(value, fallback) {
  if (typeof value !== 'string') return fallback;
  return boundedText(value, 160).replace(/\s+/gu, ' ').trim() || fallback;
}

function historyItem(event) {
  if (event.surfaceOp !== 'append') return;
  const user = event.type === 'user/message';
  if (!user && event.type !== 'assistant/message') return;
  const message = user ? event.data : event.data?.message;
  const kind = user ? 'user' : 'assistant';
  if (message?.role !== kind || message.source?.kind !== (user ? 'user' : 'model') || !Array.isArray(message.content)) return;

  let prefix = '';
  let abbreviated = false;
  const maxUnits = MAX_TEXT_BYTES * 2;
  for (const part of message.content) {
    if (part?.type !== 'text' || typeof part.text !== 'string' || !part.text.length) continue;
    const n = maxUnits - prefix.length;
    prefix += part.text.slice(0, n);
    if (part.text.length > n) { abbreviated = true; break; }
  }
  const text = boundedText(prefix, MAX_TEXT_BYTES, abbreviated);
  if (text.trim()) return { seq: event.seq + 1, kind, text };
}

function rootHeader(header, id) {
  // Strict root boundary includes parentless independent forks. A legacy fork
  // which still records parentage cannot satisfy this conservative boundary.
  return header?.id === id && header.origin === undefined && header.parentSession === undefined &&
    (header.delegationDepth === undefined || header.delegationDepth === 0);
}

function checkSize(length) {
  if (length > MAX_CATALOG) throw new Problem(503, 'catalog_too_large', 'The native catalog exceeds the display limit.');
}

/** Construct the Host-only adapter from injected DSH 0.2.2-rc.5 services. */
export function createHarnessAdapter(ctx) {
  const { workspaceRegistry: workspaces, sessions, sessionController: controller, sessionPersistence: persistence, agents } = ctx;

  function workspace(id) {
    if (!isId(id)) throw notFound();
    const row = workspaces.get(id);
    if (row?.id !== id) throw notFound();
    return row;
  }

  function member(workspaceId, sessionId) {
    const row = workspace(workspaceId);
    if (!isId(sessionId) || workspaces.archivedSessionIds.includes(sessionId) || !row.sessionIds.includes(sessionId)) throw notFound();
  }

  async function root(workspaceId, sessionId, signal) {
    member(workspaceId, sessionId);
    const live = sessions.get(sessionId);
    const header = live ? live.header : (await persistence.stat(sessionId, { signal }))?.header;
    signal.throwIfAborted();
    member(workspaceId, sessionId); // Membership can change during a cold read.
    if (!rootHeader(header, sessionId)) throw notFound();
  }

  // Same metadata-only sample used by SessionController.state(); it contains
  // event names and session ids, never the question, tool args or answer.
  function waitingSessions() {
    return new Set(ctx.typertGateway.getPendingRemoteEvents()
      .filter(row => row.event === 'approval/request' || row.event === 'user-questions/request')
      .map(row => row.agentId));
  }
  const status = (running, waiting) => waiting ? 'needs_input' : running ? 'running' : 'idle';

  const sampledStatus = id => status(agents.get(id)?.status === 'running', waitingSessions().has(id));

  function page(events, offset, total, after, limit, signal, sessionId) {
    let next = after;
    const items = [];
    while (next < total && next - after < SCAN && items.length < limit) {
      signal.throwIfAborted();
      const event = events[next - offset];
      if (event?.seq !== next) throw unavailable();
      next++;
      const item = historyItem(event);
      if (item) items.push(item);
    }
    return { items, next, more: next < total, status: sampledStatus(sessionId) };
  }

  // Only prefix lengths and an in-flight barrier are retained, weakly keyed by
  // the live object. Neither a saved conversation nor an SSE replay buffer.
  const checkpoints = new WeakMap();
  async function checkpoint(session, cut, signal) {
    let state = checkpoints.get(session);
    if (!state) { state = { durable: 0 }; checkpoints.set(session, state); }
    while (cut > state.durable) {
      signal.throwIfAborted();
      if (!state.pending) {
        const before = session.seq;
        state.pending = sessions.flush(session).then(ok => {
          if (!ok) throw unavailable();
          state.durable = before;
        }).finally(() => { state.pending = undefined; });
      }
      await state.pending;
    }
  }

  async function readPage(workspaceId, sessionId, { after = 0, limit = 50, signal = NONE }) {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw invalid();
    signal.throwIfAborted();
    member(workspaceId, sessionId);
    const live = sessions.get(sessionId);
    if (live) {
      if (!rootHeader(live.header, sessionId)) throw notFound();
      const high = live.seq;
      if (after > high) throw new Problem(409, 'cursor_reset', 'Reload history from the beginning.');
      if (after === high) return page([], after, high, after, limit, signal, sessionId);
      const observation = await ctx.sessionQuery.observeSession(sessionId, { signal, projectionMode: 'none' });
      try {
        signal.throwIfAborted();
        if (!rootHeader(observation.header, sessionId)) throw notFound();
        if (observation.source !== 'live' || sessions.get(sessionId) !== live) throw unavailable();
        const total = observation.cursor + 1;
        await checkpoint(live, total, signal);
        signal.throwIfAborted();
        member(workspaceId, sessionId);
        return page(observation.events, 0, total, after, limit, signal, sessionId);
      } finally { observation[Symbol.dispose](); }
    }
    // Reject a child before a cold backend starts decoding its body.
    await root(workspaceId, sessionId, signal);
    const handle = await persistence.open(sessionId, 'read', { signal });
    try {
      if (!rootHeader(handle.header, sessionId) || handle.id !== sessionId) throw notFound();
      member(workspaceId, sessionId);
      // Include the preceding record to distinguish a valid tail from a cursor
      // beyond the end on providers whose stat() omits eventCount. One lookahead
      // detects another page. Neither probe moves the caller's cursor.
      const start = Math.max(0, after - 1);
      const probe = after - start;
      const count = probe + SCAN + 1;
      const { events } = await handle.read(start, count, { signal });
      signal.throwIfAborted();
      if (events.length < probe) throw new Problem(409, 'cursor_reset', 'Reload history from the beginning.');
      if (events.length > count || (probe && events[0].seq !== start)) throw unavailable();
      return page(events, start, start + events.length, after, limit, signal, sessionId);
    } finally {
      await handle.close();
      // Do not release a page if the Session left its grant during I/O, including close.
      signal.throwIfAborted();
      member(workspaceId, sessionId);
    }
  }

  return {
    async listWorkspaces(signal = NONE, allowedIds = ['*']) {
      return native(() => {
        signal.throwIfAborted();
        if (!Array.isArray(allowedIds) || allowedIds.length > 128) throw invalid();
        const wildcard = allowedIds.length === 1 && allowedIds[0] === '*';
        if (!wildcard && !allowedIds.every(isId)) throw invalid();
        const catalog = wildcard ? workspaces.list() : [...new Set(allowedIds)].map(id => workspaces.get(id)).filter(Boolean);
        const rows = [];
        for (const row of catalog) {
          signal.throwIfAborted();
          if (!isId(row.id)) continue;
          checkSize(rows.length + 1);
          rows.push({ id: row.id, name: publicTitle(row.title, 'Workspace') });
        }
        return rows;
      }, { signal });
    },

    async listSessions(workspaceId, signal = NONE) {
      return native(async () => {
        signal.throwIfAborted();
        if (!workspace(workspaceId).sessionIds.length) return [];
        const records = await ctx.sessionQuery.listSessions(signal);
        signal.throwIfAborted();
        const members = new Set(workspace(workspaceId).sessionIds);
        const archived = new Set(workspaces.archivedSessionIds);
        const waiting = waitingSessions();
        const cache = ctx.get('sessionProjectionCache');
        const rows = [];
        for (const { header } of records) {
          signal.throwIfAborted();
          const id = header.id;
          if (!isId(id) || !members.has(id) || archived.has(id) || !rootHeader(header, id)) continue;
          checkSize(rows.length + 1);
          const live = sessions.get(id);
          if (live && !rootHeader(live.header, id)) continue;
          const title = live ? ctx.sessionProjections.snapshot(live, ['title']).values.title
            : (cache?.cachedSnapshot(header, ['title']) ?? cache?.cachedPredecessorTitle(header))?.values.title;
          rows.push({ id, name: publicTitle(title, 'Session'),
            status: status(agents.get(id)?.status === 'running', waiting.has(id)) });
        }
        return rows;
      }, { signal });
    },

    async position(workspaceId, sessionId, { signal = NONE } = {}) {
      return native(async () => {
        signal.throwIfAborted();
        member(workspaceId, sessionId);
        const live = sessions.get(sessionId);
        const snapshot = live ? { header: live.header, eventCount: live.seq } : await persistence.stat(sessionId, { signal });
        signal.throwIfAborted();
        member(workspaceId, sessionId);
        if (!rootHeader(snapshot?.header, sessionId)) throw notFound();
        if (!Number.isSafeInteger(snapshot.eventCount) || snapshot.eventCount < 0) {
          throw new Problem(501, 'position_unavailable', 'The native provider has no exact history length.');
        }
        return { next: snapshot.eventCount };
      }, { signal });
    },

    async read(workspaceId, sessionId, options = {}) {
      return native(() => readPage(workspaceId, sessionId, options), { signal: options.signal });
    },

    async follow(workspaceId, sessionId, notify, signal = NONE) {
      return native(async () => {
        signal.throwIfAborted();
        await root(workspaceId, sessionId, signal);
        signal.throwIfAborted();
        member(workspaceId, sessionId);
        if (typeof notify !== 'function') throw invalid();
        let active = true;
        let queued = false;
        const off = [];
        function wake() {
          if (!active || queued) return;
          queued = true;
          queueMicrotask(() => {
            queued = false;
            if (!active) return;
            try { notify(); } catch { ctx.logger.warn('Harbour observer failed to accept an invalidation.'); }
          });
        }
        const onSession = session => { if (session.id === sessionId) wake(); };
        const stop = () => { active = false; for (const dispose of off.splice(0).reverse()) dispose(); };
        try {
          // Only register invalidations: no copied event, transport queue, replay,
          // or activation. The server subscribes before reading its opening page.
          for (const name of ['session/event', 'session/created', 'session/disposed']) {
            off.push(ctx.on(name, onSession, { global: true }));
          }
          off.push(ctx.on('api-session/status', id => { if (id === sessionId) wake(); }, { global: true }));
          off.push(ctx.on('domain/changed', change => { if (change.domain === 'workspace') wake(); }));
          return stop;
        } catch (error) { stop(); throw error; }
      }, { signal });
    },

    async create(workspaceId) {
      await native(async () => {
        if (await workspace(workspaceId).status() !== 'ok') throw notFound();
      }, { beforeDispatch: true });
      return native(async () => {
        workspace(workspaceId);
        const { sessionId } = await controller.create({ workspaceId });
        await root(workspaceId, sessionId, NONE);
        return { sessionId };
      });
    },

    async send(workspaceId, sessionId, text) {
      await native(async () => {
        if (typeof text !== 'string' || !text.trim()) throw invalid();
        if (Buffer.byteLength(text) > 8192) throw new Problem(413, 'too_large', 'Message exceeds 8192 UTF-8 bytes.');
        await root(workspaceId, sessionId, NONE);
      }, { beforeDispatch: true });
      return native(async () => {
        member(workspaceId, sessionId);
        const receipt = await controller.prompt({ sessionId, mode: 'queue', requestId: randomUUID(),
          content: [{ type: 'text', text }] }, NONE);
        if (receipt?.accepted !== true) throw unavailable();
        return { accepted: true };
      });
    },

    async interrupt(workspaceId, sessionId) {
      await native(async () => {
        await root(workspaceId, sessionId, NONE);
        if (!agents.get(sessionId)) throw new Problem(409, 'not_active', 'The native session has no live agent.');
      }, { beforeDispatch: true });
      return native(async () => {
        member(workspaceId, sessionId);
        const receipt = await controller.cancel({ sessionId });
        if (receipt?.accepted !== true) throw unavailable();
        return { accepted: true };
      });
    },
  };
}
