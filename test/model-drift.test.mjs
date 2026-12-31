// @mod registry R3: drift check, injected fakes only (no live CLI).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { diffRegistry, isDriftOff, runDriftCheck, clearDriftOff, needsYouFor } from "../server/model-drift.mjs";
import { logItemId } from "../server/decisions.mjs";
import { validateModelRegistry } from "../server/provider-registry.mjs";

const NOW = Date.parse("2026-12-12T12:00:00Z");
const row = (o) => ({ provider: "opencode", id: "a/x", family: "deepseek", pool: "opencode", priceRef: "plan", status: "active", retireDate: null, bestRoles: [], source: "t", ...o });
const tmp = () => path.join(fs.mkdtempSync(path.join(process.env.VS_TEST_TMPDIR || os.tmpdir(), "drift-")), "model-drift.json");
const lists = (ids, loaded = true) => ({ opencode: { loaded, ids } });
async function run(rows, l, file, extra = {}) {
  const logged = [];
  const r = await runDriftCheck({ rows, probe: async () => l, log: (e) => logged.push(e), now: NOW, file, ...extra });
  return { logged, r };
}

test("a removed live id raises exactly one needs-you; the second run none", async () => {
  const file = tmp();
  const rows = [row({ id: "a/x" }), row({ id: "a/y" })];
  const a = await run(rows, lists(["a/x"]), file);
  assert.equal(a.logged.length, 1);
  assert.equal(a.logged[0].type, "blocker");
  assert.match(a.logged[0].text, /a\/y/);
  assert.equal(a.logged[0].do, "mark off");
  assert.ok(a.logged[0].alt.every((x) => x.length <= 240));
  const b = await run(rows, lists(["a/x"]), file);
  assert.equal(b.logged.length, 0);
});

test("a failed list raises nothing (unknown, never gone)", async () => {
  const rows = [row({ id: "a/x", retireDate: "2026-12-15" })];
  const queueResearch = async () => assert.fail("unknown providers cannot queue research");
  const a = await run(rows, lists(["a/unconfirmed"], false), tmp(), { queueResearch });
  assert.equal(a.logged.length, 0);
  const t = await runDriftCheck({ rows, probe: async () => { throw new Error("boom"); }, log: () => assert.fail(), queueResearch, now: NOW, file: tmp() });
  assert.equal(t.raised.length, 0);
});

test("research queues one dated card per drift kind and dedupes from persisted state after restart", async () => {
  const rows = [
    row({ id: "a/watched", status: "watch" }),
    row({ id: "a/retiring", retireDate: "2026-12-15" }),
    row({ id: "a/gone" }),
  ];
  const file = tmp();
  const live = lists(["a/new", "a/second-new", "a/watched", "a/retiring"]);
  const cards = [];
  const queueResearch = async (ideas) => { cards.push(...ideas); };
  const first = await run(rows, live, file, { queueResearch });
  assert.equal(first.logged.length, 4); // the two new ids share a needs-you
  const expected = [
    "new-on-sub: a/watched (2026-12-12)",
    "retiring: a/retiring (2026-12-12)",
    "gone: a/gone (2026-12-12)",
    "new: a/new (2026-12-12)",
    "new: a/second-new (2026-12-12)",
  ];
  assert.deepEqual(cards, expected);
  const restartedFile = tmp();
  fs.copyFileSync(file, restartedFile);
  const restarted = await run(rows, live, restartedFile, {
    queueResearch: async () => assert.fail("persisted drift keys already queued research"),
    now: NOW + 7 * 86400_000,
  });
  assert.deepEqual(restarted.logged, []);
});

test("a live id without a row is new (add as trial row)", async () => {
  const a = await run([row({ id: "a/x" })], lists(["a/x", "a/z"]), tmp());
  assert.equal(a.logged.length, 1);
  assert.equal(a.logged[0].do, "add as watch row");
});

