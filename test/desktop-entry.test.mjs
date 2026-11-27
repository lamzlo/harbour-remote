import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';
import manifest from '../package.json' with { type: 'json' };

const root = new URL('../', import.meta.url);

test('published Windows Host entry registers the local bridge without starting the Linux server', () => {
  assert.ok(manifest.dsh.bundle.platforms.includes('win32'));
  const entry = new URL(manifest.exports['.'], root).href;
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    if (process.platform !== 'win32') Object.defineProperty(process, 'platform', { value: 'win32' });
    const plugin = await import(${JSON.stringify(entry)});
    assert.deepEqual(plugin.inject, ['connection', 'credentials']);
    let route;
    const cleanup = [];
    await plugin.apply({
      connection: { fetch: { register(value) { route = value; return () => { route = null; }; } } },
      credentials: {},
      effect(effect) { cleanup.push(effect()); },
    });
    assert.equal(route.path, '/api/harbour-desktop');
    await cleanup[0]();
    assert.equal(route, null);
  `], { timeout: 8_000, stdio: 'pipe' });
});

test('published Client factory selects the native Windows sidebar panel', async () => {
  assert.equal(manifest.dsh.client.platform, 'web');
  const source = await readFile(new URL(manifest.exports['./client'], root), 'utf8');
  let registration;
  vm.runInNewContext(source, { window: {
    location: { protocol: 'dsh-app:', hostname: 'app' },
    document: { documentElement: { dataset: { platform: 'win32' } } },
    __ModuleLoader__: { load(value) { registration = value; } },
  } }, { timeout: 1_000 });
  assert.equal(registration.id, manifest.name);
  const client = registration.factory(name => {
    assert.equal(name, 'react');
    return {};
  });
  const slots = [];
  client.apply({
    effect(effect) { effect(); },
    locale: {
      register(namespace, dictionaries) {
        assert.equal(namespace, 'harbour-desktop');
        assert.equal(dictionaries.ru.settings, 'Настройки подключения');
      },
      bind() { return key => key; },
    },
    slots: {
      inject(_name, register) { register(); },
      register(options) { slots.push([options.name, options.key ?? options.id]); },
    },
  });
  assert.deepEqual(slots, [['main', 'harbour-remote'], ['sidebar.panellist', 'harbour-remote']]);
});
