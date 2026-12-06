// idea-1707: engine callers spawn by ROLE, not by legacy profile name. (1) the converted role spawn resolves to exactly the
// route the old name resolves to; (2) a ratchet: legacy names do not appear in engine source outside the allow-list.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveRoute } from "../server/role-route.mjs";
import { roleSpawnProfile } from "../server/spawn-route.mjs";
import { digestAlternateConfig, digestSpawnConfig, DIGEST_ROLE } from "../server/hooks/agent-duties.ts";

const pick = (r) => ({ provider: r.provider, model: r.model, effort: r.effort, modeId: r.modeId, role: r.role });

// Digests spawn at normal stakes only. At tierA with Gemini capped the role walk lands on agy-claude where the old name lands on
// direct claude (R10), so the conversion is limited to normal/mechanical (no digest spawn carries tierA).
test("Pre-check - Flash == pre-check at normal + mechanical stakes, under every cap set", () => {
  for (const stakes of ["normal", "mechanical"])
    for (const caps of [[], ["antigravity-cli"], ["claude"]])
      assert.deepEqual(pick(resolveRoute({ role: "pre-check", stakes, caps })), pick(resolveRoute({ role: "Pre-check - Flash", stakes, caps })), `${stakes} ${caps}`);
});

test("Check - Haiku == pre-check + provider/model override (normal, mechanical)", () => {
  for (const stakes of ["normal", "mechanical"]) {
    const old = resolveRoute({ role: "Check - Haiku", stakes });
    const hit = roleSpawnProfile("pre-check", { stakes, override: { provider: "claude", model: "claude-haiku-5-5" } });
    assert.deepEqual({ provider: hit.profile.provider, model: hit.profile.model, effort: hit.profile.thinkingOptionId, modeId: hit.profile.modeId }, { provider: old.provider, model: old.model, effort: old.effort, modeId: old.modeId });
  }
});

test("digest alternate on claude/haiku spawns by role with an override; other alternates keep the old name", () => {
  const haiku = { name: "Check - Haiku", provider: "claude", model: "claude-haiku-5-5", modeId: "auto", thinkingOptionId: "low" };
  const cfg = digestAlternateConfig(haiku);
  assert.equal(cfg.profile, DIGEST_ROLE);
  assert.equal(cfg.routeOverride, "provider=claude model=claude-haiku-5-5");
  assert.equal(cfg.provider, digestSpawnConfig(haiku, "x").provider);
  const dsf = { name: "Mechanical - DSF", provider: "opencode", model: "deepseek/deepseek-flash", modeId: "build", thinkingOptionId: "default" };
  assert.equal(digestAlternateConfig(dsf).profile, "Mechanical - DSF");
});

// Ratchet: files that may still name the legacy spawn names (profile definitions, alias/failover tables, UI pickers of stored
// profiles, and the call sites listed as not expressible as a role in the idea-1707 report).
const ALLOW = [
  /^server\/(profile-aliases|role-route|legacy-profile-roles|provider-failover|profiles|profiles-v2|stakes-ladder|spawn-route|route-override|exp6-arm|art-duet|schedules|verdict|identity|interruptible-work|watch-sets|lead-handoff|brainstorm|providers-catalog|review-writer)\.mjs$/,
  /^server\/mcp\/tools\.mjs$/,
  /^server\/hooks\/agent-duties\.ts$/,
  /^runner\/runner\.mjs$/,
  /^cli\/vs\.mjs$/,
  /^src\//,
];
const NAMES = /(Check - Haiku|Pre-check - Flash|Review - Sonnet)/;
test("ratchet: legacy names stay inside the allow-list", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const out = [];
  for (const dir of ["server", "runner", "cli", "scripts"]) {
    const walk = (d) => {
      for (const e of fs.readdirSync(path.join(root, d), { withFileTypes: true })) {
        const rel = `${d}/${e.name}`;
        if (e.isDirectory()) { if (e.name !== "node_modules") walk(rel); continue; }
        if (!/\.(mjs|js|ts|sh)$/.test(e.name) || /\.test\./.test(e.name)) continue;
        if (NAMES.test(fs.readFileSync(path.join(root, rel), "utf8")) && !ALLOW.some((re) => re.test(rel))) out.push(rel);
      }
    };
    walk(dir);
  }
  assert.deepEqual(out, []);
});
