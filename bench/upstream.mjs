import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const upstreamCommit = 'ab951454f518e330dc437a4628f2da5d6c99b6ae';
const base = `https://raw.githubusercontent.com/liguobao/ds-harness-remote/${upstreamCommit}/packages/plugin`;
export const pins = [
  { name: 'remote-session-tools.ts', url: `${base}/src/remote-session-tools.ts`, sha256: 'eb6ec2926018fb70b0ad701ba4af9010f58dde8f9715515fd693964ca6e2056a' },
  { name: 'ids.ts', url: `${base}/src/ids.ts`, sha256: 'dab5956a569102ac94eb5bdfd846796eaab4ff5374688a6e85deb834f8d9fe89' },
  { name: 'LICENSE', url: `${base}/LICENSE`, sha256: '6e41a78bbbe0c3ed54d085b661eb5af5a7836f4d40460d54f1469f43b386285d' },
  { name: 'zod-4.6.7.tgz', url: 'https://registry.npmjs.org/zod/-/zod-4.6.7.tgz', sha256: '84efd155bed93270286e793fc951be270b536cbd5b0eeb111f0fa3967201d698',
    integrity: 'sha512-g8W2D2kU6a8untc053fX1uVBKzM7yqAxW/3zwk83+6RyF2+SKOuV+c0wBDhUwzV1PaGapmZH+rmcUzPf+3CGwg==' },
];
export const defaultCache = () => join(tmpdir(), `harbour-bench-cache-${process.getuid()}-${upstreamCommit}`);
const hash = (bytes, algo, encoding) => createHash(algo).update(bytes).digest(encoding);

function verify(bytes, item) {
  if (hash(bytes, 'sha256', 'hex') !== item.sha256 || (item.integrity && `sha512-${hash(bytes, 'sha512', 'base64')}` !== item.integrity)) {
    throw new Error(`Integrity mismatch: ${item.name}. Use a new private cache.`);
  }
}

async function getPinned(cache, item, offline) {
  const dest = join(cache, item.name);
  if (!existsSync(dest)) {
    if (offline) throw new Error(`Missing ${item.name} in offline cache: ${cache}`);
    const response = await fetch(item.url, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`${response.status} fetching ${item.name}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    verify(bytes, item);
    try { writeFileSync(dest, bytes, { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  verify(readFileSync(dest), item);
}

export async function prepareUpstream(scratch, cache, offline, gatewayFixture) {
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  const stat = lstatSync(cache);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error(`Expected an owned private cache (0700): ${cache}`);
  await Promise.all(pins.map(item => getPinned(cache, item, offline)));

  const stage = join(scratch, 'upstream');
  const zod = join(stage, 'node_modules', 'zod');
  mkdirSync(zod, { recursive: true, mode: 0o700 });
  // Extract the runtime ESM files and license from the integrity-checked tarball.
  // No dependency manager, installation hooks or profile are involved.
  execFileSync('tar', ['-xzf', join(cache, 'zod-4.6.7.tgz'), '-C', zod, '--strip-components=1', '--no-same-owner', '--no-same-permissions',
    '--wildcards', '--no-wildcards-match-slash', 'package/package.json', 'package/LICENSE', 'package/index.js',
    'package/v4/core/*.js', 'package/v4/classic/*.js', 'package/v4/locales/*.js']);
  if (JSON.parse(readFileSync(join(zod, 'package.json'))).version !== '4.6.7') throw new Error('Unexpected Zod version');
  copyFileSync(join(cache, 'LICENSE'), join(stage, 'LICENSE'));
  writeFileSync(join(stage, 'package.json'), '{"type":"module"}\n');
  for (const name of ['remote-session-tools', 'ids']) {
    // TypeScript transformation only. Do not rewrite, extract or patch receipt methods.
    const source = readFileSync(join(cache, `${name}.ts`), 'utf8');
    writeFileSync(join(stage, `${name}.js`), stripTypeScriptTypes(source, { mode: 'transform' }));
  }
  const fixture = JSON.stringify(pathToFileURL(gatewayFixture).href);
  for (const [file, binding] of [['remote-typert-gateway', 'RemoteTypertGateway'], ['remote-file-upload', 'uploadRemoteFile'], ['remote-file-download', 'downloadRemoteFile']]) {
    writeFileSync(join(stage, `${file}.js`), `export { ${binding} } from ${fixture};\n`);
  }
  return pathToFileURL(join(stage, 'remote-session-tools.js')).href;
}
