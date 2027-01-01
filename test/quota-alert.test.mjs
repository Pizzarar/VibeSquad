import "./setup/hermetic.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGY_CLAUDE_FAMILY, ROUTE_POOLS } from "../server/provider-registry.mjs";
import { checkQuotaAlerts, activeQuotaAlerts, isPaidQuotaAlert, readQuotaState, windowWatched } from "../server/quota-alert.mjs";
import { createPlugin } from "../server/hooks/agent-duties.ts";

const T = Date.parse("2026-11-24T00:00:00Z");
const R1 = "2026-11-26T07:00:00.000Z", R2 = "2026-12-03T07:00:00.000Z";

function rig({ pushEnabled = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "vs-quota-"));
  const r = { home, pushes: [], logs: [], pushKinds: [], sample: null };
  r.limits = () => [r.sample];
  r.set = (usedPct, resetsAt = R1, provider = "claude", extra = {}) => { r.sample = { provider, window: "weekly", usedPct, resetsAt, ...extra }; };
  r.check = (extra = {}) => checkQuotaAlerts({
    home, readLimits: r.limits, now: () => T, pushEnabled: (k) => { r.pushKinds.push(k); return pushEnabled; },
    push: async (p) => { r.pushes.push(p); }, runVs: async (a) => { r.logs.push(a); return { ok: true }; }, ...extra,
  });
  return r;
}

test("quota windows default to the registry's direct provider and allow other configured sources", () => {
  const { direct, runner } = ROUTE_POOLS[AGY_CLAUDE_FAMILY];
  assert.equal(windowWatched(direct, "weekly"), true);
  assert.equal(windowWatched(runner, "weekly"), false);
  assert.equal(windowWatched("acme", "weekly", { acme: ["weekly"] }), true);
  assert.equal(windowWatched("acme", "daily", { acme: ["weekly"] }), false);
});

test("97 -> 98 -> 99 -> 98.5 same resetsAt fires exactly once", async () => {
  const r = rig();
  for (const v of [97, 98, 99, 98.5]) { r.set(v); await r.check(); }
  assert.equal(r.pushes.length, 1);
  assert.equal(r.logs.length, 1);
  assert.equal(r.pushes[0].title, "Claude weekly: 2% left");
  assert.equal(r.pushes[0].body, "resets in 2d");
  assert.equal(r.pushes[0].url, "/?focus=usage");
  assert.equal(r.pushes[0].kind, "usage-alert");
  assert.deepEqual(r.pushKinds, ["usage-alert"]);
  assert.deepEqual(r.logs[0], ["log", "blocker", `Claude weekly 2% left, resets ${R1}`, "--team", "vibesquad", "--lane", "vibesquad"]);
});

test("paid overage or credit-spend quota alert keeps needs-you with gate money and dedupes", async () => {
  assert.equal(isPaidQuotaAlert({ window: "weekly" }), false);
  assert.equal(isPaidQuotaAlert({ window: "5h" }), false);
  assert.equal(isPaidQuotaAlert({ window: "overage" }), true);
  assert.equal(isPaidQuotaAlert({ window: "extra-usage" }), true);
  assert.equal(isPaidQuotaAlert({ window: "weekly", paid: true }), true);
  assert.equal(isPaidQuotaAlert({ window: "weekly", overage: true }), true);
  const r = rig();
  r.set(98, R1, "claude", { window: "overage" });
  await r.check();
  await r.check();
  assert.equal(r.pushes.length, 1);
  assert.equal(r.logs.length, 1);
  assert.equal(r.pushes[0].kind, "needs-you");
  assert.equal(r.pushes[0].body, "resets in 2d; paid overage or credit spend?");
  assert.deepEqual(r.pushKinds, ["needs-you"]);
  assert.deepEqual(r.logs[0], [
    "log", "needs-you", `Claude overage 2% left, resets ${R1}`,
    "--team", "vibesquad", "--lane", "usage", "--gate", "money",
    "--decides", "Whether to keep Claude paid overage off or raise its spend cap",
    "--lean", "Keep Claude paid overage off until it resets",
    "--alt", "Raise Claude paid overage cap to keep running",
    "--kind", "yesno",
  ]);
  const { validateNeedsYouFields, needsYouWarnings } = await import("../server/needs-you-fields.mjs");
  const args = r.logs[0];
  const val = (flag) => args[args.indexOf(flag) + 1];
  const fields = validateNeedsYouFields("needs-you", args[2], {
    gate: val("--gate"), decides: val("--decides"), do: val("--lean"), alt: [val("--alt")], kind: val("--kind"),
  });
  assert.deepEqual(needsYouWarnings("needs-you", args[2], fields), []);
});

