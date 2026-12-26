// @solid w22-routing-pins: regression & negative tests for ideas 2980, 2981, 3624, 3625, 3216, 3435, 3451, 2920, 2937, 2634.
import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ROLE_TABLE, resolveRoute } from "../server/role-route.mjs";
import { ROUTE_OVERRIDE_LABEL, quotaSnapshot, roleNameHit, roleSpawnConfig, roleSpawnProfile } from "../server/spawn-route.mjs";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import { createDispatchSlots } from "../server/dispatch-slots.mjs";
import { CLAUDE_CROSS_LABEL, crossLineBlocker, formatReviewWaits, splitReviewWaits } from "../server/review-writer.mjs";
import { eligibleReviewersForWriter, writerReviewAdmission } from "../server/review-eligibility.mjs";
import { resolveLeadProfile } from "../server/lead-handoff.mjs";
import { DEFAULT_PACK_PROFILES } from "../server/profiles.mjs";
import { inspectSpawn, routingFixture } from "./fixtures/inspect-spawn.mjs";

const now = Date.now();
const exhausted = (id) => ({ id, usedPct: 100, status: "exhausted" });
const open = (id) => ({ id, usedPct: 10, status: "ok", checkedAt: now });
const REVIEW_PEERS = ROLE_TABLE.review.providers.filter((p) => p !== "claude");
const UX_PEERS = ROLE_TABLE["ux-review"].providers.filter((p) => p !== "claude");

