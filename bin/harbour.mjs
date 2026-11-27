#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, basename, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { Devices, initState } from '../src/devices.mjs';
import { defaultStateDir } from '../src/state.mjs';

const help = `Harbour Remote · управление сессиями DeepSeek Harness

  harbour init [--state DIR]                       Создать локальный реестр
  harbour catalog [--port N]                       Показать ID рабочих пространств Host
  harbour grant --label ИМЯ --workspace ID         Выдать ключ для чтения на 30 дней
      [--workspace ID ... | --all] [--control] [--days 1..365]
  harbour invite --workspace ID [--url HTTPS_ADDRESS] [--label ИМЯ] [--control] [--desktop]
                                                   Создать одноразовую ссылку на час
  harbour devices                                  Список действующих устройств
  harbour revoke DEVICE_ID                         Отозвать ключ
  harbour publish --workspace ID [--hours 24] FILE Выдать копию файла для скачивания
  harbour unpublish --workspace ID FILE_ID         Убрать опубликованную копию
  harbour connect USER@SSH_ALIAS [--local-port N] [--port N]
                                                   Открыть проверенный SSH-туннель
  harbour demo [--port N]                          Локальный стенд до Ctrl+C

Порт Host по умолчанию 47831. Реестром управляет локальный пользователь Host.
Для init, catalog, grant, devices и revoke доступны --state DIR и HARBOUR_HOME.
Секрет отображается только при выдаче. Вставьте его в форму браузера, а не в URL.`;

function options(args, spec, positionalCount = 0) {
  const { values, positionals } = parseArgs({ args, options: spec, allowPositionals: true, strict: true });
  if (positionals.length !== positionalCount) throw new Error('Проверьте аргументы. См. harbour help.');
  return [values, ...positionals];
}
const text = { type: 'string' };
const flag = { type: 'boolean' };
function port(value = '47831') {
  if (!/^[1-9][0-9]{0,4}$/.test(value) || Number(value) > 65535) throw new Error('Допустимый порт 1–65535.');
  return Number(value);
}

async function demo(bindPort) {
  const { startHarbour } = await import('../src/server.mjs');
  const { demoAdapter } = await import('../src/demo.mjs');
  const root = await realpath(tmpdir());
  const dir = await mkdtemp(join(root, 'harbour-demo-'));
  let server;
  let registry;
  let stopping;
  const onStop = () => stopping?.();
  process.once('SIGINT', onStop);
  process.once('SIGTERM', onStop);
  try {
    const finished = new Promise((resolve) => { stopping = resolve; });
    initState(dir);
    registry = new Devices(dir);
    const { token } = registry.issue({ label: 'Локальное демо', scope: 'control', workspaces: ['demo'], days: 1 });
    server = await startHarbour({ adapter: demoAdapter(), stateDir: dir, port: bindPort });
    console.log(`Демонстрация · http://127.0.0.1:${server.port}/\nРазовый показ ключа для формы входа:\n${token}\nОстановка: Ctrl+C`);
    await finished;
  } finally {
    process.off('SIGINT', onStop);
    process.off('SIGTERM', onStop);
    await server?.close();
    registry?.close();
    if (await realpath(dir) === dir && dirname(dir) === root && basename(dir).startsWith('harbour-demo-')) {
      await rm(dir, { recursive: true });
    }
  }
}

async function connect(host, localPort, remotePort) {
  // Host aliases and user@host go to ssh as one argument, never through a shell.
  if (!/^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*@)?[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(host)) throw new Error('Укажите имя SSH Host или user@host.');
  const args = ['-NT', '-o', 'StrictHostKeyChecking=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ForwardAgent=no',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-L', `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`, host];
  console.error(`После аутентификации SSH откройте http://127.0.0.1:${localPort}/ · Ctrl+C закроет туннель.`);
  const child = spawn('ssh', args, { stdio: 'inherit', shell: false });
  const terminate = () => child.kill('SIGTERM');
  process.once('SIGTERM', terminate);
  process.once('SIGINT', terminate);
  try {
    return await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code, signal) => resolve(code ?? (signal === 'SIGTERM' || signal === 'SIGINT' ? 0 : 1)));
    });
  } finally { process.off('SIGTERM', terminate); process.off('SIGINT', terminate); }
}

async function catalog(registry, localPort) {
  const probe = registry.issue({ label: 'Local catalog lookup', workspaces: ['*'], days: 1 });
  try {
    const { localCatalog } = await import('../src/transport.mjs');
    return await localCatalog(localPort, probe.token, process.env.HARBOUR_HTTPS_ORIGIN);
  } finally {
    registry.revoke(probe.id);
  }
}

