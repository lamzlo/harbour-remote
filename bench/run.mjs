import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { percentile, plan } from './scenario.mjs';
import { defaultCache, pins, prepareUpstream, upstreamCommit } from './upstream.mjs';

const { values } = parseArgs({ options: { offline: { type: 'boolean' }, cache: { type: 'string' }, output: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
if (values.help) {
  console.log('node bench/run.mjs [--offline] [--cache PRIVATE_DIR] [--output REPORT.json]\nDefault: JSON on stdout, progress on stderr. Downloads four pinned files into a private temp cache.');
  process.exit(0);
}
if (process.platform !== 'linux' || Number(process.versions.node.split('.')[0]) < 24) throw new Error('Benchmark requires Linux and Node.js 24+');
const bench = dirname(fileURLToPath(import.meta.url));
const root = dirname(bench);
const temp = realpathSync(os.tmpdir());
const scratch = mkdtempSync(join(temp, 'harbour-bench-run-'));
const cache = resolve(values.cache ?? defaultCache());
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const optional = filename => existsSync(filename) ? readFileSync(filename, 'utf8').trim() : null;

const snapshot = join(scratch, 'harbour');
function snapshotSources() {
  const files = [];
  for (const folder of ['src', 'web', 'bench']) {
    mkdirSync(join(snapshot, folder), { recursive: true, mode: 0o700 });
    for (const file of readdirSync(join(root, folder), { withFileTypes: true })) {
      if (!file.isFile() || (folder === 'web' ? !/\.(html|css|mjs|js|svg|png)$/.test(file.name) : !file.name.endsWith('.mjs'))) continue;
      files.push(`${folder}/${file.name}`);
    }
  }
  const localFiles = Object.fromEntries(files.sort().map(name => {
    const bytes = readFileSync(join(root, name));
    writeFileSync(join(snapshot, name), bytes, { flag: 'wx' });
    return [name, sha(bytes)];
  }));
  return { localFiles, localFingerprint: sha(JSON.stringify(localFiles)) };
}
function environment() {
  const filesystem = statfsSync(scratch);
  return { platform: process.platform, arch: os.arch(), kernel: os.release(), osRelease: optional('/etc/os-release'),
    cpu: os.cpus()[0].model, availableCPUs: os.availableParallelism(), memTotalBytes: os.totalmem(),
    cgroupV2CpuMax: optional('/sys/fs/cgroup/cpu.max'), cgroupV2MemoryMax: optional('/sys/fs/cgroup/memory.max'),
    node: process.versions.node, sqlite: process.versions.sqlite, v8: process.versions.v8, undici: process.versions.undici,
    tar: execFileSync('tar', ['--version'], { encoding: 'utf8' }).split('\n')[0],
    scratchFsMagic: `0x${filesystem.type.toString(16)}`, scratchFsBlockBytes: filesystem.bsize };
}

function run(mode, kind, source, dir, journal, { kill = false, keyCount = plan.keys } = {}) {
  const result = spawnSync(process.execPath, [join(snapshot, 'bench', 'worker.mjs'), mode, kind, source, dir, journal, String(keyCount)], {
    env: { ...process.env, NODE_OPTIONS: '', NODE_USE_ENV_PROXY: '0' }, encoding: 'utf8', timeout: 60_000, maxBuffer: 1 << 20,
  });
  if (result.error) throw result.error;
  if (kill) {
    assert.equal(result.signal, 'SIGKILL', `${kind}/${mode}: ${result.stderr}`);
    return;
  }
  assert.equal(result.signal, null, `${kind}/${mode}: killed by ${result.signal}`);
  assert.equal(result.status, 0, `${kind}/${mode}: ${result.stderr}`);
  return JSON.parse(result.stdout);
}
function median(values) { return percentile(values.sort((a, b) => a - b), 0.5); }
function summarize(rows) {
  const field = key => rows.map(row => row.measurement[key]);
  const latency = key => median(rows.map(row => row.measurement.latencyUs[key]));
  return { hitsPerSecMedian: median(field('perSecond')), hitsPerSecMin: Math.min(...field('perSecond')),
    hitsPerSecMax: Math.max(...field('perSecond')), meanUsMedian: median(field('meanUs')), p50UsMedian: latency('p50'),
    p95UsMedian: latency('p95'), p99UsMedian: latency('p99'), cpuUsPerHitMedian: median(field('cpuUsPerHit')),
    rssBytesMedian: median(rows.map(row => (row.measuredMemory ?? row.serverMemory).rssBytes)),
    logicalStateBytesWhileOpenMedian: median(rows.map(row => Object.values(row.filesWhileOpen).reduce((n, file) => n + file.logicalBytes, 0))),
    ...(rows[0].filesAfterClose ? { logicalStateBytesAfterCloseMedian: median(rows.map(row => Object.values(row.filesAfterClose).reduce((n, file) => n + file.logicalBytes, 0))) } : {}),
    ...(rows[0].serverMemory ? { serverCpuUsPerHitMedian: median(rows.map(row => row.serverCpuUsPerHit)) } : {}),
  };
}

try {
  const provenance = snapshotSources();
  const startedAt = new Date().toISOString();
  const host = environment();
  console.error(`Checking upstream ${upstreamCommit} and Zod 4.6.7 (${cache})`);
  const source = await prepareUpstream(scratch, cache, values.offline, join(snapshot, 'bench', 'gateway-fixture.mjs'));
  const kinds = ['upstream', 'harbour'];
  const reliability = {};
  for (const kind of kinds) {
    const cases = {};
    for (const mode of ['lost', 'concurrent', 'capacity', 'gap', 'done']) {
      const dir = mkdtempSync(join(scratch, 'state-'));
      const journal = join(scratch, `${kind}-${mode}-dispatches.txt`);
      if (mode === 'gap' || mode === 'done') {
        run(`kill-${mode}`, kind, source, dir, journal, { kill: true });
        cases[`crash_${mode}`] = run(`recover-${mode}`, kind, source, dir, journal);
      } else cases[mode] = run(mode, kind, source, dir, journal);
    }
    reliability[kind] = cases;
  }
  console.error('Passed lost reply, conflict, duplicate, 513-key and actual SIGKILL/reopen checks on both implementations.');
  const conditions = { upstream: ['upstream', plan.keys], upstreamMap: ['upstreamMap', plan.keys], harbour: ['harbour', plan.keys],
    harbourNoCache: ['harbourNoCache', plan.keys], harbour1024: ['harbour', plan.pressureKeys],
    harbourNoCache1024: ['harbourNoCache', plan.pressureKeys] };
  const arms = Object.keys(conditions);
  const local = Object.fromEntries(arms.map(arm => [arm, []]));
  const http = [];
  const order = [];
  for (let i = 0; i < plan.trials; i++) {
    const sequence = arms.slice(i).concat(arms.slice(0, i));
    order.push(sequence);
    for (const arm of sequence) {
      const [kind, keyCount] = conditions[arm];
      const dir = mkdtempSync(join(scratch, 'perf-'));
      local[arm].push(run('perf', kind, source, dir, '', { keyCount }));
    }
    const dir = mkdtempSync(join(scratch, 'loopback-'));
    http.push(run('http', 'harbour', source, dir, ''));
    console.error(`Completed trial ${i + 1}/${plan.trials}`);
  }
  const changedSinceSnapshot = Object.keys(provenance.localFiles).filter(name => !existsSync(join(root, name)) || sha(readFileSync(join(root, name))) !== provenance.localFiles[name]);
  if (changedSinceSnapshot.length) console.error(`Report uses the startup snapshot. Working files since changed: ${changedSinceSnapshot.join(', ')}`);
  const report = { formatVersion: 1, startedAt, finishedAt: new Date().toISOString(), environment: host,
    provenance: { repository: 'https://github.com/liguobao/ds-harness-remote', upstreamCommit, pins, ...provenance, changedSinceSnapshot },
    design: { ...plan, order, localConditions: conditions, harbourCacheSlots: 512, concurrency: 1, throughputTimer: 'performance.now per batch',
      latencyTimer: 'performance.now around separately sampled individual awaited calls, nearest rank',
      rss: 'process.memoryUsage.rss; whole worker; HTTP reports the separate server',
      scope: 'single device, matched receipt API hits; carrier-boundary fixture or Store; separate authenticated loopback demo' },
    reliability, trials: { ...local, harbourHttp: http },
    summary: Object.fromEntries(Object.entries({ ...local, harbourHttp: http }).map(([key, rows]) => [key, summarize(rows)])),
  };
  const json = JSON.stringify(report, null, 2) + '\n';
  if (values.output) { writeFileSync(values.output, json); console.error(`Wrote ${resolve(values.output)}`); }
  else process.stdout.write(json);
} finally {
  // A freshly created, real child of the temporary directory; never use user input as a cleanup target.
  const actual = realpathSync(scratch);
  if (actual !== scratch || dirname(actual) !== temp || !/^harbour-bench-run-[a-zA-Z0-9]{6}$/.test(basename(actual))) throw new Error('Unexpected temp cleanup target');
  rmSync(actual, { recursive: true, force: true });
}
