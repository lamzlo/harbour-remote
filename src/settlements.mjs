// If the device fills AFTER a durable claim, the native action may already
// have run. Retain only its small outcome, stop admitting new writes, and retry
// the journal write on later reads/submissions. Never retry the native action.
export class Settlements {
  constructor(store) { this.store = store; this.pending = new Map(); this.nextAttempt = 0; }
  persist({ device, key, state, result }) {
    if (state === 'done') this.store.finish(device, key, result);
    else if (state === 'rejected') this.store.reject(device, key, result.code);
    else this.store.unknown(device, key);
  }
  save(outcome) {
    try { this.persist(outcome); return true; }
    catch {
      this.pending.set(`${outcome.device}:${outcome.key}`, outcome);
      this.nextAttempt = performance.now() + 250;
      return false;
    }
  }
  repair(force = false) {
    if (!this.pending.size) return true;
    if (!force && performance.now() < this.nextAttempt) return false;
    for (const [id, outcome] of this.pending) {
      try { this.persist(outcome); this.pending.delete(id); }
      catch { this.nextAttempt = performance.now() + 1000; return false; }
    }
    return true;
  }
}
