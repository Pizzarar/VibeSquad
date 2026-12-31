// idea-2821: the lead token flag is a nudge to the lead only, never an owner needs-you / Decision Desk card.
// Covers the clear-patch matcher, the retired/archived sweep, the archive-path clear and the live lead's nudge.
import { failedCompactRetry } from "./helpers/compact-retry.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOKEN_FLAG_REASONS, tokenFlagClearOps, tokenFlagClearPatch } from "../server/token-flag.mjs";
import { LogStore } from "../runner/log.mjs";
import { Runner } from "../runner/runner.mjs";
import { SOFT_FLAG_REASON, createLeadHandoffCoordinator, scheduleTokenFlagSweep, sweepStaleTokenFlags } from "../server/lead-handoff.mjs";
import { RunnerBackend, toAgent } from "../server/backend/runner-backend.mjs";
import { LEGACY_NEEDS_LABEL, LEGACY_NEEDS_REASON } from "../server/user-settings.mjs";

const LEGACY_100K = "Lead at 100k+ tokens: wrap up and hand off at a good stopping point";
const LEGACY_150K = "Lead at 150k+ tokens: wrap up and hand off at a good stopping point";
const CLEAR = { "needs-you": "", "needs-you-reason": "", "needs-you-at": "" };

/** In-memory stand-in for the runner's labels-if (Runner.updateLabelsIf semantics): trimmed current value must be listed; ifArchived must match. */
function casLabels(agents, writes = []) {
  return async (id, { labels, ifLabels, ifArchived, ifClosed }) => {
    const a = agents.get(id);
    if (ifArchived !== undefined && Boolean(a.archivedAt) !== ifArchived) return { applied: false };
    if (ifClosed !== undefined && (a.status === "closed" && a.resumable !== true) !== ifClosed) return { applied: false };
    for (const [k, allowed] of Object.entries(ifLabels)) {
      if (!allowed.includes(String(a.labels?.[k] ?? "").trim())) return { applied: false };
    }
    writes.push({ id, patch: labels });
    a.labels = { ...a.labels, ...labels };
    return { applied: true };
  };
}

test("tokenFlagClearPatch matches only exact token-flag reasons (current, legacy 100k/150k, legacy key)", () => {
  assert.deepEqual(TOKEN_FLAG_REASONS, [SOFT_FLAG_REASON, LEGACY_100K, LEGACY_150K]);
  assert.doesNotMatch(SOFT_FLAG_REASON, /\d/, "idea-2880: the current reason carries no number");
  assert.deepEqual(tokenFlagClearPatch({ "needs-you": LEGACY_100K, "needs-you-reason": LEGACY_100K }), CLEAR, "legacy 100k text still clears");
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
    // Closed with no session: pinned on still closed-for-good at write time (ifClosed), so stamped and unstamped flags clear
    // (rn-1a3f39c65dcf L).
    lead("dead-flag", { role: "lead", "needs-you-at": "2026-12-01T00:00:00Z", [LEGACY_NEEDS_LABEL]: LEGACY_150K }, { status: "closed", resumable: false }),
    lead("dead-unstamped", { role: "lead", [LEGACY_NEEDS_LABEL]: LEGACY_150K }, { status: "closed", resumable: false }),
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
    clearLabelsIf: casLabels(agents, writes),
    log: (t) => logs.push(t),
  };
  const res = await sweepStaleTokenFlags(deps);
  assert.deepEqual(res.ids.sort(), ["archived-flag", "dead-flag", "dead-unstamped", "old-flag", "old-flag150"]);
  assert.equal(res.cleared, 5);
  assert.equal(res.failed, 0);
  assert.match(logs[0], /cleared 5 stale token-flag needs-you label\(s\)/);
  assert.deepEqual(writes.find((w) => w.id === "old-flag").patch, CLEAR);
  assert.deepEqual(writes.find((w) => w.id === "dead-flag").patch, { [LEGACY_NEEDS_LABEL]: "", [LEGACY_NEEDS_REASON]: "" });
  // Untouched: a non-token needs-you on a retired lead, live / resumable leads (their own evaluateLead clears them), clean agents.
  for (const id of ["old-owner-ask", "live-flag", "lost-resumable-flag", "old-clean"]) assert.equal(writes.some((w) => w.id === id), false, id);
  assert.equal(agents.get("old-owner-ask").labels["needs-you"], "pick a schema");
  // Second run: nothing left.
  const again = await sweepStaleTokenFlags(deps);
  assert.equal(again.cleared, 0);
  assert.equal(writes.length, 5);
  assert.match(logs[1], /cleared 0 /);
});

test("sweepStaleTokenFlags counts a failed write and keeps going", async () => {
  const logs = [];
  const res = await sweepStaleTokenFlags({
    listAgents: async () => roster(),
    clearLabelsIf: async (id) => { if (id === "old-flag") throw new Error("runner 500"); return { applied: true }; },
    log: (t) => logs.push(t),
  });
  assert.equal(res.cleared, 4);
  assert.equal(res.failed, 1);
  assert.match(logs[0], /cleared 4 .*1 failed/);
});

test("archiveAgent compare-and-clears a token-flag needs-you after the archive, and leaves other needs-you alone", async () => {
  const run = async (labels) => {
    const calls = [];
    const fake = {
      fetchAgent: async (id) => ({ agent: { id, labels: { lane: "bug-chaser", ...labels } } }),
      rc: { request: async (method, path, body) => { calls.push(["rc", method, path, ...(path.endsWith("/labels-if") ? [body] : [])]); return path.endsWith("/labels-if") ? { ok: true, applied: true } : {}; } },
      deleteHeartbeat: async () => {},
      refreshLaneWhosHere: async () => {},
      updateAgent: async () => { throw new Error("archive never writes labels unconditionally"); },
      updateLabelsIf: RunnerBackend.prototype.updateLabelsIf,
    };
    const out = await RunnerBackend.prototype.archiveAgent.call(fake, "rn-old", { caller: { id: "rn-lead" } });
    assert.ok(out.archivedAt);
    return calls;
  };
  const flagged = await run({ role: "former-lead", "needs-you": SOFT_FLAG_REASON, "needs-you-reason": SOFT_FLAG_REASON });
  assert.deepEqual(flagged[0], ["rc", "POST", "/agents/rn-old/archive"]);
  assert.deepEqual(flagged[1], ["rc", "POST", "/agents/rn-old/labels-if", {
    labels: CLEAR,
    ifLabels: { "needs-you": [SOFT_FLAG_REASON], "needs-you-reason": [SOFT_FLAG_REASON], "needs-you-at": [""] },
    ifArchived: true,
  }], "a server-side compare-and-clear of the snapshot's flag instance after the archive (no caller)");
  const owner = await run({ role: "former-lead", "needs-you": "pick a schema" });
  assert.equal(owner.some((c) => c[2].endsWith("/labels-if")), false);
  // A failed clear (e.g. an older runner without the route: 404) never fails the archive.
  const fake = {
    fetchAgent: async (id) => ({ agent: { id, labels: { "needs-you": LEGACY_150K } } }),
    rc: { request: async (m, path) => { if (path.endsWith("/labels-if")) throw new Error("404 not found"); return {}; } },
    deleteHeartbeat: async () => {},
    refreshLaneWhosHere: async () => {},
    updateLabelsIf: RunnerBackend.prototype.updateLabelsIf,
  };
  const warn = console.warn;
  console.warn = () => {};
  try { assert.ok((await RunnerBackend.prototype.archiveAgent.call(fake, "rn-x")).archivedAt); } finally { console.warn = warn; }
});

