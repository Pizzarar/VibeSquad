import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readShadowTrials, scanShadowTrials, startShadowTrials } from "../server/shadow-trials.mjs";
import { runGuestSeat } from "../server/council-ask.mjs";
import { prepareShadow, shadowSeat } from "../server/shadow-review.mjs";
// The codex seat needs its probed CLI version (idea-2923 M4); tests never run the real binary.
const CODEX_CAPS = { guestCliVersion: () => "codex-cli 0.177.3" };
import { readEarnedTrust } from "../server/earned-trust.mjs";
import { earnedTrustFixture } from "./helpers/earned-trust.mjs";
import { evaluateMergeVerdicts, evaluateVerdictGate, extractVerdictLine, GATE_EXIT } from "../server/verdict.mjs";
import { recordedVerdicts } from "../server/push-guard.mjs";
import { waiverAudited } from "../server/review-waiver.mjs";
import { getUsage, getUsageExport, onUsageRefresh } from "../server/providers-catalog.mjs";
import { loadRuns } from "../scripts/audit-owner-stamps.mjs";

const fixture = new URL("./fixtures/earned-trust-v1.json", import.meta.url);
function sample(n = 10) {
  const data = JSON.parse(readFileSync(fixture, "utf8"));
  for (let i = 11; i <= n; i++) {
    data.records.push({ ...data.records[9], unitId: "unit-" + i, branch: "dev-" + i, reviewerId: "rn-review" + i,
      tip: String(i).padStart(40, "b"), firstAt: new Date(Date.UTC(2026, 11, 5, 0, i)).toISOString() });
  }
  data.groups[0].streak = n;
  return data;
}

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), "trials-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let snapshot;
  const put = data => { snapshot = structuredClone(data); };
  const read = () => structuredClone(snapshot);
  const state = () => readShadowTrials(home);
  const events = type => state().events.filter(ev => ev.type === type);
  const scan = options => scanShadowTrials(home, { read, prepare: fake, ...options });
  return { home, put, read, state, scan, events, trial: () => state().trials["g-a"] };
}

const fake = async (home, row) => ({
  authoritative: { reviewerId: row.reviewerId, verdict: row.verdict, counts: { high: row.high, medium: 1, low: 0 },
    model: "gemini-4-neon", cost: 0.75 },
  run: async () => ({ verdict: "PASS", counts: { high: 0, medium: 0, low: 0 }, model: "gpt-6.2-sol", cost: 0.25 }),
});

function unqualify(data, reason) {
  Object.assign(data.groups[0], { streak: 0, qualified: false, triggerUnitId: null, qualifiedAt: null, blockedReasons: [reason] });
  return data;
}

test("no start on missing, invalid, ambiguous, stale schema, ineligible or unqualified A", async t => {
  const { put, scan, state } = setup(t);
  await scan();
  await scan({ read() { throw new SyntaxError("malformed snapshot"); } });
  for (const change of [
    d => d.version = 0, d => d.threshold = 9, d => d.records = [], d => d.groups.push(d.groups[0]),
    d => d.records.push(d.records[0]), d => d.records[0].area = "different", d => d.records[0].tip = "HEAD",
    d => { for (const row of [...d.records, ...d.groups]) row.stakes = "tierA-invariant"; },
    d => d.groups[0].eligible = false, d => d.groups[0].triggerUnitId = "unit-9",
    d => d.records[9].firstAt = d.records[8].firstAt, d => d.groups[0].qualified = "true",
    d => unqualify(d, "short"), d => unqualify(d, "excluded").groups[0].eligible = false,
  ]) {
    const d = sample();
    change(d);
    put(d);
    await scan();
  }
  assert.deepEqual(state().events, []);
});

