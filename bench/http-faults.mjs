import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { initState, Devices } from '../src/devices.mjs';
import { demoAdapter } from '../src/demo.mjs';
import { startHarbour } from '../src/server.mjs';
import { fixtureText } from './scenario.mjs';

// The production HTTP handler makes each decision about reserving, dispatching,
// finalizing, or replaying. Only the execution of the native send is a fixture.
export async function openFaultHost(stateDir, effect) {
  const credential = join(stateDir, 'bench-client-token');
  if (!existsSync(credential)) {
    initState(stateDir);
    const devices = new Devices(stateDir);
    try {
      const { token } = devices.issue({ label: 'Fault fixture', scope: 'control', workspaces: ['demo'] });
      writeFileSync(credential, token, { flag: 'wx', mode: 0o600, flush: true });
    } finally { devices.close(); }
  }
  const token = readFileSync(credential, 'utf8');
  const server = await startHarbour({ stateDir, port: 0, adapter: {
    ...demoAdapter(), async send(workspace, session, text) {
      assert.equal(workspace, 'demo'); assert.equal(session, 'welcome');
      await effect(text);
    },
  } });
  const url = `http://127.0.0.1:${server.port}/v1`;
  const headers = { Authorization: `Bearer ${token}` };
  async function json(path, init) {
    const response = await fetch(`${url}/${path}`, init);
    const body = await response.json();
    if (response.status === 404 && !init.method) return null;
    if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { code: body.error?.code });
    return body;
  }
  return { get: key => json(`operations/${key}`, { headers }),
    send: (key, text = fixtureText) => json('workspaces/demo/sessions/welcome/messages', {
      method: 'POST', headers: { ...headers, 'Idempotency-Key': key, 'Content-Type': 'application/json' }, body: JSON.stringify({ text }),
    }), close: server.close };
}
