// R1 (docs/PLAN_PER_ROLES_LADDER_1125.md): `vs profiles` lists roles + the tier ladder; old model-named profiles are
// hidden aliases behind one count line (--aliases lists them). --role/--name/--json keep today's profile shape.
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { DEFAULT_PACK_PROFILES } from "../server/profiles.mjs";
import { modelRowOf } from "../server/provider-registry.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const CLI = join(REPO_ROOT, "cli", "vs.mjs");

function setup(t, ladder, roles) {
  const dir = mkdtempSync(join(tmpdir(), "vs-profiles-r1-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const profilesPath = join(dir, "profiles.json");
  const legacy = ["Lead - Claude", "Lead - Gemini", "Implement - Sonnet", "Planner - Sonnet"].map((n) => DEFAULT_PACK_PROFILES.find((p) => p.name === n));
  const custom = { id: "c1", name: "My Custom", role: "worker", provider: "claude", model: "claude-sonnet-5-5", modeId: "auto", notes: "mine" };
  writeFileSync(profilesPath, JSON.stringify({ version: 1, ...(roles && { schemaVersion: 2, roles }), profiles: [...legacy, custom] }), "utf8");
  if (ladder) writeFileSync(join(dir, "stakes-ladder.json"), JSON.stringify({ ladder }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(PASEO_(AGENT_|CLI)|VS_|VIBESQUAD_)/.test(k)));
  const run = (args) =>
    spawnSync(process.execPath, [CLI, "profiles", ...args], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { ...env, VIBESQUAD_HOME: dir, PASEO_HOME: join(dir, "paseo"), VIBESQUAD_PROFILES_PATH: profilesPath, VIBESQUAD_PORT: "1" },
    });
  return { run };
}

test("vs profiles (no flags): roles + ladder, custom profiles, old names hidden behind one count line", (t) => {
  const { run } = setup(t);
  const r = run([]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Roles \(spawn with profile=<label>; stakes picks the model/m);
  assert.match(r.stdout, /^Planner · label=Planner · tier=mid · antigravity-cli=gemini-4-neon > claude=claude-sonnet-5-5\/medium > codex=gpt-6\.2-sol\/medium$/m);
  assert.match(r.stdout, /^codex: gpt-6\.2-sol\/high \[active\], gpt-6\.3-astra\/high \[active\] \| gpt-6\.2-sol\/medium \[active\] \| gpt-6\.2-sol\/low \[active\]$/m);
  assert.match(r.stdout, /opencode-go\/deepseek-v4\.1-flash\/low \[active\]/);
  assert.match(r.stdout, /^Implement · label=Implement · tier=mid/m);
  assert.doesNotMatch(r.stdout, /Work Order/, "hidden role is not listed");
  assert.match(r.stdout, /^Tier ladder/m);
  assert.match(r.stdout, /^Trial .*qwen3-coder:30b/m);
  assert.doesNotMatch(r.stdout, /^Trial .*gpt-6\.[23]-astra/m);
  assert.match(r.stdout, /^Other profiles \(spawn by exact name;.*\):\n(?:.*\[built-in\]\n)*My Custom · c1 · claude\/claude-sonnet-5-5 · mode=auto\n/m);
  assert.match(r.stdout, /^\d+ legacy aliases hidden \(--aliases\)$/m);
  for (const n of ["Lead - Claude", "Implement - Sonnet", "Planner - Sonnet"]) assert.equal(r.stdout.includes(n), false, n);
});

test("vs profiles --aliases lists the old names with their role; --roles text hides work-order, --json keeps it flagged", (t) => {
  const { run } = setup(t);
  const a = run(["--aliases"]);
  assert.equal(a.status, 0, a.stderr);
  assert.match(a.stdout, /^Aliases \(old profile names, routed as today until R5\):$/m);
  assert.match(a.stdout, /^Planner - Sonnet · .* · alias of planner$/m);
  assert.match(a.stdout, /^Lead - Gemini · .* · alias of lead$/m);
  assert.match(a.stdout, /^My Custom · c1 · /m);
  assert.doesNotMatch(a.stdout, /legacy aliases hidden/);

  const roles = run(["--roles"]);
  assert.equal(roles.status, 0);
  assert.doesNotMatch(roles.stdout, /Work Order/);
  const j = JSON.parse(run(["--roles", "--json"]).stdout);
  assert.deepEqual(j.roles.find((x) => x.key === "work-order")?.hidden, true);
  assert.equal(j.roles.find((x) => x.key === "planner")?.hidden, undefined);
});

test("vs profiles --role / --name / --json keep today's profile rows (lead handoff relies on --role lead)", (t) => {
  const { run } = setup(t);
  const lead = run(["--role", "lead"]);
  assert.equal(lead.status, 0);
  assert.deepEqual(
    lead.stdout.trim().split("\n").map((l) => l.split(" · ")[0]),
    ["Lead - Claude", "Lead - Gemini", "Lead - Codex", "Lead - OpenCode", "Lead - Sonnet"],
  );
  const named = run(["--name", "planner"]);
  assert.match(named.stdout, /^Planner - Sonnet · /m);
  const js = JSON.parse(run(["--json"]).stdout);
  const stored = ["Lead - Claude", "Lead - Gemini", "Implement - Sonnet", "Planner - Sonnet", "My Custom"];
  assert.deepEqual(js.map((p) => p.name).slice(0, 5), stored, "stored profiles first, then the server built-ins (idea-732)");
  assert.ok(js.length > stored.length);
  assert.equal(js.find((p) => p.name === "Planner - Sonnet").aliasOf, "planner");
  assert.deepEqual(js.find((p) => p.id === "c1"), {
    id: "c1", name: "My Custom", role: "worker", provider: "claude", model: "claude-sonnet-5-5", modeId: "auto",
  });
});

test("vs profiles: built-ins missing from a stored profiles.json still resolve; UX Review is a role, its old name a hidden alias (idea-732, R1 fu)", (t) => {
  const { run } = setup(t);
  const r = run([]);
  assert.equal(r.status, 0, r.stderr);
  // R1 fu: UX Reviewer - Opus is now a hidden alias of the UX Review role, listed as a role instead.
  assert.doesNotMatch(r.stdout, /^UX Reviewer - Opus · /m);
  assert.match(r.stdout, /^UX Review · label=UX Review · tier=mid · antigravity-cli=gemini-4-neon > claude=claude-sonnet-5-5\/medium > codex=gpt-6\.2-sol\/medium$/m);
  assert.doesNotMatch(r.stdout, /^My Custom .*\[built-in\]/m, "custom profiles are not marked");
  assert.match(r.stdout, /^Implement · label=Implement/m, "role names still listed as routing labels");
  const j = JSON.parse(run(["--name", "UX Reviewer", "--json"]).stdout);
  assert.equal(j.find((p) => p.name === "UX Reviewer - Opus")?.aliasOf, "ux-review");
});

test("vs profiles roles carry their ladder rung per provider; --roles --json has rungs; no model-named profile is listed (idea-732)", (t) => {
  const { run } = setup(t);
  const j = JSON.parse(run(["--roles", "--json"]).stdout);
  const impl = j.roles.find((x) => x.key === "implement");
  assert.equal(impl.rungs.claude, j.ladder.claude[impl.tier].model + "/" + j.ladder.claude[impl.tier].effort);
  const painter = j.roles.find((x) => x.key === "art-painter");
  assert.equal(painter.tier, "mid");
  assert.equal(painter.rungs.claude, "claude-sonnet-5-5/medium");
  const out = run([]).stdout;
  assert.doesNotMatch(out, /^(Implement|Lead|Planner|Review) - \w+ · /m);
});

test("vs profiles --roles displays the role and tier capability order with exact registry sources", (t) => {
  const { run } = setup(t);
  const json = run(["--roles", "--json"]);
  assert.equal(json.status, 0, json.stderr);
  const { roles, ladder, models } = JSON.parse(json.stdout);
  assert.ok(ladder.codex.top.alternatives.length);
  assert.deepEqual(Object.keys(models[0]), ["id", "pool", "status"]);
  const implement = roles.find(r => r.key === "implement");
  const review = roles.find(r => r.key === "review");
  const preCheck = roles.find(r => r.key === "pre-check");
  assert.equal(implement.tier, "mid");
  assert.equal(implement.rungs["antigravity-cli"], "gemini-helium-high/high");
  assert.equal(implement.rungs.codex, "gpt-6.2-sol/medium");
  assert.deepEqual(implement.capabilities.codex, { rank: 4, scoreSource: modelRowOf("gpt-6.2-sol").scoreSource });
  assert.deepEqual(implement.capabilities.claude, { rank: 3, scoreSource: modelRowOf("claude-sonnet-5-5").scoreSource });
  assert.equal(implement.capabilities["opencode-go"].rank, 2);
  assert.equal(review.capabilities["antigravity-cli"].scoreSource, modelRowOf("gemini-4-neon").webScoreSource);
  assert.equal(review.capabilities.codex.rank, 4);
  assert.equal(review.capabilities["antigravity-cli"].rank, 1);
  assert.equal(implement.rungs["opencode-go"], "opencode-go/kimi-k3.1-pro/default");
  assert.equal(review.rungs["opencode-go"], "opencode-go/kimi-k3.1-pro/default");
  assert.equal(preCheck.tier, "cheap");
  assert.equal(preCheck.rungs["antigravity-cli"], "gemini-4-hydrogen-low/low");
  assert.deepEqual(preCheck.capabilities["antigravity-cli"], {
    rank: 1, scoreSource: modelRowOf("gemini-4-hydrogen").scoreSource,
  });
  assert.deepEqual(preCheck.capabilities.codex, { rank: 3, scoreSource: modelRowOf("gpt-6.2-sol").scoreSource });

  const text = run(["--roles"]);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^Capability ranks preview the listed tier.*Review writer lineage\./m);
  assert.match(text.stdout, /^Pre-check .*gemini-4-hydrogen-low\/low \[rank=1 · scoreSource=docs\/lanes\/usage\/MODEL_RESEARCH_1216\.md#L90\].*codex=gpt-6\.2-sol\/low \[rank=3 · scoreSource=.*#L86\] > claude=.*\[rank=4 · scoreSource=.*#L84\]$/m);
});

test("vs profiles capability sources handle ladder aliases and unknown models", (t) => {
  const { run } = setup(t, {
    agy: { cheap: { model: "gemini-4-hydrogen-low" } },
    codex: { mid: { model: "custom-codex-model" } },
  });
  const json = run(["--roles", "--json"]);
  assert.equal(json.status, 0, json.stderr);
  const { roles } = JSON.parse(json.stdout);
  const preCheck = roles.find(r => r.key === "pre-check");
  assert.equal(preCheck.capabilities["antigravity-cli"].scoreSource, modelRowOf("gemini-4-hydrogen").scoreSource);
  assert.equal(preCheck.capabilities.agy, undefined);
  const implement = roles.find(r => r.key === "implement");
  assert.match(implement.rungs.codex, /^custom-codex-model(?:\/|$)/);
  assert.deepEqual(implement.capabilities.codex, { rank: null, scoreSource: null });
  assert.deepEqual(implement.capabilities.claude, { rank: null, scoreSource: modelRowOf("claude-sonnet-5-5").scoreSource });
});

test("vs profiles cites the Neon web evidence for top Implement", t => {
  const { run } = setup(t, undefined, { implement: { tier: "top" } });
  const { roles } = JSON.parse(run(["--roles", "--json"]).stdout);
  const top = roles.find(r => r.key === "implement");
  assert.equal(top.tier, "top");
  assert.deepEqual(top.capabilities["antigravity-cli"], { rank: 1, scoreSource: modelRowOf("gemini-4-neon").webScoreSource });
});

test("vs profiles shows claude-opus-5-6 first on the Lead line", (t) => {
  const { run } = setup(t);
  const r = run([]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Lead · label=lead · tier=top · claude=claude-opus-5-6\/high >/m);
});