test("startup catch-up, refresh subscription and restart dedupe the same group", async t => {
  const { home, put, read, events, trial } = setup(t);
  let refresh;
  const subscribe = fn => { refresh = fn; return () => { refresh = null; }; };
  put(sample());
  const a = startShadowTrials({ home, subscribe, read, prepare: fake });
  await a.ready;
  assert.equal(trial().status, "open");
  put(sample(11));
  await refresh(home);
  a.stop();
  assert.equal(refresh, null);
  const b = startShadowTrials({ home, subscribe, read, prepare: fake });
  await b.ready;
  b.stop();
  assert.equal(events("trial-started").length, 1);
  assert.equal(events("pair-recorded").length, 1);
  assert.equal(trial().triggerUnitId, "unit-10");
});

test("concurrent delivery, out of order input and replay produce only the next 10 eligible originals", async t => {
  const { put, scan, events, trial, state } = setup(t);
  const data = sample(23);
  Object.assign(data.records[11], { eligible: false, clean: false, excludedReasons: ["waived"] });
  data.groups[0].streak--;
  data.records.reverse();
  put(data);
  let calls = 0;
  const prepare = async (...args) => {
    const job = await fake(...args);
    return { ...job, run: async () => { calls++; return job.run(); } };
  };
  await Promise.all([scan({ prepare }), scan({ prepare })]);
  const snapshot = state();
  await scan({ prepare });
  assert.deepEqual(state(), snapshot);
  assert.equal(calls, 10);
  assert.equal(trial().status, "complete");
  assert.equal(events("trial-started").length, 1);
  assert.equal(events("trial-complete").length, 1);
  assert.deepEqual(events("pair-recorded").map(p => p.unitId), [11,13,14,15,16,17,18,19,20,21].map(i => "unit-" + i));
  snapshot.events.forEach((e, i) => {
    assert.equal(e.seq, i + 1);
    assert.equal(e.trialId, trial().trialId);
    assert.equal(e.triggerUnitId, "unit-10");
  });
});

test("an unavailable candidate is surfaced once and cannot be skipped", async t => {
  const { put, scan, events, trial } = setup(t);
  put(sample(12));
  const logs = [];
  const options = { prepare: async () => null, log: (...args) => logs.push(args) };
  await Promise.all([scan(options), scan(options)]);
  assert.equal(logs.length, 1);
  assert.equal(events("candidate-unavailable").length, 1);
  assert.equal(trial().unavailable.unitId, "unit-11");
  assert.deepEqual(trial().paired, []);
  await scan();
  assert.deepEqual(events("pair-recorded").map(e => e.unitId), ["unit-11", "unit-12"]);
});

for (const reason of ["high", "bug-link"]) test(reason + " on a post-trigger unit stops permanently", async t => {
  const { put, scan, events, trial } = setup(t);
  put(sample(11));
  await scan();
  const data = unqualify(sample(12), reason);
  if (reason === "high") Object.assign(data.records[11], { high: 1, clean: false, verdict: "FAIL" });
  else data.records[10].bugIds = ["bug-42"];
  put(data);
  await scan();
  put(sample(24));
  await scan();
  assert.equal(trial().status, "stopped");
  assert.equal(events("trial-stopped").length, 1);
  assert.equal(events("trial-stopped")[0].reason, reason);
  assert.equal(events("pair-recorded").length, 1);
  assert.equal(events("trial-started").length, 1);
});

test("stop during an outstanding guest discards its result and prevents further calls", async t => {
  const { put, scan, events } = setup(t);
  put(sample(12));
  let calls = 0;
  await scan({ prepare: async (...args) => {
    const job = await fake(...args);
    return { ...job, run: async () => {
      calls++;
      put(unqualify(sample(12), "critical"));
      await scan();
      return job.run();
    } };
  } });
  assert.equal(calls, 1);
  assert.equal(events("trial-stopped")[0].reason, "high");
  assert.deepEqual(events("pair-recorded"), []);
});

test("unknown outcome never causes a second dispatch", async t => {
  const { put, scan, trial } = setup(t);
  put(sample(11));
  await scan({ prepare: async () => ({ run: async () => { throw Error("lost result"); } }) });
  await scan();
  assert.equal(trial().reason, "shadow-interrupted");
  assert.deepEqual(trial().paired, []);
});

