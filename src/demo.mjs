import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { notFound, Problem } from './errors.mjs';

// Isolated deterministic demonstration. It never launches a model, executes
// submitted text or accesses any real workspace. It is not a Harness backend.
export function demoAdapter() {
  const sessions = new Map();
  const events = new EventEmitter();
  events.setMaxListeners(40);
  function lookup(w, s) {
    if (w !== 'demo' || !sessions.has(s)) throw Object.assign(notFound(), { beforeDispatch: true });
    return sessions.get(s);
  }
  function add(id, kind, text) {
    const history = sessions.get(id).history;
    history.push({ seq: history.length + 1, kind, text });
    events.emit(id);
  }
  sessions.set('welcome', { name: 'Проверка соединения', history: [] });
  add('welcome', 'assistant', 'Демонстрационный Host готов. Откройте эту сессию в двух вкладках, чтобы проверить доставку новых сообщений.');
  return {
    async listWorkspaces() { return [{ id: 'demo', name: 'Демонстрация' }]; },
    async listSessions(w) {
      if (w !== 'demo') throw notFound();
      return [...sessions].map(([id, value]) => ({ id, name: value.name, status: 'idle' }));
    },
    async create(w) {
      if (w !== 'demo') throw Object.assign(notFound(), { beforeDispatch: true });
      if (sessions.size >= 100) throw Object.assign(new Problem(409, 'demo_limit', 'Demo session limit reached.'), { beforeDispatch: true });
      const id = randomUUID();
      sessions.set(id, { name: 'Новая сессия', history: [] });
      return { sessionId: id };
    },
    async send(w, s, text) {
      if (lookup(w, s).history.length >= 1000) throw Object.assign(new Problem(409, 'demo_limit', 'Demo history limit reached.'), { beforeDispatch: true });
      add(s, 'user', text);
      add(s, 'assistant', 'Сообщение принято демонстрационным Host.');
      return {};
    },
    async interrupt(w, s) { lookup(w, s); return {}; },
    async position(w, s) { return { next: lookup(w, s).history.length }; },
    async read(w, s, { after, limit }) {
      const { history } = lookup(w, s);
      if (after > history.length) throw new Problem(409, 'cursor_reset', 'Cursor outside this session.');
      const items = history.slice(after, after + limit);
      return { items, next: after + items.length, more: after + items.length < history.length, status: 'idle' };
    },
    follow(w, s, notify) { lookup(w, s); events.on(s, notify); return () => events.off(s, notify); },
  };
}
