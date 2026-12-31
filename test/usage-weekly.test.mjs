import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildWeeklyDigest, findOverdueDrift, runUsageWeekly, startUsageWeeklyWatcher, WEEKLY_CRON, latestPath } from "../server/usage-weekly.mjs";
import { nextCronRun } from "../server/schedules.mjs";
import { synthesizeHandoffPacket } from "../server/lead-handoff.mjs";

const tmp = (n) => fs.mkdtempSync(path.join(os.tmpdir(), `${n}-`));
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
  assert.equal(d.weeks[0].implOpusShare, 0.5);
  assert.equal(d.deltas.tokensPerUnit, 1); // W50 vs W49: +100%
  assert.match(d.md, /2026-W50/);
  assert.match(d.md, /API-equivalent costs/);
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

test("overdue drift: >48h past the drift date in the text, no research names the id", () => {
  const researchDir = tmp("res");
  fs.writeFileSync(path.join(researchDir, "MODEL_RESEARCH_1213.md"), "covers gemini-4-hydrogen only");
  const cards = [
    { id: "a", laneId: "usage", source: "model-drift", text: "gone: gemini-4-hydrogen (2026-12-10)" },
    { id: "b", laneId: "usage", source: "model-drift", text: "new: gemini-4-carbon (2026-12-10)" },
    { id: "c", laneId: "usage", source: "model-drift", text: "new: gemini-4-argon (2026-12-13)" },
    { id: "d", laneId: "bug", source: "model-drift", text: "new: other-model-x (2026-12-10)" },
    { id: "e", laneId: "usage", source: "ui", text: "new: gemini-4-neon (2026-12-10)" },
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

// ---- usa-100 r1 ----
const drift = (o) => ({ laneId: "usage", source: "model-drift", ...o });
const research = (txt) => { const d = tmp("rr"); fs.writeFileSync(path.join(d, "MODEL_RESEARCH_1213.md"), txt); return d; };

test("r1 H1: id parsed from the fixed card text; dates/units/providers in research never cover it", () => {
  const researchDir = research("2026-12-10 antigravity-cli opencode-go usa-96 pre-check gemini-4-hydrogen");
  const cards = [drift({ id: "a", text: "new: gemini-4-carbon (2026-12-10)" })];
  const o = findOverdueDrift({ cards, researchDir, now: NOW });
  assert.deepEqual(o.map((c) => [c.id, c.modelId]), [["a", "gemini-4-carbon"]]);
});

test("r1 H1: whole-token match, last path segment accepted, kinds new-on-sub/retiring parsed, drift date is group 3", () => {
  const researchDir = research("covers gemini-4-hydrogen and gemini-4-carbon-pro and gpt-6.4.");
  const cards = [
    drift({ id: "ok", text: "gone: gemini-4-hydrogen (2026-12-10)" }),
    drift({ id: "sub", text: "new: gemini-4-carbon (2026-12-10)" }), // substring of gemini-4-carbon-pro
    drift({ id: "seg", text: "new: openai/gpt-6.4 (2026-12-10)" }), // last segment covered
    drift({ id: "nos", text: "new-on-sub: opencode/foo-1 (2026-12-10)" }),
    drift({ id: "ret", text: "retiring: x/bar-2 (2026-12-10)" }),
    drift({ id: "fresh", text: "new: baz-3 (2026-12-13)" }), // 12h old
  ];
  assert.deepEqual(findOverdueDrift({ cards, researchDir, now: NOW }).map((c) => c.id), ["sub", "nos", "ret"]);
});

test("r1 H1: a card not matching the format is listed (unparsed), not dropped", () => {
  const researchDir = research("2026-12-10 usa-96");
  const cards = [drift({ id: "u", createdAt: "2026-12-10T00:00:00Z", text: "something drifted on 2026-12-10 per usa-96" })];
  const o = findOverdueDrift({ cards, researchDir, now: NOW });
  assert.deepEqual(o.map((c) => c.id), ["u"]);
  const d = buildWeeklyDigest(base({ cards, researchDir }));
  assert.match(d.md, /\(unparsed\)/);
});

test("r1 M2: archived and rejected cards are not overdue", () => {
  const researchDir = research("nothing");
  const cards = ["archived", "rejected", "parked", undefined].map((status, i) => drift({ id: `s${i}`, status, text: "new: gemini-4-neon (2026-12-10)" }));
  assert.deepEqual(findOverdueDrift({ cards, researchDir, now: NOW }).map((c) => c.id), ["s2", "s3"]);
});

test("r1 M3: Opus share uses costByFamily when every day in the week has it, else n/a with start date", () => {
  const rows = ledger({ withExcluded: false }).map((r) => (r.kind === "day" && r.day >= "2026-12-02" ? { ...r, costByFamily: { "claude/opus": r.costUsd / 4, claude: r.costUsd * 3 / 4 } } : r));
  const d = buildWeeklyDigest(base({ readLedger: () => rows }));
  assert.equal(d.weeks[2].opusShare, 0.25);
  assert.equal(d.weeks[3].opusShare, 0.25);
  assert.equal(d.weeks[0].opusShare, null);
  assert.equal(d.weeks[1].opusShare, null);
  assert.match(d.md, /n\/a \(all-role split starts 2026-12-02\)/);
  assert.ok(!/Opus share of \$ \|/.test(d.md) || /all-role/.test(d.md));
});

test("r1 M3: no costByFamily anywhere -> n/a, implementer-only number labeled", () => {
  const d = buildWeeklyDigest(base());
  assert.ok(d.weeks.every((w) => w.opusShare === null));
  assert.match(d.md, /implementer-only/);
});

test("r1 L5: limits.jsonl read once per digest; numeric at and provider-less rows handled", () => {
  const home = tmp("lim2");
  fs.mkdirSync(path.join(home, "runner"), { recursive: true });
  fs.writeFileSync(path.join(home, "runner", "limits.jsonl"), [
    { at: Date.parse("2026-12-10T10:00:00Z"), provider: "claude", window: "weekly", usedPct: 70 },
    { at: "2026-12-10T10:00:00Z", window: "weekly", usedPct: 99 },
  ].map((r) => JSON.stringify(r)).join("\n"));
  const d = buildWeeklyDigest(base({ home }));
  assert.equal(d.weeks[3].peakPool.claude, 70);
  assert.deepEqual(Object.keys(d.weeks[3].peakPool), ["claude"]);
});

test("r1 L6: runUsageWeekly reads the ledger once", async () => {
  const home = tmp("once");
  let n = 0;
  await runUsageWeekly({ home, now: NOW, readLedger: () => { n++; return ledger(); }, readLimits: () => [], cards: [], researchDir: tmp("r3") });
  assert.equal(n, 1);
});

function watcher(home, clock, extra = {}) {
  const runs = [];
  const w = startUsageWeeklyWatcher({ home, now: () => clock.t, setIntervalFn: () => ({ unref() {} }), clearIntervalFn() {}, readLedger: () => ledger(), readLimits: () => [], cards: [], researchDir: tmp("wr"), runVs: async (a) => { runs.push(a); }, ...extra });
  return { w, runs };
}
const stateOf = (home) => path.join(home, "runner", "usage-weekly", "state.json");

test("r1 M4: watcher first start runs once, persists state, no re-run before next Mon 13:00Z, runs after", async () => {
  const home = tmp("w1");
  const clock = { t: NOW };
  const { w, runs } = watcher(home, clock);
  await new Promise((r) => setTimeout(r, 100)); // the start-up tick
  await w.tick();
  assert.equal(runs.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(stateOf(home), "utf8")).lastRunAt, NOW);
  clock.t = Date.parse("2026-12-21T12:59:00Z");
  await w.tick();
  assert.equal(runs.length, 1);
  clock.t = Date.parse("2026-12-21T13:01:00Z");
  await w.tick();
  assert.equal(runs.length, 2);
  assert.equal(JSON.parse(fs.readFileSync(stateOf(home), "utf8")).lastRunAt, clock.t);
});

test("r1 M4: skipped run does not write state.json", async () => {
  const home = tmp("w2");
  const { w } = watcher(home, { t: NOW }, { runner: undefined });
  const real = process.env.HOME;
  // forbidden-real-home guard makes runUsageWeekly return {skipped:true}
  const forbidden = path.join(real, ".vibesquad");
  const w2 = startUsageWeeklyWatcher({ home: forbidden, now: () => NOW, setIntervalFn: () => ({ unref() {} }), clearIntervalFn() {}, readLedger: () => ledger(), readLimits: () => [], cards: [], researchDir: tmp("wr2") });
  const before = fs.existsSync(path.join(forbidden, "runner", "usage-weekly", "state.json")) ? fs.readFileSync(path.join(forbidden, "runner", "usage-weekly", "state.json"), "utf8") : null;
  await w2.tick();
  const after = fs.existsSync(path.join(forbidden, "runner", "usage-weekly", "state.json")) ? fs.readFileSync(path.join(forbidden, "runner", "usage-weekly", "state.json"), "utf8") : null;
  assert.equal(after, before);
  w.stop(); w2.stop();
});

test("r1 M4: VS_USAGE_WEEKLY=0 opts out (no timer, no run, no state)", async () => {
  const home = tmp("w3");
  let timers = 0;
  const w = startUsageWeeklyWatcher({ home, env: { VS_USAGE_WEEKLY: "0" }, now: () => NOW, setIntervalFn: () => { timers++; return { unref() {} }; }, readLedger: () => ledger(), researchDir: tmp("wr3") });
  await w.tick();
  assert.equal(timers, 0);
  assert.ok(!fs.existsSync(stateOf(home)));
});

test("usage-weekly reports a damaged inbox and refreshes drift after repair in the same week", async (t) => {
  const home = tmp("damaged-inbox");
  const inbox = path.join(home, "inbox.json");
  fs.writeFileSync(inbox, "{damaged", "utf8");
  const clock = { t: NOW };
  const { w, runs } = watcher(home, clock, { cards: null });
  t.after(() => w.stop());
  await new Promise(setImmediate);
  clock.t += 600_000;
  await w.tick();
  assert.equal(runs.length, 1, "a still-damaged inbox must not republish the digest");
  assert.match(runs[0].join(" "), /inbox unreadable/);
  assert.equal(JSON.parse(fs.readFileSync(stateOf(home), "utf8")).lastRunAt, NOW);
  const md = fs.readFileSync(path.join(home, "runner", "usage-weekly", "latest.md"), "utf8");
  assert.match(md, /## Drift research: unavailable \(inbox\.json could not be read/);
  assert.doesNotMatch(md, /0 overdue/);

  fs.writeFileSync(inbox, JSON.stringify({ cards: [drift({ id: "idea-test", text: "new: gemini-4-carbon (2026-12-10)" })] }));
  clock.t += 600_000;
  await w.tick();
  assert.equal(runs.length, 2, "the next tick after repair must refresh the digest");
  assert.match(runs[1].join(" "), /1 overdue drift/);
  const repaired = fs.readFileSync(latestPath(home), "utf8");
  assert.match(repaired, /## Drift research: 1 overdue/);
  assert.match(repaired, /gemini-4-carbon \(card idea-test/);
  assert.equal(fs.readFileSync(path.join(home, "runner", "usage-weekly", "2026-W51.md"), "utf8"), repaired);
  await w.tick();
  assert.equal(runs.length, 2, "the repair clears the pending refresh");
});

test("a pending drift refresh survives a watcher restart just before the next weekly run", async (t) => {
  const home = tmp("pending-drift");
  const inbox = path.join(home, "inbox.json");
  fs.writeFileSync(inbox, "{damaged");
  const clock = { t: NOW };
  const initial = watcher(home, clock, { cards: null });
  await new Promise(setImmediate);
  initial.w.stop();

  fs.writeFileSync(inbox, "[]");
  clock.t = Date.parse("2026-12-21T12:59:00Z");
  const restarted = watcher(home, clock, { cards: null });
  t.after(() => restarted.w.stop());
  await new Promise(setImmediate);
  assert.equal(restarted.runs.length, 1);
  assert.match(fs.readFileSync(latestPath(home), "utf8"), /## Drift research: 0 overdue/);
  assert.equal(JSON.parse(fs.readFileSync(stateOf(home), "utf8")).lastRunAt, NOW);
  assert.ok(!fs.existsSync(path.join(home, "runner", "usage-weekly", "2026-W52.md")));

  clock.t = Date.parse("2026-12-21T13:00:00Z");
  await restarted.w.tick();
  assert.equal(restarted.runs.length, 2);
  assert.ok(fs.existsSync(path.join(home, "runner", "usage-weekly", "2026-W52.md")));
});