test("corrupt durable state is never reset to a fresh trial", async t => {
  const { home, put, scan } = setup(t);
  put(sample());
  const path = join(home, "shadow-trials.json");
  writeFileSync(path, "{}");
  await assert.rejects(scan(), /Invalid shadow/);
  assert.equal(readFileSync(path, "utf8"), "{}");
});

test("eligible, strictly cheaper, tools-off, cross-family and uncapped only", t => {
  const { home } = setup(t);
  const row = sample(11).records[10];
  const pick = (writers, model = "gemini-4-neon") => shadowSeat(home, { ...row, writerFamilies: writers }, model, CODEX_CAPS);
  assert.equal(pick(["claude"]).model, "gpt-6.2-sol");
  assert.equal(pick(["claude", "codex"]), undefined);
  assert.equal(pick(["unknown"]), undefined);
  assert.equal(pick(["claude"], "gpt-6.2-sol"), undefined);
  assert.equal(pick(["claude"], "unknown"), undefined);
  writeFileSync(join(home, "capped-providers.json"), JSON.stringify({ capped: { codex: { reason: "manual" } } }));
  assert.equal(pick(["claude"]), undefined);
});

function writeReview(home, row) {
  const base = "c".repeat(40);
  const dir = join(home, "runner", "agents");
  mkdirSync(dir, { recursive: true });
  const log = [
    { type: "created", cwd: home, provider: "antigravity-cli", model: "gemini-4-neon",
      meta: { profile: "Review - Gemini", labels: { "vs.review-tip": row.tip, "vs.review-base": base } } },
    { type: "input", text: "PRIVATE PROMPT" },
    { type: "output", text: "PASS 0/1/2 " + row.tip + "\nPRIVATE REVIEW" },
    { type: "turn_done", costUsd: 0.5 },
  ];
  writeFileSync(join(dir, row.reviewerId + ".jsonl"), log.map(ev => JSON.stringify(ev)).join("\n"));
  return base;
}

test("guest sees only the exact Git revision, never the review or verdict", async t => {
  const { home, put, scan, events } = setup(t);
  const data = sample(11);
  const row = data.records[10];
  put(data);
  const base = writeReview(home, row);
  let request, diffArgs;
  const git = async (cwd, args) => { diffArgs = [cwd, ...args]; return "+function changed() {}"; };
  const run = async (seat, options) => {
    request = { seat, ...options };
    return { ok: true, text: JSON.stringify({ result: JSON.stringify({ verdict: "FAIL", high: 1, medium: 0, low: 0 }),
      total_cost_usd: 0.1 }) };
  };
  await scan({ prepare: (h, r) => prepareShadow(h, r, { git, run, capOpts: CODEX_CAPS }) });
  assert.deepEqual(diffArgs.slice(-3), [base, row.tip, "--"]);
  assert.equal(diffArgs[0], home);
  assert.deepEqual(request.seat.toolsAllowed, []);
  assert.ok(request.prompt.includes(row.tip));
  assert.ok(request.prompt.includes("function changed"));
  assert.doesNotMatch(request.prompt, /PRIVATE|PASS 0|rn-review|dev-11|unit-11/);
  const [pair] = events("pair-recorded");
  assert.equal(pair.tip, row.tip);
  assert.equal(pair.status, "disagree");
  assert.equal(pair.costDelta, 0.4);
  assert.deepEqual(pair.authoritative.counts, { high: 0, medium: 1, low: 2 });
  assert.equal(pair.shadow.counts.high, 1);
  assert.equal(pair.shadow.model, request.seat.model);
  assert.equal(pair.shadow.labels["vs.shadow-trial"], row.groupId);
  assert.doesNotMatch(JSON.stringify(pair), /PRIVATE/);
  // A manual cap between preparation and admission must prevent the launch.
  const job = await prepareShadow(home, row, { git, run, capOpts: CODEX_CAPS });
  request = null;
  writeFileSync(join(home, "capped-providers.json"), JSON.stringify({ capped: { codex: { reason: "manual" } } }));
  assert.ok((await job.run(() => true)).unavailable);
  assert.equal(request, null);
  assert.deepEqual(JSON.parse(readFileSync(join(home, "dispatch-slots.json"))).leases, []);
});

