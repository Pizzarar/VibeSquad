// idea-2821: the 100k lead token flag is a nudge to the lead only, never an owner needs-you / Decision Desk card.
// Covers the clear-patch matcher, the retired/archived sweep, the archive-path clear and the live lead's nudge.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOKEN_FLAG_REASONS, tokenFlagClearPatch } from "../server/token-flag.mjs";
import { SOFT_FLAG_NUDGE, SOFT_FLAG_REASON, createLeadHandoffCoordinator, scheduleTokenFlagSweep, sweepStaleTokenFlags } from "../server/lead-handoff.mjs";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import { LEGACY_NEEDS_LABEL, LEGACY_NEEDS_REASON } from "../server/user-settings.mjs";

const LEGACY_150K = "Lead at 150k+ tokens: wrap up and hand off at a good stopping point";
const CLEAR = { "needs-you": "", "needs-you-reason": "", "needs-you-at": "" };

test("tokenFlagClearPatch matches only exact token-flag reasons (current, legacy 150k, legacy key)", () => {
  assert.deepEqual(TOKEN_FLAG_REASONS, [SOFT_FLAG_REASON, LEGACY_150K]);
  assert.deepEqual(tokenFlagClearPatch({ "needs-you": SOFT_FLAG_REASON, "needs-you-reason": SOFT_FLAG_REASON }), CLEAR);
  assert.deepEqual(tokenFlagClearPatch({ labels: { "needs-you": LEGACY_150K } }), CLEAR, "agent shape, reason unset");
  assert.deepEqual(tokenFlagClearPatch({ [LEGACY_NEEDS_LABEL]: LEGACY_150K, [LEGACY_NEEDS_REASON]: LEGACY_150K }), { [LEGACY_NEEDS_LABEL]: "", [LEGACY_NEEDS_REASON]: "" });
  // Never another needs-you.
  assert.equal(tokenFlagClearPatch({ "needs-you": "pick a schema" }), null);
  assert.equal(tokenFlagClearPatch({ "needs-you": "merge", "needs-you-reason": `${SOFT_FLAG_REASON}, then approve the save-format merge` }), null);
  assert.equal(tokenFlagClearPatch({ "needs-you": SOFT_FLAG_REASON, "needs-you-reason": "approve the save-format merge" }), null, "an owner reason on top stays");
  assert.equal(tokenFlagClearPatch({ "needs-you": `${SOFT_FLAG_REASON}!` }), null, "exact match only");
  assert.equal(tokenFlagClearPatch({}), null);
  assert.equal(tokenFlagClearPatch(null), null);
});

function roster() {
  const lead = (id, labels, extra = {}) => ({ id, status: "idle", labels: { team: "vibesquad", lane: "bug-chaser", ord: "1", ...labels }, ...extra });
  return [
    lead("old-flag", { role: "former-lead", "needs-you": SOFT_FLAG_REASON, "needs-you-reason": SOFT_FLAG_REASON, "needs-you-at": "2026-12-01T00:00:00Z" }),
    lead("old-flag150", { role: "former-lead", "needs-you": LEGACY_150K }),
    lead("archived-flag", { role: "lead", "needs-you": SOFT_FLAG_REASON }, { archivedAt: "2026-12-02T00:00:00Z", status: "closed" }),
    lead("dead-flag", { role: "lead", [LEGACY_NEEDS_LABEL]: LEGACY_150K }, { status: "closed", resumable: false }),
    lead("old-owner-ask", { role: "former-lead", "needs-you": "pick a schema", "needs-you-reason": "pick a schema" }),
    lead("live-flag", { role: "lead", "needs-you": SOFT_FLAG_REASON }, { status: "running" }),
    lead("lost-resumable-flag", { role: "lead", "needs-you": SOFT_FLAG_REASON }, { status: "closed", resumable: true }),
    lead("old-clean", { role: "former-lead" }),
  ];
}

