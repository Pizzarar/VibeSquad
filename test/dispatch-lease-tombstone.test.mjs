import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createDispatchSlots, RELEASED_LEASE_GRACE_MS } from "../server/dispatch-slots.mjs";

test("dispatch slots: a released pending lease is an uncounted tombstone that a late bind revives (idea-2728)", async () => {
  let now = 1_000;
  const slots = createDispatchSlots({ clock: () => now, ttlMs: 60 * 60_000 });
  const lease = await slots.reserve("pool-a", "review", { usedPct: 10, hard: 95 });
  assert.equal(slots.state("pool-a", "review", true).count, 1);
  await slots.releasePending(lease.token);
  assert.equal(slots.state("pool-a", "review", true).count, 0, "released lease no longer counts");
  // An unknown-quota canary that was released does not block the next canary either.
  const canary = await slots.reserve("pool-b", "review", {});
  await slots.releasePending(canary.token);
  assert.equal(slots.state("pool-b", "review", false).blocked, undefined);
  await slots.bind(lease.token, "rn-late");
  assert.equal(slots.state("pool-a", "review", true).count, 1, "late bind revives it");
  await slots.releasePending(lease.token); // bound leases are never released by a stale pending release
  assert.equal(slots.state("pool-a", "review", true).count, 1);
  await slots.finish("rn-late");
  assert.equal(slots.state("pool-a", "review", true).count, 0);
  // A tombstone expires after the grace window; a bind after that finds nothing.
  const gone = await slots.reserve("pool-a", "review", { usedPct: 10, hard: 95 });
  await slots.releasePending(gone.token);
  now += RELEASED_LEASE_GRACE_MS + 1;
  await slots.bind(gone.token, "rn-too-late");
  assert.equal(slots.state("pool-a", "review", true).count, 0);
});

test("dispatch slots: a guest-call release (tombstone: false) drops the lease outright", async () => {
  const slots = createDispatchSlots({ clock: () => 1_000 });
  const lease = await slots.reserve("pool-g", "review", { usedPct: 10, hard: 95 });
  await slots.releasePending(lease.token, { tombstone: false });
  await slots.bind(lease.token, "rn-never");
  assert.equal(slots.state("pool-g", "review", true).count, 0, "no revive: the lease is gone");
});
