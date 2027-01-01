// desk-timeline-reader: schedulerStatus().laneNext lists open TASKS.json units per lane, read-only; reader hardening M1-M3.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, symlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { openTaskUnits } from "../server/idle-lane-kick.mjs";
import * as scheduler from "../server/studio-scheduler.mjs";
import { readOpenUnitsSync } from "../server/lane-open-units.mjs";
import { parseSchedulerStatus } from "../src/shellV2Logic.ts";

const u = (id, status, goal = `goal ${id}`) => ({ id, status, goal });
const tmp = p => mkdtempSync(join(tmpdir(), p));
const tasksFile = (root, lane) => join(root, "docs", "lanes", lane, "TASKS.json");
function mkTasks(root, lane, doc) {
  mkdirSync(join(root, "docs", "lanes", lane), { recursive: true });
  writeFileSync(tasksFile(root, lane), typeof doc === "string" ? doc : JSON.stringify(doc));
}
// Each lane's checkout is its own path, so a lane with none is skipped.
function setup(tasks, work) {
  const dir = tmp("sched-lanenext-");
  const mk = id => { const p = join(dir, id); mkdirSync(p, { recursive: true }); return p; };
  const site = mk("site"), other = mk("other");
  for (const [lane, doc] of Object.entries(tasks)) mkTasks(site, lane, doc);
  for (const [lane, doc] of Object.entries(tasks)) if (lane === "art") mkTasks(other, lane, doc);
  if (work) {
    mkdirSync(join(dir, "studio-scheduler"), { recursive: true });
    writeFileSync(join(dir, "studio-scheduler", "state.json"), JSON.stringify({ projects: {}, work, events: [], opLog: {}, opOrder: [], pending: {} }));
  }
  const teamsConfig = { teams: [
    { id: "site", paths: [site], lanes: [{ id: "art" }, { id: "web" }, { id: "none" }] },
    { id: "other", paths: [other], lanes: [{ id: "art" }] },
  ] };
  return { homeDir: dir, rootDir: dir, teamsConfig, readProposalsFn: () => ({ proposals: [] }), site, other };
}

test("open units listed; done/blocked excluded; goal trimmed", () => {
  const opts = setup({ art: { units: [u("a", "todo"), u("b", "done"), u("c", "blocked"), u("d", "running"), u("e", "ready", "x".repeat(300))] } });
  const { laneNext } = scheduler.schedulerStatus({ ...opts, project: "site", lane: "art" });
  assert.deepEqual(laneNext["site/art"].map(x => x.id), ["a", "d", "e"]);
  assert.deepEqual(laneNext["site/art"][0], { id: "a", goal: "goal a", status: "todo" });
  assert.equal(laneNext["site/art"][2].goal.length, 100);
});

test("cap 5 per lane; same-named lanes in different projects stay separate", () => {
  const opts = setup({ art: { units: Array.from({ length: 9 }, (_, i) => u(`u${i}`, "todo")) } });
  const { laneNext } = scheduler.schedulerStatus(opts);
  assert.deepEqual(Object.keys(laneNext).sort(), ["other/art", "site/art"]);
  assert.equal(laneNext["site/art"].length, 5);
  assert.equal(laneNext["other/art"].length, 5);
});

