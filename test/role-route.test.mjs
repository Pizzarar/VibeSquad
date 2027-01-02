import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GROK_SUB_POOL, OPENCODE_GO_POOL } from "../server/provider-registry.mjs";
import { legacyRouteMeta, legacyShadowMismatch, quotaSnapshot, roleSpawnProfile } from "../server/spawn-route.mjs";
import { DEFAULT_PACK_PROFILES, LEGACY_PROFILE_ALIASES } from "../server/profiles.mjs";
import { COUNTERPART_PROFILES, ROLE_FAILOVER_CHAINS, ROLE_PROVIDER_CHAINS } from "../server/provider-failover.mjs";
import { LEGACY_HOP_PROFILES, LEGACY_ROUTES, ROLE_TABLE, lookupRole, resolveRoute } from "../server/role-route.mjs";
import {
  DEFAULT_TIER_LADDER,
  STAKES_VALUES,
  TIERS,
  loadTierLadder,
  routeProviderFamily,
  stakesTier,
} from "../server/stakes-ladder.mjs";
import { A, C, CAP_SETS, GOLDEN, O, TODAY_FIXTURE, USER_PROFILES, pick, row, today } from "./helpers/route-golden.mjs";

// 12-22 owner Lead 5.6 default: the Lead ROLE route ("lead") runs Opus 5.6; legacy profile names replay their pack row (5.5),
// the spawn hook applies the default per Lead request (test/opus-56-routing.test.mjs).
const LEAD_OPUS = "claude-opus-5-6";
const goldenRow = (g) => row(g.provider, g.model, g.effort, g.modeId);

const OPUS_MED = row(C, "claude-opus-5-5", "medium", "auto");
const SOL_MED = row("codex", "gpt-6.2-sol", "medium", "default");
const SONNET_MED = row(C, "claude-sonnet-5-5", "medium", "auto");
const NEON_AE = row(A, "gemini-4-neon", "medium", "accept-edits");
const NEON_LEAD_AE = row(A, "gemini-4-neon", "high", "accept-edits");
const HELIUM_HIGH_AE = row(A, "gemini-helium-high", "high", "accept-edits");
const NEON_DEF = row(A, "gemini-4-neon", "medium", "default");
const DSP = row(O, "deepseek/deepseek-v4-pro", "high", "build");
const AGY = "agy-claude"; // R10: Claude on agy, walked just before direct claude by worker roles

// Failover golden (normal stakes): [name, caps, expected]. Own provider capped, then own + the first hop's provider.
const FAILOVER_GOLDEN = [
  ["Lead - Claude", [C], SOL_MED],
  ["Lead - Claude", [C, A], SOL_MED],
  ["Lead - Gemini", [A], OPUS_MED],
  ["Lead - Gemini", [A, C], SOL_MED],
  ["Brainstorm - Claude", [C], NEON_AE],
  ["Brainstorm - Claude", [C, A], DSP],
  ["Brainstorm - Gemini", [A], OPUS_MED],
  ["Brainstorm - Gemini", [A, C], DSP],
  ["Implement - Sonnet", [C], NEON_AE],
  ["Implement - Sonnet", [C, A], DSP],
  ["Work Order - DSP", [O], SONNET_MED],
  ["Work Order - DSP", [O, C], NEON_AE],
  ["Review - Gemini", [A], SONNET_MED],
  ["Review - Gemini", [A, C], DSP],
  ["Review - Sonnet", [C], NEON_DEF],
  ["Review - Sonnet", [C, A], DSP],
  ["Pre-check - Flash", [A], row(C, "claude-haiku-5-5", "low", "auto")],
  ["Pre-check - Flash", [A, C], row(O, "deepseek/deepseek-flash", "default", "plan")],
  ["Art Director - Gemini", [A], OPUS_MED],
  ["Art Director - Gemini", [A, C], DSP],
  ["Art Painter - Opus", [C], NEON_AE],
  ["Art Painter - Opus", [C, A], DSP],
  ["Implement - Gemini (trial)", [A], SONNET_MED],
  ["Implement - Gemini (trial)", [A, C], DSP],
];

test("golden: the 12 current profile names resolve to exactly today's provider/model/effort/mode", () => {
  assert.equal(GOLDEN.length, 12);
  // P5b adds more legacy names (role labels), so the 12 golden names are a subset of the table, not all of it.
  const tableNames = new Set(Object.keys(LEGACY_ROUTES));
  for (const g of GOLDEN) assert.ok(tableNames.has(g.name), `golden name missing from LEGACY_ROUTES: ${g.name}`);
  for (const g of GOLDEN) {
    const r = resolveRoute({ role: g.name, stakes: "normal" });
    assert.deepEqual(pick(r), g.provider === O ? SONNET_MED : goldenRow(g), g.name);
    assert.deepEqual([r.reason, r.legacy, r.capped], ["legacy-name", g.name, false], g.name);
  }
});

test("golden failover: 24 rows (each name with its own provider capped, then two providers capped)", () => {
  assert.equal(FAILOVER_GOLDEN.length, 24);
  for (const [name, caps, want] of FAILOVER_GOLDEN) {
    const r = resolveRoute({ role: name, caps });
    assert.deepEqual(pick(r), want.provider === O ? today(name, [], "normal") : want, `${name} caps=${caps}`);
    assert.deepEqual(r.reasons, ["legacy-name", want.provider === O ? "all-capped" : "failover"], `${name} caps=${caps}`);
    assert.deepEqual(pick(r), today(name, caps, "normal"), `${name} caps=${caps} vs today`);
  }
});