// ---- Review rn-995ea5c48980 HIGH: compare-and-clear against the runner's live labels (an owner ask set after the snapshot) ----

function realRunner(t, agents) {
  const root = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "tf2821-runner-"));
  const dir = join(root, "agents");
  const seed = new LogStore(dir);
  for (const [id, labels] of Object.entries(agents)) {
    seed.append(id, "created", { provider: "claude", model: "m", cwd: root, meta: { title: id, labels } });
    seed.append(id, "status", { status: "idle" });
  }
  const runner = new Runner({ dir, adapters: {}, maxLive: 4 });
  t.after(() => { runner.closeRosterWatch?.(); rmSync(root, { recursive: true, force: true }); });
  const labelsOf = (id) => runner._fold(id).meta.labels;
  return { runner, labelsOf };
}
const FLAG_LABELS = { team: "vibesquad", lane: "bug-chaser", ord: "1", "needs-you": SOFT_FLAG_REASON, "needs-you-reason": SOFT_FLAG_REASON, "needs-you-at": "2026-12-01T00:00:00Z" };

test("Runner.updateLabelsIf applies only while every listed label still matches (trimmed), in one step", (t) => {
  const { runner, labelsOf } = realRunner(t, { "rn-a": { ...FLAG_LABELS, "needs-you": `  ${SOFT_FLAG_REASON} ` } });
  const [op] = tokenFlagClearOps(FLAG_LABELS);
  assert.deepEqual(runner.updateLabelsIf("rn-a", op), { applied: true });
  assert.equal(labelsOf("rn-a")["needs-you"], "");
  assert.equal(labelsOf("rn-a").lane, "bug-chaser", "other labels untouched");
  runner.updateMeta("rn-a", { labels: { "needs-you": "pick a schema", "needs-you-reason": "pick a schema" } });
  assert.deepEqual(runner.updateLabelsIf("rn-a", op), { applied: false });
  assert.equal(labelsOf("rn-a")["needs-you"], "pick a schema");
  assert.throws(() => runner.updateLabelsIf("rn-a", { labels: { x: "" } }), /ifLabels/);
  assert.throws(() => runner.updateLabelsIf("rn-a", { labels: {}, ifLabels: { x: [""] } }), /labels required/);
  assert.throws(() => runner.updateLabelsIf("rn-nope", op), /no such agent/);
});

test("archive race: an owner ask set between the snapshot and the clear survives", async (t) => {
  const { runner, labelsOf } = realRunner(t, { "rn-old": { ...FLAG_LABELS, role: "former-lead" } });
  const fake = {
    // The snapshot archiveAgent reads carries the token flag ...
    fetchAgent: async (id) => ({ agent: { id, labels: { ...labelsOf(id) } } }),
    rc: {
      request: async (method, path, body) => {
        if (path.endsWith("/archive")) {
          runner.archive("rn-old");
          // ... and the owner sets a new ask while the archive is in flight.
          runner.updateMeta("rn-old", { labels: { "needs-you": "pick a schema", "needs-you-reason": "pick a schema", "needs-you-at": "2026-12-19T00:00:00Z" } });
          return {};
        }
        if (path.endsWith("/labels-if")) return { ok: true, ...runner.updateLabelsIf("rn-old", body) };
        throw new Error(`unexpected ${path}`);
      },
    },
    deleteHeartbeat: async () => {},
    refreshLaneWhosHere: async () => {},
    updateLabelsIf: RunnerBackend.prototype.updateLabelsIf,
  };
  await RunnerBackend.prototype.archiveAgent.call(fake, "rn-old");
  assert.equal(labelsOf("rn-old")["needs-you"], "pick a schema");
  assert.equal(labelsOf("rn-old")["needs-you-reason"], "pick a schema");
  assert.equal(labelsOf("rn-old")["needs-you-at"], "2026-12-19T00:00:00Z");
  // Without the race the same path clears the flag.
  const { runner: r2, labelsOf: l2 } = realRunner(t, { "rn-old": { ...FLAG_LABELS, role: "former-lead" } });
  fake.fetchAgent = async (id) => ({ agent: { id, labels: { ...l2(id) } } });
  fake.rc.request = async (m, path, body) => (path.endsWith("/labels-if") ? { ok: true, ...r2.updateLabelsIf("rn-old", body) } : (r2.archive("rn-old"), {}));
  await RunnerBackend.prototype.archiveAgent.call(fake, "rn-old");
  assert.equal(l2("rn-old")["needs-you"], "");
});

test("sweep race: an owner ask set after the listing (unarchived lead) survives; the others still clear", async (t) => {
  const { runner, labelsOf } = realRunner(t, {
    "rn-old": { ...FLAG_LABELS, role: "former-lead" },
    "rn-old2": { ...FLAG_LABELS, role: "former-lead" },
    "rn-legacy": { team: "vibesquad", lane: "bug-chaser", ord: "1", role: "former-lead", [LEGACY_NEEDS_LABEL]: LEGACY_150K },
  });
  runner.archive("rn-old");
  const snapshotList = ["rn-old", "rn-old2", "rn-legacy"].map((id) => ({ id, status: "idle", archivedAt: id === "rn-old" ? "2026-12-19T00:00:00Z" : null, labels: { ...labelsOf(id) } }));
  const logs = [];
  const res = await sweepStaleTokenFlags({
    listAgents: async () => {
      // After the listing is taken: rn-old is unarchived and the owner sets an ask on it.
      await runner.unarchive("rn-old");
      runner.updateMeta("rn-old", { labels: { "needs-you": "pick a schema", "needs-you-reason": "pick a schema" } });
      return snapshotList;
    },
    clearLabelsIf: async (id, op) => runner.updateLabelsIf(id, op),
    log: (text) => logs.push(text),
  });
  assert.equal(labelsOf("rn-old")["needs-you"], "pick a schema");
  assert.equal(labelsOf("rn-old")["needs-you-reason"], "pick a schema");
  assert.equal(labelsOf("rn-old2")["needs-you"], "");
  assert.equal(labelsOf("rn-legacy")[LEGACY_NEEDS_LABEL], "");
  assert.deepEqual(res.ids.sort(), ["rn-legacy", "rn-old2"]);
  assert.equal(res.skipped, 1);
  assert.equal(res.failed, 0, "a changed label is skipped, not retried");
  assert.match(logs[0], /cleared 2 .*1 changed since listed and left alone/);
});

test("a live lead at 100k still gets its nudge, with no owner needs-you; an older build's flag on it is cleared", async () => {
  const dir = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "tf2821-"));
  try {
    const lead = {
      id: "rn-lead", status: "running", provider: "claude", model: "claude-opus-5-5",
      labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "3", "needs-you": LEGACY_150K, "needs-you-reason": LEGACY_150K, "needs-you-at": "2026-12-01T00:00:00Z" },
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
      clearLabelsIf: casLabels(agents),
      sendMessage: async (id, text) => { sent.push({ id, text }); },
      createAgent: async () => { throw new Error("no successor expected"); },
      deleteHeartbeat: async () => {},
      appendLog: () => {},
    });
    const thresholds = { flagTokens: 100_000, autoHandoffTokens: 250_000, hardCapTokens: 300_000 };
    const r = await coord.evaluateLead(lead, { usedTokens: 120_000, thresholds });
    assert.equal(r.stage, "none");
    assert.equal(r.triggered, false);
    assert.deepEqual(sent, [], "Hub80: no 150k wrap-up nudge");
    assert.equal(lead.labels["handoff-nudged"], undefined);
    assert.equal(lead.labels["needs-you"], "", "the older build's token flag is cleared");
    assert.equal(lead.labels["needs-you-reason"], "");
    assert.equal(lead.labels["needs-you-at"], "");
    // Once only.
    assert.equal((await coord.evaluateLead(lead, { usedTokens: 130_000, thresholds })).triggered, false);
    assert.equal(sent.length, 0);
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
    clearLabelsIf: async () => { throw new Error("no label writes expected"); },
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
    clearLabelsIf: async () => ({ applied: true }),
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

