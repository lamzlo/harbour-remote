import { initState, Devices } from '../src/devices.mjs';
import { demoAdapter } from '../src/demo.mjs';
import { startHarbour } from '../src/server.mjs';
import { memory } from './scenario.mjs';

const stateDir = process.argv[2];
initState(stateDir);
const devices = new Devices(stateDir);
let token;
try { ({ token } = devices.issue({ label: 'Loopback benchmark', scope: 'control', workspaces: ['demo'] })); }
finally { devices.close(); }
const srv = await startHarbour({ adapter: demoAdapter(), stateDir, port: 0 });
// Only the transient client worker receives this disposable device credential.
process.send({ port: srv.port, token });
process.on('message', async message => {
  if (message === 'stats') process.send({ cpuUs: process.cpuUsage(), memory: memory() });
  if (message === 'stop') { await srv.close(); process.disconnect(); }
});
process.on('disconnect', () => { void srv.close(); });
