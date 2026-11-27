import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { filesInState, fixtureText, inputs, makeKey, memory, openLedger, plan, stateOf, timeGets } from './scenario.mjs';

const [mode, kind, source, dir, journal, keysArg] = process.argv.slice(2);
const accepted = ['upstream', 'upstreamMap'].includes(kind) ? 'accepted' : 'done';
const key = makeKey(0);
const effects = () => existsSync(journal) ? readFileSync(journal, 'utf8').trim().split('\n').filter(Boolean).length : 0;
function record(text) {
  assert.equal(text, fixtureText);
  appendFileSync(journal, 'dispatch\n', { mode: 0o600, flush: true });
}

async function performanceTrial() {
  let calls = 0;
  const ledger = await openLedger(kind, source, dir, () => { calls++; });
  const empty = memory();
  const keys = inputs(Number(keysArg));
  for (const id of keys) assert.equal(stateOf(await ledger.send(id)), accepted);
  assert.equal(calls, keys.length);
  const measurement = await timeGets({ get: ledger.get, okState: accepted, keys,
    warm: plan.warm, throughput: plan.throughput, latencies: plan.latencies });
  assert.equal(calls, keys.length);
  const measured = memory();
  const filesWhileOpen = filesInState(dir);
  await ledger.close();
  return { measurement, initialDispatches: keys.length, dispatchesFromGet: calls - keys.length,
    emptyMemory: empty, measuredMemory: measured, filesWhileOpen, filesAfterClose: filesInState(dir) };
}

async function faultLedger(effect) {
  if (kind === 'upstream') return openLedger(kind, source, dir, effect);
  const { openFaultHost } = await import('./http-faults.mjs');
  return openFaultHost(dir, effect);
}

async function lostReply() {
  const ledger = await faultLedger(text => { record(text); throw new Error('fixture: carrier reply lost'); });
  const outcome = stateOf(await ledger.send(key));
  const query = stateOf(await ledger.get(key));
  const retry = stateOf(await ledger.send(key));
  let conflict;
  try { await ledger.send(key, 'A different fixture payload'); }
  catch (err) { conflict = err.code ?? err.message; }
  assert.equal(outcome, 'unknown');
  assert.equal(query, 'unknown');
  assert.equal(retry, 'unknown');
  assert.equal(conflict, kind === 'upstream' ? 'OPERATION_ID_CONFLICT' : 'key_conflict');
  assert.equal(effects(), 1);
  await ledger.close();
  return { first: outcome, lookup: query, sameKeyRetry: retry, changedPayloadError: conflict, effects: effects() };
}

async function inFlight() {
  let entered, finish;
  const atEffect = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { finish = resolve; });
  const ledger = await faultLedger(async text => { record(text); entered(); await gate; });
  const first = ledger.send(key);
  await atEffect;
  const inProgress = stateOf(await ledger.get(key));
  let duplicateBeforeRelease = 'waiting';
  const duplicate = ledger.send(key).then(r => { duplicateBeforeRelease = stateOf(r); return r; });
  if (kind === 'harbour') await duplicate; // Production endpoint immediately returns 202 for a duplicate pending key.
  else await new Promise(resolve => setImmediate(resolve)); // Upstream joins the first dispatch's pending promise.
  const beforeRelease = duplicateBeforeRelease;
  finish();
  const completed = stateOf(await first);
  const second = stateOf(await duplicate);
  const finalLookup = stateOf(await ledger.get(key));
  assert.equal(inProgress, 'pending');
  assert.equal(beforeRelease, kind === 'upstream' ? 'waiting' : 'pending');
  assert.equal(completed, accepted);
  assert.equal(second, kind === 'upstream' ? accepted : 'pending');
  assert.equal(finalLookup, accepted);
  assert.equal(effects(), 1);
  await ledger.close();
  return { lookupDuringDispatch: inProgress, duplicateBeforeRelease: beforeRelease, first: completed,
    duplicateReturned: second, finalLookup, effects: effects() };
}

async function capacity() {
  let calls = 0;
  const ledger = await faultLedger(text => { assert.equal(text, fixtureText); calls++; });
  for (let i = 0; i < 512; i++) assert.equal(stateOf(await ledger.send(makeKey(i))), accepted);
  assert.equal(calls, 512);
  let next;
  try { next = stateOf(await ledger.send(makeKey(512))); }
  catch (error) { next = error.code ?? error.message; }
  const read513 = stateOf(await ledger.get(makeKey(512)));
  const retryFirst = stateOf(await ledger.send(makeKey(0)));
  assert.equal(next, kind === 'upstream' ? 'OPERATION_RECEIPT_LIMIT' : 'done');
  assert.equal(read513, kind === 'upstream' ? 'not_found' : 'done');
  assert.equal(retryFirst, accepted);
  assert.equal(calls, kind === 'upstream' ? 512 : 513);
  await ledger.close();
  return { successfulFirst512: 512, operation513: next, lookup513: read513, retryOfFirstKey: retryFirst, effects: calls };
}

async function restart() {
  const ledger = await faultLedger(text => {
    record(text);
    if (mode === 'kill-gap') process.kill(process.pid, 'SIGKILL');
  });
  if (mode === 'kill-gap' || mode === 'kill-done') {
    assert.equal(stateOf(await ledger.send(key)), accepted);
    assert.equal(stateOf(await ledger.get(key)), accepted);
    if (mode === 'kill-done') process.kill(process.pid, 'SIGKILL');
    throw new Error('Expected SIGKILL');
  }
  assert.ok(mode === 'recover-gap' || mode === 'recover-done');
  assert.equal(effects(), 1);
  const observed = stateOf(await ledger.get(key));
  const expected = kind === 'upstream' ? 'not_found' : mode === 'recover-gap' ? 'unknown' : 'done';
  assert.equal(observed, expected);
  const beforeRetry = effects();
  // An intentional forced retry in a disposable fixture, distinct from lookup.
  const retried = stateOf(await ledger.send(key));
  assert.equal(retried, kind === 'upstream' ? 'accepted' : expected);
  assert.equal(effects(), kind === 'upstream' ? 2 : 1);
  await ledger.close();
  return { firstProcessExit: 'SIGKILL', lookupAfterRestart: observed, effectsBeforeForcedRetry: beforeRetry,
    forcedSameKeyRetry: retried, effectsAfterForcedRetry: effects() };
}

let result;
switch (mode) {
  case 'perf': result = await performanceTrial(); break;
  case 'http': { const { httpTrial } = await import('./http-trial.mjs'); result = await httpTrial(dir); break; }
  case 'lost': result = await lostReply(); break;
  case 'concurrent': result = await inFlight(); break;
  case 'capacity': result = await capacity(); break;
  default: result = await restart();
}
process.stdout.write(JSON.stringify(result) + '\n');