test("shadow has no verdict, merge, waiver, earned trust, routing or score input", async t => {
  const { home, put, scan, events, state } = setup(t);
  const data = sample(11);
  put(data);
  const dir = join(home, "runner", "agents");
  mkdirSync(dir, { recursive: true });
  await scan();
  const [pair] = events("pair-recorded");
  const { shadow, tip } = pair;
  assert.equal(extractVerdictLine(JSON.stringify(state())), null);
  assert.equal(evaluateVerdictGate({ agent: shadow, lastMessage: "PASS 0/0/0 " + tip, tip }).code, GATE_EXIT.notReviewer);
  const recorded = await recordedVerdicts({ home, tips: [tip], squads: ["vs"], resolve: v => v });
  const merges = [{ subject: "Merge branch 'unit-a'", tip, sha: "a".repeat(40) }];
  assert.equal(evaluateMergeVerdicts({ recorded, merges }).refused[0].reason, "no-verdict");
  assert.equal(waiverAudited(state().events, { id: pair.trialId, reviewerId: shadow.reviewerId, labels: { team: "vs", lane: "mod" },
    review: { branch: "dev-11", tip }, team: "vs", lane: "mod", branch: "dev-11" }), false);
  const trust = await readEarnedTrust(home, { fresh: true });
  assert.ok(trust.asOf);
  assert.deepEqual(trust.records, []);
  assert.deepEqual(trust.groups, []);
  assert.deepEqual(loadRuns(dir), []);
  assert.equal(existsSync(join(home, "runner", "agents-archive")), false);
  const usage = getUsage({ home, git: () => "", usageReview: { suppressSchedule: true } });
  assert.deepEqual(usage.routing.roleProvider7d, []);
  assert.ok(!JSON.stringify(usage).includes(shadow.reviewerId));
});

test("bug links use original order, ignoring units through the trigger even when annotated later", async t => {
  const { put, scan, trial, events } = setup(t);
  const data = sample(11);
  data.records[2].bugIds = ["historical"];
  data.groups[0].qualifiedAt = "2026-12-05T00:20:00Z";
  put(data);
  await scan();
  assert.equal(trial().status, "open");
  assert.equal(events("pair-recorded").length, 1);
  data.records[9].bugIds = ["trigger"];
  data.records[1].bugIds = ["late"];
  put(data);
  await scan();
  assert.equal(trial().status, "open");
  data.records[10].bugIds = ["after-trigger"];
  data.records.reverse();
  put(data);
  await scan();
  assert.equal(trial().reason, "bug-link");
  assert.equal(events("trial-stopped")[0].unitId, "unit-11");
});

test("group-only bug evidence stops an open trial without row-level attribution", async t => {
  const { put, scan, trial, events } = setup(t);
  put(sample());
  await scan();
  put(unqualify(sample(), "bug-link"));
  await scan();
  assert.equal(trial().reason, "bug-link");
  assert.equal(events("trial-stopped")[0].unitId, null);
  assert.equal(events("pair-recorded").length, 0);
});

test("later snapshots cannot substitute a different tip, even before the first guest", async t => {
  const { put, scan, trial } = setup(t);
  put(sample(11));
  await scan({ prepare: async () => null, log() {} });
  const data = sample(12);
  data.records[10].tip = "c".repeat(40);
  put(data);
  await scan();
  assert.equal(trial().reason, "ambiguous-original");
  assert.equal(trial().paired.length, 0);
});

