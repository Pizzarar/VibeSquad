import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { updateJsonFile } from "./file-lock.mjs";
import { spillRefusal } from "./headroom-spill.mjs";

function validateLedger(doc) {
  if (!Array.isArray(doc?.leases) || !Array.isArray(doc?.stopped) || !Array.isArray(doc?.notices)) {
    throw new Error("Invalid dispatch ledger: expected leases, stopped, and notices arrays");
  }
  for (const lease of doc.leases) {
    if (!lease || typeof lease.token !== "string" || !lease.token
      || typeof lease.pool !== "string" || !lease.pool || typeof lease.role !== "string" || !lease.role
      || typeof lease.unknown !== "boolean" || !Number.isFinite(lease.until)
      || (lease.id != null && typeof lease.id !== "string")
      || (lease.released != null && typeof lease.released !== "boolean")) {
      throw new Error("Invalid dispatch ledger: malformed lease");
    }
  }
  if (![...doc.stopped, ...doc.notices].every(value => typeof value === "string" && value)) {
    throw new Error("Invalid dispatch ledger: malformed stopped pool or notice");
  }
  return doc;
}

// Runner creation can be in a CLI process and completion in the server. Read
// once for ranking and recheck under the shared file lock at admission.
// idea-2728: a released pending lease stays as an uncounted tombstone this long, so a late agent.created bind (the runner
// created the agent after the spawn call already gave up) revives it instead of leaving that agent running uncounted.
export const RELEASED_LEASE_GRACE_MS = 5 * 60_000;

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
    const live = data.leases.filter(l => !l.released);
    if (!known && live.some(l => l.unknown && l.role === role && l.pool === pool)) return { blocked: "canary-in-flight" };
    return { count: live.filter(l => l.pool === pool).length };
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
    async reserve(pool, role, quota, id, noticeKey) {
      const unknown = !Number.isFinite(quota.usedPct);
      const lease = { token: randomUUID(), pool, role, unknown, until: clock() + ttlMs, id };
      await change(() => {
        const { count, blocked } = state(pool, role, !unknown);
        const noHeadroom = !unknown && (!Number.isFinite(quota.hard) || quota.usedPct + count >= quota.hard);
        const reason = quota.reason || (quota.overQuota && "capped") || blocked || (noHeadroom && "reserved");
        if (reason) throw spillRefusal(role, { [pool]: reason });
        if (!unknown) data.stopped = data.stopped.filter(p => p !== pool);
        data.notices = data.notices.filter(k => k !== noticeKey);
        data.leases.push(lease);
      });
      return lease;
    },
    // tombstone=false: the lease can never back a runner agent (a tools-off guest call), so drop it outright.
    releasePending(token, { tombstone = true } = {}) {
      return change(() => {
        const lease = data.leases.find(l => l.token === token && !l.id);
        if (!lease) return;
        if (!tombstone) {
          data.leases = data.leases.filter(l => l !== lease);
          return;
        }
        lease.released = true;
        lease.until = Math.min(lease.until, clock() + RELEASED_LEASE_GRACE_MS);
      });
    },
    bind(token, id) {
      return change(() => {
        const lease = data.leases.find(l => l.token === token);
        if (!lease || lease.id) return;
        lease.id = id;
        // idea-2728: the agent exists after all: the lease counts again for its full TTL.
        if (lease.released) {
          delete lease.released;
          lease.until = clock() + ttlMs;
        }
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
