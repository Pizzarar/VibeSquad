import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  promotePreferenceToStudio, readPreferences, recordPreferenceFeedback, resolveEffectivePreferences, setPreference,
} from "../server/preferences.mjs";

const owner = { kind: "owner", id: "owner" };
const scratch = () => mkdtempSync(join(tmpdir(), "vs-pref-"));
const style = { key: "menu.theme", category: "visual", value: "dark" };
const blocked = { status: 403, code: "CONSTRAINT_NON_WEAKENING" };
const projectFile = dir => join(dir, "preferences", "projects", "alpha.json");

test("learning requires consecutive corrections and accepts, explicit owner choices persist", () => {
  const dir = scratch();
  const feedback = outcome => recordPreferenceFeedback("alpha", { ...style, outcome }, owner, dir).preference;
  assert.equal(feedback("correction").mode, "auto");
  assert.equal(feedback("accept").consecutiveCorrections, 0);
  assert.equal(feedback("correction").consecutiveAccepts, 0);
  const learned = feedback("correction");
  assert.equal(learned.source, "learned");
  assert.equal(learned.mode, "ask-first");
  feedback("accept");
  feedback("accept");
  feedback("correction");
  feedback("accept");
  assert.equal(feedback("accept").mode, "ask-first");
  assert.equal(feedback("accept").mode, "auto");
  for (const source of ["owner", "convention"]) {
    setPreference("project", { ...style, mode: "ask-first", source }, owner, "alpha", dir);
    for (let i = 0; i < 4; i++) assert.equal(feedback("accept").mode, "ask-first");
  }
});

test("project overrides studio, promotion reports conflicts before changing studio", () => {
  const dir = scratch();
  setPreference("studio", style, owner, undefined, dir);
  const local = { ...style, value: { color: "pink" } };
  setPreference("project", local, owner, "alpha", dir);
  setPreference("project", { ...local, mode: "ask-first" }, owner, "beta", dir);
  setPreference("project", style, owner, "gamma", dir);
  assert.deepEqual(resolveEffectivePreferences("alpha", dir).preferences[0].value, local.value);
  const promote = force => promotePreferenceToStudio("alpha", style.key, { force }, owner, dir);
  assert.throws(() => promote(false), error => {
    assert.equal(error.status, 409);
    assert.equal(error.code, "PREFERENCE_PROMOTION_CONFLICT");
    assert.deepEqual(error.conflicts.map(c => c.teamId), ["beta", "gamma"]);
    return true;
  });
  assert.equal(readPreferences("studio", undefined, dir).preferences[0].value, style.value);
  promote(true);
  assert.deepEqual(readPreferences("studio", undefined, dir).preferences[0].value, local.value);
  assert.equal(resolveEffectivePreferences("gamma", dir).preferences[0].value, style.value);
});

for (const category of ["authority", "credential-protection", "safety", "custom"]) {
  test(category + " floors survive local and studio edits, forced promotion, feedback and tampering", () => {
    const dir = scratch();
    const input = { key: "policy", category, mode: "require-owner", value: true,
      ...(category === "custom" ? { protected: true } : {}) };
    const set = (scope, patch) => setPreference(scope, { ...input, ...patch }, owner, "alpha", dir);
    assert.equal(set("studio").preference.protected, true);
    set("project", { source: "learned" });
    for (const scope of ["studio", "project"]) {
      for (const patch of [{ mode: "ask-first" }, { protected: false }, { value: false }, { category: "visual", value: null }]) {
        assert.throws(() => set(scope, patch), blocked);
      }
    }
    for (const outcome of ["correction", "correction", "accept", "accept", "accept"]) {
      const { preference } = recordPreferenceFeedback("alpha", { ...input, outcome }, owner, dir);
      assert.equal(preference.mode, "require-owner");
    }
    const doc = readPreferences("project", "alpha", dir);
    Object.assign(doc.preferences[0], { mode: "auto", category: "visual", protected: false, value: false });
    writeFileSync(projectFile(dir), JSON.stringify(doc));
    const effective = resolveEffectivePreferences("alpha", dir).preferences[0];
    assert.equal(effective.mode, "require-owner");
    assert.equal(effective.value, true);
    assert.equal(effective.protected, true);
    assert.throws(() => promotePreferenceToStudio("alpha", input.key, { force: true }, owner, dir), blocked);
  });
}