test("sweepStaleTokenFlags clears only token-flag labels on retired/archived agents, logs a count, and is idempotent", async () => {
  const agents = new Map(roster().map((a) => [a.id, a]));
  const writes = [];
  const logs = [];
  const deps = {
    listAgents: async () => [...agents.values()].map((a) => ({ agent: a })), // the { agent } wrapper shape is accepted too
    setLabels: async (id, patch) => {
      writes.push({ id, patch });
      const a = agents.get(id);
      a.labels = { ...a.labels, ...patch };
    },
    log: (t) => logs.push(t),
  };
  const res = await sweepStaleTokenFlags(deps);
  assert.deepEqual(res.ids.sort(), ["archived-flag", "dead-flag", "old-flag", "old-flag150"]);
  assert.equal(res.cleared, 4);
  assert.equal(res.failed, 0);
  assert.match(logs[0], /cleared 4 stale token-flag needs-you label\(s\)/);
  assert.deepEqual(writes.find((w) => w.id === "old-flag").patch, CLEAR);
  assert.deepEqual(writes.find((w) => w.id === "dead-flag").patch, { [LEGACY_NEEDS_LABEL]: "", [LEGACY_NEEDS_REASON]: "" });
  // Untouched: a non-token needs-you on a retired lead, live / resumable leads (their own evaluateLead clears them), clean agents.
  for (const id of ["old-owner-ask", "live-flag", "lost-resumable-flag", "old-clean"]) assert.equal(writes.some((w) => w.id === id), false, id);
  assert.equal(agents.get("old-owner-ask").labels["needs-you"], "pick a schema");
  // Second run: nothing left.
  const again = await sweepStaleTokenFlags(deps);
  assert.equal(again.cleared, 0);
  assert.equal(writes.length, 4);
  assert.match(logs[1], /cleared 0 /);
});

test("sweepStaleTokenFlags counts a failed write and keeps going", async () => {
  const logs = [];
  const res = await sweepStaleTokenFlags({
    listAgents: async () => roster(),
    setLabels: async (id) => { if (id === "old-flag") throw new Error("runner 500"); },
    log: (t) => logs.push(t),
  });
  assert.equal(res.cleared, 3);
  assert.equal(res.failed, 1);
  assert.match(logs[0], /cleared 3 .*1 failed/);
});

test("archiveAgent clears a token-flag needs-you after the archive, and leaves other needs-you alone", async () => {
  const run = async (labels) => {
    const calls = [];
    const fake = {
      fetchAgent: async (id) => ({ agent: { id, labels: { lane: "bug-chaser", ...labels } } }),
      rc: { request: async (method, path) => { calls.push(["rc", method, path]); return {}; } },
      deleteHeartbeat: async () => {},
      refreshLaneWhosHere: async () => {},
      updateAgent: async (id, body, opts) => { calls.push(["update", id, body, opts]); },
    };
    const out = await RunnerBackend.prototype.archiveAgent.call(fake, "rn-old", { caller: { id: "rn-lead" } });
    assert.ok(out.archivedAt);
    return calls;
  };
  const flagged = await run({ role: "former-lead", "needs-you": SOFT_FLAG_REASON, "needs-you-reason": SOFT_FLAG_REASON });
  assert.deepEqual(flagged[0], ["rc", "POST", "/agents/rn-old/archive"]);
  assert.deepEqual(flagged[1], ["update", "rn-old", { labels: CLEAR }, undefined], "a server-side write after the archive");
  const owner = await run({ role: "former-lead", "needs-you": "pick a schema" });
  assert.equal(owner.some((c) => c[0] === "update"), false);
  // A failed clear never fails the archive.
  const fake = {
    fetchAgent: async (id) => ({ agent: { id, labels: { "needs-you": LEGACY_150K } } }),
    rc: { request: async () => ({}) },
    deleteHeartbeat: async () => {},
    refreshLaneWhosHere: async () => {},
    updateAgent: async () => { throw new Error("boom"); },
  };
  assert.ok((await RunnerBackend.prototype.archiveAgent.call(fake, "rn-x")).archivedAt);
});

