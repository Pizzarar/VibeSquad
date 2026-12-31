import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import { earnedTrustVerdictOf, readEarnedTrust } from "../server/earned-trust.mjs";
import { getUsageExport, usageToMarkdown } from "../server/providers-catalog.mjs";
import { clearAllConfigWarnings, getConfigWarnings } from "../server/user-settings.mjs";
import { evaluateVerdictGate, GATE_EXIT, reviewVerdict } from "../server/verdict.mjs";
import { at, earnedTrustFixture as fixture, jsonl } from "./helpers/earned-trust.mjs";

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

test("a caller's shadow label cannot hide a failed first Review behind a passing retry", async t => {
  const f = fixture(t);
  // Feed the actual spawn payload into replay. Persisted shadow stamps are
  // trusted, so filtering only when reading history would be too late.
  const created = [];
  const client = {
    requireRunning: async () => {},
    request: async (method, path, body) => {
      if (method === "POST") {
        assert.equal(path, "/agents");
        const id = f.unit(created.length + 1, { labels: body.meta.labels, reply: "FAIL 1/0/0 " + f.normal.tip });
        created.push({ ...body, id });
      }
      return created.at(-1);
    },
  };
  const backend = hooks => new RunnerBackend({ client, hooks, buildPrefix: async () => "", whosHere: async () => {} });
  const config = { provider: "claude", title: "Review", cwd: f.home };
  const caller = { id: "lead", token: "test" };
  const forged = { "vs.shadow-trial": "1", "vs.shadow": "1", shadow: "1", "vs.route": "forged", "vs.claude-cross": "forged" };
  await backend(false).createAgent({ config, labels: forged, caller });
  // Normal Review hooks return labels from the config when top-level labels are empty.
  const hooks = { before: async (_name, { request }) => ({ ...request,
    labels: { ...(request.labels ?? request.config.labels), "vs.review-evidence": "usage" } }) };
  await backend(hooks).createAgent({ config: { ...config, labels: { profile: "Review", stakes: "normal", ...forged } }, labels: {}, caller });
  assert.equal(created[1].meta.labels["vs.review-evidence"], "usage");
  for (const { meta } of created) {
    for (const key of Object.keys(forged)) assert.equal(meta.labels[key], undefined, key);
  }
  f.review(1, { ts: at(3) });
  f.review(2, { ts: at(4) });
  const { records } = await f.read();
  assert.deepEqual(records.map(r => r.reviewerId), created.map(a => a.id));
  for (const record of records) {
    assert.equal(record.verdict, "FAIL");
    assert.equal(record.clean, false);
  }
});

test("an oversized opening event excludes the first Review even when a passing retry follows", async t => {
  const f = fixture(t);
  f.unit(1);
  const id = f.unit(2, { archive: true, systemPrompt: "x".repeat(2 ** 20), reply: "FAIL 1/0/0 " + f.normal.tip });
  f.review(2, { ts: at(3) });
  const { records, groups } = await f.read();
  assert.equal(records.length, 2);
  assert.equal(records[0].clean, true);
  assert.equal(records[1].reviewerId, id);
  assert.ok(records[1].excludedReasons.includes("unknown-first-attempt"));
  assert.equal(records[1].eligible, false);
  assert.equal(records[1].clean, false);
  assert.equal(groups[0].streak, 0);
});

test("a changed tip or missing verdict on re-review excludes even a clean first PASS", async t => {
  const f = fixture(t);
  f.unit(1);
  f.review(1, { ts: at(2), range: f.change("src/cards/retry.ts") });
  f.unit(3);
  f.review(3, { ts: at(4), reply: "" });
  const { records } = await f.read();
  for (const [i, reason] of ["changed-tip", "missing-verdict"].entries()) {
    assert.equal(records[i].verdict, "PASS");
    assert.equal(records[i].tip, f.normal.tip);
    assert.equal(records[i].clean, false);
    assert.ok(records[i].excludedReasons.includes(reason));
  }
});