test("bare coordinator aliases follow role chain (Lead -> Claude, Brainstorm/Buddy -> Gemini) while RiffBot keeps the hub profile", () => {
  for (const [lane, suffix, model] of [
    ["usage", "Sonnet", "claude-sonnet-5-5"],
    ["vibesquad", "Claude", "claude-opus-5-5"],
  ]) {
    const lead = resolveRoute({ role: "Lead", lane, stakes: "normal" });
    assert.deepEqual(pick(lead), OPUS_MED, `Lead/${lane}`);
    assert.deepEqual([lead.reason, lead.legacy, lead.alias], ["legacy-name", "Lead - Claude", "Lead"]);
    assert.deepEqual(pick(resolveRoute({ role: "Lead", lane, caps: [C] })), SOL_MED, `Lead/${lane} claude capped`);
    // Regression (idea-3109 H1): normal-stakes lead role outside the 3 Opus lanes routes to Opus -> Sol -> Neon.
    const roleLead = resolveRoute({ role: "lead", lane, stakes: "normal" });
    assert.deepEqual([roleLead.provider, roleLead.model, roleLead.tier], [C, LEAD_OPUS, "top"], `lead/${lane}`);
    for (const alias of ["Brainstorm", "Buddy"]) {
      const r = resolveRoute({ role: alias, lane, stakes: "normal" });
      assert.deepEqual(pick(r), NEON_AE, alias);
      assert.deepEqual([r.reason, r.legacy, r.alias], ["legacy-name", "Brainstorm - Gemini", alias]);
      assert.equal(resolveRoute({ role: alias, lane, caps: [A] }).model, model, suffix);
    }
  }
  // Regression (idea-3109 H1): fresh non-vibesquad hub Overlord / normal-stakes lead routes to Claude Opus (5.6 since 12-22).
  for (const lane of ["sq1", "sky-zones", "model-agnostic-ops", undefined]) {
    const r = resolveRoute({ role: "lead", lane, stakes: "normal" });
    assert.deepEqual([r.provider, r.model, r.tier], [C, LEAD_OPUS, "top"], `lead/${lane}`);
  }
  assert.deepEqual(pick(resolveRoute({ role: "RiffBot" })), OPUS_MED);
});

test("pinned today() fixture (b634cc9a, Sonnet L3) covers every old name + alias x cap set x stakes value, nothing else", () => {
  const names = [...GOLDEN.map((g) => g.name), ...Object.keys(LEGACY_PROFILE_ALIASES)];
  assert.deepEqual(Object.keys(TODAY_FIXTURE.index).sort(), [...names].sort());
  const capKeys = CAP_SETS.map((c) => [C, A, O].filter((f) => c.includes(f)).join(",")).sort();
  const stakesKeys = [...STAKES_VALUES, "(none)", "bogus"].sort();
  for (const name of names) {
    assert.deepEqual(Object.keys(TODAY_FIXTURE.index[name]).sort(), capKeys, name);
    for (const ck of capKeys) {
      const byStakes = TODAY_FIXTURE.index[name][ck];
      assert.deepEqual(Object.keys(byStakes).sort(), stakesKeys, `${name} caps=${ck}`);
      for (const i of Object.values(byStakes)) assert.ok(Array.isArray(TODAY_FIXTURE.rows[i]) && TODAY_FIXTURE.rows[i].length === 4, `${name} caps=${ck} row ${i}`);
    }
  }
  // No cap: each golden name lands on its own profile at normal stakes.
  for (const g of GOLDEN) assert.deepEqual(today(g.name, [], "normal"), g.provider === O ? SONNET_MED : goldenRow(g), g.name);
});

test("exhaustive: every legacy name and alias x every cap set x every stakes value == today's code", () => {
  const names = [...GOLDEN.map((g) => g.name), ...Object.keys(LEGACY_PROFILE_ALIASES)];
  let n = 0;
  for (const name of names) {
    for (const caps of CAP_SETS) {
      for (const s of [...STAKES_VALUES, undefined, "bogus"]) {
        const r = resolveRoute({ role: name, lane: "vibesquad", stakes: s, caps });
        assert.deepEqual(pick(r), today(name, caps, s), `${name} caps=[${caps}] stakes=${s}`);
        assert.equal(r.capped, caps.includes(r.provider), `${name} caps=[${caps}]`);
        n++;
      }
    }
  }
  assert.equal(n, names.length * 8 * 6);
});

test("golden rows and hop pins match the shipped profile definitions", () => {
  for (const [name, hop] of Object.entries(LEGACY_HOP_PROFILES)) {
    const p = DEFAULT_PACK_PROFILES.find((x) => x.name === name);
    if (name === "Implement - Gemini" || name === "Implement - Gemini (trial)") {
      assert.equal(p, undefined); // fallback/user-file only
      const g = GOLDEN.find((x) => x.name === "Implement - Gemini (trial)");
      assert.deepEqual(hop, row(g.provider, g.model, g.effort, g.modeId));
      continue;
    }
    assert.ok(p, name);
    assert.deepEqual(hop, row(p.provider, p.model, p.thinkingOptionId, p.modeId), name);
  }
  for (const g of GOLDEN) assert.deepEqual(LEGACY_HOP_PROFILES[g.name], goldenRow(g), g.name);
});

test("Tier A Implement defers spill-last models when quota readings are all unknown", () => {
  for (const stakes of ["tierA-security", "tierA-invariant"]) {
    const r = resolveRoute({ role: "Implement", stakes });
    assert.deepEqual([r.provider, r.model, r.effort, r.modeId, r.tier, r.reason], [A, "gemini-4-neon", "medium", "accept-edits", "top", "stakes"]);
    const spill = resolveRoute({ role: "Implement", stakes, caps: [A] });
    assert.deepEqual([spill.provider, spill.model], ["codex", "gpt-6.3-astra"]);
    // idea-3039: Implement never walks agy-claude; capping codex and Gemini lands directly on claude.
    const d = resolveRoute({ role: "Implement", stakes, caps: ["codex", A] });
    assert.deepEqual([d.provider, d.model, d.effort, d.modeId, d.tier, d.reasons], [C, "claude-opus-5-5", "medium", "auto", "top", ["failover", "stakes"]]);
    assert.ok(!d.walk.includes(AGY), "Implement walk excludes agy-claude");
  }
});

