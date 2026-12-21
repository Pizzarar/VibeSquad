// B2 fix round 1: test isolation of providers.disabled (M1), model-family match (L1), the provider switch API (L3).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { GEMINI_TOP_MODEL } from "../server/model-ids.mjs";
import test, { after } from "node:test";
import { DEFAULT_TIER_LADDER, HOSTED_POOLS, modelRows, providerSwitchIds, registryRow } from "../server/provider-registry.mjs";

const BASE = tmpdir();
mkdirSync(BASE, { recursive: true });
const HOME = mkdtempSync(join(BASE, "t-"));
const ROOT = mkdtempSync(join(BASE, "root-"));
after(() => { rmSync(HOME, { recursive: true, force: true }); rmSync(ROOT, { recursive: true, force: true }); });
const PROFILES = join(HOME, "profiles.json");
process.env.VIBESQUAD_HOME = HOME;
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
process.env.VIBESQUAD_TEAMS_FILE = join(ROOT, "teams.json");
delete process.env.VIBESQUAD_PROFILES_PATH;
for (const k of ["VS_AGENT_ID", "VS_AGENT_TOKEN", "PASEO_AGENT_ID"]) delete process.env[k];
writeFileSync(join(ROOT, "teams.json"), JSON.stringify({ teams: [{ id: "sq", name: "Squad", paths: [], lanes: [{ id: "sq", hub: true }, { id: "feature" }] }] }));

const { isProviderOverQuota, isProfileDisabled, pickRoleProfile, readDisabledList, resetDisabledCache, resolveProfileWithFailover } = await import("../server/provider-failover.mjs");
const { AGENT_ID_HEADER, AGENT_TOKEN_HEADER, createPairCode, redeemPairCode, getLocalToken } = await import("../server/auth.mjs");
const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");