// ---- Review rn-995ea5c48980 MEDIUM: a closed resumable lead's stale flag never shows on the Desk ----

test("openDecisions drops a token-flag label on a closed resumable lead, keeps its labels and every other label card", async () => {
  const { openDecisions } = await import("../server/decisions.mjs");
  const teams = [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "bug-chaser" }, { id: "ui" }] }];
  const at = "2026-12-19T00:00:00.000Z";
  const now = Date.parse(at) + 60_000;
  const resumable = {
    id: "rn-lead", status: "closed", resumable: true, provider: "claude", updatedAt: at,
    labels: { team: "vibesquad", lane: "bug-chaser", role: "lead", ord: "1", "needs-you": SOFT_FLAG_REASON, "needs-you-reason": SOFT_FLAG_REASON, "needs-you-at": at },
  };
  const legacy = { ...resumable, id: "rn-lead-b", labels: { ...resumable.labels, lane: "ui", "needs-you": "1", "needs-you-reason": ` ${LEGACY_150K} ` } };
  const legacyKey = { ...resumable, id: "rn-lead-c", labels: { team: "vibesquad", lane: "ui", role: "lead", ord: "2", [LEGACY_NEEDS_LABEL]: LEGACY_150K } };
  const owner = { ...resumable, id: "rn-lead-d", labels: { ...resumable.labels, lane: "ui", ord: "3", "needs-you": "pick a schema", "needs-you-reason": "pick a schema" } };
  const before = structuredClone(resumable.labels);
  const items = openDecisions({ squads: [{ id: "vibesquad", entries: [] }], agents: [resumable, legacy, legacyKey, owner], teams, now });
  assert.deepEqual(items.map((i) => [i.askerId, i.ask]), [["rn-lead-d", "pick a schema"]]);
  assert.deepEqual(resumable.labels, before, "the resumable lead's labels are left untouched");
});

// ---- rn-a6a3155179e6 M: evaluateLead's leftover clear and softFlagClear go through the runner's compare-and-clear ----

const OWNER_ASK = { "needs-you": "pick a schema", "needs-you-reason": "pick a schema", "needs-you-at": "2026-12-19T00:00:00Z" };
const askOf = (l) => [l["needs-you"], l["needs-you-reason"], l["needs-you-at"]];
const LEAD_LABELS = { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "3", "needs-you": SOFT_FLAG_REASON, "needs-you-reason": SOFT_FLAG_REASON, "needs-you-at": "2026-12-01T00:00:00Z" };
const THRESHOLDS = { flagTokens: 100_000, autoHandoffTokens: 250_000, hardCapTokens: 300_000 };

/** A coordinator over a real Runner (labels merge per key; labels-if compares in one step) and a dir with no teams file. */
function raceCoordinator(t, runner, extra = {}) {
  const dir = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "tf2821-race-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sent = [];
  const cas = [];
  const coord = createLeadHandoffCoordinator({
    rootDir: dir, baseHome: dir,
    setLabels: async (id, labels) => runner.updateMeta(id, { labels }),
    clearLabelsIf: async (id, op) => { const r = runner.updateLabelsIf(id, op); cas.push(r.applied); return r; },
    sendMessage: async (id, text) => { sent.push({ id, text }); },
    createAgent: async () => { throw new Error("no successor expected"); },
    listAgents: async () => [], getAgent: async () => null, deleteHeartbeat: async () => {}, appendLog: () => {},
    ...extra,
  });
  return { coord, sent, cas };
}
const leadSnapshot = (labelsOf) => ({ id: "rn-lead", status: "idle", provider: "claude", model: "claude-opus-5-5", labels: { ...labelsOf("rn-lead") } });

test("rn-a6a3155179e6 M: evaluateLead's leftover clear: an owner ask set after the snapshot survives the clear (no 100k nudge write)", async (t) => {
  const { runner, labelsOf } = realRunner(t, { "rn-lead": LEAD_LABELS });
  const { coord, sent } = raceCoordinator(t, runner);
  const snap = leadSnapshot(labelsOf); // read with the token flag ...
  runner.updateMeta("rn-lead", { labels: OWNER_ASK }); // ... then the owner asks before the evaluation writes
  const r = await coord.evaluateLead(snap, { usedTokens: 120_000, thresholds: THRESHOLDS });
  assert.equal(r.stage, "none");
  assert.deepEqual(sent, []);
  assert.equal(labelsOf("rn-lead")["handoff-nudged"], undefined);
  assert.deepEqual(askOf(labelsOf("rn-lead")), askOf(OWNER_ASK), "the clear never touched the ask");
  // No race: the same evaluation clears the flag.
  const { runner: r2, labelsOf: l2 } = realRunner(t, { "rn-lead": LEAD_LABELS });
  const { coord: c2 } = raceCoordinator(t, r2);
  await c2.evaluateLead(leadSnapshot(l2), { usedTokens: 50_000, thresholds: THRESHOLDS });
  assert.deepEqual(askOf(l2("rn-lead")), ["", "", ""]);
});

test("rn-a6a3155179e6 M: softFlagClear on re-arm: an owner ask set after the snapshot survives; the nudge stamps still reset", async (t) => {
  const { COMPACT_STAGE_LABEL, COMPACT_COUNT_LABEL, createCrossingTracker } = await import("../server/compact-crossing.mjs");
  const armed = { ...LEAD_LABELS, [COMPACT_STAGE_LABEL]: "100000", [COMPACT_COUNT_LABEL]: "1", "handoff-nudged": "1", "handoff-flagged": "1" };
  const { runner, labelsOf } = realRunner(t, { "rn-lead": armed });
  const { coord, cas } = raceCoordinator(t, runner, { compactStep: async () => { throw new Error("no compaction on re-arm"); }, compactCrossing: createCrossingTracker() });
  const snap = leadSnapshot(labelsOf);
  runner.updateMeta("rn-lead", { labels: OWNER_ASK });
  await coord.evaluateLead(snap, { usedTokens: 40_000, thresholds: THRESHOLDS });
  const l = labelsOf("rn-lead");
  assert.deepEqual(cas, [false, false, true], "leftover clear and softFlagClear each compared (and lost) against the live ask; the re-arm stamp patch (role-pinned) applied");
  assert.deepEqual([l[COMPACT_STAGE_LABEL], l["handoff-nudged"], l["handoff-flagged"]], ["", "", ""], "re-arm still wrote its stamps");
  assert.deepEqual(askOf(l), askOf(OWNER_ASK));
});

test("rn-a6a3155179e6 M: softFlagClear after an ok compaction: an owner ask set after the snapshot survives", async (t) => {
  const { createCrossingTracker } = await import("../server/compact-crossing.mjs");
  const { runner, labelsOf } = realRunner(t, { "rn-lead": { ...LEAD_LABELS, "handoff-nudged": "1", "handoff-flagged": "1" } });
  let compacted = 0;
  const { coord, cas } = raceCoordinator(t, runner, {
    compactCrossing: createCrossingTracker(),
    compactStep: async () => {
      compacted += 1;
      return { outcome: "ok", after: 40_000 };
    },
  });
  const snap = leadSnapshot(labelsOf); // read with the token flag ...
  runner.updateMeta("rn-lead", { labels: OWNER_ASK }); // ... then the owner asks before the evaluation writes
  const r = await coord.evaluateLead(snap, { usedTokens: 260_000, thresholds: THRESHOLDS });
  assert.equal(compacted, 1);
  assert.equal(r.stage, "compact");
  assert.deepEqual(cas, [false, false, true], "leftover clear and the post-compaction softFlagClear both compared against the live ask; the stamp patch applied");
  const l = labelsOf("rn-lead");
  assert.deepEqual([l["handoff-nudged"], l["handoff-flagged"]], ["", ""]);
  assert.deepEqual(askOf(l), askOf(OWNER_ASK));
});

