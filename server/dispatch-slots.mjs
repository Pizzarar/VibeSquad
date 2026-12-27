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
// idea-2728 / Solid859 M2: a pending lease whose runner outcome is uncertain (the create request went out, no id came back)
// stays COUNTED for this short grace, so a late agent.created bind (the runner created the agent after the spawn call gave
// up) takes it over and no replacement can take its slot or its unknown-quota canary meanwhile. A confirmed non-creation
// (tombstone: false) frees the slot at once.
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
    // Uncertain (released) leases still count until bound or expired (Solid859 M2).
    if (!known && data.leases.some(l => l.unknown && l.role === role && l.pool === pool)) return { blocked: "canary-in-flight" };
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
    // tombstone=false: confirmed non-creation (a tools-off guest call, a refusal before the runner request): drop it outright.
    // Otherwise the outcome is uncertain: keep it counted, bounded to the short grace, until a late bind or expiry.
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
        // idea-2728: the agent exists after all: the (still counted) lease gets its full TTL back. It never adds a lease, so a
        // late bind cannot push the pool over its limit or start a second canary.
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
