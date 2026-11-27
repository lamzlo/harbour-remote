import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { filesInState, fixtureText, inputs, plan, timeGets } from './scenario.mjs';

// A clean server process per trial, with the load generator in a separate worker.
export async function httpTrial(dir) {
  const server = fork(fileURLToPath(new URL('./http-host.mjs', import.meta.url)), [dir], {
    execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exit = once(server, 'exit');
  function reply() {
    return new Promise((resolve, reject) => {
      const done = msg => { cleanup(); resolve(msg); };
      const quit = () => { cleanup(); reject(new Error('Local demo server exited before replying')); };
      function cleanup() { server.off('message', done); server.off('exit', quit); }
      server.once('message', done);
      server.once('exit', quit);
    });
  }
  try {
    const { port, token } = await reply();
    const url = `http://127.0.0.1:${port}/v1`;
    const headers = { Authorization: `Bearer ${token}` };
    const keys = inputs();
    for (const key of keys) {
      const response = await fetch(`${url}/workspaces/demo/sessions/welcome/messages`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'Idempotency-Key': key },
        body: JSON.stringify({ text: fixtureText }),
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { state: 'done', result: { accepted: true } });
    }
    const get = async key => {
      const response = await fetch(`${url}/operations/${key}`, { headers });
      if (response.status !== 200) throw new Error(`Unexpected HTTP ${response.status}`);
      return response.json();
    };
    const stats = () => { const result = reply(); server.send('stats'); return result; };
    let before, after;
    const measurement = await timeGets({ get, okState: 'done', keys, warm: plan.httpWarm,
      throughput: plan.httpThroughput, latencies: plan.httpLatencies,
      beforeTimed: async () => { before = await stats(); }, afterTimed: async () => { after = await stats(); },
    });
    const user = after.cpuUs.user - before.cpuUs.user;
    const system = after.cpuUs.system - before.cpuUs.system;
    return { measurement, serverCpuUs: { user, system }, serverCpuUsPerHit: (user + system) / measurement.hits,
      serverMemory: after.memory, filesWhileOpen: filesInState(dir) };
  } finally {
    if (server.connected) server.send('stop');
    const [code, signal] = await exit;
    assert.equal(code, 0, `Demo server exit: ${signal}`);
  }
}