test("a unit's feature and branch are sent; the cap of 5 holds for feature units too, and those past it go in their own list with blocked and finished ones", () => {
  const f = (id, status, over = {}) => ({ ...u(id, status), feature: " New look ", branch: `br-${id}`, ...over });
  const opts = setup({ web: { units: [f("done1", "done"), f("gone", "superseded"), u("plainDone", "done"), f("stuck", "blocked"),
    ...Array.from({ length: 7 }, (_, i) => u(`p${i}`, "todo")), ...Array.from({ length: 11 }, (_, i) => f(`f${i}`, "running")), f("bad", "todo", { feature: 7, branch: null })] },
    art: { units: Array.from({ length: 7 }, (_, i) => f(`a${i}`, "running", { dependsOn: ["x"] })) } });
  const st = scheduler.schedulerStatus({ ...opts, project: "site" });
  const next = st.laneNext["site/web"];
  assert.deepEqual(next.map(x => x.id), ["p0", "p1", "p2", "p3", "p4"]);
  assert.deepEqual(st.laneFeatureUnits["site/web"].map(x => [x.id, x.status]), [...Array.from({ length: 11 }, (_, i) => [`f${i}`, "running"]), ["stuck", "blocked"], ["done1", "done"]]);
  assert.deepEqual(st.laneNext["site/art"].map(x => x.id), ["a0", "a1", "a2", "a3", "a4"]);
  assert.deepEqual(st.laneNext["site/art"][0].dependsOn, ["x"]);
  assert.deepEqual(st.laneFeatureUnits["site/art"], ["a5", "a6"].map(id => ({ id, goal: `goal ${id}`, status: "running", feature: "New look", branch: `br-${id}` })));
  const plain = scheduler.schedulerStatus({ ...setup({ web: { units: [u("a", "todo"), u("b", "done")] } }), project: "site" });
  assert.equal("laneFeatureUnits" in plain, false);
});

test("feature units past the first five stay bounded at 100 a lane: unfinished first, then the newest finished", () => {
  const many = (n, status, p) => Array.from({ length: n }, (_, i) => ({ ...u(`${p}${i}`, status), feature: "F" }));
  const get = units => { const st = scheduler.schedulerStatus({ ...setup({ web: { units } }), project: "site" }); return [st.laneNext["site/web"] ?? [], st.laneFeatureUnits?.["site/web"] ?? []]; };
  const [next, rest] = get([...many(300, "done", "d"), ...many(60, "running", "r")]);
  assert.deepEqual([next.length, rest.length, rest.at(-1).id], [5, 100, "d299"]);
  const [full, none] = get([...many(300, "todo", "t"), ...many(5, "done", "d")]);
  assert.deepEqual([full.length, none.length, none.at(-1).id], [5, 100, "t104"]);
});

test("the page reads feature, branch and laneFeatureUnits, dropping wrong types", () => {
  const read = parseSchedulerStatus({ work: [], laneNext: { "site/web": [{ id: "a", goal: "g", status: "TODO", feature: " New look ", branch: "b" }, { id: "b", goal: "g", feature: 3, branch: {} }] },
    laneFeatureUnits: { "site/web": [{ id: "c", goal: "g", status: "done", feature: "New look" }, null, { id: 4 }], "site/x": "no" } });
  assert.deepEqual(read.laneNext["site/web"], [{ id: "a", goal: "g", status: "todo", feature: "New look", branch: "b" }, { id: "b", goal: "g", status: "todo" }]);
  assert.deepEqual(read.laneFeatureUnits, { "site/web": [{ id: "c", goal: "g", status: "done", feature: "New look" }] });
});

test("parseSchedulerStatus preserves hold:true on laneNext and laneFeatureUnits and drops non-true hold values", () => {
  const read = parseSchedulerStatus({
    work: [],
    laneNext: {
      "site/web": [
        { id: "h1", goal: "held unit", status: "todo", hold: true },
        { id: "h2", goal: "false hold", status: "todo", hold: false },
        { id: "h3", goal: "string hold", status: "todo", hold: "true" },
        { id: "h4", goal: "number hold", status: "todo", hold: 1 },
      ],
    },
    laneFeatureUnits: {
      "site/web": [
        { id: "f1", goal: "held feature unit", status: "todo", feature: "F", hold: true },
        { id: "f2", goal: "unheld feature unit", status: "todo", feature: "F", hold: false },
      ],
    },
  });
  assert.deepEqual(read.laneNext["site/web"], [
    { id: "h1", goal: "held unit", status: "todo", hold: true },
    { id: "h2", goal: "false hold", status: "todo" },
    { id: "h3", goal: "string hold", status: "todo" },
    { id: "h4", goal: "number hold", status: "todo" },
  ]);
  assert.deepEqual(read.laneFeatureUnits["site/web"], [
    { id: "f1", goal: "held feature unit", status: "todo", feature: "F", hold: true },
    { id: "f2", goal: "unheld feature unit", status: "todo", feature: "F" },
  ]);
});