test("retiring: 14 days triggers, 15 does not; lean names replacedBy", async () => {
  const day = (n) => new Date(NOW + n * 86400_000).toISOString().slice(0, 10);
  const in14 = diffRegistry({ rows: [row({ id: "a/x", retireDate: day(14), replacedBy: "GEMINI_TOP_MODEL" })], lists: lists(["a/x"]), now: NOW });
  assert.deepEqual(in14.map((c) => c.kind), ["retiring"]);
  assert.match(needsYouFor(in14[0]).do, /swap to GEMINI_TOP_MODEL/);
  assert.equal(diffRegistry({ rows: [row({ id: "a/x", retireDate: day(15) })], lists: lists(["a/x"]), now: NOW }).length, 0);
});

test("a gone active row reads as off until cleared; a gone trial row does not", async () => {
  const file = tmp();
  await run([row({ id: "a/x" }), row({ id: "a/t", status: "trial" })], lists([]), file);
  assert.equal(isDriftOff("a/x", { file }), true);
  assert.equal(isDriftOff("A/X", { file }), true);
  assert.equal(isDriftOff("a/t", { file }), false);
  clearDriftOff("a/x", { file });
  assert.equal(isDriftOff("a/x", { file }), false);
});

test("watch rows: never gone; on a live list they are new-on-sub; validator rules", async () => {
  const w = row({ id: "xai/grok-5", status: "watch", family: "grok", pool: undefined, priceRef: undefined });
  const a = await run([w], lists([]), tmp());
  assert.equal(a.logged.length, 0);
  const b = await run([w], lists(["xai/grok-5"]), tmp());
  assert.equal(b.logged.length, 1);
  assert.match(b.logged[0].text, /watch row/);
  assert.equal(b.logged[0].do, "add as trial row");
  assert.deepEqual(validateModelRegistry({ rows: [w], ladder: {}, chains: {}, tiers: {} }), []);
  assert.match(validateModelRegistry({ rows: [{ ...w, family: "" }] }).join(), /watch row needs a family/);
  assert.match(validateModelRegistry({ rows: [{ ...w, source: "" }] }).join(), /source note missing/);
  assert.match(validateModelRegistry({ rows: [{ ...w, bestRoles: [{ role: "*", stakes: "top", thinking: null }] }] }).join(), /watch row has a ladder slot/);
});

// ---- review-Opus rn-09992b55df52 fixes ----
import { driftDue, liveLists, lineModelList, readDriftState } from "../server/model-drift.mjs";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import { readInboxCards } from "../server/inbox.mjs";

// real `agy models` output (12-12, agy 1.5.29): thinking-suffixed ids only
const AGY_REAL = `gemini-4-neon-high gemini-4-neon-xhigh gemini-4-neon-medium gemini-4-neon-low gemini-4-carbon-medium gemini-4-carbon-high gemini-4-carbon-low
gemini-4-hydrogen-high gemini-4-hydrogen-xhigh gemini-4-hydrogen-medium gemini-4-hydrogen-low gemini-pro-orchestrator-neon gemini-pro-orchestrator gemini-pro-orchestrator-argon
claude-opus-5-5-low claude-opus-5-5-medium claude-opus-5-5-high claude-sonnet-5-5-low claude-sonnet-5-5-medium claude-sonnet-5-5-high`.split(/\s+/);
const agyRow = (o) => row({ provider: "antigravity-cli", pool: "antigravity-cli", family: "gemini", ...o });
const agyRows = [agyRow({ id: "gemini-4-neon" }), agyRow({ id: "gemini-4-carbon" }), agyRow({ id: "gemini-4-neon-low" }), agyRow({ id: "claude-opus-5-5-high" }), agyRow({ id: "claude-sonnet-5-5-medium" })];
const agyLists = (ids = AGY_REAL, loaded = true) => ({ "antigravity-cli": { loaded, ids } });

test("agy suffixed list: base rows are present, variants of known models are not new, unknown ones collapse to their base", () => {
  const ch = diffRegistry({ rows: agyRows, lists: agyLists(), now: NOW });
  assert.deepEqual(ch.filter((c) => c.kind === "gone"), []);
  assert.deepEqual(ch.map((c) => `${c.kind}:${c.id}`).sort(), ["new:gemini-4-hydrogen", "new:gemini-pro-orchestrator", "new:gemini-pro-orchestrator-argon", "new:gemini-pro-orchestrator-neon"]);
  // a base row really missing is still gone
  const gone = diffRegistry({ rows: agyRows, lists: agyLists(AGY_REAL.filter((x) => !x.startsWith("gemini-4-carbon"))), now: NOW });
  assert.deepEqual(gone.filter((c) => c.kind === "gone").map((c) => c.id), ["gemini-4-carbon"]);
});