test("done check: Review + normal -> gemini-4-neon (antigravity first)", () => {
  const r = resolveRoute({ role: "Review", stakes: "normal" });
  assert.deepEqual(pick(r), NEON_DEF);
  assert.deepEqual([r.tier, r.reason], ["mid", "default"]);
  assert.equal(resolveRoute({ role: "review" }).provider, A); // missing stakes = normal
});

test("Art Painter uses Neon and mid-tier failover at normal stakes, and the top rung at Tier A", () => {
  const role = "Art Painter";
  const normal = resolveRoute({ role, stakes: "normal" });
  assert.deepEqual([normal.provider, normal.model, normal.effort, normal.tier], [A, "gemini-4-neon", "medium", "mid"]);
  const direct = resolveRoute({ role, caps: [A] });
  assert.deepEqual(pick(direct), SONNET_MED);
  assert.equal(direct.tier, "mid");
  assert.ok(!direct.walk.includes(AGY), "Art Painter walk excludes agy-claude");
  for (const stakes of ["tierA-security", "tierA-invariant"]) {
    const spill = resolveRoute({ role, stakes, caps: [AGY] });
    assert.equal(spill.provider, A);
    const top = resolveRoute({ role, stakes, caps: [A] });
    assert.deepEqual([top.provider, top.model, top.effort, top.tier], [C, "claude-opus-5-5", "medium", "top"]);
  }
});

test("done check: capped claude + Lead -> codex Sol, then antigravity Neon (idea-3109)", () => {
  for (const caps of [[C], new Set(["anthropic"]), { claude: true, opencode: false }]) {
    const r = resolveRoute({ role: "lead", stakes: "normal", caps });
    assert.deepEqual(pick(r), row("codex", "gpt-6.2-sol", "medium", "default"));
    assert.deepEqual([r.tier, r.reason, r.capped], ["top", "failover", false]);
  }
  const gem = resolveRoute({ role: "lead", stakes: "normal", caps: [C, "codex"] });
  assert.deepEqual(pick(gem), NEON_LEAD_AE);
  assert.deepEqual([gem.tier, gem.reason, gem.capped], ["top", "failover", false]);
});

test("role failover only walks providers with an active rung for that role and tier", () => {
  const normal = resolveRoute({ role: "Implement" });
  assert.deepEqual(pick(normal), HELIUM_HIGH_AE);
  assert.deepEqual(normal.walk, [A, OPENCODE_GO_POOL, C, "codex"]);
  for (const role of ["lead", "Review", "Art Director", "Art Painter", "Planner"]) {
    const r = resolveRoute({ role, caps: [AGY, A, C, "codex", OPENCODE_GO_POOL, GROK_SUB_POOL] });
    assert.equal(r.capped, true, role);
    assert.ok(!r.walk.includes(O), role);
  }
});

test("explicit wins; explicit on a capped provider is reported (capped + explicit-capped)", () => {
  const r = resolveRoute({ role: "Implement", stakes: "tierA-invariant", explicit: { model: "claude-sonnet-5-5" } });
  assert.deepEqual([r.provider, r.model, r.effort, r.reason, r.capped], [C, "claude-sonnet-5-5", "medium", "explicit", false]);
  assert.deepEqual(r.reasons, ["explicit", "stakes"]);
  const all = resolveRoute({
    role: "Review",
    stakes: "mechanical",
    caps: [C],
    explicit: { provider: "claude", model: "claude-fable-5-2", thinkingOptionId: "max", modeId: "plan" },
  });
  assert.deepEqual(pick(all), row(C, "claude-fable-5-2", "max", "plan"));
  assert.deepEqual([all.reason, all.capped], ["explicit-capped", true]);
  assert.deepEqual(all.reasons, ["explicit-capped", "explicit", "stakes"]);
  // a model naming its own family moves the provider with it; on a capped family it is flagged, not rerouted
  const m = resolveRoute({ role: "Review", explicit: { model: "claude-opus-5-5" } });
  assert.deepEqual([m.provider, m.model, m.effort, m.modeId, m.capped], [C, "claude-opus-5-5", "medium", "auto", false]);
  const mc = resolveRoute({ role: "Review - Gemini", caps: ["anthropic"], explicit: { model: "claude-opus-5-5" } });
  assert.deepEqual([mc.provider, mc.model, mc.reason, mc.capped], [C, "claude-opus-5-5", "explicit-capped", true]);
  assert.deepEqual(mc.reasons, ["explicit-capped", "explicit", "legacy-name"]);
});

