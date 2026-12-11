// B2 fix round 1: test isolation of providers.disabled (M1), model-family match (L1), the owner-only API (L3).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import test, { after } from "node:test";

const BASE = join(homedir(), ".cache", "vs-test-tmp", "mod-b2-r1");
mkdirSync(BASE, { recursive: true });
const HOME = mkdtempSync(join(BASE, "t-"));
const ROOT = mkdtempSync(join(BASE, "root-"));
after(() => { rmSync(HOME, { recursive: true, force: true }); rmSync(ROOT, { recursive: true, force: true }); });
const PROFILES = join(HOME, "profiles.json");
process.env.VIBESQUAD_HOME = HOME;
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
delete process.env.VIBESQUAD_PROFILES_PATH;
for (const k of ["VS_AGENT_ID", "VS_AGENT_TOKEN", "PASEO_AGENT_ID"]) delete process.env[k];
writeFileSync(join(ROOT, "teams.json"), JSON.stringify({ teams: [{ id: "sq", name: "Squad", paths: [], lanes: [{ id: "sq", hub: true }] }] }));

const { isProviderOverQuota, isProfileDisabled, pickRoleProfile, readDisabledList, resetDisabledCache, resolveProfileWithFailover } = await import("../server/provider-failover.mjs");
const { AGENT_ID_HEADER, AGENT_TOKEN_HEADER, getLocalToken } = await import("../server/auth.mjs");
const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");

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
  const agyGemini = { name: "Lead - Gemini", role: "lead", provider: "antigravity-cli", model: "gemini-3.8-pro" };
  assert.equal(isProfileDisabled(agyClaude, opts), true);
  assert.equal(isProfileDisabled(agyGemini, opts), false);
  assert.equal(pickRoleProfile([agyClaude, agyGemini], "lead", "", opts)?.name, "Lead - Gemini");
  const fo = resolveProfileWithFailover(agyClaude, [agyClaude, agyGemini], [], opts);
  assert.equal(fo.failedOver, true);
  assert.equal(fo.profile.name, "Lead - Gemini");
});

async function listen(api) {
  const srv = http.createServer((req, res) => api(req, res, () => { res.statusCode = 404; res.end("no"); }));
  const port = await new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
  after(() => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }));
  return port;
}
const port = await listen(createVibesquadMiddleware(ROOT));
const agentPort = await listen(createVibesquadMiddleware(ROOT, { verifyAgent: async ({ id }) => ({ id, team: "sq", lane: "sq", role: "lead", overlord: true }) }));
async function as(who, method, body) {
  const headers = who === "owner" ? { "x-vibesquad-token": getLocalToken() } : who === "agent" ? { [AGENT_ID_HEADER]: "probe-lead", [AGENT_TOKEN_HEADER]: "t0k" } : {};
  if (body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(`http://127.0.0.1:${who === "agent" ? agentPort : port}/__vibesquad/providers/disabled`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, text, json };
}

test("L3: /__vibesquad/providers/disabled: agent 403, non-array 400, all providers 400, owner write keeps other keys", async () => {
  mkdirSync(HOME, { recursive: true });
  writeFileSync(PROFILES, JSON.stringify({ profiles: [{ name: "X", provider: "claude" }], providers: { other: 1 }, keep: "me" }));
  const before = readFileSync(PROFILES, "utf8");
  assert.equal((await as("agent", "POST", { disabled: ["claude"] })).status, 403);
  assert.equal((await as("read-only", "POST", { disabled: ["claude"] })).status, 403);
  assert.equal(readFileSync(PROFILES, "utf8"), before, "untouched by refused writes");
  const bad = await as("owner", "POST", { disabled: "claude" });
  assert.equal(bad.status, 400, bad.text);
  const { PROVIDER_IDS } = await import("../server/provider-registry.mjs");
  const all = await as("owner", "POST", { disabled: [...PROVIDER_IDS] });
  assert.equal(all.status, 400, all.text);
  assert.match(all.json.error, /every provider/);
  assert.equal(readFileSync(PROFILES, "utf8"), before, "untouched by refused writes");
  const ok = await as("owner", "POST", { disabled: ["Claude"] });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(ok.json.disabled, ["claude"]);
  const doc = JSON.parse(readFileSync(PROFILES, "utf8"));
  assert.deepEqual(doc.providers, { other: 1, disabled: ["claude"] });
  assert.equal(doc.keep, "me");
  assert.equal(doc.profiles.length, 1);
  assert.deepEqual((await as("read-only", "GET")).json.disabled, ["claude"]);
});