test("run: agy fixture marks no active row off and raises ONE digest for its new ids", async () => {
  const file = tmp();
  const { logged } = await run(agyRows, agyLists(), file);
  assert.equal(logged.length, 1);
  assert.match(logged[0].text, /4 models with no registry row/);
  assert.equal(isDriftOff("gemini-4-neon", { file }), false);
  assert.equal(isDriftOff("gemini-4-carbon", { file }), false);
});

test("a failed probe of one provider does not re-arm that provider's sent items (3 runs)", async () => {
  const file = tmp();
  const ids = Array.from({ length: 12 }, (_, i) => `a/n${i}`);
  const both = (agyOk) => ({ opencode: { loaded: true, ids: ["a/x"] }, "antigravity-cli": { loaded: agyOk, ids: agyOk ? AGY_REAL.concat(ids.map((x) => x.replace("a/", "gemini-z-"))) : [] } });
  const rows = [row({ id: "a/x" }), ...agyRows];
  const r1 = await run(rows, both(true), file);
  const sent1 = r1.r.raised.length;
  assert.ok(sent1 >= 1);
  const r2 = await run(rows, both(false), file); // agy failed
  assert.equal(r2.logged.length, 0);
  const r3 = await run(rows, both(true), file);
  assert.ok(r3.logged.every((e) => !/gemini-4-hydrogen/.test(e.text)), "already-sent ids are not re-sent");
  assert.equal(r3.logged.length, 0, "run 1 listed every new id, so run 3 has nothing left");
});

test("new ids: ONE card per provider lists every id, truncated with +N more; next run raises nothing", async () => {
  const file = tmp();
  const few = Array.from({ length: 5 }, (_, i) => `go/m${i}`);
  const f = await run([row({ id: "a/x" })], lists(["a/x", ...few]), tmp());
  assert.equal(f.logged.length, 1);
  for (const id of few) assert.ok(f.logged[0].text.includes(id.slice(3)), `lists ${id}`);
  assert.doesNotMatch(f.logged[0].text, /more/);
  assert.equal(f.logged[0].do, "add all as watch rows");
  const ids = Array.from({ length: 40 }, (_, i) => `go/model-${i}`);
  const a = await run([row({ id: "a/x" })], lists(["a/x", ...ids]), file);
  assert.equal(a.logged.length, 1);
  assert.ok(a.logged[0].text.length <= 240);
  assert.match(a.logged[0].text, /40 models with no registry row/);
  assert.match(a.logged[0].text, /\+\d+ more\./);
  assert.equal((await run([row({ id: "a/x" })], lists(["a/x", ...ids]), file)).logged.length, 0);
});

test("a seeded watch row (listed) never raises new-on-sub while it stays on the list", async () => {
  const w = row({ id: "go/seed", status: "watch", listed: true, pool: undefined, priceRef: undefined });
  assert.equal((await run([w], lists(["go/seed"]), tmp())).logged.length, 0);
});

test("a cached list (codex cache file) raises new but never gone", async () => {
  const rows = [row({ provider: "codex", id: "gpt-x", pool: "codex" })];
  const file = tmp();
  const a = await run(rows, { codex: { loaded: true, cached: true, ids: ["gpt-y"] } }, file);
  assert.deepEqual(a.r.changes.map((c) => c.kind), ["new"]);
  assert.equal(isDriftOff("gpt-x", { file }), false);
});

test("a failed probe does not advance lastRunAt (retry in hours, not a week); a good run does", async () => {
  const file = tmp();
  await run([row({ id: "a/x" })], lists([], false), file, { now: NOW });
  assert.equal(readDriftState(file).lastRunAt, 0);
  assert.equal(driftDue({ now: NOW + 3600_000, file }), false, "not before the retry gap");
  assert.equal(driftDue({ now: NOW + 4 * 3600_000, file }), true);
  await run([row({ id: "a/x" })], lists(["a/x"]), file, { now: NOW });
  assert.equal(readDriftState(file).lastRunAt, NOW);
  assert.equal(driftDue({ now: NOW + 3600_000, file }), false);
});

