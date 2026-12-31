import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { AGENT_ID_HEADER, AGENT_TOKEN_HEADER, getLocalToken } from "../server/auth.mjs";
import { isRegistryOrder } from "../server/headroom-spill.mjs";
import { resolveLeadProfile } from "../server/lead-handoff.mjs";
import { loadRoles } from "../server/profiles-v2.mjs";
import { resolveRoute, ROLE_TABLE } from "../server/role-route.mjs";
import { getRolesState, saveRoles } from "../server/roles-api.mjs";
import { liveRoles, roleSpawnConfig, roleSpawnProfile } from "../server/spawn-route.mjs";
import { STAKES_VALUES } from "../server/stakes-ladder.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";

const home = process.env.VIBESQUAD_HOME;
const profilesPath = join(home, "profiles.json");
const read = () => readFileSync(profilesPath, "utf8");
const seed = doc => writeFileSync(profilesPath, JSON.stringify(doc));
const order = ["claude", "antigravity-cli", "codex"];
const both = { roles: ["lead", "brainstorm"], providers: order };
process.env.VIBESQUAD_TEAMS_FILE = join(home, "teams.json");
writeFileSync(process.env.VIBESQUAD_TEAMS_FILE, JSON.stringify({
  teams: [{ id: "sq", name: "Squad", paths: [], lanes: [{ id: "sq", hub: true }, { id: "feature" }] }],
}));
const agents = {
  worker: { role: "worker", lane: "sq" },
  buddy: { role: "brainstorm", lane: "sq" },
  lead: { role: "lead", lane: "feature" },
  hub: { role: "lead", lane: "sq" },
};
const api = createVibesquadMiddleware(home, {
  verifyAgent: async ({ id, token }) => token === "test-token" && agents[id] ? { id, team: "sq", ...agents[id] } : null,
});
const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
after(() => new Promise(resolve => server.close(resolve)));
const port = server.address().port;
function post(body, who = "owner", route = "chain") {
  const auth = who === "owner" ? { "x-vibesquad-token": getLocalToken() }
    : { [AGENT_ID_HEADER]: who, [AGENT_TOKEN_HEADER]: "test-token" };
  return fetch(`http://127.0.0.1:${port}/__vibesquad/providers/${route}`, {
    method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body),
  });
}
function cli(...args) {
  return promisify(execFile)(process.execPath, ["cli/vs.mjs", "profiles", ...args], {
    env: { ...process.env, VIBESQUAD_PORT: String(port), VS_AGENT_ID: "hub", VS_AGENT_TOKEN: "test-token" },
  });
}

test("CLI migrates v1 once, saves both roles as Overlord and previews custom chains without numeric rank", async () => {
  const profiles = [{ name: "Mine", provider: "claude", notes: "retain me" }];
  seed({ profiles, extra: 42 });
  const original = read();
  const pre = loadRoles(profilesPath).roles["pre-check"];
  await assert.rejects(cli("chain", "set", "lead"), /usage/);
  await assert.rejects(cli("chain", "set", "lead", "codex", "--dry-run"), /usage/);
  assert.equal(read(), original);
  const { stdout } = await cli("chain", "set", "Lead,Brainstorm", "Claude", "gemini", "openai", "--json");
  assert.deepEqual(JSON.parse(stdout).chains, { lead: order, brainstorm: order });
  assert.equal(readFileSync(profilesPath + ".bak-p5", "utf8"), original);
  const doc = JSON.parse(read());
  assert.equal(doc.schemaVersion, 2);
  assert.deepEqual(doc.profiles, profiles);
  assert.equal(doc.extra, 42);
  assert.deepEqual(loadRoles(profilesPath).roles["pre-check"], { ...pre, providersExplicit: false });
  const preview = JSON.parse((await cli("--roles", "--json")).stdout);
  for (const key of both.roles) {
    const role = preview.roles.find(r => r.key === key);
    assert.deepEqual(role.providers, order);
    assert.equal(role.capabilities.claude.rank, null);
  }
  assert.match(readFileSync(join(home, "logs", "sq--sq.jsonl"), "utf8"), /providers\.chain/);
});