test("stakes shift the tier: tierA-* -> top, mechanical -> cheap, normal -> role default", () => {
  assert.equal(stakesTier("tierA-security"), "top");
  assert.equal(stakesTier("tierA-invariant"), "top");
  assert.equal(stakesTier("mechanical"), "cheap");
  for (const s of ["normal", undefined, "", "bogus"]) assert.equal(stakesTier(s), null);
  const tiers = Object.fromEntries(Object.keys(ROLE_TABLE).map((k) => [k, resolveRoute({ role: k, lane: "vibesquad" }).tier]));
  assert.deepEqual(tiers, {
    lead: "top",
    brainstorm: "top",
    planner: "mid",
    implement: "mid",
    "work-order": "mid",
    review: "mid",
    "ux-review": "mid",
    "pre-check": "cheap",
    "art-director": "mid",
    "art-painter": "mid",
  });
  assert.equal(resolveRoute({ role: "Pre-check", stakes: "tierA-security" }).model, "gemini-4-neon");
  // idea-3109 r13 H2: Lead mechanical routes like normal (Opus -> Sol -> Neon), never the cheap tier.
  const lm = resolveRoute({ role: "lead", stakes: "mechanical" });
  assert.deepEqual([lm.provider, lm.model, lm.effort, lm.tier, lm.stakes], [C, LEAD_OPUS, "medium", "top", "mechanical"]);
  const lmC = resolveRoute({ role: "lead", stakes: "mechanical", caps: [C] });
  assert.deepEqual([lmC.provider, lmC.model, lmC.tier], ["codex", "gpt-6.2-sol", "top"]);
  const lmCX = resolveRoute({ role: "lead", stakes: "mechanical", caps: [C, "codex"], advertisedModels: {} });
  assert.deepEqual([lmCX.provider, lmCX.model, lmCX.tier], [A, "gemini-4-neon", "top"]);
  // Buddy (brainstorm) keeps its cheap rung.
  const bm = resolveRoute({ role: "brainstorm", stakes: "mechanical" });
  assert.deepEqual([bm.provider, bm.model, bm.tier], [A, "gemini-helium-medium", "cheap"]);
});

test("cheap text ranks each role independently of direct caps", () => {
  const go = "opencode-go";
  assert.equal(DEFAULT_TIER_LADDER.opencode, undefined);
  for (const role of ["Implement", "Pre-check", "Work Order"]) {
    const cheap = caps => resolveRoute({ role, stakes: "mechanical", caps });
    const want = role === "Pre-check" ? "gemini-4-hydrogen-low" : "gemini-helium-medium";
    assert.equal(cheap([O, "deepseek"]).model, want);
    assert.equal(cheap([go]).model, want);
    assert.equal(cheap([go, A, "codex"]).model, "claude-haiku-5-5");
    assert.equal(cheap([go, A, C, "codex"]).capped, true);
  }
});

test("cheap Gemini stays in its pool through model caps and catalog fallbacks", () => {
  const helium = "gemini-helium-medium";
  const hydrogen = "gemini-4-hydrogen-low";
  const neon = "gemini-4-neon-low";
  for (const [caps, available, expected] of [
    [[], [helium, hydrogen, neon], helium],
    [["gemini-helium"], [helium, hydrogen, neon], hydrogen],
    [[helium, hydrogen], [helium, hydrogen, neon], neon],
    [[], [hydrogen, neon], hydrogen],
    [[], [neon], neon],
  ]) {
    const usage = caps.map(id => ({ id, status: "exhausted", usedPct: 100 }));
    for (const role of ["Pre-check", "Implement", "Review"]) {
      const quota = quotaSnapshot(usage, [], { stakes: "mechanical", role });
      assert.deepEqual(quota.caps, caps);
      const route = roleSpawnProfile(role, {
        stakes: "mechanical", ...quota, advertisedModels: { [A]: { models: available.map(id => ({ id })) } },
      });
      const want = role === "Pre-check" && expected === helium ? hydrogen : expected;
      assert.deepEqual([route.profile.provider, route.profile.model], [A, want], role);
    }
  }
  const capped = roleSpawnProfile("Pre-check", { caps: [A], advertisedModels: {} });
  assert.equal(capped.profile.model, "opencode-go/deepseek-v4.1-flash");
});

test("role table: 10 roles, every preferred provider has a ladder and a mode; lookup order", () => {
  assert.equal(Object.keys(ROLE_TABLE).length, 10);
  for (const [k, r] of Object.entries(ROLE_TABLE)) {
    assert.ok(TIERS.includes(r.tier), k);
    for (const p of r.providers) {
      if (p === GROK_SUB_POOL) {
        assert.equal(k, "review");
        assert.equal(DEFAULT_TIER_LADDER[p][r.tier].model, "grok-4.7");
        assert.equal(r.modes[p].modeId, "default");
        continue;
      }
      assert.ok(DEFAULT_TIER_LADDER[p], `${k}/${p} ladder`);
      assert.ok(r.modes[p === "opencode-go" ? O : p]?.modeId, `${k}/${p} mode`);
    }
  }
  assert.deepEqual(ROLE_TABLE.review.providers, [A, C, OPENCODE_GO_POOL, "codex", "grok-sub"]);
  for (const n of ["Work Order", "work-order", "WORK_ORDER", " work order "]) assert.equal(lookupRole(n)?.key, "work-order", n);
  assert.equal(lookupRole("review - gemini")?.legacy?.name, "Review - Gemini");
  assert.equal(lookupRole("Art Painter")?.key, "art-painter");
  assert.equal(lookupRole("Lead")?.legacy?.name, "Lead - Claude");
  assert.equal(lookupRole("Lead", { lane: "vibesquad" })?.legacy?.name, "Lead - Claude");
  assert.equal(lookupRole("Reviewer")?.legacy?.name, "Review - Gemini");
  assert.equal(lookupRole("lead")?.legacy, null);
});

