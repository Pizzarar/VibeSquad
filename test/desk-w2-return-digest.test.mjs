import { latestContextBuild } from "../src/contextChipLogic.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { registerEvidence } from "../server/evidence.mjs";
import { recordJudgment } from "../server/judgments.mjs";
import { registerVersion, markVersionPlayed, updateReviewPosition } from "../server/playable-versions.mjs";
import { storePath } from "../server/playable-store.mjs";
import { buildReturnDigest } from "../server/return-digest.mjs";
import { recordWorkSpend, setStudioCaps } from "../server/studio-allocator.mjs";
import { createWork } from "../server/studio-scheduler.mjs";
import { directionServer, team } from "./helpers/desk-direction.mjs";
import { ownerHeaders } from "./helpers/local-owner.mjs";

test("owner return digest groups recent changes and includes playable versions, decisions and current status", async t => {
  const { home, file, base } = await directionServer(t);
  const studio = { ...team, direction: { hold: { at: new Date().toISOString(), by: "owner" } } };
  const garden = { id: "garden", name: "Garden", paths: [], lanes: [], playtestUrl: "https://example.org/garden" };
  writeFileSync(file, JSON.stringify({ teams: [studio, garden], folders: [] }));
  const cutoff = Date.now() - 60_000;
  const since = new Date(cutoff).toISOString();
  const at = offset => new Date(cutoff + offset).toISOString();
  const entry = (offset, type, text, fields) => ({ ts: at(offset), agent: "fixture", lane: "design", type, text, ...fields });
  const writeLog = (project, entries) => {
    mkdirSync(join(home, "teams", project), { recursive: true });
    writeFileSync(join(home, "teams", project, "log.jsonl"), entries.map(row => JSON.stringify(row)).join("\n") + "\n");
  };
  writeLog("studio", [
    entry(-1000, "done", "PASS old plan docs/PLAN_OLD.md"),
    entry(0, "merge", "Merged at boundary docs/PLAN_BOUNDARY.md"),
    entry(1, "done", "PASS level handoff", { plan: "docs/PLAN_LEVEL.md", pass: true }),
    entry(2, "done", "PASS controls plan=docs/PLAN_CONTROLS.md"),
    entry(3, "decision", "Merged level changes", { refs: ["plan:docs/PLAN_LEVEL.md"] }),
    entry(4, "needs-you", "Approve level?"),
    entry(5, "needs-you", "Choose controls?"),
  ]);
  writeLog("garden", [entry(6, "needs-you", "Choose garden layout?")]);

  const options = { homeDir: home };
  const old = await registerVersion({ project: "studio", kind: "ref", commit: "abc1234", label: "Old build" }, options);
  const fresh = await registerVersion({ project: "studio", kind: "ref", commit: "abc1235", label: "Level preview" }, options);
  const versionsFile = storePath("studio", "versions", options);
  const { readFileSync } = await import("node:fs");
  const store = JSON.parse(readFileSync(versionsFile, "utf8"));
  store.versions.find(version => version.versionId === old.versionId).createdAt = at(0);
  writeFileSync(versionsFile, JSON.stringify(store));
  await markVersionPlayed("studio", fresh.versionId, options);
  await updateReviewPosition("studio", { reviewPosition: { cursor: "Level 2" }, contextRefs: ["thread:one"] }, options);
  const { evidenceId } = await registerEvidence({
    project: "studio", versionId: fresh.versionId, kind: "playable", uri: "https://example.org/level",
  }, options);
  const { judgmentId } = await recordJudgment({
    project: "studio", versionId: fresh.versionId, kind: "reject", objectRef: "scene:level",
  }, options);
  await createWork({ project: "studio", lane: "design", kind: "deliver", state: "blocked" }, options);

  const url = `${base}/__vibesquad/return?since=${encodeURIComponent(since)}`;
  const response = await fetch(url, { headers: ownerHeaders() });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control"), /no-store/);
  const digest = await response.json();
  assert.equal(digest.since, since);
  assert.deepEqual(digest.projects.map(project => project.projectId), ["studio", "garden"]);
  const [first, second] = digest.projects;
  assert.deepEqual(first.decisions, { openCount: 2, recentCount: 2 });
  assert.deepEqual(second.decisions, { openCount: 1, recentCount: 1 });
  assert.deepEqual(first.changes.map(group => [group.plan, group.entries.map(entry => entry.kind)]), [
    ["docs/PLAN_LEVEL.md", ["merge", "pass"]], ["docs/PLAN_CONTROLS.md", ["pass"]],
  ]);
  assert.doesNotMatch(JSON.stringify(digest), /Old build|PLAN_OLD|PLAN_BOUNDARY/);
  assert.equal(first.status.held, true);
  assert.equal(first.status.blockedCount, 1);
  assert.equal(first.status.budgetTracked, false);
  assert.equal(first.status.stoppedAtBudget, null);
  assert.equal(first.status.budget, "not tracked yet");
  assert.equal(first.playable.length, 1);
  const [playable] = first.playable;
  assert.equal(playable.versionId, fresh.versionId);
  const builds = await fetch(`${base}/__vibesquad/versions?project=studio&since=${encodeURIComponent(since)}`, { headers: ownerHeaders() });
  assert.equal(builds.status, 200);
  assert.equal(latestContextBuild((await builds.json()).versions)?.versionId, playable.versionId);
  assert.equal(playable.href, "https://example.org/level");
  assert.equal(playable.reviewPosition.cursor, "Level 2");
  assert.deepEqual(playable.contextRefs, ["thread:one"]);
  assert.equal(playable.evidence[0].evidenceId, evidenceId);
  assert.equal(playable.verdicts[0].judgmentId, judgmentId);
  assert.equal(playable.rejectHistory[0].judgmentId, judgmentId);
  assert.deepEqual(second.playable, [{ kind: "playtest", label: "Playtest", href: garden.playtestUrl }]);
  const filtered = await fetch(url + "&project=garden", { headers: ownerHeaders() }).then(res => res.json());
  assert.deepEqual(filtered.projects, [second]);

  const defaults = await fetch(`${base}/__vibesquad/return?project=garden`, { headers: ownerHeaders() }).then(res => res.json());
  assert.equal(Date.parse(defaults.generatedAt) - Date.parse(defaults.since), 86_400_000);
  for (const headers of [{}, { "x-vs-agent-id": "worker", "x-vs-agent-token": "fixture" }]) {
    assert.equal((await fetch(url, { headers })).status, 403);
  }
  assert.equal((await fetch(`${base}/__vibesquad/return?since=yesterday`, { headers: ownerHeaders() })).status, 400);
});