test("protection introduced in either scope applies to both records on the next project edit", () => {
  for (const scope of ["project", "studio"]) {
    const dir = scratch();
    const other = scope === "studio" ? "project" : "studio";
    setPreference(scope, { ...style, protected: true }, owner, "alpha", dir);
    const strict = { ...style, mode: "require-owner" };
    setPreference(other, strict, owner, "alpha", dir);
    assert.throws(() => setPreference("project", { ...style, mode: "ask-first" }, owner, "alpha", dir), blocked);
  }
});

test("feedback cannot relax a learned protected preference or change an enabled floor", () => {
  const dir = scratch();
  const policy = { key: "approve", category: "authority", value: true };
  const record = (outcome, value = true) => recordPreferenceFeedback("alpha", { ...policy, outcome, value }, owner, dir);
  record("correction");
  assert.equal(record("correction").preference.mode, "ask-first");
  for (let i = 0; i < 3; i++) assert.equal(record("accept").preference.mode, "ask-first");
  assert.throws(() => record("correction", false), blocked);
});

test("numeric caps combine independently from mode and cannot be cleared", () => {
  const dir = scratch();
  const cap = { key: "max", category: "safety", value: 10, mode: "ask-first" };
  setPreference("studio", cap, owner, undefined, dir);
  setPreference("project", { ...cap, value: 8, mode: "require-owner" }, owner, "alpha", dir);
  for (const value of [9, 11, false, null, "unlimited"]) {
    assert.throws(() => setPreference("project", { ...cap, value, mode: "require-owner" }, owner, "alpha", dir), blocked);
  }
  setPreference("studio", { ...cap, value: 6 }, owner, undefined, dir);
  const entry = resolveEffectivePreferences("alpha", dir).preferences[0];
  assert.equal(entry.mode, "require-owner");
  assert.equal(entry.value, 6);
});

test("invalid identifiers, values and non-owner writes are refused", () => {
  const dir = scratch();
  for (const team of ["..", "a..b", "a/b", "a\\b", "", undefined, 42]) {
    assert.throws(() => readPreferences("project", team, dir), { status: 400 });
    assert.throws(() => setPreference("project", style, owner, team, dir), { status: 400 });
  }
  for (const patch of [{ key: "../" }, { key: "x".repeat(129) }, { category: "a".repeat(65) },
    { value: undefined }, { value: [] }, { value: { bad: Infinity } }, { value: "a".repeat(16385) },
    { mode: "invalid" }, { source: "invalid" }]) {
    assert.throws(() => setPreference("project", { ...style, ...patch }, owner, "alpha", dir), { status: 400 });
  }
  assert.throws(() => setPreference("project", style, { kind: "agent" }, "alpha", dir), { status: 403 });
});

test("corrupt or linked stores fail closed on reads and writes", () => {
  for (const target of ["preferences", "projects", "file", "corrupt", "studio"]) {
    const dir = scratch();
    const prefs = join(dir, "preferences");
    const projects = join(prefs, "projects");
    const file = projectFile(dir);
    const studio = target === "studio";
    if (target === "preferences") symlinkSync(scratch(), prefs, "junction");
    else if (target === "projects") {
      mkdirSync(prefs);
      symlinkSync(scratch(), projects, "junction");
    } else {
      mkdirSync(projects, { recursive: true });
      if (target === "file") symlinkSync(join(dir, "absent"), file);
      else writeFileSync(studio ? join(prefs, "studio.json") : file, "{");
    }
    assert.equal(readPreferences(studio ? "studio" : "project", "alpha", dir).unreadable, true);
    assert.equal(resolveEffectivePreferences("alpha", dir).unreadable, true);
    assert.throws(() => setPreference("project", style, owner, "alpha", dir), { code: "PREFERENCES_UNREADABLE" });
    if (target === "corrupt") assert.equal(readFileSync(file, "utf8"), "{");
  }
});