test("recorded completion context survives scheduler status and client parsing on done rows only", () => {
  const completion = {
    scope: " Milestone ",
    outcomes: [{ title: "Import retry", detail: "Retry resumes from the saved cursor" }, { title: "Incomplete" }],
  };
  const commit = "abcdef1234567890";
  const opts = setup({ art: { units: [
    { ...u("finished", "done"), feature: "Import", commit, completion },
    { ...u("still-open", "todo"), feature: "Import", commit, completion },
    { ...u("legacy", "done"), feature: "Import", commit: "not-a-commit", completion: { scope: "phase", outcomes: [null] } },
  ] } });
  const wire = scheduler.schedulerStatus({ ...opts, project: "site" });
  const expected = { scope: "milestone", outcomes: [completion.outcomes[0]] };
  const check = status => {
    const [finished, legacy] = status.laneFeatureUnits["site/art"];
    assert.deepEqual(finished.completion, expected);
    assert.equal(finished.commit, commit);
    assert.equal(legacy.completion, undefined);
    assert.equal(legacy.commit, undefined);
    assert.equal(status.laneNext["site/art"][0].completion, undefined);
  };
  check(wire);
  check(parseSchedulerStatus(JSON.parse(JSON.stringify(wire))));
});

test("completion outcome text is bounded and redacted before it leaves the scheduler", () => {
  const syntheticToken = "fixture-token-not-a-real-secret-0123456789";
  const outcomes = Array.from({ length: 14 }, () => ({
    title: "Import retry ".repeat(20), detail: `Authorization: Bearer ${syntheticToken} ` + "Saved cursor. ".repeat(50),
  }));
  const opts = setup({ art: { units: [
    { ...u("finished", "done"), feature: "Import", completion: { outcomes } },
  ] } });
  const wire = scheduler.schedulerStatus({ ...opts, project: "site" });
  const checked = wire.laneFeatureUnits["site/art"][0].completion.outcomes;
  assert.equal(checked.length, 12);
  assert.ok(checked.every(result => result.title.length <= 120 && result.detail.length <= 400));
  assert.ok(checked.every(result => result.detail.includes("Saved cursor.")));
  assert.ok(!JSON.stringify(wire).includes(syntheticToken));
  assert.deepEqual(parseSchedulerStatus(wire).laneFeatureUnits["site/art"][0].completion.outcomes, checked);
});

test("missing, malformed or all-closed TASKS.json: no throw, lane omitted", () => {
  const opts = setup({ art: "{not json", web: { units: [u("x", "done")] } });
  assert.deepEqual(scheduler.schedulerStatus({ ...opts, project: "site" }).laneNext, {});
});

test("project and lane filters apply; an alias resolves to its lane's own checkout", () => {
  const opts = setup({ art: { units: [u("a", "todo")] }, web: { units: [u("w", "todo")] } });
  assert.deepEqual(Object.keys(scheduler.schedulerStatus({ ...opts, project: "site" }).laneNext).sort(), ["site/art", "site/web"]);
  assert.deepEqual(Object.keys(scheduler.schedulerStatus({ ...opts, project: "site", lane: "web" }).laneNext), ["site/web"]);
  const dir = tmp("sched-lanenext-alias-");
  const server = join(dir, "server"), testDir = join(dir, "test");
  mkTasks(server, "design", { units: [u("from-design", "todo")] });
  mkTasks(testDir, "art", { units: [u("from-art", "todo")] });
  const cfg = { teams: [{ id: "site", lanes: [{ id: "design", aliases: ["art"], path: server }, { id: "art", path: testDir }] }] };
  const calls = [];
  const out = scheduler.schedulerStatus({ homeDir: dir, rootDir: dir, teamsConfig: cfg, project: "site", lane: "art",
    readProposalsFn: (t, l, r, base) => { calls.push([l, base]); return { proposals: [] }; } });
  assert.deepEqual(calls, [["art", testDir]]);
  assert.deepEqual(out.laneNext["site/art"].map(x => x.id), ["from-art"]);
});