test("forbidden and invalid requests leave even a v1 file byte-identical", async () => {
  seed({ profiles: [] });
  const original = read();
  for (const who of ["worker", "buddy", "lead", "unknown"]) {
    assert.equal((await post({ ...both, role: "lead", lane: "sq" }, who)).status, 403);
  }
  for (const roles of [[], "lead", ["lead", "typo"], ["constructor"], ["lead", "LEAD"], [null]]) {
    assert.equal((await post({ roles, providers: order })).status, 400);
  }
  for (const providers of [[], "claude", [""], [null], [["claude"]], ["codex", "openai"], ["claude-typo"], ["missing"]]) {
    assert.equal((await post({ roles: ["lead"], providers })).status, 400);
  }
  assert.equal(read(), original);
  for (const bad of ["{", '{"schemaVersion":99,"profiles":[]}', '{"profiles":{} }']) {
    writeFileSync(profilesPath, bad);
    assert.ok((await post(both)).status >= 400);
    assert.equal(read(), bad);
  }
});

test("chain writes round-trip through Settings and reject unsupported pools atomically", async () => {
  seed({ profiles: [] });
  assert.equal((await post(both)).status, 200);
  const { roles } = JSON.parse(read());
  const patch = Object.fromEntries(both.roles.map(key => [key, { providers: roles[key].providers }]));
  saveRoles(patch, profilesPath);
  const saved = loadRoles(profilesPath).roles;
  for (const key of both.roles) assert.deepEqual(saved[key].providers, order);

  const original = read();
  for (const pool of ["agy-claude", "opencode-qwen", "opencode-llama"]) {
    const response = await post({ roles: both.roles, providers: ["codex", pool] });
    assert.equal(response.status, 400, pool);
    assert.equal(read(), original);
  }
});

test("restoring registry order clears the explicit flag and resumes capability ranking", async () => {
  seed({ profiles: [] });
  assert.equal((await post(both)).status, 200);
  assert.equal(JSON.parse(read()).roles.lead.providersExplicit, true);
  assert.equal(roleSpawnConfig("lead", { profilesPath }).spawnCfg.provider, "claude");

  const providers = ["claude", "codex", "antigravity-cli"];
  assert.equal((await post({ roles: ["lead"], providers })).status, 200);
  const { roles } = JSON.parse(read());
  assert.equal(Object.hasOwn(roles.lead, "providersExplicit"), false);
  assert.equal(roles.brainstorm.providersExplicit, true);
  assert.equal(isRegistryOrder("lead", loadRoles(profilesPath).roles.lead.providers), true);
  assert.equal(roleSpawnConfig("lead", { profilesPath }).spawnCfg.provider, "claude");
  const preview = JSON.parse((await cli("--roles", "--json")).stdout);
  assert.equal(preview.roles.find(r => r.key === "lead").capabilities["claude"].rank, 1);
});

test("idea-4129: only a marked stored chain suppresses automatic ranking across spawn, Settings and CLI", async () => {
  const gemini = "antigravity-cli";
  const providers = ["codex", gemini, "claude"];
  const spawn = opts => roleSpawnConfig("Implement", { profilesPath, ...opts }).spawnCfg.provider;
  seed({ profiles: [] });
  assert.equal(spawn(), gemini, "v1 uses automatic ranking");

  seed({ schemaVersion: 2, profiles: [], roles: { implement: { providers } } });
  assert.equal(spawn(), gemini, "an unmarked stored order still uses automatic ranking");
  const { roles } = loadRoles(profilesPath);
  assert.deepEqual(roles.implement.providers, providers);
  const cliRole = async () => JSON.parse((await cli("--roles", "--json")).stdout).roles.find(r => r.key === "implement");
  assert.equal((await cliRole()).capabilities[gemini].rank, 1);
  assert.equal(getRolesState({ profilesPath, usage: [] }).roles.implement.providersExplicit, false);
  assert.equal(resolveRoute({ role: "implement" }, { roles }).provider, gemini);

  seed({ schemaVersion: 2, profiles: [], roles: { implement: { providers, providersExplicit: true } } });
  assert.equal(spawn(), "codex");
  assert.equal(getRolesState({ profilesPath, usage: [] }).roles.implement.providersExplicit, true);
  assert.equal((await cliRole()).capabilities[gemini].rank, null);
  assert.equal(spawn({ usageList: [{ id: "codex", status: "exhausted", usedPct: 100 }] }), gemini);
});