test("retiring without replacedBy: plain alt", () => {
  const n = needsYouFor({ kind: "retiring", id: "a/x", provider: "opencode", days: 3, row: row({ retireDate: "2026-12-15" }) });
  assert.deepEqual(n.alt, ["mark off now; no replacement row yet"]);
});

test("model drift probes a new provider's registered CLI and normalizes its thinking suffixes", async () => {
  const acme = { cli: "acme-cli", modelDrift: { lines: ["catalog"], thinkingSuffixes: true } };
  const probeLineModels = provider => lineModelList(provider, {
    execImpl: (file, args, options, done) => {
      assert.equal(file, "acme-cli");
      assert.deepEqual(args, ["catalog"]);
      done(null, "acme/main-high\nacme/main-low\n");
    },
  });
  assert.equal((await lineModelList(acme, { execImpl: (f, a, o, cb) => cb(new Error("x"), "") })).loaded, false);
  const registry = { acme };
  const lists = await liveLists({ registry, probeModelLists: async () => ({}), probeLineModels });
  assert.deepEqual(lists.acme, { loaded: true, ids: ["acme/main-high", "acme/main-low"] });
  assert.deepEqual(diffRegistry({ rows: [], lists, registry }), [{ kind: "new", id: "acme/main", provider: "acme" }]);
});

test("model drift distinguishes a missing catalog cache from a live CLI list", async () => {
  const lists = await liveLists({
    probeModelLists: async () => ({}),
    codexListedModels: () => ({ source: "fallback", models: [] }),
    probeLineModels: async () => ({ loaded: true, ids: ["example/model"] }),
  });
  assert.deepEqual(lists.codex, { loaded: false, cached: true, ids: [] });
  assert.deepEqual(lists.opencode, { loaded: true, ids: ["example/model"] });
});

