import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { scanTimelineHistory } from "../server/timeline-history.mjs";
import { parseSchedulerStatus } from "../src/shellV2Logic.ts";
import { buildFeatureTimeline } from "../src/featureTimelineLogic.ts";

// Dec 24: "Agn u4" and "Registry" merged Dec 12 but still showed "Frozen". git reads `--since=14d` as "the 14th of the month", so on
// Dec 24 the scan covered ten days, and a later "vs.parent" label write on the parked agents counted as activity.
const TMP = join(process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp", "hub265"));
const NOW = Date.parse("2026-12-24T02:21:15Z");
const DAY = 86_400_000;
const MERGED = NOW - 12 * DAY;
const iso = ms => new Date(ms).toISOString();
const cwdOf = unit => `/home/u/.vibesquad/worktrees/VibeSquad/${unit}`;

function sandbox(t) {
  mkdirSync(TMP, { recursive: true });
  const root = mkdtempSync(join(TMP, "tlo-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentsDir = join(root, "runner", "agents");
  const repoDir = join(root, "VibeSquad");
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  return { root, agentsDir, repoDir };
}
function agent(agentsDir, id, unit, start, events, profile = "Implement") {
  const file = join(agentsDir, `${id}.jsonl`);
  const lines = [{ seq: 0, ts: start, type: "created", cwd: cwdOf(unit), meta: { team: "vibesquad", role: "worker", profile, labels: {} } }, ...events];
  writeFileSync(file, lines.map(l => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");
  utimesSync(file, NOW / 1000 - 60, NOW / 1000 - 60);
}
const label = (ts, labels = { "vs.parent": "rn-new" }) => ({ ts, type: "meta", patch: { labels } });
const parked = (ts, pad = 0) => ({ ts, type: "parked", systemPrompt: "x".repeat(pad) });
const scan = (box, gitLogFn) => scanTimelineHistory({
  homeDir: box.root, rootDir: box.root, repoDir: box.repoDir, project: "vibesquad", nowFn: () => NOW, cache: { filesByDir: new Map(), dirs: new Map(), projects: new Map() },
  ...(gitLogFn ? { gitLogFn } : {}),
});
const merge = (unit, at = MERGED) => async () => `${"a".repeat(40)}\0${at / 1000}\0Merge ${unit}: done (@x)\n`;

const AT = Math.floor(MERGED / 1000) * 1000;
const WORK = AT - 60_000;
const LATER = AT + 5 * DAY;

/** The unit's row state on the page, from the scan's own output through the status parser. */
async function rowState(box, updatedAt, gitLogFn = merge("agn-u4", AT)) {
  const history = await scan(box, gitLogFn);
  const status = parseSchedulerStatus(JSON.parse(JSON.stringify({ projects: {}, work: [], history })));
  const a = { id: "rn-rev", status: "error", title: "U4 probe", cwd: cwdOf("agn-u4"), createdAt: iso(AT - DAY), updatedAt: iso(updatedAt), lastActivityAt: iso(updatedAt), labels: { role: "worker", profile: "Pre-check" } };
  const m = { agent: a, kind: "worker", agentType: "review", attention: { tone: "error", reason: "error" } };
  const lane = { id: "core", name: "core" };
  const views = [{ team: { id: "vibesquad", lanes: [lane] }, lanes: [{ lane, members: [m] }], members: [m] }];
  const t = buildFeatureTimeline({ status, projectId: "vibesquad", pending: [], views, now: NOW });
  return { history, state: [...t.shown, ...t.quiet][0]?.state ?? null, landed: t.landed?.length ?? 0 };
}
const setup = (t, events) => {
  const box = sandbox(t);
  agent(box.agentsDir, "rn-writer", "agn-u4", AT - 2 * DAY, [parked(AT - DAY)]);
  agent(box.agentsDir, "rn-rev", "agn-u4", AT - DAY, events, "Pre-check");
  return box;
};

test("a re-parenting label written after the merge is not activity: the row is finished", async t => {
  const r = await rowState(setup(t, [parked(WORK), label(LATER - DAY), label(LATER)]), LATER);
  assert.equal(r.history.units[0].lastEventAt, WORK);
  assert.deepEqual(r.history.labelOnly, [{ agentId: "rn-rev", workAt: WORK, seenAt: LATER }]);
  assert.deepEqual([r.state, r.landed], [null, 1]);
});

test("archiving a finished agent after the merge is not activity; bringing one back is", async t => {
  const put = [label(LATER - 2, { "vs.auto-archived": "1" }), { ts: LATER, type: "archive" }];
  const box = setup(t, [parked(WORK), label(LATER)]);
  agent(box.agentsDir, "rn-writer", "agn-u4", AT - 2 * DAY, [parked(WORK), ...put]);
  const r = await rowState(box, LATER);
  assert.deepEqual([r.history.units[0].lastEventAt, r.state, r.landed], [WORK, null, 1]);
  agent(box.agentsDir, "rn-writer", "agn-u4", AT - 2 * DAY, [parked(WORK), ...put, { ts: LATER + 5, type: "unarchive" }]);
  assert.equal((await rowState(box, LATER)).state, "errored");
});

test("a long last work line before the label is still found", async t => {
  const r = await rowState(setup(t, [parked(WORK, 60_000), label(LATER)]), LATER);
  assert.deepEqual([r.state, r.landed], [null, 1]);
});

const staysFrozen = (name, events, updatedAt = LATER, git) => test(name, async t => {
  const r = await rowState(setup(t, events), updatedAt, git);
  assert.deepEqual([r.state, r.landed], ["errored", 0]);
});
staysFrozen("real work after the merge, then a label: still frozen", [parked(WORK), parked(AT + 60_000), label(LATER)]);
staysFrozen("activity newer than the scan saw: still frozen", [parked(WORK), label(LATER)], LATER + 1);
// With no merge the row stays for three days after its last event, so this one worked two days ago.
staysFrozen("a label but no merge: still frozen", [parked(NOW - 2 * DAY), label(NOW - DAY)], NOW - DAY, async () => "");
test("a label but no merge, all of it over three days ago: off the page", async t => {
  const r = await rowState(setup(t, [parked(WORK), label(LATER)]), LATER, async () => "");
  assert.deepEqual([r.state, r.landed], [null, 0]);
});
staysFrozen("a label that says work moved on: still frozen", [parked(WORK), label(LATER, { respawnedAs: "rn-next" })]);
staysFrozen("a label patch mixed with another setting: still frozen", [parked(WORK), { ts: LATER, type: "meta", patch: { model: "m", labels: { "vs.parent": "rn-new" } } }]);
staysFrozen("a broken line before the label hides what happened: still frozen", [parked(WORK), '{"ts":17971', label(LATER)]);
staysFrozen("no work line within reach of the label: still frozen", [parked(WORK, 400_000), label(LATER)]);
