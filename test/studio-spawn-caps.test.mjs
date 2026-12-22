import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWork } from "../server/studio-scheduler.mjs";
import { allocateSlots, checkStudioSpawnGate, recordWorkSpend, setStudioCaps } from "../server/studio-allocator.mjs";
import { assertStudioSpawn, roleSpawnConfig, roleSpawnProfile, ROUTE_OVERRIDE_LABEL } from "../server/spawn-route.mjs";
import { GROK_SUB_POOL, OPENCODE_GO_POOL } from "../server/provider-registry.mjs";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import { routingFixture } from "./fixtures/inspect-spawn.mjs";

const home = () => ({ homeDir: mkdtempSync(join(tmpdir(), "studio-cap-")), appendLog() {} });
const project = "test", lane = "build";
const pin = { provider: "claude", model: "claude-opus-5-5" };
const refused = code => ({ code, spawnRefused: true });
const request = opts => ({ ...opts, team: project, lane, role: "worker" });

test("a stopped work or promise still refuses retry with SPEND_CAP before any provider walk", async () => {
  for (const promise of [false, true]) {
    const opts = home();
    const spendingLimit = { maxTokens: 2 };
    opts.authorizePromiseFn = () => ({ authorized: true, revision: 1, kind: "deliver", spendingLimit });
    const { workId } = await createWork({ project, lane, kind: "deliver",
      ...(promise ? { promiseRef: "proposal:one" } : { spendingLimit }) }, opts);
    await allocateSlots(opts);
    const req = { ...request(opts), workId, caps: ["claude"], override: pin };
    assert.equal(assertStudioSpawn(req), workId);
    assert.equal(roleSpawnProfile("Implement", req).override.hopped, true);
    await recordWorkSpend(workId, { tokens: 2 }, opts);
    assert.throws(() => roleSpawnProfile("Implement", req), refused("SPEND_CAP"));
    assert.throws(() => roleSpawnConfig("Review", req), refused("SPEND_CAP"));
  }
});

test("a coordinator label cannot exempt a worker profile from an exhausted project", async () => {
  const opts = home();
  await setStudioCaps({ project, spendCapUsd: 0 }, opts);
  const req = { ...opts, callerTeam: project, lane, role: "utility" };
  assert.throws(() => assertStudioSpawn({ ...req, profile: "Implement" }), refused("SPEND_CAP"));
  assert.equal(checkStudioSpawnGate(req).allowed, true);
});

test("lead handoffs and restart wakes carry the work ID without inheriting worker caps", async () => {
  const opts = home();
  const spendingLimit = { maxTier: "mid", maxTokens: 2 };
  const { workId } = await createWork({ project, lane, kind: "deliver", spendingLimit }, opts);
  await allocateSlots(opts);
  const lead = { ...request(opts), workId, role: "lead", profile: "Lead", tier: "top", ...pin };
  for (const code of ["TIER_CAP", "SPEND_CAP"]) {
    if (code === "SPEND_CAP") await recordWorkSpend(workId, { tokens: 2 }, opts);
    assert.throws(() => assertStudioSpawn({ ...lead, profile: "Implement" }), refused(code));
    assert.equal(checkStudioSpawnGate(lead).allowed, true, code);
    assert.equal(checkStudioSpawnGate({ ...lead, role: "brainstorm", profile: "Brainstorm" }).allowed, true, code);
  }
});

test("only a top ceiling admits registered models with no tier listing", async () => {
  const opts = home();
  const req = { ...request(opts), model: "claude-fable-5-2" };
  await createWork({ project, lane, kind: "deliver" }, opts);
  await setStudioCaps({ spendingLimit: { maxTier: "top" } }, opts);
  assert.equal(checkStudioSpawnGate(req).allowed, true);
  assert.throws(() => assertStudioSpawn({ ...req, model: "unknown" }), refused("TIER_CAP"));
  await setStudioCaps({ spendingLimit: { maxTier: "mid" } }, opts);
  assert.throws(() => assertStudioSpawn(req), refused("TIER_CAP"));
});

test("strictest tier wins before failover, and the actual model must also fit", async () => {
  const opts = home();
  await setStudioCaps({ spendingLimit: { maxTier: "top" }, projectSpendingLimit: { maxTier: "mid" } }, opts);
  await setStudioCaps({ project, spendingLimit: { maxTier: "top" } }, opts);
  const { workId } = await createWork({ project, lane, kind: "deliver", spendingLimit: { maxTier: "mid" } }, opts);
  const req = { ...request(opts), workId };
  const capped = { ...req, caps: ["claude"], override: pin };
  assert.equal(roleSpawnProfile("Implement", { caps: capped.caps, override: pin }).override.hopped, true);
  assert.throws(() => roleSpawnProfile("Implement", capped), refused("TIER_CAP"));
  assert.throws(() => roleSpawnConfig("Review", { ...req, stakes: "tierA-security" }), refused("TIER_CAP"));
  assert.throws(() => assertStudioSpawn({ ...req, tier: "mid", model: pin.model }), refused("TIER_CAP"));
  assert.throws(() => assertStudioSpawn({ ...req, tier: "mid", model: "unknown" }), refused("TIER_CAP"));
  assert.equal(roleSpawnProfile("Implement", { ...req, override: { provider: "claude" } }).profile.model, "claude-sonnet-5-5");
  await setStudioCaps({ project, spendingLimit: { maxTier: "cheap" } }, opts);
  assert.throws(() => roleSpawnProfile("Implement", req), refused("TIER_CAP"));
  assert.equal(checkStudioSpawnGate({ ...req, tier: "cheap" }).allowed, true);
  await assert.rejects(setStudioCaps({ spendingLimit: { maxTier: "premium" } }, opts), /invalid spendingLimit/);
});