test("duty hook: boot queues a Usage card, and an inbox failure still leaves a needs-you", async () => {
  const dir = fs.mkdtempSync(path.join(process.env.VS_TEST_TMPDIR || os.tmpdir(), "drifthook-"));
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevTeams = process.env.VIBESQUAD_TEAMS_FILE;
  process.env.VIBESQUAD_HOME = dir;
  process.env.VIBESQUAD_TEAMS_FILE = path.join(dir, "teams.json");
  fs.writeFileSync(process.env.VIBESQUAD_TEAMS_FILE, JSON.stringify({ teams: [
    { id: "vibesquad", lanes: [{ id: "usage", code: "usa" }] },
    { id: "no-usage", lanes: [] },
  ] }));
  let probes = 0;
  const server = { before: () => () => {}, on: () => () => {} };
  const mk = (modelDrift) => createPlugin({ startWatcher: true, watchIntervalMs: 20, setLabels: async () => {}, archiveAgent: async () => {}, modelDrift })(server);
  try {
    const none = mk({ file: path.join(dir, "none.json"), bootDelayMs: 0 }); // no probe: NODE_TEST_CONTEXT guard keeps the real CLIs unspawned
    const stop = mk({ file: path.join(dir, "d.json"), bootDelayMs: 0, team: "vibesquad", probe: async () => {
      probes++;
      // This fixture lists one new id. A cached list avoids fixture-induced removals.
      return { opencode: { loaded: true, cached: true, ids: ["zzz/never-heard"] } };
    } });
    const stopMissing = mk({ file: path.join(dir, "missing.json"), bootDelayMs: 0, team: "no-usage", probe: async () => lists(["zzz/other"]) });
    await new Promise((r) => setTimeout(r, 400));
    stop(); none(); stopMissing();
    assert.equal(probes, 1);
    assert.equal(fs.existsSync(path.join(dir, "none.json")), false);
    const st = JSON.parse(fs.readFileSync(path.join(dir, "d.json"), "utf8"));
    assert.ok(Object.keys(st.raised).some((k) => k.startsWith("zzz/never-heard|new")));
    const cards = readInboxCards(dir);
    assert.deepEqual(cards.map(({ teamId, laneId, text, source }) => ({ teamId, laneId, text, source })), [
      { teamId: "vibesquad", laneId: "usage", text: `new: zzz/never-heard (${st.raised["zzz/never-heard|new"].at.slice(0, 10)})`, source: "model-drift" },
    ]);
    const entries = fs.readFileSync(path.join(dir, "teams", "no-usage", "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(entries.filter((entry) => entry.type === "needs-you").length, 0);
    const ask = entries.find((entry) => entry.type === "blocker" && entry.text.includes("zzz/other"));
    assert.ok(ask);
    assert.equal(ask.lane, "vibesquad");
    // idea-3461: the stored card id is derived under the hook's Squad, not runDriftCheck's "vibesquad" default.
    const stMissing = JSON.parse(fs.readFileSync(path.join(dir, "missing.json"), "utf8"));
    assert.equal(stMissing.raised["zzz/other|new"].itemId, logItemId("no-usage", ask));
    assert.notEqual(stMissing.raised["zzz/other|new"].itemId, logItemId("vibesquad", ask));
    assert.equal(stMissing.raised["zzz/other|new"].type, "blocker");
  } finally {
    prevHome === undefined ? delete process.env.VIBESQUAD_HOME : (process.env.VIBESQUAD_HOME = prevHome);
    prevTeams === undefined ? delete process.env.VIBESQUAD_TEAMS_FILE : (process.env.VIBESQUAD_TEAMS_FILE = prevTeams);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("multi-id new card points at the full list per provider", () => {
  const want = { "antigravity-cli": "`agy models`", opencode: "`opencode models`", codex: "models_cache.json" };
  for (const [provider, ptr] of Object.entries(want)) {
    const n = needsYouFor({ kind: "new", provider, ids: ["m/a", "m/b"] });
    assert.ok(n.decides.includes(`Full list: `) && n.decides.includes(ptr), `${provider}: ${n.decides}`);
    if (provider !== "opencode") assert.ok(!n.decides.includes("`opencode models`"), provider);
  }
});

// idea-3426: a re-armed new / new-on-sub / gone / retiring key closes its needs-you card, through `log` only
async function runClose(rows, l, file, extra = {}) {
  const entries = [];
  const r = await runDriftCheck({ rows, probe: async () => l, log: (e) => { entries.push(e); }, now: NOW, file, ...extra });
  const asks = entries.filter((e) => e.type !== "decision");
  return { entries, asks, closes: entries.filter((e) => e.type === "decision"), r };
}
const cases = {
  new: { rows: [row({ id: "a/x" })], on: lists(["a/x", "a/fresh"]), off: lists(["a/x"]) },
  "new-on-sub": { rows: [row({ id: "a/x" }), row({ id: "a/w", status: "watch" })], on: lists(["a/x", "a/w"]), off: lists(["a/x"]) },
  gone: { rows: [row({ id: "a/x" }), row({ id: "a/y" })], on: lists(["a/x"]), off: lists(["a/x", "a/y"]) },
  retiring: { rows: [row({ id: "a/x", retireDate: "2026-12-15" })], on: lists(["a/x"]), off: lists(["a/x"]), clear: [row({ id: "a/x", retireDate: null })] },
};
for (const [kind, c] of Object.entries(cases)) {
  test(`${kind}: a raised blocker skips the closing decision log when cleared and re-arms; a failed probe does not clear it`, async () => {
    const file = tmp();
    const a = await runClose(c.rows, c.on, file);
    assert.equal(a.asks.length, 1);
    assert.equal(a.asks[0].type, "blocker");
    assert.equal(a.asks[0].lane, "vibesquad");
    assert.equal(a.closes.length, 0);
    const id = logItemId("vibesquad", a.asks[0]);
    assert.match(id, /^ny-[0-9a-f]{20}$/);
    const fail = await runClose(c.rows, { opencode: { loaded: false, ids: [] } }, file);
    assert.equal(fail.closes.length, 0, "a failed probe never closes");
    assert.ok(Object.keys(readDriftState(file).raised).length > 0, "a failed probe keeps the raised key");
    const ok = await runClose(c.clear ?? c.rows, c.off, file);
    assert.equal(ok.closes.length, 0, "idea-4630 L2: blocker has no Decide card, so clearing skips decision log");
    assert.equal(readDriftState(file).pendingCloses, undefined);
    assert.deepEqual(readDriftState(file).raised, {}, "clearing re-arms the condition");
    const again = await runClose(c.rows, c.on, file);
    assert.equal(again.asks.length, 1, "re-armed condition raises again when drift returns");
  });
}

test("idea-4630 L2: a legacy needs-you entry still emits a closing decision log when cleared", async () => {
  const file = tmp();
  const c = cases.new;
  const legacy = logItemId("vibesquad", { ts: "2026-12-01T00:00:00.000Z", agent: "model-drift", lane: "model-agnostic-ops", type: "needs-you", text: "old card" });
  fs.writeFileSync(file, JSON.stringify({ raised: { "a/fresh|new": { at: "2026-12-01T00:00:00Z", provider: "opencode", itemId: legacy, team: "vibesquad" } }, off: {}, tick: 0, lastRunAt: 0, retryAfter: 0 }));
  const fail = await runClose(c.rows, { opencode: { loaded: false, ids: [] } }, file);
  assert.equal(fail.closes.length, 0, "a failed probe never closes");
  const ok = await runClose(c.rows, c.off, file);
  assert.equal(ok.closes.length, 1);
  assert.equal(ok.closes[0].type, "decision");
  assert.deepEqual(ok.closes[0].closes, [legacy]);
  assert.equal((await runClose(c.rows, c.off, file)).closes.length, 0, "closes once");
});

test("idea-3461: a failed state write logs no close (no duplicate close on the retry); a good write closes a legacy card once under the given team", async () => {
  const file = tmp();
  const c = cases.new;
  const a = await runClose(c.rows, c.on, file, { team: "squad-z" });
  const id = logItemId("squad-z", a.asks[0]);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).raised["a/fresh|new"].itemId, id);
  // Seed a legacy needs-you entry (no type: "blocker") to verify close ordering around state writes.
  const legacyFile = tmp();
  const legacyId = logItemId("squad-z", { ts: "2026-12-01T00:00:00.000Z", agent: "model-drift", lane: "model-agnostic-ops", type: "needs-you", text: "legacy card" });
  fs.writeFileSync(legacyFile, JSON.stringify({ raised: { "a/fresh|new": { at: "2026-12-01T00:00:00Z", provider: "opencode", itemId: legacyId, team: "squad-z" } }, off: {}, tick: 0, lastRunAt: 0, retryAfter: 0 }));
  fs.mkdirSync(`${legacyFile}.${process.pid}.tmp`); // the temp-file write now fails
  const entries = [];
  await assert.rejects(runDriftCheck({ rows: c.rows, probe: async () => c.off, log: (e) => entries.push(e), now: NOW, file: legacyFile, team: "squad-z" }));
  assert.deepEqual(entries.filter((e) => e.type === "decision"), [], "no close before the state is saved");
  fs.rmdirSync(`${legacyFile}.${process.pid}.tmp`);
  const ok = await runClose(c.rows, c.off, legacyFile, { team: "squad-z" });
  assert.deepEqual(ok.closes.map((e) => e.closes), [[legacyId]]);
  // newText stays within the 240-char field, so the id derived from the logged entry matches the stored one.
  const many = Array.from({ length: 40 }, (_, i) => `vendor/model-${i}-with-a-long-name`);
  const big = await runClose([row({ id: "a/x" })], lists(["a/x", ...many]), tmp(), { team: "squad-z" });
  assert.ok(big.asks[0].text.length <= 240);
});

test("idea-3461: an upgrade keeps a pre-team-scoping entry's saved id on close, while new entries persist their team", async () => {
  const file = tmp();
  const c = cases.new;
  const legacy = logItemId("vibesquad", { ts: "2026-12-01T00:00:00.000Z", agent: "model-drift", lane: "model-agnostic-ops", type: "needs-you", text: "old card" });
  fs.writeFileSync(file, JSON.stringify({ raised: { "a/fresh|new": { at: "2026-12-01T00:00:00Z", provider: "opencode", itemId: legacy } }, off: {}, tick: 0, lastRunAt: 0, retryAfter: 0 }));
  const ok = await runClose(c.rows, c.off, file, { team: "squad-z" });
  assert.deepEqual(ok.closes.map((e) => e.closes), [[legacy]], "closes the saved legacy id, not one re-derived under squad-z");
  const fresh = tmp();
  const a = await runClose(c.rows, c.on, fresh, { team: "squad-z" });
  assert.equal(JSON.parse(fs.readFileSync(fresh, "utf8")).raised["a/fresh|new"].team, "squad-z");
  assert.equal(JSON.parse(fs.readFileSync(fresh, "utf8")).raised["a/fresh|new"].itemId, logItemId("squad-z", a.asks[0]));
});

test("idea-4053 L1: a pre-team-scoping card in a non-default Squad closes by the id it has in that Squad's log", async () => {
  const c = cases.new;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "drift-l1-"));
  const file = path.join(dir, "d.json");
  const at = "2026-12-01T00:00:00.000Z";
  const entry = { ts: at, agent: "model-drift", lane: "model-agnostic-ops", type: "needs-you", text: "new: a/fresh (2026-12-01)" };
  fs.mkdirSync(path.join(dir, "teams", "squad-z"), { recursive: true });
  fs.writeFileSync(path.join(dir, "teams", "squad-z", "log.jsonl"), JSON.stringify(entry) + "\n");
  const legacy = logItemId("vibesquad", entry);
  fs.writeFileSync(file, JSON.stringify({ raised: { "a/fresh|new": { at, provider: "opencode", itemId: legacy } }, off: {}, tick: 0, lastRunAt: 0, retryAfter: 0 }));
  const ok = await runClose(c.rows, c.off, file, { team: "squad-z" });
  const closed = ok.closes.flatMap((e) => e.closes);
  assert.ok(closed.includes(legacy), "still closes the saved id");
  assert.ok(closed.includes(logItemId("squad-z", entry)), "also closes the id the card has in squad-z");
});

test("idea-4053 L1: two same-timestamp drift cards: clearing one closes only that card and its legacy id", async () => {
  const c = cases.new;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "drift-l1b-"));
  const file = path.join(dir, "d.json");
  const at = "2026-12-01T00:00:00.000Z";
  const mk = (text) => ({ ts: at, agent: "model-drift", lane: "model-agnostic-ops", type: "needs-you", text });
  const a = mk("new: a/fresh (2026-12-01)"), b = mk("new: b/other (2026-12-01)");
  fs.mkdirSync(path.join(dir, "teams", "squad-z"), { recursive: true });
  fs.writeFileSync(path.join(dir, "teams", "squad-z", "log.jsonl"), JSON.stringify(a) + "\n" + JSON.stringify(b) + "\n");
  const idA = logItemId("vibesquad", a), idB = logItemId("vibesquad", b);
  fs.writeFileSync(file, JSON.stringify({ raised: {
    "a/fresh|new": { at, provider: "opencode", itemId: idA },
    "b/other|new": { at, provider: "opencode", itemId: idB },
  }, off: {}, tick: 0, lastRunAt: 0, retryAfter: 0 }));
  const ok = await runClose(c.rows, lists(["a/x", "b/other"]), file, { team: "squad-z" });
  const closed = ok.closes.flatMap((e) => e.closes);
  assert.ok(closed.includes(idA) && closed.includes(logItemId("squad-z", a)), "cleared card closes under both ids");
  assert.ok(!closed.includes(idB) && !closed.includes(logItemId("squad-z", b)), "still-active sibling stays open");
});