test("return digest tracks project spend and allocator budget stops", async t => {
  const { base, file, home } = await directionServer(t, { backend: { listAgents: async () => [] } });
  writeFileSync(file, JSON.stringify({ teams: [team, { id: "garden", lanes: [] }] }));
  const opts = { homeDir: home };
  const item = await createWork({ project: "studio", lane: "design", kind: "explore" }, opts);
  const get = async () => {
    const response = await fetch(base + "/__vibesquad/return", { headers: ownerHeaders() });
    assert.equal(response.status, 200);
    return (await response.json()).projects.map(project => project.status);
  };

  await recordWorkSpend(item.workId, { usd: 12.5 }, opts);
  const [spendOnly, otherProject] = await get();
  assert.equal(spendOnly.budgetTracked, true);
  assert.equal(spendOnly.budget, "Spent $12.50");
  assert.equal(spendOnly.stoppedAtBudget, false);
  assert.equal(otherProject.budgetTracked, false);
  await setStudioCaps({ project: "garden", spendingLimit: { maxUnits: 0 } }, opts);
  const [, capOnly] = await get();
  assert.equal(capOnly.budgetTracked, true);
  assert.equal(capOnly.budget, "Cap 0 units");
  await setStudioCaps({ project: "garden", spendingLimit: null }, opts);

  await setStudioCaps({ project: "studio", spendingLimit: { maxUsd: 50 } }, opts);
  await setStudioCaps({ spendCapUsd: 100 }, opts);
  const stop = await recordWorkSpend(item.workId, { usd: 37.5 }, opts);
  assert.equal(stop.stopReason, "spend-cap");
  assert.equal(stop.state, "evidence-ready");
  const [stopped, unaffected] = await get();
  assert.equal(stopped.budgetTracked, true);
  assert.equal(stopped.budget, "Cap $50.00 · Spent $50.00");
  assert.equal(stopped.stoppedAtBudget, true);
  assert.equal(unaffected.stoppedAtBudget, false);
  const filtered = await fetch(base + "/__vibesquad/return?project=studio", { headers: ownerHeaders() });
  assert.equal((await filtered.json()).studioBudget, "Studio spent $50.00 · Studio cap $100.00");
});

