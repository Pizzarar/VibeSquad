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
async function as(who, method, body, token = "t0k") {
  const headers = who === "owner" ? { "x-vibesquad-token": getLocalToken() }
    : who === "tester" ? { authorization: `Bearer ${tester.token}` }
    : agents[who] ? { [AGENT_ID_HEADER]: who, [AGENT_TOKEN_HEADER]: token } : {};
  if (body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(`http://127.0.0.1:${port}/__vibesquad/providers/disabled`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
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
  assert.equal(fo.profile.model, GEMINI_TOP_MODEL);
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
  const ok = await as("owner", "POST", { disabled: ["Claude"] });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(ok.json.disabled, ["claude"]);
  const doc = JSON.parse(readFileSync(PROFILES, "utf8"));
  assert.deepEqual(doc.providers, { other: 1, disabled: ["claude"], modes: { claude: "off" } });
  assert.equal(doc.keep, "me");
  assert.equal(doc.profiles.length, 1);
  assert.deepEqual((await as("read-only", "GET")).json.disabled, ["claude"]);
  assert.equal((await as("tester", "GET")).status, 403);
  assert.equal((await as("worker", "GET")).status, 200);
  const hub = await as("hub", "PUT", { disabled: [], providers: { custom: [{ id: "ignored" }] }, who: "owner" });
  assert.equal(hub.status, 200, hub.text);
  assert.deepEqual(JSON.parse(readFileSync(PROFILES, "utf8")).providers, { other: 1 });
  assert.equal((await as("owner", "PUT", { disabled: [] })).status, 200);
  const log = readFileSync(join(HOME, "logs", "sq--sq.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(log.map(e => [e.agent, e.text]), [
    ["owner", 'providers.disabled {"who":"owner","before":[],"after":["claude"]}'],
    ["hub", 'providers.disabled {"who":"hub","before":["claude"],"after":[]}'],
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
  await assert.rejects(run("hub", "disable", "missing-provider"), /unknown provider/);
  await Promise.all([PROVIDER_IDS[0], AGY_CLAUDE_FAMILY].map(id => run("hub", "disable", id)));
  assert.deepEqual(new Set((await as("read-only", "GET")).json.disabled), new Set([PROVIDER_IDS[0], AGY_CLAUDE_FAMILY]));
  assert.equal(await run("worker", "list", AGY_CLAUDE_FAMILY), `${AGY_CLAUDE_FAMILY}: disabled\n`);
  await run("hub", "enable", AGY_CLAUDE_FAMILY);
  assert.deepEqual((await as("read-only", "GET")).json.disabled, [PROVIDER_IDS[0]]);
});

test("vs provider list reads the selected server when CLI and server profiles disagree", async () => {
  const { providerSwitchIds } = await import("../server/provider-registry.mjs");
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
  assert.ok(stdout.split("\n").includes(`${serverDisabled}: disabled`), stdout);
  assert.ok(stdout.split("\n").includes(`${localDisabled}: enabled`), stdout);
});

test("vs provider list falls back on connection failure and surfaces HTTP errors", async () => {
  const { commandProvider } = await import("../cli/vs.mjs");
  const { providerSwitchIds } = await import("../server/provider-registry.mjs");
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
  assert.equal(output, `${id}: disabled\n`);

  output = "";
  await assert.rejects(commandProvider(flags, {
    ...ctx,
    fetch: async () => new Response(null, { status: 403 }),
  }, out), { status: 403 });
  assert.equal(output, "");
});