test("idea-4129: Settings derives the chain marker from the saved order and provider edits", () => {
  const defaults = ROLE_TABLE.implement.providers;
  seed({ schemaVersion: 2, profiles: [], roles: { implement: { providers: defaults } } });
  const savedMarker = () => JSON.parse(read()).roles.implement.providersExplicit;
  saveRoles({ implement: { providers: defaults, providersExplicit: true } }, profilesPath);
  assert.equal(savedMarker(), undefined, "registry order clears the marker regardless of PUT input");
  saveRoles({ implement: { prompt: "Automatic", providersExplicit: true } }, profilesPath);
  assert.equal(savedMarker(), undefined);

  const providers = ["codex", "antigravity-cli", "claude"];
  seed({ schemaVersion: 2, profiles: [], roles: { implement: { providers } } });
  saveRoles({ implement: { prompt: "Still automatic", providersExplicit: true } }, profilesPath);
  assert.equal(savedMarker(), undefined, "a partial update cannot set the marker");
  saveRoles({ implement: { providers } }, profilesPath);
  assert.equal(savedMarker(), true, "resubmitting providers explicitly chooses their order");
  saveRoles({ implement: { prompt: "Keep my chain", providersExplicit: false } }, profilesPath);
  assert.equal(savedMarker(), true, "a partial update cannot clear the marker");
});

test("idea-4129: Settings records an intentional chain through a forced tier and clears it on reset", () => {
  seed({ profiles: [] });
  const defaults = loadRoles(profilesPath).roles.implement.providers;
  const providers = ["claude", "antigravity-cli", "opencode-go", "codex"];
  saveRoles({ implement: { providers } }, profilesPath);
  const spawn = opts => roleSpawnConfig("Implement", { profilesPath, stakes: "mechanical", ...opts }).spawnCfg.provider;
  assert.equal(JSON.parse(read()).roles.implement.providersExplicit, true);
  assert.equal(spawn(), "claude");
  assert.equal(spawn({
    override: { provider: "codex" },
    usageList: [{ id: "codex", status: "exhausted", usedPct: 100 }],
  }), "claude");

  saveRoles({ implement: { prompt: "Keep my chain" } }, profilesPath);
  assert.equal(JSON.parse(read()).roles.implement.providersExplicit, true);
  saveRoles({ implement: { providers: defaults } }, profilesPath);
  assert.equal(JSON.parse(read()).roles.implement.providersExplicit, undefined);
  assert.equal(spawn(), "antigravity-cli");
});

test("Claude-only Review warns about missing independent reviewers at all four stakes", async () => {
  seed({ profiles: [] });
  const response = await post({ roles: ["review"], providers: ["claude"] });
  assert.equal(response.status, 200);
  const { reviewCoverageWarnings } = await response.json();
  assert.equal(reviewCoverageWarnings.length, 4);
  assert.deepEqual(reviewCoverageWarnings, STAKES_VALUES.map(stakes => ({
    writerFamily: "claude", stakes, reason: "no-independent-reviewer",
  })));
});

test("concurrent mode and chain writes retain raw customizations and omitted roles", async () => {
  const doc = { schemaVersion: 2, profiles: [], extra: "retain", providerIcons: { custom: "icon" },
    providers: { modes: { claude: "manual-only" }, custom: 1 },
    roles: {
      Lead: { providers: ["codex"], prompt: "mine", modes: { claude: { modeId: "custom" } }, future: 42 },
      review: { providers: ["codex"], extra: true },
      scout: { name: "Scout", tier: "cheap", providers: ["codex"] },
    } };
  seed(doc);
  const results = await Promise.all([
    post({ roles: ["lead"], providers: order }),
    post({ roles: ["scout"], providers: ["opencode-go", "openai"] }, "hub"),
    post({ target: "provider", id: "codex", mode: "off" }, "owner", "modes"),
  ]);
  for (const response of results) assert.equal(response.status, 200, await response.text());
  doc.providers.modes.codex = "off";
  doc.providers.disabled = ["codex"];
  Object.assign(doc.roles.Lead, { providers: order, providersExplicit: true });
  Object.assign(doc.roles.scout, { providers: ["opencode-go", "codex"], providersExplicit: true });
  assert.deepEqual(JSON.parse(read()), doc);
  assert.equal(roleSpawnConfig("lead", { profilesPath }).spawnCfg.provider, "antigravity-cli");
  assert.equal(roleSpawnConfig("lead", { profilesPath, override: { provider: "claude" } }).spawnCfg.provider, "claude");
  assert.throws(() => roleSpawnConfig("lead", { profilesPath, override: { provider: "codex" } }), /off|disabled/i);
});