// ---- rn-a6a3155179e6 L: a runner without the labels-if route (a real 404) clears nothing and the archive completes ----

test("archive against a real runner HTTP server that 404s labels-if: nothing cleared, archive completes", async (t) => {
  const { createServer, writeDiscovery } = await import("../runner/server.mjs");
  const { RunnerClient } = await import("../server/backend/runner-client.mjs");
  const { runner, labelsOf } = realRunner(t, { "rn-old": { ...FLAG_LABELS, role: "former-lead" } });
  const srv = createServer(runner, { token: "t" });
  // An older runner: no labels-if route, so the request falls through to its 404 'not found'.
  const handle = srv.listeners("request")[0];
  srv.removeAllListeners("request");
  const seen = [];
  srv.on("request", (req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (req.url.endsWith("/labels-if")) { res.writeHead(404, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "not found" })); }
    return handle(req, res);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => srv.close(r)));
  const home = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "tf2821-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeDiscovery(home, { port: srv.address().port, token: "t" });
  const backend = new RunnerBackend({ client: new RunnerClient({ home, env: {} }), hooks: false, buildPrefix: async () => "", whosHere: async () => {} });
  const warns = t.mock.method(console, "warn", () => {});
  const out = await backend.archiveAgent("rn-old");
  assert.ok(out.archivedAt);
  assert.ok(seen.includes("POST /agents/rn-old/archive"));
  assert.ok(seen.includes("POST /agents/rn-old/labels-if"), "the clear was attempted");
  assert.ok(runner._fold("rn-old").meta.archivedAt ?? runner.status("rn-old")?.archivedAt, "archived on the runner");
  assert.deepEqual(askOf(labelsOf("rn-old")), askOf(FLAG_LABELS), "nothing cleared");
  assert.ok(warns.mock.calls.some((c) => /archive token-flag clear rn-old: .*404|not found/.test(String(c.arguments[0]))));
  // The current runner answers a missing id with 404 too (rn-a6a3155179e6 L): updateLabelsIf rejects with that status.
  srv.removeAllListeners("request");
  srv.on("request", handle);
  await assert.rejects(backend.updateLabelsIf("rn-nope", tokenFlagClearOps(FLAG_LABELS)[0]), (e) => e.status === 404);
});

// ---- live plugin path: the runner hook host's coordinator (server/hooks/agent-duties.ts) gets clearLabelsIf from the backend ----

async function pluginHost(t, runner, backendExtra = {}) {
  const { createRunnerHookHost } = await import("../server/backend/runner-hooks.mjs");
  const home = process.env.VIBESQUAD_HOME;
  const dir = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "tf2821-host-"));
  process.env.VIBESQUAD_HOME = dir;
  const writes = [];
  const cas = [];
  const host = await createRunnerHookHost({
    updateAgent: async (id, { labels }) => { writes.push(labels); runner.updateMeta(id, { labels }); },
    updateLabelsIf: async (id, op) => { const r = runner.updateLabelsIf(id, op); cas.push(r.applied); return r; },
    deleteHeartbeat: async () => {},
    ...backendExtra,
  });
  t.after(() => { host.dispose(); process.env.VIBESQUAD_HOME = home; rmSync(dir, { recursive: true, force: true }); });
  return { coord: host.dispose.handoffCoordinator, writes, cas };
}

test("idea-2821 plugin: the hook host's coordinator clears a live lead's token flag via labels-if, and a newer owner ask survives", async (t) => {
  const { runner, labelsOf } = realRunner(t, { "rn-lead": LEAD_LABELS });
  const { coord, cas } = await pluginHost(t, runner);
  await coord.evaluateLead(leadSnapshot(labelsOf), { usedTokens: 50_000, thresholds: THRESHOLDS });
  assert.deepEqual(cas, [true], "the clear went through the runner compare-and-clear");
  assert.deepEqual(askOf(labelsOf("rn-lead")), ["", "", ""]);
  assert.equal(labelsOf("rn-lead").role, "lead", "other labels untouched");

  const { runner: r2, labelsOf: l2 } = realRunner(t, { "rn-lead": LEAD_LABELS });
  const { coord: c2, cas: cas2, writes } = await pluginHost(t, r2);
  const snap = leadSnapshot(l2); // read with the token flag ...
  r2.updateMeta("rn-lead", { labels: OWNER_ASK }); // ... then the owner asks before the evaluation writes
  await c2.evaluateLead(snap, { usedTokens: 50_000, thresholds: THRESHOLDS });
  assert.deepEqual(cas2, [false], "compared against the live ask and lost");
  assert.deepEqual(askOf(l2("rn-lead")), askOf(OWNER_ASK));
  assert.ok(writes.every((w) => !("needs-you" in w)), "no unconditional label write of the needs-you keys");
});

test("idea-2821 plugin: a backend without labels-if skips the clear (logged), never an unconditional write", async (t) => {
  const { runner, labelsOf } = realRunner(t, { "rn-lead": LEAD_LABELS });
  const { coord, writes } = await pluginHost(t, runner, { updateLabelsIf: undefined });
  await coord.evaluateLead(leadSnapshot(labelsOf), { usedTokens: 50_000, thresholds: THRESHOLDS });
  assert.deepEqual(askOf(labelsOf("rn-lead")), askOf(LEAD_LABELS), "flag left for the archive path / boot sweep");
  assert.ok(writes.every((w) => !("needs-you" in w) && !("needs-you-reason" in w)));
});

// ---- rn-cdfd29d5ddee round 6 ----

test("rn-cdfd29d5ddee M2: a snapshot label write never regresses an owner snooze set after the snapshot (current + legacy keys)", async (t) => {
  const { NEEDS_YOU_LABEL_KEYS, withoutNeedsYouLabels } = await import("../server/token-flag.mjs");
  const { LEGACY_NEEDS_UNTIL } = await import("../server/user-settings.mjs");
  assert.ok(NEEDS_YOU_LABEL_KEYS.includes("needs-you-until") && NEEDS_YOU_LABEL_KEYS.includes(LEGACY_NEEDS_UNTIL));
  assert.deepEqual(withoutNeedsYouLabels({ role: "lead", "needs-you-until": "x", [LEGACY_NEEDS_UNTIL]: "y" }), { role: "lead" });
  // A lead with an owner card (not a token flag), unsnoozed when the evaluation reads its labels ...
  const card = { ...LEAD_LABELS, ...failedCompactRetry, ...OWNER_ASK, "needs-you-until": "", [LEGACY_NEEDS_LABEL]: "pick a schema", [LEGACY_NEEDS_UNTIL]: "" };
  const { runner, labelsOf } = realRunner(t, { "rn-lead": card });
  const { coord, sent } = raceCoordinator(t, runner);
  const snap = leadSnapshot(labelsOf);
  // ... then the owner snoozes it before the 250k prompt write (which re-sends the snapshot's labels).
  const until = "2026-12-20T15:00:00.000Z";
  runner.updateMeta("rn-lead", { labels: { "needs-you-until": until, [LEGACY_NEEDS_UNTIL]: until } });
  const r = await coord.evaluateLead(snap, { usedTokens: 260_000, thresholds: THRESHOLDS });
  assert.equal(r.stage, "prompt-250");
  assert.equal(sent.length, 1);
  const l = labelsOf("rn-lead");
  assert.equal(l["handoff-write-prompted"], "1", "the snapshot write landed");
  assert.equal(l["needs-you-until"], until, "the newer snooze survived");
  assert.equal(l[LEGACY_NEEDS_UNTIL], until, "the newer legacy snooze survived");
  assert.deepEqual(askOf(l), askOf(OWNER_ASK));
});

