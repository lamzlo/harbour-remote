import { isAbsolute } from 'node:path';

export const name = 'harbour-remote';
export const inject = process.platform === 'win32'
  ? ['connection', 'credentials']
  : ['workspaceRegistry', 'sessionController', 'sessions', 'sessionPersistence', 'sessionQuery', 'sessionProjections', 'agents', 'typertGateway'];

// Cordis accepts synchronous Standard Schema v1. The JSON Schema describes the
// same two knobs to configuration inspectors without an npm runtime dependency.
const schema = () => ({ type: 'object', additionalProperties: false, properties: {
  stateDir: { type: 'string', pattern: '^/', description: 'Absolute path to the locally initialized Harbour state directory.' },
  port: { type: 'integer', minimum: 1, maximum: 65535, default: 47831, description: 'TCP port on 127.0.0.1.' },
} });
export const Config = { '~standard': {
  version: 1, vendor: 'harbour', jsonSchema: { input: schema, output: schema },
  validate(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some(key => key !== 'stateDir' && key !== 'port')) {
      return { issues: [{ message: 'Use only stateDir and port.' }] };
    }
    const { stateDir, port = 47831 } = input;
    if (stateDir !== undefined && (typeof stateDir !== 'string' || !isAbsolute(stateDir) || stateDir.includes('\0'))) {
      return { issues: [{ path: ['stateDir'], message: 'Use an absolute state directory.' }] };
    }
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
      return { issues: [{ path: ['port'], message: 'Use a port from 1 to 65535.' }] };
    }
    return { value: { ...(stateDir === undefined ? {} : { stateDir }), port } };
  },
} };

export async function apply(ctx, config = {}) {
  if (process.platform === 'win32') {
    const { applyDesktopHost } = await import('./desktop-host.mjs');
    return applyDesktopHost(ctx);
  }
  const [harness, serverModule, state, transport, web, session, google] = await Promise.all([
    import('./harness.mjs'), import('./server.mjs'), import('./state.mjs'),
    import('./transport.mjs'), import('./web-integration.mjs'), import('./browser-session.mjs'), import('./google-auth.mjs'),
  ]);
  const { createHarnessAdapter } = harness;
  const { startHarbour } = serverModule;
  const { defaultStateDir, isProvisioned } = state;
  const { tlsFromEnv } = transport;
  const { mountBrowser } = web;
  const { browserContext } = session;
  await ctx.effect(async () => {
    await Promise.resolve();
    const { stateDir = defaultStateDir(), port = 47831 } = config;
    const webServer = ctx.get?.('webServer');
    const connection = ctx.get?.('connection');
    const browser = browserContext(webServer, ctx.get?.('webApp')?.getAdvertisedUrl());
    let googleConfig;
    try { googleConfig = google.googleConfig(); }
    catch { ctx.logger.warn('Harbour Google sign-in disabled: invalid server environment configuration.'); }
    if (googleConfig && !browser) ctx.logger.warn('Harbour Google sign-in requires an advertised HTTPS origin.');
    const provisioned = isProvisioned(stateDir);
    if (!provisioned && !(webServer && connection)) {
      ctx.logger.info('Harbour is inactive. Run harbour init locally and reload this plugin to start.');
      return;
    }
    const adapter = createHarnessAdapter(ctx);
    let server, starting;
    let closing = false;
    const start = () => {
      if (closing) throw new Error('Harbour is unloading.');
      return starting ??= startHarbour({ adapter, stateDir, port, tls: tlsFromEnv(), browser })
        .then(value => { server = value; ctx.logger.info(`Harbour listening on 127.0.0.1:${server.port}.`); return value; })
        .catch(error => { starting = undefined; throw error; });
    };
    const unmount = webServer && connection
      ? mountBrowser({ webServer, connection, stateDir, adapter, start, browser, googleConfig, getServer: () => server,
        runRequest: (req, res, next) => ctx.waterfall('connection/request', req, res, next) })
      : undefined;
    try {
      if (provisioned) await start();
    } catch (error) {
      unmount?.();
      throw error;
    }
    return async () => {
      closing = true;
      unmount?.();
      await starting?.catch(() => {});
      await server?.close();
    };
  }, 'harbour: browser routes and loopback listener');
}
