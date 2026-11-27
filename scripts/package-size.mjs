// Measures the installable package alone. No npm install, lifecycle script or
// extraction of the upstream tarball is needed. Print results to stdout.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const version = '0.6.8';
const expectedIntegrity = 'sha512-g2JbpNvv2fKKh0DRiUqwbW2JNOTa7PGSltYPl4dg6Q4iuJE1eVPmFzw4/nVSNYKJR5YpMU4wKPgsL+azhq0iUw==';
const registry = `https://registry.npmjs.org/ds-harness-remote/${version}`;
async function read(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Package fetch returned HTTP ${res.status}.`);
  return res;
}
const original = await (await read(registry)).json();
if (original.dist.integrity !== expectedIntegrity || original.version !== version) throw new Error('Unexpected registry entry.');
const bytes = Buffer.from(await (await read(original.dist.tarball)).arrayBuffer());
if ('sha512-' + createHash('sha512').update(bytes).digest('base64') !== expectedIntegrity) throw new Error('Unexpected tarball.');
const [packed] = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--dry-run', '--json'], { cwd: root, encoding: 'utf8' }));
console.log(JSON.stringify({ unit: 'bytes', date: new Date().toISOString(), node: process.version,
  npm: execFileSync('npm', ['--version'], { encoding: 'utf8' }).trim(),
  original: { name: original.name, version, revision: original.gitHead, compressed: bytes.length,
    unpacked: original.dist.unpackedSize, files: original.dist.fileCount, integrity: expectedIntegrity, registry },
  harbour: { name: packed.name, version: packed.version, compressed: packed.size, unpacked: packed.unpackedSize,
    files: packed.entryCount, integrity: packed.integrity },
  scope: 'Package contents alone. Excludes OS, SSH, Node, DSH and all external dependencies. Not RSS or installed stack size.' }, null, 2));