test("rn-cdfd29d5ddee m4: the legacy marker format (needs-you=\"1\" + token-flag reason) is matched and cleared, current and legacy keys", (t) => {
  const marker = { "needs-you": "1", "needs-you-reason": SOFT_FLAG_REASON, "needs-you-at": "2026-12-01T00:00:00Z" };
  assert.deepEqual(tokenFlagClearPatch(marker), CLEAR);
  assert.deepEqual(tokenFlagClearPatch({ "needs-you": " true ", "needs-you-reason": LEGACY_150K }), CLEAR);
  assert.deepEqual(tokenFlagClearPatch({ [LEGACY_NEEDS_LABEL]: "1", [LEGACY_NEEDS_REASON]: LEGACY_150K }), { [LEGACY_NEEDS_LABEL]: "", [LEGACY_NEEDS_REASON]: "" });
  // A marker with an owner reason (or none: the Desk would show "1") is never a token flag.
  assert.equal(tokenFlagClearPatch({ "needs-you": "1", "needs-you-reason": "pick a schema" }), null);
  assert.equal(tokenFlagClearPatch({ "needs-you": "1" }), null);
  assert.equal(tokenFlagClearPatch({ "needs-you": "cleared", "needs-you-reason": SOFT_FLAG_REASON }), null, "an answered card stays answered");
  // Snapshot ops clear it against a real runner.
  const { runner, labelsOf } = realRunner(t, { "rn-m": { lane: "bug-chaser", ...marker }, "rn-ml": { lane: "bug-chaser", [LEGACY_NEEDS_LABEL]: "1", [LEGACY_NEEDS_REASON]: SOFT_FLAG_REASON } });
  for (const op of tokenFlagClearOps(labelsOf("rn-m"))) assert.deepEqual(runner.updateLabelsIf("rn-m", op), { applied: true });
  assert.deepEqual(askOf(labelsOf("rn-m")), ["", "", ""]);
  // Retire paths (always: no snapshot) clear the marker shape too, and still leave an owner ask alone.
  const applied = tokenFlagClearOps(null, { always: true }).map((op) => runner.updateLabelsIf("rn-ml", op).applied);
  assert.equal(applied.filter(Boolean).length, 1);
  assert.deepEqual([labelsOf("rn-ml")[LEGACY_NEEDS_LABEL], labelsOf("rn-ml")[LEGACY_NEEDS_REASON]], ["", ""]);
  runner.updateMeta("rn-ml", { labels: { "needs-you": "1", "needs-you-reason": "pick a schema" } });
  for (const op of tokenFlagClearOps(null, { always: true })) assert.deepEqual(runner.updateLabelsIf("rn-ml", op), { applied: false });
  assert.equal(labelsOf("rn-ml")["needs-you-reason"], "pick a schema");
});

test("rn-cdfd29d5ddee m4: the boot sweep clears a retired lead's marker-format flag; the Desk already hid it", async () => {
  const agents = new Map([
    ["rn-old", { id: "rn-old", status: "idle", labels: { role: "former-lead", "needs-you": "1", "needs-you-reason": LEGACY_150K } }],
    ["rn-own", { id: "rn-own", status: "idle", labels: { role: "former-lead", "needs-you": "1", "needs-you-reason": "pick a schema" } }],
  ]);
  const res = await sweepStaleTokenFlags({ listAgents: async () => [...agents.values()], clearLabelsIf: casLabels(agents), log: () => {} });
  assert.deepEqual(res.ids, ["rn-old"]);
  assert.deepEqual(askOf(agents.get("rn-old").labels), ["", "", ""]);
  assert.equal(agents.get("rn-own").labels["needs-you-reason"], "pick a schema");
});

test("rn-cdfd29d5ddee M1: a stale clear never erases a flag re-raised after the snapshot (the compare pins needs-you-at)", async (t) => {
  const RERAISED = { "needs-you": SOFT_FLAG_REASON, "needs-you-reason": SOFT_FLAG_REASON, "needs-you-at": "2026-12-19T03:00:00Z" };
  // Ops pin the instance the snapshot read.
  const [op] = tokenFlagClearOps(LEAD_LABELS);
  assert.deepEqual(op.ifLabels["needs-you-at"], [LEAD_LABELS["needs-you-at"]]);
  // Live lead: the evaluation reads the flag at T1; it is cleared and re-raised (T2) before the leftover clear lands.
  const { runner, labelsOf } = realRunner(t, { "rn-lead": LEAD_LABELS });
  const { coord, cas } = raceCoordinator(t, runner);
  const snap = leadSnapshot(labelsOf);
  runner.updateMeta("rn-lead", { labels: { "needs-you": "", "needs-you-reason": "", "needs-you-at": "" } });
  runner.updateMeta("rn-lead", { labels: RERAISED });
  await coord.evaluateLead(snap, { usedTokens: 50_000, thresholds: THRESHOLDS });
  assert.deepEqual(cas, [false], "compared against the re-raised instance and lost");
  assert.deepEqual(askOf(labelsOf("rn-lead")), askOf(RERAISED));
  // The next evaluation (fresh snapshot) clears the instance it read.
  await coord.evaluateLead(leadSnapshot(labelsOf), { usedTokens: 50_000, thresholds: THRESHOLDS });
  assert.deepEqual(askOf(labelsOf("rn-lead")), ["", "", ""]);

  // Sweep: same race on a retired lead, current and legacy keys (a legacy re-raise via setNeedsYou rewrites needs-you-at).
  const { runner: r2, labelsOf: l2 } = realRunner(t, {
    "rn-old": { ...LEAD_LABELS, role: "former-lead" },
    "rn-leg": { role: "former-lead", [LEGACY_NEEDS_LABEL]: SOFT_FLAG_REASON, "needs-you-at": "2026-12-01T00:00:00Z" },
    "rn-same": { ...LEAD_LABELS, role: "former-lead" },
  });
  const listed = ["rn-old", "rn-leg", "rn-same"].map((id) => ({ id, status: "idle", labels: { ...l2(id) } }));
  const res = await sweepStaleTokenFlags({
    listAgents: async () => {
      r2.updateMeta("rn-old", { labels: RERAISED });
      r2.updateMeta("rn-leg", { labels: { [LEGACY_NEEDS_LABEL]: SOFT_FLAG_REASON, "needs-you-at": "2026-12-19T03:00:00Z" } });
      return listed;
    },
    clearLabelsIf: async (id, o) => r2.updateLabelsIf(id, o),
    log: () => {},
  });
  assert.deepEqual(res.ids, ["rn-same"]);
  assert.equal(res.skipped, 2);
  assert.deepEqual(askOf(l2("rn-old")), askOf(RERAISED));
  assert.equal(l2("rn-leg")[LEGACY_NEEDS_LABEL], SOFT_FLAG_REASON);
  assert.deepEqual(askOf(l2("rn-same")), ["", "", ""]);
});