const root = scratch();
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
process.env.VIBESQUAD_TEAMS_FILE = join(root, "teams.json");
writeFileSync(process.env.VIBESQUAD_TEAMS_FILE, JSON.stringify({ teams: [{ id: "alpha", name: "Alpha", paths: [] }] }));
const { createPairCode, getLocalToken, redeemPairCode } = await import("../server/auth.mjs");
const { createVibesquadMiddleware, agentWriteAllowed, testerRouteAllowed, playtestRouteAllowed } = await import("../server/vibesquad-api.mjs");
const middleware = createVibesquadMiddleware(root, {
  verifyAgent: async ({ id, token }) => token === "good" ? { id, team: "alpha", lane: "ui", role: id } : null,
});
const server = http.createServer((req, res) => middleware(req, res, () => res.writeHead(404).end()));
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
after(() => new Promise(resolve => server.close(resolve)));
const route = "/__vibesquad/preferences";
const base = `http://127.0.0.1:${server.address().port}${route}`;
const headers = { "x-vibesquad-token": getLocalToken() };
const agent = { "x-vs-agent-id": "worker", "x-vs-agent-token": "good" };

async function request(path, status, body, caller = headers) {
  const res = await fetch(base + path, {
    method: body ? "POST" : "GET", headers: { ...caller, "content-type": "application/json" },
    body: body && JSON.stringify({ team: "alpha", ...body }),
  });
  const result = await res.json();
  assert.equal(res.status, status, JSON.stringify(result).slice(0, 300));
  return result;
}

test("API binds agent reads to team, denies testers and restricts every write to owner", async () => {
  const paired = await redeemPairCode({ rawCode: createPairCode(undefined, null, { role: "bug-tester", allowedTeams: ["alpha"] }) });
  assert.equal(paired.state, "paired");
  const tester = { authorization: `Bearer ${paired.token}` };
  await request("", 200, style);
  assert.equal((await request("?team=alpha", 200, undefined, agent)).preferences[0].value, style.value);
  await request("?team=beta&scope=studio", 403, undefined, agent);
  for (const caller of [tester, {}, { ...tester, ...agent }]) await request("?team=alpha", 403, undefined, caller);
  for (const path of ["", "/promote", "/feedback"]) {
    assert.equal(agentWriteAllowed(route + path), false);
    for (const method of ["GET", "POST"]) {
      assert.equal(testerRouteAllowed(method, route + path), false);
      assert.equal(playtestRouteAllowed(method, route + path), false);
    }
    for (const caller of [agent, tester]) await request(path, 403, { ...style, actor: owner }, caller);
  }
  await request("/feedback", 200, { ...style, outcome: "correction" });
  await request("", 200, { ...style, team: "beta", value: "light" });
  const conflict = await request("/promote", 409, style);
  assert.equal(conflict.code, "PREFERENCE_PROMOTION_CONFLICT");
  assert.equal(conflict.conflicts[0].teamId, "beta");
  await request("/promote", 200, { ...style, force: true });
  const auth = { key: "auth", category: "authority", value: true };
  await request("", 200, { ...auth, value: false });
  await request("", 200, { ...auth, scope: "studio" });
  assert.equal((await request("/promote", 403, { ...auth, force: true })).code, blocked.code);
});

test("CLI set, list, show and promote use authenticated server routes", async () => {
  const cli = fileURLToPath(new URL("../cli/vs.mjs", import.meta.url));
  const run = async (...args) => (await promisify(execFile)(process.execPath, [cli, "pref", ...args, "--team", "alpha"], {
    cwd: root, env: { ...process.env, VIBESQUAD_PORT: String(server.address().port) }, timeout: 10000,
  })).stdout;
  const result = JSON.parse(await run("set", "size", "--category", "visual", "--value", "4", "--mode", "ask-first", "--json"));
  assert.equal(result.preference.value, 4);
  assert.match(await run("list", "--scope", "project"), /size .*ask-first/);
  assert.equal(JSON.parse(await run("show", "size", "--json")).preference.key, "size");
  assert.match(await run("promote", "size", "--force"), /size/);
  assert.match(await run("list", "--scope", "studio"), /size/);
});
