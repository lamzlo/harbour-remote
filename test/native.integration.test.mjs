import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const fixture = fileURLToPath(new URL('./fixtures/native-host.mjs', import.meta.url));
const targetVersion = '0.2.2-rc.5';

// DSH is supplied by the installation under test. No npm downloads or profile setup.
test('actual Cordis/DSH over Harbour HTTP: Desktop pairing and receipts, live SSE, cancel, cold recovery', { timeout: 45_000 }, async t => {
  if (!process.env.DSH_INSTALL_DIR) return t.skip(`Set DSH_INSTALL_DIR to the installed @deepseek-ai/dsh ${targetVersion} package.`);
  const cli = await realpath(process.env.DSH_INSTALL_DIR);
  const manifest = JSON.parse(await readFile(join(cli, 'package.json'), 'utf8'));
  assert.equal(manifest.name, '@deepseek-ai/dsh', 'Expected the CLI package root.');
  if (manifest.version !== targetVersion) return t.skip(`Requires ${targetVersion}, found ${manifest.version}.`);
  if (process.platform === 'win32') return t.skip('The Harbour state directory expects POSIX file permissions.');

  const base = await realpath(tmpdir());
  const prefix = 'harbour-native-e2e-';
  const root = await mkdtemp(join(base, prefix));
  t.after(async () => {
    const actual = await realpath(root);
    assert.equal(actual, root);
    assert.equal(dirname(actual), base);
    assert.ok(basename(actual).startsWith(prefix));
    await rm(actual, { recursive: true, force: true });
  });
  const project = join(root, 'project');
  await mkdir(project);
  const node = process.env.DSH_NODE_EXECUTABLE || process.execPath;
  try {
    await execute(node, [fixture], {
      cwd: project,
      env: { DSH_INSTALL_DIR: cli, DSH_HOME: join(root, 'dsh'), HARBOUR_FIXTURE_ROOT: root,
        PATH: dirname(node), LANG: 'C', TZ: 'UTC' },
      timeout: 35_000, killSignal: 'SIGKILL', maxBuffer: 128 * 1024,
    });
  } catch (error) {
    assert.fail(`Isolated native worker failed (${error.code ?? error.signal}):\n${error.stderr || error.stdout || error.message}`);
  }
});