async function main([command = 'help', ...args]) {
  if (['--help', '-h', 'help'].includes(command)) { console.log(help); return; }
  if (command === 'demo') { const [v] = options(args, { port: text }); await demo(port(v.port)); return; }
  if (command === 'connect') {
    const [v, host] = options(args, { port: text, 'local-port': text }, 1);
    process.exitCode = await connect(host, port(v['local-port']), port(v.port)); return;
  }
  const spec = { state: text };
  switch (command) {
    case 'grant': Object.assign(spec, { label: text, workspace: { type: 'string', multiple: true }, control: flag, days: text, all: flag }); break;
    case 'invite': Object.assign(spec, { url: text, label: text, workspace: text, control: flag, port: text, desktop: flag }); break;
    case 'catalog': spec.port = text; break;
    case 'publish': Object.assign(spec, { workspace: text, hours: text }); break;
    case 'unpublish': spec.workspace = text; break;
    case 'init': case 'devices': case 'revoke': break;
    default: throw new Error('Неизвестная команда. См. harbour help.');
  }
  const [v, id] = options(args, spec, ['revoke', 'publish', 'unpublish'].includes(command) ? 1 : 0);
  const dir = resolve(v.state || defaultStateDir());
  if (command === 'init') { initState(dir); console.log(`Реестр готов: ${dir}`); return; }
  const registry = new Devices(dir);
  try {
    if (command === 'grant') {
      if (v.all && v.workspace?.length || v.workspace?.includes('*')) throw new Error('Укажите ID через --workspace либо все пространства через --all.');
      const grant = registry.issue({ label: v.label, scope: v.control ? 'control' : 'read',
        workspaces: v.all ? ['*'] : v.workspace, days: v.days === undefined ? 30 : Number(v.days) });
      console.error(`Устройство ${grant.id} · доступно до ${new Date(grant.expiresAt).toISOString()}. Ключ выводится один раз.`);
      console.log(grant.token);
    } else if (command === 'invite') {
      const { canonicalOrigin } = await import('../src/transport.mjs');
      const origin = canonicalOrigin(v.url ?? process.env.DSH_WEB_URL);
      const workspaces = await catalog(registry, port(v.port));
      const matches = workspaces.filter(item => item.id === v.workspace || item.name === v.workspace);
      if (matches.length !== 1) throw new Error('Укажите ID или точное название одной рабочей области из harbour catalog.');
      const { invite } = registry.issueInvite({
        label: v.label ?? 'Моё устройство', scope: v.control ? 'control' : 'read',
        workspace: matches[0].id, desktop: v.desktop === true,
      });
      const link = new URL('/harbour/', origin);
      link.hash = `${v.desktop ? 'desktop' : 'invite'}=${invite}`;
      console.log(link.href);
    } else if (command === 'publish' || command === 'unpublish') {
      const { Artifacts } = await import('../src/artifacts.mjs');
      const snapshots = new Artifacts(dir);
      try {
        if (command === 'publish') {
          const metadata = await snapshots.publish({ workspaceId: v.workspace, path: resolve(id), ttlHours: v.hours === undefined ? 24 : Number(v.hours) });
          console.log(JSON.stringify(metadata, null, 2));
        } else if (snapshots.remove(v.workspace, id)) console.log('Публикация снята.');
        else throw new Error('Снимок не найден.');
      } finally { snapshots.close(); }
    } else if (command === 'devices') console.log(JSON.stringify(registry.list(), null, 2));
    else if (command === 'revoke') {
      if (!registry.revoke(id)) throw new Error('Устройство не найдено.');
      console.log(`Ключ ${id} отозван.`);
    } else {
      // Short-lived bootstrap reader. Only the in-process caller ever sees its key.
      const localPort = port(v.port);
      const grant = registry.issue({ label: 'Local catalog lookup', workspaces: ['*'], days: 1 });
      try {
        const { localCatalog } = await import('../src/transport.mjs');
        console.log(JSON.stringify(await localCatalog(localPort, grant.token, process.env.HARBOUR_HTTPS_ORIGIN), null, 2));
      } finally { registry.revoke(grant.id); }
    }
  } finally { registry.close(); }
}

main(process.argv.slice(2)).catch((error) => { console.error(`Harbour: ${error.message}`); process.exitCode = 1; });