test("R1: ROLE_TABLE.providers reads the role-keyed failover chains; old-name chains stay as they were", () => {
  assert.deepEqual(Object.keys(ROLE_PROVIDER_CHAINS).sort(), Object.keys(ROLE_TABLE).sort());
  for (const [k, r] of Object.entries(ROLE_TABLE)) {
    assert.deepEqual(r.providers, [...ROLE_PROVIDER_CHAINS[k]], k);
    assert.notEqual(r.providers, ROLE_PROVIDER_CHAINS[k], `${k}: a copy, not the shared array`);
    assert.ok(Object.isFrozen(ROLE_PROVIDER_CHAINS[k]), k);
  }
  assert.deepEqual(ROLE_PROVIDER_CHAINS["work-order"], [A, C, "codex", "opencode-go"]);
  // Old names keep their own hop tables (read-only until R5): unchanged by the role table.
  assert.equal(COUNTERPART_PROFILES["Work Order - DSP"], "Implement - Sonnet");
  assert.deepEqual(ROLE_FAILOVER_CHAINS["Implement - Sonnet"], ["Implement - Gemini", "Work Order - DSP"]);
});

test("unknown role -> null; unknown role with an explicit provider still routes", () => {
  assert.equal(resolveRoute({ role: "Nope" }), null);
  assert.equal(resolveRoute({}), null);
  const r = resolveRoute({ role: "Nope", explicit: { provider: "codex", model: "gpt-x" } });
  assert.deepEqual([r.provider, r.model, r.effort, r.modeId, r.reason, r.role], ["codex", "gpt-x", undefined, undefined, "explicit", null]);
});

test("all providers capped -> first preference kept, reason all-capped, capped=true", () => {
  const r = resolveRoute({ role: "review", caps: [A, AGY, C, O, "codex", OPENCODE_GO_POOL, GROK_SUB_POOL] });
  assert.deepEqual([r.provider, r.model, r.reason, r.capped], [A, "gemini-4-neon", "all-capped", true]);
  const l = resolveRoute({ role: "Lead - Gemini", caps: [A, C, "codex", O] });
  assert.deepEqual([pick(l), l.reasons, l.capped], [NEON_LEAD_AE, ["legacy-name", "all-capped"], true]);
});

test("ladder inputs are honoured and the resolver never mutates them", () => {
  const ladder = loadTierLadder(join(tmpdir(), "vs-role-route-missing.json"));
  ladder.claude.mid = { model: "claude-x", effort: "max" };
  const snapshot = JSON.stringify(ladder);
  const r = resolveRoute({ role: "Implement", ladder, caps: [A, AGY, "codex", OPENCODE_GO_POOL] });
  assert.deepEqual([r.model, r.effort], ["claude-x", "max"]);
  assert.equal(JSON.stringify(ladder), snapshot);
  // the tier ladder does not touch legacy names; the old stakes ladder does
  assert.equal(resolveRoute({ role: "Implement - Sonnet", ladder }).model, "claude-sonnet-5-5");
  const stakesLadder = { claude: { "tierA-invariant": { model: "claude-y", effort: "max" } } };
  const lr = resolveRoute({ role: "Implement - Sonnet", stakes: "tierA-invariant", stakesLadder });
  assert.deepEqual([lr.model, lr.effort, lr.modeId], ["claude-y", "max", "auto"]);
  assert.ok(Object.isFrozen(DEFAULT_TIER_LADDER.claude.top));
  assert.ok(Object.isFrozen(ROLE_TABLE.lead.modes.claude));
  assert.ok(Object.isFrozen(LEGACY_ROUTES["Lead - Claude"].via));
});

