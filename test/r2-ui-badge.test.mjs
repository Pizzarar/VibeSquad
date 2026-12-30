// R2 UI: New Agent badge shows where a spawn lands (landingPick) + GET /roles carries `capped`; drawer chip reads routeWhy.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { clearCustomProviders, GROK_SUB_POOL, modelRows, OPENCODE_GO_POOL, registerCustomProvider, rungModels } from "../server/provider-registry.mjs";
import { DEFAULT_TIER_LADDER, loadTierLadder } from "../server/stakes-ladder.mjs";
import { roleSpawnProfile } from "../server/spawn-route.mjs";
import { ROLE_TABLE } from "../server/role-route.mjs";
import { getRolesState } from "../server/roles-api.mjs";
import { routeWhy } from "../server/spawn-reason.mjs";
import { SPAWN_REASONS } from "../server/spawn-reason.mjs";
import { reviewableWriterFamilies } from "../server/review-eligibility.mjs";
import { SPAWN_REASON_GLOSS, STAKES_CHOICES, allCappedNote, buildRoleSpawn, effectiveWalkOrder, ladderPick, landingPick, overrideGroups, overrideValue, spawnChipTitle, spawnReasonLabel } from "../src/roleSpawn.ts";

const ladder = {
  claude: { top: { model: "claude-opus-5-5" }, mid: { model: "claude-sonnet-5-5" }, cheap: { model: "claude-haiku-5-5" } },
  "antigravity-cli": { top: { model: "g-top" }, mid: { model: "g-mid" }, cheap: { model: "g-cheap" } },
};
const role = { name: "Implement", tier: "mid", providers: ["claude", "antigravity-cli"] };

test("landingPick: nothing capped lands on the first provider via ladder", () => {
  assert.deepEqual(landingPick(role, ladder, "normal", { capped: [] }), { provider: "claude", model: "claude-sonnet-5-5", via: "ladder", allCapped: false });
});
// idea-3109: Codex Lead runs Sol at every stakes level; Codex Brainstorm keeps Astra.
test("Codex coordinator previews: Lead shows Sol, Brainstorm shows Astra, at normal stakes and at Tier A", () => {
  for (const [key, model] of [["lead", "gpt-6.2-sol"], ["brainstorm", "gpt-6.3-astra"]]) {
    const def = ROLE_TABLE[key];
    for (const stakes of ["normal", "tierA-invariant", "tierA-security"]) {
      const capped = landingPick(def, DEFAULT_TIER_LADDER, stakes, { roleKey: key, capped: ["claude", "antigravity-cli"] });
      assert.deepEqual([capped.provider, capped.model], ["codex", model]);
      const pinned = landingPick(def, DEFAULT_TIER_LADDER, stakes, { roleKey: key, override: { provider: "codex" } });
      assert.deepEqual([pinned.provider, pinned.model], ["codex", model]);
      assert.deepEqual(ladderPick({ ...def, providers: ["codex"] }, DEFAULT_TIER_LADDER, stakes, key), { provider: "codex", model });
    }
  }
});
test("landingPick: capped first provider fails over to the next", () => {
  const l = landingPick(role, ladder, "normal", { capped: ["claude"] });
  assert.deepEqual(l, { provider: "antigravity-cli", model: "g-mid", via: "failover (Claude capped → Gemini)", allCapped: false });
});
test("landingPick: the hook only skips CAPPED providers, so `installed` is ignored (no not-installed failover)", () => {
  const l = landingPick(role, ladder, "tierA-security", { capped: [], installed: ["antigravity-cli"] });
  assert.deepEqual([l.provider, l.model, l.via], ["claude", "claude-opus-5-5", "ladder"]);
});
test("landingPick: an uncapped override wins", () => {
  const l = landingPick(role, ladder, "normal", { capped: [], override: { provider: "claude", model: "claude-opus-5-5" } });
  assert.deepEqual(l, { provider: "claude", model: "claude-opus-5-5", via: "override", allCapped: false });
  assert.equal(landingPick(role, ladder, "normal", { capped: [], override: { provider: "antigravity-cli" } }).via, "override (provider, ladder model)");
});
test("landingPick: a CAPPED override provider hops along the role's walk like roleSpawnProfile", () => {
  const l = landingPick(role, ladder, "normal", { capped: ["claude"], override: { provider: "claude", model: "claude-opus-5-5" } });
  assert.deepEqual([l.provider, l.model, l.via, l.allCapped], ["antigravity-cli", "g-mid", "failover (Claude capped → Gemini)", false]);
  // override = the role's second provider, capped: hops to the first uncapped one (Claude)
  const m = landingPick(role, ladder, "normal", { capped: ["antigravity-cli"], override: { provider: "antigravity-cli" } });
  assert.deepEqual([m.provider, m.via], ["claude", "failover (Gemini capped → Claude)"]);
});
test("landingPick: the registry chain walks A2's cheap order (Gemini Flash first, Claude Haiku next)", () => {
  const registryRole = ROLE_TABLE.implement;
  assert.deepEqual(landingPick(registryRole, ladder, "mechanical", { capped: [] }), { provider: "antigravity-cli", model: "g-cheap", via: "ladder", allCapped: false });
  assert.deepEqual(landingPick(registryRole, ladder, "mechanical", { capped: ["antigravity-cli"] }), { provider: "claude", model: "claude-haiku-5-5", via: "failover (Gemini capped → Claude)", allCapped: false });
  const all = landingPick(registryRole, ladder, "mechanical", { capped: ["claude", "antigravity-cli"] });
  assert.deepEqual([all.provider, all.via, all.allCapped], ["antigravity-cli", "all capped (Gemini capped, Claude capped)", true]);
});
test("landingPick: all capped stays on the first provider (or the override's) and flags allCapped", () => {
  const l = landingPick(role, ladder, "normal", { capped: ["claude", "antigravity-cli"] });
  assert.equal(l.provider, "claude");
  assert.equal(l.allCapped, true);
  assert.match(l.via, /^all capped \(Claude capped, Gemini capped\)$/);
  const o = landingPick(role, ladder, "normal", { capped: ["claude", "antigravity-cli"], override: { provider: "antigravity-cli", model: "g-top" } });
  assert.deepEqual([o.provider, o.model, o.allCapped], ["antigravity-cli", "g-top", true]);
  assert.equal(allCappedNote(), "All eligible providers are capped. Try again when quota is available.");
});