function makeTmpProfiles(t, obj) {
  const base = process.env.VS_TEST_TMPDIR || process.env.TMPDIR;
  assert.ok(base, "hermetic test tmpdir must be set");
  const dir = fs.mkdtempSync(path.join(base, "w22-routing-pins-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "profiles.json");
  fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

// ---------------------------------------------------------------------------
// Group A: Pins on capitalized legacy Lead / Brainstorm aliases (idea-2980, 2981)
// ---------------------------------------------------------------------------
test("A (idea-2980, idea-2981): explicit provider/model on Lead and Brainstorm hits role route and preserves pin", () => {
  // Bare Lead / Brainstorm without override stay legacy aliases (back-compat).
  assert.equal(roleNameHit("Lead"), null);
  assert.equal(roleNameHit("Brainstorm"), null);
  assert.equal(roleSpawnConfig("Lead", { profiles: DEFAULT_PACK_PROFILES }), null);

  // Explicit pin on capitalized Lead reaches resolveRoute and wins.
  const leadOpus = roleSpawnProfile("Lead", { override: { provider: "claude", model: "claude-opus-5-5" } });
  assert.ok(leadOpus?.profile, "Lead with explicit opus pin must resolve");
  assert.equal(leadOpus.profile.roleKey, "lead");
  assert.equal(leadOpus.profile.provider, "claude");
  assert.equal(leadOpus.profile.model, "claude-opus-5-5");
  assert.equal(leadOpus.route.reason, "explicit");

  // roleSpawnConfig (used by MCP spawn_worker) also returns roleKey so vs.route-override is stamped.
  const leadCfg = roleSpawnConfig("Lead", {
    profiles: DEFAULT_PACK_PROFILES,
    override: { provider: "claude", model: "claude-opus-5-5" },
  });
  assert.ok(leadCfg, "roleSpawnConfig must handle explicit pin on Lead");
  assert.equal(leadCfg.profile.roleKey, "lead");
  assert.equal(leadCfg.spawnCfg.provider, "claude");
  assert.equal(leadCfg.spawnCfg.model, "claude-opus-5-5");

  // Cross-provider explicit pin on Lead (codex) and Brainstorm (claude opus) wins.
  const leadCodex = roleSpawnProfile("Lead", { override: { provider: "codex", model: "gpt-5.4" } });
  assert.equal(leadCodex.profile.provider, "codex");
  assert.equal(leadCodex.profile.model, "gpt-5.4");

  const brainOpus = roleSpawnProfile("Brainstorm", { override: { provider: "claude", model: "claude-opus-5-5" } });
  assert.equal(brainOpus.profile.roleKey, "brainstorm");
  assert.equal(brainOpus.profile.provider, "claude");
  assert.equal(brainOpus.profile.model, "claude-opus-5-5");

  // Named legacy profiles (not bare coordinator aliases) still do not hit roleNameHit.
  assert.equal(roleNameHit("Lead - Claude", ROLE_TABLE, { override: { provider: "codex" } }), null);
});

test("A (idea-2980, idea-2981): explicit pin on disabled/off provider or model for Lead is refused loudly", (t) => {
  const profilesPath = makeTmpProfiles(t, {
    providers: { modes: { claude: "off" } },
  });
  const refused = roleSpawnProfile("Lead", {
    profilesPath,
    override: { provider: "claude", model: "claude-opus-5-5" },
  });
  assert.equal(refused.profile, null);
  assert.equal(refused.refusal?.code, "PROVIDER_DISABLED");
  assert.throws(
    () => roleSpawnConfig("Lead", { profiles: DEFAULT_PACK_PROFILES, profilesPath, override: { provider: "claude", model: "claude-opus-5-5" } }),
    /is off/,
  );

  // Direct resolveRoute also preserves explicit pin or refuses disabled model.
  const direct = resolveRoute({ role: "Lead", explicit: { provider: "claude", model: "claude-opus-5-5" } });
  assert.equal(direct.provider, "claude");
  assert.equal(direct.model, "claude-opus-5-5");
  assert.equal(direct.reason, "explicit");
});

// ---------------------------------------------------------------------------
// Group B: Same-family review fallback (idea-3216, 3624, 3625, 3435) + negative tests
// ---------------------------------------------------------------------------
test("B (idea-3216): lease-reserved independent family allows same-family fallback below tierA-security, but preserves all hard gates", () => {
  const claudeCross = { models: ["sonnet"], records: [["sonnet"]], modelsKnown: true };
  const leasedCodex = { state: (pool) => (pool === "codex" ? { count: 99 } : { count: 0 }) };
  const freeSlots = { state: () => ({ count: 0 }) };
  const usage = [open("codex"), ...REVIEW_PEERS.filter((p) => p !== "codex").map(exhausted), exhausted("agy-claude")];

  // Unpinned normal / mechanical / UX Review fall back to binding same-family when codex is lease-reserved.
  for (const [hint, stakes] of [["Review", "normal"], ["Review", "mechanical"], ["UX Review", "normal"]]) {
    const role = hint === "Review" ? "review" : "ux-review";
    const quota = quotaSnapshot(usage, [], { role, stakes, now, ignoreDiskCaps: true });
    const r = roleSpawnProfile(hint, {
      ...quota, usageList: usage, now, slots: leasedCodex, stakes, writerFamilies: ["claude"], claudeCross,
    });
    assert.equal(r.reviewWaits ?? null, null, `${hint} ${stakes}: ${JSON.stringify(r.reviewWaits)}`);
    assert.equal(r.route?.provider, "claude", `${hint} ${stakes}`);
    assert.equal(r.route?.crossLine?.family, "claude", `${hint} ${stakes}`);
  }

  // Negative 1: when codex has a free slot, codex reviews (no same-family fallback).
  const qFree = quotaSnapshot(usage, [], { role: "review", stakes: "normal", now, ignoreDiskCaps: true });
  const rFree = roleSpawnProfile("Review", {
    ...qFree, usageList: usage, now, slots: freeSlots, stakes: "normal", writerFamilies: ["claude"], claudeCross,
  });
  assert.equal(rFree.route?.provider, "codex");
  assert.equal(rFree.route?.crossLine, undefined);

  // Negative 2: tierA-invariant and tierA-security STILL wait when codex is only lease-reserved.
  for (const stakes of ["tierA-invariant", "tierA-security"]) {
    const qTierA = quotaSnapshot(usage, [], { role: "review", stakes, now, ignoreDiskCaps: true });
    const rTierA = roleSpawnProfile("Review", {
      ...qTierA, usageList: usage, now, slots: leasedCodex, stakes, action: "spawn", writerFamilies: ["claude"], claudeCross,
    });
    assert.equal(rTierA.profile, null, stakes);
    assert.ok(rTierA.reviewWaits, stakes);
    assert.ok(rTierA.reviewWaits.reservedOn?.includes("codex"), stakes);
  }

  // Negative 3: explicit pin into writer's family is STILL refused while codex is only lease-reserved (eligible family up).
  const rPin = roleSpawnProfile("Review", {
    ...qFree, usageList: usage, now, slots: leasedCodex, stakes: "normal",
    override: { provider: "claude", model: "claude-haiku-5-5" },
    writerFamilies: ["claude"], claudeCross,
  });
  assert.equal(rPin.profile, null);
  assert.equal(rPin.reviewWaits?.kind, "pinned");

  // Negative 4: unknown writer family STILL waits.
  const rUnknown = roleSpawnProfile("Review", {
    ...qFree, usageList: usage, now, slots: leasedCodex, stakes: "normal",
    writerFamilies: ["claude"], writersUnresolved: true, claudeCross,
  });
  assert.equal(rUnknown.profile, null);
  assert.ok(rUnknown.reviewWaits);

  // Negative 5: mixed writers at tierA-invariant STILL wait.
  const qInv = quotaSnapshot(usage, [], { role: "review", stakes: "tierA-invariant", now, ignoreDiskCaps: true });
  const rMixed = roleSpawnProfile("Review", {
    ...qInv, usageList: usage, now, slots: leasedCodex, stakes: "tierA-invariant",
    writerFamilies: ["claude", "codex"],
    crossLines: { claude: claudeCross, codex: { models: [], records: [], modelsKnown: false } },
  });
  assert.equal(rMixed.profile, null);
  assert.ok(rMixed.reviewWaits);

  // Negative 6: Tier A weakest-line pin (Haiku) is STILL refused.
  const rWeak = roleSpawnProfile("Review", {
    ...qInv, usageList: usage, now, stakes: "tierA-invariant",
    override: { provider: "claude", model: "claude-haiku-5-5" },
    writerFamilies: ["claude"], claudeCross,
  });
  assert.equal(rWeak.profile, null);
  assert.ok(rWeak.reviewWaits);
});

test("B (idea-3624, idea-3625, idea-3435): manual-only, off, and UX Review with known Claude Sonnet writer fall back to same-family", (t) => {
  const claudeCross = { models: ["sonnet"], records: [["sonnet"]], modelsKnown: true };
  const uRestCapped = [open("antigravity-cli"), ...REVIEW_PEERS.filter((p) => p !== "antigravity-cli").map(exhausted), exhausted("agy-claude")];

  // idea-3624: antigravity-cli manual-only, others capped -> same-family at normal, waits at tierA-security.
  const pManual = makeTmpProfiles(t, { providers: { modes: { "antigravity-cli": "manual-only" } } });
  const qManual = quotaSnapshot(uRestCapped, [], { role: "review", stakes: "normal", now, ignoreDiskCaps: true, profilesPath: pManual });
  const rManual = roleSpawnProfile("Review", { ...qManual, usageList: uRestCapped, now, stakes: "normal", writerFamilies: ["claude"], claudeCross, profilesPath: pManual });
  assert.equal(rManual.reviewWaits ?? null, null);
  assert.equal(rManual.route?.provider, "claude");
  assert.equal(rManual.route?.crossLine?.family, "claude");

  const rManualSec = roleSpawnProfile("Review", { ...qManual, usageList: uRestCapped, now, stakes: "tierA-security", action: "spawn", writerFamilies: ["claude"], claudeCross, profilesPath: pManual });
  assert.equal(rManualSec.profile, null);
  assert.ok(rManualSec.reviewWaits);

  // idea-3625: all independent peers off -> same-family at normal, waits at tierA-security.
  const pAllOff = makeTmpProfiles(t, { providers: { modes: Object.fromEntries(REVIEW_PEERS.map((p) => [p, "off"])) } });
  const uAllOpen = REVIEW_PEERS.map(open);
  const qAllOff = quotaSnapshot(uAllOpen, [], { role: "review", stakes: "normal", now, ignoreDiskCaps: true, profilesPath: pAllOff });
  const rAllOff = roleSpawnProfile("Review", { ...qAllOff, usageList: uAllOpen, now, stakes: "normal", writerFamilies: ["claude"], claudeCross, profilesPath: pAllOff });
  assert.equal(rAllOff.reviewWaits ?? null, null);
  assert.equal(rAllOff.route?.provider, "claude");
  assert.equal(rAllOff.route?.crossLine?.family, "claude");

  // idea-3435: UX Review with known Claude Sonnet writer, antigravity-cli + codex capped -> same-family.
  const uUx = [...UX_PEERS.map(exhausted), exhausted("agy-claude")];
  const qUx = quotaSnapshot(uUx, [], { role: "ux-review", stakes: "normal", now, ignoreDiskCaps: true });
  const rUx = roleSpawnProfile("UX Review", { ...qUx, usageList: uUx, now, stakes: "normal", writerFamilies: ["claude"], claudeCross });
  assert.equal(rUx.reviewWaits ?? null, null);
  assert.equal(rUx.route?.provider, "claude");
  assert.equal(rUx.route?.crossLine?.family, "claude");
});

// ---------------------------------------------------------------------------
// Group C: Mechanical review fallback (idea-3451) & already-fixed 2920/2937
// ---------------------------------------------------------------------------
test("C (idea-3451): stakes=mechanical Review reaches same-family fallback when remaining peers have no cheap rung and are capped at mid", () => {
  const crossLines = {
    claude: { models: ["haiku"], records: [["haiku"]], modelsKnown: true },
    gemini: { models: [], records: [], modelsKnown: false },
    codex: { models: [], records: [], modelsKnown: false },
    kimi: { models: [], records: [], modelsKnown: false },
  };
  const uAllCapped = [...REVIEW_PEERS.map(exhausted), exhausted("agy-claude")];
  const qMech = quotaSnapshot(uAllCapped, [], { role: "review", stakes: "mechanical", now, ignoreDiskCaps: true });
  const rMech = roleSpawnProfile("Review", {
    ...qMech, usageList: uAllCapped, now, stakes: "mechanical",
    writerFamilies: ["claude", "gemini", "codex", "kimi"], crossLines,
  });
  assert.equal(rMech.reviewWaits ?? null, null, `mechanical should fall back: ${JSON.stringify(rMech.reviewWaits)}`);
  assert.equal(rMech.route?.provider, "claude");
  assert.equal(rMech.route?.model, "claude-sonnet-5-5");
  assert.equal(rMech.route?.crossLine?.mode, "cross");

  // Negative: when grok-sub is UP at mid (no cheap rung), an explicit pin into writer's family at stakes=mechanical is STILL refused.
  const uGrokUp = [open("grok-sub"), ...REVIEW_PEERS.filter((p) => p !== "grok-sub").map(exhausted), exhausted("agy-claude")];
  const qGrokUp = quotaSnapshot(uGrokUp, [], { role: "review", stakes: "mechanical", now, ignoreDiskCaps: true });
  const rPinRefused = roleSpawnProfile("Review", {
    ...qGrokUp, usageList: uGrokUp, now, stakes: "mechanical",
    override: { provider: "claude", model: "claude-sonnet-5-5" },
    writerFamilies: ["claude"], claudeCross: crossLines.claude,
  });
  assert.equal(rPinRefused.profile, null);
  assert.equal(rPinRefused.reviewWaits?.kind, "pinned");
  assert.match(crossLineBlocker({ family: "claude", writers: ["claude"], caps: REVIEW_PEERS.filter((p) => p !== "grok-sub"), stakes: "mechanical", role: "review" }), /^uncapped:grok-sub/);
});

test("C (idea-2920, idea-2937): already fixed — mechanical Claude writer admitted and mechanical Review steps up to grok-sub", () => {
  const uGrokUp = [open("grok-sub"), ...REVIEW_PEERS.filter((p) => p !== "grok-sub").map(exhausted), exhausted("agy-claude")];
  const elig = eligibleReviewersForWriter("claude", { stakes: "mechanical", usageList: uGrokUp, now });
  assert.equal(elig.reason, "");
  assert.ok(elig.eligible.some((e) => e.pool === "grok-sub"));

  const adm = writerReviewAdmission("claude", { stakes: "mechanical", usageList: uGrokUp, now });
  assert.equal(adm.reason, "");

  const qRev = quotaSnapshot(uGrokUp, [], { role: "review", stakes: "mechanical", now, ignoreDiskCaps: true });
  const rRev = roleSpawnProfile("Review", { ...qRev, usageList: uGrokUp, now, stakes: "mechanical", writerFamilies: ["claude"] });
  assert.equal(rRev.reviewWaits ?? null, null);
  assert.equal(rRev.route?.provider, "grok-sub");
});

// ---------------------------------------------------------------------------
// Group C: handoff_lead leased Claude slot (idea-2634)
// ---------------------------------------------------------------------------
test("C (idea-2634): resolveLeadProfile does not count a lease-reserved Claude slot as free", () => {
  const usage = [open("claude"), open("codex"), open("antigravity-cli")];
  const freeSlots = { state: () => ({ count: 0 }) };
  const leasedClaude = { state: (pool) => (pool === "claude" ? { count: 99 } : { count: 0 }) };

  // Stored Lead - Claude profile: free -> stays Claude; leased -> fails over to Codex.
  const freeStored = resolveLeadProfile({ labels: { profile: "Lead - Claude" } }, undefined, { usageProviders: usage, slots: freeSlots });
  assert.equal(freeStored.profileName, "Lead - Claude");
  assert.equal(freeStored.spawnCfg.provider, "claude");

  const leasedStored = resolveLeadProfile({ labels: { profile: "Lead - Claude" } }, undefined, { usageProviders: usage, slots: leasedClaude });
  assert.equal(leasedStored.profileName, "Lead - Codex");
  assert.equal(leasedStored.spawnCfg.provider, "codex");
  assert.ok(leasedStored.failover);

  // Role-name "lead" profile: free -> stays claude; leased -> fails over to codex.
  const freeRole = resolveLeadProfile({ labels: { profile: "lead" } }, undefined, { usageProviders: usage, slots: freeSlots });
  assert.equal(freeRole.spawnCfg.provider, "claude");

  const leasedRole = resolveLeadProfile({ labels: { profile: "lead" } }, undefined, { usageProviders: usage, slots: leasedClaude });
  assert.equal(leasedRole.spawnCfg.provider, "codex");
  assert.ok(leasedRole.failover);
  assert.match(leasedRole.failover.reason, /reserved/);
});

// ---------------------------------------------------------------------------
// Group D: Hook-level tests through createPlugin and real dispatch slots
// ---------------------------------------------------------------------------
const HOOK_ENV_KEYS = ["VIBESQUAD_HOME", "VIBESQUAD_TEAMS_FILE", "VIBESQUAD_PROFILES_PATH", "VIBESQUAD_CAPPED_PROVIDERS_PATH"];

function withHookEnv(t) {
  const base = process.env.VS_TEST_TMPDIR || process.env.TMPDIR;
  assert.ok(base, "hermetic test tmpdir must be set");
  const dir = fs.mkdtempSync(path.join(base, "w22-hook-"));
  const vsHome = path.join(dir, ".vibesquad");
  fs.mkdirSync(vsHome, { recursive: true });
  const teamsFile = path.join(vsHome, "teams.json");
  fs.writeFileSync(
    teamsFile,
    JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", paths: ["VibeSquad"] }], paths: ["VibeSquad"] }] }),
  );
  const profilesPath = path.join(vsHome, "profiles.json");
  fs.writeFileSync(profilesPath, JSON.stringify({ profiles: DEFAULT_PACK_PROFILES }));
  const prev = Object.fromEntries(HOOK_ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.VIBESQUAD_HOME = vsHome;
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
  process.env.VIBESQUAD_PROFILES_PATH = profilesPath;
  process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = path.join(vsHome, "capped-providers.json");
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, vsHome, profilesPath };
}

function makeHookHarness({ usage = [], cappedProviders = {}, dispatchSlots, queueInboxCard, reviewCaller } = {}) {
  const before = new Map();
  const on = new Map();
  const server = {
    before: (name, fn) => { before.set(name, fn); return () => before.delete(name); },
    on: (name, fn) => { on.set(name, fn); return () => on.delete(name); },
  };
  const stop = createPlugin({
    dispatchSlots,
    startWatcher: false,
    usageProviders: () => usage,
    cappedProviders,
    setLabels: async () => {},
    archiveAgent: async () => {},
    applyAgentSettings: async () => {},
    refuseAgent: async () => {},
    log: () => {},
    ...(queueInboxCard ? { queueInboxCard } : {}),
  })(server);
  const spawn = async (config = {}, extra = {}) => {
    const req = { config: { title: "Rev", cwd: "/projects/VibeSquad/.worktrees/w22-hook", ...config }, prompt: "review diff", ...extra };
    if (reviewCaller) {
      return inspectSpawn((ctx) => before.get("agent.create")({ ...ctx, reviewCaller }), req);
    }
    return inspectSpawn(routingFixture(before.get("agent.create")), req);
  };
  const created = (agent) => on.get("agent.created")?.({ agent }, { paseo: null });
  return { spawn, created, stop };
}

test("D (hook): Claude writer, codex leased, all other peers capped — normal & mechanical admit mode=self + spot-check; tierA waits; pin/mixed/unknown wait", async (t) => {
  const { vsHome } = withHookEnv(t);
  const slotsFile = path.join(vsHome, "dispatch-slots.json");
  const dispatchSlots = createDispatchSlots({ file: slotsFile });
  // Codex has 2% headroom (usedPct=93, hard=95); reserve 2 real leases so codex is at headroom limit.
  await dispatchSlots.reserve("codex", "review", { usedPct: 93, hard: 95 }, "codex-lease-1");
  await dispatchSlots.reserve("codex", "review", { usedPct: 93, hard: 95 }, "codex-lease-2");

  const peerUsage = [
    { id: "codex", usedPct: 93, status: "ok", checkedAt: Date.now() },
    { id: "claude", usedPct: 10, status: "ok", checkedAt: Date.now() },
    ...REVIEW_PEERS.filter((p) => p !== "codex").map(exhausted),
    exhausted("agy-claude"),
  ];
  const cappedProviders = Object.fromEntries(
    [...REVIEW_PEERS.filter((p) => p !== "codex"), "agy-claude"].map((p) => [p, { capped: true }]),
  );
  const cards = [];
  const h = makeHookHarness({
    usage: peerUsage,
    cappedProviders,
    dispatchSlots,
    queueInboxCard: async (body, scope) => { cards.push({ body, scope }); return { ok: true }; },
  });
  t.after(() => h.stop?.());

  // 1. normal and mechanical (and UX Review at normal) are admitted on claude with mode=self label and queued spot-check.
  let idx = 0;
  for (const [profile, stakes] of [["Review", "normal"], ["Review", "mechanical"], ["UX Review", "normal"]]) {
    idx++;
    const beforeCards = cards.length;
    const out = await h.spawn(
      {},
      { labels: { profile, role: "worker", team: "vibesquad", lane: "vibesquad", stakes, writer: "claude", branch: `w22-b-${idx}` } },
    );
    assert.equal(out.config.provider, "claude", `${profile} ${stakes} must land on claude`);
    const stamp = String(out.labels?.[CLAUDE_CROSS_LABEL] ?? "");
    assert.match(stamp, /\bmode=self\b/, `${profile} ${stakes} must stamp mode=self label (got ${stamp})`);
    await h.created({
      id: `rn-w22-rev-${idx}`,
      title: "Rev",
      cwd: out.config.cwd,
      provider: out.config.provider,
      model: out.config.model,
      labels: out.labels,
    });
    assert.equal(cards.length, beforeCards + 1, `${profile} ${stakes} must queue a cross-family spot-check`);
    assert.equal(cards.at(-1).scope.source, "claude-cross");
    assert.equal(cards.at(-1).scope.meta?.claudeCross?.mode, "self");
  }

  // 2. tierA-invariant and tierA-security wait with the accurate reserved message.
  for (const stakes of ["tierA-invariant", "tierA-security"]) {
    await assert.rejects(
      () => h.spawn(
        {},
        { labels: { profile: "Review", role: "worker", team: "vibesquad", lane: "vibesquad", stakes, writer: "claude" } },
      ),
      (err) => {
        assert.equal(err.code, "REVIEW_WAITS_WRITER_FAMILY", `${stakes}: ${err.message}`);
        assert.match(err.message, /codex temporarily reserved/i, `${stakes}: ${err.message}`);
        assert.match(err.message, /retry the Review spawn when leases finish/i, `${stakes}: ${err.message}`);
        assert.doesNotMatch(err.message, /pinned provider/i, `${stakes} must not say pinned: ${err.message}`);
        return true;
      },
    );
  }

  // 3. Explicit pin into writer's family is still refused while codex is only leased, and says "pinned".
  await assert.rejects(
    () => h.spawn(
      {},
      {
        labels: {
          profile: "Review",
          role: "worker",
          team: "vibesquad",
          lane: "vibesquad",
          stakes: "normal",
          writer: "claude",
          [ROUTE_OVERRIDE_LABEL]: "provider=claude model=claude-sonnet-5-5",
        },
      },
    ),
    (err) => {
      assert.equal(err.code, "REVIEW_WAITS_WRITER_FAMILY");
      assert.match(err.message, /pinned provider/i);
      return true;
    },
  );

  // 4. Mixed writers and unknown writers still wait.
  await assert.rejects(
    () => h.spawn(
      {},
      { labels: { profile: "Review", role: "worker", team: "vibesquad", lane: "vibesquad", stakes: "normal", writer: "claude+codex" } },
    ),
    (err) => err.code === "REVIEW_WAITS_WRITER_FAMILY",
  );
  await assert.rejects(
    () => h.spawn(
      {},
      { labels: { profile: "Review", role: "worker", team: "vibesquad", lane: "vibesquad", stakes: "normal", writer: "mistral" } },
    ),
    (err) => err.code === "REVIEW_WAITS_WRITER_FAMILY",
  );
});

test("D (hook): lease cleared between roleSpawnProfile and final check refuses with accurate wait (not pinned, never binds without record)", async (t) => {
  const { vsHome } = withHookEnv(t);
  const slotsFile = path.join(vsHome, "dispatch-slots.json");
  const realSlots = createDispatchSlots({ file: slotsFile });
  await realSlots.reserve("codex", "review", { usedPct: 93, hard: 95 }, "codex-race-1");
  await realSlots.reserve("codex", "review", { usedPct: 93, hard: 95 }, "codex-race-2");

  // Simulate the codex leases finishing right after roleSpawnProfile checks state, before the final check.
  let codexChecks = 0;
  const racingSlots = {
    ...realSlots,
    refresh: () => realSlots.refresh(),
    state: (pool, role, known) => {
      if (pool === "codex") {
        codexChecks++;
        if (codexChecks > 1) return { count: 0 };
      }
      return realSlots.state(pool, role, known);
    },
  };

  const peerUsage = [
    { id: "codex", usedPct: 93, status: "ok", checkedAt: Date.now() },
    { id: "claude", usedPct: 10, status: "ok", checkedAt: Date.now() },
    ...REVIEW_PEERS.filter((p) => p !== "codex").map(exhausted),
    exhausted("agy-claude"),
  ];
  const cappedProviders = Object.fromEntries(
    [...REVIEW_PEERS.filter((p) => p !== "codex"), "agy-claude"].map((p) => [p, { capped: true }]),
  );
  const h = makeHookHarness({ usage: peerUsage, cappedProviders, dispatchSlots: racingSlots });
  t.after(() => h.stop?.());

  await assert.rejects(
    () => h.spawn(
      {},
      { labels: { profile: "Review", role: "worker", team: "vibesquad", lane: "vibesquad", stakes: "normal", writer: "claude" } },
    ),
    (err) => {
      assert.equal(err.code, "REVIEW_WAITS_WRITER_FAMILY", err.message);
      assert.doesNotMatch(err.message, /pinned provider/i, `must not say pinned when unpinned: ${err.message}`);
      assert.match(err.message, /codex/i, `must mention codex: ${err.message}`);
      return true;
    },
  );
});

test("D (hook): untrusted Buddy Lead pins (route override or config) resolve identically to unpinned; trusted Overlord & bare Brainstorm keep pins", async (t) => {
  const { vsHome } = withHookEnv(t);
  const dispatchSlots = createDispatchSlots({ file: path.join(vsHome, "dispatch-slots.json") });
  const usage = [open("claude"), open("codex"), open("antigravity-cli")];
  const baseLabels = { role: "lead", team: "vibesquad", lane: "vibesquad" };

  const hBuddy = makeHookHarness({
    usage,
    dispatchSlots,
    reviewCaller: async () => ({ kind: "agent", role: "brainstorm", overlord: false, team: "vibesquad", lane: "vibesquad" }),
  });
  t.after(() => hBuddy.stop?.());

  const unpinned = await hBuddy.spawn({}, { labels: { ...baseLabels, profile: "Lead" } });
  const expected = { provider: unpinned.config.provider, model: unpinned.config.model };
  assert.equal(expected.provider, "claude");
  assert.equal(expected.model, "claude-opus-5-6");

  // Untrusted Buddy: bare Lead (and case variants + Lead - Claude) with route overrides must resolve like unpinned.
  const overrideCases = [
    ["Lead", "provider=claude model=claude-opus-5-5"],
    ["Lead", "provider=claude model=claude-haiku-5-5"],
    ["Lead", "provider=claude model=claude-sonnet-5-5"],
    ["Lead", "provider=codex"],
    ["Lead", "provider=antigravity-cli model=gemini-4-hydrogen-low"],
    ["lead", "provider=codex"],
    ["lead", "provider=claude model=claude-haiku-5-5"],
    ["LEAD", "provider=claude model=claude-opus-5-5"],
    ["Lead - Claude", "provider=claude model=claude-opus-5-5"],
  ];
  for (const [profile, ov] of overrideCases) {
    const out = await hBuddy.spawn({}, { labels: { ...baseLabels, profile, [ROUTE_OVERRIDE_LABEL]: ov } });
    assert.deepEqual(
      { provider: out.config.provider, model: out.config.model },
      expected,
      `untrusted Buddy ${profile} override (${ov}) must match unpinned Lead`,
    );
  }

  // Untrusted Buddy: pins arriving via config.model / config.provider must also resolve like unpinned.
  const configCases = [
    ["Lead", { provider: "claude", model: "claude-haiku-5-5" }],
    ["Lead", { provider: "claude", model: "claude-opus-5-5" }],
    ["Lead", { provider: "codex", model: "gpt-6.2-sol" }],
    ["lead", { provider: "claude", model: "claude-haiku-5-5" }],
    ["LEAD", { provider: "codex", model: "gpt-6.2-sol" }],
    ["Lead - Claude", { provider: "claude", model: "claude-haiku-5-5" }],
  ];
  for (const [profile, cfg] of configCases) {
    const out = await hBuddy.spawn(cfg, { labels: { ...baseLabels, profile } });
    assert.deepEqual(
      { provider: out.config.provider, model: out.config.model },
      expected,
      `untrusted Buddy ${profile} config (${JSON.stringify(cfg)}) must match unpinned Lead`,
    );
  }

  // Bare Brainstorm pins remain honored even for a non-overlord caller.
  const brainOut = await hBuddy.spawn(
    {},
    {
      labels: {
        role: "brainstorm",
        team: "vibesquad",
        lane: "vibesquad",
        profile: "Brainstorm",
        [ROUTE_OVERRIDE_LABEL]: "provider=claude model=claude-opus-5-5",
      },
    },
  );
  assert.equal(brainOut.config.provider, "claude");
  assert.equal(brainOut.config.model, "claude-opus-5-5");

  // Trusted Overlord counterpart: bare Lead and Lead - Claude pins are honored.
  const hOverlord = makeHookHarness({
    usage,
    dispatchSlots,
    reviewCaller: async () => ({ kind: "agent", role: "lead", overlord: true, team: "vibesquad", lane: "vibesquad" }),
  });
  t.after(() => hOverlord.stop?.());

  const overlordCases = [
    ["Lead", "provider=claude model=claude-opus-5-5", "claude", "claude-opus-5-5"],
    ["Lead", "provider=claude model=claude-haiku-5-5", "claude", "claude-haiku-5-5"],
    ["Lead", "provider=claude model=claude-sonnet-5-5", "claude", "claude-sonnet-5-5"],
    ["Lead", "provider=codex", "codex", "gpt-6.2-sol"],
    ["lead", "provider=codex", "codex", "gpt-6.2-sol"],
    ["Lead - Claude", "provider=claude model=claude-opus-5-5", "claude", "claude-opus-5-5"],
  ];
  for (const [profile, ov, wantProvider, wantModel] of overlordCases) {
    const out = await hOverlord.spawn({}, { labels: { ...baseLabels, profile, [ROUTE_OVERRIDE_LABEL]: ov } });
    assert.equal(out.config.provider, wantProvider, `Overlord ${profile} (${ov}) provider`);
    assert.equal(out.config.model, wantModel, `Overlord ${profile} (${ov}) model`);
  }
});

test("D (review-writer L1): permanently ineligible pool with reserved exclusion reports structural ineligibility, not retry when leases finish", () => {
  const waits = splitReviewWaits(["codex"], { codex: "reserved" }, { unavailable: new Set(["codex"]) });
  assert.equal(waits.reservedOn, undefined, "unavailable pool must not be listed in reservedOn");
  assert.equal(waits.structuralReasons?.codex, "no active rung for this review role and tier");
  const msg = formatReviewWaits({ ...waits, writer: ["claude"] });
  assert.doesNotMatch(msg, /retry when leases finish/i);
  assert.match(msg, /no active rung for this review role and tier/i);
});

test("D (handoff): malformed dispatch-slots.json warns and continues at handoff, while spawn hook still refuses", async (t) => {
  const { vsHome } = withHookEnv(t);
  const badSlotsFile = path.join(vsHome, "dispatch-slots.json");
  fs.writeFileSync(badSlotsFile, "{malformed json", "utf8");
  const badSlots = createDispatchSlots({ file: badSlotsFile });

  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    const res = resolveLeadProfile(
      { labels: { profile: "Lead - Claude" } },
      undefined,
      { usageProviders: [open("claude"), open("codex")], slots: badSlots },
    );
    assert.equal(res.profileName, "Lead - Claude");
    assert.equal(res.spawnCfg.provider, "claude");
  } finally {
    console.warn = origWarn;
  }
  assert.ok(
    warnings.some((w) => /dispatch-slots/i.test(w) && /continuing without slot data/i.test(w)),
    `expected clear warning, got: ${JSON.stringify(warnings)}`,
  );

  // The spawn hook keeps its own refusal on malformed dispatch-slots.json.
  const h = makeHookHarness({
    usage: [open("claude"), open("codex")],
    dispatchSlots: createDispatchSlots({ file: badSlotsFile }),
  });
  t.after(() => h.stop?.());
  await assert.rejects(
    () => h.spawn({}, { labels: { profile: "Implement", role: "worker", team: "vibesquad", lane: "vibesquad" } }),
    (err) => err.code === "NO_ELIGIBLE_POOL" && err.spawnRefused === true,
  );
});