test("return digest reports a project held when its scheduler work is held", async t => {
  const { home } = await directionServer(t);
  const dir = join(home, "studio-scheduler");
  mkdirSync(dir);
  const options = { homeDir: home, backend: { listAgents: async () => [] }, env: {} };
  for (const [state, expected] of [
    ["held", true], ["active", false], ["done", false], ["queued", false],
  ]) {
    writeFileSync(join(dir, "state.json"), JSON.stringify({
      work: { item: { project: "studio", state } },
    }));
    const { projects: [{ status }] } = await buildReturnDigest(options);
    assert.equal(status.held, expected, state);
  }
});

test("return digest shows a spend-cap stop only while work is held or evidence-ready", async t => {
  const { home } = await directionServer(t);
  const dir = join(home, "studio-scheduler");
  mkdirSync(dir);
  const options = { homeDir: home, backend: { listAgents: async () => [] }, env: {} };
  for (const [state, expected] of [
    ["held", true], ["evidence-ready", true], ["queued", false], ["active", false], ["done", false],
  ]) {
    writeFileSync(join(dir, "state.json"), JSON.stringify({
      config: { spendCapUsd: 50 },
      work: { item: { project: "studio", state, stopReason: "spend-cap" } },
    }));
    const { projects: [{ status }] } = await buildReturnDigest(options);
    assert.equal(status.stoppedAtBudget, expected, state);
  }
});

test("return digest tracks environment caps without a saved cap", async t => {
  const { home } = await directionServer(t);
  const options = { homeDir: home, backend: { listAgents: async () => [] } };
  for (const [env, label] of [
    [{ VS_STUDIO_SPEND_CAP_USD: " 100 " }, "Studio cap $100.00"],
    [{ VS_STUDIO_SPEND_CAP_USD: "100", VS_STUDIO_PROJECT_SPEND_CAP_USD: "75" }, "Cap $75.00"],
  ]) {
    const { projects: [{ status }] } = await buildReturnDigest({ ...options, env });
    assert.equal(status.budgetTracked, true);
    assert.equal(status.budget, label);
    assert.equal(status.stoppedAtBudget, false);
  }
});

test("portfolio return digest survives a damaged inbox.json with visible warning instead of silent zero", async t => {
  const { home, file } = await directionServer(t);
  writeFileSync(file, JSON.stringify({ teams: [team], folders: [] }));
  const options = { homeDir: home };
  const version = await registerVersion({ project: "studio", kind: "ref", commit: "deadbeef", label: "Preview build" }, options);
  await registerEvidence({ project: "studio", versionId: version.versionId, kind: "playable", uri: "https://example.org/build" }, options);
  writeFileSync(join(home, "inbox.json"), "{damaged", "utf8");

  const digest = await buildReturnDigest({
    portfolio: true,
    rootDir: home,
    homeDir: home,
    backend: { listAgents: async () => [] },
  });
  assert.match(String(digest.inboxWarning ?? ""), /could not be read/i);
  assert.equal(digest.projects.length, 1);
  const item = digest.projects[0].playable.find(p => p.versionId === version.versionId);
  assert.ok(item, "playable version is still included in digest");
  assert.equal(item.noteCount, null, "must not report a silent zero when inbox cannot be read");
  assert.equal(item.noteCountUnavailable, true);
});