test("a fresh snapshot while busy extends the pinned queue, stale delivery cannot rewind it", async t => {
  const { put, scan, trial, events } = setup(t);
  put(sample(11));
  const newer = sample(13);
  newer.asOf = "2026-12-07T00:00:00Z";
  const calls = [];
  await scan({ prepare: async (home, row) => {
    const job = await fake(home, row);
    return { ...job, run: async () => {
      calls.push(row.unitId);
      if (row.unitId === "unit-11") {
        put(newer);
        await scan();
      }
      return job.run();
    } };
  } });
  put(sample(11));
  await scan();
  assert.deepEqual(calls, ["unit-11", "unit-12", "unit-13"]);
  assert.equal(trial().status, "open");
  assert.equal(events("pair-recorded").length, 3);
});

test("restart with an orphaned dispatch stops without reissuing it", async t => {
  const { home, put, scan, trial, state } = setup(t);
  put(sample(11));
  await scan({ prepare: async () => null, log() {} });
  const snapshot = state();
  snapshot.trials["g-a"].pending = { unitId: "unit-11", token: "lost", pid: 0, since: Date.now() };
  writeFileSync(join(home, "shadow-trials.json"), JSON.stringify(snapshot));
  await scan();
  assert.equal(trial().reason, "shadow-interrupted");
  assert.deepEqual(trial().paired, []);
});

test("real replay with Tier A and unstamped normal reviews starts no trials", async t => {
  const f = earnedTrustFixture(t);
  for (let n = 1; n <= 11; n++) f.unit(n, { stakes: "tierA-invariant" });
  f.unit(12, { noStamp: true });
  // Even a qualifying copy of the former fixture must have no effect.
  writeFileSync(join(f.home, "earned-trust-v1.json"), JSON.stringify(sample(11)));
  await scanShadowTrials(f.home, { prepare: () => assert.fail("unexpected shadow") });
  const trust = await readEarnedTrust(f.home);
  assert.deepEqual(trust.groups.map(g => [g.stakes, g.qualified]), [["tierA-invariant", false]]);
  assert.ok(trust.records.at(-1).excludedReasons.includes("missing-review-stamp"));
  assert.deepEqual(readShadowTrials(f.home), { version: 1, asOf: Date.parse(trust.asOf), trials: {}, events: [] });
});

function sweptReplay(t) {
  const f = earnedTrustFixture(t);
  const previous = process.env.VIBESQUAD_WORKTREES_DIR;
  process.env.VIBESQUAD_WORKTREES_DIR = join(f.home, "worktrees");
  t.after(() => {
    if (previous === undefined) delete process.env.VIBESQUAD_WORKTREES_DIR;
    else process.env.VIBESQUAD_WORKTREES_DIR = previous;
  });
  const unit = (n, range) => f.unit(n, {
    range, provider: "antigravity-cli", model: "gemini-4-neon", labels: { "vs.review-writers": "claude" },
  }, { provider: "claude", model: "claude-sonnet-5-5" });
  for (let n = 1; n <= 10; n++) unit(n);
  return { ...f, unit };
}

test("usage refresh pairs a swept eleventh real replay unit without changing earned trust", async t => {
  const f = sweptReplay(t);
  const { home } = f;
  let refreshed, prompt;
  const run = async (seat, options) => {
    prompt = options.prompt;
    return { ok: true, text: JSON.stringify({ result: JSON.stringify({ verdict: "PASS", high: 0, medium: 0, low: 0 }) }) };
  };
  const observer = startShadowTrials({ home, prepare: (h, row) => prepareShadow(h, row, { run, capOpts: CODEX_CAPS }),
    subscribe: fn => onUsageRefresh(target => { refreshed = fn(target); }) });
  t.after(observer.stop);
  await observer.ready;
  const [start] = readShadowTrials(home).events;
  assert.equal(start.type, "trial-started");
  const range = f.change("src/cards/list.ts");
  const reviewerId = f.unit(11, range);
  f.change("src/cards/list.ts"); // HEAD has advanced since the review.
  assert.equal(existsSync(join(home, "worktrees", "Example", "unit-11")), false);
  // Refresh the reader's one-minute cache before the filtered export.
  const before = await readEarnedTrust(home, { fresh: true });
  assert.equal(before.records[10].repo, "Example");
  assert.equal(before.records[10].eligible, true);
  const { earnedTrust } = await getUsageExport({ home, git: () => "", now: () => Date.UTC(2026, 11, 18), since: "2026-12-17" });
  assert.deepEqual(earnedTrust.groups, before.groups);
  assert.ok(refreshed);
  await refreshed;
  const { events } = readShadowTrials(home);
  assert.deepEqual(events.map(e => e.type), ["trial-started", "pair-recorded"]);
  const [, pair] = events;
  assert.ok(prompt.endsWith(f.git("diff", range.base, range.tip, "--") + "\n"));
  assert.equal(start.triggerUnitId, before.records[9].unitId);
  assert.equal(pair.unitId, before.records[10].unitId);
  assert.equal(pair.authoritative.reviewerId, reviewerId);
  assert.equal(pair.shadow.labels["vs.shadow-trial"], before.groups[0].groupId);
  const after = await readEarnedTrust(home, { fresh: true });
  assert.deepEqual(after.records, before.records);
  assert.deepEqual(after.groups, before.groups);
});