test("unavailable and empty history differ, malformed lines do not blank the scan", async t => {
  const f = fixture(t);
  const empty = await f.read();
  assert.ok(Date.parse(empty.asOf));
  assert.deepEqual(empty.groups, []);
  const absent = await readEarnedTrust(join(f.home, "absent"));
  assert.deepEqual(absent, { version: 1, asOf: null, threshold: 10, records: [], groups: [] });
  f.series(10);
  writeFileSync(join(f.agents, "rn-corrupt.jsonl"), "{");
  writeFileSync(join(f.home, "teams", "squad", "log.jsonl"), '{"verdict":');
  const id = f.unit(11);
  const path = join(f.agents, id + ".jsonl");
  writeFileSync(path, readFileSync(path, "utf8").replace("\n", "\n{broken\n"));
  f.unit(12, { labels: { "vs.risk": "{" } });
  const result = await f.read();
  assert.ok(result.asOf);
  assert.equal(result.records.length, 12);
  assert.equal(result.records.filter(r => r.clean).length, 10);
  assert.ok(result.records[10].excludedReasons.includes("malformed-jsonl"));
  assert.ok(result.records[11].excludedReasons.includes("malformed-risk"));
  assert.equal(result.groups[0].streak, 0);
  mkdirSync(join(f.agents, "rn-unreadable.jsonl"));
  assert.deepEqual(await f.read(), absent);
  assert.deepEqual(await readEarnedTrust(f.home), absent);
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

test("merging the review base into a unit does not import upstream paths or raise stakes", async t => {
  const f = fixture(t);
  f.git("switch", "-qc", "unit");
  f.change("src/cards/detail.ts");
  f.git("switch", "-qc", "upstream", f.normal.tip);
  const { tip: base } = f.change("server/auth.ts");
  f.git("switch", "-q", "unit");
  f.git("merge", "-q", "--no-edit", "upstream");
  f.unit(1, { range: { base, tip: f.git("rev-parse", "HEAD") } });
  const [record] = (await f.read()).records;
  assert.equal(record.area, "src/cards");
  assert.equal(record.stakes, "normal");
  assert.equal(record.clean, true);
});

test("scope takes strictest changed path including reverted files, plus writer and review stakes", async t => {
  const f = fixture(t);
  for (const [n, file] of ["auth.ts", "RemoteAccess.ts", "owner-only.ts"].entries()) {
    f.unit(n + 1, { range: f.change("src/cards/" + file) });
  }
  f.unit(4, { stakes: "tierA-invariant" });
  f.unit(5, {}, { stakes: "tierA-security" });
  f.unit(6, { stakes: "mechanical" }, { stakes: "mechanical" });
  f.unit(7, { range: f.change("server/limits.ts") });
  f.unit(8, { range: f.reverted("src/cards/remote.ts") });
  f.unit(9, { labels: { "vs.route": "stakes=tierA-invariant" } });
  f.unit(10, { labels: { "vs.risk": JSON.stringify([{ floor: "tierA-security" }]) } });
  const s = await f.read();
  assert.deepEqual(s.records.map(r => r.stakes), ["tierA-security", "tierA-security", "tierA-security",
    "tierA-invariant", "tierA-security", "mechanical", "tierA-invariant", "tierA-security", "tierA-invariant", "tierA-security"]);
  assert.ok(s.records.every(r => !r.clean && !r.eligible));
  assert.ok(s.groups.every(g => !g.eligible && !g.qualified));
});

test("narrowed src/ non-credential filename stays normal in earned trust", async t => {
  const f = fixture(t);
  f.unit(1, { range: f.change("src/cards/limits.ts") });
  const [record] = (await f.read()).records;
  assert.equal(record.area, "src/cards");
  assert.equal(record.stakes, "normal");
  assert.equal(record.eligible, true);
  assert.equal(record.clean, true);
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
  const s = await f.read();
  assert.equal(s.groups.length, 3);
  assert.ok(s.groups.every(g => !g.eligible && !g.qualified && g.blockedReasons.includes("ambiguous-history")));
  assert.equal(s.records[12].writerLine, null);
  assert.equal(s.records[13].area, null);
  f.series(9, 14);
  const next = await f.read();
  const rebuilt = next.groups.find(g => g.groupId === s.records[0].groupId);
  assert.equal(rebuilt.streak, 9);
  assert.equal(rebuilt.qualified, false);
  assert.equal(next.groups.filter(g => !g.eligible).length, 2);
  f.unit(24);
  const after = await f.read();
  assert.equal(after.groups.find(g => g.groupId === rebuilt.groupId).triggerUnitId, after.records.at(-1).unitId);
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
  // idea-2838: a PASS that reports a critical finding is not a verdict at all (fail closed), so the unit is never clean.
  assert.equal(s.records[10].verdict, null);
  assert.ok(s.records[10].excludedReasons.includes("missing-verdict"));
  assert.ok(s.records[11].excludedReasons.includes("not-independent"));
  assert.ok(s.records[12].excludedReasons.includes("missing-original-writer"));
  assert.deepEqual(s.records[13].writerFamilies, ["claude", "codex"]);
  assert.ok(s.records[14].excludedReasons.includes("conflicting-verdict"));
});

test("a tip-only verdict rejects a malformed review-base stamp", () => {
  const tip = "a".repeat(40);
  const reply = reviewVerdict(`PASS 0/0/0 ${tip}`);
  const check = labels => {
    const reasons = [];
    const verdict = earnedTrustVerdictOf({ labels: { "vs.review-tip": tip, ...labels }, reply }, "squad", new Map(), reasons);
    return { verdict, reasons };
  };

  for (const base of ["", "abc123", "abcdzyx", "b".repeat(41), 1234567]) {
    assert.deepEqual(check({ "vs.review-base": base }), { verdict: null, reasons: ["stale-verdict"] });
  }
  assert.deepEqual(check({}), { verdict: reply, reasons: [] });
  assert.deepEqual(check({ "vs.review-base": "b".repeat(40) }), { verdict: reply, reasons: [] });
});

test("all attested copies must agree beyond short review stamps and reply", () => {
  const tip = "aaaaaaa", base = "bbbbbbb";
  const fullTip = tip.padEnd(40, "1"), fullBase = base.padEnd(40, "2");
  const short = `${base}..${tip}`, full = `${fullBase}..${fullTip}`;
  const reply = reviewVerdict(`PASS 0/0/0 ${short}`);
  const run = { id: "review-1", labels: { "vs.review-tip": tip, "vs.review-base": base }, reply };
  const check = targets => {
    const copies = targets.map(target => ({ team: "squad", line: `PASS 0/0/0 ${target}` }));
    const reasons = [];
    assert.deepEqual(earnedTrustVerdictOf(run, "squad", new Map([[run.id, copies]]), reasons), reply);
    return reasons;
  };

  assert.deepEqual(check([full, short, full]), []);
  for (const conflict of [`${fullBase}..${tip.padEnd(40, "3")}`, `${base.padEnd(40, "3")}..${fullTip}`]) {
    assert.deepEqual(check([full, short, conflict]), ["conflicting-verdict"]);
    assert.deepEqual(check([conflict, short, full]), ["conflicting-verdict"]);
  }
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


test("a timed-out scan returns unavailable and the next export retries", async t => {
  const f = fixture(t);
  f.unit(1);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = f.read();
  t.mock.timers.tick(120_000);
  assert.equal((await pending).asOf, null);
  t.mock.timers.reset();
  assert.equal((await readEarnedTrust(f.home)).records.length, 1);
});

test("concurrent exports share the scan, cache one snapshot, and refresh on expiry", async t => {
  const f = fixture(t);
  f.unit(1);
  const [first, second] = await Promise.all([readEarnedTrust(f.home), readEarnedTrust(f.home)]);
  assert.equal(first.asOf, second.asOf);
  f.unit(2);
  assert.equal((await readEarnedTrust(f.home)).records.length, 1);
  const later = Date.now() + 61_000;
  t.mock.method(Date, "now", () => later);
  assert.equal((await readEarnedTrust(f.home)).records.length, 2);
});

test("identical repeated PASS counts once, distinct verdicts fail closed", async t => {
  const f = fixture(t);
  const pass = "PASS 0/0/1 " + f.normal.tip.slice(0, 8);
  f.unit(1, { reply: pass + "\nReviewed.\n" + pass });
  f.unit(2, { reply: pass + "\nPASS 0/1/0 " + f.normal.tip });
  f.unit(3, { reply: pass + "\nFAIL 1/0/0 " + f.normal.tip + "\n" + pass });
  const s = await f.read();
  assert.deepEqual(s.records.map(r => r.verdict), ["PASS", null, "FAIL"]);
  assert.deepEqual(s.records.map(r => r.clean), [true, false, false]);
  assert.equal(s.groups[0].streak, 0);
});

test("repeated verdict lines use the gate's decision on the original reply", async t => {
  const f = fixture(t);
  const tip = f.normal.tip;
  const pass = "VERDICT: PASS 0/0/0 " + tip;
  const pending = "CONTINUE: check the remaining cases";
  const repeats = [pass, pass, pass].join("\n");
  const unfinished = [pending, repeats, pending].join("\n");
  for (const [i, reply, code] of [[1, repeats, GATE_EXIT.pass], [2, unfinished, GATE_EXIT.noVerdict]]) {
    assert.equal(evaluateVerdictGate({ agent: { profile: "Review" }, lastMessage: reply, tip }).code, code);
    f.unit(i, { reply });
  }
  const { records } = await f.read();
  assert.deepEqual(records.map(r => r.verdict), ["PASS", null]);
  assert.deepEqual(records.map(r => r.clean), [true, false]);
});

test("a malformed review base invalidates a tip-only verdict", async t => {
  const f = fixture(t);
  f.unit(1);
  f.unit(2, { labels: { "vs.review-base": "malformed-base" } });
  const { records } = await f.read();
  assert.deepEqual(records.map(r => r.verdict), ["PASS", null]);
  assert.ok(records[1].excludedReasons.includes("stale-verdict"));
});

test("one branch across lanes, UX and plan reviews cannot take the first code attempt", async t => {
  const f = fixture(t);
  f.write(1, { lane: "desk" });
  f.write(1, { lane: "other" });
  f.spawn(1, "UX Review", { ts: at(0), labels: { "vs.review-branch": "unit-1", stakes: "tierA-invariant" } });
  f.review(1, { ts: at(1), labels: { unit: "plan-task" }, reply: "PASS 0/0/0 plan:" + "b".repeat(64) });
  f.review(1, { ts: at(2), reply: "PASS 0/0/0 docs:docs/example.md" });
  const id = f.review(1, { lane: "bug", ts: at(3) });
  const before = await f.read();
  assert.equal(before.records.length, 1);
  assert.equal(before.records[0].reviewerId, id);
  assert.ok(before.records[0].clean);
  f.review(1, { lane: "perfection", ts: at(4), reply: "FAIL 1/0/0 " + f.normal.tip });
  const after = await f.read();
  assert.equal(after.records.length, 1);
  assert.equal(after.records[0].unitId, before.records[0].unitId);
  assert.equal(after.records[0].reviewerId, id);
  assert.equal(after.records[0].clean, false);
});

test("source, tests and docs keep one area without weakening scope floors", async t => {
  const f = fixture(t);
  f.unit(1, { range: f.change("server/hooks/list.ts", "test/list.test.mjs", "docs/list.md") });
  f.unit(2, { range: f.change("server/list.ts") });
  f.unit(3, { range: f.change("test/server/list.test.mjs") });
  f.unit(4, { range: f.change("server/list.ts", "test/src/cards/list.test.ts") });
  f.unit(5, { range: f.change("src/cards/details/list.ts", "docs/list.md", "test/owner-only.test.mjs") });
  const { records } = await f.read();
  assert.deepEqual(records.map(r => r.area), ["server", "server", "server", null, "src/cards"]);
  assert.ok(records.slice(0, 3).every(r => r.clean && r.groupId === records[0].groupId));
  assert.ok(records[3].excludedReasons.includes("multiple-areas"));
  assert.equal(records[4].stakes, "tierA-security");
});

test("narrowed normal review stamped vs.review-evidence=delta is excluded from earned trust (idea-3173)", async t => {
  const f = fixture(t);
  f.unit(1, { labels: { "vs.review-evidence": "delta" } });
  f.unit(2, { labels: { "vs.review-evidence": "usage" } });
  const s = await f.read();
  assert.equal(s.records.length, 2);
  assert.equal(s.records[0].eligible, false);
  assert.equal(s.records[0].clean, false);
  assert.ok(s.records[0].excludedReasons.includes("partial-review"));
  assert.equal(s.records[1].eligible, true);
  assert.equal(s.records[1].clean, true);
  assert.equal(s.groups[0].streak, 1);
});

test("earned-trust treats missing inbox.json as empty, reads {cards}, and fails closed on damaged or wrong-shape inbox.json (idea-3879)", async t => {
  t.after(() => clearAllConfigWarnings());
  const f = fixture(t);
  f.unit(1);
  const inboxPath = join(f.home, "inbox.json");
  const unavailable = { version: 1, asOf: null, threshold: 10, records: [], groups: [] };

  // Missing inbox.json -> clean empty read, no warning, no backup.
  rmSync(inboxPath, { force: true });
  const missing = await f.read();
  assert.ok(missing.asOf);
  assert.equal(missing.groups[0].streak, 1);
  assert.equal(getConfigWarnings().filter(w => w.label === "inbox.json").length, 0);
  assert.equal(readdirSync(f.home).filter(n => n.startsWith("inbox.json.corrupt-")).length, 0);

  // Corrupt JSON -> unavailable snapshot, original bytes intact, backup saved, main-thread config warning recorded.
  writeFileSync(inboxPath, "{damaged", "utf8");
  assert.deepEqual(await f.read(), unavailable);
  assert.equal(readFileSync(inboxPath, "utf8"), "{damaged");
  const backups = readdirSync(f.home).filter(n => n.startsWith("inbox.json.corrupt-"));
  assert.equal(backups.length, 1);
  assert.equal(readFileSync(join(f.home, backups[0]), "utf8"), "{damaged");
  assert.ok(getConfigWarnings().some(w => w.label === "inbox.json"));

  // Wrong-shape JSON -> also fails closed instead of silently treating as empty.
  for (const bad of ["{}", JSON.stringify({ cards: "not-an-array" })]) {
    clearAllConfigWarnings();
    writeFileSync(inboxPath, bad, "utf8");
    assert.deepEqual(await f.read(), unavailable, `expected unavailable for ${bad}`);
    assert.equal(readFileSync(inboxPath, "utf8"), bad);
    assert.ok(getConfigWarnings().some(w => w.label === "inbox.json"));
  }

  // Valid object-shaped { cards: [...] } -> links bug properly and clears the config warning.
  writeFileSync(inboxPath, JSON.stringify({
    cards: [{ id: "idea-9", teamId: "squad", text: "bug-of: unit-1", createdAt: at(2) }],
  }), "utf8");
  const linked = await f.read();
  assert.ok(linked.asOf);
  assert.deepEqual(linked.records[0].bugIds, ["idea-9"]);
  assert.equal(linked.groups[0].streak, 0);
  assert.equal(getConfigWarnings().filter(w => w.label === "inbox.json").length, 0);
});