test("idea-4053 L2: a close whose append throws is kept in the state and retried on the next run", async () => {
  const file = tmp();
  const c = cases.new;
  const id = logItemId("squad-z", { ts: "2026-12-01T00:00:00.000Z", agent: "model-drift", lane: "model-agnostic-ops", type: "needs-you", text: "legacy card" });
  fs.writeFileSync(file, JSON.stringify({ raised: { "a/fresh|new": { at: "2026-12-01T00:00:00Z", provider: "opencode", itemId: id, team: "squad-z" } }, off: {}, tick: 0, lastRunAt: 0, retryAfter: 0 }));
  const failing = await runDriftCheck({ rows: c.rows, probe: async () => c.off, log: () => { throw new Error("append failed"); }, now: NOW, file, team: "squad-z" });
  assert.equal(failing.failed, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).pendingCloses, [id]);
  const retry = await runClose(c.rows, c.off, file, { team: "squad-z" });
  assert.deepEqual(retry.closes.map((e) => e.closes), [[id]]);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).pendingCloses, undefined);
  assert.equal((await runClose(c.rows, c.off, file, { team: "squad-z" })).closes.length, 0, "closed once");
});

test("a legacy raised entry with no item id re-arms without throwing or closing", async () => {
  const file = tmp();
  fs.writeFileSync(file, JSON.stringify({ raised: { "a/y|gone": { at: "2026-12-01T00:00:00Z", provider: "opencode" }, "a/z|new": "2026-12-01T00:00:00Z" }, off: {}, tick: 0, lastRunAt: 0, retryAfter: 0 }));
  const rows = [row({ id: "a/x" }), row({ id: "a/y" })];
  const { closes } = await runClose(rows, lists(["a/x", "a/y"]), file, { rows });
  assert.deepEqual(closes, []);
});