test("rn-cdfd29d5ddee m3: the sweep never clears a flag on an agent unarchived after the listing (runner re-checks archived state)", async (t) => {
  // Runner primitive: ifArchived is checked in the same step as the write.
  const { runner, labelsOf } = realRunner(t, {
    "rn-arch": { ...LEAD_LABELS, role: "lead" },
    "rn-arch2": { ...LEAD_LABELS, role: "lead" },
    "rn-former": { ...LEAD_LABELS, role: "former-lead" },
  });
  const [op] = tokenFlagClearOps(LEAD_LABELS);
  assert.deepEqual(runner.updateLabelsIf("rn-arch", { ...op, ifArchived: true }), { applied: false }, "not archived");
  assert.throws(() => runner.updateLabelsIf("rn-arch", { ...op, ifArchived: "yes" }), /ifArchived must be a boolean/);
  for (const id of ["rn-arch", "rn-arch2", "rn-former"]) runner.archive(id);
  const listed = ["rn-arch", "rn-arch2", "rn-former"].map((id) => ({ id, status: "closed", archivedAt: "2026-12-19T00:00:00Z", labels: { ...labelsOf(id) } }));
  const res = await sweepStaleTokenFlags({
    listAgents: async () => {
      // After the listing: the archived lead rn-arch is unarchived (live again, still carrying its flag, no other change);
      // rn-former is unarchived too but its role keeps it retired.
      await runner.unarchive("rn-arch");
      await runner.unarchive("rn-former");
      return listed;
    },
    clearLabelsIf: async (id, o) => runner.updateLabelsIf(id, o),
    log: () => {},
  });
  assert.deepEqual(askOf(labelsOf("rn-arch")), askOf(LEAD_LABELS), "unarchived live lead: left alone");
  assert.deepEqual(askOf(labelsOf("rn-arch2")), ["", "", ""], "still archived: cleared");
  assert.deepEqual(askOf(labelsOf("rn-former")), ["", "", ""], "retired by role (pinned as listed): cleared");
  assert.deepEqual(res.ids.sort(), ["rn-arch2", "rn-former"]);
  assert.equal(res.skipped, 1);

  // A re-adopted former lead (role back to lead after the listing) keeps its labels too.
  const { runner: r2, labelsOf: l2 } = realRunner(t, { "rn-f": { ...LEAD_LABELS, role: "former-lead" } });
  const listed2 = [{ id: "rn-f", status: "idle", labels: { ...l2("rn-f") } }];
  const res2 = await sweepStaleTokenFlags({
    listAgents: async () => { r2.updateMeta("rn-f", { labels: { role: "lead" } }); return listed2; },
    clearLabelsIf: async (id, o) => r2.updateLabelsIf(id, o),
    log: () => {},
  });
  assert.deepEqual(res2.ids, []);
  assert.deepEqual(askOf(l2("rn-f")), askOf(LEAD_LABELS));
});

test("rn-cdfd29d5ddee m3: labels-if over HTTP carries ifArchived; archiveAgent's clear requires the agent still archived", async (t) => {
  const { createServer, writeDiscovery } = await import("../runner/server.mjs");
  const { RunnerClient } = await import("../server/backend/runner-client.mjs");
  const { runner, labelsOf } = realRunner(t, { "rn-a": { ...LEAD_LABELS, role: "lead" } });
  const srv = createServer(runner, { token: "t" });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => srv.close(r)));
  const home = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "tf2821-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeDiscovery(home, { port: srv.address().port, token: "t" });
  const backend = new RunnerBackend({ client: new RunnerClient({ home, env: {} }), hooks: false, buildPrefix: async () => "", whosHere: async () => {} });
  const [op] = tokenFlagClearOps(LEAD_LABELS);
  assert.deepEqual(await backend.updateLabelsIf("rn-a", { ...op, ifArchived: true }), { applied: false }, "live agent: refused over HTTP");
  assert.deepEqual(askOf(labelsOf("rn-a")), askOf(LEAD_LABELS));
  await backend.archiveAgent("rn-a");
  assert.deepEqual(askOf(labelsOf("rn-a")), ["", "", ""], "archived: the archive path's clear applied");
});

// ---- rn-08e4ba642d0b: the runner compare reads the projected role; retire clears pin the retired role; unstamped flags ----

/** A real runner whose agents are seeded with full meta (first-class role + nested labels), as the runner stores them. */
function realRunnerMeta(t, metas) {
  const root = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "tf2821-meta-"));
  const dir = join(root, "agents");
  const seed = new LogStore(dir);
  for (const [id, meta] of Object.entries(metas)) {
    seed.append(id, "created", { provider: "claude", model: "m", cwd: root, meta: { title: id, ...meta } });
    seed.append(id, "status", { status: "idle" });
  }
  const runner = new Runner({ dir, adapters: {}, maxLive: 4 });
  t.after(() => { runner.closeRosterWatch?.(); rmSync(root, { recursive: true, force: true }); });
  // What the server lists (RunnerBackend toAgent over the runner's folded meta).
  const listed = (id) => { const f = runner._fold(id); return toAgent({ id, provider: "claude", status: "idle", meta: f.meta, archivedAt: f.archivedAt }); };
  return { runner, listed, labelsOf: (id) => runner._fold(id).meta.labels };
}

test("rn-08e4ba642d0b M: labels-if compares the projected role (meta.role over a stale labels.role), as toAgent lists it", async (t) => {
  const FLAG = { "needs-you": SOFT_FLAG_REASON, "needs-you-reason": SOFT_FLAG_REASON, "needs-you-at": "2026-12-01T00:00:00Z" };
  const { runner, listed, labelsOf } = realRunnerMeta(t, {
    // Retired by the normal role write: the role lives only in meta.role.
    "rn-meta-only": { role: "former-lead", labels: { team: "vibesquad", lane: "bug-chaser", ...FLAG } },
    // Retired, nested copy agrees at listing time; re-adopted (meta.role -> lead) after the listing, nested copy left stale.
    "rn-readopt": { role: "former-lead", labels: { team: "vibesquad", lane: "bug-chaser", role: "former-lead", ...FLAG } },
  });
  assert.equal(listed("rn-meta-only").labels.role, "former-lead");
  const snapshot = ["rn-meta-only", "rn-readopt"].map(listed);
  const res = await sweepStaleTokenFlags({
    listAgents: async () => {
      runner.updateMeta("rn-readopt", { role: "lead" }); // the normal role write (FIRST_CLASS), nested labels.role untouched
      return snapshot;
    },
    clearLabelsIf: async (id, op) => runner.updateLabelsIf(id, op),
    log: () => {},
  });
  assert.equal(labelsOf("rn-readopt").role, "former-lead", "fixture: the nested copy is stale");
  assert.equal(listed("rn-readopt").labels.role, "lead");
  assert.deepEqual(res.ids, ["rn-meta-only"], "a meta.role-only former-lead is cleared");
  assert.equal(res.skipped, 1);
  assert.deepEqual(askOf(labelsOf("rn-meta-only")), ["", "", ""]);
  assert.deepEqual(askOf(labelsOf("rn-readopt")), askOf(FLAG), "the re-adopted live lead keeps its flag");
  // The primitive directly: a role pin reads meta.role; a nested-only role still works when meta.role is unset.
  const { runner: r2 } = realRunnerMeta(t, { "rn-nested": { labels: { role: "former-lead", ...FLAG } } });
  assert.deepEqual(r2.updateLabelsIf("rn-nested", { labels: { "needs-you": "" }, ifLabels: { role: ["former-lead"] } }), { applied: true });
  // labels-if never writes a first-class key (it would land in the shadowed nested copy).
  assert.throws(() => runner.updateLabelsIf("rn-readopt", { labels: { role: "former-lead" }, ifLabels: { role: ["lead"] } }), /may not write role/);
});

