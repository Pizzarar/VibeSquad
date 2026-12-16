import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { normalizeQuietHours, quietHoursRefusal } from "../server/quiet-hours.mjs";
import { buildReturnDigest, keptBuildingOvernight } from "../server/return-digest.mjs";
import { withKeepBuildingTeam } from "../server/teams-file.mjs";
import * as allocator from "../server/studio-allocator.mjs";
import { directionServer, team } from "./helpers/desk-direction.mjs";
import { ownerHeaders } from "./helpers/local-owner.mjs";

const backend = { listAgents: async () => [] };
const read = file => JSON.parse(readFileSync(file, "utf8"));
async function setup(t) {
  const { home, file, base } = await directionServer(t, { backend });
  const settings = join(home, "settings.json");
  const put = (body, id = "studio", headers = ownerHeaders()) => fetch(base + "/__vibesquad/teams/" + id + "/keep-building", {
    method: "PUT", headers, body: JSON.stringify(body),
  });
  const get = async () => (await fetch(base + "/__vibesquad/leave", { headers: ownerHeaders() })).json();
  return { home, file, settings, put, get };
}

test("only owners can toggle an existing Squad with a single boolean", async t => {
  const { file, settings, put } = await setup(t);
  const before = readFileSync(file, "utf8");
  for (const headers of [{}, { "x-vs-agent-id": "rn-test", "x-vs-agent-token": "fixture" }]) {
    assert.equal((await put({ enabled: true }, "studio", headers)).status, 403);
  }
  for (const body of [null, [], true, {}, { enabled: "true" }, { enabled: true, runner: {} }, { enabled: true, autonomy: "build" }]) {
    assert.equal((await put(body)).status, 400);
  }
  assert.equal((await put({ enabled: true }, "missing")).status, 404);
  assert.equal(existsSync(settings), false);
  assert.equal(readFileSync(file, "utf8"), before);
});

test("ON seeds only unset autonomy and retains implicit efi, OFF removes only its target", async t => {
  const { file, settings, put, get } = await setup(t);
  const direction = { priority: "park", hold: { by: "owner", at: "2026-12-15T18:00:00Z" }, polishStopped: true };
  const registry = { teams: [{ ...team, direction }, { id: "efi" }], extra: true };
  writeFileSync(file, JSON.stringify(registry));
  const digest = await get();
  assert.equal(digest.autonomyLive, allocator.AUTONOMY_LIVE === true);
  assert.equal(digest.quietHours.start, "04:00");
  assert.equal(digest.quietHours.end, "12:00");
  assert.deepEqual(digest.projects.map(p => p.keepBuilding), [false, true]);
  for (const enabled of [true, true, false]) {
    assert.equal((await put({ enabled })).status, 200);
    assert.deepEqual(read(settings), { runner: { quietHours: { exemptSquads: enabled ? ["efi", "studio"] : ["efi"] } } });
    assert.deepEqual(read(file), { ...registry, teams: [{ ...team, direction: { ...direction, autonomy: "build" } }, { id: "efi" }] });
    assert.equal((await get()).projects[0].keepBuilding, enabled);
    const refused = quietHoursRefusal({ squad: "studio", file: settings, nowMs: Date.parse("2026-12-16T05:00Z"), processEnv: {} });
    assert.equal(!!refused, !enabled);
  }
});

test("removing default efi persists an explicit empty list and never reintroduces it", async t => {
  const { file, settings, put } = await setup(t);
  writeFileSync(file, JSON.stringify({ teams: [team, { id: "efi" }] }));
  assert.equal((await put({ enabled: false }, "efi")).status, 200);
  assert.deepEqual(read(settings).runner.quietHours.exemptSquads, []);
  assert.equal((await put({ enabled: true })).status, 200);
  assert.deepEqual(read(settings).runner.quietHours.exemptSquads, ["studio"]);
});

test("parallel toggles preserve raw owner settings, other exemptions and existing autonomy", async t => {
  const { file, settings, put } = await setup(t);
  const original = { teams: [{ ...team, direction: { autonomy: "leave" } }, { id: "garden", direction: { autonomy: "health" } }] };
  writeFileSync(file, JSON.stringify(original));
  const config = { remote: { enabled: false }, other: 7, runner: { unknown: [1], quietHours: {
    start: "21:30", end: "03:15", enabled: false, until: null, future: {}, exemptSquads: [" Other ", "STUDIO", "studio"],
  } } };
  writeFileSync(settings, "\uFEFF" + JSON.stringify(config));
  const responses = await Promise.all([put({ enabled: false }), put({ enabled: true }, "garden")]);
  assert.deepEqual(responses.map(r => r.status), [200, 200]);
  config.runner.quietHours.exemptSquads = [" Other ", "garden"];
  assert.deepEqual(read(settings), config);
  assert.equal((await put({ enabled: true })).status, 200);
  assert.deepEqual(read(file), original);
});

test("unreadable settings refuse the toggle without losing either file's data", async t => {
  const { file, settings, put, get } = await setup(t);
  const original = readFileSync(file, "utf8");
  for (const text of ["{", "null", "[]", '{"runner":false}', '{"runner":{"quietHours":{"exemptSquads":1}}}']) {
    writeFileSync(settings, text);
    assert.equal((await put({ enabled: true })).status, 503);
    assert.equal(readFileSync(settings, "utf8"), text);
    assert.equal(readFileSync(file, "utf8"), original);
    assert.equal((await get()).projects[0].keepBuilding, null);
  }
});

test("a failed settings commit rolls back the seeded autonomy under the lock", async t => {
  const { home, file } = await setup(t);
  const original = read(file);
  await assert.rejects(withKeepBuildingTeam(home, "studio", true, () => () => {
    assert.equal(read(file).teams[0].direction.autonomy, "build");
    throw new Error("rename failed");
  }), /rename failed/);
  assert.deepEqual(read(file), original);
});

test("Return remembers a previous overnight exemption even after OFF", async t => {
  const { settings, home, put } = await setup(t);
  const now = Date.now();
  const start = new Date(now - 3_600_000).toISOString().slice(11, 16);
  const end = new Date(now + 3_600_000).toISOString().slice(11, 16);
  writeFileSync(settings, JSON.stringify({ runner: { quietHours: { start, end, until: null, exemptSquads: ["studio"] } } }));
  assert.equal((await put({ enabled: false })).status, 200);
  const digest = await buildReturnDigest({ rootDir: home, homeDir: home, backend, now: Date.now() + 1000 });
  assert.equal(digest.projects[0].status.keptBuildingOvernight, true);
  const { config } = normalizeQuietHours({ start: "23:30", end: "03:00", until: null, exemptSquads: ["studio"] });
  const check = (from, to, entries = []) => keptBuildingOvernight(config, "studio", entries, Date.parse(from), Date.parse(to));
  assert.equal(check("2026-12-15T23:00Z", "2026-12-16T09:00Z"), true);
  assert.equal(check("2026-12-16T03:00Z", "2026-12-16T09:00Z"), false);
  assert.equal(check("2026-12-15T23:00Z", "2026-12-16T09:00Z",
    [{ ts: "2026-12-16T08:00Z", agent: "desk", type: "metric", text: "keep-building:on" }]), false);
});
