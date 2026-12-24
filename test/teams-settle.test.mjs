// B6 registry settle gate (src/teams.ts teamsSettledNow): Storybook waits for it so a cold load never mounts EFI for a
// Studio Squad. A ?demo page served with no registry route (a static dist answers 404, as in the desk e2e files) settles on
// the bundled teams; a 5xx keeps the gate (and retries) in ?demo too; outside ?demo a 404 keeps the gate. The retry timer
// never keeps a Node process alive (test/deeplink-live.test.mjs hung after its last case). Each case runs in its own process
// because DEMO is read from location.search once at import.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const TEAMS = pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "teams.ts")).href;

function run(search, status) {
  const script = `
    const store = new Map();
    globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, String(v)), removeItem: (k) => void store.delete(k) };
    globalThis.location = { search: ${JSON.stringify(search)}, pathname: "/", hash: "", origin: "http://127.0.0.1" };
    globalThis.window = { addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true, location: globalThis.location };
    globalThis.document = { hidden: false, visibilityState: "visible", addEventListener() {}, documentElement: { dataset: {}, style: { setProperty() {} } } };
    let reads = 0;
    globalThis.fetch = async (url) => { if (String(url).includes("/api/teams")) reads++; return { ok: ${status} < 300, status: ${status}, json: async () => ({}) }; };
    const realSetInterval = globalThis.setInterval;
    globalThis.setInterval = (...a) => { const t = realSetInterval(...a); t.unref?.(); return t; };
    const teams = await import(${JSON.stringify(TEAMS)});
    await new Promise((r) => setTimeout(r, 50));
    console.log(JSON.stringify({ settled: teams.teamsSettledNow(), error: teams.teamsErrorNow?.() ?? null, reads }));
  `;
  const started = Date.now();
  const out = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 20_000 });
  assert.equal(out.status, 0, out.stderr);
  return { ...JSON.parse(out.stdout.trim().split("\n").at(-1)), ms: Date.now() - started };
}

test("?demo with no registry route (404) settles on the bundled teams", () => {
  const got = run("?demo=&team=vibesquad", 404);
  assert.equal(got.settled, true);
  assert.equal(got.reads, 1);
});

test("?demo with a failing registry (503) keeps the loading gate; the pending retry does not hold the process", () => {
  const got = run("?demo=1", 503);
  assert.equal(got.settled, false);
  assert.ok(got.ms < 2_500, `exited without waiting for the ${3_000} ms retry (${got.ms} ms)`);
});

test("a live page (no ?demo) keeps the gate on a 404 and exits without waiting on the retry", () => {
  const got = run("?team=vibesquad", 404);
  assert.equal(got.settled, false);
  assert.equal(got.error, true);
  assert.ok(got.ms < 2_500, `${got.ms} ms`);
});

test("teamsErrorNow: true on initial 503, false on ?demo 404, false after recovery, stays false if a later refresh fails", () => {
  const demo = run("?demo=&team=vibesquad", 404);
  assert.equal(demo.error, false);
  const fail = run("?demo=1", 503);
  assert.equal(fail.error, true);

  const script = `
    const store = new Map();
    globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, String(v)), removeItem: (k) => void store.delete(k) };
    globalThis.location = { search: "?team=vibesquad", pathname: "/", hash: "", origin: "http://127.0.0.1" };
    globalThis.window = { addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true, location: globalThis.location };
    globalThis.document = { hidden: false, visibilityState: "visible", addEventListener() {}, documentElement: { dataset: {}, style: { setProperty() {} } } };
    let mode = "fail";
    globalThis.fetch = async (url) => {
      if (mode === "fail") return { ok: false, status: 500, json: async () => ({ error: "boom" }) };
      return { ok: true, status: 200, json: async () => ({ revision: "r1", teams: [{ id: "vibesquad", name: "VibeSquad", color: "#fff", paths: [], lanes: [] }] }) };
    };
    const realSetInterval = globalThis.setInterval;
    globalThis.setInterval = (...a) => { const t = realSetInterval(...a); t.unref?.(); return t; };
    const teams = await import(${JSON.stringify(TEAMS)});
    await new Promise((r) => setTimeout(r, 40));
    const s1 = { settled: teams.teamsSettledNow(), error: teams.teamsErrorNow?.() ?? null };
    mode = "ok";
    await teams.refreshTeams();
    const s2 = { settled: teams.teamsSettledNow(), error: teams.teamsErrorNow?.() ?? null };
    mode = "fail";
    await teams.refreshTeams();
    const s3 = { settled: teams.teamsSettledNow(), error: teams.teamsErrorNow?.() ?? null };
    console.log(JSON.stringify({ s1, s2, s3 }));
  `;
  const out = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 20_000 });
  assert.equal(out.status, 0, out.stderr);
  const { s1, s2, s3 } = JSON.parse(out.stdout.trim().split("\n").at(-1));
  assert.deepEqual(s1, { settled: false, error: true });
  assert.deepEqual(s2, { settled: true, error: false });
  assert.deepEqual(s3, { settled: true, error: false });
});
