import assert from "node:assert/strict";
import test from "node:test";
import {
  buildHomePortfolio, DISCOVERY_AGE_MS, homeTryId, isHomeLandingEnabled, readTryHistory,
  recordTryVisit, saveTryHistory, setHomeLandingEnabled,
} from "../src/homePortfolio.ts";
import { getInboxPath, writeInboxCards } from "../server/inbox.mjs";
import { storePath } from "../server/playable-store.mjs";
import { registerVersion } from "../server/playable-versions.mjs";
import { createWork } from "../server/studio-scheduler.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { directionServer, team } from "./helpers/desk-direction.mjs";
import { ownerHeaders } from "./helpers/local-owner.mjs";

const now = Date.parse("2026-12-15T12:00:00.000Z");
const version = (versionId, age, noteCount = 0) => ({
  kind: "version", versionId, label: versionId, status: "ready", href: "https://example.org/play",
  createdAt: new Date(now - age).toISOString(), noteCount,
});
const digest = (...playable) => ({
  projects: [{ projectId: "studio", name: "Studio", playable, status: {} }],
});

test("Discovery starts after seven days and a restored build has a new Try window", t => {
  const storage = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete globalThis.localStorage;
  });
  const old = version("Old build", DISCOVERY_AGE_MS + 1);
  const edge = version("Seven days old", DISCOVERY_AGE_MS);
  const data = digest(old, edge);
  const oldId = homeTryId("studio", old);
  const portfolio = (history, at = now) => buildHomePortfolio(data, [], history, at);
  assert.deepEqual(portfolio({}).active.map(item => item.label), ["Seven days old"]);
  assert.deepEqual(portfolio({}).discovery.map(item => item.label), ["Old build"]);
  saveTryHistory("owner", recordTryVisit({}, oldId, "restoredAt", now));
  const restored = readTryHistory("owner");
  assert.deepEqual(portfolio(restored).active.map(item => item.label), ["Old build", "Seven days old"]);
  assert.deepEqual(portfolio(restored, now + DISCOVERY_AGE_MS + 1).discovery.map(item => item.label), ["Old build", "Seven days old"]);
  const opened = recordTryVisit(restored, oldId, "openedAt", now + 1);
  assert.equal(portfolio(opened).active.some(item => item.id === oldId), false);
  assert.equal(portfolio(opened, now + DISCOVERY_AGE_MS + 1).discovery.some(item => item.id === oldId), false);
});

test("opening Home on launch is an opt-in preference", t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const storage = new Map();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete globalThis.localStorage;
  });
  assert.equal(isHomeLandingEnabled(), false);
  setHomeLandingEnabled(true);
  assert.equal(isHomeLandingEnabled(), true);
  setHomeLandingEnabled(false);
  assert.equal(isHomeLandingEnabled(), false);
});

test("Home distinguishes unavailable note counts from zero and omitted counts", () => {
  const data = digest(
    version("No notes", 0),
    { kind: "storybook", label: "Storybook", href: "/?sb=studio" },
    version("Unavailable", 0, null),
    { ...version("Flagged", DISCOVERY_AGE_MS + 1, 3), noteCountUnavailable: true },
  );
  const { active, discovery } = buildHomePortfolio(data, [], {}, now);
  assert.deepEqual(active.map(row => [row.label, row.noteCount, row.noteCountUnavailable]), [
    ["No notes", 0, undefined],
    ["Storybook", 0, undefined],
    ["Unavailable", NaN, true],
  ]);
  assert.deepEqual(discovery.map(row => [row.label, row.noteCount, row.noteCountUnavailable]), [
    ["Flagged", NaN, true],
  ]);
});

test("portfolio digest counts only playtest notes for the matching build and Decide uses open owner decisions", async t => {
  const { base, home } = await directionServer(t);
  const project = team.id;
  const opts = { homeDir: home };
  const { versionId } = await registerVersion({ project, kind: "ref", commit: "abc1234", label: "Build" }, opts);
  const { versionId: otherId } = await registerVersion({ project, kind: "ref", commit: "abc1235", label: "Other" }, opts);
  const file = storePath(project, "versions", opts);
  const state = JSON.parse(readFileSync(file, "utf8"));
  const build = state.versions.find(item => item.versionId === versionId);
  build.createdAt = new Date(now - DISCOVERY_AGE_MS - 1000).toISOString();
  build.status = "ready";
  build.meta = { playtestUrl: "https://example.org/build" };
  writeFileSync(file, JSON.stringify(state));
  const report = (id, intent, teamId = project, version = versionId) => ({
    id, source: "alpha-tester", testerDeviceId: "alpha", intent, teamId, telemetry: { versionId: version },
  });
  writeInboxCards([
    report("idea-1", "note"),
    { ...report("idea-2", "note"), source: "owner-playtest", testerDeviceId: undefined, ownerPlaytest: true },
    report("idea-3", "apply"),
    report("idea-4", "note", "other"),
    report("idea-5", "note", project, otherId),
  ], home);
  await createWork({ project, lane: "design", kind: "deliver", state: "active" }, opts);
  await createWork({ project, lane: "design", kind: "deliver", state: "held" }, opts);

  const get = async query => {
    const response = await fetch(base + "/__vibesquad/return?" + query, { headers: ownerHeaders() });
    assert.equal(response.status, 200);
    return response.json();
  };
  const json = await get("portfolio=1");
  const card = json.projects.find(item => item.projectId === project);
  assert.equal(card.playable.find(item => item.versionId === versionId).noteCount, 2);
  assert.equal(card.playable.find(item => item.versionId === otherId).noteCount, 1);
  assert.equal(card.status.running, true);
  assert.equal(card.status.held, true);
  const ordinary = await get("since=" + encodeURIComponent(new Date(now).toISOString()));
  assert.equal(ordinary.projects[0].playable.some(item => item.versionId === versionId), false);
  const ownerDecision = { id: "needs-owner", ask: "Apply the playtest change?", squad: project };
  const result = buildHomePortfolio(json, [ownerDecision], {}, now - 2000);
  assert.deepEqual(result.decide, [ownerDecision]);
  assert.deepEqual(result.active.map(item => [item.label, item.noteCount]), [["Build", 2]]);

  const inboxPath = getInboxPath(home);
  const savedInbox = readFileSync(inboxPath);
  writeFileSync(inboxPath, "{damaged");
  const damaged = buildHomePortfolio(await get("portfolio=1"), [ownerDecision], {}, now - 2000);
  assert.deepEqual(damaged.active.map(item => [item.label, item.noteCount, item.noteCountUnavailable]), [
    ["Build", NaN, true],
  ]);
  writeFileSync(inboxPath, savedInbox);
  const repaired = buildHomePortfolio(await get("portfolio=1"), [ownerDecision], {}, now - 2000);
  assert.deepEqual(repaired.active.map(item => [item.label, item.noteCount, item.noteCountUnavailable]), [
    ["Build", 2, undefined],
  ]);
});