test("an explicit historical order survives reload and Settings saves while old defaults still upgrade", async () => {
  const historical = ["claude", "antigravity-cli"];
  seed({ schemaVersion: 2, profiles: [], roles: { lead: { providers: historical } } });
  assert.notDeepEqual(loadRoles(profilesPath).roles.lead.providers, historical);
  const { stdout } = await cli("chain", "set", "lead", ...historical);
  assert.match(stdout, /^lead: claude -> antigravity-cli/m);
  assert.deepEqual(loadRoles(profilesPath).roles.lead.providers, historical);
  saveRoles({ lead: { prompt: "keep order" } }, profilesPath);
  assert.deepEqual(loadRoles(profilesPath).roles.lead.providers, historical);
});

test("spawn and successor role routes honor Claude first, caps, and explicit overrides", async () => {
  seed({ profiles: [] });
  assert.equal(roleSpawnConfig("lead", { profilesPath }).spawnCfg.provider, "claude");
  assert.equal((await post(both)).status, 200);
  const roles = liveRoles([], profilesPath);
  for (const [caps, expected] of [
    [[], "claude"], [["antigravity-cli"], "claude"], [["claude"], "antigravity-cli"],
    [["claude", "antigravity-cli"], "codex"],
  ]) {
    const usageList = caps.map(id => ({ id, status: "exhausted", usedPct: 100 }));
    for (const key of both.roles) {
      assert.equal(roleSpawnProfile(key, { profilesPath, roles, caps }).profile.provider, expected);
      assert.equal(roleSpawnConfig(key, { profilesPath, usageList }).spawnCfg.provider, expected);
    }
    const successor = resolveLeadProfile({ labels: { profile: "lead", lane: "feature" } }, profilesPath, { cappedProviders: caps });
    assert.equal(successor.spawnCfg.provider, expected);
  }
  assert.equal(roleSpawnConfig("lead", { profilesPath, override: { provider: "codex" } }).spawnCfg.provider, "codex");
});

test("manual picks beat a saved order until 99%, automatic picks still spill at 95%", async () => {
  seed({ profiles: [] });
  assert.equal((await post(both)).status, 200);
  const provider = "codex", model = "gpt-6.3-astra";
  const pinned = (usedPct, override) => roleSpawnConfig("lead", {
    profilesPath, usageList: [{ id: provider, usedPct }], override,
  }).spawnCfg;
  for (const pct of [95, 96, 98.9]) {
    assert.equal(pinned(pct).provider, "claude");
    assert.equal(pinned(pct, { provider }).provider, provider);
    for (const override of [{ model }, { provider, model }]) {
      const hit = pinned(pct, override);
      assert.deepEqual([hit.provider, hit.model], [provider, model]);
    }
  }
  for (const pct of [99, 100]) assert.equal(pinned(pct, { provider, model }).provider, "claude");
  const usageList = [{ id: "claude", usedPct: 96 }];
  assert.equal(roleSpawnConfig("lead", { profilesPath, usageList }).spawnCfg.provider, "antigravity-cli");
  // A capped pick returns to the normal walk, including the first pool's 95% cap.
  const retry = roleSpawnConfig("lead", {
    profilesPath, usageList: [...usageList, { id: provider, usedPct: 99 }], override: { provider, model },
  });
  assert.equal(retry.spawnCfg.provider, "antigravity-cli");
  const mode = value => post({ target: "provider", id: provider, mode: value }, "owner", "modes");
  assert.equal((await mode("manual-only")).status, 200);
  assert.equal(pinned(96, { provider, model }).model, model);
  assert.equal((await mode("off")).status, 200);
  assert.throws(() => pinned(96, { provider, model }), /off|disabled/i);
  seed({ profiles: [], providers: { disabled: [provider], modes: {} } });
  assert.throws(() => pinned(96, { provider }), /off|disabled/i);
});