test("rn-08e4ba642d0b L: a retire clear pins the retired role: re-adopted with a newer flag between the retire write and the clear, the flag survives", async (t) => {
  const NEWER = { role: "lead", "needs-you": SOFT_FLAG_REASON, "needs-you-reason": SOFT_FLAG_REASON, "needs-you-at": "2026-12-19T05:00:00Z" };
  const agents = new Map();
  const mk = (id, labels) => agents.set(id, { id, status: "idle", labels: { team: "vibesquad", lane: "bug-chaser", ord: "1", ...labels } });
  mk("rn-old", { role: "lead", "needs-you": SOFT_FLAG_REASON, "needs-you-reason": SOFT_FLAG_REASON, "needs-you-at": "2026-12-01T00:00:00Z" });
  let raceOn = true;
  let failRole = false;
  const coord = createLeadHandoffCoordinator({
    rootDir: process.env.VS_TEST_TMPDIR || tmpdir(), baseHome: process.env.VS_TEST_TMPDIR || tmpdir(),
    listAgents: async () => [...agents.values()].map((a) => ({ ...a, labels: { ...a.labels } })),
    getAgent: async (id) => agents.get(id) ?? null,
    setLabels: async (id, labels) => {
      if (failRole && labels.role === "former-lead") throw new Error("runner 500");
      const a = agents.get(id);
      a.labels = { ...a.labels, ...labels };
      // Between the retire write and its clear: re-adopted as lead, newer flag stamp.
      if (raceOn && labels.role === "former-lead") a.labels = { ...a.labels, ...NEWER };
    },
    clearLabelsIf: casLabels(agents),
    sendMessage: async () => {}, createAgent: async () => { throw new Error("no spawn"); }, deleteHeartbeat: async () => {}, appendLog: () => {},
  });
  const res = await coord.retireStaleLeads({ teamId: "vibesquad", laneId: "bug-chaser", force: true });
  assert.deepEqual(res.retired.map((r) => r.id), ["rn-old"]);
  assert.deepEqual([agents.get("rn-old").labels.role, ...askOf(agents.get("rn-old").labels)], ["lead", ...askOf(NEWER)]);
  // The pinned ops themselves.
  for (const op of tokenFlagClearOps({}, { always: true, retiredPin: { ifLabels: { role: ["former-lead"] } } })) assert.deepEqual(op.ifLabels.role, ["former-lead"]);
});

test("rn-08e4ba642d0b L: an unstamped flag gets a snapshot op only with a retired pin; an identical re-raise on a live lead is never erased", async (t) => {
  const UNSTAMPED = { "needs-you": "1", "needs-you-reason": SOFT_FLAG_REASON };
  assert.deepEqual(tokenFlagClearOps(UNSTAMPED), [], "live path: no op for an unstamped marker");
  assert.deepEqual(tokenFlagClearOps({ [LEGACY_NEEDS_LABEL]: LEGACY_150K }), [], "legacy keys carry no stamp of their own");
  assert.deepEqual(tokenFlagClearOps(UNSTAMPED, { retiredPin: {} }), [], "an empty pin is no pin");
  assert.deepEqual(tokenFlagClearOps(UNSTAMPED, { retiredPin: { ifLabels: { role: ["lead"] } } }), [], "a live role is no retired pin");
  const [pinned] = tokenFlagClearOps(UNSTAMPED, { retiredPin: { ifLabels: { role: ["former-lead"] } } });
  assert.deepEqual(pinned.ifLabels, { "needs-you": ["1"], "needs-you-reason": [SOFT_FLAG_REASON], "needs-you-at": [""], role: ["former-lead"] });
  assert.equal(tokenFlagClearOps(UNSTAMPED, { retiredPin: { ifArchived: true } })[0].ifArchived, true);
  // A stamped flag still clears on a live lead (instance pin).
  assert.equal(tokenFlagClearOps({ ...UNSTAMPED, "needs-you-at": "2026-12-01T00:00:00Z" }).length, 1);

  // Live lead, real runner: the evaluation reads the unstamped marker; it is cleared and re-raised identically before the
  // leftover clear would land. Nothing is written, so the re-raised flag survives.
  const { runner, labelsOf } = realRunner(t, { "rn-lead": { team: "vibesquad", lane: "bug-chaser", role: "lead", ord: "1", ...UNSTAMPED } });
  const { coord, cas } = raceCoordinator(t, runner);
  const snap = leadSnapshot(labelsOf);
  runner.updateMeta("rn-lead", { labels: { "needs-you": "", "needs-you-reason": "" } });
  runner.updateMeta("rn-lead", { labels: UNSTAMPED });
  await coord.evaluateLead(snap, { usedTokens: 50_000, thresholds: THRESHOLDS });
  assert.deepEqual(cas, [], "no compare-and-clear attempted for an unstamped live flag");
  assert.equal(labelsOf("rn-lead")["needs-you"], "1");

  // Retired lead: the sweep clears it under the role pin; re-adopted after the listing, it keeps it.
  const { runner: r2, labelsOf: l2 } = realRunner(t, {
    "rn-old": { role: "former-lead", ...UNSTAMPED },
    "rn-back": { role: "former-lead", ...UNSTAMPED },
  });
  const listed = ["rn-old", "rn-back"].map((id) => ({ id, status: "idle", labels: { ...l2(id) } }));
  const res = await sweepStaleTokenFlags({
    listAgents: async () => { r2.updateMeta("rn-back", { labels: { role: "lead" } }); return listed; },
    clearLabelsIf: async (id, o) => r2.updateLabelsIf(id, o),
    log: () => {},
  });
  assert.deepEqual(res.ids, ["rn-old"]);
  assert.equal(l2("rn-old")["needs-you"], "");
  assert.equal(l2("rn-back")["needs-you"], "1");
});

// ---- rn-1a3f39c65dcf round 8 ----

test("rn-1a3f39c65dcf M: a lead retired during the leftover clear is never resurrected by the evaluation's stage write; no nudge", async (t) => {
  const { role: _nested, ...seed } = LEAD_LABELS; // the role lives in meta.role only (the normal write path)
  const { runner, labelsOf } = realRunnerMeta(t, { "rn-lead": { role: "lead", labels: seed } });
  const roles = [];
  const { coord, sent } = raceCoordinator(t, runner, {
    // The retire lands while the evaluation awaits its legacy-flag cleanup (the normal retire write: meta.role).
    clearLabelsIf: async (id, op) => {
      runner.updateMeta(id, { role: "former-lead" });
      roles.push(runner._fold(id).meta.role);
      return runner.updateLabelsIf(id, op);
    },
  });
  const snap = { id: "rn-lead", status: "idle", provider: "claude", model: "m", labels: { ...LEAD_LABELS } }; // read as lead
  const r = await coord.evaluateLead(snap, { usedTokens: 120_000, thresholds: THRESHOLDS });
  assert.deepEqual(roles[0], "former-lead", "retired during cleanup");
  assert.equal(r.triggered, false);
  assert.deepEqual(sent, [], "a retired lead gets no nudge");
  const f = runner._fold("rn-lead").meta;
  assert.equal(f.role, "former-lead", "meta.role stays retired");
  assert.notEqual(labelsOf("rn-lead").role, "lead", "no nested role: lead written from the snapshot");
  assert.equal(labelsOf("rn-lead")["handoff-nudged"], undefined, "no stamp written on a retired lead");
});