test("idea-4079: several resolved legacy keys read the Squad log once per check", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "drift-once-"));
  const file = path.join(dir, "d.json");
  const at = "2026-12-01T00:00:00.000Z";
  const mk = (text) => ({ ts: at, agent: "model-drift", lane: "model-agnostic-ops", type: "needs-you", text });
  const a = mk("new: a/fresh (2026-12-01)"), b = mk("new: b/other (2026-12-01)");
  const logFile = path.join(dir, "teams", "squad-z", "log.jsonl");
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(logFile, JSON.stringify(a) + "\n" + JSON.stringify(b) + "\n");
  fs.writeFileSync(file, JSON.stringify({ raised: {
    "a/fresh|new": { at, provider: "opencode", itemId: logItemId("vibesquad", a) },
    "b/other|new": { at, provider: "opencode", itemId: logItemId("vibesquad", b) },
  }, off: {}, tick: 0, lastRunAt: 0, retryAfter: 0 }));
  const orig = fs.readFileSync;
  let logReads = 0;
  t.mock.method(fs, "readFileSync", (p, ...rest) => { if (String(p) === logFile) logReads++; return orig(p, ...rest); });
  const ok = await runClose([row({ id: "a/x" })], lists(["a/x"]), file, { team: "squad-z" });
  const closed = ok.closes.flatMap((e) => e.closes);
  assert.ok(closed.includes(logItemId("squad-z", a)) && closed.includes(logItemId("squad-z", b)));
  assert.equal(logReads, 1);
});