test("a lane with no checkout is skipped in both projections", () => {
  const dir = tmp("sched-lanenext-nocheckout-");
  mkTasks(dir, "art", { units: [u("a", "todo")] }); // rootDir has it, but the lane names no checkout
  const seen = [];
  const out = scheduler.schedulerStatus({ homeDir: dir, rootDir: dir, teamsConfig: { teams: [{ id: "site", lanes: [{ id: "art" }] }] },
    readProposalsFn: (...a) => { seen.push(a); return { proposals: [] }; } });
  assert.deepEqual(out.laneNext, {});
  assert.deepEqual(out.promises, []);
  assert.deepEqual(seen, []);
});

test("read-only: work[] and state file unchanged", () => {
  const opts = setup({ art: { units: [u("a", "todo")] } }, { w1: { workId: "w1", project: "site", lane: "art", state: "active" } });
  const file = join(opts.homeDir, "studio-scheduler", "state.json");
  const before = readFileSync(file, "utf8");
  const dirBefore = readdirSync(join(opts.homeDir, "studio-scheduler"));
  assert.equal(scheduler.schedulerStatus({ ...opts, project: "site" }).work.length, 1);
  assert.equal(readFileSync(file, "utf8"), before);
  assert.deepEqual(readdirSync(join(opts.homeDir, "studio-scheduler")), dirBefore);
});

test("a throwing projection leaves an empty field and the status still returns", () => {
  const opts = setup({ art: { units: [u("a", "todo")] } });
  const st = scheduler.schedulerStatus({ ...opts, readProposalsFn: () => { throw new Error("boom"); } });
  assert.deepEqual(st.promises, []);
  assert.equal(st.laneNext["site/art"].length, 1);
});

test("M3: registry paths that is not an array skips that lane only; the status still returns", () => {
  const opts = setup({ art: { units: [u("a", "todo")] }, web: { units: [u("w", "todo")] } });
  for (const paths of [23, "abc", { 0: opts.site }]) {
    const teamsConfig = { teams: [{ id: "site", lanes: [{ id: "art", paths }, { id: "web", paths: [opts.site] }] }] };
    const st = scheduler.schedulerStatus({ ...opts, teamsConfig });
    assert.deepEqual(Object.keys(st.laneNext), ["site/web"], `paths=${JSON.stringify(paths)}`);
  }
  const teamBad = scheduler.schedulerStatus({ ...opts, teamsConfig: { teams: [{ id: "site", paths: 23, lanes: [{ id: "art" }] }, { id: "other", paths: [opts.other], lanes: [{ id: "art" }] }] } });
  assert.deepEqual(Object.keys(teamBad.laneNext), ["other/art"]);
});

test("symlinked TASKS.json is refused; a regular file is read", () => {
  const dir = tmp("sched-lanenext-link-");
  mkTasks(dir, "art", { units: [u("a", "todo")] });
  mkdirSync(join(dir, "docs", "lanes", "web"), { recursive: true });
  symlinkSync(tasksFile(dir, "art"), tasksFile(dir, "web"));
  assert.deepEqual(readOpenUnitsSync(tasksFile(dir, "web"), dir), []);
  assert.equal(readOpenUnitsSync(tasksFile(dir, "art"), dir).length, 1);
});

test("a TASKS.json that escapes the selected checkout through a symlinked directory is refused", () => {
  const dir = tmp("sched-lanenext-escape-");
  const out = join(dir, "out"), co = join(dir, "co");
  mkTasks(out, "art", { units: [u("a", "todo")] });
  mkdirSync(join(co, "docs"), { recursive: true });
  symlinkSync(join(out, "docs", "lanes"), join(co, "docs", "lanes"));
  assert.deepEqual(readOpenUnitsSync(tasksFile(co, "art"), co), []);
  assert.equal(readOpenUnitsSync(tasksFile(out, "art"), out).length, 1);
  assert.deepEqual(readOpenUnitsSync(tasksFile(out, "art")), [], "no boundary: nothing is read");
});