test("real replay rejects a missing worktree outside the sanctuary or an ambiguous registered root", async t => {
  const f = sweptReplay(t);
  f.unit(11);
  const row = (await f.read()).records[10];
  assert.equal(row.eligible, true);
  process.env.VIBESQUAD_WORKTREES_DIR = join(f.home, "other");
  assert.deepEqual(await prepareShadow(f.home, row), { reason: "review-evidence" });

  process.env.VIBESQUAD_WORKTREES_DIR = join(f.home, "worktrees");
  const other = join(f.home, "other", "Example");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(f.home, "teams.json"), JSON.stringify({ teams: [
    { id: "squad", paths: [join(f.home, "Example")], lanes: [{ path: other }] },
  ] }));
  assert.deepEqual(await prepareShadow(f.home, row), { reason: "review-evidence" });
});

function guestTrial(t, { git = async () => "+change", run } = {}) {
  const ctx = setup(t);
  const data = sample(11);
  ctx.put(data);
  writeReview(ctx.home, data.records[10]);
  const refresh = () => ctx.scan({ log() {}, prepare: (home, row) => prepareShadow(home, row, { git, run, capOpts: CODEX_CAPS }) });
  return { ...ctx, refresh };
}

test("a full prompt exceeding the guest byte limit blocks before dispatch, without truncation", async t => {
  for (const patch of ["x".repeat(95_999), "界".repeat(32_001), "+a\0b"]) {
    let calls = 0;
    const { home, refresh, trial, events } = guestTrial(t, {
      git: async () => patch, run: async () => { calls++; },
    });
    await refresh();
    assert.equal(calls, 0);
    assert.equal(existsSync(join(home, "dispatch-slots.json")), false);
    assert.equal(trial().status, "open");
    assert.equal(events("candidate-unavailable")[0].reason, "diff-unavailable");
    assert.equal(events("trial-stopped").length, 0);
  }
});

test("a seat refusing its argument before launch blocks the pair, with no interruption", async t => {
  let spawns = 0, refusal;
  const { refresh, trial } = guestTrial(t, { run: async (_, options) => {
    const seat = { provider: "antigravity-cli", model: "gemini-4-neon" };
    refusal = await runGuestSeat(seat, { ...options, prompt: "x".repeat(96_001),
      spawnImpl: () => { spawns++; throw Error("unexpected spawn"); } });
    return refusal;
  } });
  await refresh();
  assert.equal(spawns, 0);
  assert.equal(refusal.dispatched, false);
  assert.equal(refusal.promptRefused, true);
  assert.equal(trial().status, "open");
  assert.equal(trial().unavailable.reason, "diff-unavailable");
});

test("a confirmed pre-dispatch availability refusal remains retryable", async t => {
  const { refresh, scan, trial, events } = guestTrial(t, {
    run: (_, options) => runGuestSeat({ provider: "missing", model: "missing" }, options),
  });
  for (let i = 0; i < 4; i++) await refresh();
  assert.equal(trial().status, "open");
  assert.equal(events("candidate-unavailable").length, 1);
  assert.equal(trial().unavailable.reason, "no-candidate");
  await scan();
  assert.equal(trial().paired.length, 1);
});