test("a custom Review chain still enforces Tier A and writer lineage", async () => {
  seed({ profiles: [] });
  assert.equal((await post({ roles: ["review"], providers: order })).status, 200);
  const opts = { profilesPath, roles: liveRoles([], profilesPath), stakes: "tierA-invariant" };
  const hit = roleSpawnProfile("review", { ...opts, writerFamilies: ["claude"] });
  assert.equal(hit.route.tier, "top");
  assert.equal(hit.route.provider, "antigravity-cli");
  const blocked = roleSpawnProfile("review", { ...opts, writerFamilies: ["unknown-writer"] });
  assert.equal(blocked.profile, null);
  assert.equal(blocked.reviewWaits.kind, "unknown");
});

test("monthly budget requires owner or Overlord and shares the audited settings lock", async () => {
  const pool = "opencode-xai";
  const body = { pool, usdMonth: 12.5 };
  const doc = { profiles: [], providers: { custom: true }, keep: 42 };
  seed(doc);
  for (const who of ["worker", "lead", "buddy"]) assert.equal((await post(body, who, "budget")).status, 403);
  for (const invalid of [{ pool: "opencode-go" }, { usdMonth: -1 }, { usdMonth: "42" }, { usdMonth: 10001 }, { usdMonth: 1e308 }, { usdMonth: Infinity }])
    assert.equal((await post({ ...body, ...invalid }, "owner", "budget")).status, 400);
  assert.deepEqual(JSON.parse(read()), doc);
  const { stdout } = await promisify(execFile)(process.execPath, ["cli/vs.mjs", "provider", "budget", "set", pool, "12.5", "--json"], {
    env: { ...process.env, VIBESQUAD_PORT: String(port), VS_AGENT_ID: "hub", VS_AGENT_TOKEN: "test-token" },
  });
  const budgets = { [pool]: { usdMonth: 12.5 } };
  assert.deepEqual(JSON.parse(stdout).budgets, budgets);
  assert.deepEqual(JSON.parse(read()), { ...doc, providers: { custom: true, budgets } });
  assert.match(readFileSync(join(home, "logs", "sq--sq.jsonl"), "utf8"), /providers\.budget/);
  assert.equal((await post({ pool, usdMonth: 10000 }, "owner", "budget")).status, 200);
  assert.equal((await post({ pool, usdMonth: 0 }, "owner", "budget")).status, 200);
  assert.equal(JSON.parse(read()).providers.budgets[pool].usdMonth, 0);
});

test("only owner CLI can reconcile unknown charges, once and without editing limits", async () => {
  const pool = "opencode-xai";
  const body = { pool, usd: 0.25 };
  seed({ profiles: [], keep: true });
  const before = read();
  const dir = join(home, "runner", "agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "rn-meter.jsonl"), [
    { type: "created", provider: "opencode", model: "xai/grok-4.7" },
    { type: "meter_interrupted", costUsd: 0.5 },
  ].map(e => JSON.stringify({ ...e, ts: Date.now() }) + "\n").join(""));
  for (const actor of ["worker", "lead", "hub"])
    assert.equal((await post(body, actor, "reconcile")).status, 403);
  for (const invalid of [{ pool: "opencode-go" }, { usd: null }, { usd: -1 }, { usd: "1" }, { usd: undefined }])
    assert.equal((await post({ ...body, ...invalid }, "owner", "reconcile")).status, 400);
  const run = (...args) => promisify(execFile)(process.execPath, ["cli/vs.mjs", "provider", "reconcile", pool, ...args], {
    env: { ...process.env, VIBESQUAD_PORT: String(port) },
  });
  await assert.rejects(run(), /usage: vs provider reconcile/);
  const { stdout } = await run(".25", "--json");
  assert.equal(JSON.parse(stdout).spentUsd, 0.75);
  assert.equal((await post(body, "owner", "reconcile")).status, 409);
  assert.match(readFileSync(join(home, "logs", "sq--sq.jsonl"), "utf8"), /providers\.reconcile/);
  assert.equal(read(), before);
});

