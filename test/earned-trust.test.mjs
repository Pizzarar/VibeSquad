import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readEarnedTrust } from "../server/earned-trust.mjs";
import { getUsageExport, usageToMarkdown } from "../server/providers-catalog.mjs";

const start = Date.parse("2026-12-01T00:00:00Z");
const at = n => start + n * 1000;
const jsonl = entries => entries.map(e => JSON.stringify(e)).join("\n") + "\n";

// Private repo with real immutable ranges. Nothing relies on a current branch,
// the developer's registry or an existing worktree for the unit.
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "earned-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "Example");
  const agents = join(home, "runner", "agents"), archive = agents + "-archive";
  for (const dir of [root, agents, archive, join(home, "teams", "squad")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, "teams.json"), JSON.stringify({ teams: [{ id: "squad", paths: [root] }] }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  git("commit", "-qm", "base", "--allow-empty");
  let seq = 0;
  function change(...files) {
    const base = git("rev-parse", "HEAD");
    for (const file of files) {
      mkdirSync(join(root, file, ".."), { recursive: true });
      writeFileSync(join(root, file), String(++seq));
    }
    git("add", ".");
    git("commit", "-qm", "unit");
    return { base, tip: git("rev-parse", "HEAD") };
  }
  function reverted(file) {
    const { base } = change(file);
    git("revert", "--no-edit", "HEAD");
    const { tip } = change("src/cards/list.ts");
    return { base, tip };
  }
  const normal = change("src/cards/list.ts");
  function spawn(n, profile, opts = {}) {
    const { branch = "unit-" + n, ts = at(n), lane = "ui", stakes = "normal", range = normal,
      model = "gpt-6.3-astra", provider = "codex", labels = {}, reply = "PASS 0/0/0 " + range.tip } = opts;
    const id = "rn-" + (++seq);
    const stamped = profile === "Review" && !opts.noStamp ? {
      "vs.review-branch": branch, "vs.review-tip": range.tip,
      "vs.review-base": range.base, "vs.review-writers": "codex",
    } : {};
    const events = [{ type: "created", ts, provider, model, cwd: join(home, "worktrees", "Example", branch),
      meta: { profile, team: "squad", lane, role: "worker", labels: { stakes, ...stamped, ...labels } } }];
    if (opts.switchModel) events.push({ type: "meta", ts, patch: { model: opts.switchModel } });
    for (const text of [reply, ...(opts.replies ?? [])]) {
      if (!text) continue;
      events.push({ type: "input", text: "check", ts }, { type: "output", text: text.slice(0, 9), ts },
        { type: "output", text: text.slice(9), ts }, { type: "turn_done", stopReason: "end_turn", ts });
    }
    const file = join(opts.archive ? archive : agents, id + ".jsonl");
    writeFileSync(file, jsonl(events));
    if (opts.duplicate) copyFileSync(file, join(archive, id + ".jsonl"));
    return id;
  }
  const write = (n, opts) => spawn(n, "Implement", { ts: at(n) - 50, reply: "", ...opts });
  const review = (n, opts) => spawn(n, "Review", { provider: "claude", model: "claude-opus-5-5", ...opts });
  const unit = (n, opts, writer) => { write(n, writer); return review(n, opts); };
  const series = (count, offset = 0) => { for (let n = 1; n <= count; n++) unit(offset + n); };
  return { home, agents, normal, change, reverted, write, review, unit, series, read: () => readEarnedTrust(home) };
}

test("v1 replay, live/archive dedupe, 9→10→11 and Usage JSON share the original trigger", async t => {
  const f = fixture(t);
  f.series(9);
  const nine = await f.read();
  assert.equal(nine.version, 1);
  assert.equal(nine.threshold, 10);
  assert.equal(nine.groups[0].streak, 9);
  assert.equal(nine.groups[0].qualified, false);
  assert.equal(nine.groups[0].triggerUnitId, null);
  assert.equal(nine.groups[0].qualifiedAt, null);
  f.unit(10, { duplicate: true });
  const ten = await f.read();
  const r = ten.records[9];
  assert.deepEqual(ten.groups, [{ groupId: r.groupId, repo: "Example", area: "src/cards", stakes: "normal",
    writerLine: "codex:main", streak: 10, eligible: true, qualified: true, blockedReasons: [],
    triggerUnitId: r.unitId, qualifiedAt: new Date(at(10)).toISOString() }]);
  f.unit(11);
  const eleven = await f.read();
  assert.deepEqual(eleven.groups, [{ ...ten.groups[0], streak: 11 }]);
  assert.deepEqual(eleven.records.slice(0, 10), ten.records);
  const usage = await getUsageExport({ home: f.home, git: () => "", now: () => at(99) });
  assert.deepEqual(usage.earnedTrust.records, eleven.records);
  assert.deepEqual(usage.earnedTrust.groups, eleven.groups);
  assert.doesNotMatch(usageToMarkdown(usage), /earnedTrust/);
});

test("first archived failure, changed tip, same-agent retries and shadows never give credit", async t => {
  const f = fixture(t);
  const id = f.unit(1, { archive: true, reply: "FAIL 1/2/3/4 " + f.normal.tip, replies: ["PASS 0/0/0 " + f.normal.tip] });
  const before = (await f.read()).records[0];
  f.review(1, { range: f.change("src/cards/retry.ts"), ts: at(2) });
  f.review(3, { labels: { "vs.shadow-trial": "ignored" } });
  f.review(1, { labels: { "vs.shadow-trial": "ignored" }, ts: at(0) });
  const s = await f.read();
  assert.equal(s.records.length, 1);
  const [r] = s.records;
  assert.equal(r.unitId, before.unitId);
  assert.equal(r.reviewerId, id);
  assert.equal(r.tip, f.normal.tip);
  assert.equal(r.high, 3);
  assert.equal(r.verdict, "FAIL");
  assert.equal(r.clean, false);
  assert.equal(s.groups[0].streak, 0);
});

test("unavailable, corrupt and empty history are distinguishable, no trial", async t => {
  const f = fixture(t);
  const empty = await f.read();
  assert.ok(Date.parse(empty.asOf));
  assert.deepEqual(empty.groups, []);
  const absent = await readEarnedTrust(join(f.home, "absent"));
  assert.deepEqual(absent, { version: 1, asOf: null, threshold: 10, records: [], groups: [] });
  f.series(10);
  writeFileSync(join(f.agents, "rn-corrupt.jsonl"), "{");
  assert.deepEqual(await f.read(), absent);
});

test("missing earlier stamps, ambiguous attempts, stale verdicts and abandoned writers break streaks", async t => {
  const f = fixture(t);
  f.series(10);
  f.write(11);
  f.review(11, { noStamp: true });
  f.review(11, { ts: at(12) });
  f.unit(13, { reply: "" });
  f.review(13, { ts: at(14) });
  f.unit(15, { reply: "PASS 0/0/0 " + "a".repeat(40) });
  f.unit(16);
  f.review(16);
  f.unit(17, { labels: { reviewRange: f.normal.base } });
  f.unit(18);
  f.write(19);
  const s = await f.read();
  assert.equal(s.groups[0].streak, 0);
  assert.equal(s.groups[0].triggerUnitId, null);
  assert.equal(s.groups[0].qualifiedAt, null);
  assert.deepEqual(s.records.slice(10).map(r => r.clean), [false, false, false, false, false, true, false]);
  assert.equal(s.records[10].tip, null);
  assert.equal(s.records[11].verdict, null);
  assert.ok(s.records[12].excludedReasons.includes("stale-verdict"));
  assert.ok(s.records[13].excludedReasons.includes("unknown-first-attempt"));
  assert.ok(s.records[14].excludedReasons.includes("partial-review"));
  assert.equal(s.records.at(-1).reviewerId, null);
});

test("scope takes strictest changed path including reverted files, plus writer and review stakes", async t => {
  const f = fixture(t);
  for (const [n, file] of ["auth.ts", "RemoteAccess.ts", "owner-only.ts"].entries()) {
    f.unit(n + 1, { range: f.change("src/cards/" + file) });
  }
  f.unit(4, { stakes: "tierA-invariant" });
  f.unit(5, {}, { stakes: "tierA-security" });
  f.unit(6, { stakes: "mechanical" }, { stakes: "mechanical" });
  f.unit(7, { range: f.change("src/cards/limits.ts") });
  f.unit(8, { range: f.reverted("src/cards/remote.ts") });
  f.unit(9, { labels: { "vs.route": "stakes=tierA-invariant" } });
  f.unit(10, { labels: { "vs.risk": JSON.stringify([{ floor: "tierA-security" }]) } });
  const s = await f.read();
  assert.deepEqual(s.records.map(r => r.stakes), ["tierA-security", "tierA-security", "tierA-security",
    "tierA-invariant", "tierA-security", "mechanical", "tierA-invariant", "tierA-security", "tierA-invariant", "tierA-security"]);
  assert.ok(s.records.every(r => !r.clean && !r.eligible));
  assert.ok(s.groups.every(g => !g.eligible && !g.qualified));
});

test("mixed model lines and multiple areas freeze every plausible group", async t => {
  const f = fixture(t);
  const side = f.change("src/modal/edit.ts");
  const mini = { model: "gpt-5.4-mini" };
  f.series(10);
  f.unit(11, {}, mini);
  f.unit(12, { range: side });
  f.write(13, mini);
  f.unit(13);
  f.unit(14, { range: f.change("src/cards/new.ts", "src/modal/menu.ts") });
  f.series(10, 14);
  const s = await f.read();
  assert.equal(s.groups.length, 3);
  assert.ok(s.groups.every(g => !g.eligible && !g.qualified && g.blockedReasons.includes("ambiguous-history")));
  assert.equal(s.records[12].writerLine, null);
  assert.equal(s.records[13].area, null);
});

test("independence, missing writer evidence, high findings and contradictory attestation", async t => {
  const f = fixture(t);
  f.series(10);
  f.unit(11, { reply: "PASS 1/0/0/0 " + f.normal.tip });
  assert.equal((await f.read()).groups[0].streak, 0);
  f.unit(12, { provider: "codex", model: "gpt-5.4-mini" });
  f.review(13);
  f.unit(14, { labels: { "vs.review-writers": "codex+claude" } });
  const id = f.unit(15);
  writeFileSync(join(f.home, "teams", "squad", "log.jsonl"), jsonl([
    { type: "done", verdict: { reviewer: id, line: "FAIL 2/0/0 " + f.normal.tip } },
  ]));
  const s = await f.read();
  assert.ok(s.records.slice(10).every(r => !r.clean));
  assert.equal(s.records[10].high, 1);
  assert.ok(s.records[11].excludedReasons.includes("not-independent"));
  assert.ok(s.records[12].excludedReasons.includes("missing-original-writer"));
  assert.deepEqual(s.records[13].writerFamilies, ["claude", "codex"]);
  assert.ok(s.records[14].excludedReasons.includes("conflicting-verdict"));
});

test("a second stamped writer without a run blocks every plausible writer line", async t => {
  const f = fixture(t);
  f.unit(1);
  f.unit(2, { provider: "codex", model: "gpt-5.4-mini", labels: { "vs.review-writers": "claude" } },
    { provider: "claude", model: "claude-opus-5-5" });
  f.unit(3, { labels: { "vs.review-writers": "codex+claude" } });
  const s = await f.read();
  assert.equal(s.groups.length, 2);
  assert.ok(s.groups.every(g => !g.eligible && g.blockedReasons.includes("ambiguous-history")));
});

test("actual model changes and simultaneous originals cannot earn a trigger", async t => {
  const f = fixture(t);
  f.series(9);
  f.unit(10, { ts: at(11) });
  f.unit(11);
  assert.equal((await f.read()).groups[0].qualified, false);
  f.unit(12, {}, { switchModel: "gpt-5.4-mini" });
  const s = await f.read();
  assert.ok(s.records.at(-1).excludedReasons.includes("mixed-writers"));
  assert.equal(s.records.at(-1).writerLine, null);
});

test("a later high resets at the retry, while preserving first attempt fields", async t => {
  const f = fixture(t);
  f.series(12);
  f.review(1, { ts: at(15), reply: "FAIL 1/0/0 " + f.normal.tip });
  const s = await f.read();
  assert.equal(s.records[0].verdict, "PASS");
  assert.equal(s.records[0].high, 0);
  assert.equal(s.groups[0].streak, 0);
  assert.deepEqual(s.groups[0].blockedReasons, ["later-high"]);
});

test("ledger fields cannot supply missing evidence, merge SHA can identify the originating branch", async t => {
  const f = fixture(t);
  f.unit(1, { labels: { "vs.review-writers": "+" } });
  f.unit(2);
  const sha = "a".repeat(40);
  writeFileSync(join(f.home, "runner", "usage-ledger.jsonl"), jsonl([
    { kind: "unit", repo: "Example", unit: "unit-1", firstTryPass: true, reviewRounds: 0, sha: "b".repeat(40) },
    { kind: "unit", repo: "Example", unit: "unit-2", sha },
  ]));
  writeFileSync(join(f.home, "inbox.json"), JSON.stringify([
    { id: "idea-7", teamId: "squad", text: "Regression introduced by " + sha.slice(0, 9) },
  ]));
  const s = await f.read();
  assert.ok(s.records[0].excludedReasons.includes("missing-review-stamp"));
  assert.deepEqual(s.records[1].bugIds, ["idea-7"]);
  assert.equal(s.groups[0].streak, 0);
});

test("late causal bug link resets at discovery, ordinary follow-up does not, rebuild from ten new originals", async t => {
  const f = fixture(t);
  f.series(12);
  const before = await f.read();
  assert.equal(before.groups[0].streak, 12);
  writeFileSync(join(f.home, "inbox.json"), JSON.stringify([
    { id: "idea-1", text: "see unit-3", teamId: "squad", createdAt: at(13) },
    { id: "idea-2", text: "bug-of: unit-1", teamId: "squad", createdAt: at(13) },
    { id: "idea-3", text: "bug-of: unit-2", teamId: "other", createdAt: at(13) },
  ]));
  const reset = await f.read();
  assert.deepEqual(reset.records.flatMap(r => r.bugIds), ["idea-2"]);
  assert.equal(reset.groups[0].streak, 0);
  assert.equal(reset.groups[0].qualified, false);
  assert.deepEqual(reset.groups[0].blockedReasons, ["linked-bug"]);
  f.series(10, 13);
  const after = await f.read();
  assert.equal(after.groups[0].triggerUnitId, after.records.at(-1).unitId);
});