test("M1: containment is tied to the opened descriptor (dev+ino), not to a separately resolved path", () => {
  const dir = tmp("sched-lanenext-m1-");
  const out = join(dir, "out"), co = join(dir, "co");
  mkTasks(out, "art", { units: [u("outside", "todo")] });
  mkTasks(co, "decoy", { units: [u("decoy", "todo")] });
  mkdirSync(join(co, "docs"), { recursive: true });
  // The path resolves, at open time, to a file outside the checkout...
  symlinkSync(join(out, "docs", "lanes", "art"), join(co, "docs", "lanes", "swapped"));
  const opened = join(co, "docs", "lanes", "swapped", "TASKS.json");
  // ...and a swap makes the separate path resolution answer with an in-checkout file.
  const real = fs.realpathSync;
  fs.realpathSync = p => (p === opened ? tasksFile(co, "decoy") : real(p));
  syncBuiltinESMExports();
  try {
    assert.deepEqual(readOpenUnitsSync(opened, co), []);
  } finally {
    fs.realpathSync = real;
    syncBuiltinESMExports();
  }
});

test("M2: a FIFO TASKS.json never blocks (child process with a timeout) and yields no units", { skip: process.platform === "win32" }, () => {
  const dir = tmp("sched-lanenext-fifo-");
  mkdirSync(join(dir, "docs", "lanes", "art"), { recursive: true });
  execFileSync("mkfifo", [tasksFile(dir, "art")]);
  const lib = pathToFileURL(join(import.meta.dirname, "..", "server", "lane-open-units.mjs")).href;
  const sched = pathToFileURL(join(import.meta.dirname, "..", "server", "studio-scheduler.mjs")).href;
  const code = `import { readOpenUnitsSync } from ${JSON.stringify(lib)}; import { schedulerStatus } from ${JSON.stringify(sched)};
    const dir = ${JSON.stringify(dir)};
    const a = readOpenUnitsSync(dir + "/docs/lanes/art/TASKS.json", dir);
    const s = schedulerStatus({ homeDir: dir, rootDir: dir, teamsConfig: { teams: [{ id: "site", paths: [dir], lanes: [{ id: "art" }] }] }, readProposalsFn: () => ({ proposals: [] }) });
    console.log(JSON.stringify([a, s.laneNext]));`;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", code], { timeout: 8000, encoding: "utf8" });
  assert.equal(out.trim(), "[[],{}]");
});

test("M1/M2: laneNext skips a lane whose own checkout is missing and a removed lane; the team checkout serves only lanes naming no path", () => {
  const o = setup({ art: { units: [u("a", "todo")] }, web: { units: [u("w", "todo")] }, old: { units: [u("o", "todo")] }, shy: { units: [u("s", "todo")] } });
  const teamsConfig = { teams: [{ id: "site", paths: [o.site], lanes: [
    { id: "art", paths: [join(o.site, "gone")] }, { id: "web" }, { id: "old", state: "removed" }, { id: "shy", hidden: true }] }] };
  assert.deepEqual(Object.keys(scheduler.schedulerStatus({ ...o, teamsConfig }).laneNext).sort(), ["site/shy", "site/web"]);
});

test("L1: queued/pending legacy units never take one of the five slots; idle kick selection is unchanged", async () => {
  const units = [u("q1", "queued"), u("p1", "pending"), ...Array.from({ length: 5 }, (_, i) => u(`t${i}`, "todo")), u("r", "running")];
  const o = setup({ art: { units } });
  assert.deepEqual(scheduler.schedulerStatus({ ...o, project: "site", lane: "art" }).laneNext["site/art"].map(x => x.id), ["t0", "t1", "t2", "t3", "t4"]);
  const items = await openTaskUnits(tasksFile(o.site, "art"));
  assert.deepEqual(items.map(x => x.split(":")[0]), ["q1", "p1", "t0", "t1", "t2", "t3", "t4", "r"]);
});