test("single JSON and bare Markdown fences are accepted after parsing guest output", async t => {
  for (const language of ["json", "JSON", ""]) {
    const answer = JSON.stringify({ verdict: "PASS", high: 0, medium: 0, low: 2 });
    const result = "  ```" + language + "\r\n" + answer + "\r\n```\n";
    const { refresh, events } = guestTrial(t, { run: async () => ({ ok: true, text: JSON.stringify({ result }) }) });
    await refresh();
    assert.equal(events("pair-recorded")[0].shadow.counts.low, 2);
    assert.equal(events("trial-stopped").length, 0);
  }
});

test("a malformed guest answer has its own terminal reason and is never reissued", async t => {
  for (const text of ["bad JSON", '{"verdict":"PASS","high":1,"medium":0,"low":0}',
    'explanation\n```json\n{"verdict":"PASS","high":0,"medium":0,"low":0}\n```']) {
    let calls = 0;
    const { refresh, events, trial } = guestTrial(t, { run: async () => { calls++; return { ok: true, text }; } });
    await refresh();
    await refresh();
    assert.equal(calls, 1);
    assert.equal(trial().status, "stopped");
    assert.equal(events("trial-stopped")[0].reason, "malformed-answer");
    assert.equal(events("pair-recorded").length, 0);
  }
});

for (const reason of ["review-evidence", "diff-unavailable"]) {
  test(reason + " is cached for a scan, rechecked once, then stopped durably", async t => {
    const { put, scan, trial, events } = setup(t);
    put(sample(12));
    let attempts = 0;
    const refresh = () => scan({ log() {}, prepare: async (home, row) => {
      attempts++;
      if (reason === "diff-unavailable") writeReview(home, row);
      return prepareShadow(home, row, { git: async () => null });
    } });
    await refresh();
    assert.equal(trial().status, "open");
    assert.equal(trial().unavailable.reason, reason);
    await refresh();
    assert.equal(attempts, 1);
    assert.equal(trial().status, "open");
    await refresh();
    await refresh();
    assert.equal(attempts, 2);
    assert.equal(events("candidate-unavailable").length, 1);
    assert.equal(events("trial-stopped").length, 1);
    assert.equal(events("trial-stopped")[0].reason, reason);
    assert.equal(events("trial-stopped")[0].unitId, "unit-11");
    assert.equal(trial().status, "stopped");
    assert.deepEqual(trial().paired, []);
  });
}

test("the final recheck can recover the same pinned diff without redundant Git work", async t => {
  let reads = 0;
  const { refresh, trial, events } = guestTrial(t, {
    git: async () => { if (++reads === 1) throw Error("temporary Git failure"); return "+recovered"; },
    run: async () => ({ ok: true, text: '{"verdict":"PASS","high":0,"medium":0,"low":0}' }),
  });
  await refresh();
  await refresh();
  assert.equal(reads, 1);
  await refresh();
  assert.equal(reads, 2);
  assert.equal(events("pair-recorded")[0].unitId, "unit-11");
  assert.equal(trial().blocked, undefined);
  assert.equal(trial().status, "open");
});

test("an error after the CLI starts cannot masquerade as a safe refusal", async t => {
  let calls = 0;
  function spawnImpl() {
    calls++;
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end() {
      child.emit("spawn");
      child.stderr.emit("data", "Prompt exceeds this seat's 96,000-character CLI limit");
      child.exitCode = 1;
      child.emit("exit", 1);
    } };
    return child;
  }
  const { refresh, events } = guestTrial(t, {
    run: (seat, options) => runGuestSeat(seat, { ...options, spawnImpl }),
  });
  await refresh();
  await refresh();
  assert.equal(calls, 1);
  assert.equal(events("trial-stopped")[0].reason, "shadow-interrupted");
  assert.equal(events("candidate-unavailable").length, 0);
});
