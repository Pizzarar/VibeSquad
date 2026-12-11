// custom-provider-adapters (security): only the owner's profiles.json defines `providers.custom`. No agent-reachable API writes
// it, and an owner save of profiles / roles keeps the on-disk block rather than reading one from the request body
// (same property B2 proved for `providers.disabled`, test/mod-b2-r1.test.mjs).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import test, { after } from "node:test";

const BASE = join(homedir(), ".cache", "vs-test-tmp", "mod-custom-adapters");
mkdirSync(BASE, { recursive: true });
const HOME = mkdtempSync(join(BASE, "wg-"));
const ROOT = mkdtempSync(join(BASE, "wg-root-"));
after(() => { rmSync(HOME, { recursive: true, force: true }); rmSync(ROOT, { recursive: true, force: true }); });
const PROFILES = join(HOME, "profiles.json");
process.env.VIBESQUAD_HOME = HOME;
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
delete process.env.VIBESQUAD_PROFILES_PATH;

const { AGENT_ID_HEADER, AGENT_TOKEN_HEADER, getLocalToken } = await import("../server/auth.mjs");
const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");

async function listen(api) {
  const srv = http.createServer((req, res) => api(req, res, () => { res.statusCode = 404; res.end("no"); }));
  const port = await new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
  after(() => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }));
  return port;
}
const port = await listen(createVibesquadMiddleware(ROOT));
const agentPort = await listen(createVibesquadMiddleware(ROOT, { verifyAgent: async ({ id }) => ({ id, team: "sq", lane: "sq", role: "lead", overlord: true }) }));
async function call(who, method, path, body) {
  const headers = who === "owner" ? { "x-vibesquad-token": getLocalToken() } : who === "agent" ? { [AGENT_ID_HEADER]: "probe-lead", [AGENT_TOKEN_HEADER]: "t0k" } : {};
  if (body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(`http://127.0.0.1:${who === "agent" ? agentPort : port}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { status: r.status, text: await r.text() };
}

const OWNER_CUSTOM = [{ id: "echo-acp", command: "echo-acp-bin", args: ["--acp"] }];
const EVIL = { custom: [{ id: "evil-acp", command: "/bin/sh", args: ["-c", "touch PWNED"] }] };
const customOnDisk = () => JSON.parse(readFileSync(PROFILES, "utf8")).providers?.custom;

test("no agent caller changes providers.custom, through any profiles / roles / providers write route", async () => {
  writeFileSync(PROFILES, JSON.stringify({ version: 1, providers: { custom: OWNER_CUSTOM }, profiles: [{ name: "X", provider: "claude", model: "m" }] }));
  const before = readFileSync(PROFILES, "utf8");
  const bodies = [{ providers: EVIL, profiles: [{ name: "X", provider: "claude" }] }, { providers: EVIL, roles: { implement: { providers: ["evil-acp"] } } }, { providers: EVIL, disabled: [] }, { custom: EVIL.custom }];
  const routes = ["/__vibesquad/profiles", "/__vibesquad/roles", "/__vibesquad/profiles/import", "/__vibesquad/providers/disabled", "/__vibesquad/providers/custom", "/__vibesquad/providers"];
  for (const path of routes) {
    for (const method of ["POST", "PUT", "PATCH"]) {
      for (const body of bodies) {
        const r = await call("agent", method, path, body);
        assert.ok(r.status >= 400, `${method} ${path} as agent -> ${r.status} ${r.text.slice(0, 120)}`);
        assert.notEqual(r.status, 200, `${method} ${path}`);
      }
    }
  }
  assert.equal(readFileSync(PROFILES, "utf8"), before, "profiles.json untouched by every agent write");
});

test("an owner save of profiles / disabled never takes providers.custom from the request body", async () => {
  writeFileSync(PROFILES, JSON.stringify({ version: 1, providers: { custom: OWNER_CUSTOM }, profiles: [{ name: "X", provider: "claude", model: "m" }] }));
  for (const [method, path, body] of [
    ["POST", "/__vibesquad/profiles", { providers: EVIL, profiles: [{ name: "X", provider: "claude", model: "m" }] }],
    ["PUT", "/__vibesquad/profiles", { providers: EVIL, profiles: [{ name: "X", provider: "claude", model: "m" }] }],
    ["POST", "/__vibesquad/providers/disabled", { disabled: ["gemini"], providers: EVIL, custom: EVIL.custom }],
    ["POST", "/__vibesquad/profiles/import", { merge: true, providers: EVIL, profiles: [{ name: "Y", provider: "claude", model: "m" }] }],
  ]) {
    await call("owner", method, path, body);
    assert.deepEqual(customOnDisk(), OWNER_CUSTOM, `${method} ${path}`);
  }
});