test("quota blocker routed to hub lane vibesquad wakes the live Overlord via agent-duties", async () => {
  const wait = (ms) => new Promise((res) => setTimeout(res, ms));
  const until = async (fn, timeoutMs = 4000, label = "condition") => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await fn();
      if (val) return val;
      await wait(20);
    }
    assert.fail(`timed out waiting for ${label}`);
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vs-quota-wake-"));
  const home = path.join(dir, "home");
  const repo = path.join(dir, "VibeSquad");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  const teamsFile = path.join(home, "teams.json");
  const teams = [{
    id: "vibesquad",
    name: "VibeSquad",
    hub: "vibesquad",
    paths: [repo],
    lanes: [
      { id: "vibesquad", name: "Hub", paths: [repo] },
      { id: "usage", code: "usa", name: "Usage", paths: [repo] },
    ],
  }];
  fs.writeFileSync(teamsFile, JSON.stringify({ teams }), "utf8");
  fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({ runner: { quietHours: { enabled: false } } }), "utf8");
  const prev = { VIBESQUAD_HOME: process.env.VIBESQUAD_HOME, VIBESQUAD_TEAMS_FILE: process.env.VIBESQUAD_TEAMS_FILE };
  process.env.VIBESQUAD_HOME = home;
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
  const ove = {
    id: "rn-ove",
    title: "Overlord",
    cwd: repo,
    status: "idle",
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "1" },
  };
  const agents = new Map([[ove.id, ove]]);
  const sent = [];
  const server = { before: () => () => {}, on: () => () => {} };
  const stop = createPlugin({
    startWatcher: false,
    briefRoot: repo,
    debounceMs: 10,
    retryBaseMs: 10,
    leadWakeCooldownMs: 0,
    leadWakeRetryBaseMs: 20,
    leadWakeMaxRetries: 2,
    firstPromptRedeliverMs: 60_000,
    setLabels: async () => {},
    archiveAgent: async () => {},
    isWorktreeDirty: async () => false,
    watchSets: false,
  })(server);
  stop.setPaseo({
    agents: {
      ref: (id) => ({
        refresh: async () => (agents.has(id) ? { agent: agents.get(id) } : null),
        send: async (text, opts) => { sent.push({ to: id, text, opts }); },
        archive: async () => {},
        detach: async () => {},
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
      list: async () => ({ entries: [...agents.values()].map((agent) => ({ agent })) }),
    },
  });
  try {
    stop.scanLogs(true);
    const logged = [];
    await checkQuotaAlerts({
      home,
      readLimits: () => [{ provider: "claude", window: "weekly", usedPct: 98, resetsAt: R1 }],
      now: () => T,
      pushEnabled: () => false,
      push: async () => {},
      runVs: async (args) => {
        logged.push(args);
        if (args[0] === "log") {
          const teamIdx = args.indexOf("--team");
          const laneIdx = args.indexOf("--lane");
          const gateIdx = args.indexOf("--gate");
          const team = teamIdx >= 0 ? args[teamIdx + 1] : "vibesquad";
          const lane = laneIdx >= 0 ? args[laneIdx + 1] : "vibesquad";
          const gate = gateIdx >= 0 ? args[gateIdx + 1] : undefined;
          const logDir = path.join(home, "teams", team);
          fs.mkdirSync(logDir, { recursive: true });
          const row = { ts: new Date(T).toISOString(), agent: "vibesquad-server", lane, type: args[1], text: args[2], ...(gate ? { gate } : {}) };
          fs.appendFileSync(path.join(logDir, "log.jsonl"), JSON.stringify(row) + "\n");
        }
        return { ok: true };
      },
    });
    assert.deepEqual(logged, [["log", "blocker", `Claude weekly 2% left, resets ${R1}`, "--team", "vibesquad", "--lane", "vibesquad"]]);
    stop.scanLogs(false);
    const wake = await until(() => sent.find((s) => s.to === ove.id), 4000, "quota blocker Overlord wake");
    assert.match(wake.text, /lane vibesquad: \[blocker\] Claude weekly 2% left, resets /);
    assert.equal(wake.opts?.serverPing, true);
  } finally {
    stop();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a new resetsAt at 98 fires again", async () => {
  const r = rig();
  r.set(98); await r.check();
  r.set(98, R2); await r.check();
  assert.equal(r.pushes.length, 2);
  assert.equal(r.logs.length, 2);
});

test("re-instantiating (state re-read from disk) does not re-fire", async () => {
  const r = rig();
  r.set(99); await r.check();
  assert.ok(readQuotaState(r.home).fired[`claude|weekly|${R1}`]);
  r.set(99); await r.check();
  assert.equal(r.pushes.length, 1);
  assert.equal(r.logs.length, 1);
});

test("needsYou push disabled: no push, still logs", async () => {
  const r = rig({ pushEnabled: false });
  r.set(98); await r.check();
  assert.equal(r.pushes.length, 0);
  assert.equal(r.logs.length, 1);
});

test("pushKindEnabled gates usage-alert independently of needs-you", async () => {
  const { pushKindEnabled } = await import("../server/push.mjs");
  const rDefault = rig();
  rDefault.set(98);
  await rDefault.check({ pushEnabled: (k) => pushKindEnabled(k, undefined) });
  assert.equal(rDefault.pushes.length, 1);

  const rMuted = rig();
  rMuted.set(98);
  await rMuted.check({ pushEnabled: (k) => pushKindEnabled(k, { usageAlert: false }) });
  assert.equal(rMuted.pushes.length, 0);
  assert.equal(rMuted.logs.length, 1);

  const rPaid = rig();
  rPaid.set(98, R1, "claude", { window: "overage" });
  await rPaid.check({ pushEnabled: (k) => pushKindEnabled(k, { usageAlert: false }) });
  assert.equal(rPaid.pushes.length, 1);
  assert.equal(rPaid.pushes[0].kind, "needs-you");
});

test("86% and non-claude providers do not fire", async () => {
  const r = rig();
  r.set(86); await r.check();
  r.set(99, R1, "gemini"); await r.check();
  assert.equal(r.pushes.length + r.logs.length, 0);
});

test("past resetsAt does not fire", async () => {
  const r = rig();
  r.set(99, "2026-11-23T07:00:00.000Z"); await r.check();
  assert.equal(r.pushes.length, 0);
});

test("a failing push still logs and does not re-fire", async () => {
  const r = rig();
  r.set(98);
  await r.check({ push: async () => { throw new Error("boom"); } });
  await r.check();
  assert.equal(r.logs.length, 1);
});

test("activeQuotaAlerts: fired + still >=98 + before resetsAt, payload shape", async () => {
  const r = rig();
  r.set(98); 
  assert.deepEqual(activeQuotaAlerts([r.sample], r.home, { now: T }), []); // not fired yet
  await r.check();
  assert.deepEqual(activeQuotaAlerts([r.sample], r.home, { now: T }), [
    { provider: "claude", window: "weekly", usedPct: 98, resetsAt: R1, firedAt: new Date(T).toISOString() },
  ]);
  assert.deepEqual(activeQuotaAlerts([{ ...r.sample, usedPct: 90 }], r.home, { now: T }), []);
  assert.deepEqual(activeQuotaAlerts([r.sample], r.home, { now: Date.parse(R1) + 1 }), []);
});

test("watcher: mtime/size short-circuit, no overlap while busy, stop() clears the timer", async () => {
  const { startQuotaAlertWatcher } = await import("../server/quota-alert.mjs");
  let st = { mtimeMs: 1, size: 10 };
  let reads = 0, cleared = null, release;
  const gate = new Promise((r) => { release = r; });
  let block = false;
  const handle = {};
  const w = startQuotaAlertWatcher({
    home: "/nonexistent-vs-home", stat: () => st, setIntervalFn: () => handle, clearIntervalFn: (t) => { cleared = t; },
    readLimits: () => { reads++; return []; }, push: async () => {}, runVs: async () => ({ ok: true }),
    now: () => T, pushEnabled: () => true,
  });
  await w.tick(); await w.tick();
  assert.equal(reads, 1, "unchanged signature skips the read");
  st = { mtimeMs: 2, size: 20 };
  block = true;
  // second watcher-style overlap: a blocked check must not be re-entered
  const w2 = startQuotaAlertWatcher({
    home: "/nonexistent-vs-home", stat: () => st, setIntervalFn: () => handle, clearIntervalFn: () => {},
    readLimits: () => { reads++; return [{ provider: "claude", window: "weekly", usedPct: 99, resetsAt: R1 }]; },
    push: async () => { await gate; }, runVs: async () => ({ ok: true }), now: () => T, pushEnabled: () => true,
  });
  const before = reads;
  const p1 = w2.tick(); const p2 = w2.tick();
  await p2;
  release(); await p1;
  assert.ok(reads - before <= 1, "overlapping tick did not run a second check");
  w.stop();
  assert.equal(cleared, handle);
  void block;
});

test("quota-alerts route: light payload, no usage fold", async () => {
  const { handleProvidersApi } = await import("../server/providers-catalog.mjs");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "vs-quota-"));
  let out;
  await handleProvidersApi({ method: "GET", url: "/__vibesquad/providers/quota-alerts" }, {}, { home, sendJson: (_r, code, data) => { out = { code, data }; } });
  assert.equal(out.code, 200);
  assert.deepEqual(out.data, { quotaAlerts: [], tripwireAlerts: [] });
});