test("every SPAWN_REASONS member has a plain-words gloss, and `rung` reads as ladder (never rung in the UI)", () => {
  for (const r of SPAWN_REASONS) assert.ok(SPAWN_REASON_GLOSS[r], `no gloss for ${r}`);
  assert.equal(spawnReasonLabel("rung"), "ladder");
  for (const r of SPAWN_REASONS) assert.doesNotMatch(`${spawnReasonLabel(r)} ${SPAWN_REASON_GLOSS[r]}`, /\brung\b/i);
});
test("spawnChipTitle is plain words: no route text, no key=value, no self-contradiction", () => {
  const t = spawnChipTitle({ role: "Implement", model: "claude-opus-5-5", reason: "failover", provider: "Gemini" });
  assert.doesNotMatch(t, /why=|reason=|route:|tier=/);
  assert.match(t, /Failover/);
  assert.doesNotMatch(t, /Ladder/);
  assert.match(spawnChipTitle({ model: "m", reason: "arm", staged: true }), /staged switch/);
  assert.doesNotMatch(spawnChipTitle({ model: "m", reason: "arm", staged: true }), /Arm/);
});
test("getRolesState carries capped families from the disk caps file; unreadable = []", () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-r2ui-"));
  const prev = process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH;
  try {
    const capsPath = join(dir, "capped.json");
    process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = capsPath;
    const opts = { profilesPath: join(dir, "nope.json"), ladderPath: join(dir, "nol.json"),
      usage: [{ id: GROK_SUB_POOL, usedPct: 10, checkedAt: Date.now() }] };
    assert.deepEqual(getRolesState(opts).capped, []);
    writeFileSync(capsPath, JSON.stringify({ claude: { reason: "capped" } }));
    assert.deepEqual(getRolesState(opts).capped, ["claude"]);
    mkdirSync(join(dir, "d"));
    process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = join(dir, "d"); // a directory: unreadable
    assert.deepEqual(getRolesState(opts).capped, []);
  } finally {
    if (prev === undefined) delete process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH;
    else process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("routeWhy reads the why= token the drawer chip shows", () => {
  assert.equal(routeWhy("route:implement mid why=failover"), "failover");
  assert.equal(routeWhy("route:implement"), "");
});

import { drawerSpawnWhy } from "../src/roleSpawn.ts";
test("drawerSpawnWhy: reason from route, hidden while staged, override after a live switch", () => {
  const l = { "vs.route": "route:implement why=arm", "vs.model": "m1" };
  assert.equal(drawerSpawnWhy(l, "m1", false), "arm");
  assert.equal(drawerSpawnWhy(l, "m1", true), "");
  assert.equal(drawerSpawnWhy(l, "m2", false), "override");
  assert.equal(drawerSpawnWhy({}, "m2", false), "");
});

test("landingPick keeps late Review candidates behind independent spill choices and refuses missing top rungs", t => {
  const dir = mkdtempSync(join(tmpdir(), "badge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "stakes-ladder.json");
  const pool = OPENCODE_GO_POOL;
  const late = modelRows().find(r => r.pool === pool && r.lateFor?.includes("review"));
  writeFileSync(file, JSON.stringify({ [pool]: { mid: { model: late.id } } }));
  const ladder = loadTierLadder(file);
  const [first, , independent] = ROLE_TABLE.review.providers;
  const review = { ...ROLE_TABLE.review, providers: [first, pool, independent] };
  const capped = [first];
  const srv = roleSpawnProfile("Review", { roles: { review }, ladder, caps: capped });
  const ui = landingPick(review, ladder, "normal", { capped });
  assert.equal(srv.route.provider, independent);
  assert.deepEqual([ui.provider, ui.model], [srv.route.provider, srv.profile.model]);
  const override = { provider: pool };
  const stakes = "tierA-invariant";
  assert.ok(roleSpawnProfile("Implement", { stakes, ladder, override }).refusal);
  assert.equal(landingPick(ROLE_TABLE.implement, ladder, stakes, { override }).refused, true);
});

test("serialized custom ladder validates a judge and keeps role restrictions after a builder pin", t => {
  const dir = mkdtempSync(join(tmpdir(), "badge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "stakes-ladder.json");
  const pool = "acme";
  const fit = role => ({ role, stakes: "mid" });
  t.after(clearCustomProviders);
  registerCustomProvider({ id: pool, models: [
    { id: "builder", status: "active", bestRoles: [fit("implement")] },
    { id: "judge", status: "active", bestRoles: [fit("review"), fit("ux-review")] },
  ] });
  const override = { provider: pool, model: "judge" };
  const ladder = loadTierLadder(file);
  const srv = roleSpawnProfile("Review", { ladder, override });
  assert.equal(srv.profile.model, "judge");
  writeFileSync(file, JSON.stringify({ [pool]: { mid: { model: "builder" } } }));
  const pinned = loadTierLadder(file);
  for (const key of ["review", "ux-review"]) {
    assert.ok(roleSpawnProfile(key, { ladder: pinned, override: { provider: pool } }).refusal);
  }
  assert.equal(roleSpawnProfile("Review", { ladder: pinned, override }).profile.model, "judge");
  clearCustomProviders(); // The browser has only the /roles response.
  const wire = value => JSON.parse(JSON.stringify(value));
  for (const data of [ladder, pinned]) {
    const ui = landingPick(ROLE_TABLE.review, wire(data), "normal", { override });
    assert.ok(!ui.refused);
    assert.deepEqual([ui.provider, ui.model], [srv.route.provider, srv.profile.model]);
  }
  assert.equal(landingPick(ROLE_TABLE.review, wire(pinned), "normal", { override: { provider: pool } }).refused, true);
});

test("seam: landingPick lands on the same provider (and model) as the hook's roleSpawnProfile, capped overrides included", () => {
  const fams = ["claude", "agy-claude", "antigravity-cli", "opencode"];
  const capSets = [[], ["agy-claude"], ["claude"], ["antigravity-cli"], ["agy-claude", "claude"], ["claude", "antigravity-cli"], fams];
  const coverage = new Map(capSets.map(caps => [caps, reviewableWriterFamilies({ caps, roles: ROLE_TABLE, ladder: DEFAULT_TIER_LADDER })]));
  let n = 0;
  for (const [key, def] of Object.entries(ROLE_TABLE)) {
    const roleRow = { name: def.name ?? key, tier: def.tier, providers: [...(def.providers ?? [])] };
    for (const stakes of ["normal", "tierA-invariant", "tierA-security", "mechanical"]) {
      for (const capped of capSets) {
        for (const override of [null, ...roleRow.providers.map((provider) => ({ provider }))]) {
          const srv = roleSpawnProfile(roleRow.name, { stakes, caps: capped, ladder: DEFAULT_TIER_LADDER, ...(override ? { override } : {}) });
          if (!srv) continue;
          const ui = landingPick(roleRow, DEFAULT_TIER_LADDER, stakes, { capped, override, roleKey: key, reviewableWriters: coverage.get(capped) });
          const at = `${roleRow.name} ${stakes} caps=[${capped}] ov=${override?.provider ?? "-"}`;
          if (!srv.profile) {
            assert.ok(srv.refusal || srv.override?.refused || srv.reviewWaits, at);
            assert.equal(ui.refused, true, at);
            continue;
          }
          assert.equal(ui.provider, srv.route.provider, `${at}: provider`);
          assert.equal(ui.model, String(srv.profile.model ?? ""), `${at}: model`);
          assert.equal(Boolean(ui.refused), Boolean(srv.override?.refused), `${at}: refused`);
          n++;
        }
      }
    }
  }
  assert.ok(n > 50, `compared ${n} cases`);
});

test("seam: the server admits picker overrides and the badge marks rejected overrides", (t) => {
  const ladder = DEFAULT_TIER_LADDER;
  let admitted = 0;
  let refused = 0;
  for (const [roleKey, role] of Object.entries(ROLE_TABLE)) {
    for (const stakes of STAKES_CHOICES) {
      const offered = overrideGroups(role, ladder, stakes, roleKey).flatMap(({ provider, providerOnly, models }) => [
        ...(providerOnly ? [{ provider }] : []),
        ...models.map(model => ({ provider, model })),
      ]);
      const choices = new Map(offered.map(override => [overrideValue(override), override]));
      const probes = new Map(choices);
      // Include choices the picker may suppress, including Go for coordinators.
      for (const provider of new Set([...role.providers, OPENCODE_GO_POOL])) {
        probes.set(provider, { provider });
        const models = Object.values(ladder[provider] ?? {}).flatMap(rungModels);
        for (const { model } of models) {
          if (model) probes.set(overrideValue({ provider, model }), { provider, model });
        }
      }
      for (const [value, override] of probes) {
        const at = `${roleKey} ${stakes} ${value}`;
        const server = roleSpawnProfile(roleKey, { stakes, ladder, override, explicitModel: override.model });
        const badge = landingPick(role, ladder, stakes, { override, roleKey });
        if (choices.has(value)) {
          assert.ok(server.profile && !server.override?.refused, `${at}: offered but refused`);
          admitted++;
        }
        const rejected = !server.profile || Boolean(server.override?.refused);
        assert.equal(Boolean(badge.refused), rejected, `${at}: refusal parity`);
        if (rejected) refused++;
      }
    }
  }
  assert.ok(admitted > 0 && refused > 0, `compared ${admitted} admissions and ${refused} refusals`);
  t.diagnostic(`${admitted} offered overrides admitted and ${refused} rejected overrides flagged`);
});

test("drawer chip: why=all-capped shows all-capped; an old why=rung shows ladder (with its gloss)", () => {
  const all = drawerSpawnWhy({ "vs.model": "claude-sonnet-5-5", "vs.route": "stakes=normal reason=all-capped tier=mid role=implement why=all-capped" }, "claude-sonnet-5-5", false);
  assert.equal(all, "all-capped");
  assert.equal(spawnReasonLabel(all), "all-capped");
  assert.match(spawnChipTitle({ model: "m", reason: all }), /All capped/);
  const old = drawerSpawnWhy({ "vs.route": "reason=default tier=mid role=review why=rung" }, "m", false);
  assert.equal(old, "ladder");
  assert.match(spawnChipTitle({ model: "m", reason: "rung" }), /Ladder: picked/);
});

// ---- L1 pins (R2 r2): the UX fixes must fail a test when reverted ------------------------------------------
const srcText = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
/** Declarations of the rule whose selector list is exactly `selector` in src/styles.css ("" when absent). */
function cssRule(selector) {
  const css = srcText("styles.css");
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`(?:^|\\})\\s*${esc}\\s*\\{([^}]*)\\}`, "m").exec(css);
  return m ? m[1] : "";
}
const noShrink = (decl) => /flex:\s*0\s+0\s+auto|flex-shrink:\s*0|flex:\s*none/.test(decl);
const ellipsizes = (decl) => /min-width:\s*0/.test(decl) && /overflow:\s*hidden/.test(decl) && /text-overflow:\s*ellipsis/.test(decl);

test("L1 drawer chip CSS: the reason span never shrinks; the model span ellipsizes first", () => {
  assert.ok(noShrink(cssRule(".role-model-chip .rmc-why")), ".rmc-why does not shrink");
  assert.ok(ellipsizes(cssRule(".role-model-chip .rmc-main")), ".rmc-main ellipsizes");
  assert.match(cssRule(".role-model-chip"), /display:\s*inline-flex/, "the chip lays its spans out as flex items");
  const chip = srcText("RoleModelChip.tsx");
  assert.match(chip, /<span className="rmc-main">/);
  assert.match(chip, /<span className="rmc-why"[^>]*>[^<]*spawnReasonLabel\(reason\)/);
});

test("L1 phone (UX m4b): the reason sits in its own non-shrinking span; provider · model ellipsizes first", () => {
  const pc = srcText("PhoneCockpit.tsx");
  const main = /<span className="pap-main">([^\n]*)<\/span>/.exec(pc);
  assert.ok(main, "provider · model in .pap-main");
  assert.doesNotMatch(main[1], /phoneWhy|spawnReasonLabel/, "the reason is not in the shrinking span");
  assert.match(pc, /<span className="pap-why" data-testid="phone-active-why" data-reason=\{phoneWhy\}>[\s\S]{0,80}spawnReasonLabel\(phoneWhy\)/);
  assert.ok(noShrink(cssRule(".phone-active-provider .pap-why")), ".pap-why does not shrink");
  assert.ok(ellipsizes(cssRule(".phone-active-provider .pap-main")), ".pap-main ellipsizes");
  assert.match(cssRule(".phone-active-provider"), /display:\s*inline-flex/);
  assert.match(cssRule(".phone-active-provider"), /min-width:\s*0/);
});

test("L1 all-capped (UX m3): New Agent / Add Buddy show the warning note and a warn badge only when every provider is capped", () => {
  const ta = srcText("TeamActions.tsx");
  assert.match(ta, /const note = l\.allCapped \? allCappedNote\(\) : l\.refused \? "This spawn will be refused under the current routing rules\." : "";/, "roleBadges prefers allCapped retry guidance over generic refusal");
  // Evaluate the roleBadges body directly to confirm all-capped + refused keeps quota retry guidance.
  const fnMatch = /function roleBadges\([\s\S]*?\): \{ badges: \[string, string\]\[\]; note: string; viaTitle\?: string \} \{([\s\S]*?)\n\}/.exec(ta);
  assert.ok(fnMatch, "roleBadges function found");
  const roleBadges = new Function("allCappedNote", "providerName", `return (l, stakes) => { ${fnMatch[1].replace(/const l = roleLandingPick\([^;]*;/, "")} }`)(
    allCappedNote,
    (p) => p,
  );
  assert.equal(
    roleBadges({ provider: "claude", model: "claude-sonnet-5-5", via: "all capped", allCapped: true, refused: true }, "normal").note,
    "All eligible providers are capped. Try again when quota is available.",
  );
  assert.equal(
    roleBadges({ provider: "claude", model: "claude-sonnet-5-5", via: "refused", allCapped: false, refused: true }, "normal").note,
    "This spawn will be refused under the current routing rules.",
  );
  assert.equal(
    roleBadges({ provider: "", model: "", via: "refused", allCapped: false, refused: true }, "normal").note,
    "No enabled provider is available for this role.",
  );
  assert.equal(
    roleBadges({ provider: "claude", model: "claude-sonnet-5-5", via: "ladder", allCapped: false, refused: false }, "normal").note,
    "",
  );
  // Both dialogs: New Agent (`landing`) and Add Buddy (`buddyLanding`).
  for (const v of ["landing", "buddyLanding"]) {
    assert.match(ta, new RegExp(`\\{${v}\\?\\.note && \\(\\s*<div className="stat-alert small" data-testid="all-capped-note">\\s*\\{${v}\\.note\\}`), `${v}: note`);
    assert.match(ta, new RegExp(`const warn = k === "via" && Boolean\\(${v}\\?\\.note\\);`), `${v}: warn badge`);
  }
  assert.equal((ta.match(/className=\{warn \? "def-badge def-badge-warn" : "def-badge"\}/g) ?? []).length, 2);
  assert.match(cssRule(".def-badge.def-badge-warn"), /color:\s*var\(--pink-t\)/);
  // The note text itself (what roleBadges shows) is the plain-words all-capped line.
  const l = landingPick(role, ladder, "normal", { capped: ["claude", "antigravity-cli"] });
  assert.equal(l.allCapped, true);
  assert.equal(allCappedNote(), "All eligible providers are capped. Try again when quota is available.");
  assert.equal(landingPick(role, ladder, "normal", { capped: ["claude"] }).allCapped, false, "one capped = failover, no warning");
});

test("R10 fu1: effectiveWalkOrder keeps empty provider list empty without splicing agy-claude (matches server resolveRoute)", async () => {
  const { resolveRoute } = await import("../server/role-route.mjs");
  const { DEFAULT_TIER_LADDER } = await import("../server/stakes-ladder.mjs");
  const emptyRole = { name: "Custom", tier: "mid", providers: [] };
  assert.deepEqual(effectiveWalkOrder(emptyRole, DEFAULT_TIER_LADDER, "normal", "custom"), []);
  const srv = resolveRoute({ role: "custom", stakes: "normal", ladder: DEFAULT_TIER_LADDER }, { roles: { custom: emptyRole } });
  assert.equal(srv.provider, undefined, "server has empty walk order and no agy-claude splice");
  // Neither ladderPick nor landingPick splices agy-claude when providers is empty.
  assert.notEqual(ladderPick(emptyRole, DEFAULT_TIER_LADDER, "normal", "custom").provider, "agy-claude");
  assert.notEqual(landingPick(emptyRole, DEFAULT_TIER_LADDER, "normal", { roleKey: "custom" }).provider, "agy-claude");
});

test("R10 fu1: agy-claude exclusion uses role key (review/ux-review/planner allowed; lead/brainstorm/implement excluded), not lowercased role.name", async () => {
  const { resolveRoute } = await import("../server/role-route.mjs");
  const { DEFAULT_TIER_LADDER } = await import("../server/stakes-ladder.mjs");
  const plannerNamedLead = { name: "lead", tier: "mid", providers: ["claude", "antigravity-cli"] };
  const leadRenamedBoss = { name: "Boss", tier: "top", providers: ["claude", "antigravity-cli"] };
  const roles = { planner: plannerNamedLead, lead: leadRenamedBoss };

  // Planner role renamed "lead" -> key is "planner" -> allowed -> walks agy-claude first.
  const srvPlanner = resolveRoute({ role: "planner", stakes: "normal", ladder: DEFAULT_TIER_LADDER }, { roles });
  assert.equal(srvPlanner.provider, "agy-claude");
  assert.deepEqual(effectiveWalkOrder(plannerNamedLead, DEFAULT_TIER_LADDER, "normal", "planner"), ["agy-claude", "claude", "antigravity-cli"]);
  assert.equal(landingPick(plannerNamedLead, DEFAULT_TIER_LADDER, "normal", { roleKey: "planner" }).provider, "agy-claude");
  assert.equal(buildRoleSpawn({ roleKey: "planner", role: plannerNamedLead, ladder: DEFAULT_TIER_LADDER }).provider, "antigravity-cli");

  // Lead role renamed "Boss" -> key is "lead" -> excluded -> stays direct claude.
  const srvLead = resolveRoute({ role: "lead", stakes: "normal", ladder: DEFAULT_TIER_LADDER }, { roles });
  assert.equal(srvLead.provider, "claude");
  assert.deepEqual(effectiveWalkOrder(leadRenamedBoss, DEFAULT_TIER_LADDER, "normal", "lead"), ["claude", "antigravity-cli"]);
  assert.equal(landingPick(leadRenamedBoss, DEFAULT_TIER_LADDER, "normal", { roleKey: "lead" }).provider, "claude");
  assert.equal(buildRoleSpawn({ roleKey: "lead", role: leadRenamedBoss, ladder: DEFAULT_TIER_LADDER }).provider, "claude");
});