test("rn-1a3f39c65dcf M: every lead-evaluation stage write sends only its own keys, pinned on role + archived + stamp", async (t) => {
  for (const [used, stamp] of [[260_000, "handoff-write-prompted"], [310_000, "handoff-hard-300"]]) {
    const { runner } = realRunner(t, { "rn-lead": { ...failedCompactRetry, team: "vibesquad", lane: "vibesquad", role: "lead", ord: "3" } });
    const ops = [];
    const setCalls = [];
    const { coord } = raceCoordinator(t, runner, {
      setLabels: async (id, labels) => { setCalls.push(labels); runner.updateMeta(id, { labels }); },
      clearLabelsIf: async (id, op) => { ops.push(op); return runner.updateLabelsIf(id, op); },
      createAgent: async () => ({ id: "rn-succ", labels: {} }),
    });
    const lead = { id: "rn-lead", status: "running", provider: "claude", model: "m", labels: { ...failedCompactRetry, team: "vibesquad", lane: "vibesquad", role: "lead", ord: "3" } };
    await coord.evaluateLead(lead, { usedTokens: used, thresholds: THRESHOLDS }).catch(() => {}); // a successor spawn may fail in this stub dir
    const op = ops.find((o) => stamp in o.labels);
    assert.ok(op, `${stamp} went through labels-if`);
    const expectedKeys = stamp === "handoff-hard-300" ? ["handoff-flagged", stamp, "handoff-hard-300-at"] : ["handoff-flagged", stamp];
    assert.deepEqual(Object.keys(op.labels).sort(), expectedKeys.sort(), "only the stage's own keys");
    assert.deepEqual(op.ifLabels.role, ["lead"]);
    assert.deepEqual(op.ifLabels[stamp], [""]);
    assert.equal(op.ifArchived, false);
    assert.ok(setCalls.every((l) => !("role" in l) || l.role !== "lead"), "no setLabels re-sent role: lead");
  }
});

test("rn-1a3f39c65dcf M: 250k prompt stamps once; second stale-snapshot evaluation refuses via CAS", async (t) => {
  const { runner, labelsOf } = realRunner(t, { "rn-lead": { ...failedCompactRetry, team: "vibesquad", lane: "vibesquad", role: "lead", ord: "3" } });
  const a = raceCoordinator(t, runner);
  const b = raceCoordinator(t, runner);
  const lead = () => ({ id: "rn-lead", status: "running", provider: "claude", model: "m", labels: { ...failedCompactRetry, team: "vibesquad", lane: "vibesquad", role: "lead", ord: "3" } });
  const s1 = lead();
  const s2 = lead(); // stale snapshot read before `a` writes
  await a.coord.evaluateLead(s1, { usedTokens: 260_000, thresholds: THRESHOLDS });
  assert.equal(labelsOf("rn-lead")["handoff-write-prompted"], "1", "stamp written on first 250k evaluation");
  assert.equal(a.sent.length, 1);
  // Stale-snapshot CAS refuses writing the stamp a second time.
  const r2 = await b.coord.evaluateLead(s2, { usedTokens: 260_000, thresholds: THRESHOLDS });
  assert.equal(r2.stage, "changed");
  assert.equal(b.cas.at(-1), false);
});

test("rn-1a3f39c65dcf M: retire writes send only the retire keys (a stale snapshot never reverts a stamp set since)", async (t) => {
  const { runner, labelsOf } = realRunner(t, { "rn-old": { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "3", "vs.compacted-at": "old" } });
  const setCalls = [];
  const { coord } = raceCoordinator(t, runner, {
    setLabels: async (id, labels) => { setCalls.push({ id, labels }); runner.updateMeta(id, { labels }); },
    listAgents: async () => [{ id: "rn-old", status: "idle", provider: "claude", labels: { ...labelsOf("rn-old") } }],
  });
  runner.updateMeta("rn-old", { labels: { "vs.compacted-at": "new" } }); // written after the snapshot
  const r = await coord.retireStaleLeads({ teamId: "vibesquad", laneId: "vibesquad", force: true });
  assert.deepEqual(r.retired?.map((x) => x.id), ["rn-old"], JSON.stringify(r));
  assert.ok(setCalls.some((c) => c.id === "rn-old" && c.labels.role === "former-lead"));
  for (const c of setCalls.filter((c) => c.id === "rn-old")) {
    assert.ok(Object.keys(c.labels).every((k) => ["role", "ord", "handoff-successor"].includes(k)), `retire sent only its keys: ${Object.keys(c.labels)}`);
  }
  assert.notEqual(labelsOf("rn-old")["vs.compacted-at"], "old");
});

test("rn-1a3f39c65dcf L: attentionOf never lists a token flag as needs-you (stamped, unstamped marker, legacy key); an owner ask still lists", async () => {
  const { attentionOf } = await import("../src/teams.ts");
  const a = (labels) => ({ id: "rn-x", title: "x", status: "idle", labels });
  assert.equal(attentionOf(a({ "needs-you": "1", "needs-you-reason": SOFT_FLAG_REASON })), null, "unstamped marker (no cleanup op on a live lead)");
  assert.equal(tokenFlagClearOps({ "needs-you": "1", "needs-you-reason": SOFT_FLAG_REASON }).length, 0, "the case cleanup leaves alone");
  assert.equal(attentionOf(a({ "needs-you": SOFT_FLAG_REASON, "needs-you-at": "2026-12-01T00:00:00Z" })), null);
  assert.equal(attentionOf(a({ [LEGACY_NEEDS_LABEL]: ` ${LEGACY_150K} ` })), null);
  assert.deepEqual(attentionOf(a({ "needs-you": "pick a schema" })), { tone: "needs-you", reason: "pick a schema" });
  assert.deepEqual(attentionOf(a({ "needs-you": SOFT_FLAG_REASON, "needs-you-reason": "approve the merge" })), { tone: "needs-you", reason: "approve the merge" }, "an owner reason on top still lists (as on the Desk)");
});

test("rn-1a3f39c65dcf L: the boot sweep's clear on a closed agent requires it still closed for good (runner ifClosed); unstamped closed flags clear", async (t) => {
  const UNSTAMPED = { "needs-you": "1", "needs-you-reason": SOFT_FLAG_REASON };
  const { runner, labelsOf } = realRunner(t, {
    "rn-dead": { team: "vibesquad", lane: "bug-chaser", role: "lead", ord: "1", ...UNSTAMPED },
    "rn-back": { team: "vibesquad", lane: "bug-chaser", role: "lead", ord: "2", "needs-you": SOFT_FLAG_REASON, "needs-you-at": "2026-12-01T00:00:00Z" },
  });
  // Both read as lost (no child in this process) and not resumable (no session): the server lists them closed.
  assert.equal(runner.status("rn-dead").status, "lost");
  assert.equal(runner._closedForGood("rn-back"), true);
  const listed = ["rn-dead", "rn-back"].map((id) => ({ id, status: "closed", resumable: false, labels: { ...labelsOf(id) } }));
  const res = await sweepStaleTokenFlags({
    listAgents: async () => listed,
    clearLabelsIf: async (id, op) => {
      assert.equal(op.ifClosed, true, "closed agents carry the runner-side closed pin");
      // rn-back recovers (queued -> running) between the listing and its clear.
      if (id === "rn-back") runner.live.set(id, {});
      return runner.updateLabelsIf(id, op);
    },
    log: () => {},
  });
  runner.live.delete("rn-back");
  assert.deepEqual(res.ids, ["rn-dead"], "the unstamped flag on the agent that stayed closed is cleared");
  assert.equal(res.skipped, 1, "the recovered agent is left alone");
  assert.equal(labelsOf("rn-dead")["needs-you"], "");
  assert.equal(labelsOf("rn-back")["needs-you"], SOFT_FLAG_REASON);
  assert.throws(() => runner.updateLabelsIf("rn-dead", { labels: { x: "" }, ifLabels: { x: [""] }, ifClosed: "yes" }), /ifClosed must be a boolean/);
});