test("idea-4076: a transient Squad log read error keeps the saved condition so a later check closes the legacy card", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "drift-transient-"));
  const file = path.join(dir, "d.json");
  const at = "2026-12-01T00:00:00.000Z";
  const entry = { ts: at, agent: "model-drift", lane: "model-agnostic-ops", type: "needs-you", text: "new: a/fresh (2026-12-01)" };
  const logFile = path.join(dir, "teams", "squad-z", "log.jsonl");
  fs.mkdirSync(logFile, { recursive: true }); // reading a directory fails with EISDIR (not ENOENT)
  const legacy = logItemId("vibesquad", entry);
  fs.writeFileSync(file, JSON.stringify({ raised: { "a/fresh|new": { at, provider: "opencode", itemId: legacy } }, off: {}, tick: 0, lastRunAt: 0, retryAfter: 0 }));
  const first = await runClose([row({ id: "a/x" })], lists(["a/x"]), file, { team: "squad-z" });
  assert.deepEqual(first.closes, []);
  assert.ok(JSON.parse(fs.readFileSync(file, "utf8")).raised["a/fresh|new"], "saved condition kept");
  fs.rmSync(logFile, { recursive: true });
  fs.writeFileSync(logFile, JSON.stringify(entry) + "\n");
  const second = await runClose([row({ id: "a/x" })], lists(["a/x"]), file, { team: "squad-z" });
  const closed = second.closes.flatMap((e) => e.closes);
  assert.ok(closed.includes(legacy) && closed.includes(logItemId("squad-z", entry)));
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).raised["a/fresh|new"], undefined);
});
