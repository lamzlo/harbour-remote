import { Devices, initState, RESOURCE_ID } from './devices.mjs';
import { isProvisioned } from './state.mjs';

const MOUNT = '/harbour';
const ADMIN = '/api/harbour-setup';
const json = (res, status, value) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(value));
};

async function input(req) {
  if (req.headers['content-type'] !== 'application/json') return;
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 2048) return;
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return undefined; }
}

export function mountBrowser({ webServer, connection, stateDir, adapter, start, browser, getServer, runRequest }) {
  const admin = async (req, res) => {
    const admission = connection.admit(req);
    if (admission.peer?.id !== connection.browserPeer.id || admission.peer?.principal.kind !== 'owner') {
      return json(res, admission.rejection ?? 403, { error: 'session_required' });
    }
    if (req.headers['x-harbour-setup'] !== '1' || req.url !== ADMIN ||
      (req.headers['sec-fetch-site'] !== undefined && req.headers['sec-fetch-site'] !== 'same-origin')) {
      return json(res, 403, { error: 'forbidden' });
    }
    if (req.method === 'POST') {
      const host = req.headers.host;
      const local = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host ?? '');
      if (req.headers.origin !== `https://${host}` && !(local && req.headers.origin === `http://${host}`)) {
        return json(res, 403, { error: 'secure_origin_required' });
      }
    }
    const withDevices = (fn) => {
      const registry = new Devices(stateDir);
      try { return fn(registry); } finally { registry.close(); }
    };
    async function status() {
      if (!getServer()) return { ready: false };
      return { ready: true, workspaces: await adapter.listWorkspaces(), devices: withDevices(d => d.list()),
        ...(browser && req.headers.host === browser.host && { invitations: true }) };
    }
    try {
      if (req.method === 'GET') return json(res, 200, await status());
      if (req.method !== 'POST') return json(res, 405, { error: 'method' });
      const data = await input(req);
      if (!req.complete) res.setHeader('Connection', 'close');
      if (!data || typeof data !== 'object' || Array.isArray(data)) return json(res, 400, { error: 'invalid' });
      if (data.action === 'enable') {
        if (!isProvisioned(stateDir)) initState(stateDir);
        await start();
        return json(res, 200, await status());
      }
      if (!getServer()) return json(res, 409, { error: 'not_ready' });
      if (data.action === 'revoke' && typeof data.id === 'string' && /^d_[\w-]{16}$/.test(data.id)) {
        withDevices(d => d.revoke(data.id));
        return json(res, 200, await status());
      }
      if (['grant', 'invite'].includes(data.action) && typeof data.workspace === 'string' && RESOURCE_ID.test(data.workspace) && ['read', 'control'].includes(data.scope)) {
        if (data.action === 'invite' && (!browser || req.headers.origin !== browser.origin)) {
          return json(res, 403, { error: 'secure_origin_required' });
        }
        const [workspace] = await adapter.listWorkspaces(undefined, [data.workspace]);
        if (workspace?.id !== data.workspace) return json(res, 404, { error: 'workspace' });
        const label = typeof data.label === 'string' ? data.label.trim() : '';
        if (!label || label.length > 80 || /[\p{Cc}\p{Cf}]/u.test(label)) return json(res, 400, { error: 'label' });
        if (data.action === 'invite') {
          const invite = withDevices(d => d.issueInvite({ label, scope: data.scope, workspace: workspace.id }));
          return json(res, 200, invite);
        }
        const devices = withDevices(d => d.list());
        const grant = withDevices(d => d.issue({ label, scope: data.scope, workspaces: [workspace.id], days: 7 }));
        devices.push({ id: grant.id, label, scope: data.scope, workspaces: [workspace.id], expiresAt: grant.expiresAt });
        return json(res, 200, { ...grant, devices });
      }
      return json(res, 400, { error: 'invalid' });
    } catch {
      if (!res.destroyed && !res.headersSent) json(res, 503, { error: 'unavailable' });
    }
  };
  const removeAdmin = webServer.register({ kind: 'exact', path: ADMIN, handler: (req, res) => runRequest(req, res, () => admin(req, res)) });
  let active = 0;
  let removeApp;
  try {
    removeApp = webServer.register({ kind: 'prefix', path: MOUNT, handler: async (req, res) => {
      if (req.headers['sec-fetch-site'] === 'cross-site' && req.headers.origin) return json(res, 403, { error: 'forbidden' });
      if (req.headers.origin && !['http', 'https'].some(protocol => req.headers.origin === `${protocol}://${req.headers.host}`)) {
        return json(res, 403, { error: 'forbidden' });
      }
      if (req.url === MOUNT && ['GET', 'HEAD'].includes(req.method)) {
        res.writeHead(308, { Location: `${MOUNT}/`, 'Cache-Control': 'no-store' });
        return res.end();
      }
      const server = getServer();
      if (!server || active >= 48) return json(res, 503, { error: 'unavailable' });
      active++;
      try { await server.serve(req, res, MOUNT); } finally { active--; }
    } });
  } catch (error) { removeAdmin(); throw error; }
  return () => { removeApp(); removeAdmin(); };
}