test("tier ladder override: old stakes keys migrate onto top/cheap, tier keys win, fields merge, fable dropped, bad file = defaults", () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-tier-"));
  try {
    const f = join(dir, "stakes-ladder.json");
    writeFileSync(
      f,
      JSON.stringify({
        claude: { "tierA-invariant": { model: "claude-a" }, "tierA-security": { model: "claude-b" }, mechanical: { effort: "minimal" } },
        gemini: { "tierA-security": { model: "gemini-z" }, top: { effort: "max" }, cheap: { model: "claude-fable-5-2" } },
        opencode: { mid: { effort: "low" }, normal: { model: "ignored" } },
      }),
    );
    const l = loadTierLadder(f);
    assert.deepEqual(l.claude.top, { model: "claude-b", effort: "high" }); // tierA-security beats tierA-invariant, effort kept
    assert.deepEqual(l.claude.cheap, { model: "claude-haiku-5-5", effort: "minimal" }); // A2: default cheap model is Haiku
    assert.deepEqual(l.claude.mid, DEFAULT_TIER_LADDER.claude.mid);
    assert.deepEqual(l[A].top, { model: "gemini-z", effort: "max" });
    assert.deepEqual(l[A].cheap, DEFAULT_TIER_LADDER[A].cheap); // fable never a rung
    assert.deepEqual(l.opencode.mid, { effort: "low" });
    // the user's real override shape today (claude tierA-security) lands on top unchanged
    writeFileSync(f, "﻿" + JSON.stringify({ ladder: { claude: { "tierA-security": { model: "claude-opus-5-5", effort: "high" } } } }));
    // A stored model pins the rung and drops its alternatives (stakes-ladder.mjs), so the pinned claude top loses the
    // idea-3138 Opus 5.6 alternative; everything else (mid, cheap, other families) is the untouched default.
    const { alternatives: dropped, ...pinnedTop } = DEFAULT_TIER_LADDER.claude.top;
    assert.deepEqual(dropped?.map(r => r.model), ["claude-opus-5-6"]);
    assert.deepEqual(loadTierLadder(f), { ...DEFAULT_TIER_LADDER, claude: { ...DEFAULT_TIER_LADDER.claude, top: pinnedTop } });
    writeFileSync(f, "{nope");
    assert.deepEqual(loadTierLadder(f), DEFAULT_TIER_LADDER);
    assert.deepEqual(loadTierLadder(join(dir, "missing.json")), DEFAULT_TIER_LADDER);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a deepseek key in the ladder file maps to opencode", () => {
  assert.equal(routeProviderFamily("deepseek"), O);
  assert.equal(routeProviderFamily("deepseek/deepseek-v4-pro"), O);
  assert.equal(routeProviderFamily("gemini"), A);
  const dir = mkdtempSync(join(tmpdir(), "vs-tier-ds-"));
  try {
    const f = join(dir, "stakes-ladder.json");
    writeFileSync(f, JSON.stringify({ deepseek: { top: { model: "deepseek/deepseek-v5" }, mechanical: { effort: "low" } } }));
    const l = loadTierLadder(f);
    assert.deepEqual(l.opencode.top, { model: "deepseek/deepseek-v5" });
    assert.deepEqual(l.opencode.cheap, { effort: "low" }); // legacy mechanical key folds onto cheap, model kept
    assert.equal(l.deepseek, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R1: planner role (mid, Gemini first) and work-order hidden from listings without a direct API hop", async () => {
  const { isHiddenRole, listedRoleKeys } = await import("../server/role-route.mjs");
  assert.deepEqual([ROLE_TABLE.planner.tier, ROLE_TABLE.planner.providers], ["mid", [A, C, "codex"]]);
  for (const n of ["Planner", "planner", " PLANNER "]) assert.equal(lookupRole(n)?.key, "planner", n);
  const r = resolveRoute({ role: "Planner" });
  assert.deepEqual([r.provider, r.model, r.reason], [A, "gemini-4-neon", "default"]); // R10
  assert.deepEqual([resolveRoute({ role: "Planner", caps: [A, AGY] }).provider, resolveRoute({ role: "Planner", caps: [A, AGY] }).model], [C, "claude-sonnet-5-5"]);
  assert.equal(resolveRoute({ role: "Planner", caps: [A, C] }).provider, AGY);
  // old names keep their exact routing; only the role stamp moved implement -> planner
  assert.equal(resolveRoute({ role: "Spec - Opus" }).role, "planner");
  assert.equal(resolveRoute({ role: "Spec - Opus" }).model, "claude-opus-5-5");
  assert.equal(resolveRoute({ role: "Planner - Sonnet", caps: [C] }).hop, "Brainstorm - Gemini");
  // work-order: still resolves, but a listing leaves it out
  assert.equal(resolveRoute({ role: "Work Order" }).provider, A);
  assert.equal(isHiddenRole("work-order"), true);
  assert.equal(isHiddenRole("implement"), false);
  assert.deepEqual(listedRoleKeys(), Object.keys(ROLE_TABLE).filter((k) => k !== "work-order"));
  assert.equal(isHiddenRole("work-order", { "work-order": { name: "Work Order" } }), true, "a stored role keeps the shipped flag");
});

test("UX Review role (R1 fu): mid tier, Neon first then Sonnet, no DeepSeek; not interruptible", () => {
  assert.deepEqual([ROLE_TABLE["ux-review"].name, ROLE_TABLE["ux-review"].tier, ROLE_TABLE["ux-review"].providers], ["UX Review", "mid", [A, C, "codex"]]);
  assert.deepEqual(ROLE_PROVIDER_CHAINS["ux-review"], [A, C, "codex"]);
  for (const n of ["UX Review", "ux-review", "ux review", "UX_REVIEW"]) assert.equal(lookupRole(n)?.key, "ux-review", n);
  assert.equal(lookupRole("UX Review").legacy, null);
  // Hosted Sonnet still precedes direct Sonnet.
  const d = resolveRoute({ role: "UX Review" });
  assert.deepEqual([d.provider, d.model, d.effort, d.tier, d.reason, d.interruptible], [A, "gemini-4-neon", "medium", "mid", "default", false]);
  assert.deepEqual(d.walk, [A, AGY, C, "codex"]);
  const direct = resolveRoute({ role: "UX Review", caps: [A, AGY] });
  assert.deepEqual(pick(direct), row(C, "claude-sonnet-5-5", "medium", "auto"));
  assert.deepEqual(direct.reasons, ["failover"]);
  // Claude hard-capped (direct + agy): Gemini Neon at the mid rung, accept-edits so it can write its review doc.
  const gem = resolveRoute({ role: "UX Review", caps: [AGY, "anthropic"] });
  assert.deepEqual(pick(gem), row(A, "gemini-4-neon", "medium", "accept-edits"));
  assert.deepEqual(gem.reasons, ["default"]);
  assert.deepEqual(gem.skipped, []);
  for (const stakes of ["tierA-security", "tierA-invariant"]) {
    const top = resolveRoute({ role: "UX Review", stakes });
    const topGemini = resolveRoute({ role: "UX Review", stakes, caps: [AGY, C] });
    assert.deepEqual([top.tier, top.model, topGemini.tier, topGemini.effort], ["top", "gemini-4-neon", "top", "high"]);
  }
  // Every family capped: never DeepSeek; keeps the first eligible pool.
  const all = resolveRoute({ role: "UX Review", caps: [AGY, C, A, O, "codex"] });
  assert.deepEqual([all.provider, all.reason, all.capped], [A, "all-capped", true]);
  // Not interruptible: the soft line applies, same as Review.
  const soft = resolveRoute({ role: "UX Review", softCaps: { [A]: "Gemini 80%", [C]: "claude 75%" } });
  assert.deepEqual([soft.provider, soft.softFailover, soft.interruptible], [AGY, true, false]);
});

test("UX Reviewer - Opus stays a hidden legacy alias of UX Review (Sonnet at normal and mechanical stakes)", () => {
  const hit = lookupRole("UX Reviewer - Opus");
  assert.deepEqual([hit.key, hit.legacy?.name], ["ux-review", "UX Reviewer - Opus"]);
  assert.equal(LEGACY_ROUTES["UX Reviewer - Opus"].role, "ux-review");
  for (const stakes of ["normal", "mechanical", "tierA-security", "tierA-invariant"]) {
    const top = stakes.startsWith("tierA");
    const r = resolveRoute({ role: "UX Reviewer - Opus", stakes });
    assert.deepEqual([r.role, r.legacy, r.reason, r.hop, r.tier], ["ux-review", "UX Reviewer - Opus", "legacy-name", "UX Reviewer - Opus", top ? "top" : "mid"]);
    assert.deepEqual(pick(r), row(C, top ? "claude-opus-5-5" : "claude-sonnet-5-5", top ? "high" : "medium", "auto"));
  }
  assert.equal(lookupRole("ux reviewer - opus")?.key, "ux-review");
});

test("stored coordinator orders cannot add worker-only or role-ineligible rungs", () => {
  for (const [role, model] of [["lead", "gpt-6.2-sol"], ["brainstorm", "gpt-6.3-astra"]]) {
    const roles = { [role]: { ...ROLE_TABLE[role], providers: [AGY, "codex", "opencode-go", O, C, A] } };
    const r = resolveRoute({ role }, { roles });
    assert.deepEqual(r.walk, ["codex", C, A]);
    assert.equal(r.model, model);
  }
});

test("retired legacy pins stay disabled after provider alias normalization", () => {
  const role = "Work Order - DSP";
  const hops = { ...LEGACY_HOP_PROFILES, [role]: { ...LEGACY_HOP_PROFILES[role], provider: "deepseek" } };
  const route = resolveRoute({ role }, { hops });
  assert.deepEqual(pick(route), SONNET_MED);
  assert.equal(route.walk[0], C);
});

test("role routing refuses region-blocked pins and skips a stale ladder entry", () => {
  const model = "opencode-go/deepseek-v4-pro";
  for (const explicit of [{ model }, { provider: "opencode", model }]) {
    const route = resolveRoute({ role: "implement", explicit });
    assert.equal(route.reason, "region-blocked");
    assert.equal(route.spill.exclusions[model], "region-blocked");
    assert.equal(route.model, undefined);
  }
  for (const pin of [{ explicitModel: model }, { override: { provider: "opencode", model } }]) {
    const result = roleSpawnProfile("implement", pin);
    assert.equal(result.profile, null);
    assert.equal(result.refusal.reason, "region-blocked");
    assert.equal(result.refusal.exclusions[model], "region-blocked");
  }
  const route = resolveRoute({
    role: "implement",
    disabled: new Set(ROLE_TABLE.implement.providers.filter(pool => pool !== OPENCODE_GO_POOL)),
    ladder: { [OPENCODE_GO_POOL]: { mid: { model, alternatives: [{ model: "opencode-go/glm-5.3" }] } } },
  });
  assert.equal(route.model, "opencode-go/glm-5.3");
});

test("every role can use Codex at its default tier, with Sol on Lead and Astra on Brainstorm/Tier A Implement", () => {
  for (const [role, def] of Object.entries(ROLE_TABLE)) {
    assert.ok(def.providers.includes("codex"), role);
    const wantTop = role === "lead" ? "gpt-6.2-sol" : "gpt-6.3-astra";
    const route = resolveRoute({ role, caps: [...def.providers.filter(p => p !== "codex"), AGY] });
    assert.deepEqual([route.provider, route.model, route.capped], ["codex", def.tier === "top" ? wantTop : "gpt-6.2-sol", false], role);
    if (def.tier === "top") {
      assert.equal(route.effort, "medium", role); // medium-all: top-tier coordinators run medium
      for (const stakes of ["tierA-security", "tierA-invariant"]) {
        const tierA = resolveRoute({ role, stakes, caps: [A, C] });
        assert.deepEqual([tierA.provider, tierA.model, tierA.effort], ["codex", wantTop, ["review", "ux-review"].includes(role) ? "high" : "medium"], role);
      }
    }
  }
});

test("idea-3109 r2 H1: Lead with Claude capped and Sol off or manual-only routes directly to Neon, never Astra", () => {
  for (const mode of ["off", "manual-only"]) {
    const dir = mkdtempSync(join(tmpdir(), "vs-lead-sol-mode-"));
    try {
      const profilesPath = join(dir, "profiles.json");
      writeFileSync(profilesPath, JSON.stringify({
        version: 1,
        profiles: [],
        providers: { modelModes: { "gpt-6.2-sol": mode } },
      }), "utf8");
      const out = roleSpawnProfile("lead", { profilesPath, caps: [C] });
      assert.equal(out.profile?.provider, A, `Sol ${mode}: provider should be antigravity-cli`);
      assert.equal(out.profile?.model, "gemini-4-neon", `Sol ${mode}: model should be gemini-4-neon, never gpt-6.3-astra`);
      assert.equal(out.route.spill.exclusions.codex, "inactive-or-role-tier", `Sol ${mode}: codex excluded when Sol is ${mode}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("idea-3109 r2 H2: Lead with Claude exhausted, Gemini at 20% (known), and Codex with no quota sample picks codex/gpt-6.2-sol", () => {
  const usage = [
    { id: C, status: "exhausted", usedPct: 100 },
    { id: A, status: "ok", usedPct: 20, remainingPct: 80 },
  ];
  const snap = quotaSnapshot(usage, [], { role: "lead" });
  const out = roleSpawnProfile("lead", snap);
  assert.equal(out.profile?.provider, "codex");
  assert.equal(out.profile?.model, "gpt-6.2-sol");
  assert.equal(out.route.provider, "codex");
  assert.equal(out.route.model, "gpt-6.2-sol");
});

test("idea-3109 r3 M1: legacy Lead route diagnostic includes Codex ahead of Gemini with no shadow mismatch when Claude is capped", () => {
  assert.deepEqual(LEGACY_ROUTES["Lead - Claude"].via, ["Lead - Claude", "Lead - Codex", "Lead - Gemini"]);
  for (const name of ["Lead", "Lead - Claude"]) {
    for (const stakes of ["normal", "tierA-security", "tierA-invariant"]) {
      const meta = legacyRouteMeta(name, { stakes, caps: [C] });
      assert.deepEqual(pick(meta.route), SOL_MED, `${name} ${stakes}`);
      assert.equal(
        legacyShadowMismatch(meta, { provider: "codex", model: "gpt-6.2-sol", effort: "medium" }),
        "",
        `${name} ${stakes}: no shadow mismatch`,
      );
    }
    const neonMeta = legacyRouteMeta(name, { stakes: "normal", caps: [C, "codex"] });
    assert.deepEqual(pick(neonMeta.route), NEON_LEAD_AE, `${name} claude+codex capped -> Neon`);
  }
});

test("idea-3109 r4 M1: legacy Lead diagnostic replay honors owner chain when Claude is capped, Codex has no quota sample, and Gemini is at 20%", () => {
  const usage = [
    { id: C, status: "exhausted", usedPct: 100 },
    { id: A, status: "ok", usedPct: 20, remainingPct: 80 },
  ];
  for (const stakes of ["normal", "tierA-security", "tierA-invariant"]) {
    const snap = quotaSnapshot(usage, [C], { stakes, role: "Lead - Claude" });
    const meta = legacyRouteMeta("Lead - Claude", { stakes, ...snap });
    assert.deepEqual(pick(meta.route), SOL_MED, `stakes=${stakes}`);
    assert.equal(
      legacyShadowMismatch(meta, { provider: "codex", model: "gpt-6.2-sol", effort: "medium" }),
      "",
      `stakes=${stakes}: no shadow mismatch`,
    );
  }
});

test("idea-3109 r12 M1: legacy Lead - Sonnet with Sonnet off and Opus active replays claude/claude-opus-5-5 at normal and Tier A (the hook runs the Lead default; legacy replay keeps the pack row)", () => {
  assert.deepEqual(LEGACY_ROUTES["Lead - Sonnet"].via, ["Lead - Sonnet", "Lead - Claude", "Lead - Codex", "Lead - Gemini"]);
  const routingModes = { modes: {}, modelModes: { "claude-sonnet-5-5": "off", "claude-opus-5-5": "active" } };
  for (const stakes of ["normal", "tierA-security"]) {
    const route = resolveRoute({ role: "Lead - Sonnet", stakes, routingModes });
    assert.equal(`${route.provider}/${route.model}`, "claude/claude-opus-5-5", stakes);
  }
});

test("neon-lead-high: roleSpawnProfile and leadHydrogenGuard resolve Neon lead to high effort while keeping non-lead Neon roles medium", async () => {
  const { leadHydrogenGuard } = await import("../server/lead-model-guard.mjs");
  const byRole = roleSpawnProfile("lead", { caps: [C, "codex"] });
  assert.equal(byRole.profile?.provider, A);
  assert.equal(byRole.profile?.model, "gemini-4-neon");
  assert.equal(byRole.profile?.thinkingOptionId, "high");
  assert.equal(byRole.route?.effort, "high");

  const byLegacy = resolveRoute({ role: "Lead - Gemini", caps: [] });
  assert.equal(byLegacy?.provider, A);
  assert.equal(byLegacy?.model, "gemini-4-neon");
  assert.equal(byLegacy?.effort, "high");

  const bs = roleSpawnProfile("brainstorm", { caps: [C, "codex"] });
  assert.equal(bs.profile?.model, "gemini-4-neon");
  assert.equal(bs.profile?.thinkingOptionId, "medium");

  const rev = roleSpawnProfile("review", { override: { provider: A, model: "gemini-4-neon" } });
  assert.equal(rev.profile?.thinkingOptionId, "medium");

  assert.deepEqual(
    leadHydrogenGuard({ lead: true, model: "gemini-4-hydrogen-medium", effort: "medium", ownerPins: [] }),
    { model: "gemini-4-neon", effort: "high" },
  );
  // Explicit owner Hydrogen pin keeps its exact model and effort.
  assert.equal(
    leadHydrogenGuard({ lead: true, model: "gemini-4-hydrogen-medium", effort: "medium", ownerPins: ["gemini-4-hydrogen-medium"] }),
    null,
  );
});

test("M2 regression (rn-42805ebb2c1a / rn-51980ef62570): explicit gemini-4-carbon lead pin resolves medium while gemini-4-neon resolves high on both role and legacy routes", () => {
  for (const role of ["lead", "Lead - Gemini"]) {
    for (const stakes of ["normal", "tierA-security", "tierA-invariant"]) {
      const carbon = resolveRoute({
        role,
        stakes,
        explicit: { provider: A, model: "gemini-4-carbon" },
      });
      assert.equal(carbon?.provider, A, `${role} ${stakes}`);
      assert.equal(carbon?.model, "gemini-4-carbon", `${role} ${stakes}`);
      assert.equal(carbon?.effort, "medium", `${role} ${stakes} gemini-4-carbon lead should default to medium`);

      const neon = resolveRoute({
        role,
        stakes,
        explicit: { provider: A, model: "gemini-4-neon" },
      });
      assert.equal(neon?.model, "gemini-4-neon", `${role} ${stakes}`);
      assert.equal(neon?.effort, "high", `${role} ${stakes} gemini-4-neon lead should default to high`);
    }
  }
});
