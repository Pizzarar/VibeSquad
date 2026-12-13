import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { updateJsonFile } from "./file-lock.mjs";
import { spillRefusal } from "./headroom-spill.mjs";

function validateLedger(doc) {
  if (!Array.isArray(doc?.leases) || !Array.isArray(doc?.stopped) || !Array.isArray(doc?.notices)) {
    throw new Error("Invalid dispatch ledger: expected leases, stopped, and notices arrays");
  }
  return doc;
}

// Runner creation can be in a CLI process and completion in the server. Read
// once for ranking and recheck under the shared file lock at admission.
export function createDispatchSlots({ file, ttlMs = 30 * 60_000, clock = Date.now } = {}) {
  const empty = () => ({ leases: [], stopped: [], notices: [] });
  let data = empty();
  function prune() {
    const now = clock();
    data.leases = data.leases.filter(l => l.until > now);
  }
  function refresh() {
    if (file) {
      try { data = validateLedger(JSON.parse(readFileSync(file, "utf8"))); }
      catch (err) {
        if (err.code !== "ENOENT") throw spillRefusal("dispatch", { ledger: err.message });
        data = empty();
      }
    }
    prune();
  }
  async function change(fn) {
    function mutate(doc) {
      data = validateLedger(doc);
      prune();
      fn();
    }
    if (!file) return mutate(data);
    try { await updateJsonFile(file, mutate, { fallback: empty() }); }
    catch (err) {
      if (err.spawnRefused) throw err;
      throw spillRefusal("dispatch", { ledger: err.message });
    }
  }
  function state(pool, role, known) {
    prune();
    if (!known && data.stopped.includes(pool)) return { blocked: "canary-failed" };
    if (!known && data.leases.some(l => l.unknown && l.role === role)) return { blocked: "canary-in-flight" };
    return { count: data.leases.filter(l => l.pool === pool).length };
  }
  return {
    refresh, state,
    async noticeOnce(key, notify) {
      await change(() => {
        if (data.notices.includes(key)) return;
        notify();
        data.notices.push(key);
      });
    },
    async reserve(pool, role, quota, id, key, noticeKey) {
      const unknown = !Number.isFinite(quota.usedPct);
      const lease = { token: randomUUID(), pool, role, unknown, until: clock() + ttlMs, id, key };
      await change(() => {
        const { count, blocked } = state(pool, role, !unknown);
        const reason = quota.reason || (quota.overQuota && "capped") || blocked || (!unknown && quota.usedPct + count >= quota.hard && "reserved");
        if (reason) throw spillRefusal(role, { [pool]: reason });
        if (!unknown) data.stopped = data.stopped.filter(p => p !== pool);
        data.notices = data.notices.filter(k => k !== noticeKey);
        data.leases.push(lease);
      });
      return lease;
    },
    release(token) {
      return change(() => { data.leases = data.leases.filter(l => l.token !== token); });
    },
    bind(token, id) {
      return change(() => {
        const lease = data.leases.find(l => l.token === token);
        if (lease) lease.id = id;
      });
    },
    async bindPending(id, key, pool) {
      refresh();
      if (!data.leases.some(l => !l.id && l.key === key && l.pool === pool)) return;
      await change(() => {
        if (data.leases.some(l => l.id === id)) return;
        const lease = data.leases.find(l => !l.id && l.key === key && l.pool === pool);
        if (lease) lease.id = id;
      });
    },
    async finish(id, failed = false) {
      refresh();
      if (!id || !data.leases.some(l => l.id === id)) return;
      await change(() => {
        const lease = data.leases.find(l => l.id === id);
        if (failed && lease?.unknown && !data.stopped.includes(lease.pool)) data.stopped.push(lease.pool);
        data.leases = data.leases.filter(l => l.id !== id);
      });
    },
  };
}
