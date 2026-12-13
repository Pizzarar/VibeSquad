import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildWeeklyDigest, findOverdueDrift, runUsageWeekly, WEEKLY_CRON, latestPath } from "../server/usage-weekly.mjs";
import { nextCronRun } from "../server/schedules.mjs";
import { synthesizeHandoffPacket } from "../server/lead-handoff.mjs";

const TMP = path.join(os.homedir(), ".cache", "vs-test-tmp", "usa-100");
const tmp = (n) => { fs.mkdirSync(TMP, { recursive: true }); return fs.mkdtempSync(path.join(TMP, `${n}-`)); };
// now = Mon 2026-12-14 13:00Z (ISO 2026-W51). Complete weeks: W47 (11-16..22), W48, W49, W50 (12-07..13).
const NOW = Date.parse("2026-12-14T13:00:00Z");
const WEEK_DAY = { "2026-W47": "2026-11-18", "2026-W48": "2026-11-25", "2026-W49": "2026-12-02", "2026-W50": "2026-12-09" };

function ledger({ byPool = true, withExcluded = true } = {}) {
  const rows = [];
  const spec = [["2026-W47", 2, 1000, 10], ["2026-W48", 2, 2000, 20], ["2026-W49", 4, 4000, 40], ["2026-W50", 4, 8000, 40]];
  for (const [w, units, tokens, runs] of spec) {
    const day = WEEK_DAY[w];
    for (let i = 0; i < units; i++) rows.push({ kind: "unit", sha: `${w}-${i}`, unit: `u-${w}-${i}`, ts: `${day}T10:00:00Z`, costUsd: 1, implementerModel: i === 0 ? "claude-opus-5-5" : "claude-sonnet-5-5" });
    rows.push({ kind: "day", day, costUsd: units * 2, totalTokens: tokens, ...(byPool ? { byPool: { claude: { runs, turns: 1, costUsd: 1, totalTokens: 1 } } } : {}) });
  }
  if (withExcluded) rows.push({ kind: "unit", sha: "ex", unit: "ex", ts: "2026-12-09T11:00:00Z", costUsd: 100, excluded: "back-merge" });
  return rows;
}
const base = (over = {}) => ({ home: tmp("h"), now: NOW, readLedger: () => ledger(), readLimits: () => [], cards: [], researchDir: tmp("r"), ...over });

test("four weeks: per-week values, deltas, excluded skipped", () => {
  const d = buildWeeklyDigest(base());
  assert.deepEqual(d.weeks.map((w) => w.week), ["2026-W47", "2026-W48", "2026-W49", "2026-W50"]);
  assert.deepEqual(d.weeks.map((w) => w.units), [2, 2, 4, 4]);
  assert.deepEqual(d.weeks.map((w) => w.tokensPerUnit), [500, 1000, 1000, 2000]);
  assert.deepEqual(d.weeks.map((w) => w.runsPerUnit), [5, 10, 10, 10]);
  assert.deepEqual(d.weeks.map((w) => w.costPerUnit), [2, 2, 2, 2]);
  assert.equal(d.weeks[0].opusShare, 0.5);
  assert.equal(d.deltas.tokensPerUnit, 1); // W50 vs W49: +100%
  assert.match(d.md, /2026-W50/);
});

test("pre-byPool days: runs/unit is n/a, tokens still shown", () => {
  const d = buildWeeklyDigest(base({ readLedger: () => ledger({ byPool: false }) }));
  assert.ok(d.weeks.every((w) => w.runsPerUnit === null));
  assert.match(d.md, /n\/a/);
  assert.equal(d.weeks[3].tokensPerUnit, 2000);
});

test("peak pool %/wk from limits.jsonl per week", () => {
  const home = tmp("lim");
  fs.mkdirSync(path.join(home, "runner"), { recursive: true });
  fs.writeFileSync(path.join(home, "runner", "limits.jsonl"), [
    { at: "2026-12-08T10:00:00Z", provider: "claude", window: "weekly", usedPct: 40 },
    { at: "2026-12-10T10:00:00Z", provider: "claude", window: "weekly", usedPct: 85 },
    { at: "2026-12-10T10:00:00Z", provider: "gemini", window: "5h", usedPct: 99 },
  ].map((r) => JSON.stringify(r)).join("\n"));
  const d = buildWeeklyDigest(base({ home }));
  assert.equal(d.weeks[3].peakPool.claude, 85);
  assert.equal(d.weeks[3].peakPool.gemini, undefined);
});

