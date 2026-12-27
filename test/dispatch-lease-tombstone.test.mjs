import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createDispatchSlots, RELEASED_LEASE_GRACE_MS } from "../server/dispatch-slots.mjs";

test("dispatch slots: an uncertain release stays counted for the grace window and a late bind takes it over (idea-2728, Solid859 M2)", async () => {
  let now = 1_000;
  const slots = createDispatchSlots({ clock: () => now, ttlMs: 60 * 60_000 });
  const lease = await slots.reserve("pool-a", "review", { usedPct: 10, hard: 95 });
  assert.equal(slots.state("pool-a", "review", true).count, 1);
  await slots.releasePending(lease.token);
  assert.equal(slots.state("pool-a", "review", true).count, 1, "uncertain lease still counts");
  await slots.bind(lease.token, "rn-late");
  assert.equal(slots.state("pool-a", "review", true).count, 1, "late bind takes over the same lease, never adds one");
  await slots.releasePending(lease.token); // bound leases are never released by a stale pending release
  assert.equal(slots.state("pool-a", "review", true).count, 1);
  await slots.finish("rn-late");
  assert.equal(slots.state("pool-a", "review", true).count, 0);
  // The uncertain lease expires after the grace window; a bind after that finds nothing.
  const gone = await slots.reserve("pool-a", "review", { usedPct: 10, hard: 95 });
  await slots.releasePending(gone.token);
  now += RELEASED_LEASE_GRACE_MS + 1;
  assert.equal(slots.state("pool-a", "review", true).count, 0, "freed once the grace window ends");
  await slots.bind(gone.token, "rn-too-late");
  assert.equal(slots.state("pool-a", "review", true).count, 0);
});

test("Solid859 M2: an uncertain final slot is not handed to a replacement, so a late bind never exceeds the limit", async () => {
  let now = 1_000;
  const slots = createDispatchSlots({ clock: () => now, ttlMs: 60 * 60_000 });
  const quota = { usedPct: 93, hard: 95 }; // room for two leases
  await slots.reserve("pool-f", "review", quota);
  const last = await slots.reserve("pool-f", "review", quota);
  await assert.rejects(slots.reserve("pool-f", "review", quota), e => e.spawnRefused, "full");
  await slots.releasePending(last.token);
  await assert.rejects(slots.reserve("pool-f", "review", quota), e => e.spawnRefused, "uncertain final slot stays taken");
  await slots.bind(last.token, "rn-late-final");
  assert.equal(slots.state("pool-f", "review", true).count, 2, "late revival stays at the limit");
  // A confirmed non-creation frees the slot at once.
  await slots.finish("rn-late-final");
  const next = await slots.reserve("pool-f", "review", quota);
  await slots.releasePending(next.token, { tombstone: false });
  await slots.reserve("pool-f", "review", quota);
  assert.equal(slots.state("pool-f", "review", true).count, 2);
});

test("Solid859 M2: an uncertain unknown-quota canary blocks a second canary until it binds or expires", async () => {
  let now = 1_000;
  const slots = createDispatchSlots({ clock: () => now, ttlMs: 60 * 60_000 });
  const canary = await slots.reserve("pool-b", "review", {});
  await slots.releasePending(canary.token);
  assert.equal(slots.state("pool-b", "review", false).blocked, "canary-in-flight");
  await assert.rejects(slots.reserve("pool-b", "review", {}), e => e.spawnRefused, "no second canary");
  await slots.bind(canary.token, "rn-late-canary");
  assert.equal(slots.state("pool-b", "review", false).blocked, "canary-in-flight", "the revived canary is the only one");
  await slots.finish("rn-late-canary");
  // Expiry of an unbound uncertain canary frees the pool for the next canary.
  const again = await slots.reserve("pool-b", "review", {});
  await slots.releasePending(again.token);
  now += RELEASED_LEASE_GRACE_MS + 1;
  assert.equal(slots.state("pool-b", "review", false).blocked, undefined);
  // A confirmed non-creation frees the canary at once.
  const guest = await slots.reserve("pool-b", "review", {});
  await slots.releasePending(guest.token, { tombstone: false });
  assert.equal(slots.state("pool-b", "review", false).blocked, undefined);
});

test("dispatch slots: a guest-call release (tombstone: false) drops the lease outright", async () => {
  const slots = createDispatchSlots({ clock: () => 1_000 });
  const lease = await slots.reserve("pool-g", "review", { usedPct: 10, hard: 95 });
  await slots.releasePending(lease.token, { tombstone: false });
  await slots.bind(lease.token, "rn-never");
  assert.equal(slots.state("pool-g", "review", true).count, 0, "no revive: the lease is gone");
});