test("a live lead at 100k still gets its nudge, with no owner needs-you; an older build's flag on it is cleared", async () => {
  const dir = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "tf2821-"));
  try {
    const lead = {
      id: "rn-lead", status: "running", provider: "claude", model: "claude-opus-5-5",
      labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "3", "needs-you": LEGACY_150K, "needs-you-reason": LEGACY_150K },
    };
    const owner = { id: "rn-lead2", status: "running", provider: "claude", labels: { team: "vibesquad", lane: "other", role: "lead", ord: "1", "needs-you": "pick a schema" } };
    const agents = new Map([[lead.id, lead], [owner.id, owner]]);
    const sent = [];
    const coord = createLeadHandoffCoordinator({
      rootDir: dir,
      baseHome: dir,
      listAgents: async () => [...agents.values()],
      getAgent: async (id) => agents.get(id) ?? null,
      setLabels: async (id, labels) => { const a = agents.get(id); a.labels = { ...a.labels, ...labels }; },
      sendMessage: async (id, text) => { sent.push({ id, text }); },
      createAgent: async () => { throw new Error("no successor expected"); },
      deleteHeartbeat: async () => {},
      appendLog: () => {},
    });
    const thresholds = { flagTokens: 100_000, autoHandoffTokens: 250_000, hardCapTokens: 300_000 };
    const r = await coord.evaluateLead(lead, { usedTokens: 120_000, thresholds });
    assert.equal(r.stage, "flag-150");
    assert.equal(r.triggered, true);
    assert.deepEqual(sent, [{ id: "rn-lead", text: SOFT_FLAG_NUDGE }]);
    assert.equal(lead.labels["handoff-nudged"], "1");
    assert.equal(lead.labels["needs-you"], "", "the flag never sets an owner needs-you; the older build's one is cleared");
    assert.equal(lead.labels["needs-you-reason"], "");
    // Once only.
    assert.equal((await coord.evaluateLead(lead, { usedTokens: 130_000, thresholds })).triggered, false);
    assert.equal(sent.length, 1);
    // A live lead's owner ask is never touched.
    await coord.evaluateLead(owner, { usedTokens: 120_000, thresholds });
    assert.equal(owner.labels["needs-you"], "pick a schema");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- Review rn-7cbaa6555924 H/M: transferred token-flag snapshots and the boot retry ----

const snapshot = (ask, extra = {}) => ({ ask, rawText: ask, ts: Date.now() - 60_000, decides: "", lean: "", alts: [], kind: "", structured: false, labelAgentId: "rn-old", ...extra });
const TOKEN_ID = "nl-aaaaaaaaaaaaaaaaaaaa";
const TOKEN150_ID = "nl-bbbbbbbbbbbbbbbbbbbb";
const OWNER_ID = "nl-cccccccccccccccccccc";
const LOG_ID = "ny-dddddddddddddddddddd";

function ownersHome(t) {
  const home = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "tf2821-owners-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const write = (squad, owners) => {
    mkdirSync(join(home, "teams", squad), { recursive: true });
    const file = join(home, "teams", squad, "decision-owners.json");
    writeFileSync(file, typeof owners === "string" ? owners : JSON.stringify(owners));
    return file;
  };
  return { home, write };
}

test("transferDecisions skips a token-flag label item and still moves an owner card", async (t) => {
  const { transferDecisions } = await import("../server/decisions.mjs");
  const { home } = ownersHome(t);
  const item = (id, ask) => ({ id, source: "label", squad: "site", lane: "site-polish", askerId: "rn-old", ...snapshot(ask) });
  await transferDecisions({ teamId: "site", laneId: "site-polish", homeDir: home, to: "rn-new",
    items: [item(TOKEN_ID, SOFT_FLAG_REASON), item(OWNER_ID, "pick a schema")] });
  const stored = JSON.parse(readFileSync(join(home, "teams", "site", "decision-owners.json"), "utf8"));
  assert.deepEqual(Object.keys(stored), [OWNER_ID]);
  assert.equal(stored[OWNER_ID].askerId, "rn-new");
});