test("overdue drift: >48h old, no research names the id", () => {
  const researchDir = tmp("res");
  fs.writeFileSync(path.join(researchDir, "MODEL_RESEARCH_1213.md"), "covers gemini-4-hydrogen only");
  const old = "2026-12-10T00:00:00Z", fresh = "2026-12-13T12:00:00Z";
  const cards = [
    { id: "a", laneId: "usage", source: "model-drift", createdAt: old, text: "drift: gemini-4-hydrogen gone" },
    { id: "b", laneId: "usage", source: "model-drift", createdAt: old, text: "drift: gemini-4-carbon new" },
    { id: "c", laneId: "usage", source: "model-drift", createdAt: fresh, text: "drift: gemini-4-argon" },
    { id: "d", laneId: "bug", source: "model-drift", createdAt: old, text: "drift: other-model-x" },
    { id: "e", laneId: "usage", source: "ui", createdAt: old, text: "gemini-4-neon" },
  ];
  const o = findOverdueDrift({ cards, researchDir, now: NOW });
  assert.deepEqual(o.map((c) => c.id), ["b"]);
  const d = buildWeeklyDigest(base({ cards, researchDir }));
  assert.match(d.md, /overdue/i);
  assert.match(d.md, /gemini-4-carbon/);
});

test("runUsageWeekly writes files, idempotent week rows, one metric", async () => {
  const home = tmp("run");
  fs.mkdirSync(path.join(home, "runner"), { recursive: true });
  const lf = path.join(home, "runner", "usage-ledger.jsonl");
  fs.writeFileSync(lf, ledger().map((r) => JSON.stringify(r)).join("\n") + "\n");
  const calls = [];
  const deps = { home, now: NOW, readLimits: () => [], cards: [], researchDir: tmp("r2"), runVs: async (a) => { calls.push(a); return { ok: true }; } };
  const r1 = await runUsageWeekly(deps);
  const r2 = await runUsageWeekly(deps);
  assert.ok(fs.existsSync(latestPath(home)));
  assert.ok(fs.existsSync(path.join(home, "runner", "usage-weekly", "2026-W51.md")));
  const weekRows = fs.readFileSync(lf, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.kind === "week");
  assert.deepEqual(weekRows.map((r) => r.week).sort(), ["2026-W47", "2026-W48", "2026-W49", "2026-W50"]);
  assert.equal(r1.appended, 4);
  assert.equal(r2.appended, 0);
  const metric = calls.filter((a) => a[0] === "log" && a[1] === "metric");
  assert.equal(metric.length, 2);
  assert.ok(metric[0][2].includes("2026-W51.md") || metric[0][2].includes("latest.md"));
});

test("schedule: next run is Monday 13:00Z", () => {
  const n = nextCronRun(WEEKLY_CRON, Date.parse("2026-12-14T13:00:00Z"), "UTC");
  assert.equal(new Date(n).toISOString(), "2026-12-21T13:00:00.000Z");
  assert.equal(new Date(nextCronRun(WEEKLY_CRON, Date.parse("2026-12-13T00:00:00Z"), "UTC")).toISOString(), "2026-12-14T13:00:00.000Z");
});

test("handoff packet: one trend line when latest.md exists, none when missing", () => {
  const baseHome = tmp("pk");
  const args = { lead: { id: "rn-x", title: "Lead" }, teamId: "t", teamName: "T", laneId: "usage", laneName: "Usage", baseHome, rootDir: tmp("root") };
  const without = synthesizeHandoffPacket(args);
  assert.ok(!without.content.includes("Usage 4-week trend:"));
  fs.mkdirSync(path.dirname(latestPath(baseHome)), { recursive: true });
  fs.writeFileSync(latestPath(baseHome), "x");
  const withIt = synthesizeHandoffPacket(args);
  const lines = withIt.content.split("\n").filter((l) => l.includes("Usage 4-week trend:"));
  assert.deepEqual(lines, [`Usage 4-week trend: ${latestPath(baseHome)}`]);
});