async function listen(api) {
  const srv = http.createServer((req, res) => api(req, res, () => { res.statusCode = 404; res.end("no"); }));
  const port = await new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
  after(() => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }));
  return port;
}
const agents = {
  worker: { role: "worker", lane: "sq" },
  buddy: { role: "brainstorm", lane: "sq" },
  lead: { role: "lead", lane: "feature" },
  hub: { role: "lead", lane: "sq" },
};
const port = await listen(createVibesquadMiddleware(ROOT, {
  verifyAgent: async ({ id, token }) => token === "t0k" && agents[id] ? { id, team: "sq", ...agents[id] } : null,
}));
const tester = await redeemPairCode({ rawCode: createPairCode(undefined, null, { role: "bug-tester", allowedTeams: ["sq"] }) });
assert.equal(tester.state, "paired");
async function as(who, method, body, token = "t0k", resource = "disabled") {
  const headers = who === "owner" ? { "x-vibesquad-token": getLocalToken() }
    : who === "tester" ? { authorization: `Bearer ${tester.token}` }
    : agents[who] ? { [AGENT_ID_HEADER]: who, [AGENT_TOKEN_HEADER]: token } : {};
  if (body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(`http://127.0.0.1:${port}/__vibesquad/providers/${resource}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, text, json };
}

test("M1: an implicit profiles.json with providers.disabled is never read under a test; an explicit path is", () => {
  writeFileSync(PROFILES, JSON.stringify({ profiles: [], providers: { disabled: ["claude"] } }));
  resetDisabledCache();
  assert.deepEqual(readDisabledList({}), [], "implicit VIBESQUAD_HOME profiles.json ignored");
  assert.equal(isProviderOverQuota("claude", [], undefined, {}).overQuota, false);
  assert.deepEqual(readDisabledList({ ignoreDiskCaps: true }), []);
  assert.deepEqual(readDisabledList({ ignoreDiskCaps: true, profilesPath: PROFILES }), ["claude"], "ignoreDiskCaps + explicit path reads it");
  assert.deepEqual(readDisabledList({ profilesPath: PROFILES }), ["claude"]);
});

test("L1: a profile on antigravity-cli with a Claude model is disabled when claude is; a Gemini one is not", () => {
  const opts = { disabledProviders: ["claude"] };
  const agyClaude = { name: "Lead - AgyClaude", role: "lead", provider: "antigravity-cli", model: "claude-opus-5-5" };
  const agyGemini = { name: "Lead", role: "lead", provider: "antigravity-cli", model: GEMINI_TOP_MODEL };
  assert.equal(isProfileDisabled(agyClaude, opts), true);
  assert.equal(isProfileDisabled(agyGemini, opts), false);
  assert.equal(pickRoleProfile([agyClaude, agyGemini], "lead", "", opts)?.name, "Lead");
  const fo = resolveProfileWithFailover(agyClaude, [agyClaude, agyGemini], [], opts);
  assert.equal(fo.failedOver, true);
  assert.equal(fo.profile.model, "gpt-6.2-sol");
  const foNoCodex = resolveProfileWithFailover(agyClaude, [agyClaude, agyGemini], [], { disabledProviders: ["claude", "codex"] });
  assert.equal(foNoCodex.failedOver, true);
  assert.equal(foNoCodex.profile.model, "gemini-4-neon");
});

test("L3: /__vibesquad/providers/disabled: restricted writes, non-array 400, all providers 400, owner write keeps other keys", async () => {
  mkdirSync(HOME, { recursive: true });
  writeFileSync(PROFILES, JSON.stringify({ profiles: [{ name: "X", provider: "claude" }], providers: { other: 1 }, keep: "me" }));
  const before = readFileSync(PROFILES, "utf8");
  for (const method of ["POST", "PUT"]) {
    assert.equal((await as("hub", method, { disabled: [] }, "invalid")).status, 403);
    for (const who of ["worker", "buddy", "lead", "tester", "read-only"]) {
      assert.equal((await as(who, method, { disabled: [], role: "lead", lane: "sq" })).status, 403, who);
    }
  }
  assert.equal(readFileSync(PROFILES, "utf8"), before, "untouched by refused writes");
  const bad = await as("owner", "POST", { disabled: "claude" });
  assert.equal(bad.status, 400, bad.text);
  const { PROVIDER_IDS } = await import("../server/provider-registry.mjs");
  assert.equal((await as("hub", "PUT", { disabled: PROVIDER_IDS })).status, 400);
  const all = await as("owner", "POST", { disabled: [...PROVIDER_IDS] });
  assert.equal(all.status, 400, all.text);
  assert.match(all.json.error, /every provider/);
  assert.equal(readFileSync(PROFILES, "utf8"), before, "untouched by refused writes");
  // idea-2951: a mechanical Review steps up to the mid tier, so Claude alone off leaves Gemini
  // covered. Claude and Codex off leave no independent Tier A reviewer for Gemini.
  const ok = await as("owner", "POST", { disabled: ["Claude", "Codex"] });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(ok.json.disabled, ["claude", "codex"]);
  const doc = JSON.parse(readFileSync(PROFILES, "utf8"));
  assert.deepEqual(doc.providers, { other: 1, disabled: ["claude", "codex"], modes: { claude: "off", codex: "off" } });
  assert.equal(doc.keep, "me");
  assert.equal(doc.profiles.length, 1);
  assert.deepEqual((await as("read-only", "GET")).json.disabled, ["claude", "codex"]);
  assert.equal((await as("tester", "GET")).status, 403);
  assert.equal((await as("worker", "GET")).status, 200);
  const hub = await as("hub", "PUT", { disabled: [], providers: { custom: [{ id: "ignored" }] }, who: "owner" });
  assert.equal(hub.status, 200, hub.text);
  assert.deepEqual(JSON.parse(readFileSync(PROFILES, "utf8")).providers, { other: 1 });
  assert.equal((await as("owner", "PUT", { disabled: [] })).status, 200);
  const log = readFileSync(join(HOME, "logs", "sq--sq.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(ok.json.reviewCoverageWarnings, ["tierA-security", "tierA-invariant"].map(stakes => ({ writerFamily: "gemini", stakes, reason: "no-independent-reviewer" })));
  assert.deepEqual(hub.json.reviewCoverageWarnings, []);
  const warningText = 'reviewCoverageWarnings reviewer-ineligible=gemini ' + JSON.stringify({ who: "owner", before: [], after: ok.json.reviewCoverageWarnings });
  // The log store truncates long metric text; the warning line must be a prefix of the full text.
  assert.ok(warningText.startsWith(log[1]?.text) && log[1].text.length > 60, log[1]?.text);
  assert.deepEqual(log.map(e => [e.agent, e === log[1] ? warningText : e.text]), [
    ["owner", 'providers.disabled {"who":"owner","before":[],"after":["claude","codex"]}'],
    ["owner", warningText],
    ["hub", 'providers.disabled {"who":"hub","before":["claude","codex"],"after":[]}'],
  ]);
});

test("provider patches trim and lowercase IDs for both actions", async () => {
  const id = "  ClAuDe  ";
  const disabled = await as("hub", "POST", { action: "disable", id });
  assert.equal(disabled.status, 200, disabled.text);
  assert.deepEqual(disabled.json.disabled, ["claude"]);
  const enabled = await as("hub", "PUT", { action: "enable", id });
  assert.equal(enabled.status, 200, enabled.text);
  assert.deepEqual(enabled.json.disabled, []);
});

test("vs provider validates registry IDs and applies only the requested switch as the verified caller", async () => {
  const { commandProvider } = await import("../cli/vs.mjs");
  const { PROVIDER_IDS, AGY_CLAUDE_FAMILY } = await import("../server/provider-registry.mjs");
  writeFileSync(PROFILES, JSON.stringify({ profiles: [] }));
  resetDisabledCache();
  const run = async (agentId, ...args) => {
    let output = "";
    const ctx = { env: { VIBESQUAD_PORT: port }, identity: { agentId, token: "t0k" } };
    await commandProvider({ _: args }, ctx, s => { output += s; });
    return output;
  };
  await assert.rejects(run("worker", "disable", PROVIDER_IDS[0]), /403/);
  await assert.rejects(run("hub", "disable", "missing-provider"), /unknown provider/i);
  await Promise.all([PROVIDER_IDS[0], AGY_CLAUDE_FAMILY].map(id => run("hub", "disable", id)));
  assert.deepEqual(new Set((await as("read-only", "GET")).json.disabled), new Set([PROVIDER_IDS[0], AGY_CLAUDE_FAMILY]));
  assert.match(await run("worker", "list", AGY_CLAUDE_FAMILY), new RegExp(`^${AGY_CLAUDE_FAMILY}: off\n`));
  await run("hub", "enable", AGY_CLAUDE_FAMILY);
  assert.deepEqual((await as("read-only", "GET")).json.disabled, [PROVIDER_IDS[0]]);
});

test("vs provider list reads the selected server when CLI and server profiles disagree", async () => {
  const [serverDisabled, localDisabled] = providerSwitchIds();
  const cliProfiles = join(ROOT, "cli-profiles.json");
  writeFileSync(PROFILES, JSON.stringify({ profiles: [], providers: { disabled: [serverDisabled] } }));
  writeFileSync(cliProfiles, JSON.stringify({ profiles: [], providers: { disabled: [localDisabled] } }));
  resetDisabledCache();

  const cli = fileURLToPath(new URL("../cli/vs.mjs", import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [cli, "provider", "list"], {
    env: {
      ...process.env,
      VIBESQUAD_PORT: String(port),
      VIBESQUAD_PROFILES_PATH: cliProfiles,
      VS_AGENT_ID: "worker",
      VS_AGENT_TOKEN: "t0k",
    },
  });
  assert.ok(stdout.split("\n").includes(`${serverDisabled}: off`), stdout);
  assert.ok(stdout.split("\n").includes(`${localDisabled}: active`), stdout);
});

test("vs provider list falls back on connection failure and surfaces HTTP errors", async () => {
  const { commandProvider } = await import("../cli/vs.mjs");
  const [id] = providerSwitchIds();
  writeFileSync(PROFILES, JSON.stringify({ profiles: [], providers: { disabled: [id] } }));
  resetDisabledCache();

  const ctx = { env: { VIBESQUAD_PORT: port }, identity: { agentId: "worker", token: "t0k" } };
  const flags = { _: ["list", id] };
  let output = "";
  const out = (line) => { output += line; };
  await commandProvider(flags, {
    ...ctx,
    fetch: async () => { throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }); },
  }, out);
  assert.match(output, new RegExp(`^${id}: off\n`));

  output = "";
  await assert.rejects(commandProvider(flags, {
    ...ctx,
    fetch: async () => new Response(null, { status: 403 }),
  }, out), { status: 403 });
  assert.equal(output, "");
});

const [, { direct }] = HOSTED_POOLS[0];
const hostedPool = HOSTED_POOLS[0][0];
const top = registryRow(DEFAULT_TIER_LADDER[direct].top.model);
const modelTarget = (id, mode) => ({ target: "model", id, mode });
const providerTarget = (id, mode) => ({ target: "provider", id, mode });
const modesAs = (who, method = "GET", body, token) => as(who, method, body, token, "modes");
const providerView = (state, id) => state.providers.find(p => p.id === id);
const modelView = (state, row) => providerView(state, row.pool ?? row.provider).models.find(m => m.id === row.id);

test("provider modes shares disabled-read and owner/Overlord-write permissions, with attributed metric entries", async () => {
  writeFileSync(PROFILES, JSON.stringify({ profiles: [] }));
  const logPath = join(HOME, "logs", "sq--sq.jsonl");
  const oldLog = readFileSync(logPath, "utf8");
  for (const who of ["owner", "hub", "worker", "lead", "read-only"]) {
    assert.equal((await modesAs(who)).status, 200, who);
  }
  assert.equal((await modesAs("tester")).status, 403);
  for (const method of ["POST", "PUT"]) {
    for (const who of ["worker", "buddy", "lead", "tester", "read-only"]) {
      assert.equal((await modesAs(who, method, providerTarget(direct, "off"))).status, 403, who);
    }
    assert.equal((await modesAs("hub", method, providerTarget(direct, "off"), "invalid")).status, 403);
  }

  const owner = await modesAs("owner", "POST", providerTarget(direct.toUpperCase(), "manual-only"));
  assert.equal(owner.status, 200, owner.text);
  assert.deepEqual(owner.json.modes, { [direct]: "manual-only" });
  assert.deepEqual(owner.json.disabled, []);
  assert.equal(providerView(owner.json, direct).mode, "manual-only");
  assert.equal(providerView(owner.json, hostedPool).effectiveMode, "manual-only");
  assert.equal(modelView(owner.json, top).effectiveMode, "manual-only");

  const hub = await modesAs("hub", "PUT", modelTarget(top.id + "[high]", "off"));
  assert.equal(hub.status, 200, hub.text);
  assert.deepEqual(hub.json.modelModes, { [top.id]: "off" });
  assert.equal(modelView(hub.json, top).configuredMode, "off");
  assert.equal(modelView(hub.json, top).effectiveMode, "off");
  assert.equal(modelView(hub.json, top).guestCapable, true);
  const { reviewCoverageWarnings, ...view } = hub.json;
  assert.deepEqual((await modesAs("worker")).json, view);
  assert.equal((await modesAs("hub", "POST", modelTarget(top.id, "off"))).status, 200);

  const entries = readFileSync(logPath, "utf8").slice(oldLog.length).trim().split("\n").map(JSON.parse);
  // idea-2951: with direct Claude manual-only, a mechanical Review steps up to a mid-tier route,
  // so no mechanical coverage gap is reported (the L3 test covers the warning metric line).
  assert.ok(!reviewCoverageWarnings.some(w => w.stakes === "mechanical"), JSON.stringify(reviewCoverageWarnings));
  const warnings = entries.filter(e => e.text.startsWith("reviewCoverageWarnings "));
  const uncovered = [...new Set(reviewCoverageWarnings.map(w => w.writerFamily))];
  const tokens = uncovered.map(family => `reviewer-ineligible=${family}`);
  if (reviewCoverageWarnings.length) {
    assert.ok(warnings.some(e => e.type === "metric" && e.agent === "hub" &&
      e.text === ["reviewCoverageWarnings", ...tokens, JSON.stringify({ who: "hub", before: [], after: reviewCoverageWarnings })].join(" ")));
  } else assert.deepEqual(warnings, []);
  const log = entries.filter(e => !warnings.includes(e));
  assert.deepEqual(log.map(entry => [entry.type, entry.agent]), [["metric", "owner"], ["metric", "hub"]]);
  assert.ok(log.every(entry => entry.text.startsWith("providers.modes ")));
  const [ownerAudit, hubAudit] = log.map(entry => JSON.parse(entry.text.slice("providers.modes ".length)));
  assert.deepEqual(ownerAudit, {
    who: "owner", before: { modes: {}, modelModes: {} }, after: { modes: owner.json.modes, modelModes: {} },
  });
  assert.deepEqual(hubAudit, {
    who: "hub", before: ownerAudit.after, after: { modes: hub.json.modes, modelModes: hub.json.modelModes },
  });
});

test("registry mode payload includes pool metadata, role fits, proof and status ceilings", async () => {
  writeFileSync(PROFILES, JSON.stringify({ profiles: [] }));
  const { status, json } = await modesAs("owner");
  assert.equal(status, 200);
  assert.deepEqual(json.providers.map(p => p.id), providerSwitchIds());
  assert.deepEqual(json.providers.flatMap(p => p.models.map(m => m.id)).sort(), modelRows().map(r => r.id).sort());
  assert.equal(providerView(json, hostedPool).kind, "pool");
  assert.equal(providerView(json, hostedPool).runner, HOSTED_POOLS[0][1].runner);
  assert.deepEqual(modelView(json, top), {
    id: top.id, label: top.label, registryStatus: "active", registryCeiling: "active",
    configuredMode: "active", effectiveMode: "active", tiers: ["top"], bestRoles: top.bestRoles, guestCapable: true,
  });
  const trial = modelRows().find(r => r.provider === direct && r.status === "trial");
  const watch = modelRows().find(r => r.status === "watch");
  const unproved = modelRows().find(r => r.pool === hostedPool && r.status === "active");
  assert.equal(modelView(json, trial).registryCeiling, "manual-only");
  assert.equal(modelView(json, trial).effectiveMode, "manual-only");
  assert.equal(modelView(json, trial).guestCapable, true);
  assert.equal(modelView(json, watch).registryCeiling, "off");
  assert.equal(modelView(json, watch).effectiveMode, "off");
  assert.equal(modelView(json, watch).guestCapable, false);
  assert.equal(modelView(json, unproved).guestCapable, false);
});

test("mode API validates patches, serializes single updates and preserves legacy disabled behavior", async () => {
  writeFileSync(PROFILES, JSON.stringify({ profiles: [], providers: { other: 1, disabled: [direct] } }));
  let res = await modesAs("owner");
  assert.deepEqual(res.json.modes, { [direct]: "off" });
  const initial = readFileSync(PROFILES, "utf8");
  for (const [body, error] of [
    [{}, /Supply/], [{ ...providerTarget(direct, "off"), modelModes: {} }, /Supply/],
    [{ target: "missing", id: direct, mode: "off" }, /target/], [{ target: "provider", mode: "off" }, /Unknown provider/],
    [providerTarget("missing", "off"), /Unknown provider/], [modelTarget("missing", "off"), /Unknown model/],
    [modelTarget(top.id, "typo"), /Invalid routing mode/],
    [{ modes: { missing: "off" } }, /Unknown provider/], [{ modelModes: { missing: "off" } }, /Unknown model/],
    [{ modes: { [direct]: "typo" } }, /Invalid routing mode/], [{ modelModes: [] }, /mode map/],
  ]) {
    res = await modesAs("owner", "POST", body);
    assert.equal(res.status, 400, res.text);
    assert.match(res.json.error, error);
    assert.equal(readFileSync(PROFILES, "utf8"), initial);
  }

  const modelModes = { [top.id]: "manual-only" };
  res = await modesAs("owner", "POST", { modes: {}, modelModes });
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.json.disabled, []);
  const updates = await Promise.all([
    modesAs("hub", "POST", providerTarget(direct, "manual-only")),
    modesAs("owner", "POST", providerTarget(hostedPool, "off")),
  ]);
  assert.ok(updates.every(r => r.status === 200));
  res = await modesAs("owner");
  assert.deepEqual(res.json.modes, { [direct]: "manual-only", [hostedPool]: "off" });
  assert.deepEqual(res.json.modelModes, modelModes);
  assert.deepEqual((await as("worker", "GET")).json, { ok: true, disabled: [hostedPool] });
  assert.deepEqual((await as("hub", "POST", { action: "enable", id: hostedPool })).json.disabled, []);
  assert.deepEqual((await as("owner", "PUT", { disabled: [hostedPool] })).json.disabled, [hostedPool]);
  res = await modesAs("owner");
  assert.deepEqual(res.json.modes, { [direct]: "manual-only", [hostedPool]: "off" });
  assert.deepEqual(res.json.modelModes, modelModes);
  assert.equal(JSON.parse(readFileSync(PROFILES, "utf8")).providers.other, 1);

  const lastRung = Object.fromEntries(modelRows().map(r => [r.id, r.id === top.id ? "active" : "manual-only"]));
  assert.equal((await modesAs("owner", "POST", { modes: {}, modelModes: lastRung })).status, 200);
  const saved = readFileSync(PROFILES, "utf8");
  res = await modesAs("owner", "POST", modelTarget(top.id, "off"));
  assert.equal(res.status, 400, res.text);
  assert.match(res.json.error, /At least one auto-routable model must remain active/);
  assert.equal(readFileSync(PROFILES, "utf8"), saved);
  for (const method of ["POST", "PUT"]) {
    const legacy = await as("owner", method, { disabled: [direct] });
    assert.equal(legacy.status, 400, legacy.text);
    assert.match(legacy.json.error, /At least one auto-routable model must remain active/);
    assert.equal(readFileSync(PROFILES, "utf8"), saved);
  }
});

test("vs provider mode, list and binary aliases show configured and effective routing state", async () => {
  writeFileSync(PROFILES, JSON.stringify({ profiles: [] }));
  const cli = fileURLToPath(new URL("../cli/vs.mjs", import.meta.url));
  const run = async (...args) => (await promisify(execFile)(process.execPath, [cli, "provider", ...args], {
    env: { ...process.env, VIBESQUAD_PORT: String(port), VS_AGENT_ID: "hub", VS_AGENT_TOKEN: "t0k" },
  })).stdout;
  assert.equal(await run("mode", direct, "manual-only"), direct + ": manual-only\n");
  assert.equal(await run("mode", top.id, "active"), top.id + ": active (effective: manual-only)\n");
  assert.ok((await run("list")).includes("  " + top.id + ": active (effective: manual-only)\n"));
  assert.ok((await run("list", direct)).startsWith(direct + ": manual-only\n  "));
  assert.equal(await run("mode", top.id, "off"), top.id + ": off\n");
  assert.equal(await run("enable", direct), direct + ": active\n");
  assert.equal(await run("disable", direct), direct + ": off\n");
  assert.deepEqual((await as("worker", "GET")).json.disabled, [direct]);
  await assert.rejects(run("mode", direct, "trial"), /active, manual-only or off/);
  await assert.rejects(run("mode", "missing", "active"), /Unknown provider/);
});

test("a worker cannot seed or overwrite profiles through either API spelling", async () => {
  const original = JSON.stringify({ profiles: [], providers: { disabled: [direct] } });
  writeFileSync(PROFILES, original);
  const headers = { [AGENT_ID_HEADER]: "worker", [AGENT_TOKEN_HEADER]: "t0k" };
  for (const path of ["/api/profiles", "/__vibesquad/profiles", "/__vibesquad/profiles/diff"]) {
    const url = `http://127.0.0.1:${port}${path}`;
    assert.equal((await fetch(url, { headers })).status, 200);
    assert.equal((await fetch(url, { headers, method: "POST", body: "{}" })).status, 403);
    assert.equal(readFileSync(PROFILES, "utf8"), original);
  }
});