test("unresolved writers exclude their possible families while independent review still routes", () => {
  const opts = { ...request(home()), writerFamilies: ["codex"], writersUnresolved: true };
  for (const stakes of ["normal", "tierA-invariant"]) {
    const { spawnCfg } = roleSpawnConfig("Review", { ...opts, stakes });
    assert.equal(spawnCfg.provider, "antigravity-cli");
    assert.equal(spawnCfg.model, "gemini-4-neon");
  }
});

// idea-3379 (owner ny-4313066e): only tierA-security keeps the independent-family wait; tierA-invariant is judged like
// normal stakes and may take the binding same-family line once every other family caps.
test("waiting reviews never build a spawn config, and tierA-security stays independent when all other families cap", () => {
  const opts = { ...request(home()), writerFamilies: ["claude"], override: { provider: "claude" } };
  const line = { models: ["sonnet", "haiku"], records: [["sonnet", "haiku"]], modelsKnown: true };
  const caps = ["antigravity-cli", OPENCODE_GO_POOL, "codex", GROK_SUB_POOL];
  assert.throws(() => roleSpawnConfig("Review", opts), refused("REVIEW_WAITS_WRITER_FAMILY"));
  const blocked = { ...opts, stakes: "tierA-security", override: pin, claudeCross: line, caps };
  const result = roleSpawnProfile("Review", blocked);
  assert.equal(result.reviewWaits.kind, "pinned");
  assert.equal(result.profile, null);
  assert.throws(() => roleSpawnConfig("Review", blocked), refused("REVIEW_WAITS_WRITER_FAMILY"));
  for (const stakes of ["tierA-security", "tierA-invariant"]) {
    // Unresolved writers never get a same-family review, at any stakes.
    assert.throws(() => roleSpawnConfig("Review", { writersUnresolved: true, override: pin, stakes }),
      refused("REVIEW_WAITS_WRITER_FAMILY"), stakes);
  }
  const invariant = roleSpawnProfile("Review", { ...blocked, stakes: "tierA-invariant" });
  assert.equal(invariant.reviewWaits, undefined);
  assert.equal(invariant.route.provider, "claude");
  // Writers used sonnet + haiku, so the review takes the free opus line (mode=cross), never a writer's line.
  assert.deepEqual([invariant.route.crossLine.mode, invariant.profile.model], ["cross", "claude-opus-5-5"]);
  const lower = { ...opts, claudeCross: line, caps };
  assert.equal(roleSpawnProfile("Review", lower).route.crossLine.mode, "self");
  assert.ok(roleSpawnProfile("Review", { ...lower, writersUnresolved: true }).reviewWaits);
  assert.equal(roleSpawnProfile("Review", { ...lower, caps: [] }).profile, null);
});

test("scheduler grants cannot approve protected operations, even with an owner label", () => {
  const opts = { ...request(home()), callerRole: "owner", approved: true };
  for (const action of ["hold", "unhold", "release", "master-merge", "delete", "merge"]) {
    assert.throws(() => roleSpawnConfig("Implement", { ...opts, action, targetBranch: "refs/heads/master" }),
      refused("AUTHORITY_REQUIRED"));
    assert.throws(() => assertStudioSpawn({ ...opts, kind: action }), refused("AUTHORITY_REQUIRED"));
  }
  for (const targetBranch of ["upstream/master", "remotes/origin/master", "refs/heads/master", "refs/heads/main", "upstream/main"]) {
    assert.throws(() => assertStudioSpawn({ ...opts, action: "merge", targetBranch }), refused("AUTHORITY_REQUIRED"));
  }
  assert.equal(checkStudioSpawnGate({ ...opts, action: "merge", targetBranch: "feature" }).allowed, true);
});

test("the final runner hook checks the resolved model and tier", async t => {
  const homeDir = process.env.VIBESQUAD_HOME;
  const before = new Map();
  const stop = createPlugin({ startWatcher: false, cappedProviders: { claude: { capped: true } } })({
    before: (name, fn) => { before.set(name, fn); return () => {}; },
    on: () => () => {},
  });
  t.after(stop);
  await setStudioCaps({ spendingLimit: { maxTier: "mid" } }, { homeDir, appendLog() {} });
  await createWork({ project, lane, kind: "deliver" }, { homeDir, appendLog() {} });
  const spawn = routingFixture(before.get("agent.create"));
  const labels = { team: project, lane, role: "worker", profile: "Implement" };
  await assert.rejects(spawn({ request: { config: { cwd: homeDir, ...pin }, labels } }), refused("TIER_CAP"));
  await assert.rejects(spawn({ request: {
    config: { cwd: homeDir, provider: "claude" }, labels: { ...labels, stakes: "tierA-invariant" },
  } }), refused("TIER_CAP"));
  await assert.rejects(spawn({ request: {
    config: { cwd: homeDir, ...pin },
    labels: { ...labels,
      [ROUTE_OVERRIDE_LABEL]: "provider=claude model=" + pin.model },
  } }), refused("TIER_CAP"));
});