test("idea-3039: agy-claude is accepted in Review/UX Review/Planner chains and rejected for Implement/Lead/Brainstorm/other roles", async () => {
  seed({ profiles: [] });
  const chain = ["antigravity-cli", "agy-claude", "codex", "claude"];

  // CLI chain set succeeds for review, ux-review, planner (and multi-role combo).
  for (const role of ["review", "ux-review", "planner"]) {
    const { stdout } = await cli("chain", "set", role, "antigravity-cli", "agy-claude", "codex", "claude", "--json");
    assert.deepEqual(JSON.parse(stdout).chains, { [role]: chain }, role);
    assert.deepEqual(loadRoles(profilesPath).roles[role].providers, chain, role);
  }

  // `vs profiles --roles --json` shows agy-claude rung for review/ux-review/planner and never for implement/lead/brainstorm.
  const preview = JSON.parse((await cli("--roles", "--json")).stdout);
  for (const role of ["review", "ux-review", "planner"]) {
    const row = preview.roles.find(r => r.key === role);
    assert.deepEqual(row.providers, chain, role);
    assert.equal(row.rungs["agy-claude"], "claude-sonnet-5-5-medium/medium", role);
  }
  for (const role of ["implement", "lead", "brainstorm", "pre-check", "art-director", "art-painter"]) {
    const row = preview.roles.find(r => r.key === role);
    assert.equal(row.rungs["agy-claude"], undefined, `${role} must not expose agy-claude`);
  }

  // API + saveRoles reject agy-claude for implement, lead, brainstorm, pre-check, art-director, art-painter, and mixed batches atomically.
  const before = read();
  for (const denied of [["implement"], ["lead"], ["brainstorm"], ["pre-check"], ["art-director"], ["art-painter"], ["review", "implement"]]) {
    const res = await post({ roles: denied, providers: chain });
    assert.equal(res.status, 400, JSON.stringify(denied));
    assert.equal(read(), before, `atomic refusal for ${JSON.stringify(denied)}`);
  }
  assert.throws(() => saveRoles({ implement: { providers: chain } }, profilesPath), /not supported for role "implement"/);
  assert.throws(() => saveRoles({ lead: { providers: chain } }, profilesPath), /not supported for role "lead"/);
  assert.throws(() => saveRoles({ brainstorm: { providers: chain } }, profilesPath), /not supported for role "brainstorm"/);
  assert.equal(read(), before);

  // Settings saveRoles round-trips agy-claude on allowed roles.
  saveRoles({ review: { providers: chain } }, profilesPath);
  assert.deepEqual(loadRoles(profilesPath).roles.review.providers, chain);

  // Routing & failover: Implement, Lead, Brainstorm NEVER land on agy-claude even when claude is capped and agy-claude is 0%.
  const roles = loadRoles(profilesPath).roles;
  const usageList = [
    { id: "agy-claude", status: "active", usedPct: 0 },
    { id: "claude", status: "exhausted", usedPct: 100 },
    { id: "antigravity-cli", status: "active", usedPct: 10 },
    { id: "codex", status: "active", usedPct: 10 },
  ];
  for (const roleName of ["Implement", "lead", "Brainstorm"]) {
    for (const stakes of ["normal", "tierA-invariant", "tierA-security"]) {
      const r1 = roleSpawnProfile(roleName, { roles, stakes, caps: ["claude"], usageList });
      assert.notEqual(r1?.route?.provider, "agy-claude", `${roleName} ${stakes} (claude capped)`);
      assert.ok(!r1?.route?.walk?.includes("agy-claude"), `${roleName} ${stakes} walk excludes agy-claude`);
      const r2 = roleSpawnProfile(roleName, { roles, stakes, caps: ["claude", "antigravity-cli", "codex", "opencode-go"] });
      assert.notEqual(r2?.route?.provider, "agy-claude", `${roleName} ${stakes} (all others capped)`);
      assert.ok(!r2?.route?.walk?.includes("agy-claude"), `${roleName} ${stakes} all-capped walk excludes agy-claude`);
    }
  }

  // Routing for Review, UX Review, Planner lands on agy-claude when antigravity-cli is capped (normal)
  // and at Tier A when agy-claude is the lead eligible route.
  for (const roleName of ["Review", "UX Review", "Planner"]) {
    const mid = roleSpawnProfile(roleName, { roles, stakes: "normal", caps: ["antigravity-cli"] });
    assert.equal(mid.route.provider, "agy-claude", `${roleName} normal`);
    assert.equal(mid.profile.provider, "antigravity-cli", `${roleName} normal runner`);
    assert.equal(mid.profile.model, "claude-sonnet-5-5-medium", `${roleName} normal model`);
  }
  for (const roleName of ["Review", "UX Review"]) {
    const top = roleSpawnProfile(roleName, { roles, stakes: "tierA-security", caps: ["antigravity-cli", "codex"] });
    assert.equal(top.route.provider, "agy-claude", `${roleName} tierA`);
    assert.equal(top.profile.provider, "antigravity-cli", `${roleName} tierA runner`);
    assert.equal(top.profile.model, "claude-opus-5-5-high", `${roleName} tierA model`);
  }
  // Planner at Tier A (reviewable role, so keep codex uncapped as independent reviewer while agy-claude leads planner chain).
  const plannerFirstRoles = { ...roles, planner: { ...roles.planner, providers: ["agy-claude", "antigravity-cli", "codex", "claude"] } };
  const plannerTop = roleSpawnProfile("Planner", { roles: plannerFirstRoles, stakes: "tierA-security" });
  assert.equal(plannerTop.route.provider, "agy-claude", "Planner tierA");
  assert.equal(plannerTop.profile.provider, "antigravity-cli", "Planner tierA runner");
  assert.equal(plannerTop.profile.model, "claude-opus-5-5-high", "Planner tierA model");

  // Cross-family review independence: agy-claude has review family "claude", so it reviews Gemini-written work as 2nd choice,
  // and CANNOT review Claude-written work at Tier A.
  const gemWritten = roleSpawnProfile("Review", { roles, stakes: "tierA-security", writerFamilies: ["gemini"] });
  assert.equal(gemWritten.route.provider, "agy-claude", "Gemini-written Tier A review lands on agy-claude (2nd in chain)");
  assert.equal(gemWritten.profile.model, "claude-opus-5-5-high");

  const claudeWritten = roleSpawnProfile("Review", { roles, stakes: "tierA-security", writerFamilies: ["claude"], caps: ["antigravity-cli"] });
  assert.equal(claudeWritten.route.provider, "codex", "Claude-written Tier A review skips agy-claude and lands on codex");
  assert.ok(!claudeWritten.route.walk.includes("agy-claude"), "agy-claude excluded for Claude-written review");

  const claudeBlocked = roleSpawnProfile("Review", { roles, stakes: "tierA-security", writerFamilies: ["claude"], caps: ["antigravity-cli", "codex"] });
  assert.equal(claudeBlocked.profile, null, "Claude-written Tier A review refuses rather than using agy-claude");

  // idea-3042: a saved Planner chain containing agy-claude must still respect skipHostedPool and directClaude when direct claude is capped.
  const plannerAgySaved = { ...roles, planner: { ...roles.planner, providers: ["agy-claude", "claude", "antigravity-cli"] } };
  const plannerSkip = roleSpawnProfile("Planner", {
    roles: plannerAgySaved, stakes: "normal", caps: ["claude"], prefer: "claude", skipHostedPool: "agy-claude",
  });
  assert.equal(plannerSkip.route.provider, "antigravity-cli", "skipHostedPool filters saved agy-claude when direct claude is capped");
  assert.ok(!plannerSkip.route.walk.includes("agy-claude"), "skipHostedPool removes saved agy-claude from walk");

  const plannerDirect = roleSpawnProfile("Planner", {
    roles: plannerAgySaved, stakes: "normal", caps: ["claude"], directClaude: true,
  });
  assert.equal(plannerDirect.route.provider, "antigravity-cli", "directClaude filters saved agy-claude when direct claude is capped");
  assert.ok(!plannerDirect.route.walk.includes("agy-claude"), "directClaude removes saved agy-claude from walk");
});