test("sweep drops already transferred token-flag snapshots, keeps every other card, is idempotent, and logs counts", async (t) => {
  const { collectOpenDecisions, dropTokenFlagTransfers } = await import("../server/decisions.mjs");
  const { home, write } = ownersHome(t);
  const rec = (label) => ({ lane: "site-polish", askerId: "rn-new", transferredAt: Date.now() - 1000, ...(label ? { label } : {}) });
  const site = write("site", {
    [TOKEN_ID]: rec(snapshot(SOFT_FLAG_REASON)),
    [TOKEN150_ID]: rec(snapshot(LEGACY_150K)),
    [OWNER_ID]: rec(snapshot("pick a schema")),
    [LOG_ID]: rec(),
  });
  const bad = write("broken", "{bad");
  const warn = t.mock.method(console, "warn", () => {});
  // Even before the sweep runs, the Desk never replays a token-flag snapshot.
  const teams = [{ id: "site", name: "Site" }];
  const open = await collectOpenDecisions({ teams, agents: [], homeDir: home, closedIds: new Set() });
  assert.deepEqual(open.map((i) => i.ask), ["pick a schema"]);

  const logs = [];
  const deps = {
    listAgents: async () => [],
    setLabels: async () => { throw new Error("no label writes expected"); },
    dropTransfers: () => dropTokenFlagTransfers({ homeDir: home }),
    log: (text) => logs.push(text),
  };
  const res = await sweepStaleTokenFlags(deps);
  assert.equal(res.dropped, 2);
  assert.deepEqual(res.droppedIds.sort(), [TOKEN_ID, TOKEN150_ID]);
  assert.equal(res.failed, 0, "an invalid owners file is reported, not retried");
  assert.match(logs[0], /dropped 2 transferred token-flag card\(s\), 1 invalid decision-owners file\(s\) left alone$/);
  const kept = JSON.parse(readFileSync(site, "utf8"));
  assert.deepEqual(Object.keys(kept).sort(), [OWNER_ID, LOG_ID]);
  assert.equal(kept[OWNER_ID].label.ask, "pick a schema");
  assert.equal(readFileSync(bad, "utf8"), "{bad", "an unreadable file is never rewritten");
  assert.ok(warn.mock.calls.some((c) => String(c.arguments[0]).includes("broken")));

  const again = await sweepStaleTokenFlags(deps);
  assert.equal(again.dropped, 0);
  assert.match(logs[1], /dropped 0 /);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(site, "utf8"))).sort(), [OWNER_ID, LOG_ID]);
});

test("sweep counts a failed transfer-file pass as failed so the boot retry runs again", async () => {
  const logs = [];
  const res = await sweepStaleTokenFlags({
    listAgents: async () => [],
    setLabels: async () => {},
    dropTransfers: async () => { throw new Error("lock timeout"); },
    log: (text) => logs.push(text),
  });
  assert.equal(res.failed, 1);
  assert.match(logs[0], /1 failed/);
});

test("scheduleTokenFlagSweep retries a partial failure (failed > 0) and a throw, within the bounded attempts", async () => {
  const timers = [];
  const setTimer = (fn, ms) => { timers.push(ms); queueMicrotask(fn); };
  // Partial failure, then a throw, then success: three attempts.
  const results = [{ cleared: 3, failed: 1 }, new Error("runner down"), { cleared: 1, failed: 0 }];
  let calls = 0;
  const ok = await scheduleTokenFlagSweep(async () => {
    const r = results[calls++];
    if (r instanceof Error) throw r;
    return r;
  }, { setTimer, firstDelayMs: 20, retryDelayMs: 60, warn: () => assert.fail("no give-up warning expected") });
  assert.deepEqual({ ok: ok.ok, tries: ok.tries, failed: ok.result.failed }, { ok: true, tries: 3, failed: 0 });
  assert.deepEqual(timers, [20, 60, 60]);

  // A persistent partial failure gives up after maxTries with a warning.
  const warns = [];
  let n = 0;
  const gaveUp = await scheduleTokenFlagSweep(async () => { n += 1; return { failed: 2 }; },
    { setTimer: (fn) => queueMicrotask(fn), maxTries: 5, warn: (text) => warns.push(text) });
  assert.equal(n, 5);
  assert.deepEqual({ ok: gaveUp.ok, tries: gaveUp.tries }, { ok: false, tries: 5 });
  assert.match(warns[0], /gave up after 5 tries: 2 failed/);
});
